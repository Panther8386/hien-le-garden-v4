import { describe, it, expect, vi, beforeEach } from 'vitest';
import { env as baseEnv } from 'cloudflare:test';
import { alertEmailFailure } from '../lib/emailFailureAlert.js';

const TELEGRAM_URL = 'https://api.telegram.org/bottest-token/sendMessage';
const env = { ...baseEnv, TELEGRAM_BOT_TOKEN: 'test-token' };

function telegramBodies(fetchMock) {
  return fetchMock.mock.calls.filter(([url]) => url === TELEGRAM_URL).map(([, options]) => JSON.parse(options.body));
}

beforeEach(async () => {
  await env.DB.exec('DELETE FROM notification_settings');
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}', { status: 200 })));
});

async function setNotifyChat(chatId) {
  await env.DB.prepare(`INSERT INTO notification_settings (booking_notify_chat_id, updated_at) VALUES (?, '2026-11-01T00:00:00Z')`).bind(chatId).run();
}

describe('alertEmailFailure', () => {
  it('sends the staff notify chat a Markdown alert with guest, email, feedback id and reason', async () => {
    await setNotifyChat('555');
    await alertEmailFailure(env, {
      source: 'feedback',
      feedbackId: 'fb-1',
      guestName: 'Nguyễn *Văn* A',
      email: 'a_b@example.com',
      failure: { ok: false, reason: 'http_error', status: 500 },
    });

    const bodies = telegramBodies(fetch);
    expect(bodies).toHaveLength(1);
    expect(bodies[0].chat_id).toBe('555');
    expect(bodies[0].parse_mode).toBe('Markdown');
    expect(bodies[0].text).toBe([
      '⚠️ *Gửi email thất bại*',
      '',
      'Loại: Voucher tự động sau góp ý',
      'Khách: Nguyễn \\*Văn\\* A',
      'Email: a\\_b@example.com',
      'Mã góp ý: fb-1',
      'Lý do: Brevo trả lỗi HTTP 500',
    ].join('\n'));
  });

  it('names the staff member for a manual send', async () => {
    await setNotifyChat('555');
    await alertEmailFailure(env, {
      source: 'manual',
      sentBy: 'le_tan_a',
      feedbackId: 'fb-1',
      guestName: 'A',
      email: 'a@example.com',
      failure: { ok: false, reason: 'network_error' },
    });
    const [body] = telegramBodies(fetch);
    expect(body.text).toContain('Loại: Nhân viên gửi thủ công (le\\_tan\\_a)');
    expect(body.text).toContain('Lý do: Không kết nối được tới Brevo');
  });

  it('explains a missing BREVO_API_KEY', async () => {
    await setNotifyChat('555');
    await alertEmailFailure(env, { source: 'feedback', feedbackId: 'fb-1', guestName: 'A', email: 'a@example.com', failure: { ok: false, reason: 'not_configured' } });
    const [body] = telegramBodies(fetch);
    expect(body.text).toContain('Lý do: Chưa cấu hình BREVO\\_API\\_KEY');
  });

  it('uses the most recent notify chat', async () => {
    await setNotifyChat('old');
    await setNotifyChat('new');
    await alertEmailFailure(env, { source: 'feedback', feedbackId: 'fb-1', guestName: 'A', email: 'a@example.com', failure: { ok: false, reason: 'network_error' } });
    expect(telegramBodies(fetch).map((b) => b.chat_id)).toEqual(['new']);
  });

  it('does nothing when no notify chat is configured', async () => {
    await alertEmailFailure(env, { source: 'feedback', feedbackId: 'fb-1', guestName: 'A', email: 'a@example.com', failure: { ok: false, reason: 'network_error' } });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('never throws, even when the settings lookup fails', async () => {
    const brokenEnv = { ...env, DB: { prepare() { throw new Error('D1 down'); } } };
    await expect(
      alertEmailFailure(brokenEnv, { source: 'feedback', feedbackId: 'fb-1', guestName: 'A', email: 'a@example.com', failure: { ok: false, reason: 'network_error' } })
    ).resolves.toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('never throws when Telegram itself fails', async () => {
    await setNotifyChat('555');
    fetch.mockRejectedValue(new Error('telegram down'));
    await expect(
      alertEmailFailure(env, { source: 'feedback', feedbackId: 'fb-1', guestName: 'A', email: 'a@example.com', failure: { ok: false, reason: 'network_error' } })
    ).resolves.toBeUndefined();
  });
});
