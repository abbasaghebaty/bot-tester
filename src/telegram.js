export function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function mention(p) {
  if (p.user_id < 0) return `<b>${esc(p.name)} (d${-p.user_id})</b>`; // بازیکن دامی تست
  return `<a href="tg://user?id=${p.user_id}">${esc(p.name)}</a>`;
}

export async function send(env, chatId, text, replyTo) {
  await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendMessage`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      chat_id: chatId,
      text,
      parse_mode: 'HTML',
      reply_to_message_id: replyTo,
      allow_sending_without_reply: true,
    }),
  });
}
