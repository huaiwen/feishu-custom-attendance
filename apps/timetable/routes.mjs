import { assert, AppError } from '../../src/services/errors.mjs';
import { readJsonBody } from '../../src/http.mjs';
import { isOrgAdmin, isTeacherApprover, isManager, managesGroup, canViewUser } from '../../src/services/access.mjs';
import {
  getUserCourseBundle, saveAcademicCalendar,
  saveUserRegularCourses, saveUserExamCourses, unlockUserCourses,
  createCourseChangeRequest, listCourseChangeRequests,
  reviewCourseChangeRequest, cancelCourseChangeRequest,
} from './courses.mjs';

export async function courseRoutes({ db, session, url, req, json, reminders, sync }) {
  if (url.pathname === '/api/users' && req.method === 'GET') {
    const members = db.prepare(`SELECT id, name, group_id FROM users
      WHERE active=1 AND feishu_status='active' ORDER BY name`).all();
    return json(200, { users: members.filter(u => canViewUser(session, u)).map(({ id, name }) => ({ id, name })) });
  }

  const userCoursesMatch = url.pathname.match(/^\/api\/users\/([^/]+)\/courses$/);
  if (userCoursesMatch && req.method === 'GET') {
    const targetId = userCoursesMatch[1] === 'me' ? session.userId : decodeURIComponent(userCoursesMatch[1]);
    assert(Boolean(targetId), '当前账号未绑定员工档案', 404);
    const target = db.prepare('SELECT * FROM users WHERE id = ?').get(targetId);
    assert(Boolean(target), '成员不存在', 404);
    assert(target.id === session.userId || isTeacherApprover(session) || managesGroup(session, target.group_id), '无权查看该成员课表', 403);
    return json(200, getUserCourseBundle(db, targetId, session));
  }

  if (userCoursesMatch && req.method === 'PUT') {
    const targetId = userCoursesMatch[1] === 'me' ? session.userId : decodeURIComponent(userCoursesMatch[1]);
    assert(Boolean(targetId), '当前账号未绑定员工档案', 404);
    const target = db.prepare('SELECT * FROM users WHERE id = ? AND active = 1').get(targetId);
    assert(Boolean(target), '成员不存在', 404);
    assert(target.id === session.userId || isTeacherApprover(session), '仅本人或教师/管理员可保存常规课表', 403);
    const body = await readJsonBody(req);
    assert(Array.isArray(body.courses), '请提供有效的课程列表', 400);
    // Teacher / org_admin editing another member's timetable may override directly;
    // self-setup is strictly one-time locked and must go through teacher/admin approval!
    const forceDirect = isTeacherApprover(session) && (target.id !== session.userId || (isOrgAdmin(session) && body.forceDirect === true));
    saveUserRegularCourses(db, session, targetId, body.courses, { forceDirect });
    sync.enqueue(targetId);
    return json(200, getUserCourseBundle(db, targetId, session));
  }

  const userExamCoursesMatch = url.pathname.match(/^\/api\/users\/([^/]+)\/exam-courses$/);
  if (userExamCoursesMatch && req.method === 'PUT') {
    const targetId = userExamCoursesMatch[1] === 'me' ? session.userId : decodeURIComponent(userExamCoursesMatch[1]);
    assert(Boolean(targetId), '当前账号未绑定员工档案', 404);
    const target = db.prepare('SELECT * FROM users WHERE id = ? AND active = 1').get(targetId);
    assert(Boolean(target), '成员不存在', 404);
    assert(target.id === session.userId, '请由成员本人填写考试周', 403);
    const body = await readJsonBody(req);
    saveUserExamCourses(db, session, targetId, body);
    sync.enqueue(targetId);
    return json(200, getUserCourseBundle(db, targetId, session));
  }

  const userCourseUnlockMatch = url.pathname.match(/^\/api\/users\/([^/]+)\/courses\/unlock$/);
  if (userCourseUnlockMatch && req.method === 'POST') {
    const targetId = decodeURIComponent(userCourseUnlockMatch[1]);
    const body = await readJsonBody(req);
    unlockUserCourses(db, session, targetId, body.kind);
    reminders.unlocked(targetId, body.kind, session);
    return json(200, getUserCourseBundle(db, targetId, session));
  }

  if (url.pathname === '/api/academic-calendar' && req.method === 'PUT') {
    const calendar = saveAcademicCalendar(db, session, await readJsonBody(req));
    sync.enqueue();
    return json(200, { calendar });
  }

  if (url.pathname === '/api/exam-week') {
    return json(410, { error: '考试周已改为个人填写，请刷新后进入周课表。' });
  }

  if (url.pathname === '/api/course-change-requests' && req.method === 'GET') {
    const status = url.searchParams.get('status') || '';
    const kind = url.searchParams.get('kind') || '';
    return json(200, { requests: listCourseChangeRequests(db, session, { status, kind }) });
  }

  if (url.pathname === '/api/course-change-requests' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const targetId = (body.userId && (isTeacherApprover(session) || isManager(session)))
      ? String(body.userId)
      : session.userId;
    assert(Boolean(targetId), '当前账号未绑定员工档案', 403);
    const target = db.prepare('SELECT * FROM users WHERE id = ? AND active = 1').get(targetId);
    assert(Boolean(target), '成员不存在', 404);
    assert(target.id === session.userId || isTeacherApprover(session) || managesGroup(session, target.group_id), '无权为该成员提交课表修改申请', 403);
    assert(body.kind !== 'exam' || targetId === session.userId, '请由成员本人提交考试周修改申请', 403);
    const { request, applicant } = createCourseChangeRequest(db, session, targetId, body);
    reminders.submitted(request, applicant);
    return json(200, { request });
  }

  const courseReqReviewMatch = url.pathname.match(/^\/api\/course-change-requests\/([^/]+)\/review$/);
  if (courseReqReviewMatch && req.method === 'POST') {
    const reqId = decodeURIComponent(courseReqReviewMatch[1]);
    const { request, applicant } = reviewCourseChangeRequest(db, session, reqId, await readJsonBody(req));
    if (request.status === 'approved') sync.enqueue(applicant.id);
    reminders.reviewed(request, applicant, session);
    return json(200, { request });
  }

  const courseReqCancelMatch = url.pathname.match(/^\/api\/course-change-requests\/([^/]+)\/cancel$/);
  if (courseReqCancelMatch && req.method === 'POST') {
    const reqId = decodeURIComponent(courseReqCancelMatch[1]);
    return json(200, cancelCourseChangeRequest(db, session, reqId));
  }
  throw new AppError('接口不存在', 404);
}
