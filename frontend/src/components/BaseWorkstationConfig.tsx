import { SeatMap } from '../components/SeatMap';
import { labelsFor } from '../terms';
import React, { useEffect, useMemo, useState } from 'react';
import { ArrowLeft, Armchair, Plus, Layers, Edit3, Trash2, Search, X, QrCode } from 'lucide-react';
import { api } from '../api/client';
import type { BootstrapData, LocationItem, LocationLayout, UserProfile } from '../types';
import { Drawer } from './Drawer';
import { FloorplanBoard } from './FloorplanBoard';
import { DeskQrPrintDrawer } from './DeskQrPrintDrawer';

interface Props {
  boot: BootstrapData;
  location: LocationItem;
  onBack: () => void;
  onChanged: () => void;
  onSimulateDeskQr?: (token: string) => void;
  onToast: (msg: string, type?: 'info' | 'success' | 'error') => void;
}

const SEAT_TYPE_LABELS: Record<string, { label: string; tone: string }> = {
  dedicated: { label: '固定工位', tone: 'gray' },
  shared: { label: '共享工位', tone: 'purple' },
  flexible: { label: '临时工位', tone: 'blue' },
};

function expandSeatCodes(raw: string): string[] {
  const tokens = raw.split(/[\s,，、;；]+/).map(s => s.trim()).filter(Boolean);
  const out: string[] = [];
  for (const token of tokens) {
    const m = token.match(/^([A-Za-z]*)(\d+)[-~–—]\1(\d+)$/);
    if (m) {
      const prefix = m[1];
      const start = Number(m[2]);
      const end = Number(m[3]);
      if (Number.isInteger(start) && Number.isInteger(end) && end >= start && end - start < 100) {
        const padLen = m[2].length > 1 && m[2].startsWith('0') ? m[2].length : 0;
        for (let n = start; n <= end; n++) {
          out.push(`${prefix}${padLen ? String(n).padStart(padLen, '0') : n}`);
        }
        continue;
      }
    }
    out.push(token);
  }
  return [...new Set(out)];
}

export function BaseWorkstationConfig({ boot, location, onBack, onChanged, onSimulateDeskQr, onToast }: Props) {
  const labels = labelsFor(boot);
  const [board, setBoard] = useState<any>(null);
  const [users, setUsers] = useState<UserProfile[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [mapVersion, setMapVersion] = useState(0);

  const [deskDrawer, setDeskDrawer] = useState<any>(null);
  const [batchDrawer, setBatchDrawer] = useState(false);
  const [qrSheetOpen, setQrSheetOpen] = useState(false);

  const [formZone, setFormZone] = useState('');
  const [formRoom, setFormRoom] = useState('');
  const [formCode, setFormCode] = useState('');
  const [formType, setFormType] = useState<'dedicated' | 'shared' | 'flexible'>('shared');
  const [formAssignees, setFormAssignees] = useState<string[]>([]);
  const [assigneeSearch, setAssigneeSearch] = useState('');
  const [formNote, setFormNote] = useState('');
  const [batchCodes, setBatchCodes] = useState('A1-A3, B1-B3, C1-C3\nT1-T2');

  const previewCodes = useMemo(() => expandSeatCodes(batchCodes), [batchCodes]);
  const filteredAssigneeUsers = useMemo(() => {
    const q = assigneeSearch.trim().toLowerCase();
    if (!q) return users;
    return users.filter(u =>
      `${u.name} ${u.employeeNo || ''} ${u.departmentPath || ''} ${u.researchGroup || ''}`.toLowerCase().includes(q),
    );
  }, [users, assigneeSearch]);

  const loadData = async () => {
    setLoading(true);
    try {
      const q = new URLSearchParams({ locationId: location.id, date: boot.today });
      const [bRes, uRes] = await Promise.all([
        api(`/api/workstations/board?${q}`),
        api<{ users: UserProfile[] }>('/api/users?scope=assignable'),
      ]);
      setBoard(bRes);
      setUsers(uRes.users);
      setMapVersion(v => v + 1);
    } catch (e: any) {
      onToast(e.message || `加载${labels.site}工位配置失败`, 'error');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { loadData(); }, [location.id]);

  const groupedByZone = useMemo(() => {
    if (!board?.workstations) return [];
    const map = new Map<string, any[]>();
    for (const w of board.workstations) {
      const key = w.zone || w.buildingRoom || '未分区工位';
      if (!map.has(key)) map.set(key, []);
      map.get(key)!.push(w);
    }
    return [...map.entries()];
  }, [board]);

  const openEditDesk = (desk?: any) => {
    setDeskDrawer(desk || { isNew: true });
    setFormZone(desk?.zone || '');
    setFormRoom(desk?.buildingRoom || '');
    setFormCode(desk?.code || '');
    setFormType(desk?.seatType || 'shared');
    setFormAssignees(desk?.assignees?.map((a: any) => a.userId) || []);
    setAssigneeSearch('');
    setFormNote(desk?.note || '');
  };

  const handleSaveDesk = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      const payload = {
        locationId: location.id,
        zone: formZone,
        buildingRoom: formRoom,
        code: formCode,
        seatType: formAssignees.length > 1 ? 'shared' : formType,
        assigneeIds: formAssignees,
        note: formNote,
      };
      if (deskDrawer?.isNew) {
        await api('/api/workstations', payload, 'POST');
        onToast('工位已新增', 'success');
      } else {
        await api(`/api/workstations/${encodeURIComponent(deskDrawer.id)}`, payload, 'PATCH');
        onToast('工位已更新', 'success');
      }
      setDeskDrawer(null);
      await loadData();
      onChanged();
    } catch (err: any) {
      onToast(err.message || '保存失败', 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleBatchCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (previewCodes.length === 0) return onToast('请至少输入一个工位编号', 'error');
    if (previewCodes.length > 100) return onToast('单次最多批量创建 100 个工位，请分批创建', 'error');
    setSaving(true);
    try {
      const res = await api<{ created: number }>('/api/workstations/batch', {
        locationId: location.id,
        zone: formZone,
        buildingRoom: formRoom,
        seatType: formType,
        codes: previewCodes,
      });
      onToast(
        res.created > 0 ? `已批量创建 ${res.created} 个工位` : '这些工位编号已存在，未重复创建',
        res.created > 0 ? 'success' : 'info',
      );
      setBatchDrawer(false);
      await loadData();
      onChanged();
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
      await loadData();
      onChanged();
    } catch (err: any) {
      onToast(err.message || '删除失败', 'error');
    }
  };

  const handleSaveLayout = async (layout: LocationLayout) => {
    try {
      await api(`/api/locations/${encodeURIComponent(location.id)}/layout`, layout, 'PUT');
      onToast('房间工位排布图已保存', 'success');
      await loadData();
    } catch (err: any) {
      onToast(err.message || '保存排布图失败', 'error');
      throw err;
    }
  };

  const toggleAssignee = (uid: string) => {
    setFormAssignees(prev => prev.includes(uid) ? prev.filter(id => id !== uid) : [...prev, uid]);
  };

  const openBatch = () => {
    setFormZone('');
    setFormRoom('');
    setFormType('shared');
    setBatchDrawer(true);
  };

  return (
    <div>
      {/* Header Bar */}
      <div className="ud-card" style={{ marginBottom: 16 }}>
        <div className="ud-toolbar">
          <button type="button" className="ud-btn sm" onClick={onBack}>
            <ArrowLeft size={14} />返回{labels.site}列表
          </button>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
            <span style={{ width: 10, height: 10, borderRadius: 3, background: location.color, flexShrink: 0 }} />
            <strong style={{ fontSize: 15 }}>{location.name}</strong>
            {location.seatPrefix && <span className="ud-tag purple">前缀 {location.seatPrefix}</span>}
            {board && <span className="ud-tag gray">{board.workstations?.length || 0} 个工位</span>}
          </div>
          <div style={{ display: 'flex', gap: 8, marginLeft: 'auto', flexWrap: 'wrap' }}>
            <button type="button" className="ud-btn sm" onClick={() => setQrSheetOpen(true)}>
              <QrCode size={14} />工位二维码 / 打印桌牌
            </button>
            <button type="button" className="ud-btn sm" onClick={openBatch}>
              <Layers size={14} />批量建工位
            </button>
            <button type="button" className="ud-btn sm primary" onClick={() => openEditDesk()}>
              <Plus size={14} />新增工位
            </button>
          </div>
        </div>
      </div>

      {/* Floorplan Layout Editor */}
      {loading || !board ? (
        <div className="ud-card"><div className="ud-card-body" style={{ textAlign: 'center', padding: 40, color: 'var(--ink-secondary)' }}>正在加载工位与排布配置…</div></div>
      ) : (
        <>
          <FloorplanBoard
            board={board}
            renderView={startEdit => <SeatMap key={mapVersion} boot={boot} locationId={location.id}
              onEdit={desk => openEditDesk(board.workstations.find((w:any) => w.id === desk.id))}
              toolbar={plan => <button type="button" className="ud-btn sm primary" onClick={() => startEdit(plan)}>编辑排布图</button>}/>}
            editable={true}
            canBook={false}
            onSaveLayout={handleSaveLayout}
            onOpenBatchCreate={openBatch}
            onEditDesk={openEditDesk}
            currentUserId={boot.session.userId}
            isManager={true}
          />

          {/* Configured Workstations List */}
          {groupedByZone.length === 0 ? (
            <div className="ud-card">
              <div className="ud-card-body" style={{ textAlign: 'center', padding: 44 }}>
                <Armchair size={32} color="var(--ink-tertiary)" style={{ marginBottom: 10 }} />
                <div style={{ fontWeight: 600, marginBottom: 4 }}>本{labels.site}尚未建立工位</div>
                <p style={{ fontSize: 13, color: 'var(--ink-secondary)', marginBottom: 16 }}>
                  先批量建立工位（如 A1–F3、G1–G3、临时工位 T1/T2），再在上方排布图中摆放位置和窗户/办公室地标。
                </p>
                <button type="button" className="ud-btn primary" onClick={openBatch}>
                  <Layers size={14} />一键批量建工位
                </button>
              </div>
            </div>
          ) : (
            <details className="seat-team"><summary>按分区管理工位（{board.workstations.length}）</summary>
            {groupedByZone.map(([zone, desks]) => (
              <div key={zone} className="desk-zone">
                <div className="desk-zone-title">
                  <span>{zone}</span>
                  <span className="ud-tag gray">{desks.length} 个工位</span>
                </div>
                <div className="desk-grid">
                  {desks.map((desk: any) => {
                    const typeInfo = SEAT_TYPE_LABELS[desk.seatType] || SEAT_TYPE_LABELS.dedicated;
                    return (
                      <div key={desk.id} className="desk-card">
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                            <strong style={{ fontSize: 15 }} className="tabular">{desk.displayCode || desk.code}</strong>
                            <span className={`ud-tag ${typeInfo.tone}`}>{typeInfo.label}</span>
                          </div>
                          <div style={{ display: 'flex', gap: 2 }}>
                            <button className="ud-btn ghost sm" style={{ padding: '0 4px' }} onClick={() => openEditDesk(desk)} title="编辑工位">
                              <Edit3 size={13} />
                            </button>
                            <button className="ud-btn ghost sm" style={{ padding: '0 4px', color: 'var(--red-ink)' }} onClick={() => handleDeleteDesk(desk)} title="删除工位">
                              <Trash2 size={13} />
                            </button>
                          </div>
                        </div>
                        {desk.buildingRoom && (
                          <div style={{ fontSize: 12, color: 'var(--ink-secondary)' }}>{desk.buildingRoom}</div>
                        )}
                        <div style={{ fontSize: 12, color: 'var(--ink-secondary)', borderTop: '1px solid var(--border-subtle)', paddingTop: 6 }}>
                          {desk.assignees?.length > 0
                            ? `成员：${desk.assignees.map((a: any) => a.userName).join('、')}`
                            : desk.seatType === 'flexible' ? '临时空闲工位（无需绑定成员）' : '尚未绑定成员'}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}</details>
          )}
        </>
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
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            <div className="ud-field">
              <label className="ud-field-label">工位编号 *</label>
              <input className="ud-input" placeholder="如 F2 / A1 / T1" value={formCode} onChange={e => setFormCode(e.target.value)} required />
              {location.seatPrefix && formCode && (
                <span className="ud-field-hint">自动展示为：{location.seatPrefix}-{formCode}</span>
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
            {formAssignees.length > 0 && (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 8 }}>
                {formAssignees.map(uid => {
                  const u = users.find(x => x.id === uid);
                  return (
                    <span key={uid} className="ud-tag blue" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                      {u?.name || uid}
                      <button
                        type="button"
                        aria-label={`移除 ${u?.name || ''}`}
                        onClick={() => toggleAssignee(uid)}
                        style={{ border: 0, background: 'transparent', color: 'inherit', padding: 0, cursor: 'pointer', display: 'inline-flex' }}
                      >
                        <X size={11} />
                      </button>
                    </span>
                  );
                })}
              </div>
            )}
            <div style={{ position: 'relative', marginBottom: 8 }}>
              <Search size={13} style={{ position: 'absolute', left: 10, top: 10, color: 'var(--ink-tertiary)' }} />
              <input
                type="text"
                className="ud-input"
                style={{ paddingLeft: 28 }}
                placeholder="搜索姓名、部门、课题组或工号…"
                value={assigneeSearch}
                onChange={e => setAssigneeSearch(e.target.value)}
              />
            </div>
            <div style={{ maxHeight: 200, overflowY: 'auto', border: '1px solid var(--border-card)', borderRadius: 6, padding: 6, display: 'grid', gap: 4 }}>
              {filteredAssigneeUsers.length === 0 ? (
                <div style={{ padding: 14, textAlign: 'center', fontSize: 12, color: 'var(--ink-secondary)' }}>
                  未找到匹配的成员
                </div>
              ) : filteredAssigneeUsers.map(u => (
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
        title={`批量新建工位 · ${location.shortName || location.name}`}
        subtitle={location.seatPrefix ? `编号会自动拼接前缀 ${location.seatPrefix}-（如 ${location.seatPrefix}-A1）` : '支持用逗号或换行分隔多个工位编号'}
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
            <label className="ud-field-label">工位编号（支持逗号/换行，或写区间如 A1-A3、F1-F3）</label>
            <textarea
              className="ud-textarea"
              style={{ minHeight: 100 }}
              value={batchCodes}
              onChange={e => setBatchCodes(e.target.value)}
              placeholder="例如：A1-A3, B1-B3, C1-C3, T1-T2"
              required
            />
            <div style={{ marginTop: 8, fontSize: 12, color: previewCodes.length > 100 ? 'var(--red-ink)' : 'var(--ink-secondary)' }}>
              {previewCodes.length === 0
                ? '请输入工位编号'
                : `即将生成 ${previewCodes.length} 个工位：`}
            </div>
            {previewCodes.length > 0 && (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 6, maxHeight: 110, overflowY: 'auto' }}>
                {previewCodes.slice(0, 40).map(code => (
                  <span key={code} className="ud-tag blue tabular">
                    {location.seatPrefix ? `${location.seatPrefix}-${code}` : code}
                  </span>
                ))}
                {previewCodes.length > 40 && (
                  <span className="ud-tag gray">…等共 {previewCodes.length} 个</span>
                )}
              </div>
            )}
          </div>
        </form>
      </Drawer>

      <DeskQrPrintDrawer
        boot={boot}
        open={qrSheetOpen}
        locationId={location.id}
        locationName={location.name}
        onClose={() => setQrSheetOpen(false)}
        onSimulateScan={onSimulateDeskQr}
        onToast={onToast}
      />
    </div>
  );
}
