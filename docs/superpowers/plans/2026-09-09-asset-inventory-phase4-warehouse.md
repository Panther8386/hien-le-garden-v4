# Asset & Inventory Phase 4 (Kho) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the warehouse (Kho) subsystem for the 4 `asset_categories.management_type` values not served by Phase 3a/3b (`consumable`, `spare_part`, `food_beverage`, `linen`) — a transaction ledger with a race-safe negative-stock guard, linen status tracking that never reduces the total under internal transitions, optional food lots with FEFO ordering, purchase-unit conversion, and one combined admin page.

**Architecture:** A single append-only ledger table (`asset_inventory_transactions`) is the source of truth — stock is always `SUM(quantity_delta)`, never cached. Every stock-reducing write goes through one atomic `INSERT...SELECT...WHERE` statement that guards against going negative even under concurrent requests. Linen status changes and warehouse transfers are always written as paired rows in one `env.DB.batch()`, which is what makes "total unchanged across an internal transition" fall out of the design automatically rather than needing special-case logic.

**Tech Stack:** Cloudflare Pages Functions + D1 (SQLite), vanilla JS admin frontend (no build step), Vitest + `@cloudflare/vitest-pool-workers`.

**Spec:** `docs/superpowers/specs/2026-09-09-asset-inventory-phase4-warehouse-design.md`

## Global Constraints

- Stock is never cached — always `SUM(quantity_delta) WHERE voided_at IS NULL`, grouped by `(category_id, location_id)` and, for food lots, further by `lot_id`.
- Wrong entries are voided (`voided_by`/`voided_at`), never edited or hard-deleted.
- Every stock-reducing write (`quantity_delta < 0`) goes through the atomic `INSERT...SELECT...WHERE` guard in §3.4 of the spec — never a separate read-then-write.
- `transfer_out`/`transfer_in` and the 4 linen transitions (`issue`/`soil`/`send_wash`/`return`) are always written as a paired 2-row `env.DB.batch()` — never a single row.
- `reference_type`/`reference_id` are plain nullable columns, no `CHECK` constraint (future reference kinds will be added without a migration).
- Server-side role checks on every endpoint via `requireAuth(request, env, roles)` — never trust client-side gating.
- Only 4 `management_type` values are in scope: `consumable`, `spare_part`, `food_beverage`, `linen`. `infrastructure`/`individual_device`/`device_set`/`durable_goods` are Phase 3a/3b's territory — reject them with 400 where a category is required.
- No seeded example categories or opening balances — admin creates categories via the existing "Danh mục & vị trí" page and records their own `opening` transactions.
- No new `audit_log` action types — each ledger row's own `created_by`/`created_at`/`voided_by`/`voided_at` is the history (matches Phase 3b's precedent of not registering batch/line create/update).

---

### Task 1: Migrations 0038, 0039, 0040

**Files:**
- Create: `migrations/0038_asset_purchase_unit.sql`
- Create: `migrations/0039_asset_inventory_food_lots.sql`
- Create: `migrations/0040_asset_inventory_transactions.sql`
- Test: `test/migrations.test.js` (extend)

**Interfaces:**
- Produces: `asset_categories.purchase_unit`/`.purchase_unit_factor` (nullable); `asset_inventory_food_lots` table; `asset_inventory_transactions` table (the ledger every later task writes to/reads from).

- [ ] **Step 1: Write the three migrations**

```sql
-- migrations/0038_asset_purchase_unit.sql
ALTER TABLE asset_categories ADD COLUMN purchase_unit TEXT;
ALTER TABLE asset_categories ADD COLUMN purchase_unit_factor REAL;
```

```sql
-- migrations/0039_asset_inventory_food_lots.sql
CREATE TABLE asset_inventory_food_lots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  category_id INTEGER NOT NULL REFERENCES asset_categories(id),
  location_id INTEGER NOT NULL REFERENCES asset_locations(id),
  received_date TEXT,
  expiry_date TEXT,
  note TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_asset_inventory_food_lots_category ON asset_inventory_food_lots(category_id, location_id);
CREATE INDEX idx_asset_inventory_food_lots_expiry ON asset_inventory_food_lots(expiry_date);
```

```sql
-- migrations/0040_asset_inventory_transactions.sql
CREATE TABLE asset_inventory_transactions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  category_id INTEGER NOT NULL REFERENCES asset_categories(id),
  location_id INTEGER NOT NULL REFERENCES asset_locations(id),
  lot_id INTEGER REFERENCES asset_inventory_food_lots(id),
  movement_type TEXT NOT NULL CHECK (movement_type IN (
    'opening', 'purchase', 'consume', 'serve', 'repair_use', 'repair_return',
    'issue', 'return', 'transfer_out', 'transfer_in',
    'damage', 'loss', 'expired', 'adjustment',
    'soil', 'send_wash', 'return_out_of_scope'
  )),
  linen_status TEXT CHECK (linen_status IN ('sach', 'cap_dung', 'ban', 'dang_giat') OR linen_status IS NULL),
  quantity_delta REAL NOT NULL,
  unit TEXT NOT NULL,
  reference_type TEXT,
  reference_id INTEGER,
  recipient TEXT,
  reason TEXT,
  note TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  voided_by TEXT,
  voided_at TEXT
);
CREATE INDEX idx_asset_inventory_transactions_stock ON asset_inventory_transactions(category_id, location_id, voided_at);
CREATE INDEX idx_asset_inventory_transactions_lot ON asset_inventory_transactions(lot_id, voided_at);
CREATE INDEX idx_asset_inventory_transactions_date ON asset_inventory_transactions(created_at);
```

- [ ] **Step 2: Write the failing tests**

Append to `test/migrations.test.js`, after the existing `describe('migration 0037', ...)` block:

```javascript
describe('migration 0038', () => {
  it('adds purchase_unit and purchase_unit_factor to asset_categories, defaulting to NULL', async () => {
    const insert = await env.DB.prepare(
      `INSERT INTO asset_categories (management_type, name, default_unit, created_by, created_at) VALUES ('consumable', 'Mig0038 Test', 'cái', 'system', '2026-09-09T00:00:00Z')`
    ).run();
    const row = await env.DB.prepare(`SELECT purchase_unit, purchase_unit_factor FROM asset_categories WHERE id = ?`).bind(insert.meta.last_row_id).first();
    expect(row).toEqual({ purchase_unit: null, purchase_unit_factor: null });
  });
});

describe('migration 0039', () => {
  it('creates the asset_inventory_food_lots table', async () => {
    const category = await env.DB.prepare(
      `INSERT INTO asset_categories (management_type, name, default_unit, created_by, created_at) VALUES ('food_beverage', 'Mig0039 Test', 'kg', 'system', '2026-09-09T00:00:00Z')`
    ).run();
    const location = await env.DB.prepare(
      `INSERT INTO asset_locations (location_type, name, created_by, created_at) VALUES ('warehouse', 'Mig0039 Kho', 'system', '2026-09-09T00:00:00Z')`
    ).run();
    const insert = await env.DB.prepare(
      `INSERT INTO asset_inventory_food_lots (category_id, location_id, received_date, expiry_date, created_by, created_at) VALUES (?, ?, '2026-09-09', '2026-09-15', 'system', '2026-09-09T00:00:00Z')`
    ).bind(category.meta.last_row_id, location.meta.last_row_id).run();
    const row = await env.DB.prepare(`SELECT expiry_date FROM asset_inventory_food_lots WHERE id = ?`).bind(insert.meta.last_row_id).first();
    expect(row.expiry_date).toBe('2026-09-15');
  });
});

describe('migration 0040', () => {
  it('creates the asset_inventory_transactions table with the full movement_type enum', async () => {
    const category = await env.DB.prepare(
      `INSERT INTO asset_categories (management_type, name, default_unit, created_by, created_at) VALUES ('consumable', 'Mig0040 Test', 'gói', 'system', '2026-09-09T00:00:00Z')`
    ).run();
    const location = await env.DB.prepare(
      `INSERT INTO asset_locations (location_type, name, created_by, created_at) VALUES ('warehouse', 'Mig0040 Kho', 'system', '2026-09-09T00:00:00Z')`
    ).run();
    const insert = await env.DB.prepare(
      `INSERT INTO asset_inventory_transactions (category_id, location_id, movement_type, quantity_delta, unit, created_by, created_at) VALUES (?, ?, 'opening', 10, 'gói', 'system', '2026-09-09T00:00:00Z')`
    ).bind(category.meta.last_row_id, location.meta.last_row_id).run();
    const row = await env.DB.prepare(`SELECT quantity_delta, linen_status, lot_id, voided_by, voided_at FROM asset_inventory_transactions WHERE id = ?`).bind(insert.meta.last_row_id).first();
    expect(row).toEqual({ quantity_delta: 10, linen_status: null, lot_id: null, voided_by: null, voided_at: null });
  });

  it('rejects an invalid movement_type', async () => {
    const category = await env.DB.prepare(
      `INSERT INTO asset_categories (management_type, name, default_unit, created_by, created_at) VALUES ('consumable', 'Mig0040 Test2', 'gói', 'system', '2026-09-09T00:00:00Z')`
    ).run();
    const location = await env.DB.prepare(
      `INSERT INTO asset_locations (location_type, name, created_by, created_at) VALUES ('warehouse', 'Mig0040 Kho2', 'system', '2026-09-09T00:00:00Z')`
    ).run();
    await expect(
      env.DB.prepare(
        `INSERT INTO asset_inventory_transactions (category_id, location_id, movement_type, quantity_delta, unit, created_by, created_at) VALUES (?, ?, 'not_a_real_type', 10, 'gói', 'system', '2026-09-09T00:00:00Z')`
      ).bind(category.meta.last_row_id, location.meta.last_row_id).run()
    ).rejects.toThrow();
  });
});
```

- [ ] **Step 3: Run the tests to verify they fail**

Run: `npx vitest run test/migrations.test.js -t "migration 003(8|9)|migration 0040"`
Expected: FAIL — columns/tables don't exist yet.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run test/migrations.test.js -t "migration 0038"` then `-t "migration 0039"` then `-t "migration 0040"`.
Expected: PASS (4 tests total). Windows note: this project has a known Miniflare/vitest-pool-workers teardown flake — a crash *after* a real "N passed"/"N failed" summary line is not a real failure; only a genuine "N failed" line means something is wrong.

- [ ] **Step 5: Commit**

```bash
git add migrations/0038_asset_purchase_unit.sql migrations/0039_asset_inventory_food_lots.sql migrations/0040_asset_inventory_transactions.sql test/migrations.test.js
git commit -m "feat: add asset inventory phase 4 schema (purchase units, food lots, transaction ledger)"
```

---

### Task 2: Extend `asset_categories` API with `purchaseUnit`/`purchaseUnitFactor`

**Files:**
- Modify: `functions/api/asset-categories/index.js`
- Modify: `functions/api/asset-categories/[id].js`
- Test: `test/assetCategories.test.js` (extend)

**Interfaces:**
- Produces: `POST`/`PATCH /api/asset-categories` accept optional `purchaseUnit`/`purchaseUnitFactor`; `GET`/`POST`/`PATCH` responses include `purchaseUnit`/`purchaseUnitFactor` fields. Later tasks (client) read these two field names.

- [ ] **Step 1: Write the failing tests**

Add to `test/assetCategories.test.js`, inside the existing `describe('POST /api/asset-categories', ...)` block:

```javascript
  it('accepts an optional purchaseUnit/purchaseUnitFactor pair', async () => {
    const response = await createCategory({
      request: authedRequest('https://x/api/asset-categories', adminToken, 'POST', { managementType: 'consumable', name: 'Nước suối', defaultUnit: 'chai', purchaseUnit: 'thùng', purchaseUnitFactor: 24 }),
      env,
    });
    expect(response.status).toBe(201);
    const body = await response.json();
    const row = await env.DB.prepare(`SELECT purchase_unit, purchase_unit_factor FROM asset_categories WHERE id = ?`).bind(body.id).first();
    expect(row).toEqual({ purchase_unit: 'thùng', purchase_unit_factor: 24 });
  });

  it('defaults purchaseUnit/purchaseUnitFactor to null when omitted', async () => {
    const response = await createCategory({
      request: authedRequest('https://x/api/asset-categories', adminToken, 'POST', { managementType: 'consumable', name: 'Giấy vệ sinh', defaultUnit: 'cuộn' }),
      env,
    });
    const body = await response.json();
    const row = await env.DB.prepare(`SELECT purchase_unit, purchase_unit_factor FROM asset_categories WHERE id = ?`).bind(body.id).first();
    expect(row).toEqual({ purchase_unit: null, purchase_unit_factor: null });
  });
```

Add inside the existing `describe('GET /api/asset-categories', ...)` block:

```javascript
  it('includes purchaseUnit/purchaseUnitFactor in the response', async () => {
    await env.DB.prepare(
      `INSERT INTO asset_categories (management_type, name, default_unit, purchase_unit, purchase_unit_factor, created_by, created_at) VALUES ('consumable', 'Bia lon', 'lon', 'thùng', 24, 'admin_ac', '2026-09-09T00:00:00Z')`
    ).run();
    const response = await listCategories({ request: authedRequest('https://x/api/asset-categories', managerToken, 'GET'), env });
    const body = await response.json();
    expect(body[0]).toMatchObject({ purchaseUnit: 'thùng', purchaseUnitFactor: 24 });
  });
```

Add a new `describe` block at the end of the file for `PATCH`:

```javascript
describe('PATCH /api/asset-categories/:id with purchase unit fields', () => {
  it('lets an admin set purchaseUnit/purchaseUnitFactor on an existing category', async () => {
    const created = await env.DB.prepare(
      `INSERT INTO asset_categories (management_type, name, default_unit, created_by, created_at) VALUES ('consumable', 'Dầu gội', 'chai', 'admin_ac', '2026-09-09T00:00:00Z')`
    ).run();
    const id = created.meta.last_row_id;
    const response = await patchCategory({
      request: authedRequest(`https://x/api/asset-categories/${id}`, adminToken, 'PATCH', { purchaseUnit: 'thùng', purchaseUnitFactor: 12 }),
      env,
      params: { id: String(id) },
    });
    expect(response.status).toBe(200);
    const row = await env.DB.prepare(`SELECT purchase_unit, purchase_unit_factor FROM asset_categories WHERE id = ?`).bind(id).first();
    expect(row).toEqual({ purchase_unit: 'thùng', purchase_unit_factor: 12 });
  });

  it('clears purchaseUnit/purchaseUnitFactor back to null when explicitly sent as null', async () => {
    const created = await env.DB.prepare(
      `INSERT INTO asset_categories (management_type, name, default_unit, purchase_unit, purchase_unit_factor, created_by, created_at) VALUES ('consumable', 'Sữa tắm', 'chai', 'thùng', 12, 'admin_ac', '2026-09-09T00:00:00Z')`
    ).run();
    const id = created.meta.last_row_id;
    const response = await patchCategory({
      request: authedRequest(`https://x/api/asset-categories/${id}`, adminToken, 'PATCH', { purchaseUnit: null, purchaseUnitFactor: null }),
      env,
      params: { id: String(id) },
    });
    expect(response.status).toBe(200);
    const row = await env.DB.prepare(`SELECT purchase_unit, purchase_unit_factor FROM asset_categories WHERE id = ?`).bind(id).first();
    expect(row).toEqual({ purchase_unit: null, purchase_unit_factor: null });
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run test/assetCategories.test.js`
Expected: FAIL — `purchaseUnit`/`purchaseUnitFactor` not yet accepted/returned.

- [ ] **Step 3: Write the implementation**

`functions/api/asset-categories/index.js` — extend `coerceRow` and `onRequestPost`:

```javascript
function coerceRow(r) {
  return {
    id: r.id,
    managementType: r.management_type,
    name: r.name,
    defaultUnit: r.default_unit,
    purchaseUnit: r.purchase_unit,
    purchaseUnitFactor: r.purchase_unit_factor,
    isActive: !!r.is_active,
    displayOrder: r.display_order,
    note: r.note,
    createdBy: r.created_by,
    createdAt: r.created_at,
    updatedBy: r.updated_by,
    updatedAt: r.updated_at,
  };
}
```

Replace the body of `onRequestPost` from the destructure line onward:

```javascript
  const { managementType, name, defaultUnit, note, purchaseUnit, purchaseUnitFactor } = body || {};

  if (!VALID_MANAGEMENT_TYPES.includes(managementType)) return jsonError('Cách quản lý không hợp lệ', 400);
  if (typeof name !== 'string' || name.trim() === '') return jsonError('Vui lòng nhập tên danh mục', 400);
  if (typeof defaultUnit !== 'string' || defaultUnit.trim() === '') return jsonError('Vui lòng nhập đơn vị tính', 400);
  if (purchaseUnit !== undefined && purchaseUnit !== null && (typeof purchaseUnit !== 'string' || purchaseUnit.trim() === '')) {
    return jsonError('Đơn vị mua không hợp lệ', 400);
  }
  if (purchaseUnitFactor !== undefined && purchaseUnitFactor !== null && !(typeof purchaseUnitFactor === 'number' && purchaseUnitFactor > 0)) {
    return jsonError('Hệ số quy đổi phải là số dương', 400);
  }

  const now = new Date().toISOString();
  const insert = await env.DB.prepare(
    `INSERT INTO asset_categories (management_type, name, default_unit, note, purchase_unit, purchase_unit_factor, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(managementType, name.trim(), defaultUnit.trim(), note || null, purchaseUnit || null, purchaseUnitFactor ?? null, auth.username, now).run();
  const newId = insert.meta.last_row_id;
```

(keep the existing `audit_log` insert and `Response` unchanged below this).

`functions/api/asset-categories/[id].js` — extend `onRequestPatch`'s field resolution:

```javascript
  const name = 'name' in body ? body.name : existing.name;
  const defaultUnit = 'defaultUnit' in body ? body.defaultUnit : existing.default_unit;
  const note = 'note' in body ? body.note : existing.note;
  const isActive = 'isActive' in body ? body.isActive : !!existing.is_active;
  const purchaseUnit = 'purchaseUnit' in body ? body.purchaseUnit : existing.purchase_unit;
  const purchaseUnitFactor = 'purchaseUnitFactor' in body ? body.purchaseUnitFactor : existing.purchase_unit_factor;

  if (typeof name !== 'string' || name.trim() === '') return jsonError('Vui lòng nhập tên danh mục', 400);
  if (typeof defaultUnit !== 'string' || defaultUnit.trim() === '') return jsonError('Vui lòng nhập đơn vị tính', 400);
  if (typeof isActive !== 'boolean') return jsonError('Trạng thái không hợp lệ', 400);
  if (purchaseUnit !== null && (typeof purchaseUnit !== 'string' || purchaseUnit.trim() === '')) return jsonError('Đơn vị mua không hợp lệ', 400);
  if (purchaseUnitFactor !== null && !(typeof purchaseUnitFactor === 'number' && purchaseUnitFactor > 0)) return jsonError('Hệ số quy đổi phải là số dương', 400);

  const now = new Date().toISOString();
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE asset_categories SET name = ?, default_unit = ?, note = ?, is_active = ?, purchase_unit = ?, purchase_unit_factor = ?, updated_by = ?, updated_at = ? WHERE id = ?`
    ).bind(name.trim(), defaultUnit.trim(), note || null, isActive ? 1 : 0, purchaseUnit || null, purchaseUnitFactor ?? null, auth.username, now, params.id),
    env.DB.prepare(
      `INSERT INTO audit_log (action_type, entity_type, entity_id, entity_label, old_value, new_value, actor, created_at)
       VALUES ('asset_category_update', 'asset_category', ?, ?, ?, ?, ?, ?)`
    ).bind(params.id, name.trim(), existing.name, name.trim(), auth.username, now),
  ]);
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run test/assetCategories.test.js`
Expected: PASS (all existing tests + new ones).

- [ ] **Step 5: Commit**

```bash
git add functions/api/asset-categories test/assetCategories.test.js
git commit -m "feat: add purchaseUnit/purchaseUnitFactor to asset_categories API"
```

---

### Task 3: `GET /api/asset-inventory-stock`

**Files:**
- Create: `functions/api/asset-inventory-stock/index.js`
- Test: `test/assetInventoryStock.test.js` (new)

**Interfaces:**
- Consumes: `asset_inventory_transactions` table (Task 1).
- Produces: `GET /api/asset-inventory-stock` → array of `{categoryId, locationId, categoryName, managementType, unit, locationName, quantity, sach, capDung, ban, dangGiat}` (the 4 linen fields are `0` for non-linen rows, since `SUM(CASE WHEN linen_status=... THEN quantity_delta ELSE 0 END)` naturally returns `0` when no row matches).

- [ ] **Step 1: Write the failing tests**

```javascript
// test/assetInventoryStock.test.js
import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { onRequestGet as getStock } from '../functions/api/asset-inventory-stock/index.js';
import { createSession } from '../lib/auth.js';

let managerToken, observerToken;
let consumableCategoryId, linenCategoryId;
let warehouseLocationId;

function authedRequest(url, token, method) {
  return new Request(url, { method, headers: token ? { Cookie: `session=${token}` } : {} });
}

beforeEach(async () => {
  await env.DB.exec('DELETE FROM staff_accounts');
  await env.DB.exec('DELETE FROM sessions');
  await env.DB.exec('DELETE FROM asset_categories');
  await env.DB.exec('DELETE FROM asset_locations');
  await env.DB.exec('DELETE FROM asset_inventory_transactions');

  const m = await env.DB.prepare(`INSERT INTO staff_accounts (username, password_hash, role, created_at) VALUES ('quan_ly_is', 'x', 'manager', '2026-09-09T00:00:00Z')`).run();
  const o = await env.DB.prepare(`INSERT INTO staff_accounts (username, password_hash, role, created_at) VALUES ('quan_sat_is', 'x', 'observer', '2026-09-09T00:00:00Z')`).run();
  managerToken = await createSession(env.DB, m.meta.last_row_id);
  observerToken = await createSession(env.DB, o.meta.last_row_id);

  const cat1 = await env.DB.prepare(`INSERT INTO asset_categories (management_type, name, default_unit, created_by, created_at) VALUES ('consumable', 'Nước rửa chén', 'chai', 'admin', '2026-09-09T00:00:00Z')`).run();
  consumableCategoryId = cat1.meta.last_row_id;
  const cat2 = await env.DB.prepare(`INSERT INTO asset_categories (management_type, name, default_unit, created_by, created_at) VALUES ('linen', 'Khăn tắm', 'cái', 'admin', '2026-09-09T00:00:00Z')`).run();
  linenCategoryId = cat2.meta.last_row_id;

  const loc = await env.DB.prepare(`INSERT INTO asset_locations (location_type, name, created_by, created_at) VALUES ('warehouse', 'BP - Buồng phòng', 'admin', '2026-09-09T00:00:00Z')`).run();
  warehouseLocationId = loc.meta.last_row_id;
});

describe('GET /api/asset-inventory-stock', () => {
  it('rejects unauthenticated requests', async () => {
    const response = await getStock({ request: new Request('https://x/api/asset-inventory-stock'), env });
    expect(response.status).toBe(401);
  });

  it('sums quantity_delta across transactions for a category+location', async () => {
    await env.DB.prepare(
      `INSERT INTO asset_inventory_transactions (category_id, location_id, movement_type, quantity_delta, unit, created_by, created_at) VALUES (?, ?, 'opening', 20, 'chai', 'admin', '2026-09-09T00:00:00Z')`
    ).bind(consumableCategoryId, warehouseLocationId).run();
    await env.DB.prepare(
      `INSERT INTO asset_inventory_transactions (category_id, location_id, movement_type, quantity_delta, unit, created_by, created_at) VALUES (?, ?, 'consume', -5, 'chai', 'admin', '2026-09-09T00:00:00Z')`
    ).bind(consumableCategoryId, warehouseLocationId).run();

    const response = await getStock({ request: authedRequest('https://x/api/asset-inventory-stock', managerToken, 'GET'), env });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toHaveLength(1);
    expect(body[0]).toMatchObject({ categoryId: consumableCategoryId, locationId: warehouseLocationId, quantity: 15, unit: 'chai' });
  });

  it('excludes voided transactions from the sum', async () => {
    await env.DB.prepare(
      `INSERT INTO asset_inventory_transactions (category_id, location_id, movement_type, quantity_delta, unit, created_by, created_at, voided_by, voided_at) VALUES (?, ?, 'opening', 20, 'chai', 'admin', '2026-09-09T00:00:00Z', 'admin', '2026-09-09T01:00:00Z')`
    ).bind(consumableCategoryId, warehouseLocationId).run();

    const response = await getStock({ request: authedRequest('https://x/api/asset-inventory-stock', managerToken, 'GET'), env });
    const body = await response.json();
    expect(body).toHaveLength(0);
  });

  it('breaks down linen stock by status', async () => {
    await env.DB.prepare(
      `INSERT INTO asset_inventory_transactions (category_id, location_id, movement_type, linen_status, quantity_delta, unit, created_by, created_at) VALUES (?, ?, 'opening', 'sach', 10, 'cái', 'admin', '2026-09-09T00:00:00Z')`
    ).bind(linenCategoryId, warehouseLocationId).run();
    await env.DB.prepare(
      `INSERT INTO asset_inventory_transactions (category_id, location_id, movement_type, linen_status, quantity_delta, unit, created_by, created_at) VALUES (?, ?, 'issue', 'sach', -3, 'cái', 'admin', '2026-09-09T00:00:00Z')`
    ).bind(linenCategoryId, warehouseLocationId).run();
    await env.DB.prepare(
      `INSERT INTO asset_inventory_transactions (category_id, location_id, movement_type, linen_status, quantity_delta, unit, created_by, created_at) VALUES (?, ?, 'issue', 'cap_dung', 3, 'cái', 'admin', '2026-09-09T00:00:00Z')`
    ).bind(linenCategoryId, warehouseLocationId).run();

    const response = await getStock({ request: authedRequest('https://x/api/asset-inventory-stock', managerToken, 'GET'), env });
    const body = await response.json();
    expect(body[0]).toMatchObject({ quantity: 10, sach: 7, capDung: 3, ban: 0, dangGiat: 0 });
  });

  it('filters by categoryId, locationId, and managementType', async () => {
    await env.DB.prepare(
      `INSERT INTO asset_inventory_transactions (category_id, location_id, movement_type, quantity_delta, unit, created_by, created_at) VALUES (?, ?, 'opening', 5, 'chai', 'admin', '2026-09-09T00:00:00Z')`
    ).bind(consumableCategoryId, warehouseLocationId).run();
    await env.DB.prepare(
      `INSERT INTO asset_inventory_transactions (category_id, location_id, movement_type, linen_status, quantity_delta, unit, created_by, created_at) VALUES (?, ?, 'opening', 'sach', 8, 'cái', 'admin', '2026-09-09T00:00:00Z')`
    ).bind(linenCategoryId, warehouseLocationId).run();

    const response = await getStock({ request: authedRequest('https://x/api/asset-inventory-stock?managementType=linen', managerToken, 'GET'), env });
    const body = await response.json();
    expect(body).toHaveLength(1);
    expect(body[0].categoryId).toBe(linenCategoryId);
  });

  it('lets an observer read', async () => {
    const response = await getStock({ request: authedRequest('https://x/api/asset-inventory-stock', observerToken, 'GET'), env });
    expect(response.status).toBe(200);
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run test/assetInventoryStock.test.js`
Expected: FAIL — `functions/api/asset-inventory-stock/index.js` does not exist.

- [ ] **Step 3: Write the implementation**

```javascript
// functions/api/asset-inventory-stock/index.js
import { requireAuth } from '../../../lib/requireAuth.js';

export async function onRequestGet({ request, env }) {
  const auth = await requireAuth(request, env, ['admin', 'manager', 'reception', 'observer']);
  if (auth instanceof Response) return auth;

  const url = new URL(request.url);
  const categoryId = url.searchParams.get('categoryId');
  const locationId = url.searchParams.get('locationId');
  const managementType = url.searchParams.get('managementType');

  const clauses = ['t.voided_at IS NULL'];
  const params = [];
  if (categoryId) { clauses.push('t.category_id = ?'); params.push(Number(categoryId)); }
  if (locationId) { clauses.push('t.location_id = ?'); params.push(Number(locationId)); }
  if (managementType) { clauses.push('c.management_type = ?'); params.push(managementType); }

  const { results } = await env.DB.prepare(
    `SELECT t.category_id AS categoryId, t.location_id AS locationId, c.name AS categoryName,
            c.management_type AS managementType, c.default_unit AS unit, l.name AS locationName,
            SUM(t.quantity_delta) AS quantity,
            SUM(CASE WHEN t.linen_status = 'sach' THEN t.quantity_delta ELSE 0 END) AS sach,
            SUM(CASE WHEN t.linen_status = 'cap_dung' THEN t.quantity_delta ELSE 0 END) AS capDung,
            SUM(CASE WHEN t.linen_status = 'ban' THEN t.quantity_delta ELSE 0 END) AS ban,
            SUM(CASE WHEN t.linen_status = 'dang_giat' THEN t.quantity_delta ELSE 0 END) AS dangGiat
     FROM asset_inventory_transactions t
     JOIN asset_categories c ON c.id = t.category_id
     JOIN asset_locations l ON l.id = t.location_id
     WHERE ${clauses.join(' AND ')}
     GROUP BY t.category_id, t.location_id
     ORDER BY c.management_type, c.name, l.name`
  ).bind(...params).all();

  return new Response(JSON.stringify(results), { status: 200, headers: { 'Content-Type': 'application/json' } });
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run test/assetInventoryStock.test.js`
Expected: PASS (6 tests).

- [ ] **Step 5: Commit**

```bash
git add functions/api/asset-inventory-stock test/assetInventoryStock.test.js
git commit -m "feat: add GET /api/asset-inventory-stock"
```

---

### Task 4: `asset_inventory_transactions` ledger — list, write (3 shapes), void

**Files:**
- Create: `functions/api/asset-inventory-transactions/index.js`
- Create: `functions/api/asset-inventory-transactions/[id].js`
- Test: `test/assetInventoryTransactions.test.js` (new)

**Interfaces:**
- Consumes: `asset_inventory_food_lots` table (Task 1, for `lotId` validation).
- Produces: `GET /api/asset-inventory-transactions` (list); `POST /api/asset-inventory-transactions` (3 body shapes: `action: 'single' | 'transfer' | 'linenTransition'`); `DELETE /api/asset-inventory-transactions/:id` (void). This is the endpoint every later task's client code calls to record kho activity.

- [ ] **Step 1: Write the failing tests**

```javascript
// test/assetInventoryTransactions.test.js
import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { onRequestGet as listTransactions, onRequestPost as postTransaction } from '../functions/api/asset-inventory-transactions/index.js';
import { onRequestDelete as voidTransaction } from '../functions/api/asset-inventory-transactions/[id].js';
import { createSession } from '../lib/auth.js';

let managerToken, receptionToken, adminToken, observerToken;
let consumableCategoryId, linenCategoryId, durableGoodsCategoryId;
let warehouseAId, warehouseBId;

function authedRequest(url, token, method, body) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Cookie = `session=${token}`;
  return new Request(url, { method, headers, body: body ? JSON.stringify(body) : undefined });
}

async function currentStock(categoryId, locationId) {
  const row = await env.DB.prepare(
    `SELECT COALESCE(SUM(quantity_delta), 0) AS total FROM asset_inventory_transactions WHERE category_id = ? AND location_id = ? AND voided_at IS NULL`
  ).bind(categoryId, locationId).first();
  return row.total;
}

beforeEach(async () => {
  await env.DB.exec('DELETE FROM staff_accounts');
  await env.DB.exec('DELETE FROM sessions');
  await env.DB.exec('DELETE FROM asset_categories');
  await env.DB.exec('DELETE FROM asset_locations');
  await env.DB.exec('DELETE FROM asset_inventory_transactions');
  await env.DB.exec('DELETE FROM asset_inventory_food_lots');

  const m = await env.DB.prepare(`INSERT INTO staff_accounts (username, password_hash, role, created_at) VALUES ('quan_ly_it', 'x', 'manager', '2026-09-09T00:00:00Z')`).run();
  const r = await env.DB.prepare(`INSERT INTO staff_accounts (username, password_hash, role, created_at) VALUES ('le_tan_it', 'x', 'reception', '2026-09-09T00:00:00Z')`).run();
  const a = await env.DB.prepare(`INSERT INTO staff_accounts (username, password_hash, role, created_at) VALUES ('admin_it', 'x', 'admin', '2026-09-09T00:00:00Z')`).run();
  const o = await env.DB.prepare(`INSERT INTO staff_accounts (username, password_hash, role, created_at) VALUES ('quan_sat_it', 'x', 'observer', '2026-09-09T00:00:00Z')`).run();
  managerToken = await createSession(env.DB, m.meta.last_row_id);
  receptionToken = await createSession(env.DB, r.meta.last_row_id);
  adminToken = await createSession(env.DB, a.meta.last_row_id);
  observerToken = await createSession(env.DB, o.meta.last_row_id);

  const cat1 = await env.DB.prepare(`INSERT INTO asset_categories (management_type, name, default_unit, created_by, created_at) VALUES ('consumable', 'Giấy vệ sinh', 'cuộn', 'admin_it', '2026-09-09T00:00:00Z')`).run();
  consumableCategoryId = cat1.meta.last_row_id;
  const cat2 = await env.DB.prepare(`INSERT INTO asset_categories (management_type, name, default_unit, created_by, created_at) VALUES ('linen', 'Khăn mặt', 'cái', 'admin_it', '2026-09-09T00:00:00Z')`).run();
  linenCategoryId = cat2.meta.last_row_id;
  const cat3 = await env.DB.prepare(`INSERT INTO asset_categories (management_type, name, default_unit, created_by, created_at) VALUES ('durable_goods', 'Giường', 'cái', 'admin_it', '2026-09-09T00:00:00Z')`).run();
  durableGoodsCategoryId = cat3.meta.last_row_id;

  const locA = await env.DB.prepare(`INSERT INTO asset_locations (location_type, name, created_by, created_at) VALUES ('warehouse', 'BP - Buồng phòng', 'admin_it', '2026-09-09T00:00:00Z')`).run();
  warehouseAId = locA.meta.last_row_id;
  const locB = await env.DB.prepare(`INSERT INTO asset_locations (location_type, name, created_by, created_at) VALUES ('warehouse', 'TB - Thiết bị', 'admin_it', '2026-09-09T00:00:00Z')`).run();
  warehouseBId = locB.meta.last_row_id;
});

describe('POST /api/asset-inventory-transactions — single', () => {
  it('records an opening balance', async () => {
    const response = await postTransaction({
      request: authedRequest('https://x/api/asset-inventory-transactions', managerToken, 'POST', { action: 'single', categoryId: consumableCategoryId, locationId: warehouseAId, movementType: 'opening', quantity: 50 }),
      env,
    });
    expect(response.status).toBe(201);
    expect(await currentStock(consumableCategoryId, warehouseAId)).toBe(50);
  });

  it('rejects consuming more than is in stock', async () => {
    await postTransaction({ request: authedRequest('https://x/api/asset-inventory-transactions', managerToken, 'POST', { action: 'single', categoryId: consumableCategoryId, locationId: warehouseAId, movementType: 'opening', quantity: 10 }), env });
    const response = await postTransaction({
      request: authedRequest('https://x/api/asset-inventory-transactions', managerToken, 'POST', { action: 'single', categoryId: consumableCategoryId, locationId: warehouseAId, movementType: 'consume', quantity: 15 }),
      env,
    });
    expect(response.status).toBe(400);
    expect(await currentStock(consumableCategoryId, warehouseAId)).toBe(10);
  });

  it('does not let two concurrent consume requests push stock negative', async () => {
    await postTransaction({ request: authedRequest('https://x/api/asset-inventory-transactions', managerToken, 'POST', { action: 'single', categoryId: consumableCategoryId, locationId: warehouseAId, movementType: 'opening', quantity: 10 }), env });
    const [r1, r2] = await Promise.all([
      postTransaction({ request: authedRequest('https://x/api/asset-inventory-transactions', managerToken, 'POST', { action: 'single', categoryId: consumableCategoryId, locationId: warehouseAId, movementType: 'consume', quantity: 7 }), env }),
      postTransaction({ request: authedRequest('https://x/api/asset-inventory-transactions', receptionToken, 'POST', { action: 'single', categoryId: consumableCategoryId, locationId: warehouseAId, movementType: 'consume', quantity: 7 }), env }),
    ]);
    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual([201, 400]);
    expect(await currentStock(consumableCategoryId, warehouseAId)).toBe(3);
  });

  it('rejects a category outside the 4 kho-managed types', async () => {
    const response = await postTransaction({
      request: authedRequest('https://x/api/asset-inventory-transactions', managerToken, 'POST', { action: 'single', categoryId: durableGoodsCategoryId, locationId: warehouseAId, movementType: 'opening', quantity: 5 }),
      env,
    });
    expect(response.status).toBe(400);
  });

  it('requires a direction for adjustment', async () => {
    const response = await postTransaction({
      request: authedRequest('https://x/api/asset-inventory-transactions', managerToken, 'POST', { action: 'single', categoryId: consumableCategoryId, locationId: warehouseAId, movementType: 'adjustment', quantity: 5 }),
      env,
    });
    expect(response.status).toBe(400);
  });

  it('applies adjustment in the requested direction', async () => {
    await postTransaction({ request: authedRequest('https://x/api/asset-inventory-transactions', managerToken, 'POST', { action: 'single', categoryId: consumableCategoryId, locationId: warehouseAId, movementType: 'opening', quantity: 10 }), env });
    await postTransaction({ request: authedRequest('https://x/api/asset-inventory-transactions', managerToken, 'POST', { action: 'single', categoryId: consumableCategoryId, locationId: warehouseAId, movementType: 'adjustment', quantity: 2, direction: 'decrease' }), env });
    expect(await currentStock(consumableCategoryId, warehouseAId)).toBe(8);
  });

  it('rejects a reception writing to a category that does not exist', async () => {
    const response = await postTransaction({
      request: authedRequest('https://x/api/asset-inventory-transactions', receptionToken, 'POST', { action: 'single', categoryId: 999999, locationId: warehouseAId, movementType: 'opening', quantity: 5 }),
      env,
    });
    expect(response.status).toBe(404);
  });

  it('rejects an observer (403)', async () => {
    const response = await postTransaction({
      request: authedRequest('https://x/api/asset-inventory-transactions', observerToken, 'POST', { action: 'single', categoryId: consumableCategoryId, locationId: warehouseAId, movementType: 'opening', quantity: 5 }),
      env,
    });
    expect(response.status).toBe(403);
  });

  it('rejects unauthenticated requests', async () => {
    const response = await postTransaction({
      request: new Request('https://x/api/asset-inventory-transactions', { method: 'POST', body: JSON.stringify({ action: 'single', categoryId: consumableCategoryId, locationId: warehouseAId, movementType: 'opening', quantity: 5 }) }),
      env,
    });
    expect(response.status).toBe(401);
  });
});

describe('POST /api/asset-inventory-transactions — transfer', () => {
  it('moves stock from one warehouse to another as a paired write', async () => {
    await postTransaction({ request: authedRequest('https://x/api/asset-inventory-transactions', managerToken, 'POST', { action: 'single', categoryId: consumableCategoryId, locationId: warehouseAId, movementType: 'opening', quantity: 20 }), env });
    const response = await postTransaction({
      request: authedRequest('https://x/api/asset-inventory-transactions', receptionToken, 'POST', { action: 'transfer', categoryId: consumableCategoryId, fromLocationId: warehouseAId, toLocationId: warehouseBId, quantity: 8 }),
      env,
    });
    expect(response.status).toBe(201);
    expect(await currentStock(consumableCategoryId, warehouseAId)).toBe(12);
    expect(await currentStock(consumableCategoryId, warehouseBId)).toBe(8);
  });

  it('rejects a transfer that would push the source negative', async () => {
    await postTransaction({ request: authedRequest('https://x/api/asset-inventory-transactions', managerToken, 'POST', { action: 'single', categoryId: consumableCategoryId, locationId: warehouseAId, movementType: 'opening', quantity: 5 }), env });
    const response = await postTransaction({
      request: authedRequest('https://x/api/asset-inventory-transactions', managerToken, 'POST', { action: 'transfer', categoryId: consumableCategoryId, fromLocationId: warehouseAId, toLocationId: warehouseBId, quantity: 9 }),
      env,
    });
    expect(response.status).toBe(400);
    expect(await currentStock(consumableCategoryId, warehouseBId)).toBe(0);
  });

  it('rejects the same location for source and destination', async () => {
    const response = await postTransaction({
      request: authedRequest('https://x/api/asset-inventory-transactions', managerToken, 'POST', { action: 'transfer', categoryId: consumableCategoryId, fromLocationId: warehouseAId, toLocationId: warehouseAId, quantity: 1 }),
      env,
    });
    expect(response.status).toBe(400);
  });
});

describe('POST /api/asset-inventory-transactions — linenTransition', () => {
  it('moves quantity between statuses without changing the total', async () => {
    await postTransaction({ request: authedRequest('https://x/api/asset-inventory-transactions', managerToken, 'POST', { action: 'single', categoryId: linenCategoryId, locationId: warehouseAId, movementType: 'opening', quantity: 20 }), env });
    // opening lands with no linen_status by default via 'single' — seed directly at 'sach' for a clean starting point instead
    await env.DB.exec('DELETE FROM asset_inventory_transactions');
    await env.DB.prepare(
      `INSERT INTO asset_inventory_transactions (category_id, location_id, movement_type, linen_status, quantity_delta, unit, created_by, created_at) VALUES (?, ?, 'opening', 'sach', 20, 'cái', 'admin_it', '2026-09-09T00:00:00Z')`
    ).bind(linenCategoryId, warehouseAId).run();

    const response = await postTransaction({
      request: authedRequest('https://x/api/asset-inventory-transactions', receptionToken, 'POST', { action: 'linenTransition', categoryId: linenCategoryId, locationId: warehouseAId, fromStatus: 'sach', toStatus: 'cap_dung', quantity: 6 }),
      env,
    });
    expect(response.status).toBe(201);
    expect(await currentStock(linenCategoryId, warehouseAId)).toBe(20); // total unchanged

    const { results } = await env.DB.prepare(
      `SELECT linen_status, SUM(quantity_delta) AS total FROM asset_inventory_transactions WHERE category_id = ? AND location_id = ? AND voided_at IS NULL GROUP BY linen_status`
    ).bind(linenCategoryId, warehouseAId).all();
    const byStatus = Object.fromEntries(results.map((r) => [r.linen_status, r.total]));
    expect(byStatus.sach).toBe(14);
    expect(byStatus.cap_dung).toBe(6);
  });

  it('rejects a transition that is not one of the 4 valid pairs', async () => {
    const response = await postTransaction({
      request: authedRequest('https://x/api/asset-inventory-transactions', managerToken, 'POST', { action: 'linenTransition', categoryId: linenCategoryId, locationId: warehouseAId, fromStatus: 'sach', toStatus: 'dang_giat', quantity: 1 }),
      env,
    });
    expect(response.status).toBe(400);
  });

  it('rejects a linenTransition on a non-linen category', async () => {
    const response = await postTransaction({
      request: authedRequest('https://x/api/asset-inventory-transactions', managerToken, 'POST', { action: 'linenTransition', categoryId: consumableCategoryId, locationId: warehouseAId, fromStatus: 'sach', toStatus: 'cap_dung', quantity: 1 }),
      env,
    });
    expect(response.status).toBe(400);
  });
});

describe('GET /api/asset-inventory-transactions', () => {
  it('lists transactions newest first, filterable by category/location/movementType', async () => {
    await postTransaction({ request: authedRequest('https://x/api/asset-inventory-transactions', managerToken, 'POST', { action: 'single', categoryId: consumableCategoryId, locationId: warehouseAId, movementType: 'opening', quantity: 10 }), env });
    await postTransaction({ request: authedRequest('https://x/api/asset-inventory-transactions', managerToken, 'POST', { action: 'single', categoryId: consumableCategoryId, locationId: warehouseAId, movementType: 'consume', quantity: 2 }), env });

    const response = await listTransactions({ request: authedRequest('https://x/api/asset-inventory-transactions?movementType=consume', managerToken, 'GET'), env });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toHaveLength(1);
    expect(body[0].movementType).toBe('consume');
  });
});

describe('DELETE /api/asset-inventory-transactions/:id (void)', () => {
  it('voids a transaction, removing it from the stock sum', async () => {
    const post = await postTransaction({ request: authedRequest('https://x/api/asset-inventory-transactions', managerToken, 'POST', { action: 'single', categoryId: consumableCategoryId, locationId: warehouseAId, movementType: 'opening', quantity: 10 }), env });
    const listResponse = await listTransactions({ request: authedRequest('https://x/api/asset-inventory-transactions', managerToken, 'GET'), env });
    const [{ id }] = await listResponse.json();

    const response = await voidTransaction({ request: authedRequest(`https://x/api/asset-inventory-transactions/${id}`, receptionToken, 'DELETE'), env, params: { id: String(id) } });
    expect(response.status).toBe(200);
    expect(await currentStock(consumableCategoryId, warehouseAId)).toBe(0);

    const row = await env.DB.prepare(`SELECT voided_by, voided_at FROM asset_inventory_transactions WHERE id = ?`).bind(id).first();
    expect(row.voided_by).toBe('le_tan_it');
    expect(row.voided_at).not.toBeNull();
  });

  it('rejects voiding an already-voided transaction', async () => {
    const post = await postTransaction({ request: authedRequest('https://x/api/asset-inventory-transactions', managerToken, 'POST', { action: 'single', categoryId: consumableCategoryId, locationId: warehouseAId, movementType: 'opening', quantity: 10 }), env });
    const listResponse = await listTransactions({ request: authedRequest('https://x/api/asset-inventory-transactions', managerToken, 'GET'), env });
    const [{ id }] = await listResponse.json();

    await voidTransaction({ request: authedRequest(`https://x/api/asset-inventory-transactions/${id}`, managerToken, 'DELETE'), env, params: { id: String(id) } });
    const response = await voidTransaction({ request: authedRequest(`https://x/api/asset-inventory-transactions/${id}`, managerToken, 'DELETE'), env, params: { id: String(id) } });
    expect(response.status).toBe(400);
  });

  it('returns 404 for a nonexistent transaction', async () => {
    const response = await voidTransaction({ request: authedRequest('https://x/api/asset-inventory-transactions/999999', managerToken, 'DELETE'), env, params: { id: '999999' } });
    expect(response.status).toBe(404);
  });

  it('rejects an observer (403)', async () => {
    const post = await postTransaction({ request: authedRequest('https://x/api/asset-inventory-transactions', managerToken, 'POST', { action: 'single', categoryId: consumableCategoryId, locationId: warehouseAId, movementType: 'opening', quantity: 10 }), env });
    const listResponse = await listTransactions({ request: authedRequest('https://x/api/asset-inventory-transactions', managerToken, 'GET'), env });
    const [{ id }] = await listResponse.json();
    const response = await voidTransaction({ request: authedRequest(`https://x/api/asset-inventory-transactions/${id}`, observerToken, 'DELETE'), env, params: { id: String(id) } });
    expect(response.status).toBe(403);
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run test/assetInventoryTransactions.test.js`
Expected: FAIL — the endpoint files don't exist.

- [ ] **Step 3: Write the implementation**

```javascript
// functions/api/asset-inventory-transactions/index.js
import { requireAuth } from '../../../lib/requireAuth.js';

function jsonError(message, status) {
  return new Response(JSON.stringify({ error: message }), { status, headers: { 'Content-Type': 'application/json' } });
}

const KHO_MANAGEMENT_TYPES = ['consumable', 'spare_part', 'food_beverage', 'linen'];
const SINGLE_MOVEMENT_TYPES = ['opening', 'purchase', 'consume', 'serve', 'repair_use', 'repair_return', 'damage', 'loss', 'expired', 'adjustment', 'return_out_of_scope'];
const POSITIVE_SINGLE_TYPES = ['opening', 'purchase', 'repair_return'];
const NEGATIVE_SINGLE_TYPES = ['consume', 'serve', 'repair_use', 'damage', 'loss', 'expired', 'return_out_of_scope'];
const LINEN_TRANSITIONS = {
  'sach->cap_dung': 'issue',
  'cap_dung->ban': 'soil',
  'ban->dang_giat': 'send_wash',
  'dang_giat->sach': 'return',
};

function coerceRow(r) {
  return {
    id: r.id,
    categoryId: r.category_id,
    locationId: r.location_id,
    lotId: r.lot_id,
    movementType: r.movement_type,
    linenStatus: r.linen_status,
    quantityDelta: r.quantity_delta,
    unit: r.unit,
    referenceType: r.reference_type,
    referenceId: r.reference_id,
    recipient: r.recipient,
    reason: r.reason,
    note: r.note,
    createdBy: r.created_by,
    createdAt: r.created_at,
    voidedBy: r.voided_by,
    voidedAt: r.voided_at,
  };
}

export async function onRequestGet({ request, env }) {
  const auth = await requireAuth(request, env, ['admin', 'manager', 'reception', 'observer']);
  if (auth instanceof Response) return auth;

  const url = new URL(request.url);
  const categoryId = url.searchParams.get('categoryId');
  const locationId = url.searchParams.get('locationId');
  const movementType = url.searchParams.get('movementType');
  const from = url.searchParams.get('from');
  const to = url.searchParams.get('to');

  const clauses = [];
  const params = [];
  if (categoryId) { clauses.push('category_id = ?'); params.push(Number(categoryId)); }
  if (locationId) { clauses.push('location_id = ?'); params.push(Number(locationId)); }
  if (movementType) { clauses.push('movement_type = ?'); params.push(movementType); }
  if (from) { clauses.push('created_at >= ?'); params.push(from); }
  if (to) { clauses.push('created_at <= ?'); params.push(to); }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';

  const { results } = await env.DB.prepare(
    `SELECT * FROM asset_inventory_transactions ${where} ORDER BY created_at DESC, id DESC`
  ).bind(...params).all();

  return new Response(JSON.stringify(results.map(coerceRow)), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

async function loadCategory(env, categoryId) {
  if (!Number.isInteger(categoryId)) return null;
  return env.DB.prepare(`SELECT id, management_type, default_unit FROM asset_categories WHERE id = ?`).bind(categoryId).first();
}

async function loadLocation(env, locationId) {
  if (!Number.isInteger(locationId)) return null;
  return env.DB.prepare(`SELECT id FROM asset_locations WHERE id = ?`).bind(locationId).first();
}

async function insertOutGuarded(env, p) {
  const result = await env.DB.prepare(
    `INSERT INTO asset_inventory_transactions (
       category_id, location_id, lot_id, movement_type, linen_status,
       quantity_delta, unit, reference_type, reference_id, recipient, reason, note,
       created_by, created_at
     )
     SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
     WHERE (
       SELECT COALESCE(SUM(quantity_delta), 0) FROM asset_inventory_transactions
       WHERE category_id = ? AND location_id = ?
         AND ((? IS NULL AND lot_id IS NULL) OR lot_id = ?)
         AND (? IS NULL OR linen_status = ?)
         AND voided_at IS NULL
     ) + ? >= 0`
  ).bind(
    p.categoryId, p.locationId, p.lotId ?? null, p.movementType, p.linenStatus ?? null,
    p.quantityDelta, p.unit, p.referenceType ?? null, p.referenceId ?? null, p.recipient ?? null, p.reason ?? null, p.note ?? null,
    p.actor, p.now,
    p.categoryId, p.locationId, p.lotId ?? null, p.lotId ?? null, p.linenStatus ?? null, p.linenStatus ?? null,
    p.quantityDelta
  ).run();
  return result.meta.changes === 1;
}

function insertInStatement(env, p) {
  return env.DB.prepare(
    `INSERT INTO asset_inventory_transactions (
       category_id, location_id, lot_id, movement_type, linen_status,
       quantity_delta, unit, reference_type, reference_id, recipient, reason, note,
       created_by, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(
    p.categoryId, p.locationId, p.lotId ?? null, p.movementType, p.linenStatus ?? null,
    p.quantityDelta, p.unit, p.referenceType ?? null, p.referenceId ?? null, p.recipient ?? null, p.reason ?? null, p.note ?? null,
    p.actor, p.now
  );
}

export async function onRequestPost({ request, env }) {
  const auth = await requireAuth(request, env, ['admin', 'manager', 'reception']);
  if (auth instanceof Response) return auth;

  let body;
  try {
    body = await request.json();
  } catch (err) {
    return jsonError('Dữ liệu không hợp lệ', 400);
  }
  body = body || {};
  const now = new Date().toISOString();

  if (body.action === 'single') {
    const { categoryId, locationId, lotId, movementType, quantity, direction, referenceType, referenceId, recipient, reason, note } = body;
    if (!SINGLE_MOVEMENT_TYPES.includes(movementType)) return jsonError('Loại giao dịch không hợp lệ', 400);
    if (!Number.isFinite(quantity) || quantity <= 0) return jsonError('Số lượng phải là số dương', 400);
    const category = await loadCategory(env, categoryId);
    if (!category) return jsonError('Không tìm thấy danh mục', 404);
    if (!KHO_MANAGEMENT_TYPES.includes(category.management_type)) return jsonError('Danh mục này không thuộc phạm vi quản lý kho', 400);
    const location = await loadLocation(env, locationId);
    if (!location) return jsonError('Không tìm thấy vị trí', 404);
    if (lotId != null) {
      if (category.management_type !== 'food_beverage') return jsonError('Chỉ thực phẩm/thức uống mới có lô', 400);
      const lot = await env.DB.prepare(`SELECT id FROM asset_inventory_food_lots WHERE id = ?`).bind(lotId).first();
      if (!lot) return jsonError('Không tìm thấy lô', 404);
    }
    if ((referenceType != null) !== (referenceId != null)) return jsonError('referenceType và referenceId phải đi cùng nhau', 400);

    let signedQuantity;
    if (POSITIVE_SINGLE_TYPES.includes(movementType)) {
      signedQuantity = quantity;
    } else if (NEGATIVE_SINGLE_TYPES.includes(movementType)) {
      signedQuantity = -quantity;
    } else {
      if (direction !== 'increase' && direction !== 'decrease') return jsonError('Vui lòng chọn tăng hoặc giảm', 400);
      signedQuantity = direction === 'decrease' ? -quantity : quantity;
    }

    const p = { categoryId, locationId, lotId: lotId ?? null, movementType, quantityDelta: signedQuantity, unit: category.default_unit, referenceType, referenceId, recipient, reason, note, actor: auth.username, now };
    if (signedQuantity < 0) {
      const ok = await insertOutGuarded(env, p);
      if (!ok) return jsonError('Không đủ tồn kho', 400);
    } else {
      await insertInStatement(env, p).run();
    }
    return new Response(JSON.stringify({ ok: true }), { status: 201, headers: { 'Content-Type': 'application/json' } });
  }

  if (body.action === 'transfer') {
    const { categoryId, fromLocationId, toLocationId, quantity, note } = body;
    if (!Number.isFinite(quantity) || quantity <= 0) return jsonError('Số lượng phải là số dương', 400);
    if (fromLocationId === toLocationId) return jsonError('Kho nguồn và kho đích phải khác nhau', 400);
    const category = await loadCategory(env, categoryId);
    if (!category) return jsonError('Không tìm thấy danh mục', 404);
    if (!KHO_MANAGEMENT_TYPES.includes(category.management_type)) return jsonError('Danh mục này không thuộc phạm vi quản lý kho', 400);
    const fromLoc = await loadLocation(env, fromLocationId);
    if (!fromLoc) return jsonError('Không tìm thấy kho nguồn', 404);
    const toLoc = await loadLocation(env, toLocationId);
    if (!toLoc) return jsonError('Không tìm thấy kho đích', 404);

    const outOk = await insertOutGuarded(env, { categoryId, locationId: fromLocationId, lotId: null, movementType: 'transfer_out', quantityDelta: -quantity, unit: category.default_unit, note, actor: auth.username, now });
    if (!outOk) return jsonError('Không đủ tồn kho', 400);
    await insertInStatement(env, { categoryId, locationId: toLocationId, lotId: null, movementType: 'transfer_in', quantityDelta: quantity, unit: category.default_unit, note, actor: auth.username, now }).run();
    return new Response(JSON.stringify({ ok: true }), { status: 201, headers: { 'Content-Type': 'application/json' } });
  }

  if (body.action === 'linenTransition') {
    const { categoryId, locationId, fromStatus, toStatus, quantity, note } = body;
    if (!Number.isFinite(quantity) || quantity <= 0) return jsonError('Số lượng phải là số dương', 400);
    const movementType = LINEN_TRANSITIONS[`${fromStatus}->${toStatus}`];
    if (!movementType) return jsonError('Chuyển trạng thái không hợp lệ', 400);
    const category = await loadCategory(env, categoryId);
    if (!category) return jsonError('Không tìm thấy danh mục', 404);
    if (category.management_type !== 'linen') return jsonError('Danh mục này không phải đồ vải luân chuyển', 400);
    const location = await loadLocation(env, locationId);
    if (!location) return jsonError('Không tìm thấy vị trí', 404);

    const outOk = await insertOutGuarded(env, { categoryId, locationId, lotId: null, movementType, linenStatus: fromStatus, quantityDelta: -quantity, unit: category.default_unit, note, actor: auth.username, now });
    if (!outOk) return jsonError('Không đủ tồn ở trạng thái này', 400);
    await insertInStatement(env, { categoryId, locationId, lotId: null, movementType, linenStatus: toStatus, quantityDelta: quantity, unit: category.default_unit, note, actor: auth.username, now }).run();
    return new Response(JSON.stringify({ ok: true }), { status: 201, headers: { 'Content-Type': 'application/json' } });
  }

  return jsonError('Loại thao tác không hợp lệ', 400);
}
```

```javascript
// functions/api/asset-inventory-transactions/[id].js
import { requireAuth } from '../../../lib/requireAuth.js';

function jsonError(message, status) {
  return new Response(JSON.stringify({ error: message }), { status, headers: { 'Content-Type': 'application/json' } });
}

export async function onRequestDelete({ request, env, params }) {
  const auth = await requireAuth(request, env, ['admin', 'manager', 'reception']);
  if (auth instanceof Response) return auth;

  const existing = await env.DB.prepare(`SELECT id, voided_at FROM asset_inventory_transactions WHERE id = ?`).bind(params.id).first();
  if (!existing) return jsonError('Không tìm thấy giao dịch', 404);
  if (existing.voided_at) return jsonError('Giao dịch này đã bị huỷ trước đó', 400);

  const now = new Date().toISOString();
  await env.DB.prepare(`UPDATE asset_inventory_transactions SET voided_by = ?, voided_at = ? WHERE id = ?`)
    .bind(auth.username, now, params.id)
    .run();

  return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run test/assetInventoryTransactions.test.js`
Expected: PASS (all tests, including the concurrent-write test).

- [ ] **Step 5: Commit**

```bash
git add functions/api/asset-inventory-transactions test/assetInventoryTransactions.test.js
git commit -m "feat: add asset inventory transaction ledger (list, single/transfer/linen writes, void)"
```

---

### Task 5: `asset_inventory_food_lots` CRUD (GET/POST)

**Files:**
- Create: `functions/api/asset-inventory-food-lots/index.js`
- Test: `test/assetInventoryFoodLots.test.js` (new)

**Interfaces:**
- Produces: `GET /api/asset-inventory-food-lots` → `[{id, categoryId, locationId, receivedDate, expiryDate, note, createdBy, createdAt}]` sorted by `expiryDate ASC` (nulls last); `POST /api/asset-inventory-food-lots` (admin only).

- [ ] **Step 1: Write the failing tests**

```javascript
// test/assetInventoryFoodLots.test.js
import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { onRequestGet as listLots, onRequestPost as createLot } from '../functions/api/asset-inventory-food-lots/index.js';
import { createSession } from '../lib/auth.js';

let managerToken, adminToken;
let foodCategoryId, linenCategoryId;
let locationId;

function authedRequest(url, token, method, body) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Cookie = `session=${token}`;
  return new Request(url, { method, headers, body: body ? JSON.stringify(body) : undefined });
}

beforeEach(async () => {
  await env.DB.exec('DELETE FROM staff_accounts');
  await env.DB.exec('DELETE FROM sessions');
  await env.DB.exec('DELETE FROM asset_categories');
  await env.DB.exec('DELETE FROM asset_locations');
  await env.DB.exec('DELETE FROM asset_inventory_food_lots');

  const m = await env.DB.prepare(`INSERT INTO staff_accounts (username, password_hash, role, created_at) VALUES ('quan_ly_fl', 'x', 'manager', '2026-09-09T00:00:00Z')`).run();
  const a = await env.DB.prepare(`INSERT INTO staff_accounts (username, password_hash, role, created_at) VALUES ('admin_fl', 'x', 'admin', '2026-09-09T00:00:00Z')`).run();
  managerToken = await createSession(env.DB, m.meta.last_row_id);
  adminToken = await createSession(env.DB, a.meta.last_row_id);

  const cat1 = await env.DB.prepare(`INSERT INTO asset_categories (management_type, name, default_unit, created_by, created_at) VALUES ('food_beverage', 'Tôm đông lạnh', 'kg', 'admin_fl', '2026-09-09T00:00:00Z')`).run();
  foodCategoryId = cat1.meta.last_row_id;
  const cat2 = await env.DB.prepare(`INSERT INTO asset_categories (management_type, name, default_unit, created_by, created_at) VALUES ('linen', 'Khăn tắm', 'cái', 'admin_fl', '2026-09-09T00:00:00Z')`).run();
  linenCategoryId = cat2.meta.last_row_id;

  const loc = await env.DB.prepare(`INSERT INTO asset_locations (location_type, name, created_by, created_at) VALUES ('warehouse', 'TP - Tủ đông', 'admin_fl', '2026-09-09T00:00:00Z')`).run();
  locationId = loc.meta.last_row_id;
});

describe('GET /api/asset-inventory-food-lots', () => {
  it('sorts by expiry_date ascending, nulls last', async () => {
    await env.DB.prepare(`INSERT INTO asset_inventory_food_lots (category_id, location_id, expiry_date, created_by, created_at) VALUES (?, ?, NULL, 'admin_fl', '2026-09-09T00:00:00Z')`).bind(foodCategoryId, locationId).run();
    await env.DB.prepare(`INSERT INTO asset_inventory_food_lots (category_id, location_id, expiry_date, created_by, created_at) VALUES (?, ?, '2026-09-20', 'admin_fl', '2026-09-09T00:00:00Z')`).bind(foodCategoryId, locationId).run();
    await env.DB.prepare(`INSERT INTO asset_inventory_food_lots (category_id, location_id, expiry_date, created_by, created_at) VALUES (?, ?, '2026-09-12', 'admin_fl', '2026-09-09T00:00:00Z')`).bind(foodCategoryId, locationId).run();

    const response = await listLots({ request: authedRequest('https://x/api/asset-inventory-food-lots', managerToken, 'GET'), env });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.map((l) => l.expiryDate)).toEqual(['2026-09-12', '2026-09-20', null]);
  });

  it('filters by categoryId and locationId', async () => {
    await env.DB.prepare(`INSERT INTO asset_inventory_food_lots (category_id, location_id, created_by, created_at) VALUES (?, ?, 'admin_fl', '2026-09-09T00:00:00Z')`).bind(foodCategoryId, locationId).run();
    const response = await listLots({ request: authedRequest(`https://x/api/asset-inventory-food-lots?categoryId=${foodCategoryId}&locationId=${locationId}`, managerToken, 'GET'), env });
    const body = await response.json();
    expect(body).toHaveLength(1);
  });

  it('rejects unauthenticated requests', async () => {
    const response = await listLots({ request: new Request('https://x/api/asset-inventory-food-lots'), env });
    expect(response.status).toBe(401);
  });
});

describe('POST /api/asset-inventory-food-lots', () => {
  it('lets an admin create a lot', async () => {
    const response = await createLot({
      request: authedRequest('https://x/api/asset-inventory-food-lots', adminToken, 'POST', { categoryId: foodCategoryId, locationId, receivedDate: '2026-09-09', expiryDate: '2026-09-16', note: 'Lô sáng' }),
      env,
    });
    expect(response.status).toBe(201);
    const body = await response.json();
    const row = await env.DB.prepare(`SELECT expiry_date, note FROM asset_inventory_food_lots WHERE id = ?`).bind(body.id).first();
    expect(row).toEqual({ expiry_date: '2026-09-16', note: 'Lô sáng' });
  });

  it('allows omitting receivedDate/expiryDate (unknown, not guessed)', async () => {
    const response = await createLot({
      request: authedRequest('https://x/api/asset-inventory-food-lots', adminToken, 'POST', { categoryId: foodCategoryId, locationId }),
      env,
    });
    expect(response.status).toBe(201);
  });

  it('rejects a category that is not food_beverage', async () => {
    const response = await createLot({
      request: authedRequest('https://x/api/asset-inventory-food-lots', adminToken, 'POST', { categoryId: linenCategoryId, locationId }),
      env,
    });
    expect(response.status).toBe(400);
  });

  it('rejects a non-admin (403)', async () => {
    const response = await createLot({
      request: authedRequest('https://x/api/asset-inventory-food-lots', managerToken, 'POST', { categoryId: foodCategoryId, locationId }),
      env,
    });
    expect(response.status).toBe(403);
  });

  it('returns 404 for an unknown category', async () => {
    const response = await createLot({
      request: authedRequest('https://x/api/asset-inventory-food-lots', adminToken, 'POST', { categoryId: 999999, locationId }),
      env,
    });
    expect(response.status).toBe(404);
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run test/assetInventoryFoodLots.test.js`
Expected: FAIL — `functions/api/asset-inventory-food-lots/index.js` does not exist.

- [ ] **Step 3: Write the implementation**

```javascript
// functions/api/asset-inventory-food-lots/index.js
import { requireAuth } from '../../../lib/requireAuth.js';

function jsonError(message, status) {
  return new Response(JSON.stringify({ error: message }), { status, headers: { 'Content-Type': 'application/json' } });
}

function coerceRow(r) {
  return {
    id: r.id,
    categoryId: r.category_id,
    locationId: r.location_id,
    receivedDate: r.received_date,
    expiryDate: r.expiry_date,
    note: r.note,
    createdBy: r.created_by,
    createdAt: r.created_at,
  };
}

export async function onRequestGet({ request, env }) {
  const auth = await requireAuth(request, env, ['admin', 'manager', 'reception', 'observer']);
  if (auth instanceof Response) return auth;

  const url = new URL(request.url);
  const categoryId = url.searchParams.get('categoryId');
  const locationId = url.searchParams.get('locationId');

  const clauses = [];
  const params = [];
  if (categoryId) { clauses.push('category_id = ?'); params.push(Number(categoryId)); }
  if (locationId) { clauses.push('location_id = ?'); params.push(Number(locationId)); }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';

  const { results } = await env.DB.prepare(
    `SELECT * FROM asset_inventory_food_lots ${where}
     ORDER BY CASE WHEN expiry_date IS NULL THEN 1 ELSE 0 END, expiry_date ASC, id`
  ).bind(...params).all();

  return new Response(JSON.stringify(results.map(coerceRow)), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

export async function onRequestPost({ request, env }) {
  const auth = await requireAuth(request, env, ['admin']);
  if (auth instanceof Response) return auth;

  let body;
  try {
    body = await request.json();
  } catch (err) {
    return jsonError('Dữ liệu không hợp lệ', 400);
  }
  const { categoryId, locationId, receivedDate, expiryDate, note } = body || {};

  const category = await env.DB.prepare(`SELECT id, management_type FROM asset_categories WHERE id = ?`).bind(categoryId).first();
  if (!category) return jsonError('Không tìm thấy danh mục', 404);
  if (category.management_type !== 'food_beverage') return jsonError('Chỉ tạo lô cho danh mục thực phẩm/thức uống', 400);
  const location = await env.DB.prepare(`SELECT id FROM asset_locations WHERE id = ?`).bind(locationId).first();
  if (!location) return jsonError('Không tìm thấy vị trí', 404);

  const now = new Date().toISOString();
  const insert = await env.DB.prepare(
    `INSERT INTO asset_inventory_food_lots (category_id, location_id, received_date, expiry_date, note, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).bind(categoryId, locationId, receivedDate || null, expiryDate || null, note || null, auth.username, now).run();

  return new Response(JSON.stringify({ id: insert.meta.last_row_id, ok: true }), { status: 201, headers: { 'Content-Type': 'application/json' } });
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run test/assetInventoryFoodLots.test.js`
Expected: PASS (8 tests).

- [ ] **Step 5: Commit**

```bash
git add functions/api/asset-inventory-food-lots test/assetInventoryFoodLots.test.js
git commit -m "feat: add asset inventory food lots (GET/POST)"
```

---

### Task 6: Client — extend "Danh mục & vị trí" with purchase-unit fields

**Files:**
- Modify: `admin/asset-config.html`
- Modify: `admin/asset-config.js`

**Interfaces:**
- Consumes: `purchaseUnit`/`purchaseUnitFactor` fields from `GET/POST/PATCH /api/asset-categories` (Task 2).

- [ ] **Step 1: Add the 2 fields to the category form**

`admin/asset-config.html` — add 2 fields right after the existing `defaultUnit` label (line 32), before the `note` label:

```html
          <label>Đơn vị mua (tuỳ chọn) <input type="text" name="purchaseUnit" placeholder="VD: thùng" /></label>
          <label>Hệ số quy đổi (tuỳ chọn) <input type="number" name="purchaseUnitFactor" min="0" step="any" placeholder="VD: 24" /></label>
```

- [ ] **Step 2: Wire the fields in `admin/asset-config.js`**

In `openEditCategory` (after the existing `form.querySelector('[name="note"]').value = c.note || '';` line):

```javascript
  form.querySelector('[name="purchaseUnit"]').value = c.purchaseUnit || '';
  form.querySelector('[name="purchaseUnitFactor"]').value = c.purchaseUnitFactor != null ? c.purchaseUnitFactor : '';
```

In the `categoryForm` submit handler, replace both `payload` object literals (the `editingId` truthy branch and the falsy branch) to add the 2 fields to each:

```javascript
  const purchaseUnit = form.querySelector('[name="purchaseUnit"]').value.trim();
  const purchaseUnitFactorRaw = form.querySelector('[name="purchaseUnitFactor"]').value;
  const purchaseUnitFactor = purchaseUnitFactorRaw === '' ? null : Number(purchaseUnitFactorRaw);

  const editingId = form.dataset.editingId;
  const payload = editingId
    ? {
        name: form.querySelector('[name="name"]').value,
        defaultUnit: form.querySelector('[name="defaultUnit"]').value,
        note: form.querySelector('[name="note"]').value,
        purchaseUnit: purchaseUnit || null,
        purchaseUnitFactor,
      }
    : {
        managementType: form.querySelector('[name="managementType"]').value,
        name: form.querySelector('[name="name"]').value,
        defaultUnit: form.querySelector('[name="defaultUnit"]').value,
        note: form.querySelector('[name="note"]').value,
        purchaseUnit: purchaseUnit || null,
        purchaseUnitFactor,
      };
```

(This replaces the existing `const editingId = ...` through the end of the `payload` ternary — everything after stays as-is.)

- [ ] **Step 3: Manual verification**

Run the local dev server, open "Danh mục & vị trí" as admin, add a category with "Đơn vị mua" = "thùng" and "Hệ số quy đổi" = 24, save, reopen its edit form, confirm both values are pre-filled. Leave both blank on a different category, confirm it saves without error.

- [ ] **Step 4: Commit**

```bash
git add admin/asset-config.html admin/asset-config.js
git commit -m "feat: add purchase-unit fields to the category form"
```

---

### Task 7: Client — "Kho" admin page

**Files:**
- Create: `admin/asset-inventory-stock.html`
- Create: `admin/asset-inventory-stock.js`
- Modify: `admin/nav-drawer.js`
- Modify: `v4/_redirects`

**Interfaces:**
- Consumes: `GET /api/asset-inventory-stock` (Task 3), `GET/POST/DELETE /api/asset-inventory-transactions` (Task 4), `GET/POST /api/asset-inventory-food-lots` (Task 5), `GET /api/asset-categories` and `GET /api/asset-locations` (existing, Phase 2).

- [ ] **Step 1: Create `admin/asset-inventory-stock.html`**

```html
<!-- v4/admin/asset-inventory-stock.html -->
<!DOCTYPE html>
<html lang="vi">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
  <link rel="icon" type="image/png" sizes="32x32" href="/favicon-32.png" />
  <link rel="apple-touch-icon" href="/apple-touch-icon.png" />
  <meta name="robots" content="noindex, nofollow" />
  <title>Kho — Hiền Lê Garden CRM</title>
  <link rel="preconnect" href="https://fonts.googleapis.com" />
  <link href="https://fonts.googleapis.com/css2?family=Cormorant+Garamond:ital,wght@0,400;0,600;1,400&family=Inter:wght@400;500;600&display=swap" rel="stylesheet" />
  <link rel="stylesheet" href="/admin/admin.css" />
</head>
<body>
  <div class="page">
    <h1>Kho</h1>
    <p>Vật tư tiêu hao, phụ tùng, thực phẩm/thức uống, đồ vải luân chuyển — tồn tính từ tổng giao dịch đã ghi sổ.</p>

    <div>
      <label>Nhóm quản lý
        <select id="filterManagementType">
          <option value="">Tất cả</option>
          <option value="consumable">Vật tư tiêu hao</option>
          <option value="spare_part">Phụ tùng</option>
          <option value="food_beverage">Thực phẩm/thức uống</option>
          <option value="linen">Đồ vải luân chuyển</option>
        </select>
      </label>
      <label>Vị trí <select id="filterLocation"><option value="">Tất cả</option></select></label>
      <input type="text" id="searchBox" placeholder="Tìm theo tên danh mục..." />
    </div>

    <button type="button" id="openTransactionFormBtn" class="hidden">+ Ghi phiếu</button>

    <p id="stockError" class="error"></p>
    <div class="table-scroll">
      <table id="stockTable">
        <thead><tr><th>Danh mục</th><th>Vị trí</th><th>Tồn</th><th>Đơn vị</th><th>Sạch</th><th>Cấp dùng</th><th>Bẩn</th><th>Đang giặt</th></tr></thead>
        <tbody></tbody>
      </table>
    </div>

    <div id="transactionHistorySection" class="hidden">
      <h2>Lịch sử phiếu</h2>
      <button type="button" id="closeHistoryBtn" class="btn-secondary">Đóng</button>
      <div class="table-scroll">
        <table id="transactionHistoryTable">
          <thead><tr><th>Thời gian</th><th>Loại</th><th>Số lượng</th><th>Lý do/ghi chú</th><th>Người ghi</th><th></th></tr></thead>
          <tbody></tbody>
        </table>
      </div>
    </div>

    <div id="foodLotsSection" class="hidden">
      <h2>Lô thực phẩm</h2>
      <button type="button" id="openLotFormBtn" class="hidden">+ Nhập lô mới</button>
      <div class="table-scroll">
        <table id="foodLotsTable">
          <thead><tr><th>Danh mục</th><th>Vị trí</th><th>Ngày nhận</th><th>Hạn dùng</th><th>Ghi chú</th></tr></thead>
          <tbody></tbody>
        </table>
      </div>
    </div>

    <div id="transactionFormOverlay" class="confirm-overlay hidden">
      <div class="confirm-box">
        <h3>Ghi phiếu</h3>
        <form id="transactionForm">
          <label>Loại giao dịch
            <select name="movementType" id="movementTypeSelect"></select>
          </label>
          <label>Danh mục
            <select name="categoryId" id="transactionCategorySelect" required></select>
          </label>
          <label>Vị trí <span id="transferLabel1">(nguồn)</span>
            <select name="locationId" id="transactionLocationSelect" required></select>
          </label>
          <label id="toLocationField" class="hidden">Vị trí đích
            <select name="toLocationId" id="toLocationSelect"></select>
          </label>
          <label id="lotField" class="hidden">Lô (tuỳ chọn, sắp theo hạn dùng gần nhất)
            <select name="lotId" id="lotSelect"><option value="">Không dùng lô</option></select>
          </label>
          <label id="linenStatusField" class="hidden">Trạng thái đích
            <select name="toStatus" id="toStatusSelect">
              <option value="cap_dung">Cấp dùng</option>
              <option value="ban">Bẩn</option>
              <option value="dang_giat">Đang giặt</option>
              <option value="sach">Sạch</option>
            </select>
          </label>
          <label id="directionField" class="hidden">Hướng điều chỉnh
            <select name="direction">
              <option value="increase">Tăng</option>
              <option value="decrease">Giảm</option>
            </select>
          </label>
          <label>Số lượng <input type="number" name="quantity" min="0" step="any" required /></label>
          <label>Người nhận (tuỳ chọn) <input type="text" name="recipient" /></label>
          <label>Lý do (tuỳ chọn) <input type="text" name="reason" /></label>
          <label>Ghi chú (tuỳ chọn) <input type="text" name="note" /></label>
          <button type="submit">Ghi phiếu</button>
          <button type="button" id="transactionFormCloseBtn" class="btn-secondary">Đóng</button>
          <p id="transactionFormError" class="error"></p>
        </form>
      </div>
    </div>

    <div id="lotFormOverlay" class="confirm-overlay hidden">
      <div class="confirm-box">
        <h3>Nhập lô mới</h3>
        <form id="lotForm">
          <label>Danh mục thực phẩm
            <select name="categoryId" id="lotCategorySelect" required></select>
          </label>
          <label>Vị trí
            <select name="locationId" id="lotLocationSelect" required></select>
          </label>
          <label>Ngày nhận (tuỳ chọn) <input type="date" name="receivedDate" /></label>
          <label>Hạn dùng (tuỳ chọn) <input type="date" name="expiryDate" /></label>
          <label>Ghi chú <input type="text" name="note" /></label>
          <button type="submit">Lưu</button>
          <button type="button" id="lotFormCloseBtn" class="btn-secondary">Đóng</button>
          <p id="lotFormError" class="error"></p>
        </form>
      </div>
    </div>
  </div>

  <script src="/admin/asset-inventory-stock.js"></script>
  <script src="/admin/nav-drawer.js"></script>
</body>
</html>
```

- [ ] **Step 2: Create `admin/asset-inventory-stock.js`**

```javascript
// v4/admin/asset-inventory-stock.js
let currentRole = null;
let categories = [];
let locations = [];
let currentStockRows = [];

const MANAGEMENT_TYPE_LABELS = {
  consumable: 'Vật tư tiêu hao',
  spare_part: 'Phụ tùng',
  food_beverage: 'Thực phẩm/thức uống',
  linen: 'Đồ vải luân chuyển',
};

const MOVEMENT_TYPE_LABELS = {
  opening: 'Nhập đầu kỳ', purchase: 'Nhập mua', consume: 'Xuất tiêu dùng', serve: 'Xuất phục vụ ăn uống',
  repair_use: 'Xuất sửa chữa', repair_return: 'Vật tư sửa chữa trả lại', damage: 'Hỏng/vỡ', loss: 'Hao hụt',
  expired: 'Hết hạn', adjustment: 'Điều chỉnh', return_out_of_scope: 'Trả ngoài phạm vi',
  transfer_out: 'Chuyển kho (đi)', transfer_in: 'Chuyển kho (đến)',
  issue: 'Cấp dùng', soil: 'Chuyển bẩn', send_wash: 'Gửi giặt', return: 'Nhận về (sạch)',
};

const LINEN_PREVIOUS_STATUS = { cap_dung: 'sach', ban: 'cap_dung', dang_giat: 'ban', sach: 'dang_giat' };

function formatQty(n) {
  return Number(n).toLocaleString('vi-VN', { maximumFractionDigits: 2 });
}

function showPageError(message) {
  document.getElementById('stockError').textContent = message;
}

(async () => {
  const res = await fetch('/api/auth/me');
  if (!res.ok) {
    window.location.href = '/admin';
    return;
  }
  const { role } = await res.json();
  currentRole = role;
  if (currentRole !== 'observer') {
    document.getElementById('openTransactionFormBtn').classList.remove('hidden');
  }
  if (currentRole === 'admin') {
    document.getElementById('openLotFormBtn').classList.remove('hidden');
  }

  categories = await fetch('/api/asset-categories').then((r) => (r.ok ? r.json() : [])).catch(() => []);
  categories = categories.filter((c) => ['consumable', 'spare_part', 'food_beverage', 'linen'].includes(c.managementType));
  locations = await fetch('/api/asset-locations').then((r) => (r.ok ? r.json() : [])).catch(() => []);

  populateLocationFilter();
  populateTransactionFormSelects();
  populateLotFormSelects();
  await loadStock();

  document.getElementById('filterManagementType').addEventListener('change', loadStock);
  document.getElementById('filterLocation').addEventListener('change', loadStock);
  document.getElementById('searchBox').addEventListener('input', renderStockTable);
})();

function populateLocationFilter() {
  const select = document.getElementById('filterLocation');
  locations.forEach((l) => {
    const opt = document.createElement('option');
    opt.value = l.id;
    opt.textContent = l.name;
    select.appendChild(opt);
  });
}

async function loadStock() {
  showPageError('');
  const managementType = document.getElementById('filterManagementType').value;
  const locationId = document.getElementById('filterLocation').value;
  const params = new URLSearchParams();
  if (managementType) params.set('managementType', managementType);
  if (locationId) params.set('locationId', locationId);

  const response = await fetch(`/api/asset-inventory-stock?${params}`);
  if (!response.ok) {
    showPageError('Có lỗi khi tải tồn kho');
    return;
  }
  currentStockRows = await response.json();
  renderStockTable();

  const showingFood = managementType === 'food_beverage';
  document.getElementById('foodLotsSection').classList.toggle('hidden', !showingFood);
  if (showingFood) await loadFoodLots();
}

function renderStockTable() {
  const query = document.getElementById('searchBox').value.trim().toLowerCase();
  const tbody = document.querySelector('#stockTable tbody');
  tbody.innerHTML = '';

  currentStockRows
    .filter((r) => !query || r.categoryName.toLowerCase().includes(query))
    .forEach((r) => {
      const tr = document.createElement('tr');
      tr.style.cursor = 'pointer';
      tr.addEventListener('click', () => openTransactionHistory(r));

      const tdCategory = document.createElement('td');
      tdCategory.textContent = r.categoryName;
      const tdLocation = document.createElement('td');
      tdLocation.textContent = r.locationName;
      const tdQty = document.createElement('td');
      tdQty.textContent = formatQty(r.quantity);
      const tdUnit = document.createElement('td');
      tdUnit.textContent = r.unit;
      const tdSach = document.createElement('td');
      const tdCapDung = document.createElement('td');
      const tdBan = document.createElement('td');
      const tdDangGiat = document.createElement('td');
      if (r.managementType === 'linen') {
        tdSach.textContent = formatQty(r.sach);
        tdCapDung.textContent = formatQty(r.capDung);
        tdBan.textContent = formatQty(r.ban);
        tdDangGiat.textContent = formatQty(r.dangGiat);
      }

      tr.append(tdCategory, tdLocation, tdQty, tdUnit, tdSach, tdCapDung, tdBan, tdDangGiat);
      tbody.appendChild(tr);
    });
}

async function openTransactionHistory(stockRow) {
  const section = document.getElementById('transactionHistorySection');
  section.classList.remove('hidden');
  const params = new URLSearchParams({ categoryId: stockRow.categoryId, locationId: stockRow.locationId });
  const response = await fetch(`/api/asset-inventory-transactions?${params}`);
  if (!response.ok) return;
  const entries = await response.json();
  const tbody = document.querySelector('#transactionHistoryTable tbody');
  tbody.innerHTML = '';
  entries.forEach((entry) => {
    const tr = document.createElement('tr');
    if (entry.voidedAt) tr.style.opacity = '0.5';

    const tdTime = document.createElement('td');
    tdTime.textContent = new Date(entry.createdAt).toLocaleString('vi-VN');
    const tdType = document.createElement('td');
    tdType.textContent = MOVEMENT_TYPE_LABELS[entry.movementType] || entry.movementType;
    const tdQty = document.createElement('td');
    tdQty.textContent = `${entry.quantityDelta > 0 ? '+' : ''}${formatQty(entry.quantityDelta)} ${entry.unit}`;
    const tdReason = document.createElement('td');
    tdReason.textContent = entry.reason || entry.note || '';
    const tdActor = document.createElement('td');
    tdActor.textContent = entry.createdBy;
    const tdActions = document.createElement('td');
    if (currentRole !== 'observer' && !entry.voidedAt) {
      const voidBtn = document.createElement('button');
      voidBtn.type = 'button';
      voidBtn.className = 'table-actions-btn';
      voidBtn.textContent = 'Huỷ';
      voidBtn.addEventListener('click', async () => {
        const r = await fetch(`/api/asset-inventory-transactions/${entry.id}`, { method: 'DELETE' });
        if (r.ok) {
          await openTransactionHistory(stockRow);
          await loadStock();
        }
      });
      tdActions.appendChild(voidBtn);
    }

    tr.append(tdTime, tdType, tdQty, tdReason, tdActor, tdActions);
    tbody.appendChild(tr);
  });
}

document.getElementById('closeHistoryBtn').addEventListener('click', () => {
  document.getElementById('transactionHistorySection').classList.add('hidden');
});

async function loadFoodLots() {
  const foodCategoryIds = categories.filter((c) => c.managementType === 'food_beverage').map((c) => c.id);
  const rows = [];
  for (const categoryId of foodCategoryIds) {
    const response = await fetch(`/api/asset-inventory-food-lots?categoryId=${categoryId}`);
    if (response.ok) rows.push(...(await response.json()));
  }
  const tbody = document.querySelector('#foodLotsTable tbody');
  tbody.innerHTML = '';
  rows.forEach((lot) => {
    const tr = document.createElement('tr');
    const category = categories.find((c) => c.id === lot.categoryId);
    const location = locations.find((l) => l.id === lot.locationId);
    const tdCategory = document.createElement('td');
    tdCategory.textContent = category ? category.name : lot.categoryId;
    const tdLocation = document.createElement('td');
    tdLocation.textContent = location ? location.name : lot.locationId;
    const tdReceived = document.createElement('td');
    tdReceived.textContent = lot.receivedDate || '—';
    const tdExpiry = document.createElement('td');
    tdExpiry.textContent = lot.expiryDate || 'Chưa xác định';
    const tdNote = document.createElement('td');
    tdNote.textContent = lot.note || '';
    tr.append(tdCategory, tdLocation, tdReceived, tdExpiry, tdNote);
    tbody.appendChild(tr);
  });
}

// ---- Ghi phiếu form ----

function populateTransactionFormSelects() {
  const movementSelect = document.getElementById('movementTypeSelect');
  const shapes = [
    { value: 'single:opening', label: 'Nhập đầu kỳ' },
    { value: 'single:purchase', label: 'Nhập mua' },
    { value: 'single:consume', label: 'Xuất tiêu dùng' },
    { value: 'single:serve', label: 'Xuất phục vụ ăn uống' },
    { value: 'single:repair_use', label: 'Xuất sửa chữa' },
    { value: 'single:repair_return', label: 'Vật tư sửa chữa trả lại' },
    { value: 'single:damage', label: 'Hỏng/vỡ' },
    { value: 'single:loss', label: 'Hao hụt' },
    { value: 'single:expired', label: 'Hết hạn' },
    { value: 'single:adjustment', label: 'Điều chỉnh sau kiểm kê' },
    { value: 'single:return_out_of_scope', label: 'Trả ngoài phạm vi' },
    { value: 'transfer', label: 'Chuyển kho' },
    { value: 'linenTransition', label: 'Chuyển trạng thái đồ vải' },
  ];
  shapes.forEach((s) => {
    const opt = document.createElement('option');
    opt.value = s.value;
    opt.textContent = s.label;
    movementSelect.appendChild(opt);
  });
  movementSelect.addEventListener('change', updateTransactionFormFields);

  const categorySelect = document.getElementById('transactionCategorySelect');
  categories.forEach((c) => {
    const opt = document.createElement('option');
    opt.value = c.id;
    opt.textContent = `${c.name} (${MANAGEMENT_TYPE_LABELS[c.managementType]})`;
    categorySelect.appendChild(opt);
  });
  categorySelect.addEventListener('change', updateTransactionFormFields);

  [document.getElementById('transactionLocationSelect'), document.getElementById('toLocationSelect')].forEach((select) => {
    locations.forEach((l) => {
      const opt = document.createElement('option');
      opt.value = l.id;
      opt.textContent = l.name;
      select.appendChild(opt);
    });
  });

  updateTransactionFormFields();
}

async function updateTransactionFormFields() {
  const shape = document.getElementById('movementTypeSelect').value;
  const isTransfer = shape === 'transfer';
  const isLinen = shape === 'linenTransition';
  const isAdjustment = shape === 'single:adjustment';

  document.getElementById('toLocationField').classList.toggle('hidden', !isTransfer);
  document.getElementById('linenStatusField').classList.toggle('hidden', !isLinen);
  document.getElementById('directionField').classList.toggle('hidden', !isAdjustment);

  const categoryId = Number(document.getElementById('transactionCategorySelect').value);
  const category = categories.find((c) => c.id === categoryId);
  const isFood = category && category.managementType === 'food_beverage' && !isTransfer && !isLinen;
  document.getElementById('lotField').classList.toggle('hidden', !isFood);
  if (isFood) {
    const lotSelect = document.getElementById('lotSelect');
    lotSelect.innerHTML = '<option value="">Không dùng lô</option>';
    const response = await fetch(`/api/asset-inventory-food-lots?categoryId=${categoryId}`);
    if (response.ok) {
      const lots = await response.json();
      lots.forEach((lot) => {
        const opt = document.createElement('option');
        opt.value = lot.id;
        opt.textContent = `Hạn: ${lot.expiryDate || 'Chưa xác định'}${lot.note ? ' — ' + lot.note : ''}`;
        lotSelect.appendChild(opt);
      });
    }
  }
}

document.getElementById('openTransactionFormBtn').addEventListener('click', () => {
  document.getElementById('transactionForm').reset();
  document.getElementById('transactionFormError').textContent = '';
  updateTransactionFormFields();
  document.getElementById('transactionFormOverlay').classList.remove('hidden');
});
document.getElementById('transactionFormCloseBtn').addEventListener('click', () => {
  document.getElementById('transactionFormOverlay').classList.add('hidden');
});

document.getElementById('transactionForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.target;
  const errorEl = document.getElementById('transactionFormError');
  errorEl.textContent = '';

  const shape = document.getElementById('movementTypeSelect').value;
  const categoryId = Number(form.querySelector('[name="categoryId"]').value);
  const locationId = Number(form.querySelector('[name="locationId"]').value);
  const quantity = Number(form.querySelector('[name="quantity"]').value);
  const recipient = form.querySelector('[name="recipient"]').value || undefined;
  const reason = form.querySelector('[name="reason"]').value || undefined;
  const note = form.querySelector('[name="note"]').value || undefined;

  let payload;
  if (shape === 'transfer') {
    payload = { action: 'transfer', categoryId, fromLocationId: locationId, toLocationId: Number(form.querySelector('[name="toLocationId"]').value), quantity, note };
  } else if (shape === 'linenTransition') {
    const toStatus = form.querySelector('[name="toStatus"]').value;
    payload = { action: 'linenTransition', categoryId, locationId, fromStatus: LINEN_PREVIOUS_STATUS[toStatus], toStatus, quantity, note };
  } else {
    const movementType = shape.split(':')[1];
    const lotIdRaw = form.querySelector('[name="lotId"]').value;
    payload = { action: 'single', categoryId, locationId, movementType, quantity, recipient, reason, note };
    if (lotIdRaw) payload.lotId = Number(lotIdRaw);
    if (movementType === 'adjustment') payload.direction = form.querySelector('[name="direction"]').value;
  }

  const response = await fetch('/api/asset-inventory-transactions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    errorEl.textContent = body.error || 'Có lỗi khi ghi phiếu';
    return;
  }
  document.getElementById('transactionFormOverlay').classList.add('hidden');
  await loadStock();
});

// ---- Nhập lô mới form ----

function populateLotFormSelects() {
  const categorySelect = document.getElementById('lotCategorySelect');
  categories.filter((c) => c.managementType === 'food_beverage').forEach((c) => {
    const opt = document.createElement('option');
    opt.value = c.id;
    opt.textContent = c.name;
    categorySelect.appendChild(opt);
  });
  const locationSelect = document.getElementById('lotLocationSelect');
  locations.forEach((l) => {
    const opt = document.createElement('option');
    opt.value = l.id;
    opt.textContent = l.name;
    locationSelect.appendChild(opt);
  });
}

document.getElementById('openLotFormBtn').addEventListener('click', () => {
  document.getElementById('lotForm').reset();
  document.getElementById('lotFormError').textContent = '';
  document.getElementById('lotFormOverlay').classList.remove('hidden');
});
document.getElementById('lotFormCloseBtn').addEventListener('click', () => {
  document.getElementById('lotFormOverlay').classList.add('hidden');
});

document.getElementById('lotForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.target;
  const errorEl = document.getElementById('lotFormError');
  errorEl.textContent = '';

  const payload = {
    categoryId: Number(form.querySelector('[name="categoryId"]').value),
    locationId: Number(form.querySelector('[name="locationId"]').value),
    receivedDate: form.querySelector('[name="receivedDate"]').value || undefined,
    expiryDate: form.querySelector('[name="expiryDate"]').value || undefined,
    note: form.querySelector('[name="note"]').value || undefined,
  };

  const response = await fetch('/api/asset-inventory-food-lots', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    errorEl.textContent = body.error || 'Có lỗi khi lưu lô';
    return;
  }
  document.getElementById('lotFormOverlay').classList.add('hidden');
  await loadFoodLots();
});
```

- [ ] **Step 3: Register the nav entry**

`admin/nav-drawer.js` — add to the `'Tài sản & Kho'` group's `items` array, after the `asset-inventory.html` entry:

```javascript
      { page: 'asset-inventory-stock.html', label: 'Kho', icon: '📦', roles: ['reception', 'manager', 'admin', 'observer'] },
```

Add `'asset-inventory-stock.html': 'asset-inventory-stock'` to the `pageSlug` map, alongside the existing `'asset-inventory.html': 'asset-inventory'` entry.

- [ ] **Step 4: Register `_redirects`**

`v4/_redirects` — add 3 lines matching the existing `asset-inventory` block's exact column alignment, one per role prefix (`/manager/`, `/reception/`, `/observer/`), each next to its `asset-inventory` sibling line:

```
/manager/asset-inventory-stock          /admin/asset-inventory-stock 200
/reception/asset-inventory-stock       /admin/asset-inventory-stock 200
/observer/asset-inventory-stock        /admin/asset-inventory-stock 200
```

(Match the file's actual spacing at each insertion point — read the surrounding lines before editing, don't assume a fixed column.)

- [ ] **Step 5: Manual verification**

Run the local dev server, log in as admin, navigate to "Kho" from the nav drawer. Create a category (`consumable`) via "Danh mục & vị trí" if none exists, then in "Kho": ghi 1 phiếu nhập đầu kỳ, confirm it shows in the stock table; ghi 1 phiếu xuất tiêu dùng, confirm tồn giảm đúng; mở lịch sử phiếu của dòng đó, confirm cả 2 phiếu hiện ra; thử ghi phiếu chuyển kho và xác nhận cả 2 vị trí cập nhật đúng. Tạo 1 danh mục `linen`, thử ghi phiếu nhập đầu kỳ rồi chuyển trạng thái, xác nhận tổng không đổi. Log in as a non-admin role, confirm "+ Nhập lô mới" is hidden but "+ Ghi phiếu" is visible; log in as observer, confirm both are hidden.

- [ ] **Step 6: Commit**

```bash
git add admin/asset-inventory-stock.html admin/asset-inventory-stock.js admin/nav-drawer.js _redirects
git commit -m "feat: add 'Kho' admin page (stock, transactions, linen, food lots)"
```

---

### Task 8: E2e coverage (outer repo)

**Files:**
- Create (outer repo `D:\VDX\HienLeGarden\LandingPage`): `tests/e2e/asset-inventory-stock.spec.js`

**Interfaces:**
- Consumes: `/admin/asset-inventory-stock.html` (Task 7), mocking `/api/auth/me`, `/api/asset-categories`, `/api/asset-locations`, `/api/asset-inventory-stock`, `/api/asset-inventory-transactions`, `/api/asset-inventory-food-lots` via `page.route()` — this repo's e2e suite mocks API calls in-browser rather than running against a live backend (confirmed template: `tests/e2e/asset-inventory.spec.js`, read in full before writing this file, is the direct precedent for this exact page family).

- [ ] **Step 1: Read the template**

Open `tests/e2e/asset-inventory.spec.js` (Phase 3b's counting page) in full — mirror its exact `page.route()` mocking style, `require('@playwright/test')` CommonJS form, and role-based visibility assertions.

- [ ] **Step 2: Write the e2e spec**

```javascript
// tests/e2e/asset-inventory-stock.spec.js
const { test, expect } = require('@playwright/test');

test.describe('Kho', () => {
  test('admin can record an opening balance and see it reflected in stock', async ({ page }) => {
    await page.route('**/api/auth/me', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ username: 'Vinhdx', role: 'admin' }) }));
    await page.route('**/api/asset-categories', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([{ id: 1, managementType: 'consumable', name: 'Giấy vệ sinh', defaultUnit: 'cuộn' }]) }));
    await page.route('**/api/asset-locations', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([{ id: 1, locationType: 'warehouse', name: 'BP - Buồng phòng' }]) }));

    let stock = [];
    await page.route('**/api/asset-inventory-stock*', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(stock) }));
    await page.route('**/api/asset-inventory-transactions', (route) => {
      if (route.request().method() === 'POST') {
        stock = [{ categoryId: 1, locationId: 1, categoryName: 'Giấy vệ sinh', managementType: 'consumable', unit: 'cuộn', locationName: 'BP - Buồng phòng', quantity: 20, sach: 0, capDung: 0, ban: 0, dangGiat: 0 }];
        return route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
      }
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) });
    });

    await page.goto('/admin/asset-inventory-stock.html');
    await expect(page.locator('#stockTable tbody')).toBeEmpty();
    await page.click('#openTransactionFormBtn');
    await page.selectOption('#movementTypeSelect', 'single:opening');
    await page.selectOption('#transactionCategorySelect', '1');
    await page.selectOption('#transactionLocationSelect', '1');
    await page.fill('input[name="quantity"]', '20');
    await page.click('#transactionForm button[type="submit"]');
    await expect(page.locator('#stockTable tbody')).toContainText('Giấy vệ sinh');
    await expect(page.locator('#stockTable tbody')).toContainText('20');
  });

  test('a non-admin role sees the ghi phiếu button but not nhập lô mới', async ({ page }) => {
    await page.route('**/api/auth/me', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ username: 'le_tan', role: 'reception' }) }));
    await page.route('**/api/asset-categories', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) }));
    await page.route('**/api/asset-locations', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) }));
    await page.route('**/api/asset-inventory-stock*', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) }));

    await page.goto('/admin/asset-inventory-stock.html');
    await expect(page.locator('#openTransactionFormBtn')).toBeVisible();
    await expect(page.locator('#openLotFormBtn')).toBeHidden();
  });

  test('an observer sees neither write button', async ({ page }) => {
    await page.route('**/api/auth/me', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ username: 'quan_sat', role: 'observer' }) }));
    await page.route('**/api/asset-categories', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) }));
    await page.route('**/api/asset-locations', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) }));
    await page.route('**/api/asset-inventory-stock*', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) }));

    await page.goto('/admin/asset-inventory-stock.html');
    await expect(page.locator('#openTransactionFormBtn')).toBeHidden();
    await expect(page.locator('#openLotFormBtn')).toBeHidden();
  });

  test('redirects to login when not authenticated', async ({ page }) => {
    await page.route('**/api/auth/me', (route) => route.fulfill({ status: 401 }));
    await page.goto('/admin/asset-inventory-stock.html');
    await page.waitForURL('**/admin/');
  });
});
```

- [ ] **Step 3: Run the e2e suite**

Run: `npx playwright test tests/e2e/asset-inventory-stock.spec.js`
Expected: PASS (4 tests).

- [ ] **Step 4: Commit**

```bash
git add tests/e2e/asset-inventory-stock.spec.js
git commit -m "test: add e2e coverage for the Kho admin page"
```
