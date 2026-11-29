// Бота добавили в чат или удалили. В посторонних чатах бот не остаётся.
import { onMyChatMember } from '../lib/bot.js';

export default async function (update) {
  try {
    await onMyChatMember(update);
  } catch (e) {
    console.error('my_chat_member handler failed', e);
  }
}
