import { onMessage } from '../lib/bot.js';

export default async function (message) {
  try {
    await onMessage(message);
  } catch (e) {
    console.error('message handler failed', e);
  }
}
