import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Armchair, CalendarDays, Search, X, Users, LayoutGrid } from 'lucide-react';
import { api, formatShanghaiTime } from '../api/client';
import { labelsFor } from '../terms';
import type { BootstrapData, LocationItem } from '../types';
import { useLiveRefresh } from '../useLiveRefresh';
import { Drawer } from './Drawer';
import { SeatPlan, type Desk, type Period, type PlanData } from './SeatPlan';

interface Props {
  boot: BootstrapData;
  locationId?: string;
  locations?: LocationItem[];
  startRoomId?: string;
  initialDate?: string;
  focusUserId?: string;
  focusDeskId?: string;
  onPick?: (desk: Desk) => void;
  onEdit?: (desk: Desk) => void;
  onConfigure?: () => void;
  onMembers?: () => void;
  toolbar?: (data: PlanData) => React.ReactNode;
}
const periods = { day: '全天', am: '上午', pm: '下午' };
const statusLabels: Record<string,string> = { missing:'缺卡', normal:'正常', early:'早退', late:'迟到', on_leave:'请假', in_class:'上课', pending:'未到时间', exempt:'免签' };

function SeatDetails({ data, desk, onClose, onEdit }: {
  data: PlanData; desk: Desk; onClose: () => void; onEdit: Props['onEdit'];
}) {
  return createPortal(<div className="seat-dialog seat-details" onClick={e => e.stopPropagation()}>
    <Drawer open title={desk.displayCode || desk.code} onClose={onClose}
      subtitle={[data.shortName,desk.buildingRoom,desk.zone].filter(Boolean).join(' · ')}
      footer={onEdit && <button type="button" className="ud-btn primary" onClick={() => { onClose(); onEdit(desk); }}>编辑工位</button>}>
      <div className="seat-detail-title">{data.date} · {periods[data.period]} · {desk.seatType === 'shared' ? '共享工位' : desk.seatType === 'flexible' ? '临时工位' : '固定工位'}</div>
      {desk.conflict && <p className="seat-state is-missing">同一时段使用人数超过工位容量</p>}
      {desk.occupants.map(p => <section className="seat-record" key={p.userId}>
        <h3>{p.name}{p.mine && '（我）'} <span className={`seat-state is-${p.state}`}>{p.label}</span></h3>
        {!!p.booking && <p className="seat-note">临时认领 · {p.booking === 'full' ? '全天' : periods[p.booking]}</p>}
        {p.events.map((ev,i) => <div className="seat-event" key={i}>
          <span>{ev.time} {ev.kind === 'in' ? '签到' : '签退'}</span>
          <span>{ev.punchedAt ? formatShanghaiTime(ev.punchedAt).slice(0,5) : '—'}</span>
          <span className={ev.status === 'missing' ? 'seat-state is-missing' : ''}>{ev.status === 'pending' ? (ev.kind === 'in' ? '待签到' : '待签退') : statusLabels[ev.status] || (ev.punchedAt ? '已打卡' : '待确认')}</span>
        </div>)}
      </section>)}
      {desk.restricted && <p className="seat-note">其他组成员的姓名和考勤仅对相应负责人可见。</p>}
      {!desk.restricted && !desk.occupants.length && <p className="seat-note">这个工位暂时无人使用。</p>}
    </Drawer>
  </div>,document.body);
}

export function SeatMapLink({ children, className, ...props }: Props & { children?: React.ReactNode; className?: string }) {
  const [open, setOpen] = useState(false);
  const title = props.onPick ? '按图选座' : '工位图';
  return <>
    <button type="button" className={className || 'seat-link'} title={title}
      onClick={e => { e.stopPropagation(); setOpen(true); }}>
      <LayoutGrid size={13} aria-hidden="true"/>{children || title}
    </button>
    {open && createPortal(<div className="seat-dialog" onClick={e => e.stopPropagation()}>
      <Drawer open title={title} onClose={() => setOpen(false)}>
        <SeatMap {...props} onPick={props.onPick && (desk => { props.onPick!(desk); setOpen(false); })}/>
      </Drawer>
    </div>,document.body)}
  </>;
}

export function SeatMap({ boot, locationId: fixed, locations, startRoomId, initialDate, focusUserId, focusDeskId, onPick, onEdit, onConfigure, onMembers, toolbar }: Props) {
  const session = boot.session;
  const site = labelsFor(boot).site;
  const [rooms, setRooms] = useState<LocationItem[]>([]);
  const [roomId, setRoomId] = useState(fixed || startRoomId || '');
  const [date, setDate] = useState(initialDate || boot.today);
  const [period, setPeriod] = useState<Period>('day');
  const [data, setData] = useState<PlanData | null>(null);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const [openDesk, setOpenDesk] = useState('');
  const [filter, setFilter] = useState('');
  const [show, setShow] = useState('');
  const [search, setSearch] = useState(false);
  const [onlyGroup, setOnlyGroup] = useState(false);
  const manual = useRef(!!startRoomId);
  const version = useRef(0);
  const scope = [session.userId,session.role,session.managedGroupIds,session.managedLocationIds].join('|');
  const query = new URLSearchParams({ locationId: roomId, date, period }).toString();

  useEffect(() => {
    if (fixed) { setRoomId(fixed); return; }
    let closed = false;
    async function listRooms() {
      try {
        const all = locations || (await api<{ locations: LocationItem[] }>('/api/locations')).locations;
        if (closed) return;
        const available = session.role === 'user' ? all.filter(l => session.managedLocationIds?.includes(l.id)) : all;
        setRooms(available);
        const first = available.find(l => l.workstationCount && session.managedLocationIds?.includes(l.id))
          || available.find(l => l.workstationCount) || available[0];
        setRoomId(id => available.some(l => l.id === id) ? id : first?.id || '');
        if (!first) setError(`暂无可查看的${site}`);
      } catch (e: any) { if (!closed) setError(e.message || `读取${site}失败`); }
    }
    void listRooms();
    return () => { closed = true; };
  }, [fixed,locations,scope,retry]);

  async function load() {
    if (!roomId) return;
    const n = ++version.current;
    try {
      const result = await api<PlanData>(`/api/workstations/map?${query}`);
      if (n !== version.current) return;
      if (!fixed && !manual.current && result.team && !result.manageRoom && !result.team.locationCounts[roomId]) {
        const best = Object.entries(result.team.locationCounts).sort((a,b) => b[1]-a[1])[0];
        if (best && rooms.some(l => l.id === best[0])) {
          manual.current = true;
          setRoomId(best[0]); return;
        }
      }
      setError('');
      setData(result);
    } catch (e: any) {
      if (n === version.current) { setData(null); setError(e.message || '读取工位图失败'); }
    }
  }
  useEffect(() => {
    setData(null); setOpenDesk('');
    if (roomId) { setError(''); void load(); }
    return () => { version.current++; };
  }, [query, scope, retry]);
  useLiveRefresh(() => { if (date === boot.today && roomId) void load(); });
  const selectRoom = (id: string) => {
    manual.current = true; setRoomId(id); setFilter(''); setOnlyGroup(false); setShow('');
  };
  const q = filter.trim().toLowerCase();
  const desks = data?.workstations || [];
  const signedIn = (p: Desk['occupants'][number]) => p.events.some(ev => ev.kind === 'in' && ev.punchedAt);
  const matches = desks.filter(w => {
    if (show === 'conflict' && !w.conflict) return false;
    if (show === 'signed' && !w.occupants.some(signedIn)) return false;
    if (show === 'missing' || show === 'pending') {
      if (!w.occupants.some(p => p.state === show)) return false;
    }
    if (onlyGroup && !w.occupants.some(p => p.inGroup)) return false;
    if (q) return [w.displayCode,w.code,w.zone,...w.occupants.map(p => p.name)].some(v => v?.toLowerCase().includes(q));
    if (show || onlyGroup) return true;
    if (focusDeskId) return w.id === focusDeskId;
    if (focusUserId) return w.occupants.some(p => p.userId === focusUserId);
    return true;
  });
  const highlight = show || onlyGroup || q || focusDeskId || focusUserId ? new Set(matches.map(d => d.id)) : null;
  const selected = desks.find(d => d.id === openDesk);
  const people = [...new Map(desks.flatMap(w => w.occupants).map(p => [p.userId,p])).values()];
  const signed = people.filter(signedIn).length;
  const missing = people.filter(p => p.state === 'missing').length;
  const waiting = people.filter(p => p.state === 'pending').length;
  const conflicts = desks.filter(d => d.conflict).length;
  const team = data?.team;
  function metric(key: string, title: string, count: number, tone: string) {
    return <button type="button" aria-pressed={show === key} className={tone}
      onClick={() => { setShow(show === key ? '' : key); setFilter(''); setOnlyGroup(false); }}>{title} {count}</button>;
  }

  return <section className="seat-section" aria-label="工位图">
    <div className="seat-top">
      <h2><Armchair size={18} aria-hidden="true"/>工位图</h2>
      {fixed ? <strong>{data?.shortName}</strong> :
        <select aria-label={`工位图${site}`} value={roomId} onChange={e => selectRoom(e.target.value)}>
          {rooms.map(l => <option key={l.id} value={l.id}>{l.shortName || l.name}</option>)}
        </select>}
      {!data?.personal && <button className="seat-find" type="button" aria-label={search ? '关闭查找' : '查找工位或姓名'}
        onClick={() => { setSearch(!search); setFilter(''); }}>{search ? <X size={17}/> : <Search size={17}/>}</button>}
    </div>
    {search && <input autoFocus type="search" className="ud-input seat-search" value={filter} aria-label="查找工位或姓名"
      placeholder="姓名、工位号或分区" onChange={e => { setFilter(e.target.value); setShow(''); }}/>}
    <div className="seat-tools">
      <label><CalendarDays size={15}/>{date === boot.today ? '今天 ' + date.slice(5).replace('-','/') : date.replaceAll('-','/')}
        <input type="date" aria-label="工位图日期" value={date} onChange={e => e.target.value && setDate(e.target.value)}/>
      </label>
      {date !== boot.today && <button className="seat-link" type="button" onClick={() => setDate(boot.today)}>今天</button>}
      <div className="seat-period">{(Object.keys(periods) as Period[]).map(p =>
        <button type="button" key={p} aria-pressed={period === p} onClick={() => { setPeriod(p); setShow(''); }}>{periods[p]}</button>)}</div>
    </div>
    {error ? <div role="alert" className="seat-note">{error} <button className="seat-link" type="button" onClick={() => setRetry(v => v+1)}>重试</button></div>
      : !data ? <p className="seat-note" role="status">正在加载工位图…</p>
      : !desks.length ? <p className="seat-note">这里还没有工位。</p>
      : <>
        {data.personal ? <p className="seat-note">我的位置 · 仅显示本人的签到情况</p> :
          <div className="seat-stats">
            <span>{desks.length} 个工位</span>
            {metric('signed','已签到',signed,'is-in')}
            {metric('pending','待签到',waiting,'is-pending')}
            {metric('missing','缺卡',missing,'is-missing')}
            {(conflicts > 0 || show === 'conflict') && metric('conflict','冲突',conflicts,'is-missing')}
          </div>}
        {data.group && <div className="seat-scope">{data.manageRoom ? '负责区域' : '仅显示本组和本人考勤'}
          <button type="button" aria-pressed={onlyGroup} onClick={() => { setOnlyGroup(!onlyGroup); setShow(''); }}>突出本组</button></div>}
        {date !== boot.today && <p className="seat-note">按当前工位布局显示所选日期的考勤</p>}
        {onPick && <p className="seat-note">点选工位后，保存成员信息即可生效。</p>}
        {highlight && <p role="status" className="seat-note">{matches.length
          ? (matches.length === 1 ? `已定位到 ${matches[0].displayCode}` : `已标出 ${matches.length} 个工位`)
          : '此处没有匹配的工位'} {show === 'missing' && ' · 包括漏签退'}
          {show && <button type="button" className="seat-link" onClick={() => setShow('')}>查看全部</button>}</p>}
        <SeatPlan data={data} highlight={highlight} reveal={q || (show && matches.length === 1 ? show : '') || focusDeskId || focusUserId || ''}
          onChoose={onPick || (desk => setOpenDesk(desk.id))}/>
        <div className="seat-foot"><span><Users size={13}/>共享工位</span><span>{onPick ? '点工位选择' : '点工位看详情'}</span>
          <span>{data.updatedAt} 更新</span></div>
        {team && !fixed && (!!team.unboundMembers.length || !!team.otherLocationMembers.length) &&
          <details className="seat-team"><summary>本组另有 {team.otherLocationMembers.length} 人在其他{site}，{team.unboundMembers.length} 人未绑工位</summary>
            {team.otherLocationMembers.map(m => <button key={m.userId} type="button" className="seat-link" onClick={() => selectRoom(m.locationId)}>
              {m.userName} · {m.locationShortName} {m.workstationCode}</button>)}
            {!!team.unboundMembers.length && <p className="seat-note">未绑定工位　{team.unboundMembers.join('、')}</p>}
          </details>}
        {selected && <SeatDetails data={data} desk={selected} onEdit={onEdit} onClose={() => setOpenDesk('')}/>}
      </>}
    {(onConfigure || onMembers || toolbar) && <div className="seat-actions">
      {data && toolbar?.(data)}
      {onMembers && <button type="button" className="ud-btn sm" onClick={onMembers}>分配工位</button>}
      {onConfigure && <button type="button" className="ud-btn sm" onClick={onConfigure}>配置工位与排布</button>}
    </div>}
  </section>;
}
