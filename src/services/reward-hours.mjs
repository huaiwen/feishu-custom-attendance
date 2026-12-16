import { getMeta, setMeta, writeAuditLog } from '../db/index.mjs';
import { assert, cleanNumber } from './errors.mjs';
import { addDays } from './geo.mjs';
import { requireOrgAdmin } from './access.mjs';

export const EGG_FULL_HOURS = 8;
export const EGG_MIN_HOURS_EXCLUSIVE = 2;
const PREFIX = 'location-full-hours:';

// Effective dates use the attendance calendar, including when older punches are
// corrected. The default needs no migration and no write on startup.
export function loadRewardHours(db) {
  return new Map(db.prepare('SELECT key,value FROM kv_meta WHERE key LIKE ?').all(PREFIX + '%')
    .map(row => [row.key.slice(PREFIX.length), JSON.parse(row.value)]));
}

export function fullHoursFor(history, locationId, date) {
  const entries = history?.get(locationId);
  return entries?.findLast(x => x.from <= date)?.hours ?? EGG_FULL_HOURS;
}

export function describeRewardHours(history, locationId, today) {
  const fullHours = fullHoursFor(history, locationId, today);
  const next = history.get(locationId)?.at(-1);
  return {
    fullHours,
    pendingFullHours: next?.from > today ? next.hours : null,
    pendingFullHoursFrom: next?.from > today ? next.from : null,
  };
}

// Caller holds the location edit transaction.
export function setRewardHours(db, actor, locationId, hours, today, expectedHours) {
  requireOrgAdmin(actor);
  assert(!actor.previewing, '预览模式不可保存', 403);
  cleanNumber(hours, '满额时长', EGG_MIN_HOURS_EXCLUSIVE + 0.5, 24);
  assert(Number.isInteger(hours * 2), '满额时长以半小时为单位');
  const key = PREFIX + locationId;
  const entries = getMeta(db, key, []);
  const previous = entries.at(-1)?.hours ?? EGG_FULL_HOURS;
  assert(expectedHours === undefined || expectedHours === previous, '满额时长已被修改，请刷新后重试', 409);
  if (previous === hours) return null;
  const started = db.prepare('SELECT 1 FROM punch_records WHERE date=? AND location_id=? LIMIT 1').get(today, locationId);
  const from = started ? addDays(today, 1) : today;
  const retained = entries.filter(x => x.from < from);
  if ((retained.at(-1)?.hours ?? EGG_FULL_HOURS) !== hours) retained.push({ from, hours });
  setMeta(db, key, retained);
  writeAuditLog(db, {actorId:actor.userId, actorName:actor.name, action:'location.full_hours',
    targetType:'location', targetId:locationId, summary:`满额时长由 ${previous} 小时调整为 ${hours} 小时，${from} 起生效`,
    detail:{previous, hours, from}});
  return from;
}
