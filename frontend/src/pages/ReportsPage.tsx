import { CorrectionArea } from '../components/CorrectionArea';
import { SeatMapLink } from '../components/SeatMap';
import { MobileDate, MobileSearch, useMobile, useVisibleRows } from '../components/MobileUI';
import { labelsFor } from '../terms';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, Download, ExternalLink, MapPin, Gem, Wifi, AlertTriangle, Search, X, Calendar } from 'lucide-react';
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
  const requestedDay = /^#reports\/day\/(\d{4}-\d{2}-\d{2})$/.exec(location.hash)?.[1];
  const linkedDay = requestedDay && Number.isFinite(Date.parse(requestedDay)) &&
    new Date(requestedDay).toISOString().slice(0, 10) === requestedDay ? requestedDay : '';
  const firstMonth = (linkedDay || boot.today).slice(0, 7);
  const [subTab, setSubTab] = useState<'calendar' | 'eggs' | 'anomalies' | 'byLocation' | 'byUser' | 'allNodes'>(location.hash === '#reports/appeal' ? 'anomalies' : isManager && !linkedDay ? 'eggs' : 'calendar');
  const [from, setFrom] = useState(firstMonth + '-01');
  const [to, setTo] = useState(() => {
    if (firstMonth === boot.today.slice(0, 7)) return boot.today;
    const [y, m] = firstMonth.split('-').map(Number);
    return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
  });
  const labels = labelsFor(boot, from, to);
  const [actionableOnly, setActionableOnly] = useState(location.hash === '#reports/appeal');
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
  const [withdrawing, setWithdrawing] = useState(false);
  const [loading, setLoading] = useState(true);

  // Inline correction appeal drawer from report row
  const [appealNode, setAppealNode] = useState<AttendanceNode | null>(null);
  const [reasonType, setReasonType] = useState('gps_drift');
  const [reasonDetail, setReasonDetail] = useState('');
  const [requestedTime, setRequestedTime] = useState('');
  const [useCoupon, setUseCoupon] = useState(false);
  const [myCoupons, setMyCoupons] = useState(0);
  const [submitting, setSubmitting] = useState(false);

  const openAppealDrawer = (node: AttendanceNode) => {
    setAppealNode(node);
    setReasonType('gps_drift');
    setReasonDetail('');
    setRequestedTime(node.scheduledTime);
    setUseCoupon(false);
    api<any>('/api/checkin/today')
      .then(res => setMyCoupons(Number(res?.eggSummary?.cultivation?.makeupCoupons || 0)))
      .catch(() => {});
  };

  useEffect(() => {
    Promise.all([
      api<{ groups: any[] }>('/api/groups'),
      api<{ locations: LocationItem[] }>('/api/locations'),
      isManager ? api<{ users: Array<{ id: string; name: string; departmentPath?: string }> }>('/api/users') : Promise.resolve({ users: [] }),
    ]).then(([g, l, u]) => {
      setGroups(g.groups);
      setLocations(l.locations);
      setCalendarUsers(u.users || []);
    }).catch(() => {
      onToast('筛选选项加载失败，请刷新重试', 'error');
    });
  }, [isManager]);

  const buildQuery = () => {
    const q = new URLSearchParams({ from, to });
    if (groupId) q.set('groupId', groupId);
    if (locationId) q.set('locationId', locationId);
    if (status) q.set('status', status);
    if (searchQuery.trim()) q.set('search', searchQuery.trim());
    return q.toString();
  };

  const isSingleMonth = from.slice(0, 7) === to.slice(0, 7);
  const activeMonth = isSingleMonth ? from.slice(0, 7) : '';
  const calendarMonth = activeMonth || boot.today.slice(0, 7);
  const changeCalendarMonth = (month: string) => {
    const [year, number] = month.split('-').map(Number);
    setFrom(month + '-01');
    setTo(month === boot.today.slice(0, 7) ? boot.today : new Date(Date.UTC(year, number, 0)).toISOString().slice(0, 10));
  };
  const isCompletedMonth = Boolean(activeMonth && activeMonth < boot.today.slice(0, 7));
  const isFullUnfilteredMonth = useMemo(() => {
    if (!activeMonth || locationId) return false;
    const [y, m] = activeMonth.split('-').map(Number);
    if (!y || !m) return false;
    const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const expectedFrom = `${activeMonth}-01`;
    const expectedTo = `${activeMonth}-${String(lastDay).padStart(2, '0')}`;
    return from === expectedFrom && to === expectedTo;
  }, [activeMonth, from, to, locationId]);

  const requestId = useRef(0);
  const queryString = buildQuery();
  const mobile = useMobile();
  const rows = useVisibleRows(JSON.stringify([queryString, subTab, actionableOnly]));
  const [panel, setPanel] = useState<'date' | 'filters' | 'export' | ''>('');
  const filterCount = [groupId, locationId, status].filter(Boolean).length;
  const dateLabel = from === to ? from.replaceAll('-', '/') :
    from.replaceAll('-', '/') + ' – ' + (from.slice(0, 4) === to.slice(0, 4) ? to.slice(5) : to).replaceAll('-', '/');
  const currentQuery = useRef(queryString);
  currentQuery.current = queryString;
  const load = async () => {
    if (queryString !== currentQuery.current) return;
    const id = ++requestId.current;
    setLoading(true);
    try {
      const [res, wRes] = await Promise.all([
        api(`/api/reports?${queryString}`),
        isSingleMonth ? api<{ withdrawals: Record<string, any> }>(`/api/withdrawals?month=${encodeURIComponent(activeMonth)}`) : Promise.resolve({ withdrawals: {} }),
      ]);
      if (id !== requestId.current) return;
      setReport(res);
      setWithdrawals(wRes.withdrawals || {});
    } catch (e: any) {
      if (id !== requestId.current) return;
      setReport(null);
      setWithdrawals({});
      onToast(e.message || '生成签到报告失败', 'error');
    } finally {
      if (id === requestId.current) setLoading(false);
    }
  };

  useEffect(() => {
    if (subTab === 'calendar') return;
    setLoading(true);
    const timer = setTimeout(load, searchQuery.trim() ? 180 : 0);
    return () => { clearTimeout(timer); requestId.current++; };
  }, [queryString, subTab, boot.session.userId, boot.session.role]);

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
    if (!isFullUnfilteredMonth || !isCompletedMonth || payingUserId || amount <= 0) return;
    const original = withdrawals[userId]?.totalStones;
    const change = original != null && original !== amount ? `原申请 ${original} ${labels.reward}，已重新核算。\n` : '';
    if (!confirm(`${change}确认已向 ${userName} 发放 ${activeMonth} 的 ${amount} ${labels.reward}？`)) return;
    setPayingUserId(userId);
    try {
      await api('/api/withdrawals/mark-paid', { userId, month: activeMonth, expectedAmount: amount });
      onToast(`已标记 ${userName}（${activeMonth}）为已发放`, 'success');
      await load();
    } catch (e: any) {
      onToast(e.message || '操作失败', 'error');
      if (e.status === 409) await load();
    } finally {
      setPayingUserId('');
    }
  };

  const openMemberCalendar = (userId: string) => {
    setCalendarTargetUserId(userId);
    setSubTab('calendar');
  };

  const normalizedQuery = searchQuery.trim().toLowerCase();
  const downloadReport = async (event: React.MouseEvent<HTMLAnchorElement>) => {
    event.preventDefault();
    const href = event.currentTarget.href;
    try {
      const headers: Record<string, string> = {};
      if (boot.mode === 'demo') headers['X-Demo-User'] = boot.session.openId;
      const response = await fetch(href, { headers, credentials: 'same-origin' });
      if (!response.ok) {
        let msg = '报告导出失败，请重试';
        try {
          const errJson = await response.json();
          if (errJson?.error) msg = errJson.error;
        } catch { /* ignore */ }
        onToast(msg, 'error');
        return;
      }
      const blob = await response.blob();
      const link = document.createElement('a');
      link.href = URL.createObjectURL(blob);
      link.download = response.headers.get('Content-Disposition')?.match(/filename="([^"]+)"/)?.[1] || 'report.csv';
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(link.href), 1500);
    } catch {
      onToast('网络异常，报告导出失败', 'error');
    }
  };
  const filteredByUser = report?.byUser || [];
  const filteredAnomalies = (report?.anomalies || []).filter((n: AttendanceNode) => !actionableOnly ||
    (n.userId === boot.session.userId && ['missing','late','early'].includes(n.status) &&
      (!n.correction || n.correction.status === 'rejected')));
  const filteredNodes = report?.nodes || [];
  const adjustment = (w: any, amount: number) => {
    if (!w || !isFullUnfilteredMonth || w.totalStones === amount) return null;
    const delta = Math.round((amount - w.totalStones) * 100) / 100;
    return <span className="ud-tag amber">
      {w.status === 'paid' ? '已发' : '原申请'} {w.totalStones} · 差额 {delta > 0 ? '+' : ''}{delta} {labels.reward}
    </span>;
  };

  const handleSelfWithdraw = async () => {
    if (!activeMonth || withdrawing || boot.session.previewing) return;
    setWithdrawing(true);
    try {
      await api('/api/withdrawals/request', { month: activeMonth });
      onToast(`已提交 ${activeMonth} ${labels.reward}领取申请`, 'success');
      await load();
    } catch (e: any) {
      onToast(e.message || '申请领取失败', 'error');
    } finally {
      setWithdrawing(false);
    }
  };

  const handleSubmitAppeal = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!appealNode) return;
    setSubmitting(true);
    try {
      const res = await api<{ correction: any }>('/api/corrections', {
        date: appealNode.date,
        segmentIndex: appealNode.segmentIndex,
        kind: appealNode.kind,
        reasonType,
        correctionArea: new FormData(e.currentTarget as HTMLFormElement).get('correctionArea') || undefined,
        reasonDetail,
        requestedTime: useCoupon ? appealNode.scheduledTime : requestedTime || appealNode.scheduledTime,
        useCoupon,
      });
      if (res.correction?.status === 'approved') {
        onToast('已使用「忘签补救卡」自动补签通过，无需等待审核！', 'success');
      } else {
        onToast('补签申诉已提交', 'success');
      }
      setAppealNode(null);
      setCalendarReloadKey(k => k + 1);
      await load();
    } catch (err: any) {
      onToast(err.message, 'error');
    } finally {
      setSubmitting(false);
    }
  };

  const reportFilters = <>
          {isManager && (
            <select className="ud-select" aria-label="报告分组" style={{ width: 132 }} value={groupId} onChange={e => setGroupId(e.target.value)}>
              <option value="">全部分组</option>
              {groups.map(g => <option key={g.id} value={g.id}>{g.name}</option>)}
            </select>
          )}
          <select className="ud-select" aria-label="报告地点" style={{ width: 142 }} value={locationId} onChange={e => setLocationId(e.target.value)}>
            <option value="">全部{labels.site}</option>
            {locations.map(l => <option key={l.id} value={l.id}>{l.shortName}</option>)}
          </select>
          <select className="ud-select" aria-label="考勤状态" style={{ width: 118 }} value={status} onChange={e => setStatus(e.target.value)}>
            <option value="">全部状态</option>
            <option value="missing">缺卡</option>
            <option value="late">晚到</option>
            <option value="early">提前签退</option>
            <option value="normal">正常</option>
            <option value="in_class">上课中</option>
            <option value="on_leave">已请假</option>
          </select>
  </>;
  const reportExports = <>
            {!boot.session.previewing && (
              <>
                <a className="ud-btn sm primary" href={`/api/reports/eggs.csv?${queryString}`} onClick={downloadReport} download>
                  <Download size={13} />{labels.reward}结算 CSV
                </a>
                <a className="ud-btn sm" href={`/api/reports.csv?${queryString}`} onClick={downloadReport} download>
                  <Download size={13} />明细 CSV
                </a>
              </>
            )}
            {boot.integration.ledgerUrl && (
              <a className="ud-btn sm" href={boot.integration.ledgerUrl} target="_blank" rel="noopener noreferrer">
                <ExternalLink size={13} />飞书台账
              </a>
            )}
  </>;
  const actionableFilter = <>
          {subTab === 'anomalies' && <label style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: 13 }}>
            <input type="checkbox" checked={actionableOnly} onChange={e => setActionableOnly(e.target.checked)} />仅看我可申请的补签
          </label>}
  </>;
  const rules = (<div style={{ padding: '11px 16px', borderBottom: '1px solid var(--border-subtle)', fontSize: 12, color: 'var(--ink-secondary)', display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'center' }}>
              <span>{labels.mixed && '本区间包含不同奖励名称，请按月核对。'}每天累计超过 2 小时开始计发{labels.reward}。每段按签到{labels.site}的满额时长折算，全天合计最多 100%。抽查奖励另计，下月初可领取。</span>
            </div>);
  const summaryRows = subTab === 'byLocation' ? report?.byLocation || [] : filteredByUser;
  const resultCount = subTab === 'byLocation' ? `${report?.byLocation?.length ?? 0} 个${labels.site}` :
    subTab === 'allNodes' ? `${filteredNodes.length} 条流水` : subTab === 'anomalies' ?
      `${filteredAnomalies.length} 条异常` : `${filteredByUser.length} 人`;

  return (
    <div className={mobile ? "m-report" : undefined}>
      {/* Sub-tabs */}
      {mobile ? <nav aria-label="报告视图" className={`m-report-tabs ${isManager ? 'manager' : ''}`}>
        {([
          ['calendar', '月历'], ['eggs', '结算'], ['anomalies', '异常'],
          ['byLocation', '按' + labels.site], ['byUser', '按成员'], ['allNodes', '流水']
        ] as const).map(([tab, name]) => (isManager || !['byLocation', 'byUser'].includes(tab)) &&
          <button key={tab} type="button" aria-pressed={subTab === tab} onClick={() => { setPanel(''); setSubTab(tab); }}>
            {name}
          </button>)}
      </nav> : (
      <div className="ud-tabs">
        <button className={`ud-tab ${subTab === 'calendar' ? 'active' : ''}`} onClick={() => setSubTab('calendar')}>
          <Calendar size={13} style={{ marginRight: 4, verticalAlign: -2 }} />{isManager ? '个人月历' : '月度日历'}
        </button>
        <button className={`ud-tab ${subTab === 'eggs' ? 'active' : ''}`} onClick={() => setSubTab('eggs')}>
          <Gem size={13} style={{ marginRight: 4, verticalAlign: -2 }} />{subTab === 'calendar' ? labelsFor(boot, calendarMonth).reward : labels.reward}结算{subTab !== 'calendar' && !loading && report && <>（{report.totals?.eggLabel ?? 0} {labels.reward}）</>}
        </button>
        <button className={`ud-tab ${subTab === 'anomalies' ? 'active' : ''}`} onClick={() => setSubTab('anomalies')}>
          异常明细（{filteredAnomalies.length}）
        </button>
        {isManager && (
          <button className={`ud-tab ${subTab === 'byLocation' ? 'active' : ''}`} onClick={() => setSubTab('byLocation')}>
            按{labels.site}（{report?.byLocation?.length ?? 0}）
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
      )}

      {subTab === 'calendar' ? (
        <MonthlyCalendarView
          boot={boot}
          users={calendarUsers}
          initialDay={linkedDay}
          month={calendarMonth}
          onMonthChange={changeCalendarMonth}
          initialUserId={calendarTargetUserId}
          reloadKey={calendarReloadKey}
          onToast={onToast}
          onOpenAppeal={node => openAppealDrawer(node)}
        />
      ) : (
        <>
      {mobile ? <section className="m-report-tools" data-tour="report-search">
        {isManager && <MobileSearch label="搜索报告" hint="姓名、工号、课题组或工位" value={searchQuery} setValue={setSearchQuery}/>}
        <div className="m-controls">
          <button type="button" className="ud-btn m-grow" aria-label={`日期范围 ${dateLabel}`}
            aria-expanded={panel === 'date'} onClick={() => setPanel(panel === 'date' ? '' : 'date')}>
            {dateLabel} <ChevronDown size={14}/>
          </button>
          <button type="button" className="ud-btn" aria-expanded={panel === 'filters'}
            onClick={() => setPanel(panel === 'filters' ? '' : 'filters')}>筛选{filterCount ? ' ' + filterCount : ''}</button>
          {(!boot.session.previewing || boot.integration.ledgerUrl) && <button type="button" className="ud-btn"
            aria-expanded={panel === 'export'} onClick={() => setPanel(panel === 'export' ? '' : 'export')}>导出</button>}
        </div>
        {panel === 'date' && <div>
          <div className="m-presets">
            {([['today','今日'], ['week','本周'], ['month','本月'], ['prevMonth','上月'], ['30d','近30天']] as const)
              .map(([key, text]) => <button key={key} type="button" className="m-link" onClick={() => {setPreset(key); setPanel('');}}>{text}</button>)}
          </div>
          <div className="m-fields">
            <div className="m-range">开始日期<MobileDate label="开始日期" value={from} onChange={v => { setFrom(v); if (v > to) setTo(v); }}/></div>
            <div className="m-range">结束日期<MobileDate label="结束日期" value={to} onChange={v => { setTo(v); if (v < from) setFrom(v); }}/></div>
          </div>
        </div>}
        {panel === 'filters' && <div className="m-report-fields">
          {reportFilters}
          <button type="button" className="m-link" onClick={() => {setGroupId(''); setLocationId(''); setStatus('');}}>重置筛选</button>
        </div>}
        {panel === 'export' && <div className="m-report-fields">{reportExports}</div>}
        {actionableFilter}
      </section> : (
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
            <input
              type="date"
              className="ud-input"
              style={{ width: 136 }}
              value={from}
              onChange={e => {
                const v = e.target.value;
                if (!v) return;
                setFrom(v);
                if (v > to) setTo(v);
              }}
            />
            <span style={{ color: 'var(--ink-tertiary)', fontSize: 12 }}>至</span>
            <input
              type="date"
              className="ud-input"
              style={{ width: 136 }}
              value={to}
              onChange={e => {
                const v = e.target.value;
                if (!v) return;
                setTo(v);
                if (v < from) setFrom(v);
              }}
            />
          </div>
        </div>

        <div className="report-filter-row">
          {reportFilters}
          {actionableFilter}
          {normalizedQuery && (
            <span className="ud-tag blue">{loading ? '查询中…' : `匹配 ${filteredByUser.length} 人`}</span>
          )}

          <div style={{ display: 'flex', gap: 6, marginLeft: 'auto', flexWrap: 'wrap' }}>
            {reportExports}
          </div>
        </div>
      </div>

      )}
      {mobile && report && !loading && <section className="ud-card m-report-kpi">
        <div className="m-metrics">
          <div><strong>{report.totals.eggLabel}</strong>{labels.reward}</div>
          <div><strong>{report.totals.totalHours}</strong>工时 (h)</div>
          <div><strong>{report.totals.attendanceRate == null ? '—' : report.totals.attendanceRate + '%'}</strong>出勤率</div>
          <div><strong>{report.totals.missing}</strong>缺卡</div>
        </div>
        {labels.mixed && <p className="m-meta">区间内奖励名称有变化，请按月核对。</p>}
        <details className="m-fold">
          <summary>{resultCount} · 汇总与规则<ChevronDown className="m-chevron" size={16}/></summary>
          <div className="m-meta">正常 {report.totals.normal} · 补签 {report.totals.corrected} · 晚到 {report.totals.late} · 早退 {report.totals.early}</div>
          <div className="m-meta">上课 {report.totals.inClass} · 请假 {report.totals.onLeave}，自动免签不计异常</div>
          {rules}
        </details>
      </section>}
      {/* Focused 4-Card KPI Strip (Zero money mentions) */}
      {!mobile && report && (
        <div className="ud-kpi-grid">
          <div className="ud-kpi">
            <div className="ud-kpi-label" style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
              <Gem size={13} color="var(--purple-ink)" />区间累计{labels.reward}
            </div>
            <div className="ud-kpi-value" style={{ color: 'var(--purple-ink)' }}>
              {report.totals.eggLabel} {labels.reward}
            </div>
            <div className="ud-kpi-sub tabular">
              累计 {report.totals.totalHours}h · 下月初领取
            </div>
          </div>
          <div className="ud-kpi">
            <div className="ud-kpi-label">综合出勤率</div>
            <div className="ud-kpi-value blue">{report.totals.attendanceRate !== null ? `${report.totals.attendanceRate}%` : '—'}</div>
            <div className="ud-kpi-sub">正常 {report.totals.normal} · 补签 {report.totals.corrected}</div>
          </div>
          <div className="ud-kpi">
            <div className="ud-kpi-label">缺卡 / 晚到早退</div>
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
          <div className="ud-card-body" style={{ textAlign: 'center', padding: 40, color: 'var(--ink-secondary)' }}>
            {loading ? '正在统计报告…' : <button className="ud-btn sm" onClick={load}>重新加载报告</button>}
          </div>
        ) : subTab === 'eggs' ? (
          <div>
            {!mobile && rules}
            {!mobile && <div className="ud-table-wrap desktop-only-table">
              <table className="ud-table">
                <thead>
                  <tr>
                    <th>成员 / 身份</th>
                    <th>主{labels.site}日上限</th>
                    <th>累计工时</th>
                    <th>满额 / 比例天数</th>
                    <th>工时 + 彩蛋</th>
                    <th>合计{labels.reward}</th>
                    {isSingleMonth && <th>领取 / 发放</th>}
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
                            {u.primaryLocationId && <span className="ud-tag purple tabular" style={{ marginLeft: 6, fontSize: 10 }}>{u.primaryEggUnitRmb ?? 50} {labels.reward}/天</span>}
                            {!!u.fullHourTargets?.length && <div className="m-meta">满额时长 {u.fullHourTargets.join('、')} 小时</div>}
                          </div>
                          <div style={{ fontSize: 11, color: 'var(--ink-secondary)' }}>{u.primaryWorkstationLabel && <SeatMapLink boot={boot} locationId={u.primaryLocationId} focusUserId={u.userId}>{u.primaryWorkstationLabel}</SeatMapLink>}</div>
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
                            <Gem size={12} />{u.eggLabel} {labels.reward}
                          </strong>
                        </td>
                        {isSingleMonth && (
                          <td>
                            {adjustment(w, u.eggs)}
                            {w?.status === 'paid' ? (
                              <span className="ud-tag green">已发放（整月 {w.totalStones}）</span>
                            ) : !isCompletedMonth ? (
                              <span style={{ fontSize: 11, color: 'var(--ink-tertiary)' }}>下月初可领取</span>
                            ) : !isFullUnfilteredMonth ? (
                              <span style={{ fontSize: 11, color: 'var(--ink-tertiary)' }}>请选择完整月份并清除{labels.site}筛选</span>
                            ) : w?.status === 'requested' ? (
                              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                                <span className="ud-tag blue">已申请领取</span>
                                {isManager && !boot.session.previewing && (
                                  <button
                                    type="button"
                                    className="ud-btn text sm"
                                    disabled={Boolean(payingUserId) || u.eggs <= 0}
                                    onClick={() => handleMarkPaid(u.userId, u.name, u.eggs)}
                                  >
                                    标记已发放
                                  </button>
                                )}
                              </div>
                            ) : u.eggs <= 0 ? (
                              <span style={{ fontSize: 11, color: 'var(--ink-tertiary)' }}>—</span>
                            ) : (
                              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                                {u.userId === boot.session.userId && !boot.session.previewing && (
                                  <button type="button" className="ud-btn sm primary" disabled={withdrawing} onClick={handleSelfWithdraw}>
                                    {withdrawing ? '提交中…' : '申请领取'}
                                  </button>
                                )}
                                {isManager && !boot.session.previewing && (boot.session.role === 'org_admin' || u.userId !== boot.session.userId) && (
                                  <button
                                    type="button"
                                    className="ud-btn text sm"
                                    disabled={Boolean(payingUserId) || u.eggs <= 0}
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
                  {filteredByUser.length > 0 && (
                    <tr style={{ background: 'var(--bg-sidebar)', fontWeight: 600 }}>
                      <td colSpan={2}>合计（{report.byUser.length} 人）</td>
                      <td className="tabular">{report.totals.totalHours.toFixed(1)} h</td>
                      <td className="tabular">{report.totals.fullDays} / {report.totals.partialDays} 天</td>
                      <td className="tabular">
                        {Number(report.totals.workEggs ?? 0).toFixed(Number(report.totals.workEggs ?? 0) % 1 === 0 ? 0 : 2)}
                        {Number(report.totals.bonusEggs || 0) > 0 && ` + ${report.totals.bonusEggs}`}
                      </td>
                      <td className="tabular" style={{ color: 'var(--purple-ink)' }}>
                        {report.totals.eggLabel} {labels.reward}
                      </td>
                      {isSingleMonth && <td />}
                    </tr>
                  )}
                </tbody>
              </table>
            </div>}
            {mobile && <div className="mobile-card-list">
              {filteredByUser.length === 0 ? (
                <div style={{ textAlign: 'center', padding: 28, color: 'var(--ink-secondary)', fontSize: 13 }}>未找到匹配的成员记录</div>
              ) : [...filteredByUser]
                .sort((a: any, b: any) => (b.eggs || 0) - (a.eggs || 0) || b.totalHours - a.totalHours || a.name.localeCompare(b.name, 'zh-CN'))
                .slice(0, rows.limit)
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
                          <Gem size={13} />{u.eggLabel} {labels.reward}
                        </strong>
                      </div>
                      <div className="mobile-row-meta tabular">
                        {u.primaryLocationName && <span>{u.primaryLocationName} · 每日上限 {u.primaryEggUnitRmb ?? 50} {labels.reward}</span>}
                        {!!u.fullHourTargets?.length && <span>满额时长 {u.fullHourTargets.join('、')} 小时</span>}
                        <span>累计 {u.totalHours.toFixed(1)}h</span>
                        <span>满额 {u.fullDays}天 · 比例 {u.partialDays}天</span>
                        {Number(u.bonusEggs || 0) > 0 && <span className="ud-tag amber">彩蛋+{u.bonusEggs}</span>}
                      </div>
                      {isSingleMonth && (
                        <div className="mobile-row-foot">
                          {adjustment(w, u.eggs)}
                          <span style={{ fontSize: 11, color: 'var(--ink-tertiary)' }}>
                            {w?.status === 'paid' ? '已发放' : w?.status === 'requested' ? '已申请领取' : !isCompletedMonth ? '下月初可领取' : '待领取'}
                          </span>
                          <div style={{ display: 'flex', gap: 6 }}>
                            {w?.status === 'paid' ? (
                              <span className="ud-tag green">已发放</span>
                            ) : !isCompletedMonth ? null : !isFullUnfilteredMonth ? (
                              <span style={{ fontSize: 11, color: 'var(--ink-tertiary)' }}>需选整月且不限{labels.site}</span>
                            ) : w?.status === 'requested' && isManager && !boot.session.previewing && (boot.session.role === 'org_admin' || u.userId !== boot.session.userId) ? (
                              <button type="button" className="ud-btn sm primary" disabled={Boolean(payingUserId) || u.eggs <= 0} onClick={() => handleMarkPaid(u.userId, u.name, u.eggs)}>
                                标记已发放
                              </button>
                            ) : !w && u.eggs > 0 ? (
                              <>
                                {u.userId === boot.session.userId && !boot.session.previewing && (
                                  <button type="button" className="ud-btn sm primary" disabled={withdrawing} onClick={handleSelfWithdraw}>
                                    {withdrawing ? '提交中…' : '申请领取'}
                                  </button>
                                )}
                                {isManager && !boot.session.previewing && (boot.session.role === 'org_admin' || u.userId !== boot.session.userId) && (
                                  <button type="button" className="ud-btn sm" disabled={Boolean(payingUserId) || u.eggs <= 0} onClick={() => handleMarkPaid(u.userId, u.name, u.eggs)}>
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
              {rows.more(filteredByUser.length)}
            </div>}
          </div>
        ) : (subTab === 'anomalies' || subTab === 'allNodes') ? (
          <>
          {!mobile && <div className="ud-table-wrap desktop-only-table">
            <table className="ud-table">
              <thead>
                <tr>
                  <th>日期 / 时段</th>
                  <th>成员（工号·身份）</th>
                  <th>应签到{labels.site}与工位</th>
                  <th>状态</th>
                  <th>实际时间 / 距离与说明</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {(subTab === 'anomalies' ? filteredAnomalies : filteredNodes).length === 0 ? (
                  <tr><td colSpan={6} style={{ textAlign: 'center', padding: 40, color: 'var(--ink-secondary)' }}>
                    {normalizedQuery ? '未找到匹配该关键词的记录' : '当前筛选条件下暂无记录，可切换到上月或调整筛选'}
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
                        {n.workstationLabel ? <SeatMapLink boot={boot} locationId={n.locationId} initialDate={n.date} focusUserId={n.userId}>{n.workstationLabel}</SeatMapLink> : n.campusArea ? '校内日班' : '未指定工位'}
                      </div>
                    </td>
                    <td>
                      <StatusTag kind={n.kind} status={n.status} text={n.status === 'pending' ? (n.kind === 'in' ? '待签到' : '待签退') : undefined} />
                      {['manual_correction', 'coupon_correction'].includes(n.record?.source || '') && (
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
                      ) : n.status === 'pending' ? (
                        <span>{n.kind === 'in' ? '待签到' : '待签退'}</span>
                      ) : (
                        <span>{n.kind === 'out' ? '未签退' : '未签到'}</span>
                      )}
                    </td>
                    <td>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                        {n.userId === boot.session.userId && ['missing', 'late', 'early'].includes(n.status) && (!n.correction || n.correction.status === 'rejected') && (
                          <button
                            className="ud-btn text sm"
                            onClick={() => openAppealDrawer(n)}
                          >
                            {n.correction?.status === 'rejected' ? '重新补签' : '申请补签'}
                          </button>
                        )}
                        {n.correction ? (
                          <span className={`ud-tag ${n.correction.status === 'rejected' ? 'red' : 'gray'}`}>
                            申诉：{n.correction.status === 'pending' ? '待审' : n.correction.status === 'approved' ? '已过' : '驳回'}
                          </span>
                        ) : !(n.userId === boot.session.userId && ['missing', 'late', 'early'].includes(n.status)) ? '—' : null}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>}
          {mobile && <div className="mobile-card-list">
            {(subTab === 'anomalies' ? filteredAnomalies : filteredNodes).length === 0 ? (
              <div style={{ textAlign: 'center', padding: 28, color: 'var(--ink-secondary)', fontSize: 13 }}>
                {normalizedQuery ? '未找到匹配该关键词的记录' : '当前筛选条件下暂无记录，可切换到上月或调整筛选'}
              </div>
            ) : (subTab === 'anomalies' ? filteredAnomalies : filteredNodes).slice(0, rows.limit).map((n: AttendanceNode) => (
              <div key={n.key} className="mobile-row-card">
                <div className="mobile-row-head">
                  <div>
                    <button className="member-calendar-link" onClick={() => openMemberCalendar(n.userId)}>{n.userName}</button>
                    <span className="tabular" style={{ fontSize: 11, color: 'var(--ink-secondary)', marginLeft: 6 }}>
                      {n.date} {n.scheduledStart}–{n.scheduledEnd} {n.kind === 'in' ? '签' : '退'}
                    </span>
                  </div>
                  <StatusTag kind={n.kind} status={n.status} text={n.status === 'pending' ? (n.kind === 'in' ? '待签到' : '待签退') : undefined} />
                </div>
                <div className="mobile-row-meta">
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                    <MapPin size={12} color={n.locationColor} />{n.locationName}{n.workstationLabel && <SeatMapLink boot={boot} locationId={n.locationId} initialDate={n.date} focusUserId={n.userId}>{n.workstationLabel}</SeatMapLink>}
                  </span>
                  {['manual_correction', 'coupon_correction'].includes(n.record?.source || '') && <span className="ud-tag blue">已补签修正</span>}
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
                {(n.userId === boot.session.userId && ['missing', 'late', 'early'].includes(n.status) && (!n.correction || n.correction.status === 'rejected')) || n.correction ? (
                  <div className="mobile-row-foot">
                    <span style={{ fontSize: 11, color: 'var(--ink-tertiary)' }}>{n.record?.note || ''}</span>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      {n.correction && (
                        <span className={`ud-tag ${n.correction.status === 'rejected' ? 'red' : 'gray'}`}>
                          申诉：{n.correction.status === 'pending' ? '待审' : n.correction.status === 'approved' ? '已过' : '驳回'}
                        </span>
                      )}
                      {n.userId === boot.session.userId && ['missing', 'late', 'early'].includes(n.status) && (!n.correction || n.correction.status === 'rejected') && (
                        <button className="ud-btn sm primary" onClick={() => openAppealDrawer(n)}>
                          {n.correction?.status === 'rejected' ? '重新补签' : '申请补签'}
                        </button>
                      )}
                    </div>
                  </div>
                ) : null}
              </div>
            ))}
            {rows.more(subTab === 'anomalies' ? filteredAnomalies.length : filteredNodes.length)}
          </div>}
          </>
        ) : mobile ? (
          <div className="m-list">
            {summaryRows.length === 0 && <p className="m-empty">暂无符合条件的记录</p>}
            {summaryRows.slice(0, rows.limit).map((item: any) => {
              const bySite = subTab === 'byLocation';
              const rate = item.attendanceRate == null ? '暂无出勤率' : `出勤率 ${item.attendanceRate}%`;
              return <div className="m-member" key={bySite ? item.locationId || item.locationName : item.userId}>
                <details>
                  <summary>
                    <span className="m-grow">
                      <span className="m-title"><strong>{bySite ? item.locationName : item.name}</strong>
                        {!bySite && item.exemptAttendance && <span className="ud-tag purple">免签</span>}
                        {!bySite && item.primaryWorkstationLabel && <span className="m-accent">{item.primaryWorkstationLabel}</span>}
                      </span>
                      <span className="m-meta">{rate} · {bySite ? `应签 ${item.expected} 次` : `${item.totalHours} h`} · 缺卡 {item.missing}</span>
                    </span>
                    <ChevronDown size={16} className="m-chevron"/>
                  </summary>
                  <div className="m-detail">
                    {bySite ? <>
                      <span>正常 {item.normal} · 室内宽容 {item.tolerantPunches}</span>
                      <span>上课 {item.inClass} · 请假 {item.onLeave}</span>
                    </> : <>
                      <span>{[item.employeeNo, boot.memberTypeLabels[item.memberType] || item.memberType,
                        item.primaryLocationName || `未绑定${labels.site}`].filter(Boolean).join(' · ')}</span>
                      {(item.advisorName || item.researchGroup) && <span>{[item.advisorName, item.researchGroup].filter(Boolean).join(' · ')}</span>}
                      <span>{item.eggLabel} {labels.reward} · 补签 {item.corrected}</span>
                      <span>上课 {item.inClass} · 请假 {item.onLeave}</span>
                    </>}
                    <span>晚到 {item.late} · 提前签退 {item.early}</span>
                    {(bySite ? item.locationId && item.locationId !== '__campus__' && isManager : item.primaryLocationId) && <SeatMapLink boot={boot}
                      locationId={bySite ? item.locationId : item.primaryLocationId} focusUserId={bySite ? undefined : item.userId}/>}
                    {!bySite && <button className="m-link" onClick={() => openMemberCalendar(item.userId)}>
                      <Calendar size={15}/>查看个人月历
                    </button>}
                  </div>
                </details>
              </div>;
            })}
            {rows.more(summaryRows.length)}
          </div>
        ) : subTab === 'byLocation' ? (
          <div className="ud-table-wrap">
            <table className="ud-table">
              <thead>
                <tr>
                  <th>工作{labels.site}</th>
                  <th>出勤率</th>
                  <th>应签到</th>
                  <th>正常</th>
                  <th>晚到</th>
                  <th>提前签退</th>
                  <th>缺卡</th>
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
                  <th>主{labels.site}与工位</th>
                  <th>导师 / 课题组</th>
                  <th>出勤率</th>
                  <th>累计工时 / {labels.reward}</th>
                  <th>正常 / 晚到 / 提前签退 / 缺卡</th>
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
                      <div style={{ fontSize: 11, color: 'var(--ink-secondary)' }}>{u.primaryWorkstationLabel && <SeatMapLink boot={boot} locationId={u.primaryLocationId} focusUserId={u.userId}>{u.primaryWorkstationLabel}</SeatMapLink>}</div>
                    </td>
                    <td style={{ fontSize: 12, color: 'var(--ink-secondary)' }}>
                      <div>{u.advisorName || '—'}</div>
                      <div>{u.researchGroup || ''}</div>
                    </td>
                    <td className="tabular"><strong>{u.attendanceRate !== null ? `${u.attendanceRate}%` : '—'}</strong></td>
                    <td className="tabular">
                      <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                        <strong style={{ color: 'var(--purple-ink)', display: 'inline-flex', alignItems: 'center', gap: 2 }}><Gem size={12} />{u.eggLabel} {labels.reward}</strong>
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
        subtitle={appealNode ? `${appealNode.date} · ${appealNode.locationName}（${appealNode.workstationLabel || (appealNode.campusArea ? '校内日班' : '未指定工位')}）` : ''}
        onClose={() => setAppealNode(null)}
        footer={
          <>
            <button type="button" className="ud-btn" onClick={() => setAppealNode(null)}>取消</button>
            <button type="submit" form="report-appeal-form" className="ud-btn primary" disabled={submitting}>提交审核</button>
          </>
        }
      >
        <form id="report-appeal-form" onSubmit={handleSubmitAppeal}>
          <CorrectionArea key={appealNode?.segmentIndex} areas={appealNode?.correctionAreas} />
          <div className="ud-field">
            <label className="ud-field-label">申诉原因</label>
            <select className="ud-select" value={reasonType} onChange={e => setReasonType(e.target.value)}>
              {Object.entries(boot.correctionReasons).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
            </select>
          </div>
          <div className="ud-field">
            <label className="ud-field-label">补签时间</label>
            <input type="time" className="ud-input tabular" disabled={useCoupon} value={useCoupon ? appealNode?.scheduledTime || '' : requestedTime} onChange={e => setRequestedTime(e.target.value)} required />
          </div>
          {myCoupons > 0 && (
            <div style={{ padding: 10, borderRadius: 8, background: 'var(--bg-sidebar)', border: '1px solid var(--border-subtle)', marginBottom: 14 }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', fontSize: 13, fontWeight: 500 }}>
                <input type="checkbox" checked={useCoupon} onChange={e => setUseCoupon(e.target.checked)} />
                <span>使用 1 张「忘签补救卡」按排班时间自动补签（剩余 {myCoupons} 张，不能补未来时间）</span>
              </label>
            </div>
          )}
          <div className="ud-field">
            <label className="ud-field-label">详细说明 *</label>
            <textarea className="ud-textarea" value={reasonDetail} onChange={e => setReasonDetail(e.target.value)} required placeholder="请说明具体情况，分组负责人或管理员审核通过后状态自动转为正常" />
          </div>
        </form>
      </Drawer>
    </div>
  );
}
