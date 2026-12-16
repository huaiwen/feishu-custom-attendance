import { SeatMap, SeatMapLink } from '../components/SeatMap';
import { MobileSearch, useMobile, useVisibleRows } from '../components/MobileUI';
import { ChevronDown, SlidersHorizontal } from 'lucide-react';
import { labelsFor } from '../terms';
import React, { useEffect, useState } from 'react';
import { RefreshCw, UserPlus, Edit3, Trash2, Search, Users, Plus, FolderInput } from 'lucide-react';
import { api } from '../api/client';
import type { BootstrapData, LocationItem, UserProfile, WorkstationItem } from '../types';
import { Drawer } from '../components/Drawer';
import { OrgTreePicker } from '../components/OrgTreePicker';

interface Props {
  boot: BootstrapData;
  onToast: (msg: string, type?: 'info' | 'success' | 'error') => void;
}

const ROLE_LABELS: Record<string, string> = {
  org_admin: '教师 / 组织管理员',
  group_admin: '分组负责人',
  user: '普通成员',
};

export function UsersPage({ boot, onToast }: Props) {
  const labels = labelsFor(boot);
  const isOrgAdmin = boot.session.role === 'org_admin';
  const [tab, setTab] = useState<'members' | 'groups' | 'map'>('members');
  const [users, setUsers] = useState<UserProfile[]>([]);
  const [allUsers, setAllUsers] = useState<UserProfile[]>([]);
  const [teachers, setTeachers] = useState<Array<{ id: string; name: string }>>([]);
  const [groups, setGroups] = useState<any[]>([]);
  const [locations, setLocations] = useState<LocationItem[]>([]);
  const [allDesks, setAllDesks] = useState<WorkstationItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [syncing, setSyncing] = useState(false);
  const [deletingId, setDeletingId] = useState('');

  // Filters
  const [search, setSearch] = useState('');
  const [groupFilter, setGroupFilter] = useState('');
  const [typeFilter, setTypeFilter] = useState('');

  // Edit profile + workstations drawer
  const [editingUser, setEditingUser] = useState<UserProfile | null>(null);
  const [form, setForm] = useState<any>({});
  function chooseDesk(idx: number, id: string) {
    if (id && wsDraft.some((w,i) => i !== idx && w.workstationId === id)) return onToast('该工位已在成员档案中', 'error');
    const found = allDesks.find(d => d.id === id);
    if (id && !found) return onToast('工位列表已变更，请刷新后再选', 'error');
    if (found && idx === wsDraft.length) {
      setWsDraft(rows => [...rows, { workstationId: id, locationId: found.locationId, buildingRoom: found.buildingRoom, code: found.code, isPrimary: !rows.length }]);
      return;
    }
    setWsDraft(rows => rows.map((row,i) => i !== idx ? row : found
      ? { ...row, workstationId: id, locationId: found.locationId, buildingRoom: found.buildingRoom, code: found.code }
      : { ...row, workstationId: '' }));
  }
  const [wsDraft, setWsDraft] = useState<Array<{ workstationId: string; locationId: string; buildingRoom: string; code: string; isPrimary: boolean }>>([]);
  const [saving, setSaving] = useState(false);

  // Feishu directory import drawer
  const [importOpen, setImportOpen] = useState(false);
  const [directory, setDirectory] = useState<any>(null);
  const [dirError, setDirError] = useState('');
  const [importGroup, setImportGroup] = useState('');
  const [selectedOpenIds, setSelectedOpenIds] = useState<string[]>([]);

  // Batch assign group on member table
  const [selectedUserIds, setSelectedUserIds] = useState<string[]>([]);
  const [batchGroupId, setBatchGroupId] = useState('__pick__');
  const [batchSaving, setBatchSaving] = useState(false);

  // Group edit drawer
  const [groupDrawer, setGroupDrawer] = useState<any>(null);
  const [gName, setGName] = useState('');
  const [gDesc, setGDesc] = useState('');
  const [gClassMode, setGClassMode] = useState('any_overlap');
  const [gSpotProb, setGSpotProb] = useState(0);
  const [gSpotWindow, setGSpotWindow] = useState(15);
  const [gAdmins, setGAdmins] = useState<string[]>([]);

  const mobile = useMobile();
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [bulk, setBulk] = useState(false);
  const [actionsOpen, setActionsOpen] = useState(false);
  const listing = useVisibleRows(JSON.stringify([groupFilter, typeFilter, search]));
  const request = React.useRef(0);
  const loadAll = async () => {
    const id = ++request.current;
    setLoading(true);
    setLoadError('');
    try {
      const q = new URLSearchParams();
      if (groupFilter) q.set('groupId', groupFilter);
      if (typeFilter) q.set('memberType', typeFilter);
      const hasFilters = Boolean(groupFilter || typeFilter);

      const [uRes, allURes, gRes, lRes, wRes] = await Promise.all([
        api<{ users: UserProfile[]; teachers: any[] }>(`/api/users?${q}`),
        hasFilters ? api<{ users: UserProfile[] }>('/api/users') : Promise.resolve(null),
        api<{ groups: any[] }>('/api/groups'),
        api<{ locations: LocationItem[] }>('/api/locations'),
        api<{ workstations: WorkstationItem[] }>('/api/workstations'),
      ]);
      if (id !== request.current) return;
      setUsers(uRes.users);
      setAllUsers(allURes ? allURes.users : uRes.users);
      setTeachers(uRes.teachers);
      setGroups(gRes.groups);
      setLocations(lRes.locations);
      setAllDesks(wRes.workstations);
      if (!isOrgAdmin && !importGroup && gRes.groups.length > 0) setImportGroup(gRes.groups[0].id);
      setSelectedUserIds(prev => prev.filter(id => uRes.users.some(u => u.id === id)));
    } catch (e: any) {
      if (id !== request.current) return;
      setUsers([]);
      const msg = e.message || '加载人员信息失败';
      setLoadError(msg);
      onToast(msg, 'error');
    } finally {
      if (id === request.current) setLoading(false);
    }
  };

  useEffect(() => { loadAll(); }, [groupFilter, typeFilter]);

  const handleSyncFeishu = async () => {
    setSyncing(true);
    try {
      const res = await api<any>('/api/feishu/sync', {});
      onToast(`同步完成：${res.departmentsCount} 个部门，刷新 ${res.updatedCount} 位成员${res.reboundApprovals ? `，关联 ${res.reboundApprovals} 条审批` : ''}`, 'success');
      await loadAll();
    } catch (e: any) {
      onToast(e.message || '同步失败', 'error');
    } finally {
      setSyncing(false);
    }
  };

  const openImport = async () => {
    setImportOpen(true);
    setDirectory(null);
    setDirError('');
    setSelectedOpenIds([]);
    setImportGroup(isOrgAdmin ? '' : (groups[0]?.id || ''));
    try {
      const dir = await api('/api/feishu/directory');
      setDirectory(dir);
    } catch (e: any) {
      const msg = e.message || '读取飞书通讯录失败';
      setDirError(msg);
      onToast(msg, 'error');
    }
  };

  const submitImport = async () => {
    if (!selectedOpenIds.length) return onToast('请至少选择一位成员', 'error');
    setSaving(true);
    try {
      const res = await api<any>('/api/users/import', {
        openIds: selectedOpenIds,
        groupId: importGroup || null,
      });
      onToast(
        importGroup
          ? `已导入 ${res.importedCount} 位成员`
          : `已导入 ${res.importedCount} 位成员（待分配分组）`,
        'success',
      );
      setImportOpen(false);
      await loadAll();
    } catch (e: any) {
      onToast(e.message || '导入失败', 'error');
    } finally {
      setSaving(false);
    }
  };

  const submitBatchGroup = async () => {
    if (!selectedUserIds.length) return;
    if (batchGroupId === '__pick__') return onToast('请先选择目标分组', 'error');
    setBatchSaving(true);
    try {
      const targetGroupId = batchGroupId === '__unassigned__' ? null : batchGroupId;
      const res = await api<any>('/api/users/batch-group', {
        userIds: selectedUserIds,
        groupId: targetGroupId,
      });
      onToast(`已将 ${res.updatedCount} 位成员分配至「${res.groupName}」`, 'success');
      setSelectedUserIds([]);
      setBatchGroupId('__pick__');
      await loadAll();
    } catch (e: any) {
      onToast(e.message || '批量分配失败', 'error');
    } finally {
      setBatchSaving(false);
    }
  };

  const openEditUser = (u: UserProfile) => {
    setEditingUser(u);
    setForm({
      employeeNo: u.employeeNo || '',
      memberType: u.memberType || 'phd',
      advisorId: u.advisorId || '',
      advisorName: u.advisorName || '',
      researchGroup: u.researchGroup || '',
      groupId: u.groupId || '',
      role: u.role,
      managedGroupIds: u.managedGroupIds || [],
      managedLocationIds: u.managedLocationIds || [],
      exemptAttendance: u.manualExemptAttendance ?? (u.autoExempt ? false : u.exemptAttendance),
      exemptReason: u.autoExempt && !u.manualExemptAttendance ? '' : (u.exemptReason || ''),
      notes: u.notes || '',
    });
    setWsDraft(u.workstations.map(w => ({
      workstationId: w.workstationId,
      locationId: w.locationId,
      buildingRoom: w.buildingRoom,
      code: w.code,
      isPrimary: w.isPrimary,
    })));
  };

  const handleSaveUser = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingUser) return;
    setSaving(true);
    try {
      const validWs = wsDraft.filter(w => w.workstationId || (w.locationId && w.code.trim()));
      const signature = (rows: Array<{ workstationId: string; isPrimary: boolean }>) =>
        rows.map(w => [w.workstationId, !!w.isPrimary]).sort();
      const expectedSeats = signature(editingUser.workstations);
      const changed = JSON.stringify(expectedSeats) !== JSON.stringify(signature(validWs));
      await api(`/api/users/${encodeURIComponent(editingUser.id)}`, {
        ...form, ...(changed ? { workstations: validWs, expectedSeats } : {}),
      }, 'PATCH');
      onToast(`已保存「${editingUser.name}」的档案与工位绑定`, 'success');
      setEditingUser(null);
      await loadAll();
    } catch (err: any) {
      onToast(err.message || '保存失败', 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleRemoveUser = async (u: UserProfile) => {
    if (deletingId || boot.session.previewing) return;
    if (!confirm(`确定将「${u.name}」移出名单吗？历史签到签退记录会保留。`)) return;
    setDeletingId(u.id);
    try {
      await api(`/api/users/${encodeURIComponent(u.id)}`, {}, 'DELETE');
      onToast('已移出签到名单', 'success');
      await loadAll();
    } catch (e: any) {
      onToast(e.message, 'error');
    } finally {
      setDeletingId('');
    }
  };

  const openEditGroup = (g?: any) => {
    setGroupDrawer(g || { isNew: true });
    setGName(g?.name || '');
    setGDesc(g?.description || '');
    setGClassMode(g?.classExemptMode || 'any_overlap');
    setGSpotProb(Number(g?.spotCheckProb || 0));
    setGSpotWindow(Number(g?.spotCheckWindowMin || 15));
    setGAdmins(g?.adminIds || []);
  };

  const handleSaveGroup = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      const payload = {
        name: gName,
        description: gDesc,
        classExemptMode: gClassMode,
        spotCheckProb: Number(gSpotProb),
        spotCheckWindowMin: Number(gSpotWindow),
        adminIds: gAdmins,
      };
      if (groupDrawer?.isNew) {
        await api('/api/groups', payload, 'POST');
        onToast('管理分组已创建', 'success');
      } else {
        await api(`/api/groups/${encodeURIComponent(groupDrawer.id)}`, payload, 'PATCH');
        onToast('管理分组已更新', 'success');
      }
      setGroupDrawer(null);
      await loadAll();
    } catch (err: any) {
      onToast(err.message, 'error');
    } finally {
      setSaving(false);
    }
  };

  useEffect(() => {
    if (mobile) setSelectedUserIds([]);
  }, [mobile, groupFilter, typeFilter, search]);

  const filteredUsers = users.filter(u => {
    if (!search.trim()) return true;
    const q = search.trim().toLowerCase();
    return `${u.name} ${u.employeeNo} ${u.departmentPath} ${u.researchGroup} ${u.advisorName} ${u.workstations.map(w => w.displayCode || w.code).join(' ')}`.toLowerCase().includes(q);
  });

  return (
    <div>
      <div className="ud-tabs">
        <button className={`ud-tab ${tab === 'members' ? 'active' : ''}`} onClick={() => setTab('members')}>
          {mobile ? '成员' : '成员与工位档案'}（{users.length}）
        </button>
        <button className={`ud-tab ${tab === 'map' ? 'active' : ''}`} onClick={() => setTab('map')}>工位图</button>
        {isOrgAdmin && (
          <button className={`ud-tab ${tab === 'groups' ? 'active' : ''}`} onClick={() => setTab('groups')}>
            管理分组（{groups.length}）
          </button>
        )}
      </div>

      {tab === 'map' ? <SeatMap boot={boot} locations={locations}/> : tab === 'members' ? (
        <div className="ud-card">
          {mobile ? <div className="m-tools">
            <div className="m-controls">
              <MobileSearch label="搜索成员" hint="姓名、工号、工位" value={search} setValue={setSearch} />
              <button type="button" className="ud-btn" aria-expanded={filtersOpen} onClick={() => setFiltersOpen(v => !v)}>
                <SlidersHorizontal size={15}/>筛选{(groupFilter || typeFilter) && ' · ' + [groupFilter, typeFilter].filter(Boolean).length}
              </button>
            </div>
            {filtersOpen && <div className="m-fields">
            <select className="ud-select" aria-label="分组" value={groupFilter} onChange={e => setGroupFilter(e.target.value)}>
              <option value="">全部分组</option>
              {isOrgAdmin && <option value="__unassigned__">未分配分组</option>}
              {groups.map(g => <option key={g.id} value={g.id}>{g.name}</option>)}
            </select>
            <select className="ud-select" aria-label="成员身份" value={typeFilter} onChange={e => setTypeFilter(e.target.value)}>
              <option value="">全部身份</option>
              {Object.entries(boot.memberTypeLabels).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
            </select>


              <button type="button" className="ud-btn text" onClick={() => { setGroupFilter(''); setTypeFilter(''); }}>重置筛选</button>
              <button type="button" className="ud-btn" onClick={() => setFiltersOpen(false)}>收起</button>
            </div>}
            <div className="m-inline">
              <span aria-live="polite">{loading ? '加载中…' : `共 ${filteredUsers.length} 人`}</span>
              {isOrgAdmin && <>
                <button type="button" className="m-link" aria-pressed={bulk} onClick={() => {
                  setSelectedUserIds([]); setBulk(v => !v); setActionsOpen(false);
                }}>{bulk ? '退出批量' : '批量分组'}</button>
                {boot.mode === 'feishu' && <button type="button" className="m-link" aria-expanded={actionsOpen}
                  onClick={() => setActionsOpen(v => !v)}>导入与同步<ChevronDown size={14}/></button>}
              </>}
            </div>
            {actionsOpen && <div className="m-fields">
              {isOrgAdmin && boot.mode === 'feishu' && (
                <button className="ud-btn sm" onClick={handleSyncFeishu} disabled={syncing}>
                  <RefreshCw size={13} />{syncing ? '同步中…' : '同步飞书通讯录'}
                </button>
              )}
              {isOrgAdmin && boot.mode === 'feishu' && (
                <button className="ud-btn sm primary" onClick={openImport}>
                  <UserPlus size={13} />从飞书导入成员
                </button>
              )}

            </div>}
            {bulk && isOrgAdmin && <label className="m-check-all">
              <input type="checkbox" aria-label="全选筛选结果"
                checked={!!filteredUsers.length && filteredUsers.every(u => selectedUserIds.includes(u.id))}
                onChange={e => {
                  const ids = new Set(filteredUsers.map(u => u.id));
                  setSelectedUserIds(e.target.checked ? [...ids] : []);
                }} />全选筛选结果（{filteredUsers.length} 人）
            </label>}
          </div> : (
          <div className="ud-toolbar">
            <div style={{ position: 'relative', width: 220 }}>
              <Search size={14} style={{ position: 'absolute', left: 10, top: 10, color: 'var(--ink-tertiary)' }} />
              <input
                className="ud-input"
                style={{ paddingLeft: 30 }}
                placeholder="搜姓名、工号、导师、课题组"
                value={search}
                onChange={e => setSearch(e.target.value)}
              />
            </div>
            <select className="ud-select" style={{ width: 160 }} value={groupFilter} onChange={e => setGroupFilter(e.target.value)}>
              <option value="">全部分组</option>
              {isOrgAdmin && <option value="__unassigned__">未分配分组</option>}
              {groups.map(g => <option key={g.id} value={g.id}>{g.name}</option>)}
            </select>
            <select className="ud-select" style={{ width: 130 }} value={typeFilter} onChange={e => setTypeFilter(e.target.value)}>
              <option value="">全部身份</option>
              {Object.entries(boot.memberTypeLabels).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
            </select>

            <div style={{ display: 'flex', gap: 8, marginLeft: 'auto', flexWrap: 'wrap' }}>
              {isOrgAdmin && boot.mode === 'feishu' && (
                <button className="ud-btn sm" onClick={handleSyncFeishu} disabled={syncing}>
                  <RefreshCw size={13} />{syncing ? '同步中…' : '同步飞书通讯录'}
                </button>
              )}
              {isOrgAdmin && boot.mode === 'feishu' && (
                <button className="ud-btn sm primary" onClick={openImport}>
                  <UserPlus size={13} />从飞书导入成员
                </button>
              )}
            </div>
          </div>

          )}
          {isOrgAdmin && selectedUserIds.length > 0 && (
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 10,
                flexWrap: 'wrap',
                padding: '10px 16px',
                background: 'var(--lark-blue-bg)',
                borderBottom: '1px solid var(--border-subtle)',
                fontSize: 13,
              }}
            >
              <strong style={{ color: 'var(--lark-blue)' }}>已选 {selectedUserIds.length} 位成员</strong>
              <select
                className="ud-select"
                style={{ width: 190, minHeight: 30, fontSize: 12 }}
                value={batchGroupId}
                onChange={e => setBatchGroupId(e.target.value)}
              >
                <option value="__pick__">选择目标分组…</option>
                {groups.map(g => <option key={g.id} value={g.id}>{g.name}</option>)}
                <option value="__unassigned__">设为未分配分组</option>
              </select>
              <button
                type="button"
                className="ud-btn sm primary"
                disabled={batchSaving || batchGroupId === '__pick__'}
                onClick={submitBatchGroup}
              >
                <FolderInput size={13} />{batchSaving ? '分配中…' : '批量分配分组'}
              </button>
              <button
                type="button"
                className="ud-btn text sm"
                onClick={() => setSelectedUserIds([])}
              >
                取消选择
              </button>
            </div>
          )}

          {mobile ? <div className="m-list">
            {!loading && !filteredUsers.length && <p className="m-empty">没有匹配成员，试试其他关键词或重置筛选。</p>}
            {!loading && filteredUsers.slice(0, listing.limit).map(u => {
              const desk = u.workstations.find(w => w.isPrimary) || u.workstations[0];
              const identity = boot.memberTypeLabels[u.memberType] || u.memberType;
              const position = [u.role === 'org_admin' ? '组织管理员' : u.managedGroupIds?.length ? '组长' : '',
                u.managedLocationIds?.length ? labels.site + '管理员' : ''].filter(Boolean);
              return <div key={u.id} className="m-member">
                {isOrgAdmin && bulk && <label className="m-choose"><input type="checkbox" aria-label={`选择 ${u.name}`}
                  checked={selectedUserIds.includes(u.id)} onChange={e => {
                    const checked=e.target.checked;
                    setSelectedUserIds(prev => checked ? [...prev,u.id] : prev.filter(id=>id!==u.id));
                  }} /></label>}
                <details>
                  <summary>
                    <div className="lark-avatar" aria-hidden="true">{u.avatarUrl ? <img src={u.avatarUrl} alt="" /> : u.name.slice(0,1)}</div>
                    <div className="m-grow">
                      <div className="m-title"><strong>{u.name}</strong>{position.map(p => <span className="m-accent" key={p}>{p}</span>)}</div>
                      <div className="m-meta">{identity} · {u.groupName || '未分组'}{u.exemptAttendance && ' · 免签'}</div>
                      {u.appReachable === 'out_of_scope' && <div className="m-warn">不在应用可用范围</div>}
                    </div>
                    <span className="m-code">{desk ? (desk.displayCode || desk.code) : u.campusDay ? '校内日班' : '未绑工位'}{u.workstations.length > 1 && ` +${u.workstations.length-1}`}</span>
                    <ChevronDown className="m-chevron" size={16} aria-hidden="true" />
                  </summary>
                  <div className="m-detail">
                    {u.employeeNo && <div>工号　{u.employeeNo}</div>}
                    {u.departmentPath && u.departmentPath !== identity && <div>部门　{u.departmentPath}</div>}
                    {u.advisorName && <div>导师　{u.advisorName}</div>}
                    {u.researchGroup && <div>课题组　{u.researchGroup}</div>}
                    {u.workstations.map(w => <div key={w.workstationId}>{w.isPrimary ? '主工位' : '工位'}　{w.locationName} · <SeatMapLink boot={boot} locationId={w.locationId} focusDeskId={w.workstationId}>{w.displayCode || w.code}</SeatMapLink>{w.seatType === 'shared' ? '（共享）' : ''}</div>)}
                    <div>{position.length ? position.join(' · ') : '普通成员'} · {u.coursesCount} 节课</div>
                    <div className="m-controls">
                      <button type="button" className="ud-btn" onClick={() => openEditUser(u)}><Edit3 size={15}/>档案与工位</button>
                      {isOrgAdmin && !u.isBootstrapAdmin && u.id !== boot.session.userId &&
                        <button type="button" className="m-link m-warn" aria-label={`移除 ${u.name}`} onClick={() => handleRemoveUser(u)}>移除成员</button>}
                    </div>
                  </div>
                </details>
              </div>;
            })}
            {!loading && listing.more(filteredUsers.length)}
          </div> : (
          <div className="ud-table-wrap">
            <table className="ud-table member-directory">
              <thead>
                <tr>
                  {isOrgAdmin && (
                    <th style={{ width: 38 }}>
                      <input
                        type="checkbox"
                        aria-label="全选当前列表成员"
                        checked={filteredUsers.length > 0 && filteredUsers.every(u => selectedUserIds.includes(u.id))}
                        onChange={e => {
                          if (e.target.checked) {
                            setSelectedUserIds([...new Set([...selectedUserIds, ...filteredUsers.map(u => u.id)])]);
                          } else {
                            const visibleSet = new Set(filteredUsers.map(u => u.id));
                            setSelectedUserIds(prev => prev.filter(id => !visibleSet.has(id)));
                          }
                        }}
                        style={{ width: 15, height: 15, accentColor: 'var(--lark-blue)', cursor: 'pointer' }}
                      />
                    </th>
                  )}
                  <th>成员 / 飞书部门</th>
                  <th>工号 / 身份</th>
                  <th>导师 / 课题组</th>
                  <th>绑定工位（{labels.site} · 座位）</th>
                  <th>分组 / 角色</th>
                  <th>状态</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {loading ? (
                  <tr><td colSpan={isOrgAdmin ? 8 : 7} style={{ textAlign: 'center', padding: 36, color: 'var(--ink-secondary)' }}>加载中…</td></tr>
                ) : loadError ? (
                  <tr><td colSpan={isOrgAdmin ? 8 : 7} style={{ textAlign: 'center', padding: 36, color: 'var(--red-ink)' }}>{loadError} <button type="button" className="ud-btn sm" style={{ marginLeft: 8 }} onClick={loadAll}>重试</button></td></tr>
                ) : filteredUsers.length === 0 ? (
                  <tr><td colSpan={isOrgAdmin ? 8 : 7} style={{ textAlign: 'center', padding: 36, color: 'var(--ink-secondary)' }}>暂无匹配成员</td></tr>
                ) : filteredUsers.map(u => (
                  <tr className="directory-row" key={u.id} style={selectedUserIds.includes(u.id) ? { background: 'var(--lark-blue-bg)' } : undefined}>
                    {isOrgAdmin && (
                      <td className="member-choose">
                        <input
                          type="checkbox"
                          aria-label={`选择 ${u.name}`}
                          checked={selectedUserIds.includes(u.id)}
                          onChange={e => setSelectedUserIds(prev =>
                            e.target.checked ? [...prev, u.id] : prev.filter(id => id !== u.id),
                          )}
                          style={{ width: 15, height: 15, accentColor: 'var(--lark-blue)', cursor: 'pointer' }}
                        />
                      </td>
                    )}
                    <td className="member-name" style={{ minWidth: 165 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                        <div className="lark-avatar sm">
                          {u.avatarUrl ? <img src={u.avatarUrl} alt="" /> : u.name.slice(0, 1)}
                        </div>
                        <div style={{ minWidth: 0 }}>
                          <div style={{ fontWeight: 600, whiteSpace: 'nowrap' }}>{u.name}</div>
                          <div style={{ fontSize: 11, color: 'var(--ink-secondary)', whiteSpace: 'nowrap' }}>{u.departmentPath || '—'}</div>
                        </div>
                      </div>
                    </td>
                    <td className="member-number">
                      <div className="tabular" style={{ fontSize: 12, fontWeight: 500 }}>{u.employeeNo || <span style={{ color: 'var(--ink-tertiary)' }}>—</span>}</div>
                      <span className="ud-tag gray" style={{ marginTop: 3 }}>{boot.memberTypeLabels[u.memberType] || u.memberType}</span>
                    </td>
                    <td className="member-research">
                      <div style={{ fontSize: 12 }}>{u.advisorName ? `导师：${u.advisorName}` : '—'}</div>
                      <div style={{ fontSize: 11, color: 'var(--ink-secondary)' }}>{u.researchGroup || '未填课题组'}</div>
                    </td>
                    <td className="member-seat">
                      {u.workstations.length === 0 ? (
                        <span style={{ fontSize: 12, color: 'var(--ink-tertiary)' }}>{u.campusDay ? '校内日班' : '未绑定工位'}</span>
                      ) : (
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                          {u.workstations.map(w => (
                            <span key={w.workstationId} className={`ud-tag ${w.seatType === 'shared' ? 'purple' : w.isPrimary ? 'blue' : 'gray'}`}>
                              <SeatMapLink boot={boot} locationId={w.locationId} focusDeskId={w.workstationId}>{w.displayCode || w.code}</SeatMapLink>
                              {w.isPrimary ? '（主）' : ''}
                            </span>
                          ))}
                        </div>
                      )}
                    </td>
                    <td className="member-group">
                      <div style={{ fontSize: 12, fontWeight: 500 }}>
                        {u.groupName || <span className="ud-tag amber">未分组</span>}
                      </div>
                      <div style={{ fontSize: 11, color: 'var(--ink-secondary)', marginTop: u.groupName ? 0 : 2 }}>
                        {ROLE_LABELS[u.role]}
                        {(u.managedLocationIds?.length || 0) > 0 && (
                          <span className="ud-tag teal" style={{ marginLeft: 5, fontSize: 10 }}>{labels.site}管理员</span>
                        )}
                      </div>
                    </td>
                    <td className="member-status">
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 4, alignItems: 'flex-start' }}>
                        {u.exemptAttendance && <span className="ud-tag purple">免签</span>}
                        {u.appReachable === 'out_of_scope' && (
                          <span className="ud-tag red" title="请在飞书开放平台将该成员加入应用可用范围">飞书不可达(230013)</span>
                        )}
                        {!u.exemptAttendance && u.appReachable !== 'out_of_scope' && (
                          <span className="ud-tag green">正常 · {u.coursesCount}节课</span>
                        )}
                      </div>
                    </td>
                    <td className="member-actions">
                      <div style={{ display: 'flex', gap: 4 }}>
                        <button className="ud-btn text sm" onClick={() => openEditUser(u)}>
                          <Edit3 size={13} />档案与工位
                        </button>
                        {isOrgAdmin && !u.isBootstrapAdmin && u.id !== boot.session.userId && (
                          <button className="ud-btn text sm" style={{ color: 'var(--red-ink)' }} aria-label={`移除 ${u.name}`} onClick={() => handleRemoveUser(u)}>
                            <Trash2 size={13} />
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          )}
        </div>
      ) : (
        <div className="ud-card">
          <div className="ud-toolbar">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Users size={16} color="var(--lark-blue)" />
              <strong>管理分组列表</strong>
            </div>
            <button className="ud-btn sm primary" style={{ marginLeft: 'auto' }} onClick={() => openEditGroup()}>
              <Plus size={14} />新建分组
            </button>
          </div>
          {mobile ? <div className="m-list">
            {!groups.length && <p className="m-empty">暂无分组</p>}
            {groups.map(g => <div className="m-member" key={g.id}>
              <details>
                <summary>
                  <div className="m-grow">
                    <div className="m-title"><strong>{g.name}</strong><span className="m-meta">{g.memberCount} 人</span></div>
                    <div className="m-meta">负责人　{g.admins.map((a: any) => a.name).join('、') || '组织管理员'}</div>
                  </div>
                  <ChevronDown className="m-chevron" size={16}/>
                </summary>
                <div className="m-detail">
                  {g.description && <span>{g.description}</span>}
                  <span>{g.classExemptMode === 'any_overlap' ? '上课中自动免签' : g.classExemptMode === 'full_overlap' ? '半天两节都有课才免签' : '仅作工位释放参考'}</span>
                  <span>常规班抽查　{g.spotCheckProb ? `${g.spotCheckProb}% · 限 ${g.spotCheckWindowMin || 15} 分钟` : '已关闭'}</span>
                  {!boot.session.previewing && <button className="ud-btn" onClick={() => openEditGroup(g)}>编辑分组</button>}
                </div>
              </details>
            </div>)}
          </div> : (
          <div className="ud-table-wrap">
            <table className="ud-table">
              <thead>
                <tr>
                  <th>分组名称</th>
                  <th>成员人数</th>
                  <th>分组负责人</th>
                  <th>上课中自动免签策略</th>
                  <th>常规班随机抽查</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {groups.map(g => (
                  <tr key={g.id}>
                    <td>
                      <strong>{g.name}</strong>
                      {g.description && <div style={{ fontSize: 12, color: 'var(--ink-secondary)' }}>{g.description}</div>}
                    </td>
                    <td className="tabular">{g.memberCount} 人</td>
                    <td>{g.admins.map((a: any) => a.name).join('、') || '组织管理员'}</td>
                    <td>
                      <span className="ud-tag teal">
                        {g.classExemptMode === 'any_overlap' ? '上课中自动免签' : g.classExemptMode === 'full_overlap' ? '半天两节都有课才免签' : '仅作工位释放参考'}
                      </span>
                    </td>
                    <td>
                      {Number(g.spotCheckProb || 0) > 0 ? (
                        <span className="ud-tag blue tabular">{g.spotCheckProb}% · 限{g.spotCheckWindowMin || 15}分</span>
                      ) : (
                        <span className="ud-tag gray">已关闭</span>
                      )}
                    </td>
                    <td>
                      <button className="ud-btn text sm" onClick={() => openEditGroup(g)}>编辑</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          )}
        </div>
      )}

      {/* Edit User Profile & Workstations Drawer */}
      <Drawer
        open={Boolean(editingUser)}
        title={editingUser ? `成员档案 · ${editingUser.name}` : ''}
        subtitle="飞书同步字段（姓名/头像/部门/工号）自动更新；以下本地扩展信息同步时永不覆盖"
        onClose={() => setEditingUser(null)}
        footer={
          <>
            <button type="button" className="ud-btn" onClick={() => setEditingUser(null)}>取消</button>
            <button type="submit" form="user-edit-form" className="ud-btn primary" disabled={saving}>
              {saving ? '保存中…' : '保存档案与工位'}
            </button>
          </>
        }
      >
        {editingUser && (
          <form id="user-edit-form" onSubmit={handleSaveUser}>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
              <div className="ud-field">
                <label className="ud-field-label">工号 / 学号（飞书同步优先）</label>
                <input className="ud-input" value={form.employeeNo} onChange={e => setForm({ ...form, employeeNo: e.target.value })} placeholder="飞书开通工号权限后自动同步" />
              </div>
              <div className="ud-field">
                <label className="ud-field-label">身份类型</label>
                <select
                  className="ud-select"
                  disabled={!isOrgAdmin && form.memberType === 'teacher'}
                  value={form.memberType}
                  onChange={e => {
                    const nextType = e.target.value;
                    setForm({
                      ...form,
                      memberType: nextType,
                      ...(nextType === 'teacher' && isOrgAdmin ? { role: 'org_admin' } : {}),
                    });
                  }}
                >
                  {Object.entries(boot.memberTypeLabels).map(([k, l]) => <option key={k} value={k} disabled={k === 'teacher' && !isOrgAdmin}>{l}</option>)}
                </select>
              </div>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
              <div className="ud-field">
                <label className="ud-field-label">指导教师</label>
                <select
                  className="ud-select"
                  value={form.advisorId}
                  onChange={e => {
                    const tid = e.target.value;
                    const tName = teachers.find(t => t.id === tid)?.name || '';
                    setForm({ ...form, advisorId: tid, advisorName: tName || form.advisorName });
                  }}
                >
                  <option value="">手动填写 / 无</option>
                  {teachers.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
                </select>
              </div>
              <div className="ud-field">
                <label className="ud-field-label">指导教师姓名（补充）</label>
                <input className="ud-input" value={form.advisorName} onChange={e => setForm({ ...form, advisorName: e.target.value })} placeholder="如：张怀文" />
              </div>
            </div>

            <div className="ud-field">
              <label className="ud-field-label">课题组归属</label>
              <input className="ud-input" value={form.researchGroup} onChange={e => setForm({ ...form, researchGroup: e.target.value })} placeholder="例如：大数据智能课题组 / 政务数据组" />
            </div>

            {isOrgAdmin && (
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                <div className="ud-field">
                  <label className="ud-field-label">所属分组</label>
                  <select className="ud-select" value={form.groupId} onChange={e => setForm({ ...form, groupId: e.target.value })}>
                    <option value="">未分配分组</option>
                    {groups.map(g => <option key={g.id} value={g.id}>{g.name}</option>)}
                  </select>
                </div>
                <div className="ud-field">
                  <label className="ud-field-label">系统角色</label>
                  <select className="ud-select" value={form.role} disabled={editingUser.isBootstrapAdmin || form.memberType === 'teacher'} onChange={e => setForm({ ...form, role: e.target.value })}>
                    <option value="user">普通成员</option>
                    <option value="group_admin">分组负责人</option>
                    <option value="org_admin">教师 / 组织管理员</option>
                  </select>
                  {form.memberType === 'teacher' && (
                    <span className="ud-field-hint">教师身份与组织管理员权限合一，自动免签并可审批课表。</span>
                  )}
                </div>
              </div>
            )}

            {isOrgAdmin && form.role === 'group_admin' && (
              <div className="ud-field">
                <label className="ud-field-label">负责管理的分组</label>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                  {groups.map(g => (
                    <label key={g.id} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, padding: '5px 10px', border: '1px solid var(--border-card)', borderRadius: 6, fontSize: 12 }}>
                      <input
                        type="checkbox"
                        checked={form.managedGroupIds.includes(g.id)}
                        onChange={e => setForm({
                          ...form,
                          managedGroupIds: e.target.checked
                            ? [...form.managedGroupIds, g.id]
                            : form.managedGroupIds.filter((id: string) => id !== g.id),
                        })}
                      />
                      {g.name}
                    </label>
                  ))}
                </div>
              </div>
            )}

            {isOrgAdmin && (form.role === 'group_admin' || (form.role === 'user' && (form.managedLocationIds || []).length > 0)) && locations.length > 0 && (
              <div className="ud-field">
                <label className="ud-field-label">负责管理的{labels.site}（{labels.site}管理员，可独立授权或叠加在小组管理员上）</label>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                  {locations.map(l => (
                    <label key={l.id} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, padding: '5px 10px', border: '1px solid var(--border-card)', borderRadius: 6, fontSize: 12 }}>
                      <input
                        type="checkbox"
                        checked={(form.managedLocationIds || []).includes(l.id)}
                        onChange={e => setForm({
                          ...form,
                          managedLocationIds: e.target.checked
                            ? [...(form.managedLocationIds || []), l.id]
                            : (form.managedLocationIds || []).filter((id: string) => id !== l.id),
                        })}
                      />
                      {l.shortName || l.name}
                    </label>
                  ))}
                </div>
              </div>
            )}

            {/* Exempt Attendance Toggle */}
            <div style={{ padding: 12, borderRadius: 8, background: 'var(--bg-sidebar)', border: '1px solid var(--border-subtle)', marginBottom: 14 }}>
              {editingUser.autoExempt && (
                <div style={{ fontSize: 12, color: 'var(--purple-ink)', marginBottom: 8 }}>
                  当前因教师/管理员身份自动免签；若调整为其他身份，以下个人免签开关将决定是否需要签到。
                </div>
              )}
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 500, cursor: 'pointer' }}>
                <input type="checkbox" checked={form.exemptAttendance} onChange={e => setForm({ ...form, exemptAttendance: e.target.checked })} />
                <span>个人单独设为免签（不计未签到、不发签到提醒）</span>
              </label>
              {form.exemptAttendance && (
                <input
                  className="ud-input"
                  style={{ marginTop: 8 }}
                  placeholder="免签原因（如：课题组负责人 / 长期外派）"
                  value={form.exemptReason}
                  onChange={e => setForm({ ...form, exemptReason: e.target.value })}
                />
              )}
            </div>

            {/* Multi-base Workstations Binding */}
            <div className="ud-field">
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <label className="ud-field-label">绑定工位（支持多{labels.site}与共享工位）</label>
                {editingUser.campusDay && <div className="day-hint">工位图保存后立即更新。校内日班从次日起按主工位考勤，移除全部工位后次日恢复区域签到。</div>}
                <button
                  type="button"
                  className="ud-btn text sm"
                  onClick={() => setWsDraft([...wsDraft, { workstationId: '', locationId: locations[0]?.id || '', buildingRoom: '', code: '', isPrimary: wsDraft.length === 0 }])}
                >
                  <Plus size={13} />添加一个工位
                </button>
              </div>
              {wsDraft.length === 0 ? (
                <div style={{ padding: 12, borderRadius: 6, border: '1px dashed var(--border-card)', fontSize: 12, color: 'var(--ink-secondary)', textAlign: 'center' }}>
                  <SeatMapLink boot={boot} locations={locations} className="ud-btn sm" onPick={desk => chooseDesk(0, desk.id)}/>
                </div>
              ) : (
                <div style={{ display: 'grid', gap: 8 }}>
                  {wsDraft.map((item, idx) => (
                    <div key={idx} style={{ padding: 10, borderRadius: 8, border: '1px solid var(--border-card)', background: 'var(--bg-surface)', display: 'grid', gap: 8 }}>
                      <SeatMapLink boot={boot} locations={locations} startRoomId={item.locationId} focusDeskId={item.workstationId}
                        className="ud-btn sm" onPick={desk => chooseDesk(idx, desk.id)}/>
                      <div className="seat-binding">
                        <select
                          aria-label={`已选工位 ${idx + 1}`} className="ud-select"
                          value={item.workstationId}
                          onChange={e => chooseDesk(idx,e.target.value)}
                        >
                          <option value="">选择已有工位，或下方新建编号…</option>
                          {allDesks.map(d => (
                            <option key={d.id} value={d.id}>
                              [{d.displayCode || d.code}] {d.seatType === 'shared' ? '共享' : d.seatType === 'flexible' ? '临时' : '固定'} · {d.locationShortName} {d.buildingRoom}
                            </option>
                          ))}
                        </select>
                        <button
                          type="button"
                          aria-label="移除此工位"
                          className="ud-btn ghost sm"
                          style={{ color: 'var(--red-ink)' }}
                          onClick={() => {
                            const next = wsDraft.filter((_, i) => i !== idx);
                            if (next.length > 0 && !next.some(w => w.isPrimary)) {
                              next[0] = { ...next[0], isPrimary: true };
                            }
                            setWsDraft(next);
                          }}
                        >
                          <Trash2 size={14} />
                        </button>
                      </div>

                      {!item.workstationId && (isOrgAdmin || (boot.session.managedLocationIds?.length || 0) > 0) && (
                        <div style={{ display: 'grid', gridTemplateColumns: '1.2fr 1fr 0.8fr', gap: 6 }}>
                          <select
                            className="ud-select"
                            value={item.locationId}
                            onChange={e => setWsDraft(prev => prev.map((w, i) => i === idx ? { ...w, locationId: e.target.value } : w))}
                          >
                            {locations
                              .filter(l => isOrgAdmin || boot.session.managedLocationIds?.includes(l.id))
                              .map(l => <option key={l.id} value={l.id}>{l.shortName}</option>)}
                          </select>
                          <input
                            className="ud-input"
                            placeholder="房间/楼层"
                            value={item.buildingRoom}
                            onChange={e => setWsDraft(prev => prev.map((w, i) => i === idx ? { ...w, buildingRoom: e.target.value } : w))}
                          />
                          <input
                            className="ud-input"
                            placeholder="工位号如 F2"
                            value={item.code}
                            onChange={e => setWsDraft(prev => prev.map((w, i) => i === idx ? { ...w, code: e.target.value } : w))}
                          />
                        </div>
                      )}

                      <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--ink-secondary)' }}>
                        <input
                          type="radio"
                          name="primaryWs"
                          checked={item.isPrimary}
                          onChange={() => setWsDraft(wsDraft.map((w, i) => ({ ...w, isPrimary: i === idx })))}
                        />
                        设为主工位（排班「跟随主工位」时默认以此{labels.site}签到签退）
                      </label>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="ud-field">
              <label className="ud-field-label">备注</label>
              <textarea className="ud-textarea" value={form.notes} onChange={e => setForm({ ...form, notes: e.target.value })} placeholder="其他说明" />
            </div>
          </form>
        )}
      </Drawer>

      {/* Feishu Directory Import Drawer */}
      <Drawer
        open={importOpen}
        title="从飞书组织导入成员"
        subtitle="按部门架构勾选整个部门或个人；可先导入，再在列表中批量分配分组"
        onClose={() => setImportOpen(false)}
        footer={
          <>
            <button type="button" className="ud-btn" onClick={() => setImportOpen(false)}>取消</button>
            <button type="button" className="ud-btn primary" disabled={saving || !selectedOpenIds.length} onClick={submitImport}>
              导入所选（{selectedOpenIds.length} 人）
            </button>
          </>
        }
      >
        <div className="ud-field">
          <label className="ud-field-label">{isOrgAdmin ? '导入后分配分组（可选）' : '导入至分组'}</label>
          <select className="ud-select" value={importGroup} onChange={e => setImportGroup(e.target.value)}>
            {isOrgAdmin && <option value="">暂不分配分组（先导入，稍后批量分配）</option>}
            {groups.map(g => <option key={g.id} value={g.id}>{g.name}</option>)}
          </select>
        </div>

        {dirError ? (
          <div style={{ padding: 30, textAlign: 'center', color: 'var(--red-ink)', display: 'grid', gap: 10, justifyItems: 'center' }}>
            <span>{dirError}</span>
            <button type="button" className="ud-btn sm" onClick={openImport}>重新读取</button>
          </div>
        ) : !directory ? (
          <div style={{ padding: 30, textAlign: 'center', color: 'var(--ink-secondary)' }}>正在读取飞书组织架构…</div>
        ) : (
          <OrgTreePicker
            departments={directory.departments || []}
            users={directory.users || []}
            selectedOpenIds={selectedOpenIds}
            onChange={setSelectedOpenIds}
          />
        )}
      </Drawer>

      {/* Group Create / Edit Drawer */}
      <Drawer
        open={Boolean(groupDrawer)}
        title={groupDrawer?.isNew ? '新建管理分组' : `编辑分组 · ${groupDrawer?.name}`}
        onClose={() => setGroupDrawer(null)}
        footer={
          <>
            <button type="button" className="ud-btn" onClick={() => setGroupDrawer(null)}>取消</button>
            <button type="submit" form="group-form" className="ud-btn primary" disabled={saving}>保存分组</button>
          </>
        }
      >
        <form id="group-form" onSubmit={handleSaveGroup}>
          <div className="ud-field">
            <label className="ud-field-label">分组名称 *</label>
            <input className="ud-input" value={gName} onChange={e => setGName(e.target.value)} required placeholder="例如：大数据智能课题组" />
          </div>
          <div className="ud-field">
            <label className="ud-field-label">说明</label>
            <input className="ud-input" value={gDesc} onChange={e => setGDesc(e.target.value)} placeholder="简短描述适用成员范围" />
          </div>
          <div className="ud-field">
            <label className="ud-field-label">学生上课中自动免签策略</label>
            <select className="ud-select" value={gClassMode} onChange={e => setGClassMode(e.target.value)}>
              <option value="any_overlap">有课即标为「上课中」自动免签（推荐）</option>
              <option value="full_overlap">半天两节大课都有课才免签</option>
              <option value="none">课表仅用于共享工位释放，不免签</option>
            </select>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            <div className="ud-field">
              <label className="ud-field-label">随机在位抽查概率（%）</label>
              <input
                type="number"
                min={0}
                max={100}
                className="ud-input tabular"
                value={gSpotProb}
                onChange={e => setGSpotProb(Number(e.target.value))}
                placeholder="0 为关闭，建议 20-50"
              />
              <span className="ud-field-hint">设置为 0% 可关闭常规排班抽查。校内日班按排班规则中的概率单独抽查。</span>
            </div>
            <div className="ud-field">
              <label className="ud-field-label">抽查响应窗口（分钟）</label>
              <input
                type="number"
                min={5}
                max={60}
                className="ud-input tabular"
                value={gSpotWindow}
                onChange={e => setGSpotWindow(Number(e.target.value))}
              />
              <span className="ud-field-hint">收到抽查后需在此时间内点定位确认</span>
            </div>
          </div>
          <div className="ud-field">
            <label className="ud-field-label">分组负责人</label>
            <div style={{ maxHeight: 200, overflowY: 'auto', border: '1px solid var(--border-card)', borderRadius: 6, padding: 6, display: 'grid', gap: 4 }}>
              {allUsers.map(u => (
                <label key={u.id} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '5px 8px', cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={gAdmins.includes(u.id)}
                    onChange={e => setGAdmins(prev => e.target.checked ? [...prev, u.id] : prev.filter(id => id !== u.id))}
                  />
                  <span>{u.name}</span>
                  <span style={{ fontSize: 11, color: 'var(--ink-secondary)', marginLeft: 'auto' }}>{u.departmentPath}</span>
                </label>
              ))}
            </div>
          </div>
        </form>
      </Drawer>
    </div>
  );
}
