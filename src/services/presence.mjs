import { DAY_END, matchCampusLocation } from './campus.mjs';
import { displayTerms } from './terms.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { withTransaction, writeAuditLog, getMeta, setMeta } from '../db/index.mjs';
import { assert, cleanNumber, cleanText } from './errors.mjs';
import { clockParts, evaluateLocation, timeToMinutes, shanghaiTimestampMs } from './geo.mjs';
import { loadScheduleContext, resolveUserDaySchedule, isEffectivelyExempt } from './schedule-engine.mjs';

export const SPOT_CHECK_BONUS_EGGS = 1;

export function computeUserTrustProfile(db, userId, now = new Date()) {
  const today = clockParts(now).date;
  const fromDate = new Date(`${today}T12:00:00Z`);
  fromDate.setUTCDate(fromDate.getUTCDate() - 13);
  const from = fromDate.toISOString().slice(0, 10);

  const punchStats = db.prepare(`
    SELECT
      COUNT(DISTINCT date) AS punched_days,
      SUM(CASE WHEN network_anomaly = 1 THEN 1 ELSE 0 END) AS net_anomalies
    FROM punch_records
    WHERE user_id = ? AND date >= ? AND date <= ?
  `).get(userId, from, today) || { punched_days: 0, net_anomalies: 0 };

  const spotStats = db.prepare(`
    SELECT
      SUM(CASE WHEN status IN ('missed', 'voided') THEN 1 ELSE 0 END) AS bad_spots,
      SUM(CASE WHEN network_anomaly = 1 THEN 1 ELSE 0 END) AS spot_net_anomalies,
      SUM(CASE WHEN status = 'passed' THEN 1 ELSE 0 END) AS passed_spots
    FROM spot_checks
    WHERE user_id = ? AND date >= ? AND date <= ?
  `).get(userId, from, today) || { bad_spots: 0, spot_net_anomalies: 0, passed_spots: 0 };

  const punchedDays = Number(punchStats.punched_days || 0);
  const netAnomalies = Number(punchStats.net_anomalies || 0) + Number(spotStats.spot_net_anomalies || 0);
  const badSpots = Number(spotStats.bad_spots || 0);
  const passedSpots = Number(spotStats.passed_spots || 0);

  if (netAnomalies >= 1 || badSpots >= 1) {
    const parts = [];
    if (netAnomalies >= 1) parts.push(`近14天网络异常 ${netAnomalies} 次`);
    if (badSpots >= 1) parts.push(`抽查超时/作废 ${badSpots} 次`);
    return {
      tier: 'watch',
      label: '重点核验',
      multiplier: 1.8,
      punchedDays,
      netAnomalies,
      badSpots,
      passedSpots,
      reason: parts.join('，'),
    };
  }
  if (punchedDays >= 5) {
    return {
      tier: 'high',
      label: '高信用·低打扰',
      multiplier: 0.35,
      punchedDays,
      netAnomalies: 0,
      badSpots: 0,
      passedSpots,
      reason: `近14天稳定出勤 ${punchedDays} 天且无异常，抽查频率已自动下调`,
    };
  }
  return {
    tier: 'normal',
    label: '标准信用',
    multiplier: 1.0,
    punchedDays,
    netAnomalies: 0,
    badSpots: 0,
    passedSpots,
    reason: '按分组基准抽查概率执行',
  };
}

// ======================== Network Environment Detection ========================

export function extractClientIp(req, trustedProxyIps = []) {
  const remote = normalizeIp(req.socket?.remoteAddress || '');
  const isTrusted = ip => Boolean(
    ip && (ip === '127.0.0.1' || ip === '::1' || (Array.isArray(trustedProxyIps) && trustedProxyIps.includes(ip))),
  );
  if (isTrusted(remote)) {
    const xff = req.headers['x-forwarded-for'];
    if (typeof xff === 'string' && xff.trim()) {
      const parts = xff.split(',').map(s => normalizeIp(s)).filter(Boolean);
      for (let i = parts.length - 1; i >= 0; i--) {
        if (!isTrusted(parts[i])) return parts[i];
      }
      if (parts.length > 0) return parts[0];
    }
    const realIp = typeof req.headers['x-real-ip'] === 'string' ? req.headers['x-real-ip'].trim() : '';
    if (realIp) return normalizeIp(realIp);
  }
  return remote;
}

export function normalizeIp(raw) {
  let ip = String(raw || '').trim();
  if (!ip) return '';
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  // Strip port if IPv4:port
  if (/^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(ip)) ip = ip.split(':')[0];
  return ip;
}

export function ipToSubnet(ip) {
  const clean = normalizeIp(ip);
  if (!clean) return '';
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(clean)) {
    const parts = clean.split('.');
    return `${parts[0]}.${parts[1]}.${parts[2]}.*`;
  }
  // IPv6 /48 prefix
  if (clean.includes(':')) {
    return `${clean.split(':').slice(0, 3).join(':')}::/48`;
  }
  return clean;
}

function ipMatchesRule(ip, rule) {
  const cleanIp = normalizeIp(ip);
  const r = String(rule || '').trim();
  if (!cleanIp || !r) return false;
  if (r === cleanIp) return true;
  if (r.endsWith('.*')) {
    return cleanIp.startsWith(r.slice(0, -1));
  }
  if (r.endsWith('.')) {
    return cleanIp.startsWith(r);
  }
  // Support CIDR /24 or /16 for IPv4
  const cidr = r.match(/^(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})\/(\d{1,2})$/);
  if (cidr && /^\d{1,3}(?:\.\d{1,3}){3}$/.test(cleanIp)) {
    const toNum = s => s.split('.').reduce((acc, p) => (acc << 8) | Number(p), 0) >>> 0;
    const bits = Number(cidr[2]);
    if (bits >= 0 && bits <= 32) {
      const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
      return (toNum(cleanIp) & mask) === (toNum(cidr[1]) & mask);
    }
  }
  return false;
}

export function evaluateNetworkContext(db, { userId, locationId, date, segmentIndex, clientIp, networkType = '', campus = false }) {
  const ip = normalizeIp(clientIp);
  const subnet = ipToSubnet(ip);
  const netType = String(networkType || '').trim().toLowerCase().slice(0, 20);
  const loc = locationId ? db.prepare('SELECT id, name, short_name, allowed_ips FROM locations WHERE id = ?').get(locationId) : null;
  const allowedRules = String(loc?.allowed_ips || '')
    .split(/[\s,，;；]+/)
    .map(s => s.trim())
    .filter(Boolean);
  if (!ip) {
    if (allowedRules.length > 0) {
      return {
        clientIp: '',
        clientSubnet: '',
        networkType: netType,
        networkAnomaly: true,
        networkAnomalyReason: `未获取到客户端网络出口，无法核验${loc?.short_name || displayTerms(db, date).site}信任网段`,
      };
    }
    return { clientIp: '', clientSubnet: '', networkType: netType, networkAnomaly: false, networkAnomalyReason: '' };
  }

  const reasons = [];

  // 1. Explicit per-base trusted IP / subnet prefixes (e.g. "202.207., 10.12.*")
  if (allowedRules.length > 0) {
    const ok = allowedRules.some(rule => ipMatchesRule(ip, rule));
    if (!ok) {
      reasons.push(`非${loc?.short_name || displayTerms(db, date).site}信任出口网段（当前 ${subnet}）`);
    }
  }

  // 2. Compare against same-segment sign-in IP/subnet (catches leaving campus between sign-in and spot-check/sign-out!)
  if (userId && date && segmentIndex !== undefined && segmentIndex !== null) {
    const segIn = db.prepare(`
      SELECT location_id, client_ip, client_subnet, network_type
      FROM punch_records
      WHERE user_id = ? AND date = ? AND segment_index = ? AND kind = 'in' AND client_subnet != ''
    `).get(userId, date, segmentIndex);
    if (segIn && (!campus || segIn.location_id === locationId) && segIn.client_subnet && segIn.client_subnet !== subnet) {
      reasons.push(`与本段签到出口不同（签到 ${segIn.client_subnet} → 当前 ${subnet}）`);
    }
  }

  // 3. Auto-learned frequent subnet baseline (only clean non-anomalous records, require >= 3 hits)
  if (allowedRules.length === 0 && locationId) {
    const baseSubnets = db.prepare(`
      SELECT client_subnet, COUNT(*) AS c
      FROM punch_records
      WHERE location_id = ? AND client_subnet != '' AND network_anomaly = 0
      GROUP BY client_subnet
      ORDER BY c DESC
      LIMIT 5
    `).all(locationId);
    const totalBase = baseSubnets.reduce((sum, r) => sum + Number(r.c || 0), 0);
    if (totalBase >= 3) {
      const frequent = baseSubnets.filter(r => r.c >= 3 || (r.c >= 2 && r.c / totalBase >= 0.35)).map(r => r.client_subnet);
      if (frequent.length > 0 && !frequent.includes(subnet)) {
        reasons.push(`非常用${displayTerms(db, date).site}网络（常用 ${frequent[0]}，当前 ${subnet}）`);
      }
    } else if (userId) {
      // Fallback: compare with this user's own historical frequent subnet at this base
      const userSubnets = db.prepare(`
        SELECT client_subnet, COUNT(*) AS c
        FROM punch_records
        WHERE user_id = ? AND location_id = ? AND client_subnet != '' AND network_anomaly = 0
        GROUP BY client_subnet
        ORDER BY c DESC
        LIMIT 3
      `).all(userId, locationId);
      const totalUser = userSubnets.reduce((sum, r) => sum + Number(r.c || 0), 0);
      if (totalUser >= 3 && !userSubnets.some(r => r.client_subnet === subnet && r.c >= 2)) {
        reasons.push(`与个人常用出口不同（常用 ${userSubnets[0].client_subnet}，当前 ${subnet}）`);
      }
    }
  }

  // Note cellular network if user is explicitly on 4G/5G while another anomaly is present or base expects Wi-Fi
  if (netType && !['wifi', 'ethernet', 'unknown', 'none'].includes(netType) && allowedRules.length > 0 && reasons.length > 0) {
    reasons.push(`当前为蜂窝网络(${netType.toUpperCase()})`);
  }

  return {
    clientIp: ip,
    clientSubnet: subnet,
    networkType: netType,
    networkAnomaly: reasons.length > 0,
    networkAnomalyReason: reasons.join('；'),
  };
}

export function getLocationObservedSubnets(db, locationId) {
  return db.prepare(`
    SELECT client_subnet AS subnet, COUNT(*) AS count, MAX(punched_at) AS lastSeenAt
    FROM punch_records
    WHERE location_id = ? AND client_subnet != ''
    GROUP BY client_subnet
    ORDER BY count DESC
    LIMIT 6
  `).all(locationId);
}

// ======================== In-Seat Spot Checks ========================

function cardLink(config, url) {
  const desktop = config.appId
    ? `https://applink.feishu.cn/client/web_app/open?${new URLSearchParams({
        appId: config.appId,
        mode: 'appCenter',
        reload: 'true',
        lk_target_url: url,
      })}`
    : url;
  return { type: 'open_url', default_url: url, pc_url: desktop, ios_url: url, android_url: url };
}

export function buildSpotCheckCard(config, sc, { site = '基地', reward = '灵石' } = {}) {
  const deadline = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date(sc.expires_at));

  const pending = sc.status === 'pending';
  const label = sc.location_id ? '在位' : '在校';
  const statuses = {
    passed: ['确认完成', 'green', sc.distance_meters == null ? '已由负责人复核通过。'
      : `确认成功，距${site} ${sc.distance_meters} 米${sc.client_subnet ? ` · 网络 ${sc.client_subnet}` : ''}。`],
    missed: ['已截止', 'orange', `截止 ${deadline} 未确认。如有异议，请联系分组负责人。`],
    voided: ['已复核', 'orange', '经负责人复核，本时段工时已作废。'],
    excused: ['已复核', 'green', '负责人已标记合理，本时段工时保留，无需再确认。'],
    pending: [label + '确认', 'purple', `请在 ${deadline} 前${sc.location_id ? '' : '任选一个允许区域'}确认定位，通过后领取 +${SPOT_CHECK_BONUS_EGGS} ${reward}。`],
  };
  const [state, template, text] = statuses[sc.status] || ['已结束', 'grey', '本次抽查已结束。'];
  const title = `✨ 签到彩蛋 · ${state}`;
  const lines = [
    `日期：${sc.date}`,
    `${sc.workstation_label ? site + '工位' : '核验区域'}：${sc.location_name}${sc.workstation_label ? `（${sc.workstation_label}）` : ''}`,
    text,
  ];
  if (Number(sc.bonus_eggs) > 0) lines.push(`🎁 已获得 +${Number(sc.bonus_eggs)} ${reward}`);

  const targetUrl = `${config.baseUrl}/#spotcheck=${encodeURIComponent(sc.id)}`;
  return {
    schema: '2.0',
    config: { width_mode: 'compact', enable_forward: false, update_multi: true, summary: { content: title } },
    header: { title: { tag: 'plain_text', content: title }, template, padding: '12px' },
    body: {
      direction: 'vertical',
      padding: '12px',
      vertical_spacing: '12px',
      elements: [
        { tag: 'div', text: { tag: 'plain_text', content: lines.join('\n') } },
        ...(pending ? [{
          tag: 'button',
          text: { tag: 'plain_text', content: sc.location_id ? '确认在位 · 领彩蛋' : '确认在校 · 领彩蛋' },
          type: 'primary_filled',
          width: 'fill',
          size: 'large',
          behaviors: [cardLink(config, targetUrl)],
        }] : []),
      ],
    },
  };
}

async function updateSpotCard(db, row, { config, updateCard } = {}) {
  if (config?.mode !== 'feishu' || !row.message_id || !updateCard) return;
  try {
    await updateCard({messageId: row.message_id, card: buildSpotCheckCard(config, row, displayTerms(db, row.date))});
  } catch { /* The status and in-app receipt remain authoritative if the bot is unavailable. */ }
}

function closeSpotNotification(db, userId, id, nowIso, status) {
  const passed = status === 'passed';
  const reviewed = status === 'excused' || status === 'voided';
  const title = reviewed ? '抽查已复核' : passed ? '抽查确认已完成' : '抽查确认已截止';
  const body = reviewed ? '分组负责人已处理，请查看复核结果。'
    : passed ? '本次抽查确认已完成，无需重复操作。' : '确认窗口已结束。如有异议，请联系分组负责人。';
  db.prepare(`UPDATE notifications SET read_at = COALESCE(read_at, ?), action_label = '', target_view = '',
      title = ?, body = ?
    WHERE user_id = ? AND dedup_key = ?`).run(nowIso, title, body,
      userId, `spot_check:${id}`);
}

export function expirePendingSpotChecks(db, now = new Date(), { config = null, updateCard = null } = {}) {
  const nowIso = now.toISOString();
  const expired = db.prepare(`
    SELECT * FROM spot_checks WHERE status = 'pending' AND expires_at <= ?
  `).all(nowIso);
  if (expired.length === 0) return 0;
  db.prepare(`
    UPDATE spot_checks SET status = 'missed', updated_at = ? WHERE status = 'pending' AND expires_at <= ?
  `).run(nowIso, nowIso);
  for (const row of expired) {
    closeSpotNotification(db, row.user_id, row.id, nowIso, 'missed');
    db.prepare('DELETE FROM kv_meta WHERE key=?').run('spot-areas:' + row.id);
  }
  for (const row of expired) void updateSpotCard(db, { ...row, status: 'missed' }, { config, updateCard });
  return expired.length;
}

export function getVoidedSegmentKeys(db, userIds, from, to) {
  const set = new Set();
  if (!userIds.length) return set;
  const placeholders = userIds.map(() => '?').join(',');
  const rows = db.prepare(`
    SELECT user_id, date, segment_index
    FROM spot_checks
    WHERE user_id IN (${placeholders}) AND date >= ? AND date <= ? AND status = 'voided'
  `).all(...userIds, from, to);
  for (const r of rows) {
    set.add(`${r.user_id}:${r.date}:${r.segment_index}`);
  }
  return set;
}

export function getUserPendingSpotChecks(db, userId, now = new Date(), delivery) {
  expirePendingSpotChecks(db, now, delivery);
  return db.prepare(`
    SELECT * FROM spot_checks
    WHERE user_id = ? AND status = 'pending' AND expires_at > ?
    ORDER BY expires_at ASC
  `).all(userId, now.toISOString()).map(row => formatSpotCheckRow(row));
}

export function formatSpotCheckRow(row, userName = '') {
  return {
    id: row.id,
    userId: row.user_id,
    userName: row.user_name || userName || '',
    employeeNo: row.employee_no || '',
    date: row.date,
    segmentIndex: row.segment_index,
    locationId: row.location_id,
    campusArea: !row.location_id && row.status === 'pending',
    locationName: row.location_name,
    workstationLabel: row.workstation_label,
    triggerMode: row.trigger_mode,
    triggeredAt: row.triggered_at,
    expiresAt: row.expires_at,
    respondedAt: row.responded_at,
    status: row.status,
    distance: row.distance_meters,
    accuracy: row.accuracy_meters,
    clientIp: row.client_ip || '',
    clientSubnet: row.client_subnet || '',
    networkType: row.network_type || '',
    networkAnomaly: Boolean(row.network_anomaly),
    networkAnomalyReason: row.network_anomaly_reason || '',
    bonusEggs: Number(row.bonus_eggs || 0),
    couponAwarded: Boolean(row.coupon_awarded),
    note: row.note || '',
  };
}

export function listSpotChecks(db, { visibleUserIds, date = '', status = '', limit = 150 }, delivery) {
  expirePendingSpotChecks(db, new Date(), delivery);
  const visibleArr = visibleUserIds ? [...visibleUserIds] : null;
  if (visibleArr && visibleArr.length === 0) return [];
  const userClause = visibleArr ? `AND sc.user_id IN (${visibleArr.map(() => '?').join(',')})` : '';
  const rows = db.prepare(`
    SELECT sc.*, u.name AS user_name, u.employee_no
    FROM spot_checks sc
    JOIN users u ON u.id = sc.user_id
    WHERE 1=1
      ${userClause}
      ${date ? 'AND sc.date = ?' : ''}
      ${status ? 'AND sc.status = ?' : ''}
    ORDER BY sc.triggered_at DESC
    LIMIT ?
  `).all(
    ...(visibleArr || []),
    ...(date ? [date] : []),
    ...(status ? [status] : []),
    limit,
  );
  return rows.map(r => formatSpotCheckRow(r));
}

export async function triggerSpotCheck(db, { config, sendCard, actor = null, user, date, segmentIndex, segment, windowMin = 15, triggerMode = 'manual', now = new Date() }) {
  const campus = segment?.locationMode === 'campus';
  const minutes = cleanNumber(Number(windowMin || 15), '抽查响应时间', 5, 60);
  if (config.mode === 'feishu' && (!sendCard || !user.open_id || user.app_reachable === 'out_of_scope' || user.feishu_status !== 'active')) {
    if (triggerMode === 'auto') return null;
    if (campus) assert(false, '该成员当前无法接收飞书抽查通知，请先确认应用可用范围', 409);
  }
  if (campus) {
    const clock = clockParts(now);
    const punches = db.prepare('SELECT kind FROM punch_records WHERE user_id=? AND date=? AND segment_index=?')
      .all(user.id, date, segmentIndex);
    const until = now.getTime() + minutes * 60_000;
    const overlaps = (from, end) => from < until && end > now.getTime();
    const leaves = loadScheduleContext(db, [user.id], date, date).leavesByUser.get(user.id) || [];
    const busy = leaves.some(l => overlaps(l.startMs, l.endMs))
      || segment.courses?.some(c => overlaps(shanghaiTimestampMs(date, c.start), shanghaiTimestampMs(date, c.end)));
    const available = !busy && !segment.missingLocation && !segment.inClassExempt && !segment.inOnLeave && !segment.outOnLeave
      && date === clock.date && segmentIndex === segment.segmentIndex
      && clock.minutes >= timeToMinutes(segment.start) && clock.minutes < DAY_END
      && until <= shanghaiTimestampMs(date, segment.end)
      && punches.some(p => p.kind === 'in') && !punches.some(p => p.kind === 'out');
    if (!available && triggerMode === 'auto') return null;
    assert(available, '校内日班只在已签到、未签退的学习时段抽查，需留足响应时间，免签时段和晚上不抽查', 409);
  } else if (segment) {
    // 非校内日班也校验免签、请假/上课重叠（自动抽查静默跳过，手动抽查拦截免签/请假）
    const until = now.getTime() + minutes * 60_000;
    const overlaps = (from, end) => from < until && end > now.getTime();
    const leaves = loadScheduleContext(db, [user.id], date, date).leavesByUser.get(user.id) || [];
    const onLeaveOrClass = segment.inClassExempt || segment.inOnLeave || segment.outOnLeave
      || leaves.some(l => overlaps(l.startMs, l.endMs));
    if (onLeaveOrClass) {
      if (triggerMode === 'auto') return null;
      assert(false, '该成员当前时段处于请假或上课免签中，无需抽查', 409);
    }
  }
  const existing = db.prepare(`
    SELECT id FROM spot_checks WHERE user_id = ? AND date = ? AND segment_index = ?
      AND (status IN ('pending', 'passed') OR (status = 'excused' AND bonus_eggs > 0))
  `).get(user.id, date, segmentIndex);
  if (existing && triggerMode === 'auto') return null;
  assert(!existing, '该成员本时段已有进行中或已通过的在位抽查', 409);

  const resolvedLocId = segment?.locationId || db.prepare(`
    SELECT w.location_id FROM workstation_assignments a
    JOIN workstations w ON w.id = a.workstation_id AND w.active = 1
    JOIN locations l ON l.id = w.location_id AND l.archived = 0
    WHERE a.user_id = ?
    ORDER BY a.is_primary DESC, a.created_at ASC LIMIT 1
  `).get(user.id)?.location_id || null;
  const resolvedLoc = segment?.campusArea ? { id: null, name: segment.locationName } : resolvedLocId ? db.prepare('SELECT id, name FROM locations WHERE id = ? AND archived = 0').get(resolvedLocId) : null;
  if (!resolvedLoc && triggerMode === 'auto') return null;
  assert(Boolean(resolvedLoc), `该成员尚未绑定工作${displayTerms(db, date).site}，无法发起定位在位抽查`, 409);

  const id = randomUUID();
  const nowIso = now.toISOString();
  const expiresAt = new Date(now.getTime() + minutes * 60_000).toISOString();

  const row = {
    id,
    user_id: user.id,
    date,
    segment_index: segmentIndex,
    location_id: resolvedLoc.id,
    location_name: segment?.locationName || resolvedLoc.name || displayTerms(db, date).site,
    workstation_label: segment?.workstationLabel || '',
    trigger_mode: triggerMode,
    triggered_by: actor?.userId || null,
    triggered_at: nowIso,
    expires_at: expiresAt,
    status: 'pending',
    message_id: '',
    note: '',
  };

  withTransaction(db, () => {
    if (segment?.campusArea) setMeta(db, 'spot-areas:' + id, segment.locationIds);
    db.prepare(`
    INSERT INTO spot_checks(
      id, user_id, date, segment_index, location_id, location_name, workstation_label,
      trigger_mode, triggered_by, triggered_at, expires_at, status, message_id, note, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', '', '', ?, ?)
  `).run(
    row.id, row.user_id, row.date, row.segment_index, row.location_id, row.location_name, row.workstation_label,
    row.trigger_mode, row.triggered_by, row.triggered_at, row.expires_at, nowIso, nowIso,
    );
  });

  if (config.mode === 'feishu' && sendCard && user.open_id && user.app_reachable !== 'out_of_scope') {
    try {
      const card = buildSpotCheckCard(config, row, displayTerms(db, row.date));
      const sent = await sendCard({ openId: user.open_id, card });
      const msgId = typeof sent === 'string' ? sent : sent?.messageId;
      if (msgId) {
        db.prepare('UPDATE spot_checks SET message_id = ? WHERE id = ?').run(msgId, id);
      }
    } catch (err) {
      // 仅删除仍为 pending 的记录，避免误删用户在网络超时期间已确认通过的抽查
      const delInfo = db.prepare("DELETE FROM spot_checks WHERE id = ? AND status = 'pending'").run(id);
      if (delInfo.changes > 0) {
        db.prepare('DELETE FROM kv_meta WHERE key=?').run('spot-areas:' + id);
      }
      const code = err?.feishuCode ? String(err.feishuCode) : (err?.message?.match(/错误码 (\d+)/)?.[1] || '');
      if (code === '230013') {
        db.prepare("UPDATE users SET app_reachable = 'out_of_scope' WHERE id = ?").run(user.id);
      }
      if (delInfo.changes === 0) {
        const survived = db.prepare('SELECT * FROM spot_checks WHERE id = ?').get(id);
        if (survived) return formatSpotCheckRow(survived);
      }
      if (triggerMode === 'auto') return null;
      assert(false, code === '230013' ? '该成员不在飞书应用可用范围内（230013），无法发送抽查通知' : '飞书抽查通知发送失败，请稍后重试', 502);
    }
  }

  writeAuditLog(db, {
    actorId: actor?.userId || null,
    actorName: actor?.name || '系统随机抽查',
    action: 'spot_check.trigger',
    targetType: 'spot_check',
    targetId: id,
    summary: `${triggerMode === 'auto' ? '随机' : '手动'}发起在位抽查：${user.name}（${row.location_name}）`,
  });

  const deadlineText = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date(expiresAt));
  const checkLabel = segment?.campusArea ? '在校' : '在位';
  db.prepare(`
    INSERT INTO notifications(id, user_id, category, title, body, action_label, target_view, tone, actor_name, dedup_key, created_at)
    VALUES (?, ?, 'spot_check', ?, ?, ?, 'checkin', 'purple', ?, ?, ?)
  `).run(
    randomUUID(),
    user.id,
    `✨ 签到彩蛋 · ${checkLabel}确认`,
    `${row.workstation_label ? displayTerms(db, date).site + '工位' : '核验区域'}：${row.location_name}${row.workstation_label ? `（${row.workstation_label}）` : ''}\n请在 ${deadlineText} 前完成${checkLabel}确认，通过即可领取 +${SPOT_CHECK_BONUS_EGGS} ${displayTerms(db, date).reward}彩蛋。`,
    `立即确认${checkLabel}`,
    actor?.name || '系统随机抽查',
    `spot_check:${id}`,
    nowIso,
  );

  return formatSpotCheckRow(db.prepare('SELECT * FROM spot_checks WHERE id = ?').get(id), user.name);
}

export async function confirmSpotCheck(db, { config, updateCard, userId, spotCheckId, locationPayload, clientIp = '', networkType = '', now = new Date() }) {
  expirePendingSpotChecks(db, now, { config, updateCard });
  const initial = db.prepare('SELECT * FROM spot_checks WHERE id = ?').get(spotCheckId);
  assert(Boolean(initial), '抽查记录不存在', 404);
  assert(initial.user_id === userId, '只能确认本人的在位抽查', 403);
  if (initial.status === 'passed') return formatSpotCheckRow(initial);
  assert(initial.status === 'pending', '本次在位抽查已超时或已处理', 409);

  const areas = getMeta(db, 'spot-areas:' + spotCheckId);
  let loc = initial.location_id ? db.prepare('SELECT * FROM locations WHERE id = ?').get(initial.location_id) : null;
  if (!areas && !loc) {
    const ws = db.prepare(`
      SELECT w.location_id FROM workstation_assignments a
      JOIN workstations w ON w.id = a.workstation_id AND w.active = 1
      WHERE a.user_id = ?
      ORDER BY a.is_primary DESC, a.created_at ASC LIMIT 1
    `).get(userId);
    if (ws?.location_id) loc = db.prepare('SELECT * FROM locations WHERE id = ?').get(ws.location_id);
  }
  let geo;
  if (areas) {
    const lookup = db.prepare('SELECT * FROM locations WHERE id = ? AND archived=0');
    ({ location: loc, geo } = matchCampusLocation(areas.map(id => lookup.get(id)), locationPayload, now));
  } else {
    assert(loc && !loc.archived, '抽查未关联有效地点，无法完成定位核验，请联系管理员', 409);
    geo = evaluateLocation(loc, locationPayload, now);
  }
  const distance = geo.distance;
  const accuracy = geo.accuracy;

  const net = evaluateNetworkContext(db, {
    userId,
    locationId: loc.id,
    campus: Boolean(areas),
    date: initial.date,
    segmentIndex: initial.segment_index,
    clientIp,
    networkType,
  });

  const nowIso = now.toISOString();
  const bonusEggs = net.networkAnomaly ? 0 : SPOT_CHECK_BONUS_EGGS;

  const updated = withTransaction(db, () => {
    const sc = db.prepare('SELECT * FROM spot_checks WHERE id = ?').get(spotCheckId);
    assert(Boolean(sc), '抽查记录不存在', 404);
    if (sc.status === 'passed') return sc;
    assert(sc.status === 'pending', '本次在位抽查已超时或已处理', 409);
    assert(sc.expires_at > nowIso, '本次在位抽查已超时，请联系管理员说明情况', 409);

    if (!net.networkAnomaly) {
      db.prepare('UPDATE users SET spot_pass_streak = spot_pass_streak + 1, updated_at = ? WHERE id = ?')
        .run(nowIso, userId);
    }

    db.prepare(`
      UPDATE spot_checks
      SET status = 'passed', responded_at = ?, distance_meters = ?, accuracy_meters = ?, location_id = ?, location_name = ?,
          client_ip = ?, client_subnet = ?, network_type = ?, network_anomaly = ?, network_anomaly_reason = ?,
          bonus_eggs = ?, coupon_awarded = 0, updated_at = ?
      WHERE id = ?
    `).run(
      nowIso, distance, accuracy, loc.id, loc.name,
      net.clientIp, net.clientSubnet, net.networkType, net.networkAnomaly ? 1 : 0, net.networkAnomalyReason,
      bonusEggs, nowIso, spotCheckId,
    );
    db.prepare('DELETE FROM kv_meta WHERE key=?').run('spot-areas:' + spotCheckId);
    closeSpotNotification(db, userId, spotCheckId, nowIso, 'passed');
    return db.prepare('SELECT * FROM spot_checks WHERE id = ?').get(spotCheckId);
  });

  await updateSpotCard(db, updated, { config, updateCard });
  return formatSpotCheckRow(updated);
}

export function reviewSpotCheck(db, { actor, spotCheckId, action, note = '' }, delivery) {
  assert(['excused', 'voided', 'passed'].includes(action), '无效的抽查处理状态');
  const cleanNote = cleanText(note, '处理说明', 200);
  const nowIso = new Date().toISOString();
  const updated = withTransaction(db, () => {
    const sc = db.prepare('SELECT * FROM spot_checks WHERE id = ?').get(spotCheckId);
    assert(Boolean(sc), '抽查记录不存在', 404);
    const paid = db.prepare("SELECT id FROM spirit_withdrawals WHERE user_id = ? AND month = ? AND status = 'paid'")
      .get(sc.user_id, sc.date.slice(0, 7));
    assert(!paid, '该月奖励已发放封账，不能再修改抽查结论', 409);
    db.prepare(`
      UPDATE spot_checks
      SET status = ?,
          bonus_eggs = CASE WHEN ? IN ('voided', 'excused') THEN 0 ELSE bonus_eggs END,
          note = ?,
          updated_at = ?
      WHERE id = ?
    `).run(action, action, cleanNote, nowIso, spotCheckId);

    db.prepare('DELETE FROM kv_meta WHERE key=?').run('spot-areas:' + spotCheckId);
    closeSpotNotification(db, sc.user_id, spotCheckId, nowIso, action);
    const actionLabel = action === 'voided' ? '确认不在位（作废本段工时）' : action === 'excused' ? '标记合理（免扣工时）' : '人工标记通过';
    writeAuditLog(db, {
      actorId: actor.userId,
      actorName: actor.name,
      action: `spot_check.${action}`,
      targetType: 'spot_check',
      targetId: spotCheckId,
      summary: `在位抽查复核：${actionLabel}${cleanNote ? ` · ${cleanNote}` : ''}`,
    });
    return db.prepare('SELECT * FROM spot_checks WHERE id = ?').get(spotCheckId);
  });
  void updateSpotCard(db, updated, delivery);
  return formatSpotCheckRow(updated);
}

function deterministicUnit(seed) {
  const buf = createHash('sha256').update(seed).digest();
  return buf.readUInt32BE(0) / 0x100000000;
}

export async function runAutoSpotChecks(db, { config, sendCard, updateCard = null, now = new Date() }) {
  expirePendingSpotChecks(db, now, { config, updateCard });
  const clock = clockParts(now);
  const today = clock.date;

  const groups = db.prepare('SELECT * FROM attendance_groups').all();
  const groupMap = new Map(groups.map(g => [g.id, g]));
  // Personal day rules can include members without a group. Only load today's
  // signed-in candidates, including groups that use the day rule probability.
  const users = db.prepare(`SELECT DISTINCT u.* FROM users u JOIN punch_records p ON p.user_id=u.id
    WHERE p.date=? AND p.kind='in' AND u.active=1 AND u.exempt_attendance=0`).all(today);
  if (users.length === 0) return { triggered: 0 };

  const userIds = users.map(u => u.id);
  const ctx = loadScheduleContext(db, userIds, today, today);
  const punches = db.prepare(`
    SELECT user_id, segment_index, kind, punched_at FROM punch_records WHERE date = ?
  `).all(today);
  const punchMap = new Map(punches.map(p => [`${p.user_id}:${p.segment_index}:${p.kind}`, p]));
  const existingChecks = new Set(
    db.prepare('SELECT user_id, segment_index FROM spot_checks WHERE date = ?').all(today)
      .map(r => `${r.user_id}:${r.segment_index}`),
  );

  let triggered = 0;
  for (const user of users) {
    if (isEffectivelyExempt(user, groupMap)) continue;
    const grp = groupMap.get(user.group_id);
    const daySchedule = resolveUserDaySchedule(user, today, ctx);
    if (daySchedule.isRestDay || daySchedule.exempt) continue;

    const trust = daySchedule.segments.some(s => s.locationMode !== 'campus')
      ? computeUserTrustProfile(db, user.id, now) : null;
    const effectiveProb = trust && grp?.spot_check_prob > 0
      ? Math.min(95, Math.max(5, Math.round(grp.spot_check_prob * trust.multiplier)))
      : 0;

    for (const seg of daySchedule.segments) {
      if (existingChecks.has(`${user.id}:${seg.segmentIndex}`)) continue;
      const inRec = punchMap.get(`${user.id}:${seg.segmentIndex}:in`);
      const outRec = punchMap.get(`${user.id}:${seg.segmentIndex}:out`);
      if (!inRec || outRec) continue;

      const startMin = Math.max(timeToMinutes(seg.start), clockParts(new Date(inRec.punched_at)).minutes) + 20;
      const windowMin = grp?.spot_check_window_min || 15;
      const endMin = timeToMinutes(seg.end) - Math.max(20, windowMin + 1);
      if (endMin <= startMin) continue;

      const probRoll = deterministicUnit(`spot-prob:${user.id}:${today}:${seg.segmentIndex}`) * 100;
      if (probRoll >= (seg.campusSpotProb ?? effectiveProb)) continue;

      const minuteRoll = deterministicUnit(`spot-min:${user.id}:${today}:${seg.segmentIndex}`);
      const targetMin = Math.floor(startMin + minuteRoll * (endMin - startMin));
      if (clock.minutes >= targetMin && clock.minutes <= Math.min(endMin, targetMin + 10)) {
        const res = await triggerSpotCheck(db, {
          config,
          sendCard,
          user,
          date: today,
          segmentIndex: seg.segmentIndex,
          segment: seg,
          windowMin,
          triggerMode: 'auto',
          now,
        });
        if (res) triggered++;
      }
    }
  }
  return { triggered };
}
