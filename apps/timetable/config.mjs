import { join, resolve } from 'node:path';
import { PROJECT_ROOT } from '../../src/config.mjs';

export const PREFIX = '/timetable';
export const CALENDAR_SCOPES = [
  'calendar:calendar:create', 'calendar:calendar:read', 'calendar:calendar.event:create',
  'calendar:calendar.event:update', 'calendar:calendar.event:delete', 'offline_access',
];

export function configFor(env, dbPath, statePath) {
  const appId = env.TIMETABLE_APP_ID?.trim();
  const appSecret = env.TIMETABLE_APP_SECRET?.trim();
  const origin = env.TIMETABLE_ORIGIN?.trim();
  const key = env.TIMETABLE_ENCRYPTION_KEY?.trim();
  const prod = Boolean(appId || appSecret || origin || key || env.NODE_ENV === 'production' ||
    env.TIMETABLE_DB_PATH || env.TIMETABLE_STATE_PATH || env.TIMETABLE_TENANT_KEY);
  if (prod && (!/^cli_[a-zA-Z0-9_-]+$/.test(appId || '') || !appSecret || !origin ||
      !/^[a-f0-9]{64}$/i.test(key || '') || !origin.startsWith('https://') || new URL(origin).origin !== origin)) {
    throw new Error('课表需要独立飞书凭证、HTTPS Origin 和 32 字节十六进制加密密钥');
  }
  if (appId && appId === env.FEISHU_APP_ID) throw new Error('课表不能复用签到应用的身份');
  const port = Number(env.TIMETABLE_PORT ?? 4174);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('无效的课表端口');
  const file = dbPath || env.TIMETABLE_DB_PATH || join(PROJECT_ROOT,'data',prod ? 'attendance.db' : 'demo.db');
  const stateFile = statePath || env.TIMETABLE_STATE_PATH || (file === ':memory:' ? file : file + '.timetable');
  if (file !== ':memory:' && resolve(file) === resolve(stateFile)) throw new Error('日历授权库必须独立存放');
  return {
    mode: prod ? 'feishu' : 'demo', host: '127.0.0.1', port, origin,
    appId, appSecret, key, tenantKey: env.TIMETABLE_TENANT_KEY?.trim(), adminOpenIds: [],
    dbPath: file, statePath: stateFile,
    baseUrl: (origin || '') + PREFIX,
  };
}
