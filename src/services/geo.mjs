import gcoord from '../vendor/gcoord.mjs';
import { TIMEZONE } from '../config.mjs';
import { assert, assertObject, cleanNumber } from './errors.mjs';

export function validDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function timeToMinutes(value) {
  assert(typeof value === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value), '时间格式应为 HH:mm（00:00–23:59）');
  const [h, m] = value.split(':').map(Number);
  return h * 60 + m;
}

export function addDays(isoDate, days) {
  const d = new Date(`${isoDate}T12:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function enumerateDates(from, to) {
  assert(validDate(from) && validDate(to), '日期格式须为 YYYY-MM-DD');
  assert(from <= to, '结束日期不能早于开始日期');
  const days = Math.round((Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / 86400000);
  assert(days <= 366, '单次查询或操作最多包含 367 天');
  const result = [];
  for (let i = 0; i <= days; i++) result.push(addDays(from, i));
  return result;
}

// ISO weekday: 1 = Monday .. 7 = Sunday
export function isoWeekday(isoDate) {
  const day = new Date(`${isoDate}T12:00:00.000Z`).getUTCDay();
  return day === 0 ? 7 : day;
}

export function clockParts(date = new Date(), timezone = TIMEZONE) {
  assert(date instanceof Date && Number.isFinite(date.getTime()), '时间无效');
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(date).map(p => [p.type, p.value]),
  );
  const dateStr = `${parts.year}-${parts.month}-${parts.day}`;
  return {
    date: dateStr,
    time: `${parts.hour}:${parts.minute}`,
    timeWithSeconds: `${parts.hour}:${parts.minute}:${parts.second}`,
    minutes: Number(parts.hour) * 60 + Number(parts.minute),
  };
}

export function shanghaiTimestampMs(date, hhmm) {
  return Date.parse(`${date}T${hhmm}:00+08:00`);
}

export function distanceMeters(lat1, lon1, lat2, lon2) {
  const rad = Math.PI / 180;
  const a = Math.sin((lat2 - lat1) * rad / 2) ** 2
    + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin((lon2 - lon1) * rad / 2) ** 2;
  return 6371000 * 2 * Math.asin(Math.sqrt(Math.min(1, Math.max(0, a))));
}

/**
 * Evaluate GPS coordinates against a configured attendance location.
 * Supports two modes per location:
 * - strict (indoor_tolerant = 0): accuracy <= min(radius, 100) AND distance + accuracy <= radius
 * - indoor_tolerant (indoor_tolerant = 1): accuracy <= max(radius, 200) AND distance <= radius + min(accuracy * 0.5, 80)
 *   This prevents indoor labs / office buildings from rejecting users who are physically inside
 *   when phone GPS reports 40–150m accuracy, while still logging exact distance, accuracy, and tolerance flag.
 */
export function evaluateLocation(location, input, now = new Date()) {
  assertObject(input);
  assert(location, '请选择有效的工作地点');
  const coordinateSystem = input.coordinateSystem;
  assert(coordinateSystem === 'wgs84' || coordinateSystem === 'gcj02', '定位坐标系必须为 wgs84 或 gcj02，请重新获取位置');

  const centerSystem = location.coordinate_system || location.coordinateSystem || 'gcj02';
  assert(centerSystem === 'wgs84' || centerSystem === 'gcj02', '地点坐标系配置无效，请联系管理员');

  const latitude = cleanNumber(input.latitude, '定位纬度', -90, 90);
  const longitude = cleanNumber(input.longitude, '定位经度', -180, 180);
  const accuracy = cleanNumber(input.accuracy, '定位精度（米）', 0, 100000);

  assert(
    typeof input.locatedAt === 'string'
    && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(input.locatedAt)
    && validDate(input.locatedAt.slice(0, 10)),
    '定位时间无效，请重新获取位置',
  );
  const locatedMs = Date.parse(input.locatedAt);
  assert(
    Number.isFinite(locatedMs) && now.getTime() - locatedMs <= 120_000 && locatedMs - now.getTime() <= 10_000,
    '定位已过期或时间异常，请重新获取位置',
  );

  const indoorTolerant = Boolean(location.indoor_tolerant ?? location.indoorTolerant ?? 1);
  const maxAccuracy = indoorTolerant ? Math.min(Math.max(location.radius, 200), 500) : Math.min(location.radius, 100);
  assert(
    accuracy <= maxAccuracy,
    `当前定位误差较大（约 ${Math.round(accuracy)} 米，需优于 ${maxAccuracy} 米），请靠近窗边或开阔处重试`, 400, 'LOW_ACCURACY',
  );

  const [lngAtCenter, latAtCenter] = gcoord.transform(
    [longitude, latitude],
    coordinateSystem === 'gcj02' ? gcoord.GCJ02 : gcoord.WGS84,
    centerSystem === 'gcj02' ? gcoord.GCJ02 : gcoord.WGS84,
  );
  const rawDistance = distanceMeters(latAtCenter, lngAtCenter, location.latitude, location.longitude);
  const strictPass = accuracy <= Math.min(location.radius, 100) && rawDistance + accuracy <= location.radius + 1e-6;

  if (strictPass) {
    return {
      distance: Math.round(rawDistance * 10) / 10,
      accuracy: Math.round(accuracy * 10) / 10,
      gpsTolerantUsed: false,
    };
  }

  if (indoorTolerant) {
    const buffer = Math.min(accuracy * 0.5, 80);
    if (rawDistance <= location.radius + buffer + 1e-6) {
      return {
        distance: Math.round(rawDistance * 10) / 10,
        accuracy: Math.round(accuracy * 10) / 10,
        gpsTolerantUsed: true,
      };
    }
  }

  assert(
    false,
    `当前位置不在「${location.name}」有效围栏范围内（距中心 ${Math.round(rawDistance)} 米，范围 ${location.radius} 米，定位误差 ±${Math.round(accuracy)} 米）`, 400, 'OUTSIDE_LOCATION',
  );
}
