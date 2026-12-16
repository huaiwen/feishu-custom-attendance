import { SeatMapLink } from '../components/SeatMap';
import { MobileSearch, useMobile } from './MobileUI';
import { labelsFor } from '../terms';
import React, { useEffect, useMemo, useState } from 'react';
import { ChevronDown, ChevronLeft, ChevronRight, MapPin, Armchair, Clock, Calendar, Gem, Wifi, Search, X } from 'lucide-react';
import { api, formatShanghaiTime } from '../api/client';
import type { AttendanceNode, BootstrapData } from '../types';
import { StatusTag } from './StatusTag';

interface Props {
  boot: BootstrapData;
  users?: Array<{ id: string; name: string; employeeNo?: string; departmentPath?: string; researchGroup?: string }>;
  initialUserId?: string;
  initialDay?: string;
  month: string;
  onMonthChange: (month: string) => void;
  onOpenAppeal?: (node: AttendanceNode) => void;
  onToast: (msg: string, type?: 'info' | 'success' | 'error') => void;
  reloadKey?: number;
}

const WEEKDAY_HEADERS = ['一', '二', '三', '四', '五', '六', '日'];
const WEEKDAY_NAMES = ['', '周一', '周二', '周三', '周四', '周五', '周六', '周日'];

const DAY_STATUS_STYLES: Record<string, { dot: string; bg: string; text: string; short: string }> = {
  normal: { dot: '#2ea121', bg: 'rgba(46, 161, 33, 0.08)', text: 'var(--green-ink)', short: '正常' },
  missing: { dot: '#f54a45', bg: 'rgba(245, 74, 69, 0.08)', text: 'var(--red-ink)', short: '缺卡' },
  late_early: { dot: '#ff8800', bg: 'rgba(255, 136, 0, 0.09)', text: 'var(--amber-ink)', short: '异常' },
  partial: { dot: '#3370ff', bg: 'rgba(51, 112, 255, 0.08)', text: 'var(--lark-blue)', short: '进行' },
  in_class: { dot: '#049b8f', bg: 'rgba(4, 155, 143, 0.08)', text: 'var(--teal-ink)', short: '上课' },
  on_leave: { dot: '#7f3bf5', bg: 'rgba(127, 59, 245, 0.08)', text: 'var(--purple-ink)', short: '请假' },
  exempt: { dot: '#7f3bf5', bg: 'rgba(127, 59, 245, 0.06)', text: 'var(--purple-ink)', short: '免签' },
  pending: { dot: '#8f959e', bg: 'transparent', text: 'var(--ink-secondary)', short: '待打' },
  rest: { dot: '#d0d3d6', bg: 'transparent', text: 'var(--ink-tertiary)', short: '休' },
};

function shiftMonth(monthStr: string, delta: number): string {
  const [y, m] = monthStr.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + delta, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

function formatMonthTitle(monthStr: string): string {
  const [y, m] = monthStr.split('-');
  return `${y} 年 ${Number(m)} 月`;
}

export function MonthlyCalendarView({ boot, users = [], initialUserId = '', initialDay, month, onMonthChange, onOpenAppeal, onToast, reloadKey = 0 }: Props) {
  const mobile = useMobile();
  const [showSearch, setShowSearch] = useState(false);
  const isManager = boot.session.role !== 'user';
  const currentMonth = boot.today.slice(0, 7);
  const labels = labelsFor(boot, month);
  const [selectedUserId, setSelectedUserId] = useState(initialUserId || boot.session.userId || '');
  const [memberSearch, setMemberSearch] = useState('');
  const [data, setData] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [selectedDate, setSelectedDate] = useState(initialDay || boot.today);
  const [requesting, setRequesting] = useState(false);
  const detail = React.useRef<HTMLDivElement>(null);
  const selectDay = (date: string) => {
    setSelectedDate(date);
    if (!mobile) return;
    // A second tap on today's preselected cell must reveal the detail too.
    requestAnimationFrame(() => detail.current?.scrollIntoView({ block: 'start' }));
  };
  const openDetail = React.useRef(Boolean(initialDay));
  useEffect(() => {
    if (data && openDetail.current && detail.current) {
      openDetail.current = false;
      detail.current.scrollIntoView({ block: 'start' });
    }
  }, [data]);

  useEffect(() => {
    if (initialUserId) setSelectedUserId(initialUserId);
  }, [initialUserId]);

  useEffect(() => {
    if (!selectedUserId && users.length > 0) {
      setSelectedUserId(boot.session.userId || users[0].id);
    }
  }, [users, boot.session.userId, selectedUserId]);

  const filteredUsers = useMemo(() => {
    const kw = memberSearch.trim().toLowerCase();
    if (!kw) return users;
    return users.filter(u =>
      [u.name, u.employeeNo, u.departmentPath, u.researchGroup]
        .filter(Boolean)
        .some(v => String(v).toLowerCase().includes(kw)),
    );
  }, [users, memberSearch]);

  useEffect(() => {
    if (memberSearch.trim() && filteredUsers.length > 0 && !filteredUsers.some(u => u.id === selectedUserId)) {
      setSelectedUserId(filteredUsers[0].id);
    }
  }, [memberSearch, filteredUsers, selectedUserId]);

  const requestId = React.useRef(0);
  const load = async () => {
    const request = ++requestId.current;
    setData(null);
    setLoading(true);
    try {
      const q = new URLSearchParams({ month });
      if (isManager && selectedUserId) q.set('userId', selectedUserId);
      const res = await api<any>(`/api/reports/calendar?${q}`);
      if (request !== requestId.current) return;
      setData(res);
      setSelectedDate(prev => {
        if (res.days?.some((d: any) => d.date === prev)) return prev;
        if (res.days?.some((d: any) => d.isToday)) return res.today;
        return res.days?.[0]?.date || `${month}-01`;
      });
    } catch (e: any) {
      if (request !== requestId.current) return;
      setData(null);
      onToast(e.message || '加载月度签到日历失败', 'error');
    } finally {
      if (request === requestId.current) setLoading(false);
    }
  };

  useEffect(() => { load(); }, [month, selectedUserId, reloadKey]);

  const leadingBlanks = useMemo(() => {
    if (!data?.days?.length) return 0;
    return Math.max(0, (data.days[0].weekday || 1) - 1);
  }, [data]);

  const selectedDay = useMemo(
    () => data?.days?.find((d: any) => d.date === selectedDate) || data?.days?.[0] || null,
    [data, selectedDate],
  );

  const targets = data?.summary?.fullHourTargets || [];
  const rateNote = targets.length ? `满额时长 ${targets.join('、')} 小时 · 下月初领取` : '按每日签到地点折算，下月初领取';
  const noMatches = isManager && !!memberSearch.trim() && !filteredUsers.length;
  const selectedMember = users.find(u => u.id === selectedUserId);
  const memberOptions = (
              <select
                className="ud-select"
                aria-label="月历成员" style={{ width: mobile ? '100%' : 170 }}
                value={selectedUserId}
                onChange={e => setSelectedUserId(e.target.value)}
              >
                {boot.session.userId && !filteredUsers.some(u => u.id === boot.session.userId) && !memberSearch.trim() && (
                  <option value={boot.session.userId}>{boot.session.name}（本人）</option>
                )}
                {filteredUsers.length === 0 ? (
                  <option value={selectedUserId}>无匹配成员</option>
                ) : filteredUsers.map(u => (
                  <option key={u.id} value={u.id}>
                    {u.name}{u.id === boot.session.userId ? '（本人）' : ''}
                  </option>
                ))}
              </select>
  );
  const rewardStatus = data?.summary && (data.withdrawal?.status === 'paid' ? (
                <span className="ud-tag green">已发 {data.withdrawal.totalStones} {labels.reward}{data.withdrawal.difference ? ` · 差额 ${data.withdrawal.difference} 待核对` : ''}</span>
              ) : data.withdrawal?.status === 'requested' ? (
                <span className="ud-tag blue">领取待发放</span>
              ) : data.withdrawal?.canRequest && data.user?.id === boot.session.userId ? (
                <button
                  type="button"
                  className="ud-btn primary sm"
                  style={{ padding: '1px 8px', height: 22, fontSize: 11 }}
                  disabled={requesting}
                  onClick={async () => {
                    const id = requestId.current;
                    setRequesting(true);
                    try {
                      await api('/api/withdrawals/request', { month });
                      onToast(`已申请领取 ${month} ${labels.reward}`, 'success');
                      if (id === requestId.current) await load();
                    } catch (e: any) {
                      onToast(e.message || '申请领取失败', 'error');
                    } finally { setRequesting(false); }
                  }}
                >
                  申请领取
                </button>
              ) : (
                <span>{rateNote}</span>
              ));

  return (
    <div className={mobile ? 'm-calendar' : undefined} style={{ display: 'grid', gap: mobile ? 9 : 14 }}>
      {/* Month Switcher & Member Picker */}
      <div className="ud-card">
        <div className="ud-toolbar" style={{ justifyContent: 'space-between' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <button type="button" className="ud-btn sm" aria-label="上个月" onClick={() => onMonthChange(shiftMonth(month, -1))}>
              <ChevronLeft size={15} />
            </button>
            <strong style={{ fontSize: 15, minWidth: 112, textAlign: 'center' }} className="tabular">
              {formatMonthTitle(month)}
            </strong>
            <button type="button" className="ud-btn sm" aria-label="下个月" onClick={() => onMonthChange(shiftMonth(month, 1))}>
              <ChevronRight size={15} />
            </button>
            {month !== currentMonth && (
              <button type="button" className="ud-btn text sm" onClick={() => onMonthChange(currentMonth)}>
                回到本月
              </button>
            )}
          </div>

          {isManager && users.length > 0 && (
            mobile ? <div className="m-calendar-filter">
              <div className="m-controls">
                <label className="m-picker m-grow">
                  <span>{noMatches ? '无匹配成员' : (selectedMember?.name || data?.user?.name || boot.session.name) +
                    (selectedUserId === boot.session.userId ? '（本人）' : '')}</span>
                  <ChevronDown size={16}/>
                  {memberOptions}
                </label>
                <button type="button" className="ud-btn" aria-label="搜索月历成员" aria-expanded={showSearch}
                  onClick={() => { setShowSearch(!showSearch); if (showSearch) setMemberSearch(''); }}>
                  {showSearch ? '收起' : <Search size={17}/>}
                </button>
              </div>
              {showSearch && <MobileSearch label="搜索月历成员" hint="姓名、工号或课题组" value={memberSearch} setValue={setMemberSearch}/>}
            </div> :
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', flex: '1 1 260px', justifyContent: 'flex-end' }}>
              <div className="ud-search-box" style={{ minWidth: 150, maxWidth: 200, flex: '1 1 150px' }}>
                <Search size={14} />
                <input
                  className="ud-input"
                  placeholder="搜姓名/工号…"
                  value={memberSearch}
                  onChange={e => setMemberSearch(e.target.value)}
                />
                {memberSearch && (
                  <button type="button" className="ud-search-clear" onClick={() => setMemberSearch('')} aria-label="清空">
                    <X size={13} />
                  </button>
                )}
              </div>
              {memberOptions}

            </div>
          )}
        </div>
      </div>

      {noMatches ? <p role="status" className="m-empty">没有匹配的成员，请换个关键词。</p> : <>
      {mobile && data?.summary && <div className="ud-card m-report-kpi">
        <div className="m-metrics">
          <div><strong>{data.summary.eggLabel}</strong>{labels.reward}</div>
          <div><strong>{data.summary.totalHours}</strong>工时 (h)</div>
          <div><strong>{data.summary.normalDays}</strong>正常天数</div>
          <div><strong>{data.summary.missingDays + data.summary.lateEarlyDays}</strong>异常天数</div>
        </div>
        {['paid','requested'].includes(data.withdrawal?.status) || (data.withdrawal?.canRequest && data.user?.id === boot.session.userId)
          ? <div className="m-inline">{rewardStatus}</div> : null}
        <details className="m-fold">
          <summary>本月明细与领取规则<ChevronDown size={16} className="m-chevron"/></summary>
          <div className="m-meta">缺卡 {data.summary.missingDays} 天 · 晚到或早退 {data.summary.lateEarlyDays} 天</div>
          <div className="m-meta">上课 {data.summary.classDays} 天 · 请假 {data.summary.leaveDays} 天，免签不计缺卡</div>
          <div className="m-meta">满额 {data.summary.fullDays} 天 · 比例折算 {data.summary.partialDays} 天</div>
          <div className="m-meta">{rateNote}</div>
        </details>
      </div>}
      {!mobile && data?.summary && (
        <div className="ud-kpi-grid" style={{ marginBottom: 0 }}>
          <div className="ud-kpi">
            <div className="ud-kpi-label" style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
              <Gem size={13} color="var(--purple-ink)" />本月{labels.reward}
            </div>
            <div className="ud-kpi-value" style={{ color: 'var(--purple-ink)' }}>{data.summary.eggLabel} {labels.reward}</div>
            <div className="ud-kpi-sub tabular" style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              {rewardStatus}
            </div>
          </div>
          <div className="ud-kpi">
            <div className="ud-kpi-label">本月累计工时</div>
            <div className="ud-kpi-value blue">{data.summary.totalHours} h</div>
            <div className="ud-kpi-sub tabular">
              满额 ×{data.summary.fullDays} · 比例折算 ×{data.summary.partialDays}
            </div>
          </div>
          <div className="ud-kpi">
            <div className="ud-kpi-label">正常 / 异常天数</div>
            <div className="ud-kpi-value">
              <span style={{ color: 'var(--green-ink)' }}>{data.summary.normalDays}</span>
              <span style={{ fontSize: 16, color: 'var(--ink-tertiary)', margin: '0 4px' }}>/</span>
              <span style={{ color: data.summary.missingDays + data.summary.lateEarlyDays > 0 ? 'var(--red-ink)' : 'var(--ink-tertiary)' }}>
                {data.summary.missingDays + data.summary.lateEarlyDays}
              </span>
            </div>
            <div className="ud-kpi-sub">缺卡 {data.summary.missingDays} 天 · 晚到/早退 {data.summary.lateEarlyDays} 天</div>
          </div>
          <div className="ud-kpi">
            <div className="ud-kpi-label">上课中 / 已请假</div>
            <div className="ud-kpi-value">{data.summary.classDays} / {data.summary.leaveDays}</div>
            <div className="ud-kpi-sub">免签不计缺卡</div>
          </div>
        </div>
      )}

      {/* Calendar Grid Card */}
      <div className="ud-card">
        <div className="ud-card-head" style={{ flexWrap: 'wrap', gap: 8 }}>
          {!mobile && <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <Calendar size={15} color="var(--lark-blue)" />
            <h3>{data?.user?.name ? `${data.user.name} · ` : ''}{formatMonthTitle(month)} 签到日历</h3>
          </div>}
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, fontSize: 11, color: 'var(--ink-secondary)' }}>
            {[
              { label: '正常', color: '#2ea121' },
              { label: '晚到/早退', color: '#ff8800' },
              { label: '缺卡', color: '#f54a45' },
              { label: '上课中', color: '#049b8f' },
              { label: '已请假', color: '#7f3bf5' },
              { label: '休息', color: '#d0d3d6' },
            ].map(item => (
              <span key={item.label} style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                <i style={{ width: 7, height: 7, borderRadius: '50%', background: item.color, display: 'inline-block' }} />
                {item.label}
              </span>
            ))}
          </div>
        </div>

        <div className="ud-card-body" style={{ padding: mobile ? '8px 5px 10px' : '12px 10px 14px' }}>
          {loading ? (
            <div style={{ textAlign: 'center', padding: 40, color: 'var(--ink-secondary)' }}>正在加载月历…</div>
          ) : !data ? (
            <div className="ud-empty" role="status">月历加载失败　<button type="button" className="ud-btn" onClick={load}>重试</button></div>
          ) : (
            <>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(7, minmax(0, 1fr))', gap: mobile ? 3 : 5, marginBottom: 6 }}>
                {WEEKDAY_HEADERS.map((w, i) => (
                  <div
                    key={w}
                    style={{
                      textAlign: 'center',
                      fontSize: 12,
                      fontWeight: 500,
                      color: i >= 5 ? 'var(--ink-tertiary)' : 'var(--ink-secondary)',
                      padding: '4px 0',
                    }}
                  >
                    周{w}
                  </div>
                ))}
              </div>

              <div className="calendar-days" style={{ display: 'grid', gridTemplateColumns: 'repeat(7, minmax(0, 1fr))', gap: mobile ? 3 : 5 }}>
                {Array.from({ length: leadingBlanks }).map((_, i) => (
                  <div key={`blank-${i}`} />
                ))}
                {data.days.map((day: any) => {
                  const st = DAY_STATUS_STYLES[day.dayStatus] || DAY_STATUS_STYLES.rest;
                  const short = day.dayStatus === 'missing' ? (day.dayStatusLabel === '未签退' ? '漏退' : day.dayStatusLabel === '未签到' ? '漏签' : '缺卡')
                    : day.isFuture && day.dayStatus === 'pending' ? '排班' : st.short;
                  const isSelected = selectedDay?.date === day.date;
                  return (
                    <button
                      key={day.date}
                      aria-pressed={isSelected}
                      aria-current={day.isToday ? 'date' : undefined}
                      aria-label={`${day.date} ${day.dayStatusLabel || short}${day.eggs > 0 ? ' ' + day.eggLabel + ' ' + labels.reward : ''}`}
                      type="button"
                      onClick={() => selectDay(day.date)}
                      style={{
                        border: isSelected
                          ? '1.5px solid var(--lark-blue)'
                          : day.isToday
                            ? '1.5px solid rgba(51, 112, 255, 0.45)'
                            : '1px solid var(--border-subtle)',
                        borderRadius: 8,
                        background: isSelected ? 'var(--lark-blue-bg)' : st.bg || 'var(--bg-surface)',
                        padding: mobile ? '4px 0' : '6px 4px',
                        whiteSpace: 'nowrap',
                        minHeight: 62,
                        display: 'flex',
                        flexDirection: 'column',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 3,
                        cursor: 'pointer',
                        transition: 'border-color 0.15s ease, background 0.15s ease',
                        opacity: day.isFuture && day.dayStatus === 'pending' ? 0.72 : 1,
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: 3 }}>
                        <span
                          className="calendar-number tabular"
                          style={{
                            fontSize: 13,
                            fontWeight: day.isToday || isSelected ? 700 : 500,
                            color: day.isToday ? (mobile ? '#fff' : 'var(--lark-blue)') : day.dayStatus === 'rest' ? 'var(--ink-tertiary)' : 'var(--ink-primary)',
                          }}
                        >
                          {day.dayOfMonth}
                        </span>
                        {day.isToday && !mobile && (
                          <span style={{ fontSize: 9, background: 'var(--lark-blue)', color: '#fff', borderRadius: 4, padding: '0 3px', lineHeight: '14px' }}>
                            今
                          </span>
                        )}
                      </div>

                      <div style={{ display: 'flex', alignItems: 'center', gap: 3, maxWidth: '100%' }}>
                        <span style={{ fontSize: 11, color: st.text, whiteSpace: 'nowrap' }}>
                          {short}
                        </span>
                      </div>

                      <div style={{ minHeight: 14, fontSize: mobile && (day.eggLabel?.length || 0) > 6 ? 9 : 10, fontWeight: 600, color: 'var(--purple-ink)', display: 'inline-flex', alignItems: 'center', gap: 2 }} className="calendar-reward tabular">
                        {day.eggs > 0 && <>{!mobile && <Gem size={10} />}{day.eggLabel}</>}
                      </div>
                    </button>
                  );
                })}
              </div>
            </>
          )}
        </div>
      </div>

      {/* Selected Day Detail Card */}
      {selectedDay && (
        <div className="ud-card" ref={detail} style={{ scrollMarginTop: 60 }}>
          <div className="ud-card-head" style={{ flexWrap: 'wrap', gap: 8 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <strong className="tabular" style={{ fontSize: 15 }}>
                {selectedDay.date} {WEEKDAY_NAMES[selectedDay.weekday]}
              </strong>
              <span
                className={`ud-tag ${
                  selectedDay.dayStatus === 'normal' ? 'green'
                    : selectedDay.dayStatus === 'missing' ? 'red'
                      : selectedDay.dayStatus === 'late_early' ? 'amber'
                        : selectedDay.dayStatus === 'in_class' ? 'teal'
                          : selectedDay.dayStatus === 'on_leave' || selectedDay.dayStatus === 'exempt' ? 'purple'
                            : selectedDay.dayStatus === 'partial' ? 'blue' : 'gray'
                }`}
              >
                {selectedDay.dayStatusLabel}
              </span>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12 }} className="tabular">
              {selectedDay.hours > 0 && (
                <span style={{ color: 'var(--ink-secondary)' }}>
                  累计 <strong>{selectedDay.hours}h</strong>
                  {selectedDay.ongoingHours > 0 ? `（进行中 +${selectedDay.ongoingHours}h）` : ''}
                </span>
              )}
              {selectedDay.eggs > 0 && (
                <span className="ud-tag purple" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                  <Gem size={11} /> {selectedDay.eggLabel} {labels.reward}
                </span>
              )}
            </div>
          </div>

          <div className="ud-card-body">
            {selectedDay.bonusEggs > 0 && (
              <p className="ud-field-hint" style={{ marginBottom: 10 }}>
                工时奖励 {selectedDay.workEggs} + 抽查奖励 {selectedDay.bonusEggs} = {selectedDay.eggLabel} {labels.reward}
              </p>
            )}
            {selectedDay.exempt ? (
              <div style={{ fontSize: 13, color: 'var(--ink-secondary)', padding: '8px 0' }}>
                当天已配置免签（{selectedDay.sourceLabel || '免签'}），无需签到签退。
              </div>
            ) : selectedDay.nodes.length === 0 ? (
              <div style={{ fontSize: 13, color: 'var(--ink-secondary)', padding: '8px 0' }}>
                {selectedDay.sourceLabel || '当天无排班安排。'}
              </div>
            ) : (
              <div style={{ display: 'grid', gap: 8 }}>
                {selectedDay.nodes.map((node: AttendanceNode) => (
                  <div
                    key={node.key}
                    style={{
                      padding: '10px 12px',
                      borderRadius: 8,
                      border: '1px solid var(--border-subtle)',
                      background: 'var(--bg-sidebar)',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 10,
                      flexWrap: 'wrap',
                    }}
                  >
                    <div style={{ display: 'grid', gap: 3, minWidth: 0 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                        <strong className="tabular" style={{ fontSize: 13 }}>
                          {node.scheduledTime} {node.kind === 'in' ? '签到' : '签退'}
                        </strong>
                        <StatusTag kind={node.kind} status={node.status} />
                        {node.record && (
                          <span className="tabular" style={{ fontSize: 12, color: 'var(--ink-secondary)', display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                            <Clock size={12} />{formatShanghaiTime(node.record.punchedAt)}
                            {node.record.distance !== null && ` · 距${labels.site} ${node.record.distance}m`}
                          </span>
                        )}
                      </div>
                      <div style={{ fontSize: 12, color: 'var(--ink-secondary)', display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                          <MapPin size={12} />{node.locationName}
                        </span>
                        {node.workstationLabel && (
                          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                            <SeatMapLink boot={boot} locationId={node.locationId} focusUserId={selectedUserId} initialDate={selectedDate}>{node.workstationLabel}</SeatMapLink>
                          </span>
                        )}
                        {node.inClass && node.courses?.length > 0 && (
                          <span style={{ color: 'var(--teal-ink)' }}>
                            课程：{node.courses.map(c => c.courseName).join('、')}
                          </span>
                        )}
                        {node.record?.clientSubnet && (
                          <span className="tabular" style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                            <Wifi size={11} />{node.record.clientSubnet}{node.record.networkType ? ` · ${node.record.networkType}` : ''}
                          </span>
                        )}
                        {node.record?.networkAnomaly && (
                          <span className="ud-tag amber" title={node.record.networkAnomalyReason}>
                            网络异常：{node.record.networkAnomalyReason}
                          </span>
                        )}
                        {node.record?.note && <span>{node.record.note}</span>}
                      </div>
                    </div>

                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                      {node.userId === boot.session.userId && ['missing', 'late', 'early'].includes(node.status) && (!node.correction || node.correction.status === 'rejected') && onOpenAppeal && (
                        <button type="button" className="ud-btn sm primary" onClick={() => onOpenAppeal(node)}>
                          {node.correction?.status === 'rejected' ? '重新补签' : '申请补签'}
                        </button>
                      )}
                      {node.correction && (
                        <span className={`ud-tag ${node.correction.status === 'rejected' ? 'red' : 'blue'}`}>
                          补签{node.correction.status === 'pending' ? '审核中' : node.correction.status === 'approved' ? '已通过' : '已驳回'}
                        </span>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
      </>}
    </div>
  );
}
