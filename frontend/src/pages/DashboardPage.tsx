import { SeatMap, SeatMapLink } from '../components/SeatMap';
import { MobileSearch, useMobile, useVisibleRows } from '../components/MobileUI';
import { ChevronDown } from 'lucide-react';
import { useLiveRefresh } from '../useLiveRefresh';
import { labelsFor } from '../terms';
import React, { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, MapPin, CheckCircle2, FileWarning, ArrowRight, RefreshCw, Armchair, Users, Search, X, Bell, Check } from 'lucide-react';
import { api, formatShanghaiDateTime, formatShanghaiTime } from '../api/client';
import type { BootstrapData, WorkbenchNotification } from '../types';
import { StatusTag } from '../components/StatusTag';

interface Props {
  boot: BootstrapData;
  onNavigate: (view: string) => void;
  onToast: (msg: string, type?: 'info' | 'success' | 'error') => void;
  onOpenNotifications?: () => void;
  readRevision: number;
  onUnreadChange?: (count: number) => void;
}

const ROSTER_STATUS_TAG: Record<string, { tone: string; label: string }> = {
  signed_out: { tone: 'gray', label: '已签退' },
  online: { tone: 'green', label: '在岗' },
  late: { tone: 'amber', label: '晚到/早退' },
  missing: { tone: 'red', label: '缺卡' },
  pending: { tone: 'blue', label: '待签到' },
  in_class: { tone: 'teal', label: '上课中' },
  on_leave: { tone: 'purple', label: '已请假' },
  exempt: { tone: 'purple', label: '免签' },
  rest: { tone: 'gray', label: '无排班' },
};

export function DashboardPage({ boot, onNavigate, onToast, onOpenNotifications, onUnreadChange, readRevision }: Props) {
  const labels = labelsFor(boot);
  const [data, setData] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [rosterFilter, setRosterFilter] = useState<'all' | 'online' | 'missing' | 'pending' | 'excused' | 'unbound'>('all');
  const [rosterSearch, setRosterSearch] = useState('');

  const scopeKey = `${boot.session.role}:${boot.session.userId}:${(boot.session.managedGroupIds || []).join(',')}`;

  const mobile = useMobile();
  const listing = useVisibleRows(JSON.stringify([scopeKey, rosterFilter, rosterSearch]), 8);
  const request = React.useRef(0);
  const [error, setError] = useState('');
  const load = async (quiet = false) => {
    const id = ++request.current;
    if (!quiet) setLoading(true);
    try {
      const res = await api<any>('/api/dashboard?includeFloorplans=0');
      if (id !== request.current) return;
      setError('');
      setData(res);
      if (typeof res.unreadNotificationsCount === 'number') {
        onUnreadChange?.(res.unreadNotificationsCount);
      }
    } catch (e: any) {
      if (id === request.current) setError(e.message || '加载实时看板失败');
    } finally {
      if (id === request.current) setLoading(false);
    }
  };

  const handleMarkNotifRead = async (id: string) => {
    if (boot.session.previewing) return;
    try {
      const res = await api<{ unreadCount: number }>('/api/notifications/read', { id });
      onUnreadChange?.(res.unreadCount);
      setData((prev: any) => prev ? {
        ...prev,
        unreadNotificationsCount: res.unreadCount,
        recentNotifications: (prev.recentNotifications || []).map((n: WorkbenchNotification) =>
          n.id === id ? { ...n, read: true, readAt: new Date().toISOString() } : n,
        ),
      } : prev);
    } catch (e: any) {
      onToast(e.message || '标记已读失败', 'error');
    }
  };

  useEffect(() => { void load(Boolean(data)); }, [scopeKey, readRevision]);

  useLiveRefresh(() => { if (!loading) void load(true); });
  const filteredRoster = useMemo(() => {
    const list = data?.memberRoster || [];
    const kw = rosterSearch.trim().toLowerCase();
    return list.filter((m: any) => {
      if (rosterFilter === 'online' && !m.isOnline) return false;
      if (rosterFilter === 'missing' && m.todayStatus !== 'missing' && m.todayStatus !== 'late') return false;
      if (rosterFilter === 'pending' && m.todayStatus !== 'pending') return false;
      if (rosterFilter === 'excused' && m.todayStatus !== 'in_class' && m.todayStatus !== 'on_leave') return false;
      if (rosterFilter === 'unbound' && (m.hasWorkstation || m.campusArea || m.exemptAttendance || m.memberType === 'teacher')) return false;
      if (kw) {
        return [m.name, m.employeeNo, m.groupName, m.primaryLocationName, m.primaryWorkstationLabel, m.lastArea, m.campusArea && '校内日班']
          .filter(Boolean)
          .some(v => String(v).toLowerCase().includes(kw));
      }
      return true;
    });
  }, [data, rosterFilter, rosterSearch]);

  if (!loading && !data && error) return <div className="ud-banner danger">{error}<button className="ud-btn sm" onClick={() => load()}>重试</button></div>;
  if (loading || !data) {
    return <div className="ud-card"><div className="ud-card-body" style={{ textAlign: 'center', padding: 48, color: 'var(--ink-secondary)' }}>正在汇总各{labels.site}实时在线状态…</div></div>;
  }

  const { totals, rosterSummary, siteCards, pendingCorrectionsCount, alerts, managedGroupNames = [] } = data;
  const isGroupAdmin = boot.session.role === 'group_admin';
  const recentNotifs: WorkbenchNotification[] = data.recentNotifications || [];
  const unreadNotifs = recentNotifs.filter(n => !n.read);
  const areas = new Map<string, any[]>();
  for (const member of data.memberRoster || []) {
    if (!member.campusArea || member.exemptAttendance) continue;
    const name = member.lastArea || '暂无定位记录';
    if (!areas.has(name)) areas.set(name, []);
    areas.get(name)!.push(member);
  }

  return (
    <div>
      {error && <div className="ud-banner danger">同步失败，暂时显示上次结果。{error}</div>}
      {mobile && unreadNotifs.length > 0 && (
        <button className="m-notice" onClick={() => onOpenNotifications?.()}>
          <Bell size={16}/><span className="m-grow">{unreadNotifs[0].title}</span>
          <span>{data.unreadNotificationsCount || unreadNotifs.length} 条未读</span><ArrowRight size={15}/>
        </button>
      )}
      {!mobile && unreadNotifs.length > 0 && (
        <div className="ud-card" style={{ marginBottom: 14 }}>
          <div className="ud-card-head" style={{ padding: '10px 14px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Bell size={15} color="var(--lark-blue)" />
              <h3 style={{ fontSize: 14 }}>工作台消息提醒</h3>
              <span className="ud-tag red">{data.unreadNotificationsCount || unreadNotifs.length} 条未读</span>
            </div>
            <button type="button" className="ud-btn sm" onClick={() => onOpenNotifications?.()}>
              查看全部提醒 <ArrowRight size={12} />
            </button>
          </div>
          <div className="ud-card-body" style={{ padding: 12 }}>
            <div className="workbench-notif-grid">
              {unreadNotifs.slice(0, 3).map(n => (
                <div key={n.id} className={`notif-card tone-${n.tone} is-unread`}>
                  <div className="notif-card-head" style={{ padding: '8px 12px' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                      <span className="notif-dot" />
                      <strong className="notif-card-title" style={{ fontSize: 13 }}>{n.title}</strong>
                    </div>
                    <span className="notif-card-time tabular">{formatShanghaiDateTime(n.createdAt).slice(5)}</span>
                  </div>
                  <div className="notif-card-body" style={{ padding: '10px 12px', gap: 8 }}>
                    <div className="notif-card-text" style={{ fontSize: 12 }}>{n.body}</div>
                    <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
                      {!boot.session.previewing && (
                        <button type="button" className="ud-btn ghost sm" style={{ fontSize: 12, padding: '0 6px' }} onClick={() => handleMarkNotifRead(n.id)}>
                          <Check size={12} />标为已读
                        </button>
                      )}
                      {n.targetView && (
                        <button
                          type="button"
                          className="ud-btn sm"
                          onClick={() => {
                            if (!boot.session.previewing) void handleMarkNotifRead(n.id);
                            onNavigate(n.targetView);
                          }}
                        >
                          {n.actionLabel || '前往查看'}
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {isGroupAdmin && managedGroupNames.length > 0 && (
        <div className="ud-banner" style={{ marginBottom: 12 }}>
          <Users size={16} style={{ flexShrink: 0, marginTop: 2 }} color="var(--lark-blue)" />
          <div style={{ flex: 1 }}>
            <strong>{mobile ? '本组 · ' : '当前管辖小组：'}{managedGroupNames.join('、')}</strong>
            {!mobile && <>（共 {rosterSummary?.total ?? totals.totalUsers} 位成员）· 以下数据与成员动态仅统计你所负责的小组。</>}
          </div>
          <button className="ud-btn sm" onClick={() => onNavigate('users')}>管理本组成员</button>
        </div>
      )}

      {data.pendingCourseRequestsCount > 0 && (
        <div className="ud-banner" style={{ marginBottom: 12 }}>
          <Users size={16} style={{ flexShrink: 0, marginTop: 2 }} color="var(--purple-ink)" />
          <div style={{ flex: 1 }}>
            有 <strong>{data.pendingCourseRequestsCount}</strong> 条课表修改申请等待你审批。
          </div>
          <button className="ud-btn sm primary" onClick={() => onNavigate('courses')}>前往审批课表</button>
        </div>
      )}

      {alerts.unreachableUsers.length > 0 && (
        <div className="ud-banner danger">
          <AlertTriangle size={17} style={{ flexShrink: 0, marginTop: 2 }} />
          <div style={{ flex: 1 }}>
            <strong>{alerts.unreachableUsers.length} 位成员不在飞书应用可用范围内（错误码 230013）</strong>
            <div style={{ fontSize: 12, marginTop: 2 }}>
              受影响成员：{alerts.unreachableUsers.map((u: any) => u.name).join('、')}。系统已自动暂停重复推送，请在飞书开放平台补充应用可用范围。
            </div>
          </div>
          {boot.session.role === 'org_admin' && (
            <button className="ud-btn sm" onClick={() => onNavigate('integration')}>查看诊断</button>
          )}
        </div>
      )}

      {alerts.unmatchedApprovals > 0 && boot.session.role === 'org_admin' && (
        <div className="ud-banner warn">
          <FileWarning size={17} style={{ flexShrink: 0, marginTop: 2 }} />
          <div style={{ flex: 1 }}>
            有 <strong>{alerts.unmatchedApprovals}</strong> 条飞书原生请假/加班审批记录尚未匹配到本地成员，请先同步飞书通讯录并导入对应成员。
          </div>
          <button className="ud-btn sm" onClick={() => onNavigate('users')}>去同步成员</button>
        </div>
      )}

      {areas.size > 0 && <section className="ud-card day-summary">
        <h2>校内日班 · 区域签到</h2>
        <div className="day-hint">按今天最近一次定位打卡分组，仅显示打卡时的区域。</div>
        {Array.from(areas.entries()).map(([name, members]) =>
          <details key={name}>
            <summary>{name} · {members.length} 人</summary>
            {members.map(m => <div className="day-person" key={m.userId}>
              <strong>{m.name}</strong><span>{m.todayStatusLabel}</span>
              <time>{m.latestPunchAt ? formatShanghaiTime(m.latestPunchAt).slice(0,5) : '—'}</time>
            </div>)}
          </details>
        )}
      </section>}
      <SeatMap boot={boot}/>

      {mobile ? <>
        <section className="ud-card m-roster">
          <div className="m-metrics">
            {([
              ['all','成员', rosterSummary.total], ['online','在岗',rosterSummary.online],
              ['pending','待签到',rosterSummary.pending], ['missing','异常',rosterSummary.missing+rosterSummary.late]
            ] as const).map(([key,label,n]) => <button type="button" key={key} aria-pressed={rosterFilter===key}
              onClick={() => setRosterFilter(rosterFilter===key?'all':key)}>
              <strong>{n}</strong><span>{label}</span>
            </button>)}
          </div>
          <div className="m-inline m-overview">
            <span>缺卡 {rosterSummary.missing} · 晚到/提前签退 {rosterSummary.late}</span>
            <button type="button" className="m-link" onClick={()=>onNavigate('corrections')}>待审核 {pendingCorrectionsCount} <ArrowRight size={14}/></button>
          </div>
        </section>
        <section className="ud-card m-roster-list">
          <div className="m-tools">
            <div className="m-controls">
              <MobileSearch label={`搜索成员、${labels.site}或工位`} hint="姓名、工号、工位" value={rosterSearch} setValue={setRosterSearch}/>
              <button className="ud-btn" aria-label="刷新实时看板" onClick={()=>load(true)}><RefreshCw size={17}/></button>
            </div>
            <div className="m-inline">
              <strong>{isGroupAdmin ? '本组' : '成员'}动态 · {filteredRoster.length} 人</strong>
              <select className="m-status-filter" aria-label="筛选成员状态" value={rosterFilter}
                onChange={e=>setRosterFilter(e.target.value as typeof rosterFilter)}>
                <option value="all">全部状态</option>
                <option value="online">在岗 {rosterSummary.online}</option>
                <option value="missing">异常 {rosterSummary.missing+rosterSummary.late}</option>
                <option value="pending">待签到 {rosterSummary.pending}</option>
                <option value="excused">上课或请假 {rosterSummary.excused}</option>
                <option value="unbound">未绑工位 {rosterSummary.unboundCount || 0}</option>
              </select>
            </div>
          </div>
          <div className="m-list">
            {filteredRoster.length === 0 && <p className="m-empty">{rosterSummary.total === 0 ? '还没有分配成员' : '没有符合条件的成员'}</p>}
            {filteredRoster.slice(0,listing.limit).map((m:any) => {
              const tag = ROSTER_STATUS_TAG[m.todayStatus] || ROSTER_STATUS_TAG.rest;
              return <div key={m.userId} className="m-member">
                <details>
                  <summary>
                    <div className="m-grow">
                      <div className="m-title"><strong>{m.name}</strong>
                        {m.latestPunchAt && <span className="m-meta">最近 {formatShanghaiTime(m.latestPunchAt).slice(0,5)}</span>}
                      </div>
                      <div className="m-meta">{m.campusArea ? '校内日班 · ' + (m.lastArea || '暂无定位记录') : m.hasWorkstation ? (m.primaryWorkstationLabel?.split(' · ')[0] || m.primaryLocationName) : '未绑定工位'}
                        {m.groupName && !isGroupAdmin && ' · ' + m.groupName}</div>
                    </div>
                    <span className={`ud-tag ${tag.tone}`}>{m.todayStatusLabel || tag.label}</span>
                    <ChevronDown size={16} className="m-chevron" aria-hidden="true"/>
                  </summary>
                  <div className="m-detail">
                    {m.hasWorkstation && !m.campusArea && <SeatMapLink boot={boot} locationId={m.primaryLocationId} focusUserId={m.userId}>{[m.primaryLocationName,m.primaryWorkstationLabel].filter(Boolean).join(' · ')}</SeatMapLink>}
                    <span>{m.latestPunchAt ? '最近签到 '+formatShanghaiTime(m.latestPunchAt) : '今日暂无签到'}
                      {m.todayHours>0 && ` · ${m.todayHours} 小时`}{m.ongoingHours>0 && ` · 进行中 ${m.ongoingHours} 小时`}</span>
                    {m.focusStatus && <span>{m.focusStatus}</span>}
                  </div>
                </details>
              </div>;
            })}
            {listing.more(filteredRoster.length)}
          </div>
        </section>
      </> : <>
      {/* Top KPI Strip */}
      <div className="ud-kpi-grid">
        <div className="ud-kpi">
          <div className="ud-kpi-label">{isGroupAdmin ? '本组成员数' : '管辖成员数'}</div>
          <div className="ud-kpi-value">{rosterSummary?.total ?? totals.totalUsers}</div>
          <div className="ud-kpi-sub">今日应签到 {totals.expected} 节点</div>
        </div>
        <div className="ud-kpi">
          <div className="ud-kpi-label">今日在岗</div>
          <div className="ud-kpi-value green">{rosterSummary?.online ?? totals.normal}</div>
          <div className="ud-kpi-sub">待签到 {rosterSummary?.pending ?? 0} 人</div>
        </div>
        <div className="ud-kpi">
          <div className="ud-kpi-label">缺卡 / 晚到提前签退</div>
          <div className={`ud-kpi-value ${(rosterSummary?.missing || 0) + (rosterSummary?.late || 0) > 0 ? 'red' : ''}`}>
            {rosterSummary?.missing ?? totals.missing} / {rosterSummary?.late ?? (totals.late + totals.early)}
          </div>
          <div className="ud-kpi-sub">当前免签（上课/请假）{rosterSummary?.excused ?? 0} 人</div>
        </div>
        <div className="ud-kpi" style={{ cursor: 'pointer' }} onClick={() => onNavigate('corrections')}>
          <div className="ud-kpi-label">待审核补签申诉</div>
          <div className={`ud-kpi-value ${pendingCorrectionsCount > 0 ? 'amber' : ''}`}>{pendingCorrectionsCount}</div>
          <div className="ud-kpi-sub" style={{ color: 'var(--lark-blue)' }}>点击前往审核 →</div>
        </div>
      </div>

      {/* Live Member Roster Wall — Always visibly lists every assigned member! */}
      <div className="ud-card" style={{ marginBottom: 18 }}>
        <div className="ud-card-head" style={{ flexWrap: 'wrap', gap: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
            <Users size={16} color="var(--lark-blue)" />
            <h3>{isGroupAdmin ? '本组成员实时动态' : '成员实时动态'}（{filteredRoster.length} / {rosterSummary?.total ?? 0} 人）</h3>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'nowrap', marginLeft: 'auto', minWidth: 0 }}>
            <div className="ud-search-box" style={{ width: 176, minWidth: 140 }}>
              <Search size={13} />
              <input
                className="ud-input"
                style={{ minHeight: 30, fontSize: 12 }}
                placeholder={`搜姓名/${labels.site}/工位…`}
                value={rosterSearch}
                onChange={e => setRosterSearch(e.target.value)}
              />
              {rosterSearch && (
                <button type="button" className="ud-search-clear" onClick={() => setRosterSearch('')} aria-label="清空">
                  <X size={12} />
                </button>
              )}
            </div>
            <button className="ud-btn sm" style={{ flexShrink: 0 }} onClick={() => load()}><RefreshCw size={13} />刷新</button>
            <button className="ud-btn sm" style={{ flexShrink: 0 }} onClick={() => onNavigate('workstations')}>
              <Armchair size={13} />工位图
            </button>
            <button className="ud-btn sm primary" style={{ flexShrink: 0 }} onClick={() => onNavigate('reports')}>
              签到报告 <ArrowRight size={13} />
            </button>
          </div>
        </div>

        <div className="ud-toolbar" style={{ padding: '10px 16px', gap: 6 }}>
          {[
            { key: 'all', label: `全部 ${rosterSummary?.total ?? 0}` },
            { key: 'online', label: `在岗 ${rosterSummary?.online ?? 0}` },
            { key: 'missing', label: `异常 ${(rosterSummary?.missing || 0) + (rosterSummary?.late || 0)}` },
            { key: 'pending', label: `待签到 ${rosterSummary?.pending ?? 0}` },
            { key: 'excused', label: `上课/请假 ${rosterSummary?.excused ?? 0}` },
            ...(rosterSummary?.unboundCount > 0 ? [{ key: 'unbound', label: `未绑工位 ${rosterSummary.unboundCount}` }] : []),
          ].map((f: any) => (
            <button
              key={f.key}
              type="button"
              className={`ud-btn sm ${rosterFilter === f.key ? 'primary' : ''}`}
              onClick={() => setRosterFilter(f.key)}
            >
              {f.label}
            </button>
          ))}
        </div>

        <div className="ud-card-body">
          {filteredRoster.length === 0 ? (
            <div style={{ textAlign: 'center', padding: 28, color: 'var(--ink-secondary)', fontSize: 13 }}>
              {rosterSummary?.total === 0
                ? '当前分组尚未分配成员，请让组织管理员在「成员与工位」中分配组员。'
                : '当前筛选条件下暂无成员。'}
            </div>
          ) : (
            <div className="roster-grid">
              {filteredRoster.map((m: any) => {
                const tag = ROSTER_STATUS_TAG[m.todayStatus] || ROSTER_STATUS_TAG.rest;
                return (
                  <div key={m.userId} className={`roster-card st-${m.todayStatus}`}>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                        <strong style={{ fontSize: 14, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{m.name}</strong>
                        {!isGroupAdmin && m.groupName && (
                          <span style={{ fontSize: 10, color: 'var(--ink-tertiary)', whiteSpace: 'nowrap' }}>{m.groupName}</span>
                        )}
                      </div>
                      <span className={`ud-tag ${tag.tone}`} style={{ flexShrink: 0 }}>{m.todayStatusLabel || tag.label}</span>
                    </div>

                    <div style={{ fontSize: 12, color: 'var(--ink-secondary)', display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' }}>
                      <MapPin size={12} color={m.hasWorkstation || m.campusArea ? 'var(--lark-blue)' : 'var(--amber-ink)'} />
                      {m.campusArea ? '校内日班 · ' + (m.lastArea || '暂无定位记录') : m.hasWorkstation ? (
                        <SeatMapLink boot={boot} locationId={m.primaryLocationId} focusUserId={m.userId}>{m.primaryLocationName}{m.primaryWorkstationLabel ? ` · ${m.primaryWorkstationLabel}` : ''}</SeatMapLink>
                      ) : (
                        <span style={{ color: 'var(--amber-ink)' }}>尚未绑定工位</span>
                      )}
                    </div>

                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 11, color: 'var(--ink-tertiary)' }} className="tabular">
                      <span>
                        {m.latestPunchAt ? `最近 ${formatShanghaiTime(m.latestPunchAt).slice(0, 5)}` : '今日暂无签到'}
                        {m.todayHours > 0 && ` · 已计 ${m.todayHours}h`}
                        {m.ongoingHours > 0 && ` · 进行中 ${m.ongoingHours}h`}
                      </span>
                      {m.focusStatus && <span className="ud-tag gray" style={{ fontSize: 10, padding: '0 5px' }}>{m.focusStatus}</span>}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      </>}
      {/* Per-Base Live Attendance Breakdown */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12, flexWrap: 'wrap', gap: 10 }}>
        <h2 style={{ fontSize: 15, fontWeight: 600 }}>各{labels.site}今日明细（{data.today}）</h2>
      </div>
      {siteCards.length === 0 ? (
        <div className="ud-card">
          <div className="ud-card-body" style={{ textAlign: 'center', padding: 32, color: 'var(--ink-secondary)' }}>
            今日暂无已生效{labels.site}排班。请在「排班管理」中确认成员的周期规则。
          </div>
        </div>
      ) : (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 320px), 1fr))', gap: 14, marginBottom: 20 }}>
          {siteCards.map((site: any) => (
            <div key={site.locationId || site.locationName} className="ud-card">
              <div className="ud-card-head">
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                  <span style={{ width: 10, height: 10, borderRadius: 3, background: site.locationColor, flexShrink: 0 }} />
                  <h3 style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{site.locationName}</h3>
                </div>
                <span className="ud-tag gray tabular">应签到 {site.expected}</span>
              </div>
              <div className="ud-card-body">
                <div style={{ display: 'flex', gap: 14, fontSize: 12, marginBottom: 12, flexWrap: 'wrap' }}>
                  <span>正常 <strong style={{ color: 'var(--green-ink)' }}>{site.normal}</strong></span>
                  <span>晚到/提前签退 <strong style={{ color: 'var(--amber-ink)' }}>{site.late + site.early}</strong></span>
                  <span>缺卡 <strong style={{ color: 'var(--red-ink)' }}>{site.missing}</strong></span>
                  <span>上课中 <strong style={{ color: 'var(--teal-ink)' }}>{site.inClass}</strong></span>
                  <span>请假 <strong style={{ color: 'var(--lark-blue)' }}>{site.onLeave}</strong></span>
                </div>

                {site.attentionList.length === 0 ? (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--green-ink)', background: 'var(--green-bg)', padding: '8px 10px', borderRadius: 6 }}>
                    <CheckCircle2 size={14} />本{labels.site}目前无缺卡或晚到异常
                  </div>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    {site.attentionList.map((item: any, idx: number) => (
                      <div key={idx} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, padding: '7px 10px', borderRadius: 6, background: 'var(--bg-sidebar)', fontSize: 12 }}>
                        <div style={{ minWidth: 0 }}>
                          <strong>{item.userName}</strong>
                          <span style={{ color: 'var(--ink-secondary)', marginLeft: 6 }}>
                            {item.workstationLabel ? <SeatMapLink boot={boot} locationId={site.locationId} focusUserId={item.userId}>{item.workstationLabel}</SeatMapLink> : item.campusArea ? '校内日班' : '未指定工位'}
                          </span>
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                          <span className="tabular" style={{ color: 'var(--ink-secondary)' }}>
                            {item.scheduledTime} {item.kind === 'in' ? '签到' : '签退'}
                          </span>
                          <StatusTag kind={item.kind} status={item.status} />
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      {alerts.unboundWorkstationUsers.length > 0 && (
        <div className="ud-banner">
          <MapPin size={16} style={{ flexShrink: 0, marginTop: 2 }} />
          <div style={{ flex: 1 }}>
            还有 <strong>{alerts.unboundWorkstationUsers.length}</strong> 位需签到成员尚未绑定工位（{alerts.unboundWorkstationUsers.slice(0, 6).map((u: any) => u.name).join('、')}{alerts.unboundWorkstationUsers.length > 6 ? ' 等' : ''}），绑定后即可自动匹配{labels.site}排班。
          </div>
          <button className="ud-btn sm primary" onClick={() => onNavigate('users')}>去绑定工位</button>
        </div>
      )}
    </div>
  );
}
