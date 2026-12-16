import { SeatFace, type PlanData } from './SeatPlan';
import React, { useEffect, useMemo, useState } from 'react';
import { Save, Trash2, Plus, LayoutGrid, CheckCircle2, AlertTriangle, Clock, Sparkles, Layers, Edit3, Users } from 'lucide-react';
import { formatShanghaiTime } from '../api/client';
import type { LocationLayout, LayoutCell } from '../types';
import { Drawer } from './Drawer';

interface FloorplanBoardProps {
  board: any;
  renderView?: (edit: (data: PlanData) => void) => React.ReactNode;
  editable?: boolean;
  canBook?: boolean;
  onlyMyGroup?: boolean;
  onBookDesk?: (desk: any) => void;
  onCancelBooking?: (bookingId: string) => void;
  onSaveLayout?: (layout: LocationLayout) => Promise<void>;
  onOpenBatchCreate?: () => void;
  onEditDesk?: (desk: any) => void;
  currentUserId?: string | null;
  isManager?: boolean;
}

const LANDMARK_PRESETS = [
  { type: 'window', label: '窗户' },
  { type: 'office', label: '办公室' },
  { type: 'door', label: '入口 / 门' },
  { type: 'meeting', label: '会议区' },
  { type: 'aisle', label: '过道' },
] as const;

export function FloorplanBoard({
  board, renderView,
  editable = false,
  canBook = false,
  onlyMyGroup = false,
  onBookDesk,
  onCancelBooking,
  onSaveLayout,
  onOpenBatchCreate,
  onEditDesk,
  currentUserId,
  isManager = false,
}: FloorplanBoardProps) {
  const [plan, setPlan] = useState<PlanData | null>(null);
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [draft, setDraft] = useState<LocationLayout>(() => board.layout || { cols: 5, rows: 5, cells: [] });
  const [cellEditor, setCellEditor] = useState<{ row: number; col: number; existing?: LayoutCell } | null>(null);
  const [kind, setKind] = useState<'desk' | 'landmark'>('desk');
  const [wsId, setWsId] = useState('');
  const [lmType, setLmType] = useState<'window' | 'office' | 'door' | 'meeting' | 'aisle' | 'custom'>('window');
  const [lmLabel, setLmLabel] = useState('窗户');
  const [rowSpan, setRowSpan] = useState(1);
  const [colSpan, setColSpan] = useState(1);

  useEffect(() => {
    setEditing(false);
    setCellEditor(null);
    setDraft(board.layout || { cols: 5, rows: 5, cells: [] });
  }, [board.locationId]);

  const activeLayout: LocationLayout | null = editing ? draft : board.layout;

  const desksById = useMemo(() => {
    const map = new Map<string, any>();
    for (const w of board.workstations || []) map.set(w.id, w);
    return map;
  }, [board.workstations]);

  const placedDeskIds = useMemo(() => {
    const set = new Set<string>();
    for (const c of draft.cells) {
      if (c.kind === 'desk' && c.workstationId) set.add(c.workstationId);
    }
    return set;
  }, [draft.cells]);

  const startEdit = () => {
    setDraft(board.layout ? JSON.parse(JSON.stringify(board.layout)) : { cols: 5, rows: 5, cells: [] });
    setEditing(true);
  };

  const autoFillUnplaced = () => {
    const unplaced = (board.workstations || []).filter((w: any) => !placedDeskIds.has(w.id));
    if (unplaced.length === 0) return;
    const cols = Math.max(draft.cols, 4);
    let rows = draft.rows;
    const nextCells = [...draft.cells];
    const used = new Set(occupiedCoords);
    let idx = 0;
    for (let r = 0; idx < unplaced.length && r < 16; r++) {
      if (r >= rows) rows = r + 1;
      for (let c = 0; idx < unplaced.length && c < cols; c++) {
        if (used.has(`${r}:${c}`)) continue;
        const w = unplaced[idx++];
        nextCells.push({
          id: `desk-auto-${w.id}`,
          row: r,
          col: c,
          rowSpan: 1,
          colSpan: 1,
          kind: 'desk',
          workstationId: w.id,
        });
        used.add(`${r}:${c}`);
      }
    }
    setDraft({ cols, rows, cells: nextCells });
  };

  const occupiedCoords = useMemo(() => {
    const set = new Set<string>();
    for (const c of draft.cells) {
      for (let r = c.row; r < c.row + (c.rowSpan || 1); r++) {
        for (let col = c.col; col < c.col + (c.colSpan || 1); col++) {
          set.add(`${r}:${col}`);
        }
      }
    }
    return set;
  }, [draft.cells]);

  const openEditorForSlot = (row: number, col: number, existing?: LayoutCell) => {
    setCellEditor({ row, col, existing });
    if (existing) {
      setKind(existing.kind);
      setWsId(existing.workstationId || '');
      setLmType((existing.landmarkType as any) || 'custom');
      setLmLabel(existing.label || '');
      setRowSpan(existing.rowSpan || 1);
      setColSpan(existing.colSpan || 1);
    } else {
      const firstUnplaced = (board.workstations || []).find((w: any) => !placedDeskIds.has(w.id));
      setKind(firstUnplaced ? 'desk' : 'landmark');
      setWsId(firstUnplaced?.id || '');
      setLmType('window');
      setLmLabel('窗户');
      setRowSpan(1);
      setColSpan(1);
    }
  };

  const applyCellEdit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!cellEditor) return;
    const clampedRowSpan = Math.max(1, Math.min(draft.rows - cellEditor.row, rowSpan));
    const clampedColSpan = Math.max(1, Math.min(draft.cols - cellEditor.col, colSpan));

    // Prevent overlapping other placed cells when expanding rowSpan/colSpan
    const otherCells = draft.cells.filter(c => c.id !== cellEditor.existing?.id);
    const hasOverlap = otherCells.some(c => {
      const r1 = c.row;
      const r2 = c.row + (c.rowSpan || 1);
      const c1 = c.col;
      const c2 = c.col + (c.colSpan || 1);
      return cellEditor.row < r2 && cellEditor.row + clampedRowSpan > r1
        && cellEditor.col < c2 && cellEditor.col + clampedColSpan > c1;
    });
    if (hasOverlap) {
      alert('所选跨行/跨列区域与已有工位或地标重叠，请缩小跨度或先移除相邻格子');
      return;
    }

    const nextCell: LayoutCell = kind === 'desk'
      ? {
          id: cellEditor.existing?.id || `desk-${Date.now()}`,
          row: cellEditor.row,
          col: cellEditor.col,
          rowSpan: clampedRowSpan,
          colSpan: clampedColSpan,
          kind: 'desk',
          workstationId: wsId,
        }
      : {
          id: cellEditor.existing?.id || `lm-${Date.now()}`,
          row: cellEditor.row,
          col: cellEditor.col,
          rowSpan: clampedRowSpan,
          colSpan: clampedColSpan,
          kind: 'landmark',
          landmarkType: lmType,
          label: lmLabel.trim() || '地标',
        };

    setDraft(prev => ({
      ...prev,
      cells: [
        ...prev.cells.filter(c => c.id !== cellEditor.existing?.id),
        nextCell,
      ],
    }));
    setCellEditor(null);
  };

  const removeCell = () => {
    if (!cellEditor?.existing) return;
    setDraft(prev => ({ ...prev, cells: prev.cells.filter(c => c.id !== cellEditor.existing!.id) }));
    setCellEditor(null);
  };

  const handleSave = async () => {
    if (!onSaveLayout) return;
    setSaving(true);
    try {
      await onSaveLayout(draft);
      setEditing(false);
    } finally {
      setSaving(false);
    }
  };

  const renderDeskTile = (desk: any, cell: LayoutCell) => {
    const style: React.CSSProperties = {
      gridRow: `${cell.row + 1} / span ${cell.rowSpan || 1}`,
      gridColumn: `${cell.col + 1} / span ${cell.colSpan || 1}`,
    };

    if (!desk) {
      return (
        <div key={cell.id} style={style} className="fp-cell fp-desk status-available">
          <span style={{ fontSize: 11, color: 'var(--ink-tertiary)' }}>工位已移除</span>
        </div>
      );
    }

    const seat = plan?.workstations.find(w => w.id === desk.id);
    if (editing && seat) return <button key={cell.id} style={style} className="seat-tile" type="button"
      onClick={() => openEditorForSlot(cell.row, cell.col, cell)}>
      <SeatFace desk={seat} personal={false}/>
    </button>;
    const activeBooking = desk.bookings?.[0];

    const clickable = editing || Boolean(onEditDesk);
    const isMyGroupDesk = Boolean(desk.hasMyGroupMember);
    const dimOther = Boolean(onlyMyGroup && !isMyGroupDesk);
    const isShared = desk.seatType === 'shared' || (desk.assigneeStates?.length || 0) > 1;
    const expectedList: any[] = desk.currentExpected || [];
    return (
      <div
        key={cell.id}
        style={{ ...style, cursor: clickable ? 'pointer' : undefined }}
        title={editing ? '点击调整排布位置' : onEditDesk ? '点击编辑工位与绑定成员' : isShared ? '共享工位' : undefined}
        className={`fp-cell fp-desk status-${desk.status} ${editing ? 'is-editing' : ''} ${isMyGroupDesk ? 'is-my-group' : ''} ${dimOther ? 'dim-other-group' : ''}`}
        onClick={() => {
          if (editing) openEditorForSlot(cell.row, cell.col, cell);
          else if (onEditDesk) onEditDesk(desk);
        }}
      >
        <div className="fp-desk-top">
          <strong className="fp-desk-code tabular" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
            <span>{desk.displayCode || desk.code}</span>
            {isShared && (
              <span
                title="共享工位"
                style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 16, height: 16, borderRadius: 4, background: 'var(--purple-bg)', color: 'var(--purple-ink)' }}
              >
                <Users size={10} />
              </span>
            )}
            {isMyGroupDesk && (
              <span style={{ fontSize: 10, padding: '0 4px', borderRadius: 3, background: 'var(--lark-blue)', color: '#fff', fontWeight: 600 }}>本组</span>
            )}
          </strong>
          <span className="fp-desk-pill">
            {desk.status === 'online' && <><CheckCircle2 size={11} />在线</>}
            {desk.status === 'late' && <><Clock size={11} />晚到</>}
            {desk.status === 'missing' && <><AlertTriangle size={11} />缺卡</>}
            {desk.status === 'conflict' && <><AlertTriangle size={11} />冲突</>}
            {desk.status === 'expected' && '待签到'}
            {desk.status === 'available_temp' && '临时空闲'}
            {desk.status === 'available' && (desk.seatType === 'flexible' ? '临时空闲' : '空闲')}
          </span>
        </div>

        {/* Shared Desk: Explicitly highlight who should come in the current period */}
        {isShared && (desk.assigneeStates?.length > 0 || activeBooking) && (
          <div style={{
            fontSize: 11,
            fontWeight: 600,
            padding: '2px 6px',
            borderRadius: 4,
            background: expectedList.length > 1
              ? 'rgba(255, 136, 0, 0.14)'
              : expectedList.length === 1
                ? 'rgba(51, 112, 255, 0.10)'
                : 'rgba(0, 0, 0, 0.04)',
            color: expectedList.length > 1
              ? 'var(--amber-ink)'
              : expectedList.length === 1
                ? 'var(--lark-blue-hover)'
                : 'var(--ink-tertiary)',
            whiteSpace: 'nowrap',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
          }}>
            {expectedList.length > 1
              ? `同用冲突：${expectedList.map(e => e.userName).join('、')}`
              : expectedList.length === 1
                ? `当前应来：${expectedList[0].userName}${expectedList[0].isBooking ? '(临时)' : ''}`
                : '本时段均无须到岗'}
          </div>
        )}

        <div className="fp-desk-people">
          {desk.assigneeStates?.length > 0 ? (
            desk.assigneeStates.map((st: any) => (
              <div
                key={st.userId}
                className={`fp-person p-${st.presence}`}
                style={{ opacity: isShared && !st.occupying ? 0.58 : 1 }}
              >
                <span className="fp-person-name" style={{ color: st.inMyGroup ? 'var(--lark-blue-hover)' : undefined }}>
                  {st.userName}
                </span>
                <span className="fp-person-meta">
                  {st.presence === 'online' && st.onlineAt ? formatShanghaiTime(st.onlineAt).slice(0, 5) : st.presenceLabel}
                </span>
              </div>
            ))
          ) : !activeBooking ? (
            <div style={{ fontSize: 11, color: 'var(--ink-tertiary)' }}>
              {desk.seatType === 'flexible' ? '灵活临时工位' : '未分配成员'}
            </div>
          ) : null}

          {activeBooking && (
            <div className="fp-person p-online" style={{ marginTop: 2 }}>
              <span className="fp-person-name">{activeBooking.userName}(临时)</span>
              {!editing && onCancelBooking && (isManager || activeBooking.userId === currentUserId) && (
                <button
                  type="button"
                  className="ud-btn text sm"
                  style={{ height: 18, padding: '0 4px', fontSize: 10, color: 'var(--red-ink)' }}
                  onClick={e => { e.stopPropagation(); onCancelBooking(activeBooking.id); }}
                >
                  取消
                </button>
              )}
            </div>
          )}
        </div>

        {!editing && canBook && desk.canBook && onBookDesk && (
          <button
            type="button"
            className="fp-book-btn"
            onClick={e => { e.stopPropagation(); onBookDesk(desk); }}
          >
            + 认领
          </button>
        )}
      </div>
    );
  };

  if (!editing && renderView) return <>{renderView(data => { setPlan(data); startEdit(); })}</>;
  if (!activeLayout && !editing) {
    if (!editable) return null;
    return (
      <div className="ud-card" style={{ marginBottom: 16 }}>
        <div className="ud-card-body" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 12 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <LayoutGrid size={18} color="var(--lark-blue)" />
            <div>
              <div style={{ fontWeight: 600, fontSize: 14 }}>{board.locationName} · 尚未配置房间工位排布图</div>
              <div style={{ fontSize: 12, color: 'var(--ink-secondary)' }}>摆放工位与「窗户 / 办公室」等地标块后，即可按真实房间位置实时上色查看在线与缺卡状态。</div>
            </div>
          </div>
          {editable && (
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              {(board.workstations || []).length === 0 && onOpenBatchCreate && (
                <button className="ud-btn sm" onClick={onOpenBatchCreate}>
                  <Layers size={14} />先批量建工位
                </button>
              )}
              <button className="ud-btn sm primary" onClick={startEdit}>
                <LayoutGrid size={14} />配置工位排布图
              </button>
            </div>
          )}
        </div>
      </div>
    );
  }

  const layout = activeLayout!;

  return (
    <div className="ud-card" style={{ marginBottom: 16 }}>
      <div className="ud-card-head" style={{ flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <LayoutGrid size={16} color="var(--lark-blue)" />
          <h3>
            {board.locationShortName || board.locationName} · 房间工位实时排布图
            {board.seatPrefix && <span className="ud-tag blue" style={{ marginLeft: 8 }}>前缀 {board.seatPrefix}</span>}
          </h3>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          {editing ? (
            <>
              <label style={{ fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                列
                <input
                  type="number" min={2} max={12} className="ud-input tabular" style={{ width: 56, minHeight: 28, padding: '2px 6px' }}
                  value={draft.cols}
                  onChange={e => {
                    const nextCols = Math.max(2, Math.min(12, Number(e.target.value) || 5));
                    setDraft(prev => ({
                      ...prev,
                      cols: nextCols,
                      cells: prev.cells
                        .filter(c => c.col < nextCols)
                        .map(c => ({ ...c, colSpan: Math.min(c.colSpan || 1, nextCols - c.col) })),
                    }));
                  }}
                />
              </label>
              <label style={{ fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                行
                <input
                  type="number" min={2} max={16} className="ud-input tabular" style={{ width: 56, minHeight: 28, padding: '2px 6px' }}
                  value={draft.rows}
                  onChange={e => {
                    const nextRows = Math.max(2, Math.min(16, Number(e.target.value) || 5));
                    setDraft(prev => ({
                      ...prev,
                      rows: nextRows,
                      cells: prev.cells
                        .filter(c => c.row < nextRows)
                        .map(c => ({ ...c, rowSpan: Math.min(c.rowSpan || 1, nextRows - c.row) })),
                    }));
                  }}
                />
              </label>
              {(board.workstations || []).some((w: any) => !placedDeskIds.has(w.id)) && (
                <button type="button" className="ud-btn sm" onClick={autoFillUnplaced}>
                  <Sparkles size={13} />自动填入未排工位
                </button>
              )}
              <button type="button" className="ud-btn sm" onClick={() => setEditing(false)}>取消</button>
              <button type="button" className="ud-btn sm primary" disabled={saving} onClick={handleSave}>
                <Save size={13} />{saving ? '保存中…' : '保存排布图'}
              </button>
            </>
          ) : (
            <>
              <div className="fp-legend">
                <span className="fp-legend-item"><i className="fp-dot online" />在线 {board.summary.online}</span>
                <span className="fp-legend-item"><i className="fp-dot missing" />缺卡 {board.summary.missing}</span>
                <span className="fp-legend-item"><i className="fp-dot conflict" />冲突 {board.summary.conflict}</span>
                <span className="fp-legend-item"><i className="fp-dot temp" />空闲 {board.summary.available}</span>
                <span className="fp-legend-item" style={{ color: 'var(--purple-ink)' }}>
                  <Users size={11} />共享工位
                </span>
              </div>
              {editable && (
                <>
                  {onEditDesk && (
                    <span style={{ fontSize: 11, color: 'var(--ink-tertiary)' }}>点击工位可直接编辑</span>
                  )}
                  <button type="button" className="ud-btn sm" onClick={startEdit}>
                    编辑排布图
                  </button>
                </>
              )}
            </>
          )}
        </div>
      </div>

      <div className="ud-card-body" style={{ overflowX: 'auto' }}>
        <div
          className="fp-grid seat-edit-grid"
          style={{
            gridTemplateColumns: `repeat(${layout.cols}, minmax(64px, 1fr))`,
            gridTemplateRows: `repeat(${layout.rows}, minmax(74px, auto))`,
          }}
        >
          {layout.cells.map(cell => {
            if (cell.kind === 'landmark') {
              return (
                <div
                  key={cell.id}
                  style={{
                    gridRow: `${cell.row + 1} / span ${cell.rowSpan || 1}`,
                    gridColumn: `${cell.col + 1} / span ${cell.colSpan || 1}`,
                  }}
                  className={`fp-cell fp-landmark lm-${cell.landmarkType || 'custom'} ${editing ? 'is-editing' : ''}`}
                  onClick={() => editing && openEditorForSlot(cell.row, cell.col, cell)}
                >
                  <span>{cell.label}</span>
                </div>
              );
            }
            return renderDeskTile(desksById.get(cell.workstationId || ''), cell);
          })}

          {editing && Array.from({ length: layout.rows }).map((_, r) =>
            Array.from({ length: layout.cols }).map((__, c) => {
              if (occupiedCoords.has(`${r}:${c}`)) return null;
              return (
                <button
                  key={`empty-${r}-${c}`}
                  type="button"
                  style={{ gridRow: `${r + 1}`, gridColumn: `${c + 1}` }}
                  className="fp-empty-slot"
                  onClick={() => openEditorForSlot(r, c)}
                >
                  <Plus size={14} />摆放
                </button>
              );
            }),
          )}
        </div>
      </div>

      {/* Lightweight Cell Placement Drawer */}
      <Drawer
        open={Boolean(cellEditor)}
        title={cellEditor?.existing ? '调整排布元素' : `摆放元素（第 ${(cellEditor?.row ?? 0) + 1} 行 · 第 ${(cellEditor?.col ?? 0) + 1} 列）`}
        onClose={() => setCellEditor(null)}
        footer={
          <>
            {cellEditor?.existing && (
              <button type="button" className="ud-btn danger" style={{ marginRight: 'auto' }} onClick={removeCell}>
                <Trash2 size={14} />移除此格
              </button>
            )}
            <button type="button" className="ud-btn" onClick={() => setCellEditor(null)}>取消</button>
            <button type="submit" form="fp-cell-form" className="ud-btn primary">确认放置</button>
          </>
        }
      >
        <form id="fp-cell-form" onSubmit={applyCellEdit}>
          <div className="ud-field">
            <label className="ud-field-label">元素类型</label>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
              <button type="button" className={`ud-btn ${kind === 'desk' ? 'primary' : ''}`} onClick={() => setKind('desk')}>摆放工位</button>
              <button type="button" className={`ud-btn ${kind === 'landmark' ? 'primary' : ''}`} onClick={() => setKind('landmark')}>摆放地标块（窗户/办公室）</button>
            </div>
          </div>

          {kind === 'desk' ? (
            <div className="ud-field">
              <label className="ud-field-label">选择当前工位 *</label>
              <select className="ud-select" value={wsId} onChange={e => setWsId(e.target.value)} required>
                <option value="">请选择工位</option>
                {(board.workstations || [])
                  .filter((w: any) => !placedDeskIds.has(w.id) || w.id === cellEditor?.existing?.workstationId)
                  .map((w: any) => (
                    <option key={w.id} value={w.id}>
                      {w.displayCode || w.code} · {w.assignees?.map((a: any) => a.userName).join(' / ') || (w.seatType === 'flexible' ? '临时工位' : '未分配')}
                    </option>
                  ))}
              </select>
              {wsId && desksById.get(wsId) && onEditDesk && (
                <div style={{ marginTop: 8 }}>
                  <button
                    type="button"
                    className="ud-btn sm"
                    onClick={() => {
                      const target = desksById.get(wsId);
                      setCellEditor(null);
                      if (target) onEditDesk(target);
                    }}
                  >
                    <Edit3 size={12} />编辑此工位信息与绑定成员
                  </button>
                </div>
              )}
              {(board.workstations || []).filter((w: any) => !placedDeskIds.has(w.id) || w.id === cellEditor?.existing?.workstationId).length === 0 && (
                <div style={{ marginTop: 8, fontSize: 12, color: 'var(--ink-secondary)', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <span>此处暂无可摆放工位</span>
                  {onOpenBatchCreate && (
                    <button type="button" className="ud-btn sm" onClick={() => { setCellEditor(null); onOpenBatchCreate(); }}>
                      <Layers size={12} />去批量建工位
                    </button>
                  )}
                </div>
              )}
            </div>
          ) : (
            <>
              <div className="ud-field">
                <label className="ud-field-label">快速选择常见地标</label>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                  {LANDMARK_PRESETS.map(p => (
                    <button
                      key={p.type}
                      type="button"
                      className={`ud-btn sm ${lmType === p.type ? 'primary' : ''}`}
                      onClick={() => { setLmType(p.type); setLmLabel(p.label); }}
                    >
                      {p.label}
                    </button>
                  ))}
                </div>
              </div>
              <div className="ud-field">
                <label className="ud-field-label">地标显示名称 *</label>
                <input className="ud-input" value={lmLabel} onChange={e => setLmLabel(e.target.value)} required placeholder="如：窗户 / 办公室 / 门" />
              </div>
            </>
          )}

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            <div className="ud-field">
              <label className="ud-field-label">横向跨列（Col Span）</label>
              <input type="number" min={1} max={draft.cols} className="ud-input tabular" value={colSpan} onChange={e => setColSpan(Number(e.target.value) || 1)} />
            </div>
            <div className="ud-field">
              <label className="ud-field-label">纵向跨行（Row Span）</label>
              <input type="number" min={1} max={draft.rows} className="ud-input tabular" value={rowSpan} onChange={e => setRowSpan(Number(e.target.value) || 1)} />
            </div>
          </div>
        </form>
      </Drawer>
    </div>
  );
}
