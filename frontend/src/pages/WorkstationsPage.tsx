import React, { useEffect, useMemo, useState } from 'react';
import { Armchair, Plus, Layers, AlertTriangle, CheckCircle2, Trash2, Edit3, Calendar } from 'lucide-react';
import { api } from '../api/client';
import type { BootstrapData, LocationItem, LocationLayout, UserProfile } from '../types';
import { Drawer } from '../components/Drawer';
import { FloorplanBoard } from '../components/FloorplanBoard';

interface Props {
  boot: BootstrapData;
  onToast: (msg: string, type?: 'info' | 'success' | 'error') => void;
}

const SEAT_TYPE_LABELS: Record<string, { label: string; tone: string }> = {
  dedicated: { label: '固定工位', tone: 'gray' },
  shared: { label: '共享工位', tone: 'purple' },
  flexible: { label: '临时工位', tone: 'blue' },
};

export function WorkstationsPage({ boot, onToast }: Props) {
  const isManager = boot.session.role !== 'user';
  const [locations, setLocations] = useState<LocationItem[]>([]);
  const [users, setUsers] = useState<UserProfile[]>([]);
  const [locationId, setLocationId] = useState('');
  const [date, setDate] = useState(boot.today);
  const [period, setPeriod] = useState<'am' | 'pm'>(new Date().getHours() < 13 ? 'am' : 'pm');
  const [board, setBoard] = useState<any>(null);
  const [loading, setLoading] = useState(true);

  const [deskDrawer, setDeskDrawer] = useState<any>(null);
  const [batchDrawer, setBatchDrawer] = useState(false);
  const [saving, setSaving] = useState(false);

  const [formLoc, setFormLoc] = useState('');
  const [formZone, setFormZone] = useState('');
  const [formRoom, setFormRoom] = useState('');
  const [formCode, setFormCode] = useState('');
  const [formType, setFormType] = useState<'dedicated' | 'shared' | 'flexible'>('shared');
  const [formAssignees, setFormAssignees] = useState<string[]>([]);
  const [formNote, setFormNote] = useState('');
  const [batchCodes, setBatchCodes] = useState('A1, A2, A3\nB1, B2, B3\nT1, T2');

  const loadMeta = async () => {
    const [locRes, userRes] = await Promise.all([
      api<{ locations: LocationItem[] }>('/api/locations'),
      isManager ? api<{ users: UserProfile[] }>('/api/users') : Promise.resolve({ users: [] }),
    ]);
    setLocations(locRes.locations);
    setUsers(userRes.users);
    if (!locationId && locRes.locations.length > 0) {
      setLocationId(locRes.locations[0].id);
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

  useEffect(() => { loadMeta(); }, []);
  useEffect(() => { if (locations.length || !isManager) loadBoard(); }, [locationId, date, period, locations.length]);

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

  const openEditDesk = (desk?: any) => {
    setDeskDrawer(desk || { isNew: true });
    setFormLoc(desk?.locationId || locationId || locations[0]?.id || '');
    setFormZone(desk?.zone || '');
    setFormRoom(desk?.buildingRoom || '');
    setFormCode(desk?.code || '');
    setFormType(desk?.seatType || 'shared');
    setFormAssignees(desk?.assignees?.map((a: any) => a.userId) || []);
    setFormNote(desk?.note || '');
  };

  const handleSaveDesk = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      const payload = {
        locationId: formLoc,
        zone: formZone,
        buildingRoom: formRoom,
        code: formCode,
        seatType: formType,
        assigneeIds: formAssignees,
        note: formNote,
      };
      if (deskDrawer?.isNew) {
        await api('/api/workstations', payload, 'POST');
        onToast('工位已创建', 'success');
      } else {
        await api(`/api/workstations/${encodeURIComponent(deskDrawer.id)}`, payload, 'PATCH');
        onToast('工位已更新', 'success');
      }
      setDeskDrawer(null);
      await loadBoard();
    } catch (err: any) {
      onToast(err.message || '保存失败', 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleBatchCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    const codes = batchCodes.split(/[\n,，、\s]+/).map(s => s.trim()).filter(Boolean);
    if (!codes.length) return onToast('请输入至少一个工位编号', 'error');
    setSaving(true);
    try {
      const res = await api<{ created: number }>('/api/workstations/batch', {
        locationId: formLoc || locationId || locations[0]?.id,
        zone: formZone,
        buildingRoom: formRoom,
        seatType: formType,
        codes,
      });
      onToast(`成功批量创建 ${res.created} 个工位（自动拼接基地前缀）`, 'success');
      setBatchDrawer(false);
      await loadBoard();
    } catch (err: any) {
      onToast(err.message || '批量创建失败', 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteDesk = async (desk: any) => {
    if (!confirm(`确定删除工位「${desk.displayCode || desk.code}」吗？`)) return;
    try {
      await api(`/api/workstations/${encodeURIComponent(desk.id)}`, {}, 'DELETE');
      onToast('已删除工位', 'success');
      await loadBoard();
    } catch (err: any) {
      onToast(err.message, 'error');
    }
  };

  const handleBookDesk = async (desk: any) => {
    try {
      await api('/api/workstations/bookings', { workstationId: desk.id, date, period });
      onToast(`已认领工位 ${desk.displayCode || desk.code}（${date} ${period === 'am' ? '上午' : '下午'}）`, 'success');
      await loadBoard();
    } catch (err: any) {
      onToast(err.message || '预约失败', 'error');
    }
  };

  const handleCancelBooking = async (bookingId: string) => {
    try {
      await api(`/api/workstations/bookings/${encodeURIComponent(bookingId)}`, {}, 'DELETE');
      onToast('已取消临时工位认领', 'success');
      await loadBoard();
    } catch (err: any) {
      onToast(err.message || '取消失败', 'error');
    }
  };

  const handleSaveLayout = async (layout: LocationLayout) => {
    if (!locationId) return;
    try {
      await api(`/api/locations/${encodeURIComponent(locationId)}/layout`, layout, 'PUT');
      onToast('房间工位排布图已保存', 'success');
      await loadBoard();
    } catch (err: any) {
      onToast(err.message || '保存排布图失败', 'error');
      throw err;
    }
  };

  const toggleAssignee = (uid: string) => {
    setFormAssignees(prev => prev.includes(uid) ? prev.filter(id => id !== uid) : [...prev, uid]);
  };

  const activeLocObj = locations.find(l => l.id === (formLoc || locationId));

  return (
    <div>
      {/* Top Site & Period Filter Bar */}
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
            {isManager && (
              <>
                <button className="ud-btn sm" onClick={() => { setFormLoc(locationId || locations[0]?.id || ''); setFormZone(''); setFormRoom(''); setFormType('shared'); setBatchDrawer(true); }}>
                  <Layers size={14} />批量建工位
                </button>
                <button className="ud-btn sm primary" onClick={() => openEditDesk()}>
                  <Plus size={14} />新增工位
                </button>
              </>
            )}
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
            <div className="ud-kpi-sub">已上线在岗成员</div>
          </div>
          <div className="ud-kpi">
            <div className="ud-kpi-label">未上线</div>
            <div className={`ud-kpi-value ${board.summary.missing > 0 ? 'red' : ''}`}>{board.summary.missing}</div>
            <div className="ud-kpi-sub">已过上线时间未到岗</div>
          </div>
          <div className="ud-kpi">
            <div className="ud-kpi-label">当前空闲可认领</div>
            <div className="ud-kpi-value blue">{board.summary.available}</div>
            <div className="ud-kpi-sub">含 {board.summary.tempFreed} 个上课中/请假释出</div>
          </div>
          <div className="ud-kpi">
            <div className="ud-kpi-label">共享工位冲突</div>
            <div className={`ud-kpi-value ${board.summary.conflict > 0 ? 'amber' : ''}`}>{board.summary.conflict}</div>
            <div className="ud-kpi-sub">{board.summary.conflict > 0 ? '建议认领临时工位 T1/T2' : '无共享冲突'}</div>
          </div>
        </div>
      )}

      {/* Room Grid Floorplan Viewer & Editor (when viewing a specific base) */}
      {board && locationId && (
        <FloorplanBoard
          board={board}
          editable={isManager}
          canBook={Boolean(boot.session.userId)}
          onBookDesk={handleBookDesk}
          onCancelBooking={handleCancelBooking}
          onSaveLayout={handleSaveLayout}
          currentUserId={boot.session.userId}
          isManager={isManager}
        />
      )}

      {/* Desk Cards Grouped by Zone */}
      {loading ? (
        <div className="ud-card"><div className="ud-card-body" style={{ textAlign: 'center', padding: 40, color: 'var(--ink-secondary)' }}>正在计算工位课表与上下线状态…</div></div>
      ) : groupedByZone.length === 0 ? (
        <div className="ud-card">
          <div className="ud-card-body" style={{ textAlign: 'center', padding: 48 }}>
            <Armchair size={32} color="var(--ink-tertiary)" style={{ marginBottom: 10 }} />
            <div style={{ fontWeight: 600, marginBottom: 4 }}>暂无工位记录</div>
            <p style={{ fontSize: 13, color: 'var(--ink-secondary)', marginBottom: 16 }}>
              可以先按区域（如 A1–F3、G1–G3、临时工位 T1/T2）批量建立工位，再摆放房间排布图。
            </p>
            {isManager && (
              <button className="ud-btn primary" onClick={() => { setFormLoc(locationId || locations[0]?.id || ''); setBatchDrawer(true); }}>
                <Layers size={14} />一键批量建工位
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
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                        <strong style={{ fontSize: 15 }} className="tabular">{desk.displayCode || desk.code}</strong>
                        <span className={`ud-tag ${typeInfo.tone}`}>{typeInfo.label}</span>
                      </div>
                      {isManager && (
                        <div style={{ display: 'flex', gap: 2 }}>
                          <button className="ud-btn ghost sm" style={{ padding: '0 4px' }} onClick={() => openEditDesk(desk)} title="编辑工位">
                            <Edit3 size={13} />
                          </button>
                          <button className="ud-btn ghost sm" style={{ padding: '0 4px', color: 'var(--red-ink)' }} onClick={() => handleDeleteDesk(desk)} title="删除工位">
                            <Trash2 size={13} />
                          </button>
                        </div>
                      )}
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
                      <div key={b.id} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, fontSize: 12, background: 'var(--lark-blue-tint)', padding: '5px 8px', borderRadius: 6 }}>
                        <span>临时认领：<strong>{b.userName}</strong></span>
                        {(isManager || b.userId === boot.session.userId) && (
                          <button className="ud-btn text sm" style={{ color: 'var(--red-ink)' }} onClick={() => handleCancelBooking(b.id)}>
                            取消
                          </button>
                        )}
                      </div>
                    ))}

                    {desk.canBook && boot.session.userId && (
                      <button type="button" className="ud-btn sm" style={{ marginTop: 'auto', width: '100%' }} onClick={() => handleBookDesk(desk)}>
                        认领此时段工位（{period === 'am' ? '上午' : '下午'}）
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        ))
      )}

      {/* Single Desk Create/Edit Drawer */}
      <Drawer
        open={Boolean(deskDrawer)}
        title={deskDrawer?.isNew ? '新增工位' : `编辑工位 · ${deskDrawer?.displayCode || deskDrawer?.code}`}
        subtitle="支持固定独享、双人共享及临时工位（推荐编为 T1 / T2）"
        onClose={() => setDeskDrawer(null)}
        footer={
          <>
            <button type="button" className="ud-btn" onClick={() => setDeskDrawer(null)}>取消</button>
            <button type="submit" form="desk-form" className="ud-btn primary" disabled={saving}>
              {saving ? '保存中…' : '保存工位'}
            </button>
          </>
        }
      >
        <form id="desk-form" onSubmit={handleSaveDesk}>
          <div className="ud-field">
            <label className="ud-field-label">所属基地 / 考勤地点</label>
            <select className="ud-select" value={formLoc} onChange={e => setFormLoc(e.target.value)} required>
              <option value="">请选择基地</option>
              {locations.map(l => <option key={l.id} value={l.id}>{l.name}{l.seatPrefix ? `（前缀 ${l.seatPrefix}）` : ''}</option>)}
            </select>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            <div className="ud-field">
              <label className="ud-field-label">工位编号 *</label>
              <input className="ud-input" placeholder="如 F2 / A1 / T1" value={formCode} onChange={e => setFormCode(e.target.value)} required />
              {activeLocObj?.seatPrefix && formCode && (
                <span className="ud-field-hint">自动展示为：{activeLocObj.seatPrefix}-{formCode}</span>
              )}
            </div>
            <div className="ud-field">
              <label className="ud-field-label">工位类型</label>
              <select className="ud-select" value={formType} onChange={e => setFormType(e.target.value as any)}>
                <option value="dedicated">固定工位</option>
                <option value="shared">共享工位（多人按课表错峰）</option>
                <option value="flexible">临时工位（如 T1 / T2）</option>
              </select>
            </div>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            <div className="ud-field">
              <label className="ud-field-label">区域 / 排号</label>
              <input className="ud-input" placeholder="如 F排（靠窗）/ G排 / 临时工位区" value={formZone} onChange={e => setFormZone(e.target.value)} />
            </div>
            <div className="ud-field">
              <label className="ud-field-label">房间 / 楼层</label>
              <input className="ud-input" placeholder="如 计算机学院实验室 / 3楼研发区" value={formRoom} onChange={e => setFormRoom(e.target.value)} />
            </div>
          </div>
          <div className="ud-field">
            <label className="ud-field-label">绑定成员（勾选多人自动成为共享工位）</label>
            <div style={{ maxHeight: 200, overflowY: 'auto', border: '1px solid var(--border-card)', borderRadius: 6, padding: 6, display: 'grid', gap: 4 }}>
              {users.map(u => (
                <label key={u.id} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '6px 8px', borderRadius: 4, cursor: 'pointer', background: formAssignees.includes(u.id) ? 'var(--lark-blue-tint)' : 'transparent' }}>
                  <input type="checkbox" checked={formAssignees.includes(u.id)} onChange={() => toggleAssignee(u.id)} />
                  <span style={{ fontWeight: 500 }}>{u.name}</span>
                  <span style={{ fontSize: 12, color: 'var(--ink-secondary)', marginLeft: 'auto' }}>{u.departmentPath || u.researchGroup}</span>
                </label>
              ))}
            </div>
          </div>
          <div className="ud-field">
            <label className="ud-field-label">备注</label>
            <input className="ud-input" placeholder="可选说明" value={formNote} onChange={e => setFormNote(e.target.value)} />
          </div>
        </form>
      </Drawer>

      {/* Batch Create Drawer */}
      <Drawer
        open={batchDrawer}
        title="批量新建工位"
        subtitle="编号会自动拼接基地前缀（如 IMU-A1、IMU-T1）"
        onClose={() => setBatchDrawer(false)}
        footer={
          <>
            <button type="button" className="ud-btn" onClick={() => setBatchDrawer(false)}>取消</button>
            <button type="submit" form="batch-desk-form" className="ud-btn primary" disabled={saving}>
              {saving ? '创建中…' : '立即创建'}
            </button>
          </>
        }
      >
        <form id="batch-desk-form" onSubmit={handleBatchCreate}>
          <div className="ud-field">
            <label className="ud-field-label">所属基地</label>
            <select className="ud-select" value={formLoc} onChange={e => setFormLoc(e.target.value)} required>
              {locations.map(l => <option key={l.id} value={l.id}>{l.name}{l.seatPrefix ? `（前缀 ${l.seatPrefix}）` : ''}</option>)}
            </select>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            <div className="ud-field">
              <label className="ud-field-label">区域 / 排号</label>
              <input className="ud-input" placeholder="如 A-F排 / 临时工位区" value={formZone} onChange={e => setFormZone(e.target.value)} />
            </div>
            <div className="ud-field">
              <label className="ud-field-label">房间 / 楼层</label>
              <input className="ud-input" placeholder="如 计算机学院实验室" value={formRoom} onChange={e => setFormRoom(e.target.value)} />
            </div>
          </div>
          <div className="ud-field">
            <label className="ud-field-label">默认工位类型</label>
            <select className="ud-select" value={formType} onChange={e => setFormType(e.target.value as any)}>
              <option value="dedicated">固定工位</option>
              <option value="shared">共享工位</option>
              <option value="flexible">临时工位（如 T1 / T2）</option>
            </select>
          </div>
          <div className="ud-field">
            <label className="ud-field-label">工位编号列表</label>
            <textarea className="ud-textarea" style={{ minHeight: 120 }} value={batchCodes} onChange={e => setBatchCodes(e.target.value)} required />
          </div>
        </form>
      </Drawer>
    </div>
  );
}
