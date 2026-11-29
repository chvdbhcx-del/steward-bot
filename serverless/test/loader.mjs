// Подключается через --import: перенаправляет 'sdk' и 'sdk/db' на тестовые подмены.
import { register } from 'node:module';
register(new URL('./hooks.mjs', import.meta.url));
