import { createHash, randomUUID } from 'node:crypto';
import { writeAuditLog } from '../db/index.mjs';
import { assert, cleanNumber, cleanText } from './errors.mjs';
import { clockParts, evaluateLocation, timeToMinutes } from './geo.mjs';
import { loadScheduleContext, resolveUserDaySchedule } from './schedule-engine.mjs';

export const SPOT_CHECK_BONUS_EGGS = 0.05;
export const PASSES_PER_COUPON = 3;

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

export function extractClientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  const raw = typeof xff === 'string' && xff.trim()
    ? xff.split(',')[0].trim()
    : (req.headers['x-real-ip'] || req.socket?.remoteAddress || '');
  return normalizeIp(raw);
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

export function evaluateNetworkContext(db, { userId, locationId, date, segmentIndex, clientIp, networkType = '' }) {
  const ip = normalizeIp(clientIp);
  const subnet = ipToSubnet(ip);
  const netType = String(networkType || '').trim().toLowerCase().slice(0, 20);
  if (!ip) {
    return { clientIp: '', clientSubnet: '', networkType: netType, networkAnomaly: false, networkAnomalyReason: '' };
  }

  const reasons = [];
  const loc = locationId ? db.prepare('SELECT id, name, short_name, allowed_ips FROM locations WHERE id = ?').get(locationId) : null;

  // 1. Explicit per-base trusted IP / subnet prefixes (e.g. "202.207., 10.12.*")
  const allowedRules = String(loc?.allowed_ips || '')
    .split(/[\s,，;；]+/)
    .map(s => s.trim())
    .filter(Boolean);
  if (allowedRules.length > 0) {
    const ok = allowedRules.some(rule => ipMatchesRule(ip, rule));
    if (!ok) {
      reasons.push(`非${loc?.short_name || '基地'}信任出口网段（当前 ${subnet}）`);
    }
  }

  // 2. Compare against same-segment sign-in IP/subnet (catches leaving campus between sign-in and spot-check/sign-out!)
  if (userId && date && segmentIndex !== undefined && segmentIndex !== null) {
    const segIn = db.prepare(`
      SELECT client_ip, client_subnet, network_type
      FROM punch_records
      WHERE user_id = ? AND date = ? AND segment_index = ? AND kind = 'in' AND client_subnet != ''
    `).get(userId, date, segmentIndex);
    if (segIn && segIn.client_subnet && segIn.client_subnet !== subnet) {
      reasons.push(`与本段签到出口不同（签到 ${segIn.client_subnet} → 当前 ${subnet}）`);
    }
  }

  // 3. Auto-learned frequent subnet baseline (if no explicit rule matched and at least 3 historical records exist at this base)
  if (allowedRules.length === 0 && locationId) {
    const baseSubnets = db.prepare(`
      SELECT client_subnet, COUNT(*) AS c
      FROM punch_records
      WHERE location_id = ? AND client_subnet != ''
      GROUP BY client_subnet
      ORDER BY c DESC
      LIMIT 5
    `).all(locationId);
    const totalBase = baseSubnets.reduce((sum, r) => sum + Number(r.c || 0), 0);
    if (totalBase >= 3) {
      const frequent = baseSubnets.filter(r => r.c >= 2 || r.c / totalBase >= 0.25).map(r => r.client_subnet);
      if (frequent.length > 0 && !frequent.includes(subnet)) {
        reasons.push(`非常用基地网络（常用 ${frequent[0]}，当前 ${subnet}）`);
      }
    } else if (userId) {
      // Fallback: compare with this user's own historical frequent subnet at this base
      const userSubnets = db.prepare(`
        SELECT client_subnet, COUNT(*) AS c
        FROM punch_records
        WHERE user_id = ? AND location_id = ? AND client_subnet != ''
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
    ? `https://applink.feishu.cn/client/web_app/open?appId=${encodeURIComponent(config.appId)}&mode=appCenter&path=${encodeURIComponent(url)}`
    : url;
  return { type: 'open_url', default_url: url, pc_url: desktop, ios_url: url, android_url: url };
}

export function buildSpotCheckCard(config, sc) {
  const deadline = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date(sc.expires_at));

  const passed = sc.status === 'passed';
  const missed = sc.status === 'missed' || sc.status === 'voided';
  const title = passed
    ? '✨ 秘境奇遇 · 灵气已吸收'
    : missed
      ? '秘境奇遇 · 灵气已飘走'
      : '✨ 秘境奇遇 · 天降灵气';
  const template = passed ? 'green' : missed ? 'orange' : 'purple';
  const lines = [
    `日期：${sc.date}`,
    `修炼基地：${sc.location_name}${sc.workstation_label ? `（${sc.workstation_label}）` : ''}`,
    passed
      ? `吸收成功！距基地 ${sc.distance_meters ?? 0} 米${sc.client_subnet ? ` · 网络 ${sc.client_subnet}` : ''}${Number(sc.bonus_eggs || 0) > 0 ? `\n🎁 获赠 +${Number(sc.bonus_eggs)} 彩蛋灵石` : ''}${sc.coupon_awarded ? '\n🎉 已集满 3 次奇遇，额外解锁 1 张「忘签补救符」！' : ''}`
      : missed
        ? `截止 ${deadline} 未吸收，本缕奇遇灵气已飘走（若当时临时外出请向组长说明）。`
        : `检测到你正在工位专心修炼，请在 ${deadline} 前点击下方按钮吸收天降灵气（同步完成在位确认）。\n通过可获 +${SPOT_CHECK_BONUS_EGGS} 彩蛋灵石，集满 ${PASSES_PER_COUPON} 次自动获赠 1 张「忘签补救符」！`,
  ];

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
        ...(!passed && !missed ? [{
          tag: 'button',
          text: { tag: 'plain_text', content: '立即吸收灵气（定位确认）' },
          type: 'primary_filled',
          width: 'fill',
          size: 'large',
          behaviors: [cardLink(config, targetUrl)],
        }] : []),
      ],
    },
  };
}

export function expirePendingSpotChecks(db, now = new Date()) {
  const nowIso = now.toISOString();
  const expired = db.prepare(`
    SELECT id FROM spot_checks WHERE status = 'pending' AND expires_at <= ?
  `).all(nowIso);
  if (expired.length === 0) return 0;
  db.prepare(`
    UPDATE spot_checks SET status = 'missed', updated_at = ? WHERE status = 'pending' AND expires_at <= ?
  `).run(nowIso, nowIso);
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

export function getUserPendingSpotChecks(db, userId, now = new Date()) {
  expirePendingSpotChecks(db, now);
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

export function listSpotChecks(db, { visibleUserIds, date = '', status = '', limit = 150 }) {
  expirePendingSpotChecks(db, new Date());
  const rows = db.prepare(`
    SELECT sc.*, u.name AS user_name, u.employee_no
    FROM spot_checks sc
    JOIN users u ON u.id = sc.user_id
    WHERE 1=1
      ${date ? 'AND sc.date = ?' : ''}
      ${status ? 'AND sc.status = ?' : ''}
    ORDER BY sc.triggered_at DESC
    LIMIT ?
  `).all(
    ...(date ? [date] : []),
    ...(status ? [status] : []),
    limit,
  );
  return rows
    .filter(r => !visibleUserIds || visibleUserIds.has(r.user_id))
    .map(r => formatSpotCheckRow(r));
}

export async function triggerSpotCheck(db, { config, sendCard, actor = null, user, date, segmentIndex, segment, windowMin = 15, triggerMode = 'manual', now = new Date() }) {
  const existing = db.prepare(`
    SELECT id FROM spot_checks WHERE user_id = ? AND date = ? AND segment_index = ? AND status IN ('pending', 'passed')
  `).get(user.id, date, segmentIndex);
  if (existing && triggerMode === 'auto') return null;
  assert(!existing, '该成员本时段已有进行中或已通过的在位抽查', 409);

  const id = randomUUID();
  const nowIso = now.toISOString();
  const expiresAt = new Date(now.getTime() + cleanNumber(Number(windowMin || 15), '抽查响应时间', 5, 60) * 60_000).toISOString();

  const row = {
    id,
    user_id: user.id,
    date,
    segment_index: segmentIndex,
    location_id: segment?.locationId || null,
    location_name: segment?.locationName || '工作基地',
    workstation_label: segment?.workstationLabel || '',
    trigger_mode: triggerMode,
    triggered_by: actor?.userId || null,
    triggered_at: nowIso,
    expires_at: expiresAt,
    status: 'pending',
    message_id: '',
    note: '',
  };

  db.prepare(`
    INSERT INTO spot_checks(
      id, user_id, date, segment_index, location_id, location_name, workstation_label,
      trigger_mode, triggered_by, triggered_at, expires_at, status, message_id, note, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', '', '', ?, ?)
  `).run(
    row.id, row.user_id, row.date, row.segment_index, row.location_id, row.location_name, row.workstation_label,
    row.trigger_mode, row.triggered_by, row.triggered_at, row.expires_at, nowIso, nowIso,
  );

  if (config.mode === 'feishu' && sendCard && user.open_id && user.app_reachable !== 'out_of_scope') {
    try {
      const card = buildSpotCheckCard(config, row);
      const sent = await sendCard({ openId: user.open_id, card });
      if (sent?.messageId) {
        db.prepare('UPDATE spot_checks SET message_id = ? WHERE id = ?').run(sent.messageId, id);
      }
    } catch { /* ignore */ }
  }

  writeAuditLog(db, {
    actorId: actor?.userId || null,
    actorName: actor?.name || '系统随机抽查',
    action: 'spot_check.trigger',
    targetType: 'spot_check',
    targetId: id,
    summary: `${triggerMode === 'auto' ? '随机' : '手动'}发起在位抽查：${user.name}（${row.location_name}）`,
  });

  return formatSpotCheckRow(db.prepare('SELECT * FROM spot_checks WHERE id = ?').get(id), user.name);
}

export async function confirmSpotCheck(db, { config, updateCard, userId, spotCheckId, locationPayload, clientIp = '', networkType = '', now = new Date() }) {
  expirePendingSpotChecks(db, now);
  const sc = db.prepare('SELECT * FROM spot_checks WHERE id = ?').get(spotCheckId);
  assert(Boolean(sc), '抽查记录不存在', 404);
  assert(sc.user_id === userId, '只能确认本人的在位抽查', 403);
  if (sc.status === 'passed') return formatSpotCheckRow(sc);
  assert(sc.status === 'pending', '本次在位抽查已超时或已处理', 409);

  const loc = sc.location_id ? db.prepare('SELECT * FROM locations WHERE id = ?').get(sc.location_id) : null;
  let distance = 0;
  let accuracy = Math.round(Number(locationPayload?.accuracy || 0));
  if (loc) {
    const geo = evaluateLocation(loc, locationPayload, now);
    distance = geo.distance;
    accuracy = geo.accuracy;
  }

  const net = evaluateNetworkContext(db, {
    userId,
    locationId: sc.location_id,
    date: sc.date,
    segmentIndex: sc.segment_index,
    clientIp,
    networkType,
  });

  const nowIso = now.toISOString();
  const bonusEggs = net.networkAnomaly ? 0 : SPOT_CHECK_BONUS_EGGS;
  let couponAwarded = 0;

  if (!net.networkAnomaly) {
    const uRow = db.prepare('SELECT spot_pass_streak, makeup_coupons FROM users WHERE id = ?').get(userId);
    const nextStreak = Number(uRow?.spot_pass_streak || 0) + 1;
    if (nextStreak % PASSES_PER_COUPON === 0) {
      couponAwarded = 1;
      db.prepare('UPDATE users SET spot_pass_streak = ?, makeup_coupons = makeup_coupons + 1, updated_at = ? WHERE id = ?')
        .run(nextStreak, nowIso, userId);
    } else {
      db.prepare('UPDATE users SET spot_pass_streak = ?, updated_at = ? WHERE id = ?')
        .run(nextStreak, nowIso, userId);
    }
  }

  db.prepare(`
    UPDATE spot_checks
    SET status = 'passed', responded_at = ?, distance_meters = ?, accuracy_meters = ?,
        client_ip = ?, client_subnet = ?, network_type = ?, network_anomaly = ?, network_anomaly_reason = ?,
        bonus_eggs = ?, coupon_awarded = ?, updated_at = ?
    WHERE id = ?
  `).run(
    nowIso, distance, accuracy,
    net.clientIp, net.clientSubnet, net.networkType, net.networkAnomaly ? 1 : 0, net.networkAnomalyReason,
    bonusEggs, couponAwarded, nowIso, spotCheckId,
  );

  const updated = db.prepare('SELECT * FROM spot_checks WHERE id = ?').get(spotCheckId);
  if (config.mode === 'feishu' && updateCard && updated.message_id) {
    try {
      await updateCard({ messageId: updated.message_id, card: buildSpotCheckCard(config, updated) });
    } catch { /* ignore */ }
  }
  return formatSpotCheckRow(updated);
}

export function reviewSpotCheck(db, { actor, spotCheckId, action, note = '' }) {
  assert(['excused', 'voided', 'passed'].includes(action), '无效的抽查处理状态');
  const sc = db.prepare('SELECT * FROM spot_checks WHERE id = ?').get(spotCheckId);
  assert(Boolean(sc), '抽查记录不存在', 404);
  const cleanNote = cleanText(note, '处理说明', 200);
  const nowIso = new Date().toISOString();
  db.prepare('UPDATE spot_checks SET status = ?, bonus_eggs = CASE WHEN ? = \'voided\' THEN 0 ELSE bonus_eggs END, note = ?, updated_at = ? WHERE id = ?')
    .run(action, action, cleanNote, nowIso, spotCheckId);

  const actionLabel = action === 'voided' ? '确认不在位（作废本段工时）' : action === 'excused' ? '标记合理（免扣工时）' : '人工标记通过';
  writeAuditLog(db, {
    actorId: actor.userId,
    actorName: actor.name,
    action: `spot_check.${action}`,
    targetType: 'spot_check',
    targetId: spotCheckId,
    summary: `在位抽查复核：${actionLabel}${cleanNote ? ` · ${cleanNote}` : ''}`,
  });
  return formatSpotCheckRow(db.prepare('SELECT * FROM spot_checks WHERE id = ?').get(spotCheckId));
}

function deterministicUnit(seed) {
  const buf = createHash('sha256').update(seed).digest();
  return buf.readUInt32BE(0) / 0x100000000;
}

export async function runAutoSpotChecks(db, { config, sendCard, now = new Date() }) {
  expirePendingSpotChecks(db, now);
  const clock = clockParts(now);
  const today = clock.date;

  const groups = db.prepare('SELECT * FROM attendance_groups WHERE spot_check_prob > 0').all();
  if (groups.length === 0) return { triggered: 0 };

  const groupMap = new Map(groups.map(g => [g.id, g]));
  const groupIds = [...groupMap.keys()];
  const placeholders = groupIds.map(() => '?').join(',');
  const users = db.prepare(`
    SELECT * FROM users WHERE active = 1 AND exempt_attendance = 0 AND group_id IN (${placeholders})
  `).all(...groupIds);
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
    const grp = groupMap.get(user.group_id);
    if (!grp) continue;
    const daySchedule = resolveUserDaySchedule(user, today, ctx);
    if (daySchedule.isRestDay || daySchedule.exempt) continue;

    const trust = computeUserTrustProfile(db, user.id, now);
    const effectiveProb = grp.spot_check_prob > 0
      ? Math.min(95, Math.max(5, Math.round(grp.spot_check_prob * trust.multiplier)))
      : 0;

    for (const seg of daySchedule.segments) {
      if (existingChecks.has(`${user.id}:${seg.segmentIndex}`)) continue;
      const inRec = punchMap.get(`${user.id}:${seg.segmentIndex}:in`);
      const outRec = punchMap.get(`${user.id}:${seg.segmentIndex}:out`);
      if (!inRec || outRec) continue;

      const startMin = Math.max(timeToMinutes(seg.start), clockParts(new Date(inRec.punched_at)).minutes) + 20;
      const endMin = timeToMinutes(seg.end) - 20;
      if (endMin <= startMin) continue;

      const probRoll = deterministicUnit(`spot-prob:${user.id}:${today}:${seg.segmentIndex}`) * 100;
      if (probRoll >= effectiveProb) continue;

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
          windowMin: grp.spot_check_window_min || 15,
          triggerMode: 'auto',
          now,
        });
        if (res) triggered++;
      }
    }
  }
  return { triggered };
}
