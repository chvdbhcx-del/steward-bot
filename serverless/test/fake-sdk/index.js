// Подмена модуля 'sdk': db — node:sqlite, api — запись вызовов.
export { db } from './db.js';

export class BotApiError extends Error {
  constructor(code, description) { super(description); this.code = code; this.description = description; }
}

export class InputFile { constructor(bytes, name) { this.bytes = bytes; this.name = name; } }

export const files = new Map();
export const calls = [];
let mid = 1000;

export const api = new Proxy({}, {
  get(_, method) {
    if (method === 'getMe') return async () => ({ id: 42, is_bot: true, username: 'steward_demo_bot' });
    if (method === 'getFileContent') return async (id) => files.get(typeof id === 'string' ? id : id.file_id);
    return async (params) => {
      calls.push({ method, ...params });
      if (method === 'sendMessage' || method === 'sendDocument') return { message_id: ++mid, chat: { id: params.chat_id } };
      return true;
    };
  },
});
