import { useLiveRefresh } from './useLiveRefresh';
import { labelsFor } from './terms';
import React, { useCallback, useEffect, useState } from 'react';
import {
  LayoutDashboard, MapPin, Armchair, CalendarDays, Users,
  ClipboardCheck, BarChart3, CalendarPlus, Settings, MoreHorizontal, LogOut, CheckCircle2, HelpCircle, Bell, X,
} from 'lucide-react';
import {
  api, ApiError, acquirePosition, acquireNetworkType, closeFeishuWindow, isFeishuClient,
  nativeFeishuLogin, setDemoUserHeader, setPreviewRoleHeader, formatShanghaiTime,
} from './api/client';
import type { BootstrapData } from './types';
import { CheckinPage } from './pages/CheckinPage';
import { WorkstationsPage } from './pages/WorkstationsPage';
import { DashboardPage } from './pages/DashboardPage';
import { UsersPage } from './pages/UsersPage';
import { SchedulesPage } from './pages/SchedulesPage';
import { LocationsPage } from './pages/LocationsPage';
import { CorrectionsPage } from './pages/CorrectionsPage';
import { ReportsPage } from './pages/ReportsPage';
import { WorkflowsPage } from './pages/WorkflowsPage';
import { IntegrationPage } from './pages/IntegrationPage';
import { OnboardingTour, getTourStorageKey } from './components/OnboardingTour';
import { NotificationDrawer } from './components/NotificationDrawer';
import { DeskQrDrawer } from './components/DeskQrDrawer';

type ViewKey =
  | 'dashboard' | 'checkin' | 'workstations'
  | 'schedules' | 'users' | 'locations' | 'corrections'
  | 'reports' | 'requests' | 'integration';

interface NavMeta {
  key: ViewKey;
  label: string;
  mobileLabel: string;
  icon: React.ComponentType<{ size?: number }>;
  group: 'personal' | 'manage' | 'system';
  roles: Array<'user' | 'group_admin' | 'org_admin'>;
}

const NAV_ITEMS: NavMeta[] = [
  { key: 'checkin', label: '今日签到', mobileLabel: '签到', icon: CheckCircle2, group: 'personal', roles: ['user', 'group_admin', 'org_admin'] },
  { key: 'requests', label: '请假与加班', mobileLabel: '申请', icon: CalendarPlus, group: 'personal', roles: ['user', 'group_admin', 'org_admin'] },
  { key: 'dashboard', label: '实时看板', mobileLabel: '看板', icon: LayoutDashboard, group: 'manage', roles: ['group_admin', 'org_admin'] },
  { key: 'workstations', label: '工位图', mobileLabel: '工位', icon: Armchair, group: 'manage', roles: ['group_admin', 'org_admin'] },
  { key: 'reports', label: '签到报告', mobileLabel: '报告', icon: BarChart3, group: 'manage', roles: ['user', 'group_admin', 'org_admin'] },
  { key: 'corrections', label: '补签与申诉', mobileLabel: '补签', icon: ClipboardCheck, group: 'manage', roles: ['user', 'group_admin', 'org_admin'] },
  { key: 'schedules', label: '排班管理', mobileLabel: '排班', icon: CalendarDays, group: 'manage', roles: ['user', 'group_admin', 'org_admin'] },
  { key: 'users', label: '成员与工位', mobileLabel: '成员', icon: Users, group: 'manage', roles: ['group_admin', 'org_admin'] },
  { key: 'locations', label: '基地与工位', mobileLabel: '基地', icon: MapPin, group: 'system', roles: ['org_admin'] },
  { key: 'integration', label: '飞书与提醒', mobileLabel: '设置', icon: Settings, group: 'system', roles: ['user', 'group_admin', 'org_admin'] },
];

function getAllowedViews(session: BootstrapData['session']): ViewKey[] {
  const hasLocs = (session.managedLocationIds?.length || 0) > 0;
  return NAV_ITEMS.filter(item => {
    if (item.key === 'locations') return session.role === 'org_admin' || hasLocs;
    if (item.key === 'workstations') return session.role !== 'user' || hasLocs;
    return item.roles.includes(session.role);
  }).map(n => n.key);
}

function normalizeHashView(rawHash: string): string {
  if (rawHash === 'corrections/spots') return 'corrections';
  if (rawHash === 'reports/appeal' || /^reports\/day\/\d{4}-\d{2}-\d{2}$/.test(rawHash)) return 'reports';
  return rawHash === 'records' ? 'reports' : rawHash;
}

export function App() {
  const [boot, setBoot] = useState<BootstrapData | null>(null);
  const [authError, setAuthError] = useState<{ status: number; message: string } | null>(null);
  const [loading, setLoading] = useState(true);
  const [view, setView] = useState<ViewKey>('checkin');
  const [routeHash, setRouteHash] = useState(location.hash);
  const [previewRole, setPreviewRole] = useState('');
  const [demoOpenId, setDemoOpenId] = useState('');
  const [moreOpen, setMoreOpen] = useState(false);
  const tourOrigin = React.useRef<ViewKey | null>(null);
  const bootSeqRef = React.useRef(0);
  const closeWinTimerRef = React.useRef<number | null>(null);
  const [tourOpen, setTourOpen] = useState(false);
  const [notifOpen, setNotifOpen] = useState(false);
  const [deskQrToken, setDeskQrToken] = useState<string | null>(null);
  const [checkinRefreshSeq, setCheckinRefreshSeq] = useState(0);
  const [unreadNotifs, setUnreadNotifs] = useState(0);
  const [readRevision, setReadRevision] = useState(0);
  const [toastState, setToastState] = useState<{ msg: string; type: 'info' | 'success' | 'error' } | null>(null);
  const [quickPunchState, setQuickPunchState] = useState<{ title: string; detail: string; loading: boolean; error?: boolean } | null>(null);

  const showToast = useCallback((msg: string, type: 'info' | 'success' | 'error' = 'info') => {
    setToastState({ msg, type });
  }, []);

  useEffect(() => {
    if (!toastState) return;
    const t = setTimeout(() => setToastState(null), toastState.type === 'error' ? 5000 : 3000);
    return () => clearTimeout(t);
  }, [toastState]);

  useEffect(() => {
    if (!boot || quickPunchState || location.hash || boot.session.previewing) return;
    try {
      const seen = localStorage.getItem(getTourStorageKey(boot));
      if (!seen) {
        tourOrigin.current = view;
        setTourOpen(true);
      }
    } catch { /* ignore */ }
  }, [boot, quickPunchState]);

  const clearAutoCloseTimer = useCallback(() => {
    if (closeWinTimerRef.current !== null) {
      window.clearTimeout(closeWinTimerRef.current);
      closeWinTimerRef.current = null;
    }
  }, []);

  useEffect(() => () => clearAutoCloseTimer(), [clearAutoCloseTimer]);

  useEffect(() => {
    if (!moreOpen) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setMoreOpen(false); };
    window.addEventListener('keydown', onKey);
    return () => {
      document.body.style.overflow = prev;
      window.removeEventListener('keydown', onKey);
    };
  }, [moreOpen]);

  const loadBootstrap = useCallback(async (allowAutoSso = true) => {
    const reqSeq = ++bootSeqRef.current;
    setLoading(true);
    setAuthError(null);
    try {
      const data = await api<BootstrapData>('/api/me');
      if (reqSeq !== bootSeqRef.current) return;
      setBoot(data);
      setUnreadNotifs(data.unreadNotificationsCount || 0);
      const rawHash = location.hash.slice(1);
      if (rawHash.startsWith('punch=')) {
        runQuickPunch(rawHash.slice(6), data);
        return;
      }
      if (rawHash.startsWith('desk=')) {
        const tk = decodeURIComponent(rawHash.slice(5)).trim();
        setView('checkin');
        if (tk) setDeskQrToken(tk);
        if (location.hash !== '#checkin') history.replaceState(null, '', '#checkin');
        return;
      }
      if (rawHash.startsWith('spotcheck=')) {
        setView('checkin');
        return;
      }
      if (rawHash === 'notifications') {
        const isNarrow = window.innerWidth <= 820;
        setView(data.session.role !== 'user' && !isNarrow ? 'dashboard' : 'checkin');
        setNotifOpen(true);
        return;
      }
      const hash = normalizeHashView(rawHash);
      const allowed = getAllowedViews(data.session);
      if (allowed.includes(hash as ViewKey)) {
        setView(hash as ViewKey);
      } else {
        // Mobile users land straight on natural check-in; desktop admins land on dashboard!
        const isNarrow = window.innerWidth <= 820;
        setView(data.session.role !== 'user' && !isNarrow ? 'dashboard' : 'checkin');
      }
    } catch (err: any) {
      if (reqSeq !== bootSeqRef.current) return;
      if (err instanceof ApiError && err.status === 401 && allowAutoSso && isFeishuClient()) {
        try {
          await nativeFeishuLogin();
          await loadBootstrap(false);
          return;
        } catch (ssoErr: any) {
          setAuthError({ status: 401, message: ssoErr.message || '飞书自动免登未完成，请点击登录' });
        }
      } else {
        setAuthError({ status: err?.status || 500, message: err?.message || '无法连接签到小助手服务' });
      }
    } finally {
      if (reqSeq === bootSeqRef.current) setLoading(false);
    }
  }, []);

  const runQuickPunch = async (key: string, bootData: BootstrapData) => {
    clearAutoCloseTimer();
    setQuickPunchState({ title: '正在核对班次', detail: '请稍候…', loading: true });
    try {
      const info = await api<{ date: string; node: any; record: any }>(`/api/reminders/punch?key=${encodeURIComponent(key)}`);
      if (info.record) {
        setQuickPunchState({
          title: info.node.kind === 'in' ? '已完成签到' : '已完成签退',
          detail: `${formatShanghaiTime(info.record.punchedAt)} · ${info.node.locationName}${info.node.workstationLabel ? ` (${info.node.workstationLabel})` : ''}`,
          loading: false,
        });
        return;
      }
      if (info.date !== bootData.today || info.node.overdue || ['missing', 'on_leave', 'in_class'].includes(info.node.status)) {
        setQuickPunchState({
          title: '该提醒已过操作窗口',
          detail: info.node.status === 'on_leave' || info.node.status === 'in_class'
            ? '当前时段已免签，无需操作。'
            : '该班次已过签到/签退时间，请进入「今日签到」或「补签与申诉」处理。',
          loading: false,
          error: true,
        });
        return;
      }
      if (info.node.notOpenYet) {
        setQuickPunchState({
          title: '尚未到达操作时间',
          detail: `请于计划时段内再提交${info.node.kind === 'in' ? '签到' : '签退'}。`,
          loading: false,
          error: true,
        });
        return;
      }
      setQuickPunchState({
        title: `正在${info.node.kind === 'in' ? '签到' : '签退'}`,
        detail: `${info.node.locationName}${info.node.workstationLabel ? ` · ${info.node.workstationLabel}` : ''}\n正在获取定位…`,
        loading: true,
      });
      const [fix, networkType] = await Promise.all([
        acquirePosition(bootData.mode),
        acquireNetworkType(),
      ]);
      const res = await api<{ record: any }>('/api/checkin', {
        reminderKey: key,
        latitude: fix.latitude,
        longitude: fix.longitude,
        accuracy: fix.accuracy,
        coordinateSystem: fix.coordinateSystem,
        locatedAt: new Date(fix.timestamp).toISOString(),
        networkType,
      });
      setQuickPunchState({
        title: info.node.kind === 'in' ? '签到成功' : '签退成功',
        detail: `${formatShanghaiTime(res.record.punchedAt || res.record.punched_at)} · ${res.record.locationName || res.record.location_name}\n距中心 ${res.record.distance}m，原提醒卡片将自动更新`,
        loading: false,
      });
      closeWinTimerRef.current = window.setTimeout(() => closeFeishuWindow(), 1200);
    } catch (err: any) {
      setQuickPunchState({ title: '暂未完成操作', detail: err.message || '请打开今日签到页重试', loading: false, error: true });
    }
  };

  useEffect(() => { loadBootstrap(true); }, [loadBootstrap]);

  useEffect(() => {
    const onHash = () => {
      if (!boot) return;
      const raw = location.hash.slice(1);
      setRouteHash(location.hash);
      if (raw.startsWith('punch=')) {
        runQuickPunch(raw.slice(6), boot);
        return;
      }
      if (raw.startsWith('desk=')) {
        const tk = decodeURIComponent(raw.slice(5)).trim();
        setView('checkin');
        if (tk) setDeskQrToken(tk);
        if (location.hash !== '#checkin') history.replaceState(null, '', '#checkin');
        return;
      }
      if (raw.startsWith('spotcheck=')) {
        setView('checkin');
        return;
      }
      if (raw === 'notifications') {
        setNotifOpen(true);
        return;
      }
      const h = normalizeHashView(raw) as ViewKey;
      if (getAllowedViews(boot.session).includes(h)) {
        setView(h);
      }
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, [boot]);

  const navigate = useCallback((next: string) => {
    clearAutoCloseTimer();
    const target = normalizeHashView(next) as ViewKey;
    if (boot && !getAllowedViews(boot.session).includes(target)) return;
    setMoreOpen(false);
    setQuickPunchState(null);
    const hash = target === 'reports' || target === 'corrections' ? next : target;
    setRouteHash(`#${hash}`);
    setView(target);
    if (location.hash !== `#${hash}`) location.hash = hash;
  }, [boot, clearAutoCloseTimer]);

  useLiveRefresh(async () => {
    if (!boot || quickPunchState || loading) return;
    const seqAtStart = bootSeqRef.current;
    try {
      const fresh = await api<BootstrapData>('/api/me');
      if (seqAtStart !== bootSeqRef.current) return;
      setBoot(prev => prev === boot ? fresh : prev);
      setUnreadNotifs(fresh.unreadNotificationsCount || 0);
    } catch (err: any) {
      if (seqAtStart === bootSeqRef.current && (err.status === 401 || err.status === 403)) {
        setAuthError({ status: err.status, message: err.message });
      }
    }
  }, 90000);
  const closeOverlays = () => {
    clearAutoCloseTimer();
    setTourOpen(false); setNotifOpen(false); setMoreOpen(false); setDeskQrToken(null);
    setToastState(null); setQuickPunchState(null);
  };
  const handleSwitchPreview = async (val: string) => {
    closeOverlays();
    setPreviewRole(val);
    setPreviewRoleHeader(val);
    await loadBootstrap(false);
  };

  const handleSwitchDemoUser = async (openId: string) => {
    closeOverlays();
    setPreviewRole(''); setPreviewRoleHeader('');
    setDemoOpenId(openId);
    setDemoUserHeader(openId);
    await loadBootstrap(false);
  };

  const handleLogout = async () => {
    try {
      await api('/auth/logout', {});
      location.href = '/?signedOut=1';
    } catch (err: any) {
      showToast(err?.message || '退出登录失败，请稍后重试', 'error');
    }
  };

  if (loading && !boot) {
    return (
      <div style={{ display: 'grid', placeItems: 'center', minHeight: '100dvh', color: 'var(--ink-secondary)' }}>
        正在连接飞书签到小助手…
      </div>
    );
  }

  if (authError || !boot) {
    return (
      <div style={{ maxWidth: 420, margin: '14vh auto', padding: '0 16px' }}>
        <div className="ud-card">
          <div className="ud-card-body" style={{ padding: 28, textAlign: 'center', display: 'grid', gap: 14 }}>
            <div className="lark-brand-icon" style={{ width: 48, height: 48, margin: '0 auto', borderRadius: 12 }}>
              <CheckCircle2 size={26} />
            </div>
            <h1 style={{ fontSize: 18 }}>登录签到小助手</h1>
            <p style={{ fontSize: 13, color: 'var(--ink-secondary)' }}>{authError?.message || '请使用飞书企业身份进入'}</p>
            {authError?.status === 401 || authError?.status === 403 ? (
              <a className="ud-btn primary lg" href={`/auth/login?view=${encodeURIComponent(location.hash.slice(1))}`}>
                使用飞书账号登录
              </a>
            ) : (
              <button className="ud-btn primary lg" onClick={() => loadBootstrap(true)}>重新加载</button>
            )}
          </div>
        </div>
      </div>
    );
  }

  if (quickPunchState) {
    return (
      <div style={{ display: 'grid', placeItems: 'center', minHeight: '100dvh', padding: 20 }}>
        <div className="ud-card" style={{ maxWidth: 380, width: '100%' }}>
          <div className="ud-card-body" style={{ padding: 28, textAlign: 'center', display: 'grid', gap: 14 }}>
            <h2 style={{ fontSize: 18 }}>{quickPunchState.title}</h2>
            <p style={{ fontSize: 13, color: 'var(--ink-secondary)', whiteSpace: 'pre-line' }}>{quickPunchState.detail}</p>
            {!quickPunchState.loading && (
              <div style={{ display: 'flex', gap: 10, justifyContent: 'center', marginTop: 6 }}>
                <button className="ud-btn primary" onClick={() => closeFeishuWindow()}>返回飞书消息</button>
                <button className="ud-btn" onClick={() => navigate('checkin')}>进入今日签到</button>
              </div>
            )}
          </div>
        </div>
      </div>
    );
  }

  const labels = labelsFor(boot);
  const hasManagedLocations = (boot.session.managedLocationIds?.length || 0) > 0;
  const isTeamManager = boot.session.role !== 'user';
  const visibleNav = NAV_ITEMS.filter(item => {
    if (item.key === 'locations') return boot.session.role === 'org_admin' || hasManagedLocations;
    if (item.key === 'workstations') return isTeamManager || hasManagedLocations;
    return item.roles.includes(boot.session.role);
  }).map(item => {
    if (item.key === 'locations') return { ...item, label: labels.site + '与工位', mobileLabel: labels.site };
    if (!isTeamManager && item.key === 'schedules') return { ...item, label: '我的排班', mobileLabel: '排班' };
    if (!isTeamManager && item.key === 'reports') return { ...item, label: '我的记录', mobileLabel: '记录' };
    if (!isTeamManager && item.key === 'integration') return { ...item, label: '提醒设置', mobileLabel: '提醒' };
    return item;
  });
  const currentNav = visibleNav.find(n => n.key === view) || visibleNav[0];
  const activeView = currentNav.key;

  // Mobile bottom tabs: 未启用审批联动时，普通成员底栏展示更实用的「补签与申诉」而非空壳「请假与加班」
  const mobilePrimaryKeys: ViewKey[] = isTeamManager
    ? ['dashboard', 'checkin', 'workstations', 'reports']
    : hasManagedLocations
      ? ['checkin', 'workstations', 'locations', 'reports']
      : boot.integration.workflowsEnabled
        ? ['checkin', 'schedules', 'reports', 'requests']
        : ['checkin', 'schedules', 'reports', 'corrections'];
  const mobilePrimary = mobilePrimaryKeys.map(k => visibleNav.find(n => n.key === k)).filter(Boolean) as NavMeta[];
  const mobileMore = visibleNav.filter(n => !mobilePrimaryKeys.includes(n.key));

  const roleText = boot.session.role === 'org_admin'
    ? '教师 / 组织管理员'
    : boot.session.role === 'group_admin'
      ? (hasManagedLocations ? `分组负责人 · ${labels.site}管理员` : '分组负责人')
      : (hasManagedLocations ? `${labels.site}管理员` : '普通成员');

  return (
    <div className="lark-shell">
      {/* Desktop Feishu Sidebar */}
      <aside className="lark-sidebar">
        <div className="lark-brand">
          <div className="lark-brand-icon"><CheckCircle2 size={18} /></div>
          <span>签到小助手</span>
          {boot.mode === 'demo' && <span className="ud-tag blue" style={{ marginLeft: 'auto', fontSize: 11 }}>演示</span>}
        </div>

        <nav className="lark-nav">
          <div className="lark-nav-group-title">个人签到</div>
          {visibleNav.filter(n => n.group === 'personal').map(item => {
            const Icon = item.icon;
            return (
              <button key={item.key} data-tour={`nav-${item.key}`} className={`lark-nav-item ${activeView === item.key ? 'active' : ''}`} onClick={() => navigate(item.key)}>
                <Icon size={17} /><span>{item.label}</span>
              </button>
            );
          })}

          <div className="lark-nav-group-title">{isTeamManager ? '团队排班与报告' : '记录与排班'}</div>
          {visibleNav.filter(n => n.group === 'manage').map(item => {
            const Icon = item.icon;
            return (
              <button key={item.key} data-tour={`nav-${item.key}`} className={`lark-nav-item ${activeView === item.key ? 'active' : ''}`} onClick={() => navigate(item.key)}>
                <Icon size={17} /><span>{item.label}</span>
              </button>
            );
          })}

          <div className="lark-nav-group-title">{isTeamManager || hasManagedLocations ? '配置与集成' : '个人设置'}</div>
          {visibleNav.filter(n => n.group === 'system').map(item => {
            const Icon = item.icon;
            return (
              <button key={item.key} data-tour={`nav-${item.key}`} className={`lark-nav-item ${activeView === item.key ? 'active' : ''}`} onClick={() => navigate(item.key)}>
                <Icon size={17} /><span>{item.label}</span>
              </button>
            );
          })}
        </nav>

        <div className="lark-sidebar-footer">
          {boot.mode === 'demo' && boot.demoUsers && (
            <select
              className="ud-select"
              style={{ fontSize: 12, minHeight: 30 }}
              value={demoOpenId}
              onChange={e => handleSwitchDemoUser(e.target.value)}
              aria-label="切换演示成员"
            >
              <option value="">切换演示身份…</option>
              {boot.demoUsers.map(u => <option key={u.id} value={u.openId}>{u.name}</option>)}
            </select>
          )}

          {boot.session.actualRole === 'org_admin' && (boot.previewGroups.length > 0 || (boot.previewLocations?.length || 0) > 0) && (
            <select
              className="ud-select"
              style={{ fontSize: 12, minHeight: 30 }}
              value={previewRole}
              onChange={e => handleSwitchPreview(e.target.value)}
              aria-label="只读角色预览"
            >
              <option value="">视角：教师 / 组织管理员</option>
              <option value="user">预览：普通成员</option>
              {boot.previewGroups.map(g => <option key={g.id} value={`group:${g.id}`}>预览：组长 · {g.name}</option>)}
              {(boot.previewLocations || []).map(l => <option key={l.id} value={`loc:${l.id}`}>预览：{labels.site}管理员 · {l.shortName || l.name}</option>)}
            </select>
          )}

          <div className="lark-user-card">
            <div className="lark-avatar">
              {boot.session.avatarUrl ? <img src={boot.session.avatarUrl} alt="" /> : boot.session.name.slice(0, 1)}
            </div>
            <div className="lark-user-meta">
              <strong>{boot.session.name}</strong>
              <span>{roleText}{boot.session.previewing ? ' · 只读预览' : ''}</span>
            </div>
            {boot.mode === 'feishu' && (
              <button className="ud-btn ghost sm" style={{ padding: '0 6px' }} onClick={handleLogout} title="退出登录">
                <LogOut size={14} />
              </button>
            )}
          </div>
        </div>
      </aside>

      {/* Main Content Shell */}
      <div className="lark-main-wrap">
        <header className="lark-topbar">
          <div className="lark-topbar-title">
            <h1>{currentNav?.label || '签到小助手'}</h1>
            {boot.session.previewing && <span className="ud-tag amber">只读预览：{roleText}</span>}
          </div>
          <div className="lark-topbar-right">
            <button
              type="button"
              className="ud-btn ghost sm notif-bell-btn"
              onClick={() => setNotifOpen(true)}
              title="工作台消息提醒"
              aria-label={unreadNotifs > 0 ? `消息提醒（${unreadNotifs} 条未读）` : '消息提醒'}
            >
              <Bell size={15} />
              <span>提醒</span>
              {unreadNotifs > 0 && (
                <span className="notif-badge tabular">{unreadNotifs > 99 ? '99+' : unreadNotifs}</span>
              )}
            </button>
            <button
              type="button"
              className="ud-btn ghost sm"
              style={{ gap: 4, padding: '0 8px' }}
              onClick={() => { tourOrigin.current = activeView; setTourOpen(true); }}
              title="查看操作引导"
            >
              <HelpCircle size={14} /><span>引导</span>
            </button>
            <span style={{ fontSize: 12, color: 'var(--ink-tertiary)' }} className="tabular">
              {boot.today}
            </span>
          </div>
        </header>

        <main className="lark-content" key={JSON.stringify([boot.session.userId, boot.session.role, boot.session.isTeacher, boot.session.managedGroupIds, boot.session.managedLocationIds, boot.session.previewing, boot.today])}>
          {activeView === 'checkin' && (
            <CheckinPage
              boot={boot}
              refreshSeq={checkinRefreshSeq}
              onToast={showToast}
              onNavigate={navigate}
              onUnreadChange={setUnreadNotifs}
              onOpenDeskQr={token => setDeskQrToken(token)}
            />
          )}
          {activeView === 'workstations' && <WorkstationsPage boot={boot} onToast={showToast} onNavigate={navigate} />}
          {activeView === 'dashboard' && (
            <DashboardPage
              readRevision={readRevision}
              boot={boot}
              onNavigate={navigate}
              onToast={showToast}
              onOpenNotifications={() => setNotifOpen(true)}
              onUnreadChange={setUnreadNotifs}
            />
          )}
          {activeView === 'users' && <UsersPage boot={boot} onToast={showToast} />}
          {activeView === 'schedules' && <SchedulesPage boot={boot} onToast={showToast} />}
          {activeView === 'locations' && <LocationsPage boot={boot} onToast={showToast} onSimulateDeskQr={token => setDeskQrToken(token)} />}
          {activeView === 'corrections' && <CorrectionsPage key={routeHash} showSpots={routeHash === '#corrections/spots'} onAppeal={() => navigate('reports/appeal')} boot={boot} onToast={showToast} />}
          {activeView === 'reports' && <ReportsPage key={routeHash} boot={boot} onToast={showToast} />}
          {activeView === 'requests' && <WorkflowsPage boot={boot} onToast={showToast} />}
          {activeView === 'integration' && <IntegrationPage boot={boot} onTerms={terms => setBoot(prev => prev ? { ...prev, terms } : prev)} onToast={showToast} />}
        </main>
      </div>

      {/* Mobile Feishu Native Bottom Tab Bar */}
      <nav className="lark-mobile-nav" aria-label="移动端主导航">
        {mobilePrimary.map(item => {
          const Icon = item.icon;
          return (
            <button key={item.key} data-tour={`mob-${item.key}`} className={`lark-mobile-tab ${activeView === item.key ? 'active' : ''}`} onClick={() => navigate(item.key)}>
              <Icon size={20} />
              <span>{item.mobileLabel}</span>
            </button>
          );
        })}
        {mobileMore.length > 0 && (
          <button data-tour="mob-more" className={`lark-mobile-tab ${mobileMore.some(m => m.key === activeView) ? 'active' : ''}`} onClick={() => setMoreOpen(true)}>
            <MoreHorizontal size={20} />
            <span>更多</span>
          </button>
        )}
      </nav>

      {/* Mobile "More" Action Sheet */}
      {moreOpen && (
        <div className="lark-mobile-sheet-backdrop" onClick={e => { if (e.target === e.currentTarget) setMoreOpen(false); }}>
          <div className="lark-mobile-sheet" role="dialog" aria-modal="true" aria-label="更多功能">
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 }}>
              <div style={{ fontWeight: 600, fontSize: 15 }}>更多功能</div>
              <button type="button" className="ud-btn ghost sm" onClick={() => setMoreOpen(false)} aria-label="关闭更多功能">
                <X size={18} />
              </button>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 10 }}>
              {mobileMore.map(item => {
                const Icon = item.icon;
                return (
                  <button
                    key={item.key}
                    className="ud-card"
                    style={{ padding: '14px 8px', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 6, fontSize: 12 }}
                    onClick={() => navigate(item.key)}
                  >
                    <Icon size={20} />
                    <span>{item.label}</span>
                  </button>
                );
              })}
            </div>

            {(boot.mode === 'demo' || boot.session.actualRole === 'org_admin' || boot.mode === 'feishu') && (
              <div style={{ marginTop: 14, paddingTop: 12, borderTop: '1px solid var(--border-subtle)', display: 'grid', gap: 8 }}>
                {boot.mode === 'demo' && boot.demoUsers && (
                  <select
                    className="ud-select"
                    style={{ fontSize: 16 }}
                    value={demoOpenId}
                    onChange={e => { setMoreOpen(false); handleSwitchDemoUser(e.target.value); }}
                    aria-label="切换演示成员"
                  >
                    <option value="">切换演示身份…</option>
                    {boot.demoUsers.map(u => <option key={u.id} value={u.openId}>{u.name}</option>)}
                  </select>
                )}
                {boot.session.actualRole === 'org_admin' && (boot.previewGroups.length > 0 || (boot.previewLocations?.length || 0) > 0) && (
                  <select
                    className="ud-select"
                    style={{ fontSize: 16 }}
                    value={previewRole}
                    onChange={e => { setMoreOpen(false); handleSwitchPreview(e.target.value); }}
                    aria-label="只读角色预览"
                  >
                    <option value="">视角：教师 / 组织管理员</option>
                    <option value="user">预览：普通成员</option>
                    {boot.previewGroups.map(g => <option key={g.id} value={`group:${g.id}`}>预览：组长 · {g.name}</option>)}
                    {(boot.previewLocations || []).map(l => <option key={l.id} value={`loc:${l.id}`}>预览：{labels.site}管理员 · {l.shortName || l.name}</option>)}
                  </select>
                )}
                {boot.mode === 'feishu' && (
                  <button type="button" className="ud-btn danger" style={{ justifyContent: 'center' }} onClick={handleLogout}>
                    <LogOut size={14} />退出登录
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      <NotificationDrawer key={boot.session.userId + ':' + previewRole}
        open={notifOpen}
        onRead={() => setReadRevision(n => n + 1)}
        previewing={boot.session.previewing}
        onClose={() => setNotifOpen(false)}
        onNavigate={navigate}
        onUnreadChange={setUnreadNotifs}
        onToast={showToast}
      />

      <DeskQrDrawer
        boot={boot}
        token={deskQrToken}
        onClose={() => setDeskQrToken(null)}
        onPunched={() => setCheckinRefreshSeq(n => n + 1)}
        onNavigate={navigate}
        onToast={showToast}
      />

      <OnboardingTour
        boot={boot}
        activeView={activeView}
        open={tourOpen}
        onClose={() => {
          setTourOpen(false);
          if (tourOrigin.current) navigate(tourOrigin.current);
          tourOrigin.current = null;
        }}
        onNavigate={navigate}
      />

      {toastState && (
        <div className={`ud-toast ${toastState.type}`} role="status">
          {toastState.msg}
        </div>
      )}
    </div>
  );
}
