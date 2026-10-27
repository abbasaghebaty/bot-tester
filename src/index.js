import { handleUpdate } from './commands.js';

export default {
  async fetch(req, env) {
    if (req.method !== 'POST') return new Response('ok');
    if (env.WEBHOOK_SECRET && req.headers.get('X-Telegram-Bot-Api-Secret-Token') !== env.WEBHOOK_SECRET) {
      return new Response('forbidden', { status: 403 });
    }
    const update = await req.json();
    try {
      await handleUpdate(update, env);
    } catch (e) {
      console.error(e);
    }
    return new Response('ok');
  },
};
