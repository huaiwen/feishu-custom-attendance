import { fullHoursFor, loadRewardHours } from './reward-hours.mjs';
import { loadCampusHistory, resolveCampusSegment, validateCampusSegment } from './campus.mjs';
import { getTerms } from './terms.mjs';
import { randomUUID } from 'node:crypto';
import { IMU_CLASS_SLOTS, formatPrefixedSeatCode, withTransaction } from '../db/index.mjs';
import { assert, assertObject, cleanText, cleanBoolean } from './errors.mjs';
import { validDate, timeToMinutes, isoWeekday, enumerateDates, shanghaiTimestampMs } from './geo.mjs';
import { courseAppliesOnDate } from './workstations.mjs';
import { readRegularCourseRows } from './courses.mjs';

export function validateSegments(rawSegments, db, { allowPrimaryMode = true } = {}) {
  const { site } = getTerms(db);
  assert(Array.isArray(rawSegments) && rawSegments.length >= 1 && rawSegments.length <= 8, '每天应设置 1 至 8 个排班时段');
  const activeLocs = new Set(db.prepare('SELECT id FROM locations WHERE archived = 0').all().map(r => r.id));

  const segments = rawSegments.map(seg => {
    assertObject(seg, '时段配置必须是对象');
    const startMin = timeToMinutes(seg.start);
    const endMin = timeToMinutes(seg.end);
    assert(startMin < endMin, '时段结束时间必须晚于开始时间（不支持跨天班次）');
    if (seg.locationMode === 'campus') return validateCampusSegment(seg, activeLocs);
    const locationMode = seg.locationMode === 'primary_workstation' ? 'primary_workstation' : 'fixed';
    if (locationMode === 'primary_workstation') {
      assert(allowPrimaryMode, `当前排班需要指定具体工作${site}`);
      return { start: seg.start, end: seg.end, locationMode: 'primary_workstation', locationId: null };
    }
    assert(typeof seg.locationId === 'string' && activeLocs.has(seg.locationId), `请选择有效的工作${site}`);
    return { start: seg.start, end: seg.end, locationMode: 'fixed', locationId: seg.locationId };
  }).sort((a, b) => a.start.localeCompare(b.start));

  if (segments.some(s => s.locationMode === 'campus')) {
    const first = segments[0];
    assert(segments.every(s => s.locationMode === 'campus'
      && s.campusSpotProb === first.campusSpotProb
      && JSON.stringify(s.locationIds) === JSON.stringify(first.locationIds)), '校内日班全日使用同一组区域和抽查规则');
  }
  for (let i = 1; i < segments.length; i++) {
    assert(segments[i - 1].end <= segments[i].start, '同一天的排班时段不能重叠');
  }
  return segments;
}

export function validateRuleInput(input, db) {
  assertObject(input);
  const scopeType = input.scopeType;
  assert(scopeType === 'group' || scopeType === 'user', '排班规则范围须为分组或成员');
  const scopeId = cleanText(input.scopeId, '规则对象', 100, true);
  if (scopeType === 'group') {
    assert(Boolean(db.prepare('SELECT id FROM attendance_groups WHERE id = ?').get(scopeId)), '所选分组不存在');
  } else {
    assert(Boolean(db.prepare('SELECT id FROM users WHERE id = ? AND active = 1').get(scopeId)), '所选成员不存在或已移除');
  }
  const name = cleanText(input.name, '规则名称', 80, true);
  assert(Array.isArray(input.weekdays) && input.weekdays.length >= 1 && input.weekdays.length <= 7, '请至少选择一个星期');
  const weekdays = [...new Set(input.weekdays.map(Number))].sort((a, b) => a - b);
  assert(weekdays.every(d => Number.isInteger(d) && d >= 1 && d <= 7), '星期值必须为 1 至 7（周一至周日）');

  const segments = validateSegments(input.segments, db, { allowPrimaryMode: true });
  const effectiveFrom = input.effectiveFrom ? cleanText(input.effectiveFrom, '生效开始日期', 20) : '';
  const effectiveTo = input.effectiveTo ? cleanText(input.effectiveTo, '生效结束日期', 20) : '';
  if (effectiveFrom) assert(validDate(effectiveFrom), '生效开始日期格式不正确');
  if (effectiveTo) assert(validDate(effectiveTo), '生效结束日期格式不正确');
  if (effectiveFrom && effectiveTo) assert(effectiveFrom <= effectiveTo, '生效结束日期不能早于开始日期');
  const active = cleanBoolean(input.active, '启用状态', true);

  return { scopeType, scopeId, name, weekdays, segments, effectiveFrom, effectiveTo, active };
}

export function validateOverrideInput(input, db) {
  assertObject(input);
  const userIds = Array.isArray(input.userIds) ? input.userIds : input.userId ? [input.userId] : [];
  assert(userIds.length >= 1 && userIds.length <= 200, '请选择 1 至 200 位成员');
  const uniqueUsers = [...new Set(userIds)];
  for (const uid of uniqueUsers) {
    assert(Boolean(db.prepare('SELECT id FROM users WHERE id = ? AND active = 1').get(uid)), '包含不存在或已移除的成员');
  }
  const dates = Array.isArray(input.dates) ? input.dates : input.date ? [input.date] : [];
  assert(dates.length >= 1 && dates.length <= 366, '请选择 1 至 366 个日期');
  const uniqueDates = [...new Set(dates)].sort();
  assert(uniqueDates.every(validDate), '日期格式须为 YYYY-MM-DD');

  const isRestDay = cleanBoolean(input.isRestDay, '休息日标记', false);
  const segments = isRestDay ? [] : validateSegments(input.segments, db, { allowPrimaryMode: true });
  const note = cleanText(input.note, '调班备注', 300);
  return { userIds: uniqueUsers, dates: uniqueDates, isRestDay, segments, note };
}

export function loadScheduleContext(db, userIds, from, to) {
  const locationsById = new Map(
    db.prepare('SELECT * FROM locations').all().map(l => [l.id, l]),
  );

  const groupsById = new Map(
    db.prepare('SELECT * FROM attendance_groups').all().map(g => [g.id, g]),
  );

  const workstationsByUser = new Map();
  const bookingsByUserDate = new Map();
  const coursesByUser = new Map();
  const examCoursesByUser = new Map();
  const examPeriodByUser = new Map();
  const overridesByKey = new Map();
  const leavesByUser = new Map();

  if (userIds.length > 0) {
    const placeholders = userIds.map(() => '?').join(',');

    const wsRows = db.prepare(`
      SELECT a.user_id, a.is_primary, w.id AS workstation_id, w.location_id, w.building_room, w.code, w.seat_type, w.zone
      FROM workstation_assignments a
      JOIN workstations w ON w.id = a.workstation_id AND w.active = 1
      WHERE a.user_id IN (${placeholders})
      ORDER BY a.is_primary DESC, a.created_at ASC
    `).all(...userIds);
    for (const row of wsRows) {
      if (!workstationsByUser.has(row.user_id)) workstationsByUser.set(row.user_id, []);
      workstationsByUser.get(row.user_id).push(row);
    }

    const bookingRows = db.prepare(`
      SELECT b.user_id, b.date, b.period, w.id AS workstation_id, w.location_id, w.building_room, w.code, w.seat_type
      FROM workstation_bookings b
      JOIN workstations w ON w.id = b.workstation_id AND w.active = 1
      WHERE b.user_id IN (${placeholders}) AND b.date >= ? AND b.date <= ?
    `).all(...userIds, from, to);
    for (const row of bookingRows) {
      const key = `${row.user_id}:${row.date}`;
      if (!bookingsByUserDate.has(key)) bookingsByUserDate.set(key, []);
      bookingsByUserDate.get(key).push(row);
    }

    const courseRows = readRegularCourseRows(db, userIds);
    for (const row of courseRows) {
      if (!coursesByUser.has(row.user_id)) coursesByUser.set(row.user_id, []);
      coursesByUser.get(row.user_id).push(row);
    }

    const examCourseRows = db.prepare(`
      SELECT * FROM user_exam_courses
      WHERE user_id IN (${placeholders}) AND exam_date >= ? AND exam_date <= ?
      ORDER BY exam_date ASC, slot_index ASC
    `).all(...userIds, from, to);
    for (const row of examCourseRows) {
      if (!examCoursesByUser.has(row.user_id)) examCoursesByUser.set(row.user_id, []);
      examCoursesByUser.get(row.user_id).push(row);
    }

    const examLockRows = db.prepare(`
      SELECT user_id, exam_start_date, exam_end_date FROM user_course_locks
      WHERE user_id IN (${placeholders}) AND kind = 'exam' AND exam_start_date != '' AND exam_end_date != ''
    `).all(...userIds);
    for (const row of examLockRows) {
      examPeriodByUser.set(row.user_id, { startDate: row.exam_start_date, endDate: row.exam_end_date });
    }

    const overrideRows = db.prepare(`
      SELECT * FROM schedule_overrides
      WHERE user_id IN (${placeholders}) AND date >= ? AND date <= ?
    `).all(...userIds, from, to);
    for (const row of overrideRows) {
      overridesByKey.set(`${row.user_id}:${row.date}`, {
        ...row,
        segments: JSON.parse(row.segments_json),
      });
    }

    const leaveRows = db.prepare(`
      SELECT id, user_id, ranges_json FROM approval_requests
      WHERE user_id IN (${placeholders}) AND kind = 'leave' AND status = 'APPROVED' AND parse_error = ''
    `).all(...userIds);
    for (const row of leaveRows) {
      let ranges = [];
      try { ranges = JSON.parse(row.ranges_json); } catch { ranges = []; }
      const parsed = ranges.map(r => ({
        approvalId: row.id,
        startMs: Date.parse(r.start),
        endMs: Date.parse(r.end),
      })).filter(r => Number.isFinite(r.startMs) && Number.isFinite(r.endMs));
      if (!leavesByUser.has(row.user_id)) leavesByUser.set(row.user_id, []);
      leavesByUser.get(row.user_id).push(...parsed);
    }
  }

  const holidaysByDate = new Map(
    db.prepare('SELECT * FROM holidays WHERE date >= ? AND date <= ?').all(from, to).map(h => [h.date, h]),
  );

  const rules = db.prepare('SELECT * FROM schedule_rules WHERE active = 1 ORDER BY created_at DESC').all().map(r => ({
    ...r,
    weekdays: JSON.parse(r.weekdays_json),
    segments: JSON.parse(r.segments_json),
  }));

  return {
    locationsById,
    hoursHistory: loadRewardHours(db),
    campusHistory: loadCampusHistory(db, userIds),
    groupsById,
    workstationsByUser,
    bookingsByUserDate,
    coursesByUser,
    examCoursesByUser,
    examPeriodByUser,
    holidaysByDate,
    rules,
    overridesByKey,
    leavesByUser,
  };
}

function formatDeskLabel(ws, location, isBooked = false) {
  if (!ws) return '';
  const code = formatPrefixedSeatCode(location?.seat_prefix, ws.code);
  const base = [code, ws.building_room].filter(Boolean).join(' · ');
  return isBooked ? `${base}（临时）` : base;
}

function resolveSegmentLocation(seg, userWorkstations, dayBookings, locationsById) {
  const spansBoth = seg.start < '13:00' && seg.end > '13:00';
  const period = seg.start < '13:00' ? 'am' : 'pm';
  const matchingBooking = spansBoth
    ? ((dayBookings || []).find(b => b.period === 'full') || (dayBookings || []).find(b => b.period === 'am' || b.period === 'pm') || null)
    : ((dayBookings || []).find(b => b.period === period || b.period === 'full') || null);

  let locationId = seg.locationId || null;
  let workstation = null;
  let usedBooking = false;

  if (seg.locationMode === 'primary_workstation' || !locationId) {
    if (matchingBooking && locationsById.has(matchingBooking.location_id) && !locationsById.get(matchingBooking.location_id).archived) {
      workstation = matchingBooking;
      locationId = matchingBooking.location_id;
      usedBooking = true;
    } else {
      workstation = userWorkstations.find(w => w.is_primary && locationsById.has(w.location_id) && !locationsById.get(w.location_id).archived)
        || userWorkstations.find(w => locationsById.has(w.location_id) && !locationsById.get(w.location_id).archived)
        || null;
      locationId = workstation?.location_id || null;
    }
  } else {
    if (matchingBooking && matchingBooking.location_id === locationId) {
      workstation = matchingBooking;
      usedBooking = true;
    } else {
      workstation = userWorkstations.find(w => w.location_id === locationId) || null;
    }
  }

  const location = locationId ? locationsById.get(locationId) || null : null;
  return {
    start: seg.start,
    end: seg.end,
    locationMode: seg.locationMode || 'fixed',
    locationId: location?.id || null,
    locationName: location?.name || '未绑定主工位',
    locationShortName: location?.short_name || location?.name || '未绑工位',
    locationColor: location?.color || '#646a73',
    locationRadius: location?.radius || 0,
    locationAddress: location?.address || '',
    indoorTolerant: Boolean(location?.indoor_tolerant),
    eggUnitRmb: Number(location?.egg_unit_rmb ?? 50),
    workstationId: workstation?.workstation_id || null,
    workstationLabel: formatDeskLabel(workstation, location, usedBooking),
    missingLocation: !location,
  };
}

function findLeaveForNode(leaves, date, hhmm) {
  if (!leaves || leaves.length === 0) return null;
  const ts = shanghaiTimestampMs(date, hhmm);
  return leaves.find(l => l.startMs <= ts && ts <= l.endMs) || null;
}

export function isUserInExamWeek(userId, date, ctx) {
  const personal = ctx?.examPeriodByUser?.get(userId);
  if (personal && personal.startDate && personal.endDate && date >= personal.startDate && date <= personal.endDate) {
    return true;
  }
  return false;
}

export function getEffectiveDayCourses(userId, date, ctx) {
  if (isUserInExamWeek(userId, date, ctx)) {
    const exams = (ctx?.examCoursesByUser?.get(userId) || []).filter(c => c.exam_date === date);
    return exams.map(c => {
      const slot = IMU_CLASS_SLOTS.find(s => s.index === c.slot_index);
      return {
        slotIndex: c.slot_index,
        slotLabel: slot?.label || '',
        period: slot?.period || (c.slot_index <= 2 ? 'am' : 'pm'),
        start: slot?.start || '',
        end: slot?.end || '',
        courseName: c.course_name.startsWith('[考试]') ? c.course_name : `[考试] ${c.course_name}`,
        classroom: c.classroom || '',
        isExam: true,
      };
    });
  }
  const regular = ctx?.coursesByUser?.get(userId) || [];
  return regular
    .filter(c => courseAppliesOnDate(c, date))
    .map(c => {
      const slot = IMU_CLASS_SLOTS.find(s => s.index === c.slot_index);
      return {
        slotIndex: c.slot_index,
        slotLabel: slot?.label || '',
        period: slot?.period || (c.slot_index <= 2 ? 'am' : 'pm'),
        start: slot?.start || '',
        end: slot?.end || '',
        courseName: c.course_name,
        classroom: c.classroom || '',
        isExam: false,
      };
    });
}

function findOverlappingCourses(dayCourses, segStart, segEnd) {
  if (!dayCourses || dayCourses.length === 0) return [];
  const segStartMin = timeToMinutes(segStart);
  const segEndMin = timeToMinutes(segEnd);
  const matches = [];
  for (const c of dayCourses) {
    if (!c.start || !c.end) continue;
    const cStart = timeToMinutes(c.start);
    const cEnd = timeToMinutes(c.end);
    if (cStart < segEndMin && cEnd > segStartMin) {
      matches.push({
        slotIndex: c.slotIndex,
        slotLabel: c.slotLabel,
        start: c.start,
        end: c.end,
        courseName: c.courseName,
        classroom: c.classroom || '',
        isExam: Boolean(c.isExam),
      });
    }
  }
  return matches;
}

export function isTeacherGroupName(name) {
  // 仅精确匹配专用教师组名称，不再误伤“张老师课题组”等学生分组
  return /^(?:教师|教职工)(?:组|团队)?$/.test(String(name || '').trim());
}

export function isEffectivelyExempt(user, groupsById = null) {
  if (!user) return false;
  if (user.exempt_attendance) return true;
  if (user.member_type === 'teacher' || user.role === 'org_admin') return true;
  const grp = user.group_id && groupsById ? groupsById.get(user.group_id) : null;
  if (grp && isTeacherGroupName(grp.name)) return true;
  return false;
}

export function resolveUserDaySchedule(user, date, ctx) {
  if (isEffectivelyExempt(user, ctx?.groupsById)) {
    const reason = user.exempt_reason || '教师/管理员免签';
    return {
      userId: user.id,
      date,
      source: 'exempt',
      sourceLabel: reason,
      ruleId: null,
      overrideId: null,
      isRestDay: false,
      exempt: true,
      note: reason,
      segments: [],
    };
  }

  const userWs = ctx.workstationsByUser.get(user.id) || [];
  const dayBookings = ctx.bookingsByUserDate.get(`${user.id}:${date}`) || [];
  const leaves = ctx.leavesByUser.get(user.id) || [];
  const dayCourses = getEffectiveDayCourses(user.id, date, ctx);
  const group = user.group_id ? ctx.groupsById.get(user.group_id) : null;
  const classExemptMode = group?.class_exempt_mode || 'any_overlap';

  const enrichSegments = rawSegs => rawSegs.map((seg, index) => {
    const resolved = seg.locationMode === 'campus'
      ? resolveCampusSegment(seg, user.id, date, ctx, resolveSegmentLocation)
      : resolveSegmentLocation(seg, userWs, dayBookings, ctx.locationsById);
    const inLeave = findLeaveForNode(leaves, date, resolved.start);
    const outLeave = findLeaveForNode(leaves, date, resolved.end);
    const overlappingCourses = findOverlappingCourses(dayCourses, resolved.start, resolved.end);

    const exemptByClass = classExemptMode === 'any_overlap'
      ? overlappingCourses.length > 0
      : classExemptMode === 'full_overlap'
        ? overlappingCourses.length >= 2
        : false;

    const activeCampusLocs = resolved.campusArea
      ? seg.locationIds.map(id => ctx.locationsById.get(id)).filter(loc => loc && !loc.archived)
      : [];
    return {
      ...resolved,
      correctionAreas: resolved.campusArea ? activeCampusLocs.map(loc => ({ id: loc.id, name: loc.name })) : undefined,
      fullHours: fullHoursFor(ctx.hoursHistory, resolved.campusArea ? activeCampusLocs[0]?.id : resolved.locationId, date),
      segmentIndex: index,
      inOnLeave: Boolean(inLeave),
      inLeaveId: inLeave?.approvalId || null,
      outOnLeave: Boolean(outLeave),
      outLeaveId: outLeave?.approvalId || null,
      courses: overlappingCourses,
      inClassExempt: exemptByClass,
    };
  });

  const override = ctx.overridesByKey.get(`${user.id}:${date}`);
  if (override) {
    if (override.is_rest_day) {
      return {
        userId: user.id,
        date,
        source: 'override_rest',
        sourceLabel: override.note || '单日休假/不排班',
        ruleId: null,
        overrideId: override.id,
        isRestDay: true,
        exempt: false,
        note: override.note || '',
        segments: [],
      };
    }
    return {
      userId: user.id,
      date,
      source: 'override',
      sourceLabel: override.note || '单日调班',
      ruleId: null,
      overrideId: override.id,
      isRestDay: false,
      exempt: false,
      note: override.note || '',
      segments: enrichSegments(override.segments),
    };
  }

  const holiday = ctx.holidaysByDate.get(date);
  if (holiday?.kind === 'holiday') {
    return {
      userId: user.id,
      date,
      source: 'holiday',
      sourceLabel: holiday.name || '节假日',
      ruleId: null,
      overrideId: null,
      isRestDay: true,
      exempt: false,
      note: holiday.name || '',
      segments: [],
    };
  }

  const weekday = holiday?.kind === 'workday' ? 1 : isoWeekday(date);
  const matchesRule = (r, targetWeekday = weekday) => {
    if (!r.weekdays.includes(targetWeekday)) return false;
    if (r.effective_from && date < r.effective_from) return false;
    if (r.effective_to && date > r.effective_to) return false;
    return true;
  };
  const matchesAnyWorkdayRule = r => {
    if (!r.weekdays.some(d => d >= 1 && d <= 5)) return false;
    if (r.effective_from && date < r.effective_from) return false;
    if (r.effective_to && date > r.effective_to) return false;
    return true;
  };

  let rule = ctx.rules.find(r => r.scope_type === 'user' && r.scope_id === user.id && matchesRule(r))
    || (user.group_id ? ctx.rules.find(r => r.scope_type === 'group' && r.scope_id === user.group_id && matchesRule(r)) : null);
  if (!rule && holiday?.kind === 'workday') {
    rule = ctx.rules.find(r => r.scope_type === 'user' && r.scope_id === user.id && matchesAnyWorkdayRule(r))
      || (user.group_id ? ctx.rules.find(r => r.scope_type === 'group' && r.scope_id === user.group_id && matchesAnyWorkdayRule(r)) : null);
  }

  if (!rule) {
    return {
      userId: user.id,
      date,
      source: 'none',
      sourceLabel: '未排班',
      ruleId: null,
      overrideId: null,
      isRestDay: true,
      exempt: false,
      note: '',
      segments: [],
    };
  }

  return {
    userId: user.id,
    date,
    source: rule.scope_type === 'user' ? 'user_rule' : 'group_rule',
    sourceLabel: rule.name,
    ruleId: rule.id,
    overrideId: null,
    isRestDay: false,
    exempt: false,
    note: '',
    segments: enrichSegments(rule.segments),
  };
}

export function resolveScheduleMatrix(db, users, from, to) {
  const dates = enumerateDates(from, to);
  const ctx = loadScheduleContext(db, users.map(u => u.id), from, to);
  const rows = users.map(user => ({
    userId: user.id,
    days: dates.map(date => resolveUserDaySchedule(user, date, ctx)),
  }));
  return { from, to, dates, rows };
}

export function upsertScheduleOverrides(db, input) {
  const validated = validateOverrideInput(input, db);
  const now = new Date().toISOString();
  const stmt = db.prepare(`
    INSERT INTO schedule_overrides(id, user_id, date, is_rest_day, segments_json, note, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(user_id, date) DO UPDATE SET
      is_rest_day = excluded.is_rest_day,
      segments_json = excluded.segments_json,
      note = excluded.note,
      updated_at = excluded.updated_at
  `);
  let count = 0;
  withTransaction(db, () => {
    for (const userId of validated.userIds) {
      for (const date of validated.dates) {
        stmt.run(randomUUID(), userId, date, validated.isRestDay ? 1 : 0, JSON.stringify(validated.segments), validated.note, now, now);
        count++;
      }
    }
  });
  return { count, dates: validated.dates };
}
