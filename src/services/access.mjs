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
      if (!isBootstrapAdmin) return null;
    }
    if (!user && !isBootstrapAdmin) return null;
  }

  const managedRows = user
    ? db.prepare('SELECT group_id FROM group_admins WHERE user_id = ?').all(user.id)
    : [];
  const managedGroupIds = managedRows.map(r => r.group_id);
  const isBootstrapAdmin = Boolean(openId && config.adminOpenIds.includes(openId));
  let actualRole = 'user';
  if (isDemo || isBootstrapAdmin || user?.role === 'org_admin') {
    actualRole = 'org_admin';
  } else if (managedGroupIds.length > 0 || user?.role === 'group_admin') {
    actualRole = 'group_admin';
  }

  const base = {
    openId: openId || user?.open_id || 'demo',
    userId: user?.id || null,
    name: user?.name || '组织管理员',
    avatarUrl: user?.avatar_url || '',
    role: actualRole,
    actualRole,
    managedGroupIds,
    groupId: user?.group_id || null,
    isBootstrapAdmin,
    previewing: false,
  };

  if (previewRole) {
    assert(actualRole === 'org_admin', '角色预览仅供组织管理员查看', 403);
    if (previewRole === 'user') {
      return { ...base, role: 'user', managedGroupIds: [], previewing: true };
    }
    if (previewRole.startsWith('group:')) {
      const gid = previewRole.slice(6);
      const exists = db.prepare('SELECT id FROM attendance_groups WHERE id = ?').get(gid);
      assert(Boolean(exists), '请选择有效的预览考勤组', 400);
      return { ...base, role: 'group_admin', managedGroupIds: [gid], previewing: true };
    }
    assert(false, '无效的角色预览参数', 400);
  }

  return base;
}

export function isOrgAdmin(session) {
  return session?.role === 'org_admin';
}

export function isManager(session) {
  return session?.role === 'org_admin' || session?.role === 'group_admin';
}

export function managesGroup(session, groupId) {
  if (!session) return false;
  if (session.role === 'org_admin') return true;
  return Boolean(groupId && session.managedGroupIds.includes(groupId));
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
  assert(isManager(session), '此操作需要考勤组管理员或组织管理员权限', 403);
}

export function requireManagesGroup(db, session, groupId) {
  requireManager(session);
  const group = db.prepare('SELECT id FROM attendance_groups WHERE id = ?').get(groupId);
  assert(Boolean(group), '请选择有效的考勤组', 400);
  assert(managesGroup(session, groupId), '只能管理自己负责的考勤组', 403);
}
