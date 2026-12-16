import React, { useEffect, useRef } from 'react';
import { Users, AlertTriangle } from 'lucide-react';
import type { LayoutCell, LocationLayout, WorkstationItem } from '../types';

export type Period = 'day' | 'am' | 'pm';
export interface Occupant {
  userId: string; name: string; mine: boolean; inGroup: boolean;
  booking: Period | 'full' | ''; label: string; state: string;
  events: { kind: 'in' | 'out'; time: string; status: string; punchedAt: string | null }[];
}
export interface Desk extends Pick<WorkstationItem, 'id' | 'code' | 'displayCode' | 'zone' | 'buildingRoom' | 'seatType' | 'capacity'> {
  occupants: Occupant[]; restricted: boolean; conflict: boolean;
}
export interface PlanData {
  name: string; locationId: string; shortName: string; layout: LocationLayout | null;
  personal: boolean; group: boolean; manageRoom: boolean; date: string; period: Period; updatedAt: string;
  workstations: Desk[];
  team: null | { locationCounts: Record<string, number>; unboundMembers: string[];
    otherLocationMembers: { userId: string; userName: string; locationId: string; locationShortName: string; workstationCode: string }[] };
}

export function SeatFace({ desk, personal }: { desk: Desk; personal: boolean }) {
  const shared = desk.seatType === 'shared' || desk.occupants.length > 1;
  return <>
    <span className="seat-code">{desk.code}
      {desk.conflict ? <AlertTriangle size={13} aria-label="工位冲突"/> : shared && <Users size={12} aria-label="共享工位"/>}
    </span>
    {desk.occupants.map(person => <span className="seat-person" key={person.userId}>
      <strong>{person.name}</strong>
      <span className={`seat-state is-${person.state}`}>{person.label}</span>
    </span>)}
    {desk.restricted && <span className="seat-anon">其他组</span>}
    {!desk.restricted && !desk.occupants.length && !personal && <span className="seat-anon">空位</span>}
  </>;
}

// Keep source coordinates (including spans). Only unused tracks shrink into aisles.
function planTracks(layout: LocationLayout) {
  const columns = new Set<number>(), rows = new Set<number>(), deskColumns = new Set<number>();
  for (const cell of layout.cells) {
    if (cell.landmarkType === 'aisle') continue;
    for (let x = 0; x < (cell.colSpan || 1); x++) {
      columns.add(cell.col + x);
      if (cell.kind === 'desk') deskColumns.add(cell.col + x);
    }
    for (let y = 0; y < (cell.rowSpan || 1); y++) rows.add(cell.row + y);
  }
  return {
    gridTemplateColumns: Array.from({ length: layout.cols }, (_, i) => deskColumns.has(i)
      ? 'minmax(0, 1fr)' : columns.has(i) ? 'var(--landmark-track, minmax(0, 1fr))' : 'var(--aisle)').join(' '),
    gridTemplateRows: Array.from({ length: layout.rows }, (_, i) => rows.has(i) ? 'minmax(54px, auto)' : 'var(--aisle)').join(' '),
    minWidth: `calc(${deskColumns.size * 57}px + ${columns.size - deskColumns.size} * var(--landmark-track, 57px) + ${layout.cols - columns.size} * var(--aisle) + ${layout.cols - 1} * var(--seat-gap))`,
  };
}
function position(cell: LayoutCell) {
  return { gridRow: `${cell.row + 1} / span ${cell.rowSpan || 1}`, gridColumn: `${cell.col + 1} / span ${cell.colSpan || 1}` };
}

export function SeatPlan({ data, highlight, onChoose, reveal }: {
  data: PlanData; highlight: Set<string> | null; onChoose: (desk: Desk) => void; reveal: string;
}) {
  const { layout, workstations } = data;
  const byId = new Map(workstations.map(w => [w.id,w]));
  const placed = new Set(layout?.cells.filter(c => c.kind === 'desk' && byId.has(c.workstationId!)).map(c => c.workstationId));
  const unplaced = workstations.filter(w => !placed.has(w.id));
  const container = useRef<HTMLDivElement>(null);
  const [wide, setWide] = React.useState(false);
  useEffect(() => {
    const pan = container.current?.querySelector<HTMLElement>('.seat-pan');
    if (!pan) return;
    const observer = new ResizeObserver(() => setWide(pan.scrollWidth > pan.clientWidth + 1));
    observer.observe(pan);
    return () => observer.disconnect();
  }, [layout]);
  useEffect(() => {
    if (!reveal) return;
    const target = container.current?.querySelector<HTMLElement>('.seat-highlight');
    target?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [reveal, data.locationId]);
  function tile(desk: Desk, cell?: LayoutCell) {
    const visible = !!desk.occupants.length;
    const emphasis = highlight ? (highlight.has(desk.id) ? ' seat-highlight' : ' seat-muted') : '';
    const focus = desk.occupants.some(p => p.mine) ? ' seat-mine' : '';
    return <button type="button" key={desk.id} style={cell && position(cell)}
      className={`seat-tile${visible ? '' : ' is-empty'}${desk.conflict ? ' has-conflict' : ''}${emphasis}${focus}`}
      disabled={data.personal && !visible} data-seat={desk.code}
      onClick={() => onChoose(desk)}>
      <SeatFace desk={desk} personal={data.personal}/>
    </button>;
  }
  return <div className="seat-room" ref={container}>
    {wide && placed.size > 0 && <p className="seat-note">左右滑动查看完整布局</p>}
    {layout && placed.size > 0 && <div className="seat-pan">
      <div className="seat-grid" style={planTracks(layout)} role="group" aria-label={data.shortName + '工位布局'}>
        {layout.cells.map(c => {
          if (c.kind === 'landmark') return <div key={c.id} className={`seat-landmark lm-${c.landmarkType}`} style={position(c)}>{c.label}</div>;
          const desk = byId.get(c.workstationId || '');
          return desk && tile(desk,c);
        })}
      </div>
    </div>}
    {!!unplaced.length && <>
      <p className="seat-note">{placed.size ? '尚未排入图中的工位' : '按编号排列，实际位置待设置'}</p>
      <div className="seat-number-grid">{unplaced.map(desk => tile(desk))}</div>
    </>}
  </div>;
}
