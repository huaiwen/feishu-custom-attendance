import { assert } from './errors.mjs';

export function resolveSession(db, openId, config, { previewRole = '' } = {}) {
  const isDemo = config.mode === 'demo';
  const user = isDemo
    ? (openId ? db.prepare('SELECT * FROM users WHERE open_id = ?').get(openId) : db.prepare("SELECT * FROM users WHERE role = 'org_admin' AND active = 1 LIMIT 1").get())
      || db.prepare('SELECT * FROM users WHERE active = 1 LIMIT 1').get()
    : (openId ? db.prepare('SELECT * FROM users WHERE open_id = ?').get(openId) : null);

  if (!isDemo) {
    if (!openId) return null;
    const isBootstrapAdmin = config.adminOpenIds.includes(openId);
    if (user && (!user.active || user.feishu_status !== 'active')) {
      if (!isBootstrapAdmin || user.feishu_status === 'resigned' || user.feishu_status === 'exited') return null;
    }
    if (!user && !isBootstrapAdmin) return null;
  }

  const managedRows = user
    ? db.prepare('SELECT group_id FROM group_admins WHERE user_id = ?').all(user.id)
    : [];
  const managedGroupIds = managedRows.map(r => r.group_id);
  const isBootstrapAdmin = Boolean(openId && config.adminOpenIds.includes(openId));
  let actualRole = 'user';
  // 教师与组织管理员融合：teacher 身份直接归入组织管理员角色，不再以分组名正则隐式提权
  if ((isDemo && !openId) || isBootstrapAdmin || user?.role === 'org_admin' || user?.member_type === 'teacher') {
    actualRole = 'org_admin';
  } else if (managedGroupIds.length > 0) {
    actualRole = 'group_admin';
  }
  // 地点管理员以 location_admins 表为准，允许普通成员作为纯地点管理员独立存在
  const managedLocRows = user
    ? db.prepare(`
        SELECT la.location_id
        FROM location_admins la
        JOIN locations l ON l.id = la.location_id AND l.archived = 0
        WHERE la.user_id = ?
      `).all(user.id)
    : [];
  const managedLocationIds = managedLocRows.map(r => r.location_id);
  const isTeacher = actualRole === 'org_admin';

  const base = {
    openId: openId || user?.open_id || 'demo',
    userId: user?.id || null,
    name: user?.name || '组织管理员',
    avatarUrl: user?.avatar_url || '',
    role: actualRole,
    actualRole,
    isTeacher,
    managedGroupIds,
    managedLocationIds,
    groupId: user?.group_id || null,
    isBootstrapAdmin,
    previewing: false,
  };

  if (previewRole) {
    assert(actualRole === 'org_admin', '角色预览仅供组织管理员查看', 403);
    if (previewRole === 'user') {
      return { ...base, role: 'user', isTeacher: false, managedGroupIds: [], managedLocationIds: [], previewing: true };
    }
    if (previewRole.startsWith('group:')) {
      const gid = previewRole.slice(6);
      const exists = db.prepare('SELECT id, name FROM attendance_groups WHERE id = ?').get(gid);
      assert(Boolean(exists), '请选择有效的预览分组', 400);
      return {
        ...base,
        role: 'group_admin',
        isTeacher: false,
        managedGroupIds: [gid],
        managedLocationIds: [],
        previewing: true,
      };
    }
    if (previewRole.startsWith('loc:')) {
      const lid = previewRole.slice(4);
      const exists = db.prepare('SELECT id FROM locations WHERE id = ? AND archived = 0').get(lid);
      assert(Boolean(exists), '请选择有效的预览地点', 400);
      return {
        ...base,
        role: 'user',
        isTeacher: false,
        managedGroupIds: [],
        managedLocationIds: [lid],
        previewing: true,
      };
    }
    assert(false, '无效的角色预览参数', 400);
  }

  return base;
}

export function isOrgAdmin(session) {
  return session?.role === 'org_admin';
}

export function isTeacherApprover(session) {
  return Boolean(session && (session.role === 'org_admin' || session.isTeacher));
}

export function isManager(session) {
  return session?.role === 'org_admin' || session?.role === 'group_admin';
}

export function isLocationAdmin(session) {
  return session?.role === 'org_admin' || Boolean(session?.managedLocationIds?.length);
}

export function managesGroup(session, groupId) {
  if (!session) return false;
  if (session.role === 'org_admin') return true;
  return Boolean(groupId && session.managedGroupIds.includes(groupId));
}

export function managesLocation(session, locationId) {
  if (!session) return false;
  if (session.role === 'org_admin') return true;
  return Boolean(locationId && session.managedLocationIds?.includes(locationId));
}

export function canViewUser(session, targetUser) {
  if (!session || !targetUser) return false;
  if (session.role === 'org_admin') return true;
  if (targetUser.id === session.userId) return true;
  return Boolean(targetUser.group_id && session.managedGroupIds.includes(targetUser.group_id));
}

export function requireAuth(session) {
  assert(Boolean(session), '请先使用飞书登录', 401);
}

export function requireOrgAdmin(session) {
  requireAuth(session);
  assert(session.role === 'org_admin', '此操作需要组织管理员权限', 403);
}

export function requireManager(session) {
  requireAuth(session);
  assert(isManager(session), '此操作需要分组负责人或组织管理员权限', 403);
}

export function requireLocationAdmin(session) {
  requireAuth(session);
  assert(isLocationAdmin(session), '此操作需要相应的地点管理权限', 403);
}

export function requireManagesGroup(db, session, groupId) {
  requireManager(session);
  const group = db.prepare('SELECT id FROM attendance_groups WHERE id = ?').get(groupId);
  assert(Boolean(group), '请选择有效的管理分组', 400);
  assert(managesGroup(session, groupId), '只能管理自己负责的分组', 403);
}

export function requireManagesLocation(db, session, locationId) {
  requireLocationAdmin(session);
  const loc = db.prepare('SELECT id FROM locations WHERE id = ? AND archived = 0').get(locationId);
  assert(Boolean(loc), '请选择有效的工作地点', 400);
  assert(managesLocation(session, locationId), '只能管理自己负责的工作地点', 403);
}
