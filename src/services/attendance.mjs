import { randomUUID } from 'node:crypto';
import { withTransaction, writeAuditLog } from '../db/index.mjs';
import { assert, assertObject, cleanText } from './errors.mjs';
import { clockParts, timeToMinutes, validDate, enumerateDates, evaluateLocation } from './geo.mjs';
import { loadScheduleContext, resolveUserDaySchedule } from './schedule-engine.mjs';

export const EGG_UNIT_RMB = 50;

const SIXTH_FRACTIONS = ['', '⅙', '⅓', '½', '⅔', '⅚'];

export function formatEggFraction(sixths) {
  const n = Math.max(0, Math.round(Number(sixths) || 0));
  if (n === 0) return '0';
  const whole = Math.floor(n / 6);
  const rem = n % 6;
  if (rem === 0) return String(whole);
  return whole > 0 ? `${whole}${SIXTH_FRACTIONS[rem]}` : SIXTH_FRACTIONS[rem];
}

export function eggSixthsToRmb(sixths) {
  const n = Math.max(0, Math.round(Number(sixths) || 0));
  return Math.round(((n * EGG_UNIT_RMB) / 6) * 100) / 100;
}

export function computeDayEggStats(dayNodes, { date = '', now = new Date() } = {}) {
  const bySeg = new Map();
  let punchedCount = 0;
  for (const n of dayNodes || []) {
    if (n.record?.punchedAt) punchedCount++;
    if (!bySeg.has(n.segmentIndex)) bySeg.set(n.segmentIndex, { inNode: null, outNode: null });
    const entry = bySeg.get(n.segmentIndex);
    if (n.kind === 'in') entry.inNode = n;
    else if (n.kind === 'out') entry.outNode = n;
  }

  const todayStr = clockParts(now).date;
  const nowMs = now.getTime();
  let completedMs = 0;
  let ongoingMs = 0;
  let pairedSegments = 0;

  for (const { inNode, outNode } of bySeg.values()) {
    const inAt = inNode?.record?.punchedAt ? new Date(inNode.record.punchedAt).getTime() : NaN;
    const outAt = outNode?.record?.punchedAt ? new Date(outNode.record.punchedAt).getTime() : NaN;
    if (Number.isFinite(inAt) && Number.isFinite(outAt) && outAt > inAt) {
      completedMs += (outAt - inAt);
      pairedSegments++;
    } else if (Number.isFinite(inAt) && !Number.isFinite(outAt) && date && date === todayStr && nowMs > inAt) {
      ongoingMs += Math.min(nowMs - inAt, 12 * 3_600_000);
    }
  }

  const HOUR_MS = 3_600_000;
  let eggSixths = 0;
  let tier = 'none';
  if (completedMs >= 8 * HOUR_MS) {
    eggSixths = 6;
    tier = 'full';
  } else if (completedMs >= 6 * HOUR_MS) {
    eggSixths = 4;
    tier = 'two_thirds';
  } else if (completedMs >= 4 * HOUR_MS) {
    eggSixths = 3;
    tier = 'half';
  }

  return {
    date,
    hours: Math.round((completedMs / HOUR_MS) * 100) / 100,
    ongoingHours: Math.round((ongoingMs / HOUR_MS) * 100) / 100,
    eggSixths,
    tier,
    eggLabel: formatEggFraction(eggSixths),
    eggDecimal: Math.round((eggSixths / 6) * 100) / 100,
    rewardRmb: eggSixthsToRmb(eggSixths),
    punchedCount,
    totalNodes: (dayNodes || []).length,
    pairedSegments,
  };
}

export function buildUserEggSummary(db, user, now = new Date()) {
  const today = clockParts(now).date;
  const from = `${today.slice(0, 7)}-01`;
  const dates = enumerateDates(from, today);
  const ctx = loadScheduleContext(db, [user.id], from, today);
  const { recordsMap, correctionsMap } = loadRecordsAndCorrections(db, [user.id], from, today);

  let totalHours = 0;
  let totalSixths = 0;
  let fullDays = 0;
  let sixHourDays = 0;
  let fourHourDays = 0;
  let todayStats = computeDayEggStats([], { date: today, now });
  const daily = [];

  for (const date of dates) {
    const daySchedule = resolveUserDaySchedule(user, date, ctx);
    const dayNodes = evaluateUserDayNodes(user, daySchedule, recordsMap, correctionsMap, now);
    const stats = computeDayEggStats(dayNodes, { date, now });
    if (date === today) todayStats = stats;
    totalHours += stats.hours;
    totalSixths += stats.eggSixths;
    if (stats.tier === 'full') fullDays++;
    else if (stats.tier === 'two_thirds') sixHourDays++;
    else if (stats.tier === 'half') fourHourDays++;
    if (stats.hours > 0 || stats.eggSixths > 0) {
      daily.push({
        date,
        hours: stats.hours,
        eggSixths: stats.eggSixths,
        eggLabel: stats.eggLabel,
        rewardRmb: stats.rewardRmb,
        tier: stats.tier,
      });
    }
  }

  return {
    unitRmb: EGG_UNIT_RMB,
    today: todayStats,
    month: {
      month: today.slice(0, 7),
      from,
      to: today,
      totalHours: Math.round(totalHours * 100) / 100,
      eggSixths: totalSixths,
      eggLabel: formatEggFraction(totalSixths),
      eggDecimal: Math.round((totalSixths / 6) * 100) / 100,
      rewardRmb: eggSixthsToRmb(totalSixths),
      fullDays,
      sixHourDays,
      fourHourDays,
      qualifiedDays: fullDays + sixHourDays + fourHourDays,
      daily: daily.reverse(),
    },
  };
}

export function buildUserMonthlyCalendar(db, user, monthStr, now = new Date()) {
  const today = clockParts(now).date;
  const targetMonth = /^\d{4}-\d{2}$/.test(monthStr || '') ? monthStr : today.slice(0, 7);
  const [year, month] = targetMonth.split('-').map(Number);
  assert(year >= 2020 && year <= 2100 && month >= 1 && month <= 12, '月份格式须为 YYYY-MM');
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const from = `${targetMonth}-01`;
  const to = `${targetMonth}-${String(lastDay).padStart(2, '0')}`;
  const dates = enumerateDates(from, to);

  const ctx = loadScheduleContext(db, [user.id], from, to);
  const { recordsMap, correctionsMap } = loadRecordsAndCorrections(db, [user.id], from, to);

  let totalHours = 0;
  let totalSixths = 0;
  let fullDays = 0;
  let sixHourDays = 0;
  let fourHourDays = 0;
  let normalDays = 0;
  let missingDays = 0;
  let lateEarlyDays = 0;
  let leaveDays = 0;
  let classDays = 0;
  let restDays = 0;

  const days = [];
  for (const date of dates) {
    const daySchedule = resolveUserDaySchedule(user, date, ctx);
    const dayNodes = evaluateUserDayNodes(user, daySchedule, recordsMap, correctionsMap, now);
    const egg = computeDayEggStats(dayNodes, { date, now });
    const dObj = new Date(`${date}T12:00:00Z`);
    const jsDay = dObj.getUTCDay();
    const weekday = jsDay === 0 ? 7 : jsDay;
    const isToday = date === today;
    const isFuture = date > today;

    let dayStatus = 'rest';
    let dayStatusLabel = '休息';
    if (daySchedule.exempt) {
      dayStatus = 'exempt';
      dayStatusLabel = '免签';
    } else if (daySchedule.isRestDay || dayNodes.length === 0) {
      dayStatus = 'rest';
      dayStatusLabel = '休息';
      restDays++;
    } else {
      const statuses = dayNodes.map(n => n.status);
      const hasMissing = statuses.includes('missing');
      const hasLateEarly = statuses.includes('late') || statuses.includes('early');
      const hasNormal = statuses.includes('normal');
      const hasPending = statuses.includes('pending');
      const allLeave = statuses.every(s => s === 'on_leave');
      const allClass = statuses.every(s => s === 'in_class');
      const allLeaveOrClass = statuses.every(s => s === 'on_leave' || s === 'in_class');

      if (hasMissing) {
        dayStatus = 'missing';
        dayStatusLabel = '有未签到';
        missingDays++;
      } else if (hasLateEarly) {
        dayStatus = 'late_early';
        dayStatusLabel = statuses.includes('late') && statuses.includes('early')
          ? '晚到/提前签退'
          : statuses.includes('late') ? '晚到' : '提前签退';
        lateEarlyDays++;
      } else if (allLeave) {
        dayStatus = 'on_leave';
        dayStatusLabel = '已请假';
        leaveDays++;
      } else if (allClass) {
        dayStatus = 'in_class';
        dayStatusLabel = '上课中';
        classDays++;
      } else if (allLeaveOrClass) {
        dayStatus = 'on_leave';
        dayStatusLabel = '请假/上课';
        leaveDays++;
      } else if (hasPending && !hasNormal) {
        dayStatus = 'pending';
        dayStatusLabel = isFuture ? '已排班' : '待签到';
      } else if (hasPending && hasNormal) {
        dayStatus = 'partial';
        dayStatusLabel = '进行中';
      } else {
        dayStatus = 'normal';
        dayStatusLabel = '正常';
        normalDays++;
      }
    }

    totalHours += egg.hours;
    totalSixths += egg.eggSixths;
    if (egg.tier === 'full') fullDays++;
    else if (egg.tier === 'two_thirds') sixHourDays++;
    else if (egg.tier === 'half') fourHourDays++;

    days.push({
      date,
      dayOfMonth: Number(date.slice(8, 10)),
      weekday,
      isToday,
      isFuture,
      isRestDay: daySchedule.isRestDay,
      exempt: daySchedule.exempt,
      sourceLabel: daySchedule.sourceLabel || '',
      dayStatus,
      dayStatusLabel,
      hours: egg.hours,
      ongoingHours: egg.ongoingHours,
      eggSixths: egg.eggSixths,
      eggLabel: egg.eggLabel,
      rewardRmb: egg.rewardRmb,
      tier: egg.tier,
      nodes: dayNodes,
    });
  }

  return {
    month: targetMonth,
    from,
    to,
    today,
    user: {
      id: user.id,
      name: user.name,
      employeeNo: user.employee_no || '',
      memberType: user.member_type || 'phd',
      departmentPath: user.department_path || '',
      exemptAttendance: Boolean(user.exempt_attendance),
    },
    summary: {
      unitRmb: EGG_UNIT_RMB,
      totalHours: Math.round(totalHours * 100) / 100,
      eggSixths: totalSixths,
      eggLabel: formatEggFraction(totalSixths),
      eggDecimal: Math.round((totalSixths / 6) * 100) / 100,
      rewardRmb: eggSixthsToRmb(totalSixths),
      fullDays,
      sixHourDays,
      fourHourDays,
      qualifiedDays: fullDays + sixHourDays + fourHourDays,
      normalDays,
      missingDays,
      lateEarlyDays,
      leaveDays,
      classDays,
      restDays,
    },
    days,
  };
}

export const MEMBER_TYPE_LABELS = {
  teacher: '教师',
  phd: '博士研究生',
  master: '硕士研究生',
  staff: '科研助理/行政',
  visitor: '访问学者/其他',
};

export const STATUS_LABELS = {
  normal: '正常',
  late: '晚到',
  early: '提前签退',
  missing: '未签到',
  pending: '待签到',
  on_leave: '已请假',
  in_class: '上课中',
  exempt: '免签',
};

export const CORRECTION_REASONS = {
  gps_drift: '室内/现场定位漂移',
  forgot: '忘记签到/签退',
  official_business: '临时公务/外勤',
  device_issue: '手机或网络故障',
  other: '其他原因',
};

export function nodeWindowState(date, segment, kind, now = new Date()) {
  const clock = clockParts(now);
  const start = timeToMinutes(segment.start);
  const end = timeToMinutes(segment.end);

  const openMinutes = kind === 'in' ? start - 60 : start;

  if (date < clock.date) return { inWindow: false, overdue: true, notOpenYet: false };
  if (date > clock.date) return { inWindow: false, overdue: false, notOpenYet: true };

  if (kind === 'in') {
    if (clock.minutes < openMinutes) return { inWindow: false, overdue: false, notOpenYet: true };
    if (clock.minutes >= end) return { inWindow: false, overdue: true, notOpenYet: false };
    return { inWindow: true, overdue: false, notOpenYet: false };
  }
  if (clock.minutes < start) return { inWindow: false, overdue: false, notOpenYet: true };
  if (clock.minutes > end + 120) return { inWindow: false, overdue: true, notOpenYet: false };
  return { inWindow: true, overdue: false, notOpenYet: false };
}

export function evaluateUserDayNodes(user, daySchedule, recordsMap, correctionsMap, now = new Date()) {
  if (daySchedule.exempt) return [];
  const nodes = [];
  for (const seg of daySchedule.segments) {
    for (const kind of ['in', 'out']) {
      const key = `${user.id}:${daySchedule.date}:${seg.segmentIndex}:${kind}`;
      const record = recordsMap.get(key) || null;
      const correction = correctionsMap.get(key) || null;
      const onLeave = kind === 'in' ? seg.inOnLeave : seg.outOnLeave;
      const leaveId = kind === 'in' ? seg.inLeaveId : seg.outLeaveId;
      const inClass = Boolean(seg.inClassExempt);
      const scheduledTime = kind === 'in' ? seg.start : seg.end;
      const win = nodeWindowState(daySchedule.date, seg, kind, now);

      let status;
      if (record) {
        status = record.status;
      } else if (onLeave) {
        status = 'on_leave';
      } else if (inClass) {
        status = 'in_class';
      } else if (win.overdue) {
        status = 'missing';
      } else {
        status = 'pending';
      }

      nodes.push({
        key,
        userId: user.id,
        userName: user.name,
        employeeNo: user.employee_no || '',
        memberType: user.member_type || 'phd',
        groupId: user.group_id || '',
        researchGroup: user.research_group || '',
        advisorName: user.advisor_name || '',
        date: daySchedule.date,
        segmentIndex: seg.segmentIndex,
        scheduledStart: seg.start,
        scheduledEnd: seg.end,
        scheduledTime,
        kind,
        locationId: record?.location_id || seg.locationId || '',
        locationName: record?.location_name || seg.locationName || '未绑定地点',
        locationShortName: seg.locationShortName || record?.location_name || '未绑地点',
        locationColor: seg.locationColor || '#245fdf',
        workstationLabel: record?.workstation_label || seg.workstationLabel || '',
        missingLocation: !record && seg.missingLocation,
        status,
        onLeave,
        leaveId,
        inClass,
        courses: seg.courses || [],
        inWindow: win.inWindow,
        overdue: win.overdue,
        notOpenYet: win.notOpenYet,
        record: record ? {
          id: record.id,
          punchedAt: record.punched_at,
          status: record.status,
          distance: record.distance,
          accuracy: record.accuracy,
          gpsTolerantUsed: Boolean(record.gps_tolerant_used),
          source: record.source,
          correctionId: record.correction_id || null,
          note: record.note || '',
        } : null,
        correction: correction ? {
          id: correction.id,
          status: correction.status,
          reasonType: correction.reason_type,
          reasonDetail: correction.reason_detail,
          reviewNote: correction.review_note,
          createdAt: correction.created_at,
        } : null,
      });
    }
  }
  return nodes;
}

export function loadRecordsAndCorrections(db, userIds, from, to) {
  const recordsMap = new Map();
  const correctionsMap = new Map();
  if (userIds.length === 0) return { recordsMap, correctionsMap };

  const placeholders = userIds.map(() => '?').join(',');
  const records = db.prepare(`
    SELECT * FROM punch_records
    WHERE user_id IN (${placeholders}) AND date >= ? AND date <= ?
  `).all(...userIds, from, to);
  for (const r of records) {
    recordsMap.set(`${r.user_id}:${r.date}:${r.segment_index}:${r.kind}`, r);
  }

  const corrections = db.prepare(`
    SELECT * FROM correction_requests
    WHERE user_id IN (${placeholders}) AND date >= ? AND date <= ?
    ORDER BY created_at DESC
  `).all(...userIds, from, to);
  for (const c of corrections) {
    const key = `${c.user_id}:${c.date}:${c.segment_index}:${c.kind}`;
    if (!correctionsMap.has(key)) correctionsMap.set(key, c);
  }
  return { recordsMap, correctionsMap };
}

export function submitPunch(db, { userId, date, segmentIndex, kind, locationInput, source = 'feishu', preview = false, now = new Date() }) {
  const clock = clockParts(now);
  const targetDate = date || clock.date;
  assert(validDate(targetDate), '日期无效');
  assert(targetDate === clock.date, '只能对当天排班提交签到/签退');
  assert(kind === 'in' || kind === 'out', '节点类型应为签到或签退');
  assert(Number.isInteger(segmentIndex) && segmentIndex >= 0, '排班时段无效');

  const user = db.prepare('SELECT * FROM users WHERE id = ? AND active = 1').get(userId);
  assert(Boolean(user) && user.feishu_status === 'active', '成员不存在或已停用', 403);
  assert(!user.exempt_attendance, '你当前已设置为免签，无需提交签到/签退');

  const ctx = loadScheduleContext(db, [user.id], targetDate, targetDate);
  const daySchedule = resolveUserDaySchedule(user, targetDate, ctx);
  assert(!daySchedule.isRestDay && daySchedule.segments.length > 0, '今天暂无排班，无需签到');

  const segment = daySchedule.segments[segmentIndex];
  assert(Boolean(segment), '指定的时段不存在');
  const onLeave = kind === 'in' ? segment.inOnLeave : segment.outOnLeave;
  assert(!onLeave, '该时段已通过请假审批，已自动免签');
  assert(!segment.missingLocation && segment.locationId, '尚未绑定主工位或工作基地，请联系管理员设置工位');

  const location = ctx.locationsById.get(segment.locationId);
  assert(Boolean(location), '排班地点不存在，请联系管理员');

  const start = timeToMinutes(segment.start);
  const end = timeToMinutes(segment.end);
  const win = nodeWindowState(targetDate, segment, kind, now);
  assert(
    win.inWindow,
    kind === 'in'
      ? '签到须在开始前 60 分钟至本时段结束前完成'
      : '签退须在本时段开始至结束后 120 分钟内完成',
  );

  // Strict zero-grace rule
  const status = kind === 'in' && clock.minutes > start
    ? 'late'
    : kind === 'out' && clock.minutes < end
      ? 'early'
      : 'normal';

  const geo = evaluateLocation(location, locationInput, now);

  const record = {
    id: randomUUID(),
    user_id: user.id,
    group_id: user.group_id || '',
    date: targetDate,
    segment_index: segmentIndex,
    kind,
    scheduled_start: segment.start,
    scheduled_end: segment.end,
    punched_at: now.toISOString(),
    status,
    location_id: location.id,
    location_name: location.name,
    workstation_label: segment.workstationLabel || '',
    distance: geo.distance,
    accuracy: geo.accuracy,
    gps_tolerant_used: geo.gpsTolerantUsed ? 1 : 0,
    latitude: locationInput.latitude,
    longitude: locationInput.longitude,
    coordinate_system: locationInput.coordinateSystem,
    located_at: locationInput.locatedAt,
    source,
    correction_id: null,
    note: '',
    created_at: now.toISOString(),
  };

  if (preview) return { preview: true, record };

  return withTransaction(db, () => {
    const existing = db.prepare(`
      SELECT id FROM punch_records WHERE user_id = ? AND date = ? AND segment_index = ? AND kind = ?
    `).get(user.id, targetDate, segmentIndex, kind);
    assert(!existing, '该时段已完成此次签到签退，请勿重复提交', 409);

    db.prepare(`
      INSERT INTO punch_records(
        id, user_id, group_id, date, segment_index, kind, scheduled_start, scheduled_end,
        punched_at, status, location_id, location_name, workstation_label,
        distance, accuracy, gps_tolerant_used, latitude, longitude, coordinate_system, located_at,
        source, correction_id, note, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      record.id, record.user_id, record.group_id, record.date, record.segment_index, record.kind,
      record.scheduled_start, record.scheduled_end, record.punched_at, record.status,
      record.location_id, record.location_name, record.workstation_label,
      record.distance, record.accuracy, record.gps_tolerant_used,
      record.latitude, record.longitude, record.coordinate_system, record.located_at,
      record.source, record.correction_id, record.note, record.created_at,
    );
    return { preview: false, record };
  });
}

export function createCorrectionRequest(db, user, input, now = new Date()) {
  assertObject(input);
  const date = cleanText(input.date, '日期', 20, true);
  assert(validDate(date), '日期格式须为 YYYY-MM-DD');
  const segmentIndex = Number(input.segmentIndex);
  assert(Number.isInteger(segmentIndex) && segmentIndex >= 0, '时段序号无效');
  const kind = input.kind;
  assert(kind === 'in' || kind === 'out', '节点类型应为签到或签退');
  const reasonType = cleanText(input.reasonType, '申诉原因', 40, true);
  assert(Object.hasOwn(CORRECTION_REASONS, reasonType), '请选择有效的申诉原因类型');
  const reasonDetail = cleanText(input.reasonDetail, '详细说明', 500, true);
  const requestedTime = input.requestedTime ? cleanText(input.requestedTime, '补签时间', 10) : '';
  if (requestedTime) timeToMinutes(requestedTime);

  const ctx = loadScheduleContext(db, [user.id], date, date);
  const daySchedule = resolveUserDaySchedule(user, date, ctx);
  const { recordsMap, correctionsMap } = loadRecordsAndCorrections(db, [user.id], date, date);
  const nodes = evaluateUserDayNodes(user, daySchedule, recordsMap, correctionsMap, now);
  const node = nodes.find(n => n.segmentIndex === segmentIndex && n.kind === kind);
  assert(Boolean(node), '未找到对应的排班节点', 404);
  assert(['missing', 'late', 'early'].includes(node.status), '只有未签到、晚到或提前签退的节点可以提交补签申诉', 409);

  const dupPending = db.prepare(`
    SELECT id FROM correction_requests
    WHERE user_id = ? AND date = ? AND segment_index = ? AND kind = ? AND status = 'pending'
  `).get(user.id, date, segmentIndex, kind);
  assert(!dupPending, '该节点已有待审核的补签申诉，请勿重复提交', 409);

  const id = randomUUID();
  const ts = now.toISOString();
  db.prepare(`
    INSERT INTO correction_requests(
      id, user_id, date, segment_index, kind, original_status, reason_type, reason_detail,
      requested_time, location_id, location_name, workstation_label, status, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
  `).run(
    id, user.id, date, segmentIndex, kind, node.status, reasonType, reasonDetail,
    requestedTime || node.scheduledTime, node.locationId, node.locationName, node.workstationLabel, ts, ts,
  );
  return db.prepare('SELECT * FROM correction_requests WHERE id = ?').get(id);
}

export function reviewCorrectionRequest(db, reviewer, requestId, input, now = new Date()) {
  assertObject(input);
  const decision = input.decision;
  assert(decision === 'approved' || decision === 'rejected', '审核结论须为通过或驳回');
  const reviewNote = cleanText(input.reviewNote, '审核意见', 300);

  return withTransaction(db, () => {
    const reqRow = db.prepare('SELECT * FROM correction_requests WHERE id = ?').get(requestId);
    assert(Boolean(reqRow), '补签申诉不存在', 404);
    assert(reqRow.status === 'pending', '该补签申诉已处理', 409);

    const targetUser = db.prepare('SELECT * FROM users WHERE id = ?').get(reqRow.user_id);
    assert(Boolean(targetUser), '申请人不存在', 404);

    const ts = now.toISOString();
    db.prepare(`
      UPDATE correction_requests
      SET status = ?, reviewer_id = ?, review_note = ?, reviewed_at = ?, updated_at = ?
      WHERE id = ?
    `).run(decision, reviewer.userId || null, reviewNote, ts, ts, requestId);

    if (decision === 'approved') {
      const ctx = loadScheduleContext(db, [targetUser.id], reqRow.date, reqRow.date);
      const daySchedule = resolveUserDaySchedule(targetUser, reqRow.date, ctx);
      const seg = daySchedule.segments[reqRow.segment_index];
      const scheduledStart = seg?.start || reqRow.requested_time || '09:00';
      const scheduledEnd = seg?.end || reqRow.requested_time || '18:00';
      const punchTime = reqRow.requested_time || (reqRow.kind === 'in' ? scheduledStart : scheduledEnd);
      const punchedAt = `${reqRow.date}T${punchTime}:00+08:00`;

      const existing = db.prepare(`
        SELECT * FROM punch_records WHERE user_id = ? AND date = ? AND segment_index = ? AND kind = ?
      `).get(targetUser.id, reqRow.date, reqRow.segment_index, reqRow.kind);

      const noteText = `补签通过（原：${STATUS_LABELS[reqRow.original_status] || reqRow.original_status}；${CORRECTION_REASONS[reqRow.reason_type] || reqRow.reason_type}）${reviewNote ? ` · ${reviewNote}` : ''}`;

      if (existing) {
        db.prepare(`
          UPDATE punch_records SET status = 'normal', source = 'manual_correction', correction_id = ?, note = ?
          WHERE id = ?
        `).run(requestId, noteText, existing.id);
      } else {
        db.prepare(`
          INSERT INTO punch_records(
            id, user_id, group_id, date, segment_index, kind, scheduled_start, scheduled_end,
            punched_at, status, location_id, location_name, workstation_label,
            source, correction_id, note, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'normal', ?, ?, ?, 'manual_correction', ?, ?, ?)
        `).run(
          randomUUID(), targetUser.id, targetUser.group_id || '', reqRow.date, reqRow.segment_index, reqRow.kind,
          scheduledStart, scheduledEnd, punchedAt,
          reqRow.location_id || seg?.locationId || '', reqRow.location_name || seg?.locationName || '补签基地',
          reqRow.workstation_label || seg?.workstationLabel || '',
          requestId, noteText, ts,
        );
      }
    }

    writeAuditLog(db, {
      actorId: reviewer.userId,
      actorName: reviewer.name,
      action: decision === 'approved' ? 'correction.approve' : 'correction.reject',
      targetType: 'correction_request',
      targetId: requestId,
      summary: `${decision === 'approved' ? '通过' : '驳回'} ${targetUser.name} ${reqRow.date} ${reqRow.kind === 'in' ? '签到' : '签退'}补签申诉`,
      detail: { userId: targetUser.id, date: reqRow.date, segmentIndex: reqRow.segment_index, kind: reqRow.kind, reviewNote },
    });

    return db.prepare('SELECT * FROM correction_requests WHERE id = ?').get(requestId);
  });
}

export function adminDirectCorrect(db, actor, input, now = new Date()) {
  assertObject(input);
  const userId = cleanText(input.userId, '成员', 100, true);
  const date = cleanText(input.date, '日期', 20, true);
  assert(validDate(date), '日期格式须为 YYYY-MM-DD');
  const segmentIndex = Number(input.segmentIndex);
  assert(Number.isInteger(segmentIndex) && segmentIndex >= 0, '时段序号无效');
  const kind = input.kind;
  assert(kind === 'in' || kind === 'out', '节点类型无效');
  const targetStatus = input.status || 'normal';
  assert(['normal', 'late', 'early'].includes(targetStatus), '目标状态无效');
  const note = cleanText(input.note, '修正说明', 300, true);

  return withTransaction(db, () => {
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
    assert(Boolean(user), '成员不存在', 404);

    const ctx = loadScheduleContext(db, [user.id], date, date);
    const daySchedule = resolveUserDaySchedule(user, date, ctx);
    const seg = daySchedule.segments[segmentIndex];
    assert(Boolean(seg), '该日期时段不存在排班', 404);

    const ts = now.toISOString();
    const punchTime = input.time && /^\d{2}:\d{2}$/.test(input.time)
      ? input.time
      : (kind === 'in' ? seg.start : seg.end);
    const punchedAt = `${date}T${punchTime}:00+08:00`;

    const existing = db.prepare(`
      SELECT id FROM punch_records WHERE user_id = ? AND date = ? AND segment_index = ? AND kind = ?
    `).get(user.id, date, segmentIndex, kind);

    if (existing) {
      db.prepare(`
        UPDATE punch_records SET status = ?, source = 'manual_correction', note = ? WHERE id = ?
      `).run(targetStatus, `管理员修正：${note}`, existing.id);
    } else {
      db.prepare(`
        INSERT INTO punch_records(
          id, user_id, group_id, date, segment_index, kind, scheduled_start, scheduled_end,
          punched_at, status, location_id, location_name, workstation_label,
          source, note, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'manual_correction', ?, ?)
      `).run(
        randomUUID(), user.id, user.group_id || '', date, segmentIndex, kind,
        seg.start, seg.end, punchedAt, targetStatus,
        seg.locationId || '', seg.locationName || '排班地点', seg.workstationLabel || '',
        `管理员补录：${note}`, ts,
      );
    }

    writeAuditLog(db, {
      actorId: actor.userId,
      actorName: actor.name,
      action: 'attendance.manual_correct',
      targetType: 'punch_record',
      targetId: `${user.id}:${date}:${segmentIndex}:${kind}`,
      summary: `管理员人工修正 ${user.name} ${date} ${kind === 'in' ? '签到' : '签退'} 为 ${STATUS_LABELS[targetStatus]}`,
      detail: { userId, date, segmentIndex, kind, targetStatus, note },
    });

    return { ok: true };
  });
}

export function buildAttendanceReport(db, users, { from, to, locationId = '', status = '' }, now = new Date()) {
  const dates = enumerateDates(from, to);
  const userIds = users.map(u => u.id);
  const ctx = loadScheduleContext(db, userIds, from, to);
  const { recordsMap, correctionsMap } = loadRecordsAndCorrections(db, userIds, from, to);

  const byUserMap = new Map();
  const byLocationMap = new Map();
  const allNodes = [];
  const anomalies = [];

  const blankCounts = () => ({
    expected: 0,
    normal: 0,
    late: 0,
    early: 0,
    missing: 0,
    pending: 0,
    onLeave: 0,
    inClass: 0,
    corrected: 0,
    tolerantPunches: 0,
  });

  const totals = {
    ...blankCounts(),
    totalUsers: users.length,
    exemptUsers: 0,
    totalHours: 0,
    eggSixths: 0,
    eggLabel: '0',
    eggDecimal: 0,
    rewardRmb: 0,
    fullDays: 0,
    sixHourDays: 0,
    fourHourDays: 0,
    qualifiedDays: 0,
    eggUnitRmb: EGG_UNIT_RMB,
  };

  for (const user of users) {
    const userWs = ctx.workstationsByUser.get(user.id) || [];
    const primaryWs = userWs.find(w => w.is_primary) || userWs[0] || null;
    const primaryLoc = primaryWs ? ctx.locationsById.get(primaryWs.location_id) : null;

    if (user.exempt_attendance) totals.exemptUsers++;

    const uSummary = {
      userId: user.id,
      name: user.name,
      employeeNo: user.employee_no || '',
      avatarUrl: user.avatar_url || '',
      memberType: user.member_type || 'phd',
      departmentPath: user.department_path || '',
      researchGroup: user.research_group || '',
      advisorName: user.advisor_name || '',
      groupId: user.group_id || '',
      exemptAttendance: Boolean(user.exempt_attendance),
      exemptReason: user.exempt_reason || '',
      primaryLocationName: primaryLoc?.short_name || primaryLoc?.name || '',
      primaryWorkstationLabel: primaryWs ? [primaryLoc?.seat_prefix ? `${primaryLoc.seat_prefix}-${primaryWs.code}` : primaryWs.code, primaryWs.building_room].filter(Boolean).join(' · ') : '',
      ...blankCounts(),
      attendanceRate: null,
      totalHours: 0,
      eggSixths: 0,
      eggLabel: '0',
      eggDecimal: 0,
      rewardRmb: 0,
      fullDays: 0,
      sixHourDays: 0,
      fourHourDays: 0,
      qualifiedDays: 0,
    };

    for (const date of dates) {
      const daySchedule = resolveUserDaySchedule(user, date, ctx);
      const dayNodes = evaluateUserDayNodes(user, daySchedule, recordsMap, correctionsMap, now);
      const scopedDayNodes = locationId ? dayNodes.filter(n => n.locationId === locationId) : dayNodes;
      const dayEgg = computeDayEggStats(scopedDayNodes, { date, now });
      uSummary.totalHours += dayEgg.hours;
      uSummary.eggSixths += dayEgg.eggSixths;
      if (dayEgg.tier === 'full') uSummary.fullDays++;
      else if (dayEgg.tier === 'two_thirds') uSummary.sixHourDays++;
      else if (dayEgg.tier === 'half') uSummary.fourHourDays++;

      for (const node of scopedDayNodes) {

        const locKey = node.locationId || '__unbound__';
        if (!byLocationMap.has(locKey)) {
          byLocationMap.set(locKey, {
            locationId: node.locationId,
            locationName: node.locationName,
            locationShortName: node.locationShortName,
            locationColor: node.locationColor,
            ...blankCounts(),
            attendanceRate: null,
          });
        }
        const locBucket = byLocationMap.get(locKey);
        const isCorrected = node.record?.source === 'manual_correction';
        const isTolerant = Boolean(node.record?.gpsTolerantUsed);

        const bump = bucket => {
          if (node.status === 'on_leave') { bucket.onLeave++; return; }
          if (node.status === 'in_class') { bucket.inClass++; return; }
          bucket.expected++;
          if (node.status === 'normal') bucket.normal++;
          else if (node.status === 'late') bucket.late++;
          else if (node.status === 'early') bucket.early++;
          else if (node.status === 'missing') bucket.missing++;
          else if (node.status === 'pending') bucket.pending++;
          if (isCorrected) bucket.corrected++;
          if (isTolerant) bucket.tolerantPunches++;
        };

        bump(totals);
        bump(uSummary);
        bump(locBucket);

        if (!status || node.status === status) allNodes.push(node);
        if (['missing', 'late', 'early'].includes(node.status) || isCorrected) {
          if (!status || node.status === status) anomalies.push(node);
        }
      }
    }

    const finished = uSummary.normal + uSummary.late + uSummary.early + uSummary.missing;
    uSummary.attendanceRate = finished > 0 ? Math.round(((uSummary.normal + uSummary.late + uSummary.early) / finished) * 1000) / 10 : null;
    uSummary.totalHours = Math.round(uSummary.totalHours * 100) / 100;
    uSummary.qualifiedDays = uSummary.fullDays + uSummary.sixHourDays + uSummary.fourHourDays;
    uSummary.eggLabel = formatEggFraction(uSummary.eggSixths);
    uSummary.eggDecimal = Math.round((uSummary.eggSixths / 6) * 100) / 100;
    uSummary.rewardRmb = eggSixthsToRmb(uSummary.eggSixths);

    totals.totalHours += uSummary.totalHours;
    totals.eggSixths += uSummary.eggSixths;
    totals.fullDays += uSummary.fullDays;
    totals.sixHourDays += uSummary.sixHourDays;
    totals.fourHourDays += uSummary.fourHourDays;
    totals.qualifiedDays += uSummary.qualifiedDays;
    byUserMap.set(user.id, uSummary);
  }

  for (const loc of byLocationMap.values()) {
    const finished = loc.normal + loc.late + loc.early + loc.missing;
    loc.attendanceRate = finished > 0 ? Math.round(((loc.normal + loc.late + loc.early) / finished) * 1000) / 10 : null;
  }
  const totalFinished = totals.normal + totals.late + totals.early + totals.missing;
  totals.attendanceRate = totalFinished > 0 ? Math.round(((totals.normal + totals.late + totals.early) / totalFinished) * 1000) / 10 : null;
  totals.totalHours = Math.round(totals.totalHours * 100) / 100;
  totals.eggLabel = formatEggFraction(totals.eggSixths);
  totals.eggDecimal = Math.round((totals.eggSixths / 6) * 100) / 100;
  totals.rewardRmb = eggSixthsToRmb(totals.eggSixths);

  const priority = { missing: 0, late: 1, early: 2, normal: 3 };
  anomalies.sort((a, b) => b.date.localeCompare(a.date) || (priority[a.status] ?? 9) - (priority[b.status] ?? 9) || a.userName.localeCompare(b.userName, 'zh-CN'));
  allNodes.sort((a, b) => b.date.localeCompare(a.date) || a.scheduledTime.localeCompare(b.scheduledTime) || a.userName.localeCompare(b.userName, 'zh-CN'));

  const byUser = [...byUserMap.values()].sort((a, b) => b.missing - a.missing || (b.late + b.early) - (a.late + a.early) || a.name.localeCompare(b.name, 'zh-CN'));
  const byLocation = [...byLocationMap.values()].sort((a, b) => b.expected - a.expected);

  return {
    from,
    to,
    generatedAt: now.toISOString(),
    totals,
    byLocation,
    byUser,
    anomalies,
    nodes: allNodes,
  };
}

export function buildDashboard(db, visibleUsers, now = new Date()) {
  const today = clockParts(now).date;
  const report = buildAttendanceReport(db, visibleUsers, { from: today, to: today }, now);

  const visibleIds = new Set(visibleUsers.map(u => u.id));
  const pendingCorrections = db.prepare(`
    SELECT c.*, u.name AS user_name, u.employee_no, u.member_type
    FROM correction_requests c
    JOIN users u ON u.id = c.user_id
    WHERE c.status = 'pending'
    ORDER BY c.created_at DESC
  `).all().filter(c => visibleIds.has(c.user_id));

  const unreachableUsers = visibleUsers
    .filter(u => u.app_reachable === 'out_of_scope')
    .map(u => ({ id: u.id, name: u.name, departmentPath: u.department_path }));

  const groupAdminUserIds = new Set(
    db.prepare('SELECT DISTINCT user_id FROM group_admins').all().map(r => r.user_id),
  );
  const teacherGroupIds = new Set(
    db.prepare('SELECT id, name FROM attendance_groups').all()
      .filter(g => /教师|老师/.test(g.name || ''))
      .map(g => g.id),
  );
  const unboundWorkstationUsers = visibleUsers
    .filter(u =>
      !u.exempt_attendance
      && u.member_type !== 'teacher'
      && u.role !== 'org_admin'
      && u.role !== 'group_admin'
      && !groupAdminUserIds.has(u.id)
      && !(u.group_id && teacherGroupIds.has(u.group_id)),
    )
    .filter(u => !db.prepare('SELECT 1 FROM workstation_assignments WHERE user_id = ? LIMIT 1').get(u.id))
    .map(u => ({ id: u.id, name: u.name }));

  const unmatchedApprovals = db.prepare(`
    SELECT COUNT(*) AS c FROM approval_requests WHERE user_id IS NULL
  `).get().c;

  const siteCards = report.byLocation.map(loc => {
    const locNodes = report.nodes.filter(n => (n.locationId || '__unbound__') === (loc.locationId || '__unbound__'));
    return {
      ...loc,
      attentionList: locNodes
        .filter(n => ['missing', 'late', 'early'].includes(n.status))
        .map(n => ({
          userId: n.userId,
          userName: n.userName,
          employeeNo: n.employeeNo,
          memberType: n.memberType,
          workstationLabel: n.workstationLabel,
          scheduledTime: n.scheduledTime,
          kind: n.kind,
          status: n.status,
          punchedAt: n.record?.punchedAt || null,
        })),
    };
  });

  return {
    today,
    generatedAt: now.toISOString(),
    totals: report.totals,
    siteCards,
    todayAnomalies: report.anomalies,
    pendingCorrectionsCount: pendingCorrections.length,
    pendingCorrections: pendingCorrections.slice(0, 10),
    alerts: {
      unreachableUsers,
      unboundWorkstationUsers,
      unmatchedApprovals,
    },
  };
}

export function csvCell(value) {
  let text = String(value ?? '');
  if (/^[\s]*[=+@-]/.test(text)) text = `'${text}`;
  return `"${text.replaceAll('"', '""')}"`;
}

export function formatReportCsv(report) {
  const header = [
    '日期', '姓名', '工号', '身份', '课题组', '指导教师',
    '班次时段', '节点', '基地/地点', '工位编号',
    '状态', '实际时间', '距中心(米)', '精度(米)', '室内宽容', '来源/备注',
  ];
  const rows = [header];
  for (const n of report.nodes) {
    const punchedAtStr = n.record?.punchedAt
      ? new Date(n.record.punchedAt).toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' })
      : '';
    const remark = n.record?.note
      || (n.onLeave ? '飞书请假审批通过免签'
        : n.inClass ? `上课中：${(n.courses || []).map(c => `${c.courseName}${c.classroom ? `(${c.classroom})` : ''}`).join('、')}`
          : '');
    rows.push([
      n.date,
      n.userName,
      n.employeeNo,
      MEMBER_TYPE_LABELS[n.memberType] || n.memberType,
      n.researchGroup,
      n.advisorName,
      `${n.scheduledStart}-${n.scheduledEnd}`,
      n.kind === 'in' ? '签到' : '签退',
      n.locationName,
      n.workstationLabel || '未指定工位',
      STATUS_LABELS[n.status] || n.status,
      punchedAtStr,
      n.record?.distance ?? '',
      n.record?.accuracy ?? '',
      n.record?.gpsTolerantUsed ? '是' : n.record ? '否' : '',
      remark,
    ]);
  }
  return '\ufeff' + rows.map(row => row.map(csvCell).join(',')).join('\r\n');
}

export function formatEggsCsv(report) {
  const header = [
    '姓名', '工号', '身份', '课题组', '指导教师', '主基地/工位',
    '统计区间', '累计工时(小时)', '满8小时天数(1颗)', '满6小时天数(2/3颗)', '满4小时天数(1/2颗)',
    '有效得蛋天数', '累计鸡蛋(颗)', '累计鸡蛋(小数)', '单价(元/颗)', '折合兑换金额(元)',
  ];
  const rangeLabel = `${report.from} ~ ${report.to}`;
  const rows = [header];
  for (const u of report.byUser) {
    rows.push([
      u.name,
      u.employeeNo,
      MEMBER_TYPE_LABELS[u.memberType] || u.memberType,
      u.researchGroup,
      u.advisorName,
      [u.primaryLocationName, u.primaryWorkstationLabel].filter(Boolean).join(' · '),
      rangeLabel,
      u.totalHours.toFixed(2),
      u.fullDays,
      u.sixHourDays,
      u.fourHourDays,
      u.qualifiedDays,
      u.eggLabel,
      u.eggDecimal.toFixed(2),
      EGG_UNIT_RMB,
      u.rewardRmb.toFixed(2),
    ]);
  }
  rows.push([
    '合计', '', '', '', '', '',
    rangeLabel,
    report.totals.totalHours.toFixed(2),
    report.totals.fullDays,
    report.totals.sixHourDays,
    report.totals.fourHourDays,
    report.totals.qualifiedDays,
    report.totals.eggLabel,
    report.totals.eggDecimal.toFixed(2),
    EGG_UNIT_RMB,
    report.totals.rewardRmb.toFixed(2),
  ]);
  return '\ufeff' + rows.map(row => row.map(csvCell).join(',')).join('\r\n');
}
