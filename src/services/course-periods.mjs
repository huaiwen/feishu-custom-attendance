// One read-only view of effective lessons for attendance, seat availability and calendar sync.
import { IMU_CLASS_SLOTS } from '../db/index.mjs';
import { isoWeekday } from './geo.mjs';

export function isoWeekNumber(isoDate) {
  const d = new Date(`${isoDate}T00:00:00.000Z`);
  const dayNum = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  return Math.ceil((((d - yearStart) / 86400000) + 1) / 7);
}

export function courseAppliesOnDate(course, isoDate) {
  if (course.weekday !== isoWeekday(isoDate)) return false;
  const weekNum = course.semesterStart
    ? 1 + Math.floor((Date.parse(isoDate) - Date.parse(course.semesterStart)) / 604800000)
    : isoWeekNumber(isoDate);
  if (course.semesterStart && (weekNum < course.startWeek || weekNum > course.endWeek)) return false;
  if (course.week_parity === 'all' || !course.week_parity) return true;
  return course.week_parity === 'odd' ? weekNum % 2 === 1 : weekNum % 2 === 0;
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

export function loadCourseContext(db, userIds, from, to) {
  const coursesByUser = new Map();
  const examCoursesByUser = new Map();
  const examPeriodByUser = new Map();
  if (userIds.length) {
    const placeholders = userIds.map(() => '?').join(',');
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
  }
  return { coursesByUser, examCoursesByUser, examPeriodByUser };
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
