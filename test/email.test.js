import { describe, it, expect, vi, beforeEach } from 'vitest';
import { sendPromoEmail, sendPromoEmailWithReason } from '../lib/email.js';

describe('sendPromoEmail', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('calls the Brevo API with the given recipient, subject, and HTML body', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 201 }));
    vi.stubGlobal('fetch', fetchMock);

    const result = await sendPromoEmail(
      { BREVO_API_KEY: 'test-key' },
      { to: 'khach@example.com', toName: 'Nguyễn Văn A', subject: 'Mã ưu đãi', html: '<p>xin chào</p>' }
    );

    expect(result).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, options] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.brevo.com/v3/smtp/email');
    expect(options.headers['api-key']).toBe('test-key');
    const body = JSON.parse(options.body);
    expect(body.to).toEqual([{ email: 'khach@example.com', name: 'Nguyễn Văn A' }]);
    expect(body.subject).toBe('Mã ưu đãi');
    expect(body.htmlContent).toBe('<p>xin chào</p>');
    expect(body.sender).toEqual({ name: 'Hiền Lê Garden', email: 'hello@hienlegarden.vn' });
    // Regression: the unverified pre-release sender must never reach Brevo.
    expect(options.body.includes('khuyenmai@hienlegarden.vn')).toBe(false);
  });

  it('returns false and does not throw when the Brevo API call fails', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('error', { status: 500 })));
    const result = await sendPromoEmail({ BREVO_API_KEY: 'test-key' }, { to: 'x@example.com', toName: 'X', subject: 's', html: 'h' });
    expect(result).toBe(false);
  });

  it('returns false and does not throw when fetch itself rejects', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('network down')));
    const result = await sendPromoEmail({ BREVO_API_KEY: 'test-key' }, { to: 'x@example.com', toName: 'X', subject: 's', html: 'h' });
    expect(result).toBe(false);
  });

  it.each([[{}], [{ BREVO_API_KEY: '' }], [{ BREVO_API_KEY: undefined }]])(
    'returns false without calling Brevo when BREVO_API_KEY is not configured (%j)',
    async (env) => {
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);
      const result = await sendPromoEmail(env, { to: 'x@example.com', toName: 'X', subject: 's', html: 'h' });
      expect(result).toBe(false);
      expect(fetchMock).not.toHaveBeenCalled();
    }
  );
});

describe('sendPromoEmailWithReason', () => {
  const args = { to: 'x@example.com', toName: 'X', subject: 's', html: 'h' };

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('returns ok:true when Brevo accepts the email', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}', { status: 201 })));
    expect(await sendPromoEmailWithReason({ BREVO_API_KEY: 'k' }, args)).toEqual({ ok: true });
  });

  it('reports not_configured without calling Brevo when the key is missing', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    expect(await sendPromoEmailWithReason({}, args)).toEqual({ ok: false, reason: 'not_configured' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reports http_error with the status when Brevo rejects the request', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('quota', { status: 402 })));
    expect(await sendPromoEmailWithReason({ BREVO_API_KEY: 'k' }, args)).toEqual({ ok: false, reason: 'http_error', status: 402 });
  });

  it('reports network_error when fetch rejects', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('network down')));
    expect(await sendPromoEmailWithReason({ BREVO_API_KEY: 'k' }, args)).toEqual({ ok: false, reason: 'network_error' });
  });
});
