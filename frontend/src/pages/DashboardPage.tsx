import React, { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, MapPin, CheckCircle2, FileWarning, ArrowRight, RefreshCw, Armchair, Users, Search, X } from 'lucide-react';
import { api, formatShanghaiTime } from '../api/client';
import type { BootstrapData } from '../types';
import { StatusTag } from '../components/StatusTag';

interface Props {
  boot: BootstrapData;
  onNavigate: (view: string) => void;
  onToast: (msg: string, type?: 'info' | 'success' | 'error') => void;
}

const ROSTER_STATUS_TAG: Record<string, { tone: string; label: string }> = {
  online: { tone: 'green', label: '在岗' },
  late: { tone: 'amber', label: '晚到/早退' },
  missing: { tone: 'red', label: '未签到' },
  pending: { tone: 'blue', label: '待签到' },
  in_class: { tone: 'teal', label: '上课中' },
  on_leave: { tone: 'purple', label: '已请假' },
  exempt: { tone: 'purple', label: '免签' },
  rest: { tone: 'gray', label: '无排班' },
};

export function DashboardPage({ boot, onNavigate, onToast }: Props) {
  const [data, setData] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [rosterFilter, setRosterFilter] = useState<'all' | 'online' | 'missing' | 'pending' | 'excused' | 'unbound'>('all');
  const [rosterSearch, setRosterSearch] = useState('');

  const scopeKey = `${boot.session.role}:${boot.session.userId}:${(boot.session.managedGroupIds || []).join(',')}`;

  const load = async () => {
    setLoading(true);
    try {
      const res = await api('/api/dashboard');
      setData(res);
    } catch (e: any) {
      onToast(e.message || '加载实时看板失败', 'error');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { load(); }, [scopeKey]);

  const filteredRoster = useMemo(() => {
    const list = data?.memberRoster || [];
    const kw = rosterSearch.trim().toLowerCase();
    return list.filter((m: any) => {
      if (rosterFilter === 'online' && m.todayStatus !== 'online') return false;
      if (rosterFilter === 'missing' && m.todayStatus !== 'missing' && m.todayStatus !== 'late') return false;
      if (rosterFilter === 'pending' && m.todayStatus !== 'pending') return false;
      if (rosterFilter === 'excused' && m.todayStatus !== 'in_class' && m.todayStatus !== 'on_leave') return false;
      if (rosterFilter === 'unbound' && (m.hasWorkstation || m.exemptAttendance || m.memberType === 'teacher')) return false;
      if (kw) {
        return [m.name, m.employeeNo, m.groupName, m.primaryLocationName, m.primaryWorkstationLabel]
          .filter(Boolean)
          .some(v => String(v).toLowerCase().includes(kw));
      }
      return true;
    });
  }, [data, rosterFilter, rosterSearch]);

  if (loading || !data) {
    return <div className="ud-card"><div className="ud-card-body" style={{ textAlign: 'center', padding: 48, color: 'var(--ink-secondary)' }}>正在汇总各基地实时在线状态…</div></div>;
  }

  const { totals, rosterSummary, siteCards, pendingCorrectionsCount, alerts, managedGroupNames = [] } = data;
  const isGroupAdmin = boot.session.role === 'group_admin';

  return (
    <div>
      {isGroupAdmin && managedGroupNames.length > 0 && (
        <div className="ud-banner" style={{ marginBottom: 12 }}>
          <Users size={16} style={{ flexShrink: 0, marginTop: 2 }} color="var(--lark-blue)" />
          <div style={{ flex: 1 }}>
            <strong>当前管辖小组：{managedGroupNames.join('、')}</strong>（共 {rosterSummary?.total ?? totals.totalUsers} 位成员）· 以下数据与成员动态仅统计你所负责的小组。
          </div>
          <button className="ud-btn sm" onClick={() => onNavigate('users')}>管理本组成员</button>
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
          <button className="ud-btn sm" onClick={() => onNavigate('integration')}>查看诊断</button>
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
          <div className="ud-kpi-label">未签到 / 晚到早退</div>
          <div className={`ud-kpi-value ${(rosterSummary?.missing || 0) + (rosterSummary?.late || 0) > 0 ? 'red' : ''}`}>
            {rosterSummary?.missing ?? totals.missing} / {rosterSummary?.late ?? (totals.late + totals.early)}
          </div>
          <div className="ud-kpi-sub">上课/请假免签 {rosterSummary?.excused ?? 0} 人</div>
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
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Users size={16} color="var(--lark-blue)" />
            <h3>{isGroupAdmin ? '本组成员实时动态' : '成员实时动态'}（{filteredRoster.length} / {rosterSummary?.total ?? 0} 人）</h3>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginLeft: 'auto' }}>
            <div className="ud-search-box" style={{ minWidth: 160, maxWidth: 220 }}>
              <Search size={13} />
              <input
                className="ud-input"
                style={{ minHeight: 30, fontSize: 12 }}
                placeholder="搜姓名/基地/工位…"
                value={rosterSearch}
                onChange={e => setRosterSearch(e.target.value)}
              />
              {rosterSearch && (
                <button type="button" className="ud-search-clear" onClick={() => setRosterSearch('')} aria-label="清空">
                  <X size={12} />
                </button>
              )}
            </div>
            <button className="ud-btn sm" onClick={load}><RefreshCw size={13} />刷新</button>
            <button className="ud-btn sm" onClick={() => onNavigate('workstations')}>
              <Armchair size={13} />工位看板
            </button>
            <button className="ud-btn sm primary" onClick={() => onNavigate('reports')}>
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
                      <MapPin size={12} color={m.hasWorkstation ? 'var(--lark-blue)' : 'var(--amber-ink)'} />
                      {m.hasWorkstation ? (
                        <span>{m.primaryLocationName}{m.primaryWorkstationLabel ? ` · ${m.primaryWorkstationLabel}` : ''}</span>
                      ) : (
                        <span style={{ color: 'var(--amber-ink)' }}>尚未绑定工位</span>
                      )}
                    </div>

                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 11, color: 'var(--ink-tertiary)' }} className="tabular">
                      <span>
                        {m.latestPunchAt ? `最近 ${formatShanghaiTime(m.latestPunchAt).slice(0, 5)}` : '今日暂无签到'}
                        {(m.todayHours > 0 || m.ongoingHours > 0) && ` · ${m.todayHours}${m.ongoingHours > 0 ? `+${m.ongoingHours}` : ''}h`}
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

      {/* Per-Base Live Attendance Breakdown */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12, flexWrap: 'wrap', gap: 10 }}>
        <h2 style={{ fontSize: 15, fontWeight: 600 }}>各基地今日明细（{data.today}）</h2>
      </div>
      {siteCards.length === 0 ? (
        <div className="ud-card">
          <div className="ud-card-body" style={{ textAlign: 'center', padding: 32, color: 'var(--ink-secondary)' }}>
            今日暂无已生效基地排班。请确认成员已绑定工位，并在「排班管理」中为对应分组启用排班规则。
          </div>
        </div>
      ) : (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))', gap: 14, marginBottom: 20 }}>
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
                  <span>未签到 <strong style={{ color: 'var(--red-ink)' }}>{site.missing}</strong></span>
                  <span>上课中 <strong style={{ color: 'var(--teal-ink)' }}>{site.inClass}</strong></span>
                  <span>请假 <strong style={{ color: 'var(--lark-blue)' }}>{site.onLeave}</strong></span>
                </div>

                {site.attentionList.length === 0 ? (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--green-ink)', background: 'var(--green-bg)', padding: '8px 10px', borderRadius: 6 }}>
                    <CheckCircle2 size={14} />本基地目前无未签到或晚到异常
                  </div>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    {site.attentionList.map((item: any, idx: number) => (
                      <div key={idx} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, padding: '7px 10px', borderRadius: 6, background: 'var(--bg-sidebar)', fontSize: 12 }}>
                        <div style={{ minWidth: 0 }}>
                          <strong>{item.userName}</strong>
                          <span style={{ color: 'var(--ink-secondary)', marginLeft: 6 }}>
                            {item.workstationLabel || '未指定工位'}
                          </span>
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                          <span className="tabular" style={{ color: 'var(--ink-secondary)' }}>
                            {item.scheduledTime} {item.kind === 'in' ? '签到' : '签退'}
                          </span>
                          <StatusTag status={item.status} />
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
            还有 <strong>{alerts.unboundWorkstationUsers.length}</strong> 位需签到成员尚未绑定工位（{alerts.unboundWorkstationUsers.slice(0, 6).map((u: any) => u.name).join('、')}{alerts.unboundWorkstationUsers.length > 6 ? ' 等' : ''}），绑定后即可自动匹配基地排班。
          </div>
          <button className="ud-btn sm primary" onClick={() => onNavigate('users')}>去绑定工位</button>
        </div>
      )}
    </div>
  );
}
