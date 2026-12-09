import React, { useEffect, useMemo, useState } from 'react';
import { Armchair, AlertTriangle, CheckCircle2, Calendar, ArrowRight } from 'lucide-react';
import { api } from '../api/client';
import type { BootstrapData, LocationItem } from '../types';
import { FloorplanBoard } from '../components/FloorplanBoard';

interface Props {
  boot: BootstrapData;
  onToast: (msg: string, type?: 'info' | 'success' | 'error') => void;
  onNavigate?: (view: any) => void;
}

const SEAT_TYPE_LABELS: Record<string, { label: string; tone: string }> = {
  dedicated: { label: '固定工位', tone: 'gray' },
  shared: { label: '共享工位', tone: 'purple' },
  flexible: { label: '临时工位', tone: 'blue' },
};

export function WorkstationsPage({ boot, onToast, onNavigate }: Props) {
  const isOrgAdmin = boot.session.role === 'org_admin';
  const [locations, setLocations] = useState<LocationItem[]>([]);
  const [locationId, setLocationId] = useState('');
  const [date, setDate] = useState(boot.today);
  const [period, setPeriod] = useState<'am' | 'pm'>(new Date().getHours() < 13 ? 'am' : 'pm');
  const [board, setBoard] = useState<any>(null);
  const [loading, setLoading] = useState(true);

  const loadLocations = async () => {
    try {
      const locRes = await api<{ locations: LocationItem[] }>('/api/locations');
      setLocations(locRes.locations);
      if (!locationId && locRes.locations.length > 0) {
        setLocationId(locRes.locations[0].id);
      }
    } catch (e: any) {
      onToast(e.message || '加载基地列表失败', 'error');
    }
  };

  const loadBoard = async (locId = locationId, targetDate = date, targetPeriod = period) => {
    setLoading(true);
    try {
      const q = new URLSearchParams({ date: targetDate, period: targetPeriod, ...(locId ? { locationId: locId } : {}) });
      const res = await api(`/api/workstations/board?${q}`);
      setBoard(res);
    } catch (e: any) {
      onToast(e.message || '加载工位看板失败', 'error');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { loadLocations(); }, []);
  useEffect(() => { if (locations.length > 0) loadBoard(); else setLoading(false); }, [locationId, date, period, locations.length]);

  const groupedByZone = useMemo(() => {
    if (!board?.workstations) return [];
    const map = new Map<string, any[]>();
    for (const w of board.workstations) {
      const key = w.zone || w.buildingRoom || w.locationShortName || '未分区工位';
      if (!map.has(key)) map.set(key, []);
      map.get(key)!.push(w);
    }
    return [...map.entries()];
  }, [board]);

  return (
    <div>
      {/* Pure Read-Only Site & Period Filter Bar */}
      <div className="ud-card" style={{ marginBottom: 16 }}>
        <div className="ud-toolbar">
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            <button className={`ud-btn sm ${locationId === '' ? 'primary' : ''}`} onClick={() => setLocationId('')}>
              全部基地
            </button>
            {locations.map(l => (
              <button key={l.id} className={`ud-btn sm ${locationId === l.id ? 'primary' : ''}`} onClick={() => setLocationId(l.id)}>
                <span style={{ width: 8, height: 8, borderRadius: 2, background: l.color, display: 'inline-block' }} />
                {l.shortName}{l.seatPrefix ? ` (${l.seatPrefix})` : ''}
              </button>
            ))}
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginLeft: 'auto', flexWrap: 'wrap' }}>
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <Calendar size={14} color="var(--ink-secondary)" />
              <input type="date" className="ud-input" style={{ width: 142 }} value={date} onChange={e => setDate(e.target.value)} />
            </div>
            <div style={{ display: 'inline-flex', border: '1px solid var(--border-card)', borderRadius: 6, overflow: 'hidden' }}>
              <button type="button" className={`ud-btn sm ${period === 'am' ? 'primary' : 'ghost'}`} style={{ border: 0, borderRadius: 0 }} onClick={() => setPeriod('am')}>
                上午
              </button>
              <button type="button" className={`ud-btn sm ${period === 'pm' ? 'primary' : 'ghost'}`} style={{ border: 0, borderRadius: 0 }} onClick={() => setPeriod('pm')}>
                下午
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* Live Summary Strip */}
      {board && (
        <div className="ud-kpi-grid">
          <div className="ud-kpi">
            <div className="ud-kpi-label">基地工位总数</div>
            <div className="ud-kpi-value">{board.summary.total}</div>
            <div className="ud-kpi-sub">{date} {period === 'am' ? '上午' : '下午'}</div>
          </div>
          <div className="ud-kpi">
            <div className="ud-kpi-label">当前在线</div>
            <div className="ud-kpi-value green">{board.summary.online}</div>
            <div className="ud-kpi-sub">已签到在岗成员</div>
          </div>
          <div className="ud-kpi">
            <div className="ud-kpi-label">未签到</div>
            <div className={`ud-kpi-value ${board.summary.missing > 0 ? 'red' : ''}`}>{board.summary.missing}</div>
            <div className="ud-kpi-sub">已过签到时间未到岗</div>
          </div>
          <div className="ud-kpi">
            <div className="ud-kpi-label">当前空闲</div>
            <div className="ud-kpi-value blue">{board.summary.available}</div>
            <div className="ud-kpi-sub">含 {board.summary.tempFreed} 个上课中/请假释出</div>
          </div>
          <div className="ud-kpi">
            <div className="ud-kpi-label">共享工位冲突</div>
            <div className={`ud-kpi-value ${board.summary.conflict > 0 ? 'amber' : ''}`}>{board.summary.conflict}</div>
            <div className="ud-kpi-sub">{board.summary.conflict > 0 ? '多人同半天需使用' : '无共享冲突'}</div>
          </div>
        </div>
      )}

      {/* Read-Only Room Grid Floorplan */}
      {board && locationId && (
        <FloorplanBoard
          board={board}
          editable={false}
          canBook={false}
          currentUserId={boot.session.userId}
          isManager={false}
        />
      )}

      {/* Read-Only Desk Status Cards Grouped by Zone */}
      {loading ? (
        <div className="ud-card"><div className="ud-card-body" style={{ textAlign: 'center', padding: 40, color: 'var(--ink-secondary)' }}>正在加载实时工位状态…</div></div>
      ) : groupedByZone.length === 0 ? (
        <div className="ud-card">
          <div className="ud-card-body" style={{ textAlign: 'center', padding: 48 }}>
            <Armchair size={32} color="var(--ink-tertiary)" style={{ marginBottom: 10 }} />
            <div style={{ fontWeight: 600, marginBottom: 6 }}>当前基地尚未配置工位</div>
            {isOrgAdmin && onNavigate && (
              <button type="button" className="ud-btn sm" onClick={() => onNavigate('locations')}>
                前往「基地与工位」配置 <ArrowRight size={13} />
              </button>
            )}
          </div>
        </div>
      ) : (
        groupedByZone.map(([zone, desks]) => (
          <div key={zone} className="desk-zone">
            <div className="desk-zone-title">
              <span>{zone}</span>
              <span className="ud-tag gray">{desks.length} 个工位</span>
            </div>
            <div className="desk-grid">
              {desks.map((desk: any) => {
                const typeInfo = SEAT_TYPE_LABELS[desk.seatType] || SEAT_TYPE_LABELS.dedicated;
                return (
                  <div key={desk.id} className={`desk-card status-${desk.status}`}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                      <strong style={{ fontSize: 15 }} className="tabular">{desk.displayCode || desk.code}</strong>
                      <span className={`ud-tag ${typeInfo.tone}`}>{typeInfo.label}</span>
                    </div>

                    <div style={{ fontSize: 12, color: 'var(--ink-secondary)' }}>
                      {desk.locationShortName}{desk.buildingRoom ? ` · ${desk.buildingRoom}` : ''}
                    </div>

                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, fontWeight: 500 }}>
                      {(desk.status === 'conflict' || desk.status === 'missing') && <AlertTriangle size={14} color={desk.status === 'missing' ? 'var(--red-ink)' : 'var(--amber-ink)'} />}
                      {desk.status === 'online' && <CheckCircle2 size={14} color="var(--green-ink)" />}
                      <span style={{
                        color: desk.status === 'missing' ? 'var(--red-ink)'
                          : desk.status === 'conflict' || desk.status === 'late' ? 'var(--amber-ink)'
                            : desk.status === 'online' || desk.status === 'available_temp' ? 'var(--green-ink)'
                              : 'var(--ink-primary)',
                      }}>
                        {desk.statusLabel}
                      </span>
                    </div>

                    {desk.assigneeStates?.length > 0 && (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 4, borderTop: '1px solid var(--border-subtle)', paddingTop: 8 }}>
                        {desk.assigneeStates.map((st: any) => (
                          <div key={st.userId} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, fontSize: 12 }}>
                            <span style={{ fontWeight: 500 }}>{st.userName}</span>
                            <span className={`ud-tag ${
                              st.presence === 'online' ? 'green'
                                : st.presence === 'late' ? 'amber'
                                  : st.presence === 'missing' ? 'red'
                                    : st.presence === 'expected' ? 'blue'
                                      : st.presence === 'in_class' ? 'teal'
                                        : st.presence === 'on_leave' ? 'purple' : 'gray'
                            }`} style={{ maxWidth: 150, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                              {st.presenceLabel}
                            </span>
                          </div>
                        ))}
                      </div>
                    )}

                    {desk.bookings?.map((b: any) => (
                      <div key={b.id} style={{ fontSize: 12, background: 'var(--lark-blue-tint)', padding: '5px 8px', borderRadius: 6 }}>
                        临时使用：<strong>{b.userName}</strong>
                      </div>
                    ))}
                  </div>
                );
              })}
            </div>
          </div>
        ))
      )}
    </div>
  );
}
