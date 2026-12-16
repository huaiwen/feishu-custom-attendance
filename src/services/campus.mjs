import { getMeta, setMeta } from '../db/index.mjs';
import { AppError, assert, cleanNumber } from './errors.mjs';
import { clockParts, evaluateLocation, isoWeekday, timeToMinutes } from './geo.mjs';

// Planned but unverified campus events must not be attributed to a particular
// building. Actual punches and successful spot checks store the matched site.
export const CAMPUS_ID = '__campus__';
export const DAY_END = 18 * 60;
export const DAY_START = 6 * 60;

export function validateCampusSegment(seg, active) {
  assert(timeToMinutes(seg.start) >= DAY_START && timeToMinutes(seg.end) <= DAY_END,
    '校内日班只允许安排在 06:00 至 18:00 之间');
  assert(Array.isArray(seg.locationIds) && seg.locationIds.length > 0, '请至少选择一个校内区域');
  const locationIds = [...new Set(seg.locationIds)];
  assert(locationIds.every(id => typeof id === 'string' && active.has(id)), '校内区域已停用或不存在，请重新选择');
  const campusSpotProb = cleanNumber(seg.campusSpotProb, '日班随机抽查概率', 1, 100);
  assert(Number.isInteger(campusSpotProb), '抽查概率须为整数');
  return { start: seg.start, end: seg.end, locationMode: 'campus', locationIds, campusSpotProb };
}

// A seat change takes effect immediately on the physical plan. For campus
// attendance the first configuration of each day remains valid through checkout.
// Store only changed bindings, in the same transaction as the change itself.
export function trackCampusSeats(db, ids, now = new Date()) {
  const read = db.prepare(`SELECT w.id AS workstation_id, w.location_id, w.code, w.building_room, a.is_primary
    FROM workstation_assignments a JOIN workstations w ON w.id=a.workstation_id AND w.active=1
    WHERE a.user_id=? ORDER BY a.is_primary DESC, a.created_at, w.id`);
  // No additional member history for students outside the feature.
  const participates = db.prepare(`SELECT 1 FROM users u JOIN schedule_rules r
    ON (r.scope_type='user' AND r.scope_id=u.id) OR (r.scope_type='group' AND r.scope_id=u.group_id)
    WHERE u.id=? AND r.active=1 AND r.segments_json LIKE '%"campus"%'
    UNION ALL SELECT 1 FROM schedule_overrides WHERE user_id=? AND segments_json LIKE '%"campus"%' LIMIT 1`);
  const before = new Map([...new Set(ids)].filter(id => participates.get(id, id)).map(id => [id, read.all(id)]));
  return () => {
    const through = clockParts(now).date;
    for (const [id, seats] of before) {
      if (JSON.stringify(seats) === JSON.stringify(read.all(id))) continue;
      const key = 'campus-seats:' + id;
      const history = getMeta(db, key, []);
      if (history.some(s => s.through === through)) continue;
      history.push({ through, seats });
      setMeta(db, key, history);
    }
  };
}

export function loadCampusHistory(db, ids) {
  if (!ids.length) return new Map();
  const keys = ids.map(id => 'campus-seats:' + id);
  const rows = db.prepare(`SELECT key,value FROM kv_meta WHERE key IN (${keys.map(() => '?').join(',')})`).all(...keys);
  return new Map(rows.map(r => [r.key.slice('campus-seats:'.length), JSON.parse(r.value)]));
}

export function hasCampusRule(user, date, ctx) {
  const override = ctx.overridesByKey?.get(`${user.id}:${date}`);
  if (override) {
    return !override.is_rest_day && override.segments.some(s => s.locationMode === 'campus');
  }
  const holiday = ctx.holidaysByDate?.get(date);
  const weekday = holiday?.kind === 'workday' ? 1 : isoWeekday(date);
  const validRule = r => r.weekdays.includes(weekday)
    && (!r.effective_from || r.effective_from <= date)
    && (!r.effective_to || r.effective_to >= date);
  const userRule = ctx.rules.find(r => r.scope_type === 'user' && r.scope_id === user.id && validRule(r));
  if (userRule) return userRule.segments.some(s => s.locationMode === 'campus');
  const groupRule = user.group_id ? ctx.rules.find(r => r.scope_type === 'group' && r.scope_id === user.group_id && validRule(r)) : null;
  return Boolean(groupRule?.segments.some(s => s.locationMode === 'campus'));
}

export function resolveCampusSegment(seg, userId, date, ctx, resolveDesk) {
  const history = ctx.campusHistory?.get(userId);
  const seats = history?.find(h => date <= h.through)?.seats ?? ctx.workstationsByUser.get(userId) ?? [];
  const settings = { locationMode: 'campus', locationIds: seg.locationIds, campusSpotProb: seg.campusSpotProb };
  // A one-off reservation alone does not move a student out of area attendance.
  if (seats.length) {
    const resolved = resolveDesk({ ...seg, locationMode: 'primary_workstation' }, seats, [], ctx.locationsById);
    if (!resolved.missingLocation) {
      return { ...resolved, ...settings, campusArea: false };
    }
  }
  const allowed = seg.locationIds.map(id => ctx.locationsById.get(id)).filter(loc => loc && !loc.archived);
  const label = allowed.map(loc => loc.short_name || loc.name).join('、');
  return {
    ...settings, start: seg.start, end: seg.end, campusArea: true,
    locationId: CAMPUS_ID, locationName: label || '校内区域已停用', locationShortName: label || '校内区域已停用',
    locationColor: '#245fdf', locationAddress: '', locationRadius: 0, indoorTolerant: false,
    workstationId: null, workstationLabel: '', missingLocation: !allowed.length,
    eggUnitRmb: Number(allowed[0]?.egg_unit_rmb ?? 50),
  };
}

// Validate every candidate against its own radius, coordinate system and indoor
// policy. Prefer strict hits, then the nearest center when fences overlap.
export function matchCampusLocation(locations, input, now) {
  const active = locations.filter(loc => loc && !loc.archived);
  assert(active.length, '没有可用校内区域，请联系管理员', 409);
  const hits = [];
  let outside = false, accuracyError;
  for (const location of active) {
    try { hits.push({ location, geo: evaluateLocation(location, input, now) }); }
    catch (err) {
      if (!(err instanceof AppError)) throw err;
      if (err.code === 'OUTSIDE_LOCATION') outside = true;
      else if (err.code === 'LOW_ACCURACY') accuracyError = err;
      else throw err;
    }
  }
  if (!hits.length && !outside && accuracyError) throw accuracyError;
  assert(hits.length, `请在允许区域内确认定位（${active.map(l => l.short_name || l.name).join('、')}），或刷新定位后重试`, 400, 'OUTSIDE_LOCATION');
  return hits.sort((a,b) => Number(a.geo.gpsTolerantUsed) - Number(b.geo.gpsTolerantUsed) || a.geo.distance - b.geo.distance)[0];
}
