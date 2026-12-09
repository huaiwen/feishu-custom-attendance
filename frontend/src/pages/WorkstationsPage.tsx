import React, { useEffect, useState } from 'react';
import { Armchair, Calendar, ArrowRight, Users, MapPin } from 'lucide-react';
import { api } from '../api/client';
import type { BootstrapData, LocationItem } from '../types';
import { FloorplanBoard } from '../components/FloorplanBoard';

interface Props {
  boot: BootstrapData;
  onToast: (msg: string, type?: 'info' | 'success' | 'error') => void;
  onNavigate?: (view: any) => void;
}

export function WorkstationsPage({ boot, onToast, onNavigate }: Props) {
  const canConfigureLocation = boot.session.role === 'org_admin' || (boot.session.managedLocationIds?.length || 0) > 0;
  const [locations, setLocations] = useState<LocationItem[]>([]);
  const [locationId, setLocationId] = useState('');
  const [date, setDate] = useState(boot.today);
  const [period, setPeriod] = useState<'am' | 'pm'>(new Date().getHours() < 13 ? 'am' : 'pm');
  const [onlyMyGroup, setOnlyMyGroup] = useState(false);
  const [autoPickedSite, setAutoPickedSite] = useState(false);
  const [board, setBoard] = useState<any>(null);
  const [loading, setLoading] = useState(true);

  const scopeKey = `${boot.session.role}:${boot.session.userId}:${(boot.session.managedGroupIds || []).join(',')}`;

  const loadLocations = async () => {
    try {
      const locRes = await api<{ locations: LocationItem[] }>('/api/locations');
      setLocations(locRes.locations);
      if (locRes.locations.length > 0 && (!locationId || !locRes.locations.some(l => l.id === locationId))) {
        setLocationId(locRes.locations[0].id);
      }
    } catch (e: any) {
      onToast(e.message || '加载基地列表失败', 'error');
    }
  };

  const loadBoard = async (locId = locationId, targetDate = date, targetPeriod = period) => {
    if (!locId) {
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const q = new URLSearchParams({ date: targetDate, period: targetPeriod, locationId: locId });
      const res = await api<any>(`/api/workstations/board?${q}`);
      setBoard(res);
      if (!autoPickedSite && res?.myGroupSummary) {
        const counts = res.myGroupSummary.locationCounts || {};
        if (!counts[locId]) {
          const best = Object.entries(counts).sort((a: any, b: any) => Number(b[1]) - Number(a[1]))[0];
          if (best && best[0] && best[0] !== locId) {
            setAutoPickedSite(true);
            setLocationId(best[0]);
            return;
          }
        }
        setAutoPickedSite(true);
      }
    } catch (e: any) {
      onToast(e.message || '加载工位看板失败', 'error');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    setAutoPickedSite(false);
    loadLocations();
  }, [scopeKey]);

  useEffect(() => {
    if (locationId) loadBoard();
    else setLoading(false);
  }, [locationId, date, period, scopeKey]);

  const myGroup = board?.myGroupSummary || null;
  const hasArrangedFloorplan = Boolean(board?.layout && board.layout.cells?.length > 0);

  return (
    <div>
      {/* Pure Read-Only Site & Period Filter Bar */}
      <div className="ud-card" style={{ marginBottom: 14 }}>
        <div className="ud-toolbar">
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            {locations.map(l => {
              const groupCnt = myGroup?.locationCounts?.[l.id] || 0;
              return (
                <button key={l.id} className={`ud-btn sm ${locationId === l.id ? 'primary' : ''}`} onClick={() => setLocationId(l.id)}>
                  <span style={{ width: 8, height: 8, borderRadius: 2, background: l.color, display: 'inline-block' }} />
                  {l.shortName}{l.seatPrefix ? ` (${l.seatPrefix})` : ''}
                  {groupCnt > 0 && (
                    <span style={{ fontSize: 10, padding: '0 5px', borderRadius: 99, background: locationId === l.id ? 'rgba(255,255,255,0.22)' : 'var(--blue-bg)', color: locationId === l.id ? '#fff' : 'var(--lark-blue)', fontWeight: 600 }}>
                      本组{groupCnt}
                    </span>
                  )}
                </button>
              );
            })}
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginLeft: 'auto', flexWrap: 'wrap' }}>
            {myGroup && (
              <button
                type="button"
                className={`ud-btn sm ${onlyMyGroup ? 'primary' : ''}`}
                onClick={() => setOnlyMyGroup(v => !v)}
              >
                <Users size={13} />{onlyMyGroup ? '已只看本组工位' : '只看本组工位'}
              </button>
            )}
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
            <div className="ud-kpi-label">当前空闲 / 冲突</div>
            <div className={`ud-kpi-value ${board.summary.conflict > 0 ? 'amber' : 'blue'}`}>
              {board.summary.available} / {board.summary.conflict}
            </div>
            <div className="ud-kpi-sub">含 {board.summary.tempFreed} 个上课/请假释出</div>
          </div>
        </div>
      )}

      {/* Group Admin Highlight Summary Banner */}
      {myGroup && (
        <div className="ud-card" style={{ marginBottom: 14, borderColor: 'var(--lark-blue-border)', background: 'var(--lark-blue-tint)' }}>
          <div className="ud-card-body" style={{ padding: '12px 14px', display: 'grid', gap: 8 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
                <Users size={15} color="var(--lark-blue)" />
                <strong>本组成员工位概览（共 {myGroup.totalMembers} 人）</strong>
                <span style={{ fontSize: 12, color: 'var(--ink-secondary)' }}>
                  本基地已分布 <strong>{myGroup.desksHere}</strong> 个工位 · 在线 <strong style={{ color: 'var(--green-ink)' }}>{myGroup.online}</strong> · 未签到 <strong style={{ color: myGroup.missing > 0 ? 'var(--red-ink)' : undefined }}>{myGroup.missing}</strong> · 待签到 {myGroup.expected}
                </span>
              </div>
              <span className="ud-tag blue">蓝框为本组成员工位</span>
            </div>

            {myGroup.otherLocationMembers?.length > 0 && (
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', fontSize: 12, color: 'var(--ink-secondary)' }}>
                <MapPin size={13} color="var(--lark-blue)" />
                <span>本组另有 {myGroup.otherLocationMembers.length} 人在其他基地：</span>
                {myGroup.otherLocationMembers.slice(0, 6).map((m: any) => (
                  <button
                    key={m.userId}
                    type="button"
                    className="ud-btn sm"
                    style={{ height: 22, padding: '0 8px', fontSize: 11 }}
                    onClick={() => setLocationId(m.locationId)}
                  >
                    {m.userName}（{m.locationShortName} · {m.workstationCode}）
                  </button>
                ))}
              </div>
            )}

            {myGroup.unboundMembers?.length > 0 && (
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap', fontSize: 12, color: 'var(--amber-ink)' }}>
                <span>
                  本组还有 <strong>{myGroup.unboundMembers.length}</strong> 人尚未绑定工位（{myGroup.unboundMembers.slice(0, 6).map((m: any) => m.userName).join('、')}{myGroup.unboundMembers.length > 6 ? ' 等' : ''}），绑定后将立即出现在排布图上。
                </span>
                {onNavigate && (
                  <button type="button" className="ud-btn sm" onClick={() => onNavigate('users')}>
                    去绑定工位 <ArrowRight size={12} />
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Arranged Room Floorplan ONLY (removed redundant A-G zone list below!) */}
      {loading ? (
        <div className="ud-card">
          <div className="ud-card-body" style={{ textAlign: 'center', padding: 44, color: 'var(--ink-secondary)' }}>
            正在加载房间工位排布图…
          </div>
        </div>
      ) : hasArrangedFloorplan ? (
        <FloorplanBoard
          board={board}
          editable={false}
          canBook={false}
          onlyMyGroup={onlyMyGroup}
          currentUserId={boot.session.userId}
          isManager={false}
        />
      ) : (
        <div className="ud-card">
          <div className="ud-card-body" style={{ textAlign: 'center', padding: 48 }}>
            <Armchair size={32} color="var(--ink-tertiary)" style={{ marginBottom: 10 }} />
            <div style={{ fontWeight: 600, marginBottom: 6 }}>
              {board?.locationName || '当前基地'}尚未配置房间工位排布图
            </div>
            <div style={{ fontSize: 12, color: 'var(--ink-secondary)', marginBottom: 14 }}>
              管理员在「基地与工位」完成房间工位排布后，将直接在此按真实位置展示在线、共享工位与当前应来人员。
            </div>
            {canConfigureLocation && onNavigate && (
              <button type="button" className="ud-btn sm primary" onClick={() => onNavigate('locations')}>
                前往「基地与工位」排布 <ArrowRight size={13} />
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
