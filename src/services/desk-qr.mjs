import { randomUUID } from 'node:crypto';
import { formatPrefixedSeatCode, withTransaction, writeAuditLog } from '../db/index.mjs';
import { assert, cleanText } from './errors.mjs';
import { clockParts, evaluateLocation, timeToMinutes } from './geo.mjs';
import { loadRewardHours, fullHoursFor } from './reward-hours.mjs';
import { displayTerms } from './terms.mjs';
import { loadScheduleContext, resolveUserDaySchedule, isEffectivelyExempt } from './schedule-engine.mjs';
import {
  EGG_UNIT_RMB,
  buildUserEggSummary,
  evaluateUserDayNodes,
  loadRecordsAndCorrections,
  submitPunch,
} from './attendance.mjs';
import { SEAT_TYPE_LABELS, buildWorkstationBoard } from './workstations.mjs';
import { evaluateNetworkContext } from './presence.mjs';

export function buildDeskQrUrl(config, qrToken) {
  const token = String(qrToken || '').trim();
  if (!token) return '';
  const target = `${config.baseUrl}/#desk=${encodeURIComponent(token)}`;
  if (config.mode === 'feishu' && config.appId) {
    return `https://applink.feishu.cn/client/web_app/open?appId=${encodeURIComponent(config.appId)}&lk_target_url=${encodeURIComponent(target)}`;
  }
  return target;
}

function deskLabelFor(ws, location) {
  const displayCode = formatPrefixedSeatCode(location.seat_prefix, ws.code);
  return ws.building_room ? `${displayCode} · ${ws.building_room}` : displayCode;
}

function periodForSegment(start, end) {
  if (end && end <= '13:00') return 'am';
  if (start && start >= '13:00') return 'pm';
  return 'full';
}

function findUnclosedInPunches(db, userId, date) {
  return db.prepare(`
    SELECT p.*
    FROM punch_records p
    WHERE p.user_id = ? AND p.date = ? AND p.kind = 'in'
      AND NOT EXISTS (
        SELECT 1 FROM punch_records o
        WHERE o.user_id = p.user_id AND o.date = p.date
          AND o.segment_index = p.segment_index AND o.kind = 'out'
      )
    ORDER BY p.punched_at DESC
  `).all(userId, date);
}

function findOtherActiveDeskUsers(db, { locationId, displayCode, excludeUserId, date }) {
  const rows = db.prepare(`
    SELECT DISTINCT p.user_id, p.workstation_label
    FROM punch_records p
    WHERE p.date = ? AND p.kind = 'in' AND p.location_id = ? AND p.user_id != ?
      AND NOT EXISTS (
        SELECT 1 FROM punch_records o
        WHERE o.user_id = p.user_id AND o.date = p.date
          AND o.segment_index = p.segment_index AND o.kind = 'out'
      )
  `).all(date, locationId, excludeUserId);
  return rows.filter(r => {
    const code = String(r.workstation_label || '').split(' · ')[0].replace(/（临时）$/, '').trim();
    return code && code === displayCode;
  }).map(r => r.user_id);
}

function matchRecordToDesk(record, ws, location, displayCode) {
  if (!record || record.location_id !== location.id) return false;
  const code = String(record.workstation_label || '').split(' · ')[0].replace(/（临时）$/, '').trim();
  return Boolean(code && code === displayCode);
}

function formatHHMM(minutes) {
  const h = String(Math.floor(minutes / 60)).padStart(2, '0');
  const m = String(minutes % 60).padStart(2, '0');
  return `${h}:${m}`;
}

export function inspectDeskByQrToken(db, user, qrToken, now = new Date()) {
  const token = cleanText(qrToken, '工位二维码', 120, true);
  const ws = db.prepare(`
    SELECT w.*
    FROM workstations w
    WHERE w.qr_token = ? AND w.active = 1
  `).get(token);
  assert(Boolean(ws), '无效或已重置的工位二维码，请联系管理员确认最新桌牌', 404);

  const location = db.prepare('SELECT * FROM locations WHERE id = ? AND archived = 0').get(ws.location_id);
  assert(Boolean(location), '该工位所属地点已停用，无法打卡', 409);

  const clock = clockParts(now);
  const today = clock.date;
  const currentPeriod = clock.minutes < 13 * 60 ? 'am' : 'pm';
  const displayCode = formatPrefixedSeatCode(location.seat_prefix, ws.code);
  const workstationLabel = deskLabelFor(ws, location);
  const hoursHistory = loadRewardHours(db);
  const fullHours = fullHoursFor(hoursHistory, location.id, today);
  const eggUnitRmb = Number(location.egg_unit_rmb ?? EGG_UNIT_RMB);
  const terms = displayTerms(db, today);

  const deskInfo = {
    id: ws.id,
    code: ws.code,
    displayCode,
    workstationLabel,
    zone: ws.zone || '',
    buildingRoom: ws.building_room || '',
    seatType: ws.seat_type,
    seatTypeLabel: SEAT_TYPE_LABELS[ws.seat_type] || ws.seat_type,
    capacity: ws.capacity || 1,
    locationId: location.id,
    locationName: location.name,
    locationShortName: location.short_name || location.name,
    locationAddress: location.address || '',
    locationRadius: location.radius,
    indoorTolerant: Boolean(location.indoor_tolerant),
    eggUnitRmb,
    fullHours,
    rewardLabel: terms.reward,
    siteLabel: terms.site,
  };

  const ctx = loadScheduleContext(db, [user.id], today, today);
  const exempt = isEffectivelyExempt(user, ctx.groupsById);
  if (exempt) {
    return {
      today,
      period: currentPeriod,
      desk: deskInfo,
      available: true,
      canPunch: false,
      action: 'exempt',
      mode: 'none',
      message: '你当前已设置为免签身份，无需打卡',
    };
  }

  // 1. 检查本人今天是否已有未签退记录
  const myActiveIns = findUnclosedInPunches(db, user.id, today);
  const activeAtThisDesk = myActiveIns.find(r => matchRecordToDesk(r, ws, location, displayCode));
  if (activeAtThisDesk) {
    const isAdHoc = activeAtThisDesk.source === 'desk_qr_adhoc';
    const schedEnd = activeAtThisDesk.scheduled_end || '23:59';
    const willBeEarly = !isAdHoc && clock.minutes < timeToMinutes(schedEnd);
    return {
      today,
      period: currentPeriod,
      desk: deskInfo,
      available: true,
      canPunch: true,
      action: 'punch_out',
      mode: isAdHoc ? 'adhoc' : 'scheduled',
      segmentIndex: activeAtThisDesk.segment_index,
      scheduledStart: activeAtThisDesk.scheduled_start,
      scheduledEnd: schedEnd,
      checkedInAt: activeAtThisDesk.punched_at,
      willBeEarly,
      message: isAdHoc
        ? `当前正在 ${displayCode} 自由在岗中，扫码即可签退并结算工时与${terms.reward}`
        : `当前正在 ${displayCode} 在岗中，扫码即可完成本时段签退`,
    };
  }

  if (myActiveIns.length > 0) {
    const other = myActiveIns[0];
    return {
      today,
      period: currentPeriod,
      desk: deskInfo,
      available: false,
      canPunch: false,
      action: 'blocked_active_elsewhere',
      mode: 'none',
      activeLocationName: other.workstation_label || other.location_name,
      message: `你当前在「${other.workstation_label || other.location_name}」尚未签退，请先签退后再换座打卡`,
    };
  }

  // 2. 检查该工位当前是否被他人占用
  const board = buildWorkstationBoard(db, { locationId: location.id, date: today, period: currentPeriod }, now);
  const boardDesk = board.workstations.find(w => w.id === ws.id);
  const isAssignedToMe = Boolean(boardDesk?.assignees?.some(a => a.userId === user.id));
  const isBookedByMe = Boolean(boardDesk?.bookings?.some(b => b.userId === user.id));

  const otherActiveIds = new Set(findOtherActiveDeskUsers(db, {
    locationId: location.id,
    displayCode,
    excludeUserId: user.id,
    date: today,
  }));
  for (const occ of boardDesk?.currentExpected || []) {
    if (occ.userId !== user.id && ['online', 'late', 'expected'].includes(occ.presence)) {
      otherActiveIds.add(occ.userId);
    }
  }
  const capacity = Math.max(1, Number(ws.capacity || 1));
  if (!isAssignedToMe && !isBookedByMe && otherActiveIds.size >= capacity) {
    return {
      today,
      period: currentPeriod,
      desk: deskInfo,
      available: false,
      canPunch: false,
      action: 'occupied',
      mode: 'none',
      occupiedCount: otherActiveIds.size,
      message: `工位 ${displayCode} 当前已被占用（${otherActiveIds.size}/${capacity}），请更换附近空闲工位`,
    };
  }

  // 3. 判定走“排班时段扫码签到”还是“无排班自由扫码签到”
  const daySchedule = resolveUserDaySchedule(user, today, ctx);
  const { recordsMap, correctionsMap } = loadRecordsAndCorrections(db, [user.id], today, today);
  const nodes = evaluateUserDayNodes(user, daySchedule, recordsMap, correctionsMap, now);
  const openScheduledIn = nodes.find(n =>
    n.kind === 'in'
    && !n.record
    && !n.adHoc
    && n.inWindow
    && !n.onLeave
    && !n.inClass,
  );

  if (openScheduledIn) {
    const startMin = timeToMinutes(openScheduledIn.scheduledStart);
    const willBeLate = clock.minutes > startMin;
    return {
      today,
      period: currentPeriod,
      desk: deskInfo,
      available: true,
      canPunch: true,
      action: 'punch_in',
      mode: 'scheduled',
      segmentIndex: openScheduledIn.segmentIndex,
      scheduledStart: openScheduledIn.scheduledStart,
      scheduledEnd: openScheduledIn.scheduledEnd,
      willBeLate,
      isAssignedToMe,
      message: isAssignedToMe
        ? `在本人绑定工位 ${displayCode} 完成 ${openScheduledIn.scheduledStart}–${openScheduledIn.scheduledEnd} 签到`
        : `临时认领空工位 ${displayCode} 并完成本时段签到（按${location.short_name || location.name}标准计时，满 ${fullHours} 小时计满额）`,
    };
  }

  // 无排班 / 休息日 / 排班外自由打卡
  const startLabel = formatHHMM(clock.minutes);
  return {
    today,
    period: currentPeriod,
    desk: deskInfo,
    available: true,
    canPunch: true,
    action: 'ad_hoc_in',
    mode: 'adhoc',
    scheduledStart: startLabel,
    scheduledEnd: '23:59',
    willBeLate: false,
    isAssignedToMe,
    message: `今日当前无排班，可认领空工位 ${displayCode} 自由签到计时（超过 2 小时起按比例计入工时与补助，满 ${fullHours} 小时计满额）`,
  };
}

function claimDeskBookingInTx(db, { workstationId, userId, date, period, note, nowIso }) {
  const existing = db.prepare(`
    SELECT id, user_id FROM workstation_bookings
    WHERE workstation_id = ? AND date = ? AND period = ?
  `).get(workstationId, date, period);
  if (existing) {
    if (existing.user_id === userId) return;
    // 若原认领人已签退，清理旧认领记录以复用工位；否则前面已做冲突校验
    db.prepare('DELETE FROM workstation_bookings WHERE id = ?').run(existing.id);
  }
  // 同时清理同人同日同段在其他工位的未签到认领，避免一人同时占两座
  db.prepare(`
    DELETE FROM workstation_bookings
    WHERE user_id = ? AND date = ? AND period = ? AND workstation_id != ?
  `).run(userId, date, period, workstationId);

  db.prepare(`
    INSERT INTO workstation_bookings(id, workstation_id, user_id, date, period, note, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(randomUUID(), workstationId, userId, date, period, note, nowIso);
}

export function submitDeskQrPunch(db, {
  userId,
  qrToken,
  locationInput,
  source = 'desk_qr',
  clientIp = '',
  networkType = '',
  now = new Date(),
}) {
  const user = db.prepare('SELECT * FROM users WHERE id = ? AND active = 1').get(userId);
  assert(Boolean(user) && user.feishu_status === 'active', '成员不存在或已停用', 403);

  // 先在事务外做一次预查，避免无效 token 拿写锁；进入事务后再次强校验防并发抢座
  const preCheck = inspectDeskByQrToken(db, user, qrToken, now);
  assert(preCheck.canPunch, preCheck.message || '当前无法在此工位打卡', 409);

  if (preCheck.action === 'punch_out') {
    const outRes = submitPunch(db, {
      userId: user.id,
      date: preCheck.today,
      segmentIndex: preCheck.segmentIndex,
      kind: 'out',
      locationInput,
      source: preCheck.mode === 'adhoc' ? 'desk_qr_adhoc' : source,
      clientIp,
      networkType,
      now,
    });
    writeAuditLog(db, {
      actorId: user.id,
      actorName: user.name,
      action: 'workstation.qr.punch_out',
      targetType: 'workstation',
      targetId: preCheck.desk.id,
      summary: `${user.name} 扫描工位 ${preCheck.desk.displayCode} 二维码完成签退`,
      detail: { mode: preCheck.mode, segmentIndex: preCheck.segmentIndex, distance: outRes.record?.distance },
    });
    return {
      action: 'punch_out',
      mode: preCheck.mode,
      desk: preCheck.desk,
      record: outRes.record,
      eggSummary: buildUserEggSummary(db, user, now),
    };
  }

  return withTransaction(db, () => {
    const check = inspectDeskByQrToken(db, user, qrToken, now);
    assert(check.canPunch && (check.action === 'punch_in' || check.action === 'ad_hoc_in'), check.message || '工位状态已变化，请重新扫码', 409);

    const location = db.prepare('SELECT * FROM locations WHERE id = ? AND archived = 0').get(check.desk.locationId);
    assert(Boolean(location), '工作地点不存在或已停用', 409);

    // 强制 GPS 电子围栏校验（防静态桌贴被拍照远程代打）
    const geo = evaluateLocation(location, locationInput, now);
    const clock = clockParts(now);
    const today = clock.date;
    const nowIso = now.toISOString();

    let segmentIndex;
    let scheduledStart;
    let scheduledEnd;
    let status;
    let recordSource;
    let recordNote;
    let bookingPeriod;

    if (check.action === 'punch_in') {
      segmentIndex = check.segmentIndex;
      scheduledStart = check.scheduledStart;
      scheduledEnd = check.scheduledEnd;
      status = clock.minutes > timeToMinutes(scheduledStart) ? 'late' : 'normal';
      recordSource = 'desk_qr';
      recordNote = check.isAssignedToMe ? '工位扫码签到' : '工位扫码临时认领签到';
      bookingPeriod = periodForSegment(scheduledStart, scheduledEnd);

      const dup = db.prepare(`
        SELECT id FROM punch_records WHERE user_id = ? AND date = ? AND segment_index = ? AND kind = 'in'
      `).get(user.id, today, segmentIndex);
      assert(!dup, '该时段已完成签到，请勿重复提交', 409);
    } else {
      const ctx = loadScheduleContext(db, [user.id], today, today);
      const daySchedule = resolveUserDaySchedule(user, today, ctx);
      const maxRow = db.prepare(`
        SELECT COALESCE(MAX(segment_index), -1) AS m FROM punch_records WHERE user_id = ? AND date = ?
      `).get(user.id, today);
      segmentIndex = Math.max(daySchedule.segments.length, Number(maxRow?.m ?? -1) + 1);
      scheduledStart = formatHHMM(clock.minutes);
      scheduledEnd = '23:59';
      status = 'normal';
      recordSource = 'desk_qr_adhoc';
      recordNote = '工位扫码自由打卡';
      bookingPeriod = clock.minutes < 13 * 60 ? 'am' : 'pm';
    }

    if (!check.isAssignedToMe) {
      claimDeskBookingInTx(db, {
        workstationId: check.desk.id,
        userId: user.id,
        date: today,
        period: bookingPeriod,
        note: check.action === 'ad_hoc_in' ? '扫码自由打卡认领' : '扫码临时认领',
        nowIso,
      });
    }

    const net = evaluateNetworkContext(db, {
      campus: false,
      userId: user.id,
      locationId: location.id,
      date: today,
      segmentIndex,
      clientIp,
      networkType,
    });

    const recordId = randomUUID();
    db.prepare(`
      INSERT INTO punch_records(
        id, user_id, group_id, date, segment_index, kind, scheduled_start, scheduled_end,
        punched_at, status, location_id, location_name, workstation_label,
        distance, accuracy, gps_tolerant_used, latitude, longitude, coordinate_system, located_at,
        source, client_ip, client_subnet, network_type, network_anomaly, network_anomaly_reason,
        correction_id, note, created_at
      ) VALUES (?, ?, ?, ?, ?, 'in', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
    `).run(
      recordId,
      user.id,
      user.group_id || '',
      today,
      segmentIndex,
      scheduledStart,
      scheduledEnd,
      nowIso,
      status,
      location.id,
      location.name,
      check.desk.workstationLabel,
      geo.distance,
      geo.accuracy,
      geo.gpsTolerantUsed ? 1 : 0,
      locationInput.latitude,
      locationInput.longitude,
      locationInput.coordinateSystem,
      locationInput.locatedAt,
      recordSource,
      net.clientIp,
      net.clientSubnet,
      net.networkType,
      net.networkAnomaly ? 1 : 0,
      net.networkAnomalyReason,
      recordNote,
      nowIso,
    );

    const record = db.prepare('SELECT * FROM punch_records WHERE id = ?').get(recordId);
    writeAuditLog(db, {
      actorId: user.id,
      actorName: user.name,
      action: check.action === 'ad_hoc_in' ? 'workstation.qr.adhoc_in' : 'workstation.qr.punch_in',
      targetType: 'workstation',
      targetId: check.desk.id,
      summary: `${user.name} 扫描工位 ${check.desk.displayCode} 二维码${check.action === 'ad_hoc_in' ? '开启自由在岗签到' : '完成排班签到'}`,
      detail: { mode: check.mode, segmentIndex, status, distance: geo.distance },
    });

    return {
      action: check.action,
      mode: check.mode,
      desk: check.desk,
      record,
      eggSummary: buildUserEggSummary(db, user, now),
    };
  });
}
