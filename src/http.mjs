import { AppError, assert, assertObject } from './services/errors.mjs';

const MAX_BODY = 256 * 1024;

export const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

export function parseCookie(req, name) {
  const pair = (req.headers.cookie || '').split(';').map(s => s.trim()).find(s => s.startsWith(`${name}=`));
  return pair ? pair.slice(name.length + 1) : '';
}

export async function readJsonBody(req) {
  assert(req.headers['content-type']?.startsWith('application/json'), '请使用 JSON 请求', 415);
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    assert(size <= MAX_BODY, '请求内容过大', 413);
    chunks.push(chunk);
  }
  if (size === 0) return {};
  try {
    const val = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    assertObject(val);
    return val;
  } catch (e) {
    if (e instanceof AppError) throw e;
    throw new AppError('JSON 格式不正确', 400);
  }
}
