import React, { useEffect, useMemo, useState } from 'react';
import { MapPin, Plus, Edit3, Trash2, ShieldCheck, Armchair, LayoutGrid, Users, Search, Gem } from 'lucide-react';
import { api } from '../api/client';
import type { BootstrapData, LocationItem } from '../types';
import { Drawer } from '../components/Drawer';
import { AmapPicker } from '../components/AmapPicker';
import { BaseWorkstationConfig } from '../components/BaseWorkstationConfig';

interface Props {
  boot: BootstrapData;
  onToast: (msg: string, type?: 'info' | 'success' | 'error') => void;
}

export function LocationsPage({ boot, onToast }: Props) {
  const isOrgAdmin = boot.session.role === 'org_admin';
  const [locations, setLocations] = useState<LocationItem[]>([]);
  const [allUsers, setAllUsers] = useState<Array<{ id: string; name: string; departmentPath?: string; role?: string }>>([]);
  const [loading, setLoading] = useState(true);
  const [drawerItem, setDrawerItem] = useState<any>(null);
  const [configLocation, setConfigLocation] = useState<LocationItem | null>(null);
  const [saving, setSaving] = useState(false);

  const [name, setName] = useState('');
  const [shortName, setShortName] = useState('');
  const [seatPrefix, setSeatPrefix] = useState('');
  const [address, setAddress] = useState('');
  const [latitude, setLatitude] = useState<number | ''>('');
  const [longitude, setLongitude] = useState<number | ''>('');
  const [radius, setRadius] = useState(200);
  const [indoorTolerant, setIndoorTolerant] = useState(true);
  const [color, setColor] = useState('#3370ff');
  const [eggUnitRmb, setEggUnitRmb] = useState(50);
  const [allowedIps, setAllowedIps] = useState('');
  const [adminIds, setAdminIds] = useState<string[]>([]);
  const [adminSearch, setAdminSearch] = useState('');

  const load = async () => {
    setLoading(true);
    try {
      const [locRes, uRes] = await Promise.all([
        api<{ locations: LocationItem[] }>('/api/locations'),
        isOrgAdmin ? api<{ users: Array<{ id: string; name: string; departmentPath?: string }> }>('/api/users?scope=assignable') : Promise.resolve({ users: [] }),
      ]);
      setLocations(locRes.locations);
      setAllUsers(uRes.users || []);
    } catch (e: any) {
      onToast(e.message || '加载地点失败', 'error');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { load(); }, []);

  const visibleLocations = useMemo(
    () => (isOrgAdmin ? locations : locations.filter(l => l.canManage)),
    [locations, isOrgAdmin],
  );

  const filteredAdminUsers = useMemo(() => {
    const candidates = allUsers.filter(u => u.role === 'group_admin');
    const q = adminSearch.trim().toLowerCase();
    if (!q) return candidates;
    return candidates.filter(u => `${u.name} ${u.departmentPath || ''}`.toLowerCase().includes(q));
  }, [allUsers, adminSearch]);

  const openEdit = (loc?: LocationItem) => {
    setDrawerItem(loc || { isNew: true });
    setName(loc?.name || '');
    setShortName(loc?.shortName || '');
    setSeatPrefix(loc?.seatPrefix || '');
    setAddress(loc?.address || '');
    setLatitude(loc ? loc.latitude : '');
    setLongitude(loc ? loc.longitude : '');
    setRadius(loc?.radius ?? 200);
    setIndoorTolerant(loc ? loc.indoorTolerant : true);
    setColor(loc?.color || '#3370ff');
    setEggUnitRmb(loc?.eggUnitRmb ?? 50);
    setAllowedIps(loc?.allowedIps || '');
    setAdminIds(loc?.adminIds || []);
    setAdminSearch('');
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (latitude === '' || longitude === '') return onToast('请在地图上选点或填写经纬度坐标', 'error');
    setSaving(true);
    try {
      const payload: any = {
        name, shortName, seatPrefix, address,
        latitude: Number(latitude),
        longitude: Number(longitude),
        radius: Number(radius),
        coordinateSystem: 'gcj02',
        indoorTolerant,
        color,
        allowedIps,
      };
      if (isOrgAdmin) {
        payload.adminIds = adminIds;
        payload.eggUnitRmb = Number(eggUnitRmb);
      }
      if (drawerItem?.isNew) {
        await api('/api/locations', payload, 'POST');
        onToast('工作基地已添加', 'success');
      } else {
        await api(`/api/locations/${encodeURIComponent(drawerItem.id)}`, payload, 'PATCH');
        onToast('工作基地已更新', 'success');
      }
      setDrawerItem(null);
      await load();
    } catch (err: any) {
      onToast(err.message, 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (loc: LocationItem) => {
    if (!confirm(`确定移除工作基地「${loc.name}」吗？历史签到签退记录会保留。`)) return;
    try {
      await api(`/api/locations/${encodeURIComponent(loc.id)}`, {}, 'DELETE');
      onToast('已删除工作基地', 'success');
      await load();
    } catch (err: any) {
      onToast(err.message, 'error');
    }
  };

  if (configLocation) {
    const freshLoc = locations.find(l => l.id === configLocation.id) || configLocation;
    return (
      <BaseWorkstationConfig
        boot={boot}
        location={freshLoc}
        onBack={() => setConfigLocation(null)}
        onChanged={load}
        onToast={onToast}
      />
    );
  }

  return (
    <div>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap', marginBottom: 14 }}>
        <p style={{ fontSize: 13, color: 'var(--ink-secondary)' }}>
          配置各工作基地定位与工位前缀；保存后点击基地卡片上的「配置工位与排布」即可建工位并摆放房间平面图。
        </p>
        {isOrgAdmin && (
          <button className="ud-btn primary" onClick={() => openEdit()}>
            <Plus size={14} />新增基地 / 地点
          </button>
        )}
      </div>

      {loading ? (
        <div className="ud-card"><div className="ud-card-body" style={{ textAlign: 'center', padding: 40, color: 'var(--ink-secondary)' }}>加载中…</div></div>
      ) : visibleLocations.length === 0 ? (
        <div className="ud-card"><div className="ud-card-body" style={{ textAlign: 'center', padding: 48, color: 'var(--ink-secondary)' }}>{isOrgAdmin ? '尚未添加工作基地，请先点击右上角新增。' : '暂无负责管理的工作基地。'}</div></div>
      ) : (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(310px, 1fr))', gap: 14 }}>
          {visibleLocations.map(loc => (
            <div key={loc.id} className="ud-card" style={{ display: 'flex', flexDirection: 'column' }}>
              <div className="ud-card-head">
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                  <span style={{ width: 10, height: 10, borderRadius: 3, background: loc.color, flexShrink: 0 }} />
                  <h3 style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{loc.name}</h3>
                </div>
                <span className="ud-tag gray">{loc.shortName}</span>
              </div>
              <div className="ud-card-body" style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 10 }}>
                <div style={{ fontSize: 13, color: 'var(--ink-secondary)', display: 'flex', gap: 6 }}>
                  <MapPin size={15} style={{ flexShrink: 0, marginTop: 2 }} />
                  <span>{loc.address || '未填写详细地址'}</span>
                </div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                  {loc.seatPrefix && <span className="ud-tag purple">前缀 {loc.seatPrefix}</span>}
                  <span className="ud-tag purple tabular"><Gem size={11} />满8h得 {loc.eggUnitRmb ?? 50} 灵石</span>
                  <span className="ud-tag blue tabular">围栏半径 {loc.radius} 米</span>
                  <span className={`ud-tag ${loc.indoorTolerant ? 'green' : 'gray'}`}>
                    <ShieldCheck size={12} />{loc.indoorTolerant ? '室内 GPS 宽容' : '严格围栏'}
                  </span>
                  <span className="ud-tag gray">
                    <Armchair size={12} />{loc.workstationCount} 个工位
                  </span>
                </div>
                {loc.admins && loc.admins.length > 0 && (
                  <div style={{ fontSize: 12, color: 'var(--ink-secondary)', display: 'flex', alignItems: 'center', gap: 5 }}>
                    <Users size={13} />
                    <span>基地管理员：{loc.admins.map(a => a.name).join('、')}</span>
                  </div>
                )}
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 'auto', paddingTop: 8, borderTop: '1px solid var(--border-subtle)' }}>
                  <button className="ud-btn sm primary" onClick={() => setConfigLocation(loc)}>
                    <LayoutGrid size={13} />配置工位与排布
                  </button>
                  <button className="ud-btn text sm" onClick={() => openEdit(loc)}><Edit3 size={13} />编辑</button>
                  {isOrgAdmin && (
                    <button className="ud-btn text sm" style={{ color: 'var(--red-ink)', marginLeft: 'auto' }} onClick={() => handleDelete(loc)}><Trash2 size={13} />删除</button>
                  )}
                </div>
              </div>
            </div>
          ))}
        </div>
      )}

      <Drawer
        open={Boolean(drawerItem)}
        title={drawerItem?.isNew ? '新增工作基地' : `编辑基地 · ${drawerItem?.name}`}
        onClose={() => setDrawerItem(null)}
        footer={
          <>
            <button type="button" className="ud-btn" onClick={() => setDrawerItem(null)}>取消</button>
            <button type="submit" form="loc-form" className="ud-btn primary" disabled={saving}>保存地点</button>
          </>
        }
      >
        <form id="loc-form" onSubmit={handleSave}>
          <AmapPicker
            mode={boot.mode}
            mapConfigured={boot.integration.mapConfigured}
            latitude={latitude}
            longitude={longitude}
            radius={radius}
            onSelect={patch => {
              setLatitude(patch.latitude);
              setLongitude(patch.longitude);
              if (patch.name && !name) setName(patch.name);
              if (patch.address && !address) setAddress(patch.address);
            }}
          />

          <div style={{ display: 'grid', gridTemplateColumns: '1.3fr 1fr 0.8fr', gap: 10 }}>
            <div className="ud-field">
              <label className="ud-field-label">基地全称 *</label>
              <input className="ud-input" value={name} onChange={e => setName(e.target.value)} required placeholder="如：内蒙古大学北校区计算机学院" />
            </div>
            <div className="ud-field">
              <label className="ud-field-label">看板简称</label>
              <input className="ud-input" value={shortName} onChange={e => setShortName(e.target.value)} placeholder="如：计算机学院" />
            </div>
            <div className="ud-field">
              <label className="ud-field-label">工位前缀</label>
              <input className="ud-input" value={seatPrefix} onChange={e => setSeatPrefix(e.target.value.toUpperCase())} placeholder="如 IMU / JJ / BD" maxLength={12} />
            </div>
          </div>

          <div className="ud-field">
            <label className="ud-field-label">详细地址</label>
            <input className="ud-input" value={address} onChange={e => setAddress(e.target.value)} placeholder="街道门牌或楼栋说明" />
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            <div className="ud-field">
              <label className="ud-field-label">纬度（GCJ-02）*</label>
              <input type="number" step="0.000001" className="ud-input tabular" value={latitude} onChange={e => setLatitude(e.target.value === '' ? '' : Number(e.target.value))} required />
            </div>
            <div className="ud-field">
              <label className="ud-field-label">经度（GCJ-02）*</label>
              <input type="number" step="0.000001" className="ud-input tabular" value={longitude} onChange={e => setLongitude(e.target.value === '' ? '' : Number(e.target.value))} required />
            </div>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: isOrgAdmin ? '1fr 1fr 0.8fr' : '1fr 1fr', gap: 10 }}>
            <div className="ud-field">
              <label className="ud-field-label">有效围栏半径（米）*</label>
              <input type="number" min={10} max={5000} className="ud-input tabular" value={radius} onChange={e => setRadius(Number(e.target.value))} required />
            </div>
            {isOrgAdmin && (
              <div className="ud-field">
                <label className="ud-field-label">满 8h 灵石上限（灵石/天）</label>
                <input type="number" min={0} max={1000} step="1" className="ud-input tabular" value={eggUnitRmb} onChange={e => setEggUnitRmb(Number(e.target.value))} required />
                <span className="ud-field-hint">不同基地按此上限发放灵石，如内大设 50、纪委设 100</span>
              </div>
            )}
            <div className="ud-field">
              <label className="ud-field-label">标识颜色</label>
              <input type="color" className="ud-input" style={{ height: 36, padding: 3 }} value={color} onChange={e => setColor(e.target.value)} />
            </div>
          </div>

          <div className="ud-field">
            <label className="ud-field-label">信任网络出口 IP / 网段（可选，多个用逗号分隔）</label>
            <input
              className="ud-input tabular"
              value={allowedIps}
              onChange={e => setAllowedIps(e.target.value)}
              placeholder="如 202.207.* 或具体出口 IP；留空则系统自动学习常用网段"
            />
            {drawerItem?.observedSubnets?.length > 0 && (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 6, alignItems: 'center' }}>
                <span style={{ fontSize: 11, color: 'var(--ink-secondary)' }}>已观测常见出口：</span>
                {drawerItem.observedSubnets.map((s: any) => (
                  <button
                    key={s.subnet}
                    type="button"
                    className="ud-btn sm"
                    style={{ fontSize: 11, minHeight: 24, padding: '0 8px' }}
                    onClick={() => {
                      const existing = allowedIps.split(/[\s,，;；]+/).filter(Boolean);
                      if (!existing.includes(s.subnet)) {
                        setAllowedIps([...existing, s.subnet].join(', '));
                      }
                    }}
                  >
                    + {s.subnet} ({s.count}次)
                  </button>
                ))}
              </div>
            )}
          </div>

          <div style={{ padding: 12, borderRadius: 8, background: 'var(--bg-sidebar)', border: '1px solid var(--border-subtle)', marginBottom: 14 }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 500, cursor: 'pointer' }}>
              <input type="checkbox" checked={indoorTolerant} onChange={e => setIndoorTolerant(e.target.checked)} />
              <span>开启室内 GPS 宽容模式（推荐）</span>
            </label>
            <p className="ud-field-hint" style={{ marginTop: 4 }}>
              教学楼、实验楼与大数据中心室内 GPS 误差常在 40–150m。开启后放宽误差上限并给予可控距离缓冲，同时记录真实距离与误差供审计。
            </p>
          </div>

          {isOrgAdmin && (
            <div className="ud-field">
              <label className="ud-field-label">基地管理员（从小组管理员中指定，负责该基地与工位排布）</label>
              <div style={{ position: 'relative', marginBottom: 8 }}>
                <Search size={13} style={{ position: 'absolute', left: 10, top: 10, color: 'var(--ink-tertiary)' }} />
                <input
                  type="text"
                  className="ud-input"
                  style={{ paddingLeft: 28 }}
                  placeholder="搜索小组管理员姓名或部门…"
                  value={adminSearch}
                  onChange={e => setAdminSearch(e.target.value)}
                />
              </div>
              <div style={{ maxHeight: 160, overflowY: 'auto', border: '1px solid var(--border-card)', borderRadius: 6, padding: 6, display: 'grid', gap: 4 }}>
                {filteredAdminUsers.length === 0 ? (
                  <div style={{ padding: 12, textAlign: 'center', fontSize: 12, color: 'var(--ink-secondary)' }}>
                    暂无可选小组管理员，请先在「成员与工位」中将成员设为分组负责人
                  </div>
                ) : filteredAdminUsers.map(u => (
                  <label key={u.id} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '5px 8px', borderRadius: 4, cursor: 'pointer', background: adminIds.includes(u.id) ? 'var(--lark-blue-tint)' : 'transparent' }}>
                    <input
                      type="checkbox"
                      checked={adminIds.includes(u.id)}
                      onChange={e => setAdminIds(prev => e.target.checked ? [...prev, u.id] : prev.filter(id => id !== u.id))}
                    />
                    <span style={{ fontWeight: 500, fontSize: 13 }}>{u.name}</span>
                    <span style={{ fontSize: 11, color: 'var(--ink-secondary)', marginLeft: 'auto' }}>{u.departmentPath || ''}</span>
                  </label>
                ))}
              </div>
            </div>
          )}
        </form>
      </Drawer>
    </div>
  );
}
