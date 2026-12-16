import { SeatMapLink } from '../components/SeatMap';
import { labelsFor } from '../terms';
import React, { useEffect, useState } from 'react';
import { ChevronLeft, ChevronRight, Plus, Trash2, Calendar, Settings2, Sparkles } from 'lucide-react';
import { api } from '../api/client';
import type { BootstrapData, LocationItem } from '../types';
import { Drawer } from '../components/Drawer';

interface Props {
  boot: BootstrapData;
  onToast: (msg: string, type?: 'info' | 'success' | 'error') => void;
}

type ShiftDraft = {
  start: string; end: string; locationMode: string; locationId: string;
  locationIds?: string[]; campusSpotProb?: number;
};

function toDraft(s: ShiftDraft): ShiftDraft {
  return { start: s.start, end: s.end, locationMode: s.locationMode || 'fixed', locationId: s.locationId || '',
    locationIds: s.locationIds, campusSpotProb: s.campusSpotProb };
}
function dayShifts(): ShiftDraft[] {
  const mode = { locationMode: 'campus', locationId: '', locationIds: [], campusSpotProb: 20 };
  return [{ ...mode, start: '09:00', end: '12:00' }, { ...mode, start: '14:30', end: '17:30' }];
}

const WEEKDAY_LABELS = ['一', '二', '三', '四', '五', '六', '日'];

function addDaysIso(iso: string, days: number) {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
function mondayOf(iso: string) {
  const day = new Date(`${iso}T12:00:00Z`).getUTCDay();
  return addDaysIso(iso, -(day === 0 ? 6 : day - 1));
}

export function SchedulesPage({ boot, onToast }: Props) {
  const labels = labelsFor(boot);
  const isManager = boot.session.role !== 'user';
  const isOrgAdmin = boot.session.role === 'org_admin';
  const [tab, setTab] = useState<'calendar' | 'rules' | 'holidays'>('calendar');
  const [weekStart, setWeekStart] = useState(mondayOf(boot.today));
  const [groupFilter, setGroupFilter] = useState('');
  const [groups, setGroups] = useState<any[]>([]);
  const [locations, setLocations] = useState<LocationItem[]>([]);
  const [allMembers, setAllMembers] = useState<any[]>([]);
  const [matrix, setMatrix] = useState<any>(null);
  const [rules, setRules] = useState<any[]>([]);
  const [holidays, setHolidays] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);

  // Override Drawer (single day click)
  const [overrideTarget, setOverrideTarget] = useState<{ user: any; date: string; day: any } | null>(null);
  const [ovRest, setOvRest] = useState(false);
  const [ovNote, setOvNote] = useState('');
  const [ovSegs, setOvSegs] = useState<ShiftDraft[]>([]);

  // Rule Drawer
  const [ruleDrawer, setRuleDrawer] = useState<any>(null);
  const [rScopeType, setRScopeType] = useState<'group' | 'user'>('group');
  const [rScopeId, setRScopeId] = useState('');
  const [rFrom, setRFrom] = useState('');
  const [rTo, setRTo] = useState('');
  const [rName, setRName] = useState('工作日双时段（跟随主工位）');
  const [rWeekdays, setRWeekdays] = useState<number[]>([1, 2, 3, 4, 5]);
  const [rSegs, setRSegs] = useState<ShiftDraft[]>([
    { start: '09:00', end: '12:00', locationMode: 'primary_workstation', locationId: '' },
    { start: '14:30', end: '18:00', locationMode: 'primary_workstation', locationId: '' },
  ]);

  // Holiday form
  const [hDate, setHDate] = useState('');
  const [hName, setHName] = useState('');
  const [hKind, setHKind] = useState<'holiday' | 'workday'>('holiday');

  const [saving, setSaving] = useState(false);

  const loadBase = async () => {
    const [gRes, lRes, hRes] = await Promise.all([
      api<{ groups: any[] }>('/api/groups'),
      api<{ locations: LocationItem[] }>('/api/locations'),
      api<{ holidays: any[] }>('/api/holidays'),
    ]);
    setGroups(gRes.groups);
    setLocations(lRes.locations);
    setHolidays(hRes.holidays);
    if (isManager) {
      const [rRes, uRes] = await Promise.all([
        api<{ rules: any[] }>('/api/schedule-rules'),
        api<{ users: any[] }>('/api/users'),
      ]);
      setRules(rRes.rules);
      setAllMembers(uRes.users || []);
    }
  };

  const [mobileDay, setMobileDay] = useState(boot.today);
  const seq = React.useRef(0);
  const loadMatrix = async (start = weekStart, gid = groupFilter) => {
    const current = ++seq.current;
    setLoading(true);
    try {
      const q = new URLSearchParams({ from: start, to: addDaysIso(start, 6), ...(gid ? { groupId: gid } : {}) });
      const res = await api(`/api/schedules/matrix?${q}`);
      if (current !== seq.current) return;
      setMobileDay(old => res.dates.includes(old) ? old : res.dates.includes(boot.today) ? boot.today : start);
      setMatrix(res);
    } catch (e: any) {
      if (current !== seq.current) return;
      setMatrix(null);
      onToast(e.message || '读取排班表失败', 'error');
    } finally {
      if (current === seq.current) setLoading(false);
    }
  };

  useEffect(() => { loadBase().catch(e => onToast(e.message, 'error')); }, []);
  useEffect(() => { loadMatrix(); }, [weekStart, groupFilter]);

  const openCellOverride = (user: any, day: any) => {
    if (!isManager) return;
    setOverrideTarget({ user, date: day.date, day });
    setOvRest(day.isRestDay);
    setOvNote(day.note || '');
    setOvSegs(day.segments?.length
      ? day.segments.map(toDraft)
      : [
          { start: '09:00', end: '12:00', locationMode: 'primary_workstation', locationId: '' },
          { start: '14:30', end: '18:00', locationMode: 'primary_workstation', locationId: '' },
        ]);
  };

  const handleSaveOverride = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!overrideTarget) return;
    setSaving(true);
    try {
      await api('/api/schedule-overrides', {
        userId: overrideTarget.user.id,
        date: overrideTarget.date,
        isRestDay: ovRest,
        segments: ovRest ? [] : ovSegs.map(s => ({ ...s, locationId: s.locationMode === 'fixed' ? s.locationId : null })),
        note: ovNote,
      });
      onToast('单日调班已生效', 'success');
      setOverrideTarget(null);
      await loadMatrix();
    } catch (err: any) {
      onToast(err.message, 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleClearOverride = async () => {
    if (!overrideTarget) return;
    setSaving(true);
    try {
      await api(`/api/schedule-overrides/${encodeURIComponent(overrideTarget.user.id)}/${overrideTarget.date}`, {}, 'DELETE');
      onToast('已恢复为默认周期排班规则', 'success');
      setOverrideTarget(null);
      await loadMatrix();
    } catch (err: any) {
      onToast(err.message, 'error');
    } finally {
      setSaving(false);
    }
  };

  const openNewRule = (rule?: any, campus = false) => {
    setRuleDrawer(rule || { isNew: true });
    setRScopeType(rule?.scopeType || (campus ? 'user' : 'group'));
    setRScopeId(rule?.scopeId || (campus ? '' : groups[0]?.id || ''));
    setRFrom(rule?.effectiveFrom || (campus ? addDaysIso(boot.today, 1) : ''));
    setRTo(rule?.effectiveTo || '');
    setRName(rule?.name || (campus ? '校内日班' : '工作日双时段（自动匹配主工位）'));
    setRWeekdays(rule?.weekdays || [1, 2, 3, 4, 5]);
    setRSegs(campus ? dayShifts() : rule?.segments?.map(toDraft) || [
      { start: '09:00', end: '12:00', locationMode: 'primary_workstation', locationId: '' },
      { start: '14:30', end: '18:00', locationMode: 'primary_workstation', locationId: '' },
    ]);
  };

  const handleSaveRule = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      const payload = {
        scopeType: rScopeType,
        scopeId: rScopeId,
        name: rName,
        weekdays: rWeekdays,
        segments: rSegs.map(s => ({ ...s, locationId: s.locationMode === 'fixed' ? s.locationId : null })),
        active: ruleDrawer?.active ?? true,
        effectiveFrom: rFrom, effectiveTo: rTo,
      };
      if (ruleDrawer?.isNew) {
        await api('/api/schedule-rules', payload, 'POST');
        onToast(rFrom > boot.today ? `规则已创建，${rFrom} 起生效` : '周期排班规则已创建', 'success');
      } else {
        await api(`/api/schedule-rules/${encodeURIComponent(ruleDrawer.id)}`, payload, 'PATCH');
        onToast('排班规则已更新', 'success');
      }
      setRuleDrawer(null);
      await loadBase();
      await loadMatrix();
    } catch (err: any) {
      onToast(err.message, 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteRule = async (id: string) => {
    if (saving || boot.session.previewing) return;
    if (!confirm('确定删除这条周期排班规则吗？')) return;
    setSaving(true);
    try {
      await api(`/api/schedule-rules/${encodeURIComponent(id)}`, {}, 'DELETE');
      onToast('规则已删除', 'success');
      await loadBase();
      await loadMatrix();
    } catch (err: any) {
      onToast(err.message || '删除规则失败', 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleAddHoliday = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving || boot.session.previewing || !hDate || !hName.trim()) return;
    setSaving(true);
    try {
      await api('/api/holidays', { date: hDate, name: hName.trim(), kind: hKind });
      setHDate('');
      setHName('');
      onToast('节假日/调休日期已保存', 'success');
      await loadBase();
      await loadMatrix();
    } catch (err: any) {
      onToast(err.message || '保存节假日失败', 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteHoliday = async (date: string, name: string) => {
    if (saving || boot.session.previewing) return;
    if (!confirm(`确定删除「${date} · ${name}」吗？`)) return;
    setSaving(true);
    try {
      await api(`/api/holidays/${encodeURIComponent(date)}`, {}, 'DELETE');
      onToast('已删除该节假日/调休日期', 'success');
      await loadBase();
      await loadMatrix();
    } catch (err: any) {
      onToast(err.message || '删除失败', 'error');
    } finally {
      setSaving(false);
    }
  };

  const renderSegmentEditor = (
    segs: ShiftDraft[],
    setSegs: (v: ShiftDraft[]) => void,
  ) => {
    const first = segs[0];
    const campus = first?.locationMode === 'campus';
    const ids = first?.locationIds || [];
    const updateAll = (next: Partial<ShiftDraft>) => setSegs(segs.map(s => ({ ...s, ...next })));
    const limits = campus ? { min: '06:00', max: '18:00' } : {};
    return (
    <div className="shift-editor">
      <label className="day-toggle">
        <input type="checkbox" checked={campus} onChange={e => {
          const enabled = e.target.checked;
          updateAll({ locationMode: enabled ? 'campus' : 'primary_workstation', locationId: '',
            locationIds: enabled ? ids : undefined, campusSpotProb: enabled ? 20 : undefined });
          if (enabled && setSegs === setRSegs && !rFrom) setRFrom(addDaysIso(boot.today, 1));
        }} />
        校内日班
      </label>
      {campus && <div className="day-settings">
        <strong>允许签到的区域（可多选）</strong>
        <div className="day-hint">无固定工位时，签到、抽查和签退可任选下列区域。分配工位后次日起按主工位考勤，撤销后次日恢复。</div>
        <div className="day-zones">
          {locations.map(loc => <label key={loc.id}>
            <input type="checkbox" checked={ids.includes(loc.id)}
              onChange={e => updateAll({ locationIds: e.target.checked ? [...ids, loc.id] : ids.filter(id => id !== loc.id) })} />
            <span>{loc.name}<small className="zone-rate">半径 {loc.radius} 米 · 满 {loc.fullHours} 小时得 {loc.eggUnitRmb ?? 50} {labels.reward}</small></span>
          </label>)}
        </div>
        <div className="day-hint">{!ids.length && '请至少勾选一个区域。'}{isOrgAdmin
          ? `校园或宿舍范围可在「${labels.site}与工位」中新增或编辑，无需创建工位。`
          : '需要新增校园或宿舍范围时，请联系组织管理员。'}每段按签到地点计算奖励。</div>
        <label className="day-prob">每时段抽查概率
          <input className="ud-input" type="number" min="1" max="100" step="1" required
            value={first.campusSpotProb ?? ''} onChange={e => updateAll({ campusSpotProb: e.target.value ? Number(e.target.value) : undefined })} />%
        </label>
        <div className="day-hint">只在已签到、未签退的学习时段随机抽查。响应时间沿用分组设置。日班限 06:00–18:00，晚上无需打卡。</div>
      </div>}
      {segs.map((s, idx) => (
        <div key={idx} style={{ padding: 10, borderRadius: 8, background: 'var(--bg-sidebar)', border: '1px solid var(--border-subtle)', display: 'grid', gap: 8 }}>
          <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0,1fr) minmax(0,1fr) auto', gap: 8, alignItems: 'center' }}>
            <input type="time" {...limits} aria-label={`时段${idx+1}签到`} className="ud-input" value={s.start} onChange={e => setSegs(segs.map((item, i) => i === idx ? { ...item, start: e.target.value } : item))} required />
            <input type="time" {...limits} aria-label={`时段${idx+1}签退`} className="ud-input" value={s.end} onChange={e => setSegs(segs.map((item, i) => i === idx ? { ...item, end: e.target.value } : item))} required />
            {segs.length > 1 && (
              <button type="button" className="ud-btn ghost sm" style={{ color: 'var(--red-ink)' }} aria-label={`删除时段${idx+1}`} onClick={() => setSegs(segs.filter((_, i) => i !== idx))}>
                <Trash2 size={14} />
              </button>
            )}
          </div>
          {!campus && <div style={{ display: 'grid', gridTemplateColumns: s.locationMode === 'fixed' ? '1fr 1.2fr' : '1fr', gap: 8 }}>
            <select
              className="ud-select"
              value={s.locationMode}
              onChange={e => {
                const nextMode = e.target.value;
                setSegs(segs.map((item, i) => i === idx
                  ? { ...item, locationMode: nextMode, locationId: nextMode === 'fixed' && !item.locationId ? (locations[0]?.id || '') : item.locationId }
                  : item));
              }}
            >
              <option value="primary_workstation">跟随成员主工位{labels.site}（推荐）</option>
              <option value="fixed">指定固定工作{labels.site}</option>
            </select>
            {s.locationMode === 'fixed' && (
              <select
                className="ud-select"
                value={s.locationId}
                onChange={e => setSegs(segs.map((item, i) => i === idx ? { ...item, locationId: e.target.value } : item))}
                required
              >
                <option value="">选择{labels.site}</option>
                {locations.map(l => <option key={l.id} value={l.id}>{l.name}</option>)}
              </select>
            )}
          </div>}
        </div>
      ))}
      <button
        type="button"
        className="ud-btn text sm"
        style={{ justifySelf: 'start' }}
        onClick={() => setSegs([...segs, campus ? { ...first, start: '14:30', end: '17:30' } : { start: '14:30', end: '18:00', locationMode: 'primary_workstation', locationId: '' }])}
      >
        <Plus size={13} />添加时段
      </button>
    </div>
    );
  };

  const ruleScope = (r: any) => r.scopeType === 'group'
    ? groups.find(g => g.id === r.scopeId)?.name || '分组规则'
    : matrix?.users?.find((u: any) => u.id === r.scopeId)?.name || r.scopeName || '个人规则';
  const ruleDetail = (r: any) => {
    const first = r.segments[0];
    return <>
      {first?.locationMode === 'campus' && <div className="day-rule-info">
        {first.locationIds.map((id: string) => locations.find(l => l.id === id)?.shortName || '区域已停用').join('、')} · 抽查 {first.campusSpotProb}%
      </div>}
      {(r.effectiveFrom || r.effectiveTo) && <div className="day-hint">{r.effectiveFrom || '即日'} 至 {r.effectiveTo || '长期'}</div>}
    </>;
  };

  return (
    <div>
      {isManager && (
        <div className="ud-tabs">
          <button className={`ud-tab ${tab === 'calendar' ? 'active' : ''}`} onClick={() => setTab('calendar')}>
            周排班日历（点击单日调班）
          </button>
          <button className={`ud-tab ${tab === 'rules' ? 'active' : ''}`} onClick={() => setTab('rules')}>
            周期排班规则（{rules.length}）
          </button>
          {isOrgAdmin && (
            <button className={`ud-tab ${tab === 'holidays' ? 'active' : ''}`} onClick={() => setTab('holidays')}>
              节假日与调休（{holidays.length}）
            </button>
          )}
        </div>
      )}

      {tab === 'calendar' && (
        <div className="ud-card">
          <div className="ud-toolbar">
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              <button className="ud-btn sm" onClick={() => setWeekStart(addDaysIso(weekStart, -7))}><ChevronLeft size={14} /></button>
              <span className="tabular" style={{ fontWeight: 600, fontSize: 14, padding: '0 6px', whiteSpace: 'nowrap' }}>
                {weekStart} — {addDaysIso(weekStart, 6)}
              </span>
              <button className="ud-btn sm" onClick={() => setWeekStart(addDaysIso(weekStart, 7))}><ChevronRight size={14} /></button>
              <button className="ud-btn sm" onClick={() => setWeekStart(mondayOf(boot.today))}>本周</button>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginLeft: 'auto', flexWrap: 'wrap' }}>
              {isManager && (
                <select className="ud-select" style={{ width: 160 }} value={groupFilter} onChange={e => setGroupFilter(e.target.value)}>
                  <option value="">全部分组</option>
                  {groups.map(g => <option key={g.id} value={g.id}>{g.name}</option>)}
                </select>
              )}
              {isManager && (
                <button className="ud-btn sm primary" onClick={() => openNewRule()}>
                  <Settings2 size={14} />新增周期规则
                </button>
              )}
            </div>
          </div>

          {!loading && !matrix && <div className="ud-banner danger">未能读取排班表 <button className="ud-btn sm" onClick={() => loadMatrix()}>重试</button></div>}
          {(loading || matrix) && <div className="ud-table-wrap desktop-only-table">
            {loading || !matrix ? (
              <div style={{ padding: 40, textAlign: 'center', color: 'var(--ink-secondary)' }}>正在计算排班矩阵…</div>
            ) : (
              <table className="ud-table" style={{ minWidth: 920 }}>
                <thead>
                  <tr>
                    <th style={{ width: 140 }}>成员</th>
                    {matrix.dates.map((d: string, i: number) => (
                      <th key={d} style={{ textAlign: 'center', background: d === boot.today ? 'var(--lark-blue-tint)' : undefined }}>
                        <div style={{ color: d === boot.today ? 'var(--lark-blue)' : undefined, fontWeight: 600 }}>
                          周{WEEKDAY_LABELS[i]} {d.slice(5)}
                        </div>
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {matrix.rows.map((row: any) => {
                    const user = matrix.users.find((u: any) => u.id === row.userId);
                    if (!user) return null;
                    return (
                      <tr key={row.userId}>
                        <td>
                          <div style={{ fontWeight: 600 }}>{user.name}</div>
                          <div style={{ fontSize: 11, color: 'var(--ink-secondary)' }}>
                            {user.exemptAttendance ? '免签' : user.departmentPath || '—'}
                          </div>
                        </td>
                        {row.days.map((day: any) => (
                          <td key={day.date} style={{ padding: 6, verticalAlign: 'top' }}>
                            <button
                              type="button"
                              onClick={() => openCellOverride(user, day)}
                              disabled={!isManager || user.exemptAttendance || boot.session.previewing}
                              style={{
                                width: '100%', minHeight: 74, padding: 6, borderRadius: 6, textAlign: 'left',
                                border: day.overrideId ? '1px solid var(--lark-blue-border)' : '1px solid var(--border-subtle)',
                                background: day.overrideId ? 'var(--lark-blue-tint)' : 'var(--bg-surface)',
                                display: 'flex', flexDirection: 'column', gap: 4,
                              }}
                            >
                              {day.exempt ? (
                                <span className="ud-tag purple">免签</span>
                              ) : day.isRestDay ? (
                                <span style={{ fontSize: 11, color: 'var(--ink-tertiary)', margin: 'auto' }}>
                                  {day.source === 'holiday' ? day.sourceLabel : day.source === 'override_rest' ? '单日休假' : '休息'}
                                </span>
                              ) : (
                                day.segments.map((seg: any, idx: number) => (
                                  <div
                                    key={idx}
                                    style={{
                                      padding: '3px 6px', borderRadius: 4, fontSize: 11,
                                      borderLeft: `3px solid ${seg.locationColor}`,
                                      background: seg.inClassExempt ? 'var(--teal-bg)' : (seg.inOnLeave && seg.outOnLeave) ? 'var(--lark-blue-soft)' : 'var(--bg-sidebar)',
                                    }}
                                  >
                                    <div style={{ fontWeight: 600, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                                      {seg.workstationLabel ? seg.workstationLabel.split(' · ')[0] : seg.locationShortName}
                                    </div>
                                    <div className="tabular" style={{ color: 'var(--ink-secondary)' }}>
                                      {seg.start}–{seg.end}
                                      {seg.inClassExempt ? ' · 上课中' : (seg.inOnLeave || seg.outOnLeave) ? ' · 请假' : ''}
                                    </div>
                                  </div>
                                ))
                              )}
                            </button>
                            {!day.exempt && !day.isRestDay && day.segments.filter((s:any,i:number,all:any[]) =>
                              s.locationId && s.workstationLabel && all.findIndex(a => a.locationId === s.locationId) === i)
                              .map((s:any) => <SeatMapLink key={s.locationId} boot={boot} locationId={s.locationId}
                                focusUserId={row.userId} initialDate={day.date}>{s.workstationLabel.split(' · ')[0]}</SeatMapLink>)}
                          </td>
                        ))}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>}
          <div className="mobile-card-list shift-list">
            {loading ? <p>正在读取排班…</p> : matrix && <>
              {isManager && <div className="shift-days">
                {matrix.dates.map((d: string, i: number) => <button key={d} aria-pressed={mobileDay === d}
                  aria-label={`${d} 周${WEEKDAY_LABELS[i]}`} onClick={() => setMobileDay(d)}>
                  <span>周{WEEKDAY_LABELS[i]}</span><strong>{d === boot.today ? '今' : d.slice(8)}</strong>
                </button>)}
              </div>}
              {!matrix.rows.length && <p>当前范围内没有可显示的成员。</p>}
              {matrix.rows.map((row: any) => {
                const user = matrix.users.find((u:any) => u.id === row.userId);
                if (!user) return null;
                return row.days.map((d:any, i:number) => {
                  if (isManager && d.date !== mobileDay) return null;
                  const editable = isManager && !user.exemptAttendance && !boot.session.previewing;
                  return <div className="shift-row" key={row.userId + d.date}>
                    <div className="shift-row-head">
                      <strong>{isManager ? user.name : `周${WEEKDAY_LABELS[i]}　${d.date.slice(5)}`}</strong>
                      {d.date === boot.today && !isManager && <span className="ud-tag blue">今天</span>}
                      {editable && <button className="ud-btn sm" onClick={() => openCellOverride(user,d)}>调班</button>}
                    </div>
                    {d.exempt ? '免签' : d.isRestDay || !d.segments.length ? (d.sourceLabel || '休息') : d.segments.map((seg:any, j:number) =>
                      <div key={j} className="shift-line">
                        <strong>{seg.start}–{seg.end}</strong>
                        <span>{seg.workstationLabel && seg.locationId
                          ? <SeatMapLink boot={boot} locationId={seg.locationId} focusUserId={row.userId} initialDate={d.date}>{seg.workstationLabel}</SeatMapLink>
                          : seg.locationShortName || '未绑定工位'}
                          {seg.inClassExempt ? <span style={{ whiteSpace: 'nowrap' }}> · 上课免签</span> : (seg.inOnLeave || seg.outOnLeave) ? <span style={{ whiteSpace: 'nowrap' }}> · 请假</span> : ''}</span>
                      </div>)}
                  </div>;
                });
              })}
            </>}
          </div>
        </div>
      )}

      {tab === 'rules' && (
        <div className="ud-card">
          <div className="ud-toolbar">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Sparkles size={15} color="var(--lark-blue)" />
              <strong>一次配置长期生效，自动结合工位、节假日与课表计算每日排班</strong>
            </div>
            <button className="ud-btn sm" style={{ marginLeft: 'auto' }} onClick={() => openNewRule(undefined, true)}>
              <Plus size={14} />新建校内日班
            </button>
            <button className="ud-btn sm primary" onClick={() => openNewRule()}>
              <Plus size={14} />新建周期规则
            </button>
          </div>
          <div className="mobile-card-list day-rules">
            {!rules.length && <div className="day-hint">暂无周期排班规则</div>}
            {rules.map(r => <div key={r.id} className="day-rule">
              <div className="day-rule-title"><strong>{r.name}</strong><span className="ud-tag blue">{ruleScope(r)}</span></div>
              <div>周{r.weekdays.map((d: number) => WEEKDAY_LABELS[d-1]).join('、')}</div>
              <div>{r.segments.map((s: ShiftDraft) => `${s.start}–${s.end}`).join('　')}</div>
              {ruleDetail(r)}
              <div className="day-rule-actions">
                <button className="ud-btn sm" onClick={() => openNewRule(r)}>编辑</button>
                <button className="ud-btn text sm" onClick={() => handleDeleteRule(r.id)}>删除</button>
              </div>
            </div>)}
          </div>
          <div className="ud-table-wrap desktop-only-table">
            <table className="ud-table">
              <thead>
                <tr>
                  <th>规则名称</th>
                  <th>适用对象</th>
                  <th>生效星期</th>
                  <th>工作时段与地点模式</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {rules.length === 0 ? (
                  <tr><td colSpan={5} style={{ textAlign: 'center', padding: 36, color: 'var(--ink-secondary)' }}>尚未创建周期排班规则</td></tr>
                ) : rules.map(r => (
                  <tr key={r.id}>
                    <td><strong>{r.name}</strong>{ruleDetail(r)}</td>
                    <td>
                      <span className="ud-tag blue">
                        {ruleScope(r)}
                      </span>
                    </td>
                    <td>{r.weekdays.map((d: number) => `周${WEEKDAY_LABELS[d - 1]}`).join('、')}</td>
                    <td>
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                        {r.segments.map((s: any, i: number) => (
                          <span key={i} className="ud-tag gray tabular">
                            {s.start}–{s.end} · {s.locationMode === 'campus' ? '校内日班' : s.locationMode === 'primary_workstation' ? '跟随主工位' : (locations.find(l => l.id === s.locationId)?.shortName || '指定地点')}
                          </span>
                        ))}
                      </div>
                    </td>
                    <td>
                      <button className="ud-btn text sm" onClick={() => openNewRule(r)}>编辑</button>
                      <button className="ud-btn text sm" style={{ color: 'var(--red-ink)' }} onClick={() => handleDeleteRule(r.id)}>删除</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {tab === 'holidays' && (
        <div className="ud-card">
          <div className="ud-card-head"><h3>法定节假日 / 寒暑假 / 调休工作日</h3></div>
          <div className="ud-card-body">
            <form onSubmit={handleAddHoliday} style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 16 }}>
              <input type="date" className="ud-input" style={{ width: 150 }} value={hDate} onChange={e => setHDate(e.target.value)} required />
              <input className="ud-input" style={{ width: 200 }} placeholder="名称，如：元旦放假 / 国庆调休" value={hName} onChange={e => setHName(e.target.value)} required />
              <select className="ud-select" style={{ width: 150 }} value={hKind} onChange={e => setHKind(e.target.value as any)}>
                <option value="holiday">放假（跳过排班）</option>
                <option value="workday">调休（套用工作日）</option>
              </select>
              <button type="submit" className="ud-btn primary" disabled={saving || boot.session.previewing}><Calendar size={14} />{saving ? '保存中…' : '添加日期'}</button>
            </form>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
              {holidays.length === 0 ? (
                <span style={{ fontSize: 13, color: 'var(--ink-secondary)' }}>暂无已配置的特殊节假日。</span>
              ) : holidays.map(h => (
                <div key={h.date} className={`ud-tag ${h.kind === 'holiday' ? 'green' : 'amber'}`} style={{ padding: '4px 10px' }}>
                  <span className="tabular">{h.date}</span> · {h.name}（{h.kind === 'holiday' ? '放假' : '调休工作日'}）
                  <button
                    type="button"
                    aria-label={`删除 ${h.date} ${h.name}`}
                    disabled={saving || boot.session.previewing}
                    style={{ border: 0, background: 'transparent', marginLeft: 4, color: 'inherit', padding: 0, cursor: 'pointer' }}
                    onClick={() => handleDeleteHoliday(h.date, h.name)}
                  >
                    ×
                  </button>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* Single-day Override Drawer */}
      <Drawer
        open={Boolean(overrideTarget)}
        title={overrideTarget ? `单日调班 · ${overrideTarget.user.name}` : ''}
        subtitle={overrideTarget ? `${overrideTarget.date}（仅影响当天，不改动周期规则与已有签到签退记录）` : ''}
        onClose={() => setOverrideTarget(null)}
        footer={
          <>
            {overrideTarget?.day?.overrideId && (
              <button type="button" className="ud-btn danger" style={{ marginRight: 'auto' }} onClick={handleClearOverride} disabled={saving}>
                恢复默认规则
              </button>
            )}
            <button type="button" className="ud-btn" onClick={() => setOverrideTarget(null)}>取消</button>
            <button type="submit" form="override-form" className="ud-btn primary" disabled={saving}>保存调班</button>
          </>
        }
      >
        <form id="override-form" onSubmit={handleSaveOverride}>
          <div className="ud-field">
            <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 500 }}>
              <input type="checkbox" checked={ovRest} onChange={e => setOvRest(e.target.checked)} />
              <span>当天设为休息 / 免排班</span>
            </label>
          </div>
          {!ovRest && (
            <div className="ud-field">
              <label className="ud-field-label">当天签到/签退时段与{labels.site}</label>
              {renderSegmentEditor(ovSegs, setOvSegs)}
            </div>
          )}
          <div className="ud-field">
            <label className="ud-field-label">调班备注</label>
            <input className="ud-input" value={ovNote} onChange={e => setOvNote(e.target.value)} placeholder="例如：临时去呼和浩特市大数据服务中心联调" />
          </div>
        </form>
      </Drawer>

      {/* Recurring Rule Drawer */}
      <Drawer
        open={Boolean(ruleDrawer)}
        title={ruleDrawer?.isNew ? '新建周期排班规则' : '编辑周期排班规则'}
        subtitle={rSegs[0]?.locationMode === 'campus' ? '校内或宿舍均可学习，晚上无需打卡' : '个人规则优先于分组规则，单日调班优先于周期规则'}
        onClose={() => setRuleDrawer(null)}
        footer={
          <>
            <button type="button" className="ud-btn" onClick={() => setRuleDrawer(null)}>取消</button>
            <button type="submit" form="rule-form" className="ud-btn primary" disabled={saving}>保存规则</button>
          </>
        }
      >
        <form id="rule-form" onSubmit={handleSaveRule}>
          <div className="ud-field">
            <label className="ud-field-label">规则名称 *</label>
            <input className="ud-input" value={rName} onChange={e => setRName(e.target.value)} required />
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0,1fr) minmax(0,1.5fr)', gap: 10 }}>
            <div className="ud-field">
              <label className="ud-field-label">适用维度</label>
              <select className="ud-select" aria-label="适用维度" value={rScopeType} onChange={e => { setRScopeType(e.target.value as 'group' | 'user'); setRScopeId(''); }}>
                <option value="group">整个管理分组</option>
                <option value="user">单个成员专属</option>
              </select>
            </div>
            <div className="ud-field">
              <label className="ud-field-label">目标对象</label>
              <select className="ud-select" aria-label="目标对象" value={rScopeId} onChange={e => setRScopeId(e.target.value)} required>
                <option value="">请选择</option>
                {rScopeType === 'group'
                  ? groups.map(g => <option key={g.id} value={g.id}>{g.name}</option>)
                  : (allMembers.length ? allMembers : (matrix?.users || [])).map((u: any) => <option key={u.id} value={u.id} disabled={u.exemptAttendance && u.id !== rScopeId}>{u.name}{u.exemptAttendance && ' · 免签'}</option>)}
                {rScopeType === 'user' && rScopeId && ruleDrawer?.scopeName && !(allMembers.length ? allMembers : (matrix?.users || [])).some((u:any) => u.id === rScopeId) &&
                  <option value={rScopeId}>{ruleDrawer.scopeName}</option>}
              </select>
            </div>
          </div>
          <div className="ud-field">
            <div className="day-dates">
              <label>生效日期<input type="date" className="ud-input" value={rFrom} onChange={e => setRFrom(e.target.value)}
                required={rSegs[0]?.locationMode === 'campus'} /></label>
              <label>结束日期（可选）<input type="date" className="ud-input" min={rFrom} value={rTo} onChange={e => setRTo(e.target.value)} /></label>
            </div>
            <label className="ud-field-label">生效星期</label>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(7, 1fr)', gap: 6 }}>
              {WEEKDAY_LABELS.map((label, idx) => {
                const num = idx + 1;
                const checked = rWeekdays.includes(num);
                return (
                  <button
                    key={num}
                    type="button"
                    className={`ud-btn sm ${checked ? 'primary' : ''}`}
                    aria-pressed={checked} style={{ padding: 0, minWidth: 0 }}
                    onClick={() => setRWeekdays(prev => checked ? prev.filter(x => x !== num) : [...prev, num].sort())}
                  >
                    周{label}
                  </button>
                );
              })}
            </div>
          </div>
          <div className="ud-field">
            <label className="ud-field-label">每日签到/签退时段与地点</label>
            {renderSegmentEditor(rSegs, setRSegs)}
          </div>
        </form>
      </Drawer>
    </div>
  );
}
