import { onCallback } from '../lib/bot.js';

export default async function (callbackQuery) {
  try {
    await onCallback(callbackQuery);
  } catch (e) {
    console.error('callback handler failed', e);
  }
}
