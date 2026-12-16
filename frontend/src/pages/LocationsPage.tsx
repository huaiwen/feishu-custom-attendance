import { SeatMapLink } from '../components/SeatMap';
import { labelsFor } from '../terms';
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
  const labels = labelsFor(boot);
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
  const [coordinateSystem, setCoordinateSystem] = useState<LocationItem['coordinateSystem']>('gcj02');
  const coordinateLabel = coordinateSystem === 'wgs84' ? 'WGS-84' : 'GCJ-02';
  const [radius, setRadius] = useState(200);
  const [indoorTolerant, setIndoorTolerant] = useState(true);
  const [color, setColor] = useState('#3370ff');
  const [eggUnitRmb, setEggUnitRmb] = useState<number | ''>(50);
  const [fullHours, setFullHours] = useState<number | ''>(8);
  const [rewardOnly, setRewardOnly] = useState(false);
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

  const openEdit = (loc?: LocationItem, quick = false) => {
    setRewardOnly(quick);
    setFullHours(loc?.pendingFullHours ?? loc?.fullHours ?? 8);
    setDrawerItem(loc || { isNew: true });
    setName(loc?.name || '');
    setShortName(loc?.shortName || '');
    setSeatPrefix(loc?.seatPrefix || '');
    setAddress(loc?.address || '');
    setLatitude(loc ? loc.latitude : '');
    setLongitude(loc ? loc.longitude : '');
    setCoordinateSystem(loc?.coordinateSystem ?? 'gcj02');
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
    if (!rewardOnly && (latitude === '' || longitude === '')) return onToast('请在地图上选点或填写经纬度坐标', 'error');
    setSaving(true);
    try {
      const payload: any = {
        name, shortName, seatPrefix, address,
        latitude: Number(latitude),
        longitude: Number(longitude),
        radius: Number(radius),
        coordinateSystem,
        indoorTolerant,
        color,
        allowedIps,
      };
      const rewardPatch = {
        eggUnitRmb: Number(eggUnitRmb), fullHours: Number(fullHours),
        expectedFullHours: drawerItem?.pendingFullHours ?? drawerItem?.fullHours,
        expectedUnit: drawerItem?.eggUnitRmb,
      };
      if (isOrgAdmin) Object.assign(payload, rewardPatch, { adminIds });
      const path = `/api/locations/${encodeURIComponent(drawerItem.id)}`;
      const result = rewardOnly
        ? await api(path + '/reward', rewardPatch, 'PUT')
        : drawerItem?.isNew ? await api('/api/locations', payload, 'POST') : await api(path, payload, 'PATCH');
      const saved = rewardOnly ? '奖励已保存' : drawerItem?.isNew ? `${labels.site}已添加` : `${labels.site}已更新`;
      onToast(result.hoursEffectiveFrom && result.hoursEffectiveFrom > boot.today
        ? `${saved}，满额时长从 ${result.hoursEffectiveFrom} 生效` : saved, 'success');
      setDrawerItem(null);
      await load();
    } catch (err: any) {
      onToast(err.message, 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (loc: LocationItem) => {
    if (!confirm(`确定移除工作${labels.site}「${loc.name}」吗？历史签到签退记录会保留。`)) return;
    try {
      await api(`/api/locations/${encodeURIComponent(loc.id)}`, {}, 'DELETE');
      onToast(`已删除工作${labels.site}`, 'success');
      await load();
    } catch (err: any) {
      onToast(err.message, 'error');
    }
  };

  const validRate = typeof fullHours === 'number' && fullHours >= 2.5 && fullHours <= 24
    && Number.isInteger(fullHours * 2) && typeof eggUnitRmb === 'number' && eggUnitRmb >= 0 && eggUnitRmb <= 1000;
  const rewardFields = isOrgAdmin && <section className="location-rewards" aria-label="每日奖励">
    <h3>每日奖励</h3>
    <div className="reward-inputs">
      <label>满额时长（小时）
        <input type="number" name="fullHours" inputMode="decimal" min="2.5" max="24" step="0.5" required
          className="ud-input tabular" value={fullHours}
          onChange={e => setFullHours(e.target.value === '' ? '' : Number(e.target.value))} />
      </label>
      <label>每日上限（{labels.reward}）
        <input type="number" name="eggUnitRmb" inputMode="decimal" min="0" max="1000" step="0.01" required
          className="ud-input tabular" value={eggUnitRmb}
          onChange={e => setEggUnitRmb(e.target.value === '' ? '' : Number(e.target.value))} />
      </label>
    </div>
    <p>每天累计超过 2 小时开始按比例计发。满额时长可设为 2.5–24 小时，以半小时为单位。</p>
    {validRate && <div className="reward-sample" aria-live="polite">
      <strong>在本{labels.site}累计 6 小时</strong>
      <span>{Math.round(Math.min(1, 6 / Number(fullHours)) * Number(eggUnitRmb) * 100) / 100} {labels.reward}</span>
    </div>}
    <p>每段按签到时的{labels.site}折算，跨{labels.site}累计最多 100%。抽查奖励另计。</p>
    {!drawerItem?.isNew && <p>今天已有打卡时，新时长从次日生效。历史工时和奖励不变。</p>}
    {drawerItem?.pendingFullHoursFrom && <p className="reward-pending">当前满 {drawerItem.fullHours} 小时，{drawerItem.pendingFullHoursFrom} 起改为 {drawerItem.pendingFullHours} 小时。</p>}
  </section>;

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
          校园和宿舍可分别设为{labels.site}。选取地图中心并填写半径即可划定范围，无需建工位。{isOrgAdmin && '点击奖励金额可调整满额时长。'}
        </p>
        {isOrgAdmin && (
          <button className="ud-btn primary" onClick={() => openEdit()}>
            <Plus size={14} />新增{labels.site}
          </button>
        )}
      </div>

      {loading ? (
        <div className="ud-card"><div className="ud-card-body" style={{ textAlign: 'center', padding: 40, color: 'var(--ink-secondary)' }}>加载中…</div></div>
      ) : visibleLocations.length === 0 ? (
        <div className="ud-card"><div className="ud-card-body" style={{ textAlign: 'center', padding: 48, color: 'var(--ink-secondary)' }}>{isOrgAdmin ? `尚未添加工作${labels.site}，请先点击右上角新增。` : `暂无负责管理的工作${labels.site}。`}</div></div>
      ) : (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 310px), 1fr))', gap: 14 }}>
          {visibleLocations.map(loc => (
            <div key={loc.id} className="ud-card" style={{ display: 'flex', flexDirection: 'column' }}>
              <div className="ud-card-head">
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                  <span style={{ width: 10, height: 10, borderRadius: 3, background: loc.color, flexShrink: 0 }} />
                  <h3 style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{loc.name}</h3>
                </div>
                <span className="ud-tag gray" title={loc.shortName} style={{ maxWidth: "45%", whiteSpace: "normal", overflowWrap: "anywhere" }}>{loc.shortName}</span>
              </div>
              <div className="ud-card-body" style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 10 }}>
                <div style={{ fontSize: 13, color: 'var(--ink-secondary)', display: 'flex', gap: 6 }}>
                  <MapPin size={15} style={{ flexShrink: 0, marginTop: 2 }} />
                  <span>{loc.address || '未填写详细地址'}</span>
                </div>
                <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
                  {loc.seatPrefix && <span className="ud-tag purple">前缀 {loc.seatPrefix}</span>}
                  {isOrgAdmin ? (
                    <button className="location-reward-button" type="button" onClick={() => openEdit(loc, true)}
                      aria-label={`设置${loc.name}的奖励，满${loc.fullHours}小时得${loc.eggUnitRmb ?? 50}${labels.reward}`}>
                      <Gem size={14}/>满 {loc.fullHours} 小时得 {loc.eggUnitRmb ?? 50} {labels.reward}<Edit3 size={13}/>
                    </button>
                  ) : <span className="ud-tag purple tabular">满 {loc.fullHours} 小时得 {loc.eggUnitRmb ?? 50} {labels.reward}</span>}
                  {loc.pendingFullHoursFrom && <span className="reward-pending">{loc.pendingFullHoursFrom} 起满 {loc.pendingFullHours} 小时</span>}
                  <span className="ud-tag blue tabular">围栏半径 {loc.radius} 米</span>
                  <span className={`ud-tag ${loc.indoorTolerant ? 'green' : 'gray'}`}>
                    <ShieldCheck size={12} />{loc.indoorTolerant ? '室内 GPS 宽容' : '严格围栏'}
                  </span>
                  <SeatMapLink boot={boot} locationId={loc.id}>工位图 · {loc.workstationCount} 个工位</SeatMapLink>
                </div>
                {loc.admins && loc.admins.length > 0 && (
                  <div style={{ fontSize: 12, color: 'var(--ink-secondary)', display: 'flex', alignItems: 'center', gap: 5 }}>
                    <Users size={13} />
                    <span>{labels.site}管理员：{loc.admins.map(a => a.name).join('、')}</span>
                  </div>
                )}
                <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8, marginTop: 'auto', paddingTop: 8, borderTop: '1px solid var(--border-subtle)' }}>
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
        title={rewardOnly ? `奖励设置 · ${drawerItem?.name}` : drawerItem?.isNew ? `新增${labels.site}` : `编辑${labels.site} · ${drawerItem?.name}`}
        onClose={() => setDrawerItem(null)}
        footer={
          <>
            <button type="button" className="ud-btn" onClick={() => setDrawerItem(null)}>取消</button>
            <button type="submit" form="loc-form" className="ud-btn primary" disabled={saving || boot.session.previewing}>{rewardOnly ? '保存奖励' : '保存地点'}</button>
          </>
        }
      >
        <form id="loc-form" onSubmit={handleSave}>
          {rewardOnly ? rewardFields : <>
          <AmapPicker
            mode={boot.mode}
            mapConfigured={boot.integration.mapConfigured}
            latitude={latitude}
            longitude={longitude}
            coordinateSystem={coordinateSystem}
            radius={radius}
            onSelect={patch => {
              setCoordinateSystem('gcj02');
              setLatitude(patch.latitude);
              setLongitude(patch.longitude);
              if (patch.name && !name) setName(patch.name);
              if (patch.address && !address) setAddress(patch.address);
            }}
          />

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 125px), 1fr))', gap: 10 }}>
            <div className="ud-field">
              <label className="ud-field-label">{labels.site}全称 *</label>
              <input className="ud-input" value={name} onChange={e => setName(e.target.value)} required placeholder="如校内教学区" />
            </div>
            <div className="ud-field">
              <label className="ud-field-label">看板简称</label>
              <input className="ud-input" value={shortName} onChange={e => setShortName(e.target.value)} placeholder="如宿舍区" />
            </div>
            <div className="ud-field">
              <label className="ud-field-label">工位前缀（可选）</label>
              <input className="ud-input" value={seatPrefix} onChange={e => setSeatPrefix(e.target.value.toUpperCase())} placeholder="如 IMU" maxLength={12} />
            </div>
          </div>

          <div className="ud-field">
            <label className="ud-field-label">详细地址</label>
            <input className="ud-input" value={address} onChange={e => setAddress(e.target.value)} placeholder="街道门牌或楼栋说明" />
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 10 }}>
            <div className="ud-field">
              <label className="ud-field-label">纬度（{coordinateLabel}）*</label>
              <input type="number" min={-90} max={90} step="0.000001" className="ud-input tabular" value={latitude} onChange={e => setLatitude(e.target.value === '' ? '' : Number(e.target.value))} required />
            </div>
            <div className="ud-field">
              <label className="ud-field-label">经度（{coordinateLabel}）*</label>
              <input type="number" min={-180} max={180} step="0.000001" className="ud-input tabular" value={longitude} onChange={e => setLongitude(e.target.value === '' ? '' : Number(e.target.value))} required />
            </div>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 145px), 1fr))', gap: 10 }}>
            <div className="ud-field">
              <label htmlFor="fence-radius" className="ud-field-label">有效围栏半径（米）*</label>
              <input id="fence-radius" type="number" min={10} max={5000} className="ud-input tabular" value={radius || ''} onChange={e => setRadius(e.target.value === '' ? 0 : Number(e.target.value))} required />
            </div>
            <div className="ud-field">
              <label className="ud-field-label">标识颜色</label>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', minHeight: 36 }}>
                {['#3370ff', '#00a870', '#7f3bf5', '#ff8800', '#d93025', '#0097a7'].map(swatch => (
                  <button
                    key={swatch}
                    type="button"
                    aria-label={`选择颜色 ${swatch}`}
                    onClick={() => setColor(swatch)}
                    style={{
                      width: 24, height: 24, borderRadius: 6, border: color.toLowerCase() === swatch ? '2px solid #1f2329' : '1px solid rgba(0,0,0,0.12)',
                      background: swatch, cursor: 'pointer', padding: 0,
                    }}
                  />
                ))}
                <input type="color" aria-label="自定义颜色" style={{ width: 28, height: 28, padding: 1, border: '1px solid var(--border-card)', borderRadius: 6, cursor: 'pointer', background: 'transparent' }} value={color} onChange={e => setColor(e.target.value)} />
              </div>
            </div>
          </div>

          {rewardFields}
          <div className="ud-field">
            <label className="ud-field-label" htmlFor="location-ips">信任网络出口 IP 或网段（可选）</label>
            <input
              id="location-ips"
              className="ud-input tabular"
              value={allowedIps}
              onChange={e => setAllowedIps(e.target.value)}
              placeholder="如 202.207.*"
              aria-describedby="location-ips-hint"
            />
            <p id="location-ips-hint" className="ud-field-hint">多个地址用逗号分隔。留空时系统自动学习常用网段。</p>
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
              开启后会根据定位精度适当放宽边界，最多增加 80 米。靠近校门或校外道路时，建议先核对实际范围。
            </p>
          </div>

          {isOrgAdmin && (
            <div className="ud-field">
              <label className="ud-field-label">{labels.site}管理员（从小组管理员中指定，负责该{labels.site}与工位排布）</label>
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
          </>}
        </form>
      </Drawer>
    </div>
  );
}
