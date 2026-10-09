// EvidenceRef verifier (A3.5b.2; ADR-AI-010 D1-D7, D18, D20; owner decisions D25-D28, OD-1..OD-8).
//
// Turns a structurally valid EvidenceRef (an untrusted pointer written by a producer) into a
// verification result, using only TRUSTED CONTEXT supplied by the caller: the repository root,
// the exact expected commit (and base), the GitHub repository id, the accepted events and
// trusted CI snapshot envelopes (hlg.ci-snapshot.v1, assembled by trusted infrastructure). No
// context value is ever taken from an EvidenceRef or a producer report.
//
// Results: { status, code, kind, facts? } with status VERIFIED | INVALID | UNVERIFIABLE | ERROR.
// VERIFIED means "the reference matches trusted facts"; it is not PASS and not approval (a
// verified ci_check may record a failure). Only VERIFIED results carry the verified facts
// as their claim; other statuses never count as evidence. Results and facts are deeply frozen.
//
// Stable input (A3.5b.2R F1): each EvidenceRef is first copied into a frozen, data-only snapshot
// (own enumerable string-keyed data properties with primitive values, plain or null prototype).
// Accessors, symbol keys, nested objects and unreadable objects (e.g. throwing Proxy traps) are
// rejected, and the producer's object is never read again; every decision and fact comes from
// the snapshot.
//
// Fail closed: every resolver call is wrapped; a thrown error, a malformed result or an unknown
// code is ERROR with a diagnostic code. Exact SHAs are compared with the context before any Git
// call. Paths pass the common L0 policy before Git. readBlob only ever receives the oid that
// resolveRegularBlob returned for the same commit and path. Git access goes through the
// git-object.mjs resolver only (object database, no working tree, no replace objects, no lazy
// fetch). No network access.
//
// Same-realm tampering (A3.5b.2R.1): builtins used at run time are captured at load, and an
// environment guard compares the own property descriptors of the relevant intrinsics (and their
// global bindings) with a load-time record before and after every step that can run foreign
// code. Any difference makes the result ERROR E_EVIDENCE_ENVIRONMENT_TAMPERED, never VERIFIED.

import { MAX_BLOB_BYTES, createGitObjectResolver } from './git-object.mjs';
import { repoPathViolations } from './repo-path.mjs';

// Builtins captured at load; run-time code uses these, never the live globals.
const { isArray } = Array;
const { isSafeInteger } = Number;
const { freeze, defineProperty, hasOwn, create, getPrototypeOf, is, isExtensible } = Object;
const objectValues = Object.values;
const { ownKeys, getOwnPropertyDescriptor, apply } = Reflect;
const OBJECT_PROTOTYPE = Object.prototype;
const Uint8ArrayCtor = Uint8Array;
const TextDecoderCtor = TextDecoder;
const SetCtor = Set;
const TypedArrayCtor = getPrototypeOf(Uint8ArrayCtor);
const TYPED_ARRAY_PROTOTYPE = TypedArrayCtor.prototype;
const typedArrayTag = getOwnPropertyDescriptor(TYPED_ARRAY_PROTOTYPE, Symbol.toStringTag).get;
const typedArrayLength = getOwnPropertyDescriptor(TYPED_ARRAY_PROTOTYPE, 'length').get;
const typedArraySet = TYPED_ARRAY_PROTOTYPE.set;
const typedArrayIncludes = TYPED_ARRAY_PROTOTYPE.includes;
// Called through Reflect.apply, so a method swapped in (and back) between guard checks is never used.
const regexpExec = RegExp.prototype.exec;
const setHas = Set.prototype.has;
const mapGet = Map.prototype.get;
const textDecoderDecode = TextDecoderCtor.prototype.decode;

export const REPO_LINE_MAX_BYTES = 2_097_152;
export const CI_SNAPSHOT_ENVELOPE = 'hlg.ci-snapshot.v1';
export const EVIDENCE_KINDS = freeze([
  'repo_file', 'repo_line', 'git_commit', 'git_diff', 'test', 'ci_check', 'http_probe', 'schema_validation',
]);

const SHA = /^[0-9a-f]{40}$/;
const RUN_ID = /^[0-9]{1,20}$/;
// The built-in exec reads only the regexp's internal slots and its own lastIndex.
const matchesPattern = (re, value) => typeof value === 'string' && apply(regexpExec, re, [value]) !== null;
const isSha = (value) => matchesPattern(SHA, value);
const setContains = (set, value) => apply(setHas, set, [value]);
const REGULAR_MODES = new Set(['100644', '100755']);
const CI_CONCLUSIONS = new Set(['success', 'failure', 'cancelled', 'skipped', 'timed_out', 'neutral', 'action_required']);
const RESOLVER_METHODS = ['resolveCommit', 'resolveRegularBlob', 'readBlob', 'resolveCommitTree'];
const MAX_REF_KEYS = 32;
// Upper bound on an evidence collection, checked before any element is read or allocated.
export const MAX_REFS = 1024;

const KIND_SET = freeze(Object.fromEntries(EVIDENCE_KINDS.map((k) => [k, true])));

if (REPO_LINE_MAX_BYTES > MAX_BLOB_BYTES) throw new Error('verify-evidence: line cap exceeds resolver cap');

// Resolver failure codes. Repository and Git failures stay ERROR with a specific diagnostic;
// anything not listed is ERROR E_EVIDENCE_RESOLVER_UNKNOWN_CODE. No Git output is ever copied.
const GIT_CODE_MAP = new Map([
  ['E_GIT_SHA_INVALID', ['INVALID', 'E_EVIDENCE_SHA_INVALID']],
  ['E_GIT_PATH_UNSAFE', ['INVALID', 'E_EVIDENCE_PATH_UNSAFE']],
  ['E_GIT_NOT_COMMIT', ['INVALID', 'E_EVIDENCE_NOT_COMMIT']],
  ['E_GIT_PATH_MISSING', ['INVALID', 'E_EVIDENCE_PATH_MISSING']],
  ['E_GIT_NOT_REGULAR_BLOB', ['INVALID', 'E_EVIDENCE_NOT_REGULAR_BLOB']],
  ['E_GIT_NOT_BLOB', ['INVALID', 'E_EVIDENCE_NOT_BLOB']],
  ['E_GIT_TOO_LARGE', ['UNVERIFIABLE', 'E_EVIDENCE_TOO_LARGE']],
  ['E_GIT_OBJECT_MISSING', ['ERROR', 'E_EVIDENCE_OBJECT_UNAVAILABLE']],
  ['E_GIT_PATH_MISMATCH', ['ERROR', 'E_EVIDENCE_PATH_MISMATCH']],
  ['E_GIT_FAILED', ['ERROR', 'E_EVIDENCE_GIT_FAILED']],
  ['E_GIT_OUTPUT_INVALID', ['ERROR', 'E_EVIDENCE_GIT_OUTPUT_INVALID']],
  ['E_GIT_COMMIT_MALFORMED', ['ERROR', 'E_EVIDENCE_OBJECT_MALFORMED']],
  ['E_GIT_NOT_TREE', ['ERROR', 'E_EVIDENCE_OBJECT_MALFORMED']],
]);
// Failures produced by the verifier's own resolver wrapper.
const RESOLVER_THREW = 'E_EVIDENCE_RESOLVER_THREW';
const RESOLVER_MALFORMED = 'E_EVIDENCE_RESOLVER_MALFORMED';

const isPlainObject = (v) => v !== null && typeof v === 'object' && !isArray(v);
const isPosInt = (v) => isSafeInteger(v) && v > 0;
const isNonEmptyString = (v) => typeof v === 'string' && v.length > 0;
const isPrimitive = (v) => v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';

// Facts are small trees of plain objects; every level is visited, even one already frozen.
function deepFreeze(value) {
  if (value !== null && typeof value === 'object') {
    const values = objectValues(value);
    for (let i = 0; i < values.length; i++) deepFreeze(values[i]);
    freeze(value);
  }
  return value;
}

function result(status, code, kind, facts) {
  // One literal (defined, not assigned), so no inherited setter can intercept facts.
  return freeze(facts ? { status, code, kind, facts: deepFreeze(facts) } : { status, code, kind });
}

// failure: { ok: false, code } from the resolver, or { ok: false, evidence } from the wrapper.
function fromGit(failure, kind) {
  if (failure.evidence) return result('ERROR', failure.evidence, kind);
  const mapped = typeof failure.code === 'string' && apply(mapGet, GIT_CODE_MAP, [failure.code]);
  return mapped ? result(mapped[0], mapped[1], kind) : result('ERROR', 'E_EVIDENCE_RESOLVER_UNKNOWN_CODE', kind);
}

// ---- environment guard (A3.5b.2R.1) ----

// Intrinsics whose own properties the verifier (and repo-path.mjs) rely on at run time, plus
// the global bindings that name them. Their own property descriptors are recorded at load and
// compared on every guard check: a replaced, added or removed method, accessor or prototype
// property (e.g. Map.prototype.get, Object.freeze, Object.prototype pollution, an Array index
// setter or iterator) is detected.
// Hidden intrinsics reached by for...of, spread, split, sort and Set iteration (repo-path.mjs).
const ARRAY_ITERATOR_PROTOTYPE = getPrototypeOf([][Symbol.iterator]());
const ITERATOR_PROTOTYPE = getPrototypeOf(ARRAY_ITERATOR_PROTOTYPE);
const SET_ITERATOR_PROTOTYPE = getPrototypeOf(new Set()[Symbol.iterator]());
const MAP_ITERATOR_PROTOTYPE = getPrototypeOf(new Map()[Symbol.iterator]());
const STRING_ITERATOR_PROTOTYPE = getPrototypeOf(''[Symbol.iterator]());
const REGEXP_STRING_ITERATOR_PROTOTYPE = getPrototypeOf(/a/[Symbol.matchAll](''));
const GENERATOR_PROTOTYPE = getPrototypeOf(getPrototypeOf((function* g() {})()));
const GUARDED_HOLDERS = [
  Object, OBJECT_PROTOTYPE, Array, Array.prototype, Function.prototype, Number, Number.prototype,
  String, String.prototype, Boolean.prototype, Symbol, Symbol.prototype, RegExp, RegExp.prototype,
  Map, Map.prototype, Set, Set.prototype, Reflect, TypedArrayCtor, TypedArrayCtor.prototype,
  Uint8ArrayCtor, Uint8ArrayCtor.prototype, TextDecoderCtor, TextDecoderCtor.prototype,
  ITERATOR_PROTOTYPE, ARRAY_ITERATOR_PROTOTYPE, SET_ITERATOR_PROTOTYPE, MAP_ITERATOR_PROTOTYPE,
  STRING_ITERATOR_PROTOTYPE, REGEXP_STRING_ITERATOR_PROTOTYPE, GENERATOR_PROTOTYPE,
  // Used by the default Git resolver (git-object.mjs) to decode Git output.
  Buffer, Buffer.prototype, Math,
];
const GUARDED_GLOBALS = [
  'Object', 'Array', 'Function', 'Number', 'String', 'Boolean', 'Symbol', 'RegExp', 'Map', 'Set',
  'Reflect', 'Uint8Array', 'TextDecoder', 'TypeError', 'Buffer', 'Math',
  ...(hasOwn(globalThis, 'Iterator') ? ['Iterator'] : []),
];

function recordDescriptor(d) {
  const r = create(null);
  r.data = hasOwn(d, 'value');
  r.value = d.value;
  r.get = d.get;
  r.set = d.set;
  r.writable = d.writable;
  r.enumerable = d.enumerable;
  r.configurable = d.configurable;
  return freeze(r);
}

function recordHolder(holder, onlyKeys) {
  const keys = onlyKeys ?? ownKeys(holder);
  const descs = [];
  for (let i = 0; i < keys.length; i++) {
    const d = getOwnPropertyDescriptor(holder, keys[i]);
    if (d === undefined) throw new Error('verify-evidence: guarded intrinsic is missing a property');
    descs[i] = recordDescriptor(d);
  }
  return freeze({
    holder,
    all: onlyKeys === undefined,
    proto: getPrototypeOf(holder),
    extensible: isExtensible(holder),
    keys: freeze([...keys]),
    descs: freeze(descs),
  });
}

const GUARD = freeze([...GUARDED_HOLDERS.map((h) => recordHolder(h)), recordHolder(globalThis, GUARDED_GLOBALS)]);

function sameDescriptor(d, r) {
  if (d === undefined || hasOwn(d, 'value') !== r.data) return false;
  // Object.is, so NaN-valued constants (Number.NaN) compare equal to themselves.
  if (r.data) return is(d.value, r.value) && d.writable === r.writable && d.enumerable === r.enumerable && d.configurable === r.configurable;
  return d.get === r.get && d.set === r.set && d.enumerable === r.enumerable && d.configurable === r.configurable;
}

// True only when every guarded descriptor still matches the load-time record. Uses captured
// builtins, indexed loops and own data properties only.
function environmentIntact() {
  try {
    for (let h = 0; h < GUARD.length; h++) {
      const g = GUARD[h];
      // A changed [[Prototype]] (e.g. String.prototype re-parented) changes inherited lookups.
      if (getPrototypeOf(g.holder) !== g.proto || isExtensible(g.holder) !== g.extensible) return false;
      if (g.all) {
        const now = ownKeys(g.holder);
        if (now.length !== g.keys.length) return false;
        for (let i = 0; i < now.length; i++) if (now[i] !== g.keys[i]) return false;
      }
      for (let i = 0; i < g.keys.length; i++) {
        if (!sameDescriptor(getOwnPropertyDescriptor(g.holder, g.keys[i]), g.descs[i])) return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

const TAMPERED_CODE = 'E_EVIDENCE_ENVIRONMENT_TAMPERED';
const TAMPERED = result('ERROR', TAMPERED_CODE, null);
if (!environmentIntact()) throw new Error('verify-evidence: environment guard failed at load');

// ---- resolver answers (A3.5b.2R.1) ----

// Fields any resolver answer may carry; nothing else is read.
const RESULT_FIELDS = freeze(['ok', 'code', 'commit', 'path', 'mode', 'oid', 'treeOid', 'size', 'bytes']);

// A private copy of a genuine Uint8Array (subclasses such as Buffer included), made with
// captured TypedArray intrinsics so own properties on the original are never consulted.
function copyBytes(value) {
  if (apply(typedArrayTag, value, []) !== 'Uint8Array') return undefined;
  const copy = new Uint8ArrayCtor(apply(typedArrayLength, value, []));
  apply(typedArraySet, copy, [value]);
  return copy;
}

// Data-only snapshot of a resolver answer: plain object, each known field read once through its
// descriptor, primitives only (bytes copied). Accessors or other shapes return null (malformed).
function snapshotResult(r) {
  if (r === null || typeof r !== 'object' || isArray(r)) return null;
  const proto = getPrototypeOf(r);
  if (proto !== OBJECT_PROTOTYPE && proto !== null) return null;
  const out = create(null);
  for (let i = 0; i < RESULT_FIELDS.length; i++) {
    const key = RESULT_FIELDS[i];
    const d = getOwnPropertyDescriptor(r, key);
    if (d === undefined) continue;
    if (!hasOwn(d, 'value')) return null;
    if (d.value === undefined) continue; // same as absent
    if (key === 'bytes') {
      const bytes = copyBytes(d.value);
      if (bytes === undefined) return null;
      out.bytes = bytes;
    } else if (isPrimitive(d.value)) {
      out[key] = d.value;
    } else {
      return null;
    }
  }
  return freeze(out);
}

// ---- F1: stable, data-only EvidenceRef snapshot ----

// Returns { ref } (frozen null-prototype copy) or { fail } (result). Each producer property is
// read exactly once, through its property descriptor; a throwing trap propagates to verify().
function snapshotRef(input) {
  const invalid = (code) => ({ __proto__: null, fail: result('INVALID', code, null) });
  if (input === null || typeof input !== 'object' || isArray(input)) return invalid('E_EVIDENCE_REF_INVALID');
  const proto = getPrototypeOf(input);
  if (proto !== OBJECT_PROTOTYPE && proto !== null) return invalid('E_EVIDENCE_REF_INVALID');
  const keys = ownKeys(input);
  if (keys.length > MAX_REF_KEYS) return invalid('E_EVIDENCE_REF_INVALID');
  const ref = create(null);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (typeof key !== 'string') return invalid('E_EVIDENCE_REF_NOT_DATA');
    // The engine returns a fresh ordinary descriptor object, even for a Proxy.
    const d = getOwnPropertyDescriptor(input, key);
    if (d === undefined || !hasOwn(d, 'value') || d.enumerable !== true) return invalid('E_EVIDENCE_REF_NOT_DATA');
    if (!isPrimitive(d.value)) return invalid('E_EVIDENCE_REF_INVALID');
    ref[key] = d.value;
  }
  return { __proto__: null, ref: freeze(ref) };
}

// ---- trusted context validation (construction time; violations are caller bugs) ----

function requireSha(value, name) {
  if (!isSha(value)) throw new TypeError(`createEvidenceVerifier: ${name} must be a full lowercase SHA`);
}

// Each level is shallow-copied first (one read per field), then only the copy is validated and used.
function copySnapshot(input, i) {
  const bad = (what) => {
    throw new TypeError(`createEvidenceVerifier: ciSnapshots[${i}] ${what}`);
  };
  if (!isPlainObject(input)) bad(`must be an ${CI_SNAPSHOT_ENVELOPE} envelope`);
  const s = { ...input };
  if (s.envelope !== CI_SNAPSHOT_ENVELOPE) bad(`must be an ${CI_SNAPSHOT_ENVELOPE} envelope`);
  if (!isPlainObject(s.repository)) bad('repository must be an object');
  const repository = { ...s.repository };
  if (!isPosInt(repository.id)) bad('repository.id must be a positive integer');
  if (!isPlainObject(s.run)) bad('run must be an object');
  const r = { ...s.run };
  if (!isPosInt(r.id) || !isPosInt(r.run_attempt)) bad('run.id and run.run_attempt must be positive integers');
  if (!isNonEmptyString(r.event) || !isNonEmptyString(r.status)) bad('run.event and run.status must be strings');
  if (!(r.conclusion === null || typeof r.conclusion === 'string')) bad('run.conclusion must be a string or null');
  if (!isSha(r.head_sha)) bad('run.head_sha must be a full lowercase SHA');
  if (!isPosInt(r.head_repository_id)) bad('run.head_repository_id must be a positive integer');
  if (r.check_suite_id !== undefined && !isPosInt(r.check_suite_id)) bad('run.check_suite_id must be a positive integer');
  if (!isArray(s.jobs)) bad('jobs must be an array');
  const jobs = [...s.jobs].map((input, k) => {
    if (!isPlainObject(input)) bad(`jobs[${k}] must be an object`);
    const j = { ...input };
    if (!isPosInt(j.id) || !isPosInt(j.run_id) || !isPosInt(j.run_attempt)) bad(`jobs[${k}] id, run_id and run_attempt must be positive integers`);
    if (!isNonEmptyString(j.name) || !isNonEmptyString(j.status)) bad(`jobs[${k}] name and status must be strings`);
    if (!(j.conclusion === null || typeof j.conclusion === 'string')) bad(`jobs[${k}].conclusion must be a string or null`);
    if (!isSha(j.head_sha)) bad(`jobs[${k}].head_sha must be a full lowercase SHA`);
    if (j.check_suite_id !== undefined && !isPosInt(j.check_suite_id)) bad(`jobs[${k}].check_suite_id must be a positive integer`);
    return freeze({
      id: j.id, run_id: j.run_id, run_attempt: j.run_attempt, name: j.name, status: j.status,
      conclusion: j.conclusion, head_sha: j.head_sha, check_suite_id: j.check_suite_id,
    });
  });
  // Copy only the fields decisions use; `fetched` and other audit metadata are not kept.
  return freeze({
    repository: freeze({ id: repository.id }),
    run: freeze({
      id: r.id, run_attempt: r.run_attempt, event: r.event, status: r.status, conclusion: r.conclusion,
      head_sha: r.head_sha, head_repository_id: r.head_repository_id, check_suite_id: r.check_suite_id,
    }),
    jobs: freeze(jobs),
  });
}

export function createEvidenceVerifier({
  repoRoot,
  expectedCommit,
  expectedBase,
  repositoryId,
  acceptedEvents = ['pull_request'],
  ciSnapshots = [],
  resolver,
} = {}) {
  // A verifier is never built in a tampered environment.
  if (!environmentIntact()) throw new Error('createEvidenceVerifier: environment integrity check failed');
  if (!isNonEmptyString(repoRoot)) throw new TypeError('createEvidenceVerifier: repoRoot must be a non-empty string');
  requireSha(expectedCommit, 'expectedCommit');
  if (expectedBase !== undefined) requireSha(expectedBase, 'expectedBase');
  if (repositoryId !== undefined && !isPosInt(repositoryId)) {
    throw new TypeError('createEvidenceVerifier: repositoryId must be a positive integer');
  }
  // Context is copied by index into private arrays (caller-supplied code may run while reading it).
  const eventList = [];
  const eventCount = isArray(acceptedEvents) ? acceptedEvents.length : -1;
  if (!isSafeInteger(eventCount) || eventCount < 1 || eventCount > 64) {
    throw new TypeError('createEvidenceVerifier: acceptedEvents must be a non-empty array of strings');
  }
  for (let i = 0; i < eventCount; i++) {
    const event = acceptedEvents[i];
    if (!isNonEmptyString(event)) throw new TypeError('createEvidenceVerifier: acceptedEvents must be a non-empty array of strings');
    defineProperty(eventList, i, { __proto__: null, value: event, enumerable: true });
  }
  if (!isArray(ciSnapshots)) throw new TypeError('createEvidenceVerifier: ciSnapshots must be an array');
  const snapshotCount = ciSnapshots.length;
  const snapshotList = [];
  for (let i = 0; i < snapshotCount; i++) {
    defineProperty(snapshotList, i, { __proto__: null, value: copySnapshot(ciSnapshots[i], i), enumerable: true });
  }
  const git = resolver === undefined ? createGitObjectResolver({ repoRoot }) : resolver;
  if (!isPlainObject(git)) throw new TypeError(`createEvidenceVerifier: resolver must provide ${RESOLVER_METHODS.join(', ')}`);
  for (let i = 0; i < RESOLVER_METHODS.length; i++) {
    if (typeof git[RESOLVER_METHODS[i]] !== 'function') {
      throw new TypeError(`createEvidenceVerifier: resolver must provide ${RESOLVER_METHODS.join(', ')}`);
    }
  }
  // No caller-supplied code runs after this check while the private state below is built.
  if (!environmentIntact()) throw new Error('createEvidenceVerifier: environment integrity check failed');
  const snapshots = freeze(snapshotList);
  const events = new SetCtor(eventList);

  // INFO-3: never let a resolver exception or malformed answer look like success. The answer is
  // copied once into a data-only snapshot (see snapshotResult); nothing reads it again.
  function call(method, a, b) {
    let r;
    try {
      r = snapshotResult(b === undefined ? git[method](a) : git[method](a, b));
    } catch {
      return { __proto__: null, ok: false, evidence: RESOLVER_THREW };
    }
    // The resolver is foreign code: anything it armed (e.g. a self-removing inherited setter that
    // host code would fire later) must be caught now, before any further verifier or host code.
    if (!environmentIntact()) return { __proto__: null, ok: false, evidence: TAMPERED_CODE };
    if (r === null || typeof r.ok !== 'boolean') return { __proto__: null, ok: false, evidence: RESOLVER_MALFORMED };
    if (!r.ok) return { __proto__: null, ok: false, code: r.code };
    return r;
  }
  const malformed = (kind) => result('ERROR', RESOLVER_MALFORMED, kind);

  function checkSha(value, expected, kind) {
    if (!isSha(value)) return result('INVALID', 'E_EVIDENCE_SHA_INVALID', kind);
    if (value !== expected) return result('INVALID', 'E_EVIDENCE_SHA_MISMATCH', kind);
    return null;
  }

  function checkPath(value, kind) {
    if (typeof value !== 'string') return result('INVALID', 'E_EVIDENCE_REF_INVALID', kind);
    if (repoPathViolations(value).length > 0) return result('INVALID', 'E_EVIDENCE_PATH_UNSAFE', kind);
    return null;
  }

  function commitFacts(commit, kind) {
    const r = call('resolveCommit', commit);
    if (!r.ok) return { __proto__: null, fail: fromGit(r, kind) };
    if (r.commit !== commit) return { __proto__: null, fail: malformed(kind) };
    return { __proto__: null, commit };
  }

  function treeFacts(commit, kind) {
    const r = call('resolveCommitTree', commit);
    if (!r.ok) return { __proto__: null, fail: fromGit(r, kind) };
    if (r.commit !== commit || !isSha(r.treeOid)) return { __proto__: null, fail: malformed(kind) };
    return { __proto__: null, commit, treeOid: r.treeOid };
  }

  // Regular blob at commit/path; the returned entry must describe exactly what was asked.
  function blobFacts(commit, path, kind) {
    const r = call('resolveRegularBlob', commit, path);
    if (!r.ok) return { __proto__: null, fail: fromGit(r, kind), code: r.code };
    if (r.commit !== commit || r.path !== path || !isSha(r.oid) || !setContains(REGULAR_MODES, r.mode)) {
      return { __proto__: null, fail: malformed(kind) };
    }
    return { __proto__: null, commit, path, mode: r.mode, oid: r.oid };
  }

  function lineCount(bytes) {
    let n = 0;
    const length = apply(typedArrayLength, bytes, []);
    for (let i = 0; i < length; i++) if (bytes[i] === 0x0a) n++;
    if (length > 0 && bytes[length - 1] !== 0x0a) n++;
    return n;
  }

  const handlers = {
    repo_file(ref) {
      const k = 'repo_file';
      const bad = checkSha(ref.commit, expectedCommit, k) || checkPath(ref.path, k);
      if (bad) return bad;
      const b = blobFacts(ref.commit, ref.path, k);
      if (b.fail) return b.fail;
      return result('VERIFIED', null, k, { commit: b.commit, path: b.path, mode: b.mode, oid: b.oid });
    },

    repo_line(ref) {
      const k = 'repo_line';
      const bad = checkSha(ref.commit, expectedCommit, k) || checkPath(ref.path, k);
      if (bad) return bad;
      if (!isPosInt(ref.start_line) || !isPosInt(ref.end_line)) return result('INVALID', 'E_EVIDENCE_REF_INVALID', k);
      if (ref.start_line > ref.end_line) return result('INVALID', 'E_EVIDENCE_LINE_RANGE', k);
      const b = blobFacts(ref.commit, ref.path, k);
      if (b.fail) return b.fail;
      // INFO-4: read exactly the oid resolved for this commit and path.
      const r = call('readBlob', b.oid, REPO_LINE_MAX_BYTES);
      if (!r.ok) return fromGit(r, k);
      const bytes = r.bytes;
      if (r.oid !== b.oid || bytes === undefined || r.size !== apply(typedArrayLength, bytes, []) || r.size > REPO_LINE_MAX_BYTES) {
        return malformed(k);
      }
      if (apply(typedArrayIncludes, bytes, [0])) return result('INVALID', 'E_EVIDENCE_NOT_TEXT', k);
      try {
        apply(textDecoderDecode, new TextDecoderCtor('utf-8', { __proto__: null, fatal: true, ignoreBOM: true }), [bytes]);
      } catch {
        return result('INVALID', 'E_EVIDENCE_NOT_TEXT', k);
      }
      const lines = lineCount(bytes);
      if (ref.end_line > lines) return result('INVALID', 'E_EVIDENCE_LINE_OUT_OF_BOUNDS', k);
      return result('VERIFIED', null, k, {
        commit: b.commit, path: b.path, mode: b.mode, oid: b.oid, line_count: lines, start_line: ref.start_line, end_line: ref.end_line,
      });
    },

    git_commit(ref) {
      const k = 'git_commit';
      const bad = checkSha(ref.commit, expectedCommit, k);
      if (bad) return bad;
      const c = commitFacts(ref.commit, k);
      if (c.fail) return c.fail;
      return result('VERIFIED', null, k, { commit: c.commit });
    },

    git_diff(ref) {
      const k = 'git_diff';
      if (expectedBase === undefined) return result('UNVERIFIABLE', 'E_EVIDENCE_BASE_UNKNOWN', k);
      const bad = checkSha(ref.base_commit, expectedBase, k) || checkSha(ref.head_commit, expectedCommit, k);
      if (bad) return bad;
      if (!(ref.path === null || typeof ref.path === 'string')) return result('INVALID', 'E_EVIDENCE_REF_INVALID', k);
      if (ref.path === null) {
        // F2: whole-commit diff compares the verified root trees of both exact commits.
        const base = treeFacts(ref.base_commit, k);
        if (base.fail) return base.fail;
        const head = treeFacts(ref.head_commit, k);
        if (head.fail) return head.fail;
        if (base.treeOid === head.treeOid) return result('INVALID', 'E_EVIDENCE_DIFF_UNCHANGED', k);
        return result('VERIFIED', null, k, {
          base_commit: base.commit, head_commit: head.commit, path: null, base_tree: base.treeOid, head_tree: head.treeOid,
        });
      }
      const unsafe = checkPath(ref.path, k);
      if (unsafe) return unsafe;
      const base = commitFacts(ref.base_commit, k);
      if (base.fail) return base.fail;
      const head = commitFacts(ref.head_commit, k);
      if (head.fail) return head.fail;
      const side = (commit) => {
        const b = blobFacts(commit, ref.path, k);
        if (!b.fail) return { __proto__: null, state: 'BLOB', mode: b.mode, oid: b.oid };
        if (b.code === 'E_GIT_PATH_MISSING') return { __proto__: null, state: 'ABSENT' };
        if (b.code === 'E_GIT_NOT_REGULAR_BLOB') return { __proto__: null, state: 'SPECIAL' };
        return { __proto__: null, state: b.fail.status === 'ERROR' ? 'FAILED' : 'BROKEN', fail: b.fail };
      };
      // A failed base side wins anyway; stop before calling the resolver again.
      const from = side(base.commit);
      if (from.state === 'FAILED') return from.fail;
      const to = side(head.commit);
      if (to.state === 'FAILED') return to.fail;
      if (from.state === 'BROKEN') return from.fail;
      if (to.state === 'BROKEN') return to.fail;
      if (from.state === 'SPECIAL' || to.state === 'SPECIAL') return result('UNVERIFIABLE', 'E_EVIDENCE_DIFF_UNSUPPORTED_ENTRY', k);
      const facts = (change) => ({
        base_commit: base.commit,
        head_commit: head.commit,
        path: ref.path,
        change,
        base: from.state === 'BLOB' ? { mode: from.mode, oid: from.oid } : null,
        head: to.state === 'BLOB' ? { mode: to.mode, oid: to.oid } : null,
      });
      if (from.state === 'ABSENT' && to.state === 'ABSENT') return result('INVALID', 'E_EVIDENCE_DIFF_PATH_ABSENT', k);
      if (from.state === 'ABSENT') return result('VERIFIED', null, k, facts('added'));
      if (to.state === 'ABSENT') return result('VERIFIED', null, k, facts('deleted'));
      if (from.oid === to.oid && from.mode === to.mode) return result('INVALID', 'E_EVIDENCE_DIFF_UNCHANGED', k);
      return result('VERIFIED', null, k, facts('modified'));
    },

    test(ref) {
      const k = 'test';
      const bad = checkSha(ref.commit, expectedCommit, k) || checkPath(ref.file, k);
      if (bad) return bad;
      if (!isNonEmptyString(ref.name)) return result('INVALID', 'E_EVIDENCE_REF_INVALID', k);
      const b = blobFacts(ref.commit, ref.file, k);
      if (b.fail) return b.fail;
      // The test file exists, but its outcome needs trusted CI evidence (not available in V1).
      return result('UNVERIFIABLE', 'E_EVIDENCE_TEST_OUTCOME_UNVERIFIED', k);
    },

    ci_check(ref) {
      const k = 'ci_check';
      if (ref.provider !== 'github_actions') return result('INVALID', 'E_EVIDENCE_PROVIDER_MISMATCH', k);
      if (!isNonEmptyString(ref.check_name) || !matchesPattern(RUN_ID, ref.workflow_run_id)
        || !isPosInt(ref.run_attempt) || !setContains(CI_CONCLUSIONS, ref.conclusion)) {
        return result('INVALID', 'E_EVIDENCE_REF_INVALID', k);
      }
      const bad = checkSha(ref.commit, expectedCommit, k);
      if (bad) return bad;
      if (repositoryId === undefined) return result('UNVERIFIABLE', 'E_EVIDENCE_REPOSITORY_UNKNOWN', k);
      const matches = [];
      for (let i = 0; i < snapshots.length; i++) {
        const s = snapshots[i];
        if (`${s.run.id}` === ref.workflow_run_id && s.run.run_attempt === ref.run_attempt) defineProperty(matches, matches.length, { __proto__: null, value: s, enumerable: true });
      }
      if (matches.length === 0) return result('UNVERIFIABLE', 'E_EVIDENCE_SNAPSHOT_MISSING', k);
      if (matches.length > 1) return result('ERROR', 'E_EVIDENCE_SNAPSHOT_DUPLICATE', k);
      const snap = matches[0];
      if (snap.repository.id !== repositoryId) return result('INVALID', 'E_EVIDENCE_REPOSITORY_MISMATCH', k);
      if (snap.run.head_repository_id !== snap.repository.id) return result('UNVERIFIABLE', 'E_EVIDENCE_FORK', k);
      if (snap.run.head_sha !== ref.commit) return result('INVALID', 'E_EVIDENCE_SHA_MISMATCH', k);
      if (!setContains(events, snap.run.event)) return result('UNVERIFIABLE', 'E_EVIDENCE_EVENT_NOT_ACCEPTED', k);
      if (snap.run.status !== 'completed') return result('UNVERIFIABLE', 'E_EVIDENCE_CI_INCOMPLETE', k);
      const jobs = [];
      for (let i = 0; i < snap.jobs.length; i++) {
        if (snap.jobs[i].name === ref.check_name) defineProperty(jobs, jobs.length, { __proto__: null, value: snap.jobs[i], enumerable: true });
      }
      if (jobs.length === 0) return result('INVALID', 'E_EVIDENCE_CHECK_NOT_FOUND', k);
      if (jobs.length > 1) return result('INVALID', 'E_EVIDENCE_CHECK_AMBIGUOUS', k);
      const job = jobs[0];
      const suiteMismatch = job.check_suite_id !== undefined && snap.run.check_suite_id !== undefined && job.check_suite_id !== snap.run.check_suite_id;
      if (job.run_id !== snap.run.id || job.run_attempt !== snap.run.run_attempt || job.head_sha !== snap.run.head_sha || suiteMismatch) {
        return result('ERROR', 'E_EVIDENCE_SNAPSHOT_INCONSISTENT', k);
      }
      if (job.status !== 'completed') return result('UNVERIFIABLE', 'E_EVIDENCE_CI_INCOMPLETE', k);
      if (job.conclusion !== ref.conclusion) return result('INVALID', 'E_EVIDENCE_CONCLUSION_MISMATCH', k);
      // Facts come from the trusted snapshot only.
      return result('VERIFIED', null, k, {
        run_id: snap.run.id, run_attempt: snap.run.run_attempt, check_name: job.name, conclusion: job.conclusion, head_sha: snap.run.head_sha,
      });
    },

    http_probe() {
      return result('UNVERIFIABLE', 'E_EVIDENCE_KIND_UNSUPPORTED', 'http_probe');
    },

    schema_validation() {
      return result('UNVERIFIABLE', 'E_EVIDENCE_KIND_UNSUPPORTED', 'schema_validation');
    },
  };

  // Every path that can run foreign code (producer Proxy traps, the resolver) is bracketed by
  // the environment guard, so a result is only returned from an untampered environment.
  function verify(input) {
    if (!environmentIntact()) return TAMPERED;
    const r = verifyOnce(input);
    return environmentIntact() ? r : TAMPERED;
  }

  function verifyOnce(input) {
    let snap;
    try {
      snap = snapshotRef(input);
    } catch {
      return result('ERROR', 'E_EVIDENCE_REF_UNREADABLE', null);
    }
    if (snap.fail) return snap.fail;
    if (!environmentIntact()) return TAMPERED;
    const ref = snap.ref;
    if (typeof ref.kind !== 'string') return result('INVALID', 'E_EVIDENCE_REF_INVALID', null);
    if (!hasOwn(KIND_SET, ref.kind)) return result('INVALID', 'E_EVIDENCE_KIND_UNKNOWN', null);
    try {
      return handlers[ref.kind](ref);
    } catch {
      return result('ERROR', 'E_EVIDENCE_INTERNAL', ref.kind);
    }
  }

  // Aggregate over an evidence collection (A3.5b.2R.1). Never throws. The collection must be a
  // real Array (or a Proxy of one) whose length, read exactly once, is a safe integer from 0 to
  // MAX_REFS; anything else is a frozen ERROR aggregate with no results. Elements are read by
  // own numeric index (no iterator, no Array.prototype method, no inherited value). The
  // aggregate is VERIFIED only when there is at least one result and every result is VERIFIED.
  function verifyAll(refs) {
    if (!environmentIntact()) return rejectCollection(TAMPERED_CODE);
    let length;
    try {
      if (!isArray(refs)) return rejectCollection('E_EVIDENCE_COLLECTION_INVALID');
      length = refs.length;
    } catch {
      return rejectCollection('E_EVIDENCE_COLLECTION_UNREADABLE');
    }
    if (!isSafeInteger(length) || length < 0) return rejectCollection('E_EVIDENCE_COLLECTION_INVALID');
    if (length > MAX_REFS) return rejectCollection('E_EVIDENCE_COLLECTION_TOO_LARGE');

    // Built with defineProperty so no inherited index setter can intercept a write.
    const results = [];
    for (let i = 0; i < length; i++) {
      let r;
      try {
        r = hasOwn(refs, i) ? verify(refs[i]) : result('INVALID', 'E_EVIDENCE_REF_MISSING', null);
      } catch {
        r = result('ERROR', 'E_EVIDENCE_REF_UNREADABLE', null);
      }
      defineProperty(results, i, { __proto__: null, value: r, writable: false, enumerable: true, configurable: false });
    }
    const agg = aggregate(results, length);
    if (!environmentIntact()) return freeze({ status: 'ERROR', code: TAMPERED_CODE, results: agg.results, counts: agg.counts });
    return agg;
  }

  return freeze({ verify, verifyAll });
}

function rejectCollection(code) {
  return freeze({ status: 'ERROR', code, results: freeze([]), counts: freeze({ VERIFIED: 0, INVALID: 0, UNVERIFIABLE: 0, ERROR: 0 }) });
}

// Explicit fail-closed aggregation: no default status; every branch is decided from counts that
// were incremented for a known status, and any unexpected result is counted as ERROR.
function aggregate(results, length) {
  let verified = 0;
  let invalid = 0;
  let unverifiable = 0;
  let error = 0;
  for (let i = 0; i < length; i++) {
    const r = results[i];
    const status = r !== null && typeof r === 'object' && hasOwn(r, 'status') ? r.status : undefined;
    if (status === 'VERIFIED') verified++;
    else if (status === 'INVALID') invalid++;
    else if (status === 'UNVERIFIABLE') unverifiable++;
    else error++;
  }
  const counts = freeze({ VERIFIED: verified, INVALID: invalid, UNVERIFIABLE: unverifiable, ERROR: error });
  let status;
  let code = null;
  if (length === 0) {
    status = 'UNVERIFIABLE';
    code = 'E_EVIDENCE_NONE';
  } else if (error > 0) status = 'ERROR';
  else if (invalid > 0) status = 'INVALID';
  else if (unverifiable > 0) status = 'UNVERIFIABLE';
  else if (verified === length && verified > 0) status = 'VERIFIED';
  else status = 'ERROR';
  return freeze({ status, code, results: freeze(results), counts });
}
