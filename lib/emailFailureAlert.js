import { sendTelegramMessage, escapeMarkdown } from './telegram.js';

const SOURCE_LABELS = {
  feedback: () => 'Voucher tự động sau góp ý',
  manual: (sentBy) => `Nhân viên gửi thủ công (${sentBy})`,
};

function describeFailure(failure) {
  if (failure.reason === 'not_configured') return 'Chưa cấu hình BREVO_API_KEY';
  if (failure.reason === 'http_error') return `Brevo trả lỗi HTTP ${failure.status}`;
  return 'Không kết nối được tới Brevo';
}

// Báo cho nhóm Telegram nhận thông báo đặt phòng khi một email gửi khách thất bại.
// Không bao giờ throw: email đã thất bại và được ghi message_log, cảnh báo chỉ là phụ.
export async function alertEmailFailure(env, { source, sentBy, feedbackId, guestName, email, failure }) {
  try {
    const setting = await env.DB.prepare(`SELECT booking_notify_chat_id FROM notification_settings ORDER BY id DESC LIMIT 1`).first();
    if (!setting) return;
    const lines = [
      '⚠️ *Gửi email thất bại*',
      '',
      `Loại: ${escapeMarkdown(SOURCE_LABELS[source](sentBy))}`,
      `Khách: ${escapeMarkdown(guestName)}`,
      `Email: ${escapeMarkdown(email)}`,
      `Mã góp ý: ${escapeMarkdown(feedbackId)}`,
      `Lý do: ${escapeMarkdown(describeFailure(failure))}`,
    ];
    await sendTelegramMessage(env, { chatId: setting.booking_notify_chat_id, text: lines.join('\n') });
  } catch (err) {
    console.error('Email failure alert failed', err);
  }
}
