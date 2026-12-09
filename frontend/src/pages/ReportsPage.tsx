import React, { useEffect, useMemo, useState } from 'react';
import { Download, ExternalLink, MapPin, Armchair, Gem, Wifi, AlertTriangle, Search, X, Calendar } from 'lucide-react';
import { api, formatShanghaiTime } from '../api/client';
import type { AttendanceNode, BootstrapData, LocationItem } from '../types';
import { StatusTag } from '../components/StatusTag';
import { Drawer } from '../components/Drawer';
import { MonthlyCalendarView } from '../components/MonthlyCalendarView';

interface Props {
  boot: BootstrapData;
  onToast: (msg: string, type?: 'info' | 'success' | 'error') => void;
}

function addDaysIso(iso: string, days: number) {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function ReportsPage({ boot, onToast }: Props) {
  const isManager = boot.session.role !== 'user';
  const [subTab, setSubTab] = useState<'calendar' | 'eggs' | 'anomalies' | 'byLocation' | 'byUser' | 'allNodes'>(isManager ? 'eggs' : 'calendar');
  const [from, setFrom] = useState(`${boot.today.slice(0, 7)}-01`);
  const [to, setTo] = useState(boot.today);
  const [groupId, setGroupId] = useState('');
  const [locationId, setLocationId] = useState('');
  const [status, setStatus] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [calendarTargetUserId, setCalendarTargetUserId] = useState('');

  const [groups, setGroups] = useState<any[]>([]);
  const [locations, setLocations] = useState<LocationItem[]>([]);
  const [calendarUsers, setCalendarUsers] = useState<Array<{ id: string; name: string; employeeNo?: string; departmentPath?: string; researchGroup?: string }>>([]);
  const [calendarReloadKey, setCalendarReloadKey] = useState(0);
  const [report, setReport] = useState<any>(null);
  const [withdrawals, setWithdrawals] = useState<Record<string, any>>({});
  const [payingUserId, setPayingUserId] = useState('');
  const [loading, setLoading] = useState(true);

  // Inline correction appeal drawer from report row
  const [appealNode, setAppealNode] = useState<AttendanceNode | null>(null);
  const [reasonType, setReasonType] = useState('gps_drift');
  const [reasonDetail, setReasonDetail] = useState('');
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    Promise.all([
      api<{ groups: any[] }>('/api/groups'),
      api<{ locations: LocationItem[] }>('/api/locations'),
      isManager ? api<{ users: Array<{ id: string; name: string; departmentPath?: string }> }>('/api/users') : Promise.resolve({ users: [] }),
    ]).then(([g, l, u]) => {
      setGroups(g.groups);
      setLocations(l.locations);
      setCalendarUsers(u.users || []);
    }).catch(() => {});
  }, [isManager]);

  const buildQuery = () => {
    const q = new URLSearchParams({ from, to });
    if (groupId) q.set('groupId', groupId);
    if (locationId) q.set('locationId', locationId);
    if (status) q.set('status', status);
    return q.toString();
  };

  const isSingleMonth = from.slice(0, 7) === to.slice(0, 7);
  const activeMonth = isSingleMonth ? from.slice(0, 7) : '';
  const isCompletedMonth = Boolean(activeMonth && activeMonth < boot.today.slice(0, 7));

  const load = async () => {
    setLoading(true);
    try {
      const [res, wRes] = await Promise.all([
        api(`/api/reports?${buildQuery()}`),
        isSingleMonth ? api<{ withdrawals: Record<string, any> }>(`/api/withdrawals?month=${encodeURIComponent(activeMonth)}`).catch(() => ({ withdrawals: {} })) : Promise.resolve({ withdrawals: {} }),
      ]);
      setReport(res);
      setWithdrawals(wRes.withdrawals || {});
    } catch (e: any) {
      onToast(e.message || '生成签到报告失败', 'error');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { load(); }, [from, to, groupId, locationId, status]);

  const setPreset = (kind: 'today' | 'week' | 'month' | 'prevMonth' | '30d') => {
    const t = boot.today;
    if (kind === 'today') { setFrom(t); setTo(t); }
    else if (kind === 'week') {
      const day = new Date(`${t}T12:00:00Z`).getUTCDay();
      setFrom(addDaysIso(t, -(day === 0 ? 6 : day - 1)));
      setTo(t);
    } else if (kind === 'month') {
      setFrom(`${t.slice(0, 7)}-01`);
      setTo(t);
    } else if (kind === 'prevMonth') {
      const [y, m] = t.slice(0, 7).split('-').map(Number);
      const first = new Date(Date.UTC(y, m - 2, 1));
      const last = new Date(Date.UTC(y, m - 1, 0));
      setFrom(first.toISOString().slice(0, 10));
      setTo(last.toISOString().slice(0, 10));
    } else {
      setFrom(addDaysIso(t, -29));
      setTo(t);
    }
  };

  const handleMarkPaid = async (userId: string, userName: string, amount: number) => {
    if (!activeMonth || payingUserId) return;
    if (!confirm(`确认已向 ${userName} 发放 ${activeMonth} 的 ${amount} 灵石？`)) return;
    setPayingUserId(userId);
    try {
      await api('/api/withdrawals/mark-paid', { userId, month: activeMonth });
      onToast(`已标记 ${userName}（${activeMonth}）为已发放`, 'success');
      await load();
    } catch (e: any) {
      onToast(e.message || '操作失败', 'error');
    } finally {
      setPayingUserId('');
    }
  };

  const openMemberCalendar = (userId: string) => {
    setCalendarTargetUserId(userId);
    setSubTab('calendar');
  };

  const normalizedQuery = searchQuery.trim().toLowerCase();
  const filteredByUser = useMemo(() => {
    const list = report?.byUser || [];
    if (!normalizedQuery) return list;
    return list.filter((u: any) =>
      [u.name, u.employeeNo, u.researchGroup, u.advisorName, u.primaryLocationName, u.primaryWorkstationLabel]
        .filter(Boolean)
        .some(v => String(v).toLowerCase().includes(normalizedQuery)),
    );
  }, [report, normalizedQuery]);

  const filteredAnomalies = useMemo(() => {
    const list = report?.anomalies || [];
    if (!normalizedQuery) return list;
    return list.filter((n: any) =>
      [n.userName, n.employeeNo, n.locationName, n.workstationLabel]
        .filter(Boolean)
        .some(v => String(v).toLowerCase().includes(normalizedQuery)),
    );
  }, [report, normalizedQuery]);

  const filteredNodes = useMemo(() => {
    const list = report?.nodes || [];
    if (!normalizedQuery) return list;
    return list.filter((n: any) =>
      [n.userName, n.employeeNo, n.locationName, n.workstationLabel]
        .filter(Boolean)
        .some(v => String(v).toLowerCase().includes(normalizedQuery)),
    );
  }, [report, normalizedQuery]);

  const handleSelfWithdraw = async () => {
    if (!activeMonth) return;
    try {
      await api('/api/withdrawals/request', { month: activeMonth });
      onToast(`已提交 ${activeMonth} 灵石提现申请`, 'success');
      await load();
    } catch (e: any) {
      onToast(e.message || '申请提现失败', 'error');
    }
  };

  const handleSubmitAppeal = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!appealNode) return;
    setSubmitting(true);
    try {
      await api('/api/corrections', {
        date: appealNode.date,
        segmentIndex: appealNode.segmentIndex,
        kind: appealNode.kind,
        reasonType,
        reasonDetail,
        requestedTime: appealNode.scheduledTime,
      });
      onToast('补签申诉已提交', 'success');
      setAppealNode(null);
      setCalendarReloadKey(k => k + 1);
      await load();
    } catch (err: any) {
      onToast(err.message, 'error');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div>
      {/* Sub-tabs */}
      <div className="ud-tabs">
        <button className={`ud-tab ${subTab === 'calendar' ? 'active' : ''}`} onClick={() => setSubTab('calendar')}>
          📅 {isManager ? '个人月历' : '月度日历'}
        </button>
        <button className={`ud-tab ${subTab === 'eggs' ? 'active' : ''}`} onClick={() => setSubTab('eggs')}>
          <Gem size={13} style={{ marginRight: 4, verticalAlign: -2 }} />灵石提现结算（{report?.totals?.eggLabel ?? 0} 灵石）
        </button>
        <button className={`ud-tab ${subTab === 'anomalies' ? 'active' : ''}`} onClick={() => setSubTab('anomalies')}>
          异常明细（{filteredAnomalies.length}）
        </button>
        {isManager && (
          <button className={`ud-tab ${subTab === 'byLocation' ? 'active' : ''}`} onClick={() => setSubTab('byLocation')}>
            按基地（{report?.byLocation?.length ?? 0}）
          </button>
        )}
        {isManager && (
          <button className={`ud-tab ${subTab === 'byUser' ? 'active' : ''}`} onClick={() => setSubTab('byUser')}>
            按成员（{filteredByUser.length}）
          </button>
        )}
        <button className={`ud-tab ${subTab === 'allNodes' ? 'active' : ''}`} onClick={() => setSubTab('allNodes')}>
          全部流水（{filteredNodes.length}）
        </button>
      </div>

      {subTab === 'calendar' ? (
        <MonthlyCalendarView
          boot={boot}
          users={calendarUsers}
          initialUserId={calendarTargetUserId}
          reloadKey={calendarReloadKey}
          onToast={onToast}
          onOpenAppeal={node => {
            setAppealNode(node);
            setReasonType('gps_drift');
            setReasonDetail('');
          }}
        />
      ) : (
        <>
      {/* Clean Two-Row Search & Filter Card */}
      <div className="report-filter-card" data-tour="report-search">
        <div className="report-filter-row">
          {isManager && (
            <div className="ud-search-box">
              <Search size={14} />
              <input
                className="ud-input"
                placeholder="搜索姓名、工号、课题组或工位…"
                value={searchQuery}
                onChange={e => setSearchQuery(e.target.value)}
              />
              {searchQuery && (
                <button type="button" className="ud-search-clear" onClick={() => setSearchQuery('')} aria-label="清空搜索">
                  <X size={13} />
                </button>
              )}
            </div>
          )}

          <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap' }}>
            <button className="ud-btn sm" onClick={() => setPreset('today')}>今日</button>
            <button className="ud-btn sm" onClick={() => setPreset('week')}>本周</button>
            <button className="ud-btn sm" onClick={() => setPreset('month')}>本月</button>
            <button className="ud-btn sm" onClick={() => setPreset('prevMonth')}>上月</button>
            <button className="ud-btn sm" onClick={() => setPreset('30d')}>近30天</button>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <input type="date" className="ud-input" style={{ width: 136 }} value={from} onChange={e => setFrom(e.target.value)} />
            <span style={{ color: 'var(--ink-tertiary)', fontSize: 12 }}>至</span>
            <input type="date" className="ud-input" style={{ width: 136 }} value={to} onChange={e => setTo(e.target.value)} />
          </div>
        </div>

        <div className="report-filter-row">
          {isManager && (
            <select className="ud-select" style={{ width: 132 }} value={groupId} onChange={e => setGroupId(e.target.value)}>
              <option value="">全部分组</option>
              {groups.map(g => <option key={g.id} value={g.id}>{g.name}</option>)}
            </select>
          )}
          <select className="ud-select" style={{ width: 142 }} value={locationId} onChange={e => setLocationId(e.target.value)}>
            <option value="">全部基地</option>
            {locations.map(l => <option key={l.id} value={l.id}>{l.shortName}</option>)}
          </select>
          <select className="ud-select" style={{ width: 118 }} value={status} onChange={e => setStatus(e.target.value)}>
            <option value="">全部状态</option>
            <option value="missing">未签到</option>
            <option value="late">晚到</option>
            <option value="early">提前签退</option>
            <option value="normal">正常</option>
            <option value="in_class">上课中</option>
            <option value="on_leave">已请假</option>
          </select>

          {normalizedQuery && (
            <span className="ud-tag blue">匹配 {filteredByUser.length} / {report?.byUser?.length ?? 0} 人</span>
          )}

          <div style={{ display: 'flex', gap: 6, marginLeft: 'auto', flexWrap: 'wrap' }}>
            {!boot.session.previewing && (
              <>
                <a className="ud-btn sm primary" href={`/api/reports/eggs.csv?${buildQuery()}`} download>
                  <Download size={13} />灵石结算 CSV
                </a>
                <a className="ud-btn sm" href={`/api/reports.csv?${buildQuery()}`} download>
                  <Download size={13} />明细 CSV
                </a>
              </>
            )}
            {boot.integration.ledgerUrl && (
              <a className="ud-btn sm" href={boot.integration.ledgerUrl} target="_blank" rel="noopener noreferrer">
                <ExternalLink size={13} />飞书台账
              </a>
            )}
          </div>
        </div>
      </div>

      {/* Focused 4-Card KPI Strip (Zero money mentions) */}
      {report && (
        <div className="ud-kpi-grid">
          <div className="ud-kpi">
            <div className="ud-kpi-label" style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
              <Gem size={13} color="var(--purple-ink)" />区间累计灵石
            </div>
            <div className="ud-kpi-value" style={{ color: 'var(--purple-ink)' }}>
              {report.totals.eggLabel} 灵石
            </div>
            <div className="ud-kpi-sub tabular">
              累计 {report.totals.totalHours}h · 下月初提现
            </div>
          </div>
          <div className="ud-kpi">
            <div className="ud-kpi-label">综合出勤率</div>
            <div className="ud-kpi-value blue">{report.totals.attendanceRate !== null ? `${report.totals.attendanceRate}%` : '—'}</div>
            <div className="ud-kpi-sub">正常 {report.totals.normal} · 补签 {report.totals.corrected}</div>
          </div>
          <div className="ud-kpi">
            <div className="ud-kpi-label">未签到 / 晚到早退</div>
            <div className={`ud-kpi-value ${report.totals.missing > 0 ? 'red' : report.totals.late + report.totals.early > 0 ? 'amber' : ''}`}>
              {report.totals.missing} / {report.totals.late + report.totals.early}
            </div>
            <div className="ud-kpi-sub">点击成员姓名可查月历</div>
          </div>
          <div className="ud-kpi">
            <div className="ud-kpi-label">上课中 / 已请假</div>
            <div className="ud-kpi-value">{report.totals.inClass} / {report.totals.onLeave}</div>
            <div className="ud-kpi-sub">自动免签不计异常</div>
          </div>
        </div>
      )}

      <div className="ud-card">
        {loading || !report ? (
          <div className="ud-card-body" style={{ textAlign: 'center', padding: 40, color: 'var(--ink-secondary)' }}>正在统计报告…</div>
        ) : subTab === 'eggs' ? (
          <div>
            <div style={{ padding: '11px 16px', borderBottom: '1px solid var(--border-subtle)', fontSize: 12, color: 'var(--ink-secondary)', display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'center' }}>
              <span>按打卡基地核算灵石：当日累计满 8h 拿满基地日上限（超过 2h 按比例，≤ 2h 不计）；签到彩蛋额外 +1 灵石，下月初开放提现。</span>
            </div>
            <div className="ud-table-wrap desktop-only-table">
              <table className="ud-table">
                <thead>
                  <tr>
                    <th>成员 / 身份</th>
                    <th>主基地日上限</th>
                    <th>累计工时</th>
                    <th>满 8h / 比例天数</th>
                    <th>工时 + 彩蛋</th>
                    <th>合计灵石</th>
                    {isSingleMonth && <th>提现 / 发放</th>}
                  </tr>
                </thead>
                <tbody>
                  {filteredByUser.length === 0 ? (
                    <tr><td colSpan={isSingleMonth ? 7 : 6} style={{ textAlign: 'center', padding: 36, color: 'var(--ink-secondary)' }}>未找到匹配的成员记录</td></tr>
                  ) : [...filteredByUser]
                    .sort((a: any, b: any) => (b.eggs || 0) - (a.eggs || 0) || b.totalHours - a.totalHours || a.name.localeCompare(b.name, 'zh-CN'))
                    .map((u: any) => {
                      const w = withdrawals[u.userId];
                      return (
                      <tr key={u.userId}>
                        <td>
                          <button
                            type="button"
                            className="ud-btn text sm"
                            style={{ padding: 0, height: 'auto', fontWeight: 600, fontSize: 13, color: 'var(--ink-primary)' }}
                            onClick={() => openMemberCalendar(u.userId)}
                            title="查看该成员月度日历"
                          >
                            {u.name} <Calendar size={11} style={{ marginLeft: 3, color: 'var(--lark-blue)' }} />
                          </button>
                          {u.exemptAttendance && <span className="ud-tag purple" style={{ marginLeft: 4 }}>免签</span>}
                          {u.networkAnomalies > 0 && <span className="ud-tag amber" style={{ marginLeft: 4 }}>网络异常 {u.networkAnomalies}</span>}
                          <div style={{ fontSize: 11, color: 'var(--ink-secondary)' }}>
                            {u.employeeNo || '—'} · {boot.memberTypeLabels[u.memberType] || u.memberType}
                          </div>
                        </td>
                        <td>
                          <div style={{ fontSize: 12, fontWeight: 500 }}>
                            {u.primaryLocationName || '—'}
                            <span className="ud-tag purple tabular" style={{ marginLeft: 6, fontSize: 10 }}>{u.primaryEggUnitRmb ?? 50} 灵石/天</span>
                          </div>
                          <div style={{ fontSize: 11, color: 'var(--ink-secondary)' }}>{u.primaryWorkstationLabel || ''}</div>
                        </td>
                        <td className="tabular">{u.totalHours.toFixed(1)} h</td>
                        <td className="tabular">
                          <span style={{ color: u.fullDays ? 'var(--green-ink)' : 'var(--ink-tertiary)', fontWeight: u.fullDays ? 600 : 400 }}>{u.fullDays}</span>
                          {' / '}
                          <span style={{ color: u.partialDays ? 'var(--purple-ink)' : 'var(--ink-tertiary)' }}>{u.partialDays}</span>
                          <span style={{ fontSize: 11, color: 'var(--ink-tertiary)' }}> 天</span>
                        </td>
                        <td className="tabular" style={{ fontSize: 12 }}>
                          <span>{Number(u.workEggs ?? u.eggs ?? 0).toFixed(Number(u.workEggs ?? 0) % 1 === 0 ? 0 : 2)}</span>
                          {Number(u.bonusEggs || 0) > 0 && (
                            <span className="ud-tag amber" style={{ marginLeft: 4 }}>+{u.bonusEggs}</span>
                          )}
                        </td>
                        <td className="tabular">
                          <strong style={{ color: u.eggs > 0 ? 'var(--purple-ink)' : 'var(--ink-tertiary)', display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                            <Gem size={12} />{u.eggLabel} 灵石
                          </strong>
                        </td>
                        {isSingleMonth && (
                          <td>
                            {w?.status === 'paid' ? (
                              <span className="ud-tag green">已发放</span>
                            ) : w?.status === 'requested' ? (
                              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                                <span className="ud-tag blue">已申请提现</span>
                                {isManager && !boot.session.previewing && (
                                  <button
                                    type="button"
                                    className="ud-btn text sm"
                                    disabled={payingUserId === u.userId}
                                    onClick={() => handleMarkPaid(u.userId, u.name, u.eggs)}
                                  >
                                    标记已发放
                                  </button>
                                )}
                              </div>
                            ) : !isCompletedMonth ? (
                              <span style={{ fontSize: 11, color: 'var(--ink-tertiary)' }}>下月初可提现</span>
                            ) : u.eggs <= 0 ? (
                              <span style={{ fontSize: 11, color: 'var(--ink-tertiary)' }}>—</span>
                            ) : (
                              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                                {u.userId === boot.session.userId && !boot.session.previewing && (
                                  <button type="button" className="ud-btn sm primary" onClick={handleSelfWithdraw}>
                                    申请提现
                                  </button>
                                )}
                                {isManager && !boot.session.previewing && (
                                  <button
                                    type="button"
                                    className="ud-btn text sm"
                                    disabled={payingUserId === u.userId}
                                    onClick={() => handleMarkPaid(u.userId, u.name, u.eggs)}
                                  >
                                    直接标记发放
                                  </button>
                                )}
                              </div>
                            )}
                          </td>
                        )}
                      </tr>
                    );
                    })}
                  {filteredByUser.length > 0 && !normalizedQuery && (
                    <tr style={{ background: 'var(--bg-sidebar)', fontWeight: 600 }}>
                      <td colSpan={2}>合计（{report.byUser.length} 人）</td>
                      <td className="tabular">{report.totals.totalHours.toFixed(1)} h</td>
                      <td className="tabular">{report.totals.fullDays} / {report.totals.partialDays} 天</td>
                      <td className="tabular">
                        {Number(report.totals.workEggs ?? 0).toFixed(Number(report.totals.workEggs ?? 0) % 1 === 0 ? 0 : 2)}
                        {Number(report.totals.bonusEggs || 0) > 0 && ` + ${report.totals.bonusEggs}`}
                      </td>
                      <td className="tabular" style={{ color: 'var(--purple-ink)' }}>
                        {report.totals.eggLabel} 灵石
                      </td>
                      {isSingleMonth && <td />}
                    </tr>
                  )}
                </tbody>
              </table>
            </div>

            {/* Mobile Card List for Spirit Stone Settlement */}
            <div className="mobile-card-list">
              {filteredByUser.length === 0 ? (
                <div style={{ textAlign: 'center', padding: 28, color: 'var(--ink-secondary)', fontSize: 13 }}>未找到匹配的成员记录</div>
              ) : [...filteredByUser]
                .sort((a: any, b: any) => (b.eggs || 0) - (a.eggs || 0) || b.totalHours - a.totalHours || a.name.localeCompare(b.name, 'zh-CN'))
                .map((u: any) => {
                  const w = withdrawals[u.userId];
                  return (
                    <div key={u.userId} className="mobile-row-card">
                      <div className="mobile-row-head">
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                          <button
                            type="button"
                            className="ud-btn text sm"
                            style={{ padding: 0, height: 'auto', fontWeight: 600, fontSize: 14, color: 'var(--ink-primary)' }}
                            onClick={() => openMemberCalendar(u.userId)}
                          >
                            {u.name} <Calendar size={12} style={{ marginLeft: 3, color: 'var(--lark-blue)' }} />
                          </button>
                          {u.exemptAttendance && <span className="ud-tag purple">免签</span>}
                          {u.networkAnomalies > 0 && <span className="ud-tag amber">网异{u.networkAnomalies}</span>}
                        </div>
                        <strong className="tabular" style={{ color: u.eggs > 0 ? 'var(--purple-ink)' : 'var(--ink-tertiary)', display: 'inline-flex', alignItems: 'center', gap: 3, fontSize: 15 }}>
                          <Gem size={13} />{u.eggLabel} 灵石
                        </strong>
                      </div>
                      <div className="mobile-row-meta tabular">
                        <span>{u.primaryLocationName || '未绑基地'}（满8h得{u.primaryEggUnitRmb ?? 50}）</span>
                        <span>累计 {u.totalHours.toFixed(1)}h</span>
                        <span>满8h {u.fullDays}天 · 比例 {u.partialDays}天</span>
                        {Number(u.bonusEggs || 0) > 0 && <span className="ud-tag amber">彩蛋+{u.bonusEggs}</span>}
                      </div>
                      {isSingleMonth && (
                        <div className="mobile-row-foot">
                          <span style={{ fontSize: 11, color: 'var(--ink-tertiary)' }}>
                            {w?.status === 'paid' ? '已发放' : w?.status === 'requested' ? '已申请提现' : !isCompletedMonth ? '下月初可提现' : '待提现'}
                          </span>
                          <div style={{ display: 'flex', gap: 6 }}>
                            {w?.status === 'paid' ? (
                              <span className="ud-tag green">已发放</span>
                            ) : w?.status === 'requested' && isManager && !boot.session.previewing ? (
                              <button type="button" className="ud-btn sm primary" disabled={payingUserId === u.userId} onClick={() => handleMarkPaid(u.userId, u.name, u.eggs)}>
                                标记已发放
                              </button>
                            ) : isCompletedMonth && u.eggs > 0 ? (
                              <>
                                {u.userId === boot.session.userId && !boot.session.previewing && (
                                  <button type="button" className="ud-btn sm primary" onClick={handleSelfWithdraw}>申请提现</button>
                                )}
                                {isManager && !boot.session.previewing && (
                                  <button type="button" className="ud-btn sm" disabled={payingUserId === u.userId} onClick={() => handleMarkPaid(u.userId, u.name, u.eggs)}>
                                    标记发放
                                  </button>
                                )}
                              </>
                            ) : null}
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
            </div>
          </div>
        ) : (subTab === 'anomalies' || subTab === 'allNodes') ? (
          <>
          <div className="ud-table-wrap desktop-only-table">
            <table className="ud-table">
              <thead>
                <tr>
                  <th>日期 / 时段</th>
                  <th>成员（工号·身份）</th>
                  <th>应签到基地与工位</th>
                  <th>状态</th>
                  <th>实际时间 / 距离与说明</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {(subTab === 'anomalies' ? filteredAnomalies : filteredNodes).length === 0 ? (
                  <tr><td colSpan={6} style={{ textAlign: 'center', padding: 40, color: 'var(--ink-secondary)' }}>
                    {normalizedQuery ? '未找到匹配该关键词的记录' : '当前筛选条件下暂无记录'}
                  </td></tr>
                ) : (subTab === 'anomalies' ? filteredAnomalies : filteredNodes).map((n: AttendanceNode) => (
                  <tr key={n.key}>
                    <td className="tabular">
                      <div><strong>{n.date}</strong></div>
                      <div style={{ fontSize: 12, color: 'var(--ink-secondary)' }}>
                        {n.scheduledStart}–{n.scheduledEnd} · {n.kind === 'in' ? '签到' : '签退'}
                      </div>
                    </td>
                    <td>
                      <div><strong>{n.userName}</strong></div>
                      <div style={{ fontSize: 11, color: 'var(--ink-secondary)' }}>
                        {n.employeeNo || boot.memberTypeLabels[n.memberType]} {n.researchGroup ? `· ${n.researchGroup}` : ''}
                      </div>
                    </td>
                    <td>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 5, fontWeight: 500, fontSize: 13 }}>
                        <MapPin size={13} color={n.locationColor} />
                        {n.locationName}
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 11, color: 'var(--ink-secondary)', marginTop: 2 }}>
                        <Armchair size={12} />
                        {n.workstationLabel || '未指定工位'}
                      </div>
                    </td>
                    <td>
                      <StatusTag status={n.status} text={n.status === 'pending' ? (n.kind === 'in' ? '待签到' : '待签退') : undefined} />
                      {n.record?.source === 'manual_correction' && (
                        <div style={{ marginTop: 3 }}><span className="ud-tag blue">已补签修正</span></div>
                      )}
                    </td>
                    <td style={{ fontSize: 12, color: 'var(--ink-secondary)' }}>
                      {n.record ? (
                        <>
                          <div className="tabular" style={{ color: 'var(--ink-primary)', fontWeight: 500 }}>
                            {formatShanghaiTime(n.record.punchedAt)}
                            {n.record.distance !== null && ` · 距中心 ${n.record.distance}m (±${n.record.accuracy}m)`}
                          </div>
                          {n.record.gpsTolerantUsed && <span className="ud-tag teal" style={{ marginTop: 2 }}>室内宽容</span>}
                          {n.record.clientSubnet && (
                            <div className="tabular" style={{ fontSize: 11, color: 'var(--ink-secondary)', display: 'flex', alignItems: 'center', gap: 4, marginTop: 2 }}>
                              <Wifi size={11} />{n.record.clientSubnet}{n.record.networkType ? ` · ${n.record.networkType}` : ''}
                            </div>
                          )}
                          {n.record.networkAnomaly && (
                            <div style={{ marginTop: 3 }}>
                              <span className="ud-tag amber" style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                                <AlertTriangle size={11} />网络异常：{n.record.networkAnomalyReason}
                              </span>
                            </div>
                          )}
                          {n.record.note && <div style={{ marginTop: 2 }}>{n.record.note}</div>}
                        </>
                      ) : n.status === 'in_class' ? (
                        <span>上课中：{n.courses.map(c => `${c.courseName}${c.classroom ? `(${c.classroom})` : ''}`).join('、')}</span>
                      ) : n.status === 'on_leave' ? (
                        <span>飞书请假审批通过免签</span>
                      ) : (
                        <span>未签到</span>
                      )}
                    </td>
                    <td>
                      {n.userId === boot.session.userId && ['missing', 'late', 'early'].includes(n.status) && !n.correction ? (
                        <button
                          className="ud-btn text sm"
                          onClick={() => { setAppealNode(n); setReasonType('gps_drift'); setReasonDetail(''); }}
                        >
                          申请补签
                        </button>
                      ) : n.correction ? (
                        <span className="ud-tag gray">申诉：{n.correction.status === 'pending' ? '待审' : n.correction.status === 'approved' ? '已过' : '驳回'}</span>
                      ) : '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* Mobile Card List for Anomalies / All Nodes */}
          <div className="mobile-card-list">
            {(subTab === 'anomalies' ? filteredAnomalies : filteredNodes).length === 0 ? (
              <div style={{ textAlign: 'center', padding: 28, color: 'var(--ink-secondary)', fontSize: 13 }}>
                {normalizedQuery ? '未找到匹配该关键词的记录' : '当前筛选条件下暂无记录'}
              </div>
            ) : (subTab === 'anomalies' ? filteredAnomalies : filteredNodes).map((n: AttendanceNode) => (
              <div key={n.key} className="mobile-row-card">
                <div className="mobile-row-head">
                  <div>
                    <strong style={{ fontSize: 14 }}>{n.userName}</strong>
                    <span className="tabular" style={{ fontSize: 11, color: 'var(--ink-secondary)', marginLeft: 6 }}>
                      {n.date} {n.scheduledStart}–{n.scheduledEnd} {n.kind === 'in' ? '签' : '退'}
                    </span>
                  </div>
                  <StatusTag status={n.status} text={n.status === 'pending' ? (n.kind === 'in' ? '待签到' : '待签退') : undefined} />
                </div>
                <div className="mobile-row-meta">
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                    <MapPin size={12} color={n.locationColor} />{n.locationName}{n.workstationLabel ? ` · ${n.workstationLabel}` : ''}
                  </span>
                  {n.record ? (
                    <span className="tabular">
                      实签 {formatShanghaiTime(n.record.punchedAt).slice(0, 5)}
                      {n.record.distance !== null ? ` · ${n.record.distance}m` : ''}
                    </span>
                  ) : n.status === 'in_class' ? (
                    <span>上课中：{n.courses.map(c => c.courseName).join('、')}</span>
                  ) : n.status === 'on_leave' ? (
                    <span>请假免签</span>
                  ) : null}
                </div>
                {n.record?.networkAnomaly && (
                  <div>
                    <span className="ud-tag amber" style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                      <AlertTriangle size={11} />网络异常：{n.record.networkAnomalyReason}
                    </span>
                  </div>
                )}
                {(n.userId === boot.session.userId && ['missing', 'late', 'early'].includes(n.status) && !n.correction) || n.correction ? (
                  <div className="mobile-row-foot">
                    <span style={{ fontSize: 11, color: 'var(--ink-tertiary)' }}>{n.record?.note || ''}</span>
                    {n.userId === boot.session.userId && ['missing', 'late', 'early'].includes(n.status) && !n.correction ? (
                      <button className="ud-btn sm primary" onClick={() => { setAppealNode(n); setReasonType('gps_drift'); setReasonDetail(''); }}>
                        申请补签
                      </button>
                    ) : n.correction ? (
                      <span className="ud-tag gray">申诉：{n.correction.status === 'pending' ? '待审' : n.correction.status === 'approved' ? '已过' : '驳回'}</span>
                    ) : null}
                  </div>
                ) : null}
              </div>
            ))}
          </div>
          </>
        ) : subTab === 'byLocation' ? (
          <div className="ud-table-wrap">
            <table className="ud-table">
              <thead>
                <tr>
                  <th>工作基地 / 地点</th>
                  <th>出勤率</th>
                  <th>应签到</th>
                  <th>正常</th>
                  <th>晚到</th>
                  <th>提前签退</th>
                  <th>未签到</th>
                  <th>上课中 / 请假</th>
                  <th>室内宽容</th>
                </tr>
              </thead>
              <tbody>
                {report.byLocation.map((loc: any) => (
                  <tr key={loc.locationId || loc.locationName}>
                    <td>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <span style={{ width: 10, height: 10, borderRadius: 3, background: loc.locationColor }} />
                        <strong>{loc.locationName}</strong>
                      </div>
                    </td>
                    <td className="tabular"><strong>{loc.attendanceRate !== null ? `${loc.attendanceRate}%` : '—'}</strong></td>
                    <td className="tabular">{loc.expected}</td>
                    <td className="tabular" style={{ color: 'var(--green-ink)' }}>{loc.normal}</td>
                    <td className="tabular" style={{ color: loc.late ? 'var(--amber-ink)' : undefined }}>{loc.late}</td>
                    <td className="tabular" style={{ color: loc.early ? 'var(--amber-ink)' : undefined }}>{loc.early}</td>
                    <td className="tabular" style={{ color: loc.missing ? 'var(--red-ink)' : undefined, fontWeight: loc.missing ? 600 : 400 }}>{loc.missing}</td>
                    <td className="tabular">{loc.inClass} / {loc.onLeave}</td>
                    <td className="tabular">{loc.tolerantPunches}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="ud-table-wrap">
            <table className="ud-table">
              <thead>
                <tr>
                  <th>成员 / 身份</th>
                  <th>主基地与工位</th>
                  <th>导师 / 课题组</th>
                  <th>出勤率</th>
                  <th>累计工时 / 灵石</th>
                  <th>正常 / 晚到 / 提前签退 / 未签到</th>
                  <th>上课中 / 请假 / 补签</th>
                </tr>
              </thead>
              <tbody>
                {filteredByUser.length === 0 ? (
                  <tr><td colSpan={7} style={{ textAlign: 'center', padding: 36, color: 'var(--ink-secondary)' }}>未找到匹配的成员</td></tr>
                ) : filteredByUser.map((u: any) => (
                  <tr key={u.userId}>
                    <td>
                      <button
                        type="button"
                        className="ud-btn text sm"
                        style={{ padding: 0, height: 'auto', fontWeight: 600, fontSize: 13, color: 'var(--ink-primary)' }}
                        onClick={() => openMemberCalendar(u.userId)}
                        title="查看该成员月度日历"
                      >
                        {u.name} <Calendar size={11} style={{ marginLeft: 3, color: 'var(--lark-blue)' }} />
                      </button>
                      {u.exemptAttendance && <span className="ud-tag purple" style={{ marginLeft: 4 }}>免签</span>}
                      <div style={{ fontSize: 11, color: 'var(--ink-secondary)' }}>
                        {u.employeeNo || '—'} · {boot.memberTypeLabels[u.memberType] || u.memberType}
                      </div>
                    </td>
                    <td>
                      <div style={{ fontSize: 12, fontWeight: 500 }}>{u.primaryLocationName || '未绑定'}</div>
                      <div style={{ fontSize: 11, color: 'var(--ink-secondary)' }}>{u.primaryWorkstationLabel || ''}</div>
                    </td>
                    <td style={{ fontSize: 12, color: 'var(--ink-secondary)' }}>
                      <div>{u.advisorName || '—'}</div>
                      <div>{u.researchGroup || ''}</div>
                    </td>
                    <td className="tabular"><strong>{u.attendanceRate !== null ? `${u.attendanceRate}%` : '—'}</strong></td>
                    <td className="tabular">
                      <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                        <strong style={{ color: 'var(--purple-ink)', display: 'inline-flex', alignItems: 'center', gap: 2 }}><Gem size={12} />{u.eggLabel} 灵石</strong>
                      </div>
                      <div style={{ fontSize: 11, color: 'var(--ink-secondary)' }}>{u.totalHours.toFixed(1)} h</div>
                    </td>
                    <td className="tabular">
                      <span style={{ color: 'var(--green-ink)' }}>{u.normal}</span> /{' '}
                      <span style={{ color: u.late ? 'var(--amber-ink)' : undefined }}>{u.late}</span> /{' '}
                      <span style={{ color: u.early ? 'var(--amber-ink)' : undefined }}>{u.early}</span> /{' '}
                      <span style={{ color: u.missing ? 'var(--red-ink)' : undefined, fontWeight: u.missing ? 600 : 400 }}>{u.missing}</span>
                    </td>
                    <td className="tabular">{u.inClass} / {u.onLeave} / {u.corrected}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
        </>
      )}

      {/* Inline Appeal Drawer */}
      <Drawer
        open={Boolean(appealNode)}
        title="发起补签 / 异常申诉"
        subtitle={appealNode ? `${appealNode.date} · ${appealNode.locationName}（${appealNode.workstationLabel || '未指定工位'}）` : ''}
        onClose={() => setAppealNode(null)}
        footer={
          <>
            <button type="button" className="ud-btn" onClick={() => setAppealNode(null)}>取消</button>
            <button type="submit" form="report-appeal-form" className="ud-btn primary" disabled={submitting}>提交审核</button>
          </>
        }
      >
        <form id="report-appeal-form" onSubmit={handleSubmitAppeal}>
          <div className="ud-field">
            <label className="ud-field-label">申诉原因</label>
            <select className="ud-select" value={reasonType} onChange={e => setReasonType(e.target.value)}>
              {Object.entries(boot.correctionReasons).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
            </select>
          </div>
          <div className="ud-field">
            <label className="ud-field-label">详细说明 *</label>
            <textarea className="ud-textarea" value={reasonDetail} onChange={e => setReasonDetail(e.target.value)} required placeholder="请说明具体情况，分组负责人或管理员审核通过后状态自动转为正常" />
          </div>
        </form>
      </Drawer>
    </div>
  );
}
