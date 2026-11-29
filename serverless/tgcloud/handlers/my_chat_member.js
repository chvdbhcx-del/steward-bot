// Любое обновление — повод проверить таймеры (фоновых задач на платформе нет).
import { onAnyUpdate } from '../lib/bot.js';

export default async function () {
  try {
    await onAnyUpdate();
  } catch (e) {
    console.error('tick failed', e);
  }
}
