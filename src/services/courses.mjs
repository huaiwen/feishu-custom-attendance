import { randomUUID } from 'node:crypto';
import { IMU_CLASS_SLOTS, getMeta, setMeta, withTransaction, writeAuditLog } from '../db/index.mjs';
import { assert, assertObject, cleanText } from './errors.mjs';
import { validDate, isoWeekday } from './geo.mjs';
import { isOrgAdmin, isTeacherApprover, managesGroup } from './access.mjs';

// 2026 fall term. IMU Academic Affairs, https://uaa.imu.edu.cn/info/1032/2863.htm
// A default for the editor only. Never infer exam dates or change a saved course.
export function getAcademicCalendar(db) {
  return getMeta(db, 'academic_calendar', { semesterStart: '2026-08-31', weekCount: 20 });
}

export function saveAcademicCalendar(db, actor, input) {
  assertObject(input);
  assert(isTeacherApprover(actor), '仅教师或组织管理员可设置学期', 403);
  const { semesterStart, weekCount } = input;
  assert(validDate(semesterStart) && isoWeekday(semesterStart) === 1, '第 1 周须从周一开始');
  assert(Number.isInteger(weekCount) && weekCount >= 1 && weekCount <= 52, '学期周数须为 1 至 52 的整数');
  const next = { semesterStart, weekCount };
  return withTransaction(db, () => {
    assert(input.examWeek === undefined, '考试周请由本人在周课表中设置');
    setMeta(db, 'academic_calendar', next);
    writeAuditLog(db, { actorId: actor.userId, actorName: actor.name, action: 'academic_calendar.update',
      targetType: 'config', summary: `学期从 ${semesterStart} 开始，共 ${weekCount} 周`, detail: next });
    return next;
  });
}

export function validateRegularCourses(courses, calendar) {
  assert(Array.isArray(courses) && courses.length <= 28 * 52, '课表条目超出限制');
  const occupied = new Map();
  return courses.map(c => {
    assertObject(c);
    const weekday = Number(c.weekday);
    const slotIndex = Number(c.slotIndex);
    assert(Number.isInteger(weekday) && weekday >= 1 && weekday <= 7, '星期须为 1 至 7');
    assert(Number.isInteger(slotIndex) && slotIndex >= 1 && slotIndex <= 4, '课节须为 1 至 4 大节');
    const key = `${weekday}:${slotIndex}`;
    const courseName = cleanText(c.courseName, '课程名称', 80, true);
    const classroom = cleanText(c.classroom, '上课地点', 80);
    const weekParity = c.weekParity ?? 'all';
    assert(['all', 'odd', 'even'].includes(weekParity), '请选择每周、单周或双周');
    const note = cleanText(c.note, '备注', 120);
    const item = { weekday, slotIndex, courseName, classroom, weekParity, note };
    const used = occupied.get(key) || new Set();
    occupied.set(key, used);
    if (c.startWeek == null && c.endWeek == null && c.semesterStart == null) {
      // Preserve pre-calendar courses, including their ISO week parity.
      assert(used.size === 0, '同一星期同一课节不能重复设置');
      used.add('*');
      return item;
    }
    const { startWeek, endWeek } = c;
    const semesterStart = c.semesterStart ?? calendar?.semesterStart;
    assert(validDate(semesterStart) && isoWeekday(semesterStart) === 1, '第 1 周须从周一开始');
    assert(Number.isInteger(startWeek) && Number.isInteger(endWeek) && startWeek >= 1 &&
      startWeek <= endWeek && endWeek <= (calendar?.weekCount ?? 52), '课程起止周须在学期内，结束周不能早于开始周');
    if (calendar) assert(semesterStart === calendar.semesterStart, '学期设置已变更，请刷新后核对课表', 409);
    let count = 0;
    for (let week = startWeek; week <= endWeek; week++) {
      if (weekParity !== 'all' && (week % 2 === 1) !== (weekParity === 'odd')) continue;
      assert(!used.has('*') && !used.has(week), `第 ${week} 周同一课节已有课程，请调整周次`);
      used.add(week);
      count++;
    }
    assert(count > 0, '所选周次与单双周不匹配');
    return { ...item, semesterStart, startWeek, endWeek };
  });
}

export function validateExamSchedule({ examStartDate, examEndDate, courses }) {
  const start = cleanText(examStartDate, '考试周开始日期', 20, true);
  const end = cleanText(examEndDate, '考试周结束日期', 20, true);
  assert(validDate(start) && validDate(end), '考试周起止日期格式须为 YYYY-MM-DD');
  assert(start <= end, '考试周结束日期不能早于开始日期');
  assert(Date.parse(end) - Date.parse(start) < 28 * 86400000, '个人考试周跨度最多支持 28 天');

  assert(Array.isArray(courses) && courses.length <= 112, '考试周课表时段数量超出限制');
  const seen = new Set();
  const cleaned = courses.map(c => {
    assertObject(c);
    const examDate = cleanText(c.examDate, '考试日期', 20, true);
    assert(validDate(examDate), '考试日期格式须为 YYYY-MM-DD');
    assert(examDate >= start && examDate <= end, `考试日期 ${examDate} 超出设定的考试周区间（${start} 至 ${end}）`);
    const slotIndex = Number(c.slotIndex);
    assert(Number.isInteger(slotIndex) && slotIndex >= 1 && slotIndex <= 4, '考试节次须为 1 至 4 大节');
    const key = `${examDate}:${slotIndex}`;
    assert(!seen.has(key), '同一日期同一节次不能重复设置考试');
    seen.add(key);
    const courseName = cleanText(c.courseName, '考试科目', 80, true);
    const classroom = cleanText(c.classroom, '考场地点', 80);
    const note = cleanText(c.note, '备注', 120);
    return { examDate, slotIndex, courseName, classroom, note };
  });

  return { examStartDate: start, examEndDate: end, courses: cleaned };
}

// Keep the existing unique seat in user_courses for each weekday and slot.
// Week ranges and non-overlapping series share the slot's lifetime and transaction.
export function readRegularCourseRows(db, userIds) {
  if (!userIds.length) return [];
  const rows = db.prepare(`
    SELECT c.*, m.value AS plan FROM user_courses c
    LEFT JOIN kv_meta m ON m.key = 'course_weeks:' || c.id
    WHERE c.user_id IN (${userIds.map(() => '?').join(',')}) ORDER BY c.weekday, c.slot_index
  `).all(...userIds);
  return rows.flatMap(({ plan, ...row }) => {
    if (!plan) return [row];
    const { semesterStart, startWeek, endWeek, others } = JSON.parse(plan);
    return [{ ...row, semesterStart, startWeek, endWeek }, ...others.map((c, index) => ({
      ...row, id: `${row.id}:${index + 1}`, course_name: c.courseName, classroom: c.classroom,
      week_parity: c.weekParity, note: c.note, semesterStart: c.semesterStart, startWeek: c.startWeek, endWeek: c.endWeek,
    }))];
  });
}

export function getUserRegularCourses(db, userId) {
  return readRegularCourseRows(db, [userId]).map(r => ({
    id: r.id, userId: r.user_id, weekday: r.weekday, slotIndex: r.slot_index, courseName: r.course_name,
    classroom: r.classroom, weekParity: r.week_parity, note: r.note,
    ...(r.semesterStart && { semesterStart: r.semesterStart, startWeek: r.startWeek, endWeek: r.endWeek }),
  }));
}

export function getUserExamCourses(db, userId) {
  return db.prepare(`
    SELECT * FROM user_exam_courses WHERE user_id = ? ORDER BY exam_date ASC, slot_index ASC
  `).all(userId).map(r => ({
    id: r.id,
    userId: r.user_id,
    examDate: r.exam_date,
    slotIndex: r.slot_index,
    courseName: r.course_name,
    classroom: r.classroom,
    note: r.note,
  }));
}

export function getCourseLock(db, userId, kind) {
  const row = db.prepare('SELECT * FROM user_course_locks WHERE user_id = ? AND kind = ?').get(userId, kind);
  if (!row) {
    return {
      userId,
      kind,
      locked: false,
      lockedAt: null,
      examStartDate: '',
      examEndDate: '',
    };
  }
  return {
    userId: row.user_id,
    kind: row.kind,
    locked: Boolean(row.locked),
    lockedAt: row.locked_at || null,
    examStartDate: row.exam_start_date || '',
    examEndDate: row.exam_end_date || '',
  };
}

export function canReviewCourseChange(session, reqKind, applicantUser) {
  if (!session || !applicantUser) return false;
  if (reqKind === 'regular') {
    if (!isTeacherApprover(session)) return false;
    // Allow org_admin to review any; non-org_admin teacher cannot self-approve
    return isOrgAdmin(session) || applicantUser.id !== session.userId;
  }
  if (reqKind === 'exam') {
    if (isOrgAdmin(session)) return true;
    if (isTeacherApprover(session) && applicantUser.id !== session.userId) return true;
    return applicantUser.id !== session.userId && managesGroup(session, applicantUser.group_id);
  }
  return false;
}

export function formatCourseChangeRequest(row, session = null) {
  let payload = {};
  let prevSnapshot = {};
  try { payload = JSON.parse(row.payload_json || '{}'); } catch { payload = {}; }
  try { prevSnapshot = JSON.parse(row.prev_snapshot_json || '{}'); } catch { prevSnapshot = {}; }

  const applicantStub = { id: row.user_id, group_id: row.group_id || '' };
  return {
    id: row.id,
    userId: row.user_id,
    userName: row.user_name || '',
    employeeNo: row.employee_no || '',
    groupId: row.group_id || '',
    groupName: row.group_name || '',
    kind: row.kind,
    approverScope: row.approver_scope,
    approverLabel: row.kind === 'regular' ? '教师组审批' : '组长审批',
    status: row.status,
    reason: row.reason || '',
    payload,
    prevSnapshot,
    reviewerId: row.reviewer_id || null,
    reviewerName: row.reviewer_name || '',
    reviewNote: row.review_note || '',
    reviewedAt: row.reviewed_at || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    canReview: session ? (row.status === 'pending' && canReviewCourseChange(session, row.kind, applicantStub)) : false,
    canCancel: session ? (row.status === 'pending' && row.user_id === session.userId) : false,
  };
}

export function getUserCourseBundle(db, userId, session = null) {
  const regularLock = getCourseLock(db, userId, 'regular');
  const examLock = getCourseLock(db, userId, 'exam');
  const regularCourses = getUserRegularCourses(db, userId);

  const pendingRows = db.prepare(`
    SELECT r.*, u.name AS user_name, u.employee_no, u.group_id, g.name AS group_name, rev.name AS reviewer_name
    FROM course_change_requests r
    JOIN users u ON u.id = r.user_id
    LEFT JOIN attendance_groups g ON g.id = u.group_id
    LEFT JOIN users rev ON rev.id = r.reviewer_id
    WHERE r.user_id = ? AND r.status = 'pending'
    ORDER BY r.created_at DESC
  `).all(userId);

  const regularPending = pendingRows.find(r => r.kind === 'regular');
  const examPending = pendingRows.find(r => r.kind === 'exam');

  return {
    slots: IMU_CLASS_SLOTS,
    calendar: getAcademicCalendar(db),
    courses: regularCourses,
    regular: {
      courses: regularCourses,
      locked: regularLock.locked,
      lockedAt: regularLock.lockedAt,
      pendingRequest: regularPending ? formatCourseChangeRequest(regularPending, session) : null,
    },
    exam: {
      courses: getUserExamCourses(db, userId),
      locked: examLock.locked,
      lockedAt: examLock.lockedAt,
      examStartDate: examLock.examStartDate || '',
      examEndDate: examLock.examEndDate || '',
      pendingRequest: examPending ? formatCourseChangeRequest(examPending, session) : null,
    },
  };
}

export function replaceRegularRows(db, userId, cleaned, now) {
  db.prepare("DELETE FROM kv_meta WHERE key IN (SELECT 'course_weeks:' || id FROM user_courses WHERE user_id = ?)").run(userId);
  db.prepare('DELETE FROM user_courses WHERE user_id = ?').run(userId);
  const stmt = db.prepare(`
    INSERT INTO user_courses(id, user_id, weekday, slot_index, course_name, classroom, week_parity, note, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const slots = new Map();
  for (const course of cleaned) {
    const key = `${course.weekday}:${course.slotIndex}`;
    if (!slots.has(key)) slots.set(key, []);
    slots.get(key).push(course);
  }
  for (const [c, ...others] of slots.values()) {
    const id = randomUUID();
    stmt.run(id, userId, c.weekday, c.slotIndex, c.courseName, c.classroom, c.weekParity, c.note, now, now);
    if (c.semesterStart) setMeta(db, 'course_weeks:' + id, {
      semesterStart: c.semesterStart, startWeek: c.startWeek, endWeek: c.endWeek, others,
    });
  }
}

function writeRegularCoursesTx(db, userId, cleaned, now) {
  replaceRegularRows(db, userId, cleaned, now);
  db.prepare(`
    INSERT INTO user_course_locks(user_id, kind, locked, locked_at, exam_start_date, exam_end_date, updated_at)
    VALUES (?, 'regular', 1, ?, '', '', ?)
    ON CONFLICT(user_id, kind) DO UPDATE SET
      locked = 1,
      locked_at = COALESCE(user_course_locks.locked_at, excluded.locked_at),
      updated_at = excluded.updated_at
  `).run(userId, now, now);
}

function writeExamCoursesTx(db, userId, { examStartDate, examEndDate, courses }, now) {
  db.prepare('DELETE FROM user_exam_courses WHERE user_id = ?').run(userId);
  const stmt = db.prepare(`
    INSERT INTO user_exam_courses(id, user_id, exam_date, slot_index, course_name, classroom, note, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const c of courses) {
    stmt.run(randomUUID(), userId, c.examDate, c.slotIndex, c.courseName, c.classroom, c.note, now, now);
  }
  db.prepare(`
    INSERT INTO user_course_locks(user_id, kind, locked, locked_at, exam_start_date, exam_end_date, updated_at)
    VALUES (?, 'exam', 1, ?, ?, ?, ?)
    ON CONFLICT(user_id, kind) DO UPDATE SET
      locked = 1,
      locked_at = COALESCE(user_course_locks.locked_at, excluded.locked_at),
      exam_start_date = excluded.exam_start_date,
      exam_end_date = excluded.exam_end_date,
      updated_at = excluded.updated_at
  `).run(userId, now, examStartDate, examEndDate, now);
}

export function saveUserRegularCourses(db, actor, userId, courses, { forceDirect = false } = {}) {
  const user = db.prepare('SELECT * FROM users WHERE id = ? AND active = 1').get(userId);
  assert(Boolean(user), '成员不存在', 404);
  const cleaned = validateRegularCourses(courses, getAcademicCalendar(db));

  const lock = getCourseLock(db, userId, 'regular');
  if (lock.locked && !forceDirect) {
    assert(false, '常规课表仅可直接设置一次，当前已锁定；如需修改请提交申请由教师组审批', 409);
  }

  const now = new Date().toISOString();
  return withTransaction(db, () => {
    writeRegularCoursesTx(db, userId, cleaned, now);
    writeAuditLog(db, {
      actorId: actor?.userId || null,
      actorName: actor?.name || '系统',
      action: lock.locked ? 'user.courses.admin_override' : 'user.courses.initial_lock',
      targetType: 'user',
      targetId: userId,
      summary: `${lock.locked ? '管理员直接更新' : '首次设置并锁定'} ${user.name} 的常规课表（${cleaned.length} 节课程）`,
    });
    return getUserRegularCourses(db, userId);
  });
}

export function saveUserExamCourses(db, actor, userId, input, { forceDirect = false } = {}) {
  assertObject(input);
  const user = db.prepare('SELECT * FROM users WHERE id = ? AND active = 1').get(userId);
  assert(Boolean(user), '成员不存在', 404);
  const validated = validateExamSchedule(input);

  const lock = getCourseLock(db, userId, 'exam');
  if (lock.locked && !forceDirect) {
    assert(false, '考试周课表仅可直接设置一次，当前已锁定；如需修改请提交申请由组长审批', 409);
  }

  const now = new Date().toISOString();
  return withTransaction(db, () => {
    writeExamCoursesTx(db, userId, validated, now);
    writeAuditLog(db, {
      actorId: actor?.userId || null,
      actorName: actor?.name || '系统',
      action: lock.locked ? 'user.exam_courses.admin_override' : 'user.exam_courses.initial_lock',
      targetType: 'user',
      targetId: userId,
      summary: `${lock.locked ? '管理员直接更新' : '首次设置并锁定'} ${user.name} 的考试周课表（${validated.examStartDate}~${validated.examEndDate}，共 ${validated.courses.length} 场考试）`,
    });
    return {
      examStartDate: validated.examStartDate,
      examEndDate: validated.examEndDate,
      courses: getUserExamCourses(db, userId),
    };
  });
}

export function unlockUserCourses(db, actor, userId, kind) {
  assert(kind === 'regular' || kind === 'exam', '课表类型须为常规课表或考试周课表');
  const user = db.prepare('SELECT * FROM users WHERE id = ? AND active = 1').get(userId);
  assert(Boolean(user), '成员不存在', 404);
  assert(
    canReviewCourseChange(actor, kind, user),
    kind === 'regular' ? '仅教师组或组织管理员可解锁常规课表' : '仅所在分组组长或教师组可解锁考试周课表',
    403,
  );

  const now = new Date().toISOString();
  withTransaction(db, () => {
    db.prepare(`
      INSERT INTO user_course_locks(user_id, kind, locked, locked_at, exam_start_date, exam_end_date, updated_at)
      VALUES (?, ?, 0, NULL, '', '', ?)
      ON CONFLICT(user_id, kind) DO UPDATE SET locked = 0, locked_at = NULL, updated_at = excluded.updated_at
    `).run(userId, kind, now);
    writeAuditLog(db, {
      actorId: actor.userId,
      actorName: actor.name,
      action: 'user.courses.unlock',
      targetType: 'user',
      targetId: userId,
      summary: `解锁 ${user.name} 的${kind === 'regular' ? '常规课表' : '考试周课表'}，允许重新设置一次`,
    });
  });
  return { ok: true };
}

export function createCourseChangeRequest(db, actor, targetUserId, input) {
  assertObject(input);
  const kind = input.kind;
  assert(kind === 'regular' || kind === 'exam', '课表类型须为常规课表（regular）或考试周课表（exam）');
  const reason = cleanText(input.reason, '修改原因', 300, true);

  const user = db.prepare('SELECT * FROM users WHERE id = ? AND active = 1').get(targetUserId);
  assert(Boolean(user), '成员不存在', 404);

  const lock = getCourseLock(db, targetUserId, kind);
  assert(lock.locked, `${kind === 'regular' ? '常规课表' : '考试周课表'}尚未首次设置锁定，请直接保存即可，无需提交修改审批`, 409);

  let payload;
  let prevSnapshot;
  if (kind === 'regular') {
    const cleaned = validateRegularCourses(input.courses || [], getAcademicCalendar(db));
    payload = { courses: cleaned };
    prevSnapshot = { courses: getUserRegularCourses(db, targetUserId) };
  } else {
    const validated = validateExamSchedule({
      examStartDate: input.examStartDate,
      examEndDate: input.examEndDate,
      courses: input.courses || [],
    });
    payload = validated;
    prevSnapshot = {
      examStartDate: lock.examStartDate,
      examEndDate: lock.examEndDate,
      courses: getUserExamCourses(db, targetUserId),
    };
  }

  const approverScope = kind === 'regular' ? 'teacher_group' : 'group_leader';
  const now = new Date().toISOString();

  return withTransaction(db, () => {
    const dup = db.prepare(`
      SELECT id FROM course_change_requests WHERE user_id = ? AND kind = ? AND status = 'pending'
    `).get(targetUserId, kind);
    assert(!dup, `已有一条待审核的${kind === 'regular' ? '常规课表' : '考试周课表'}修改申请，请等待审核或撤回后再提交`, 409);

    const id = randomUUID();
    db.prepare(`
      INSERT INTO course_change_requests(
        id, user_id, kind, approver_scope, status, reason, payload_json, prev_snapshot_json,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?)
    `).run(id, targetUserId, kind, approverScope, reason, JSON.stringify(payload), JSON.stringify(prevSnapshot), now, now);

    writeAuditLog(db, {
      actorId: actor.userId,
      actorName: actor.name,
      action: 'course_change.request',
      targetType: 'course_change_request',
      targetId: id,
      summary: `${user.name} 提交${kind === 'regular' ? '常规课表（需教师组审批）' : '考试周课表（需组长审批）'}修改申请：${reason}`,
      detail: { userId: targetUserId, kind, approverScope },
    });

    const row = db.prepare(`
      SELECT r.*, u.name AS user_name, u.employee_no, u.group_id, g.name AS group_name, rev.name AS reviewer_name
      FROM course_change_requests r
      JOIN users u ON u.id = r.user_id
      LEFT JOIN attendance_groups g ON g.id = u.group_id
      LEFT JOIN users rev ON rev.id = r.reviewer_id
      WHERE r.id = ?
    `).get(id);
    return { request: formatCourseChangeRequest(row, actor), applicant: user };
  });
}

export function listCourseChangeRequests(db, session, { status = '', kind = '', limit = 150 } = {}) {
  const where = [];
  const params = [];

  if (status) {
    where.push('r.status = ?');
    params.push(status);
  }
  if (kind === 'regular' || kind === 'exam') {
    where.push('r.kind = ?');
    params.push(kind);
  }

  if (!isTeacherApprover(session)) {
    if (session.role === 'group_admin' && session.managedGroupIds?.length > 0) {
      const ph = session.managedGroupIds.map(() => '?').join(',');
      where.push(`(r.user_id = ? OR u.group_id IN (${ph}))`);
      params.push(session.userId || '', ...session.managedGroupIds);
    } else {
      where.push('r.user_id = ?');
      params.push(session.userId || '');
    }
  }

  const sql = `
    SELECT r.*, u.name AS user_name, u.employee_no, u.group_id, g.name AS group_name, rev.name AS reviewer_name
    FROM course_change_requests r
    JOIN users u ON u.id = r.user_id
    LEFT JOIN attendance_groups g ON g.id = u.group_id
    LEFT JOIN users rev ON rev.id = r.reviewer_id
    ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
    ORDER BY CASE WHEN r.status = 'pending' THEN 0 ELSE 1 END, r.created_at DESC
    LIMIT ?
  `;
  const rows = db.prepare(sql).all(...params, limit);
  return rows.map(r => formatCourseChangeRequest(r, session));
}

export function reviewCourseChangeRequest(db, reviewer, requestId, input) {
  assertObject(input);
  const decision = input.decision;
  assert(decision === 'approved' || decision === 'rejected', '审核结论须为通过（approved）或驳回（rejected）');
  const reviewNote = cleanText(input.reviewNote, '审核意见', 300);

  return withTransaction(db, () => {
    const reqRow = db.prepare('SELECT * FROM course_change_requests WHERE id = ?').get(requestId);
    assert(Boolean(reqRow), '课表修改申请不存在', 404);
    assert(reqRow.status === 'pending', '该课表修改申请已处理', 409);

    const applicant = db.prepare('SELECT * FROM users WHERE id = ?').get(reqRow.user_id);
    assert(Boolean(applicant), '申请人不存在', 404);

    assert(
      canReviewCourseChange(reviewer, reqRow.kind, applicant),
      reqRow.kind === 'regular'
        ? '常规课表修改须由教师组成员或组织管理员审批'
        : '考试周课表修改须由所在分组组长或教师组审批（不能自己审批自己）',
      403,
    );

    const now = new Date().toISOString();
    db.prepare(`
      UPDATE course_change_requests
      SET status = ?, reviewer_id = ?, review_note = ?, reviewed_at = ?, updated_at = ?
      WHERE id = ?
    `).run(decision, reviewer.userId || null, reviewNote, now, now, requestId);

    if (decision === 'approved') {
      const payload = JSON.parse(reqRow.payload_json || '{}');
      if (reqRow.kind === 'regular') {
        const cleaned = validateRegularCourses(payload.courses || [], getAcademicCalendar(db));
        writeRegularCoursesTx(db, applicant.id, cleaned, now);
      } else {
        const validated = validateExamSchedule(payload);
        writeExamCoursesTx(db, applicant.id, validated, now);
      }
    }

    writeAuditLog(db, {
      actorId: reviewer.userId,
      actorName: reviewer.name,
      action: decision === 'approved' ? 'course_change.approve' : 'course_change.reject',
      targetType: 'course_change_request',
      targetId: requestId,
      summary: `${decision === 'approved' ? '同意' : '驳回'} ${applicant.name} 的${reqRow.kind === 'regular' ? '常规课表' : '考试周课表'}修改申请${reviewNote ? `（${reviewNote}）` : ''}`,
      detail: { userId: applicant.id, kind: reqRow.kind, decision, reviewNote },
    });

    const updated = db.prepare(`
      SELECT r.*, u.name AS user_name, u.employee_no, u.group_id, g.name AS group_name, rev.name AS reviewer_name
      FROM course_change_requests r
      JOIN users u ON u.id = r.user_id
      LEFT JOIN attendance_groups g ON g.id = u.group_id
      LEFT JOIN users rev ON rev.id = r.reviewer_id
      WHERE r.id = ?
    `).get(requestId);
    return { request: formatCourseChangeRequest(updated, reviewer), applicant };
  });
}

export function cancelCourseChangeRequest(db, actor, requestId) {
  return withTransaction(db, () => {
    const reqRow = db.prepare('SELECT * FROM course_change_requests WHERE id = ?').get(requestId);
    assert(Boolean(reqRow), '课表修改申请不存在', 404);
    assert(reqRow.user_id === actor.userId, '只能撤回本人提交的课表修改申请', 403);
    assert(reqRow.status === 'pending', '仅待审核状态的申请可以撤回', 409);

    const now = new Date().toISOString();
    db.prepare("UPDATE course_change_requests SET status = 'canceled', updated_at = ? WHERE id = ?").run(now, requestId);
    writeAuditLog(db, {
      actorId: actor.userId,
      actorName: actor.name,
      action: 'course_change.cancel',
      targetType: 'course_change_request',
      targetId: requestId,
      summary: `${actor.name} 撤回了${reqRow.kind === 'regular' ? '常规课表' : '考试周课表'}修改申请`,
    });
    return { ok: true };
  });
}
