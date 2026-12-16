import React, { useEffect, useRef, useState } from 'react';
import { Search, Crosshair, MapPin } from 'lucide-react';
import { loadAmapSdk, acquirePosition } from '../api/client';

interface AmapPickerProps {
  mode: 'feishu' | 'demo';
  mapConfigured: boolean;
  latitude: number | '';
  longitude: number | '';
  radius: number;
  coordinateSystem: 'wgs84' | 'gcj02';
  onSelect: (patch: { latitude: number; longitude: number; name?: string; address?: string }) => void;
}

function wgs84ToGcj02(lng: number, lat: number): [number, number] {
  if (lng < 72.004 || lng > 137.8347 || lat < 0.8293 || lat > 55.8271) return [lng, lat];
  const a = 6378245.0;
  const ee = 0.00669342162296594323;
  const x = lng - 105.0;
  const y = lat - 35.0;
  let dLat = -100.0 + 2.0 * x + 3.0 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x));
  dLat += (20.0 * Math.sin(6.0 * x * Math.PI) + 20.0 * Math.sin(2.0 * x * Math.PI)) * 2.0 / 3.0;
  dLat += (20.0 * Math.sin(y * Math.PI) + 40.0 * Math.sin(y / 3.0 * Math.PI)) * 2.0 / 3.0;
  dLat += (160.0 * Math.sin(y / 12.0 * Math.PI) + 320 * Math.sin(y * Math.PI / 30.0)) * 2.0 / 3.0;
  let dLng = 300.0 + x + 2.0 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x));
  dLng += (20.0 * Math.sin(6.0 * x * Math.PI) + 20.0 * Math.sin(2.0 * x * Math.PI)) * 2.0 / 3.0;
  dLng += (20.0 * Math.sin(x * Math.PI) + 40.0 * Math.sin(x / 3.0 * Math.PI)) * 2.0 / 3.0;
  dLng += (150.0 * Math.sin(x / 12.0 * Math.PI) + 300.0 * Math.sin(x / 30.0 * Math.PI)) * 2.0 / 3.0;
  const radLat = (lat / 180.0) * Math.PI;
  let magic = Math.sin(radLat);
  magic = 1 - ee * magic * magic;
  const sqrtMagic = Math.sqrt(magic);
  dLat = (dLat * 180.0) / (((a * (1 - ee)) / (magic * sqrtMagic)) * Math.PI);
  dLng = (dLng * 180.0) / ((a / sqrtMagic) * Math.cos(radLat) * Math.PI);
  return [lng + dLng, lat + dLat];
}

export function AmapPicker({ mode, mapConfigured, latitude, longitude, coordinateSystem, radius, onSelect }: AmapPickerProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<any>(null);
  const circleRef = useRef<any>(null);
  const markerRef = useRef<any>(null);
  const placesRef = useRef<any>(null);
  const onSelectRef = useRef(onSelect);
  const point = typeof longitude === 'number' && typeof latitude === 'number'
    ? coordinateSystem === 'wgs84' ? wgs84ToGcj02(longitude, latitude) : [longitude, latitude]
    : null;
  const fenceRef = useRef({point, radius});
  onSelectRef.current = onSelect;
  fenceRef.current = {point, radius};

  const [keyword, setKeyword] = useState('');
  const [results, setResults] = useState<Array<{ name: string; address: string; lng: number; lat: number }>>([]);
  const [status, setStatus] = useState(mapConfigured ? '正在加载高德地图…' : '未配置高德地图 Key，可直接输入经纬度坐标');
  const [searching, setSearching] = useState(false);
  const aliveRef = useRef(true);
  const searchTimerRef = useRef<number | null>(null);

  const clearFence = () => {
    const map = mapRef.current;
    if (map && circleRef.current) map.remove(circleRef.current);
    if (map && markerRef.current) map.remove(markerRef.current);
    circleRef.current = null;
    markerRef.current = null;
  };

  const renderFence = (lng: number, lat: number, rad: number) => {
    const map = mapRef.current;
    const AMap = window.AMap;
    if (!map || !AMap) return;
    if (rad < 10 || rad > 5000) {
      clearFence();
      return;
    }
    if (circleRef.current) {
      circleRef.current.setCenter([lng, lat]);
      circleRef.current.setRadius(rad);
      markerRef.current.setCenter([lng, lat]);
    } else {
      circleRef.current = new AMap.Circle({
        center: [lng, lat], radius: rad,
        strokeColor: '#3370ff', strokeWeight: 2, fillColor: '#3370ff', fillOpacity: 0.14, bubble: true,
      });
      markerRef.current = new AMap.CircleMarker({
        center: [lng, lat], radius: 6,
        strokeColor: '#fff', strokeWeight: 2, fillColor: '#3370ff', fillOpacity: 1, bubble: true,
      });
      map.add([circleRef.current, markerRef.current]);
    }
    map.setFitView([circleRef.current], true, [24, 24, 24, 24], 19);
  };

  useEffect(() => {
    if (!mapConfigured) return;
    let alive = true;
    loadAmapSdk().then(AMap => {
      if (!alive || !containerRef.current) return;
      const {point: initial, radius: initialRadius} = fenceRef.current;
      const center = initial ?? [111.689252, 40.814426];
      const map = new AMap.Map(containerRef.current, { viewMode: '2D', center, zoom: initial ? 16 : 12 });
      map.addControl(new AMap.ToolBar());
      map.addControl(new AMap.Scale());
      placesRef.current = new AMap.PlaceSearch({ pageSize: 6, extensions: 'base', citylimit: false });
      map.on('click', (ev: any) => {
        const lng = Number(ev.lnglat.getLng().toFixed(6));
        const lat = Number(ev.lnglat.getLat().toFixed(6));
        onSelectRef.current({ latitude: lat, longitude: lng });
        setStatus(`已选定定位中心（${lat}, ${lng}）`);
      });
      mapRef.current = map;
      if (initial) renderFence(initial[0], initial[1], initialRadius);
      setStatus('搜索园区/大楼，或在地图上直接点击选取定位中心');
    }).catch(err => {
      if (alive) setStatus(err.message || '高德地图加载失败，可手动填写坐标');
    });
    return () => {
      alive = false;
      aliveRef.current = false;
      if (searchTimerRef.current !== null) window.clearTimeout(searchTimerRef.current);
      placesRef.current = null;
      mapRef.current?.destroy();
      mapRef.current = null;
      circleRef.current = null;
      markerRef.current = null;
    };
  }, [mapConfigured]);

  useEffect(() => {
    aliveRef.current = true;
    return () => { aliveRef.current = false; };
  }, []);

  useEffect(() => {
    if (point) renderFence(point[0], point[1], radius);
    else clearFence();
  }, [latitude, longitude, coordinateSystem, radius]);

  const handleSearch = () => {
    if (!keyword.trim()) return;
    if (!placesRef.current) {
      setStatus('地图仍在加载中，请稍后再试');
      return;
    }
    if (searchTimerRef.current !== null) window.clearTimeout(searchTimerRef.current);
    setSearching(true);
    setResults([]);
    let settled = false;
    searchTimerRef.current = window.setTimeout(() => {
      if (settled || !aliveRef.current) return;
      settled = true;
      setSearching(false);
      setStatus('搜索超时，请检查网络或直接在地图点击选点');
    }, 10_000);
    placesRef.current.search(keyword.trim(), (code: string, data: any) => {
      if (settled || !aliveRef.current) return;
      settled = true;
      if (searchTimerRef.current !== null) window.clearTimeout(searchTimerRef.current);
      setSearching(false);
      if (code !== 'complete' || !data?.poiList?.pois?.length) {
        setStatus('未找到匹配地点，可加上城市名重试或在地图上点击选点');
        return;
      }
      const list = data.poiList.pois.filter((p: any) => p.location).map((p: any) => ({
        name: p.name,
        address: [p.cityname, p.adname, typeof p.address === 'string' ? p.address : ''].filter(Boolean).join(' '),
        lng: Number(p.location.getLng().toFixed(6)),
        lat: Number(p.location.getLat().toFixed(6)),
      }));
      setResults(list);
      setStatus('请选择下方搜索结果，或点击地图微调中心');
    });
  };

  const handleLocateMe = async () => {
    setStatus('正在定位当前位置…');
    try {
      const pos = await acquirePosition(mode);
      if (!aliveRef.current) return;
      const [lng, lat] = pos.coordinateSystem === 'wgs84'
        ? wgs84ToGcj02(pos.longitude, pos.latitude)
        : [pos.longitude, pos.latitude];
      mapRef.current?.setZoomAndCenter(17, [lng, lat]);
      setStatus('已定位到你附近，请点击地图确认定位中心');
    } catch (e: any) {
      if (aliveRef.current) setStatus(e.message || '无法获取当前位置，请直接搜索地点');
    }
  };

  if (!mapConfigured) {
    return (
      <div className="ud-banner" style={{ marginBottom: 12 }}>
        <MapPin size={16} style={{ flexShrink: 0, marginTop: 2 }} />
        <div>地图未配置。请在下方填写经纬度和半径。</div>
      </div>
    );
  }

  return (
    <div style={{ marginBottom: 14 }}>
      <div style={{ display: 'flex', gap: 8, marginBottom: 8 }}>
        <input
          className="ud-input"
          placeholder="搜索学校或宿舍"
          value={keyword}
          onChange={e => setKeyword(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); handleSearch(); } }}
        />
        <button type="button" className="ud-btn" onClick={handleSearch} disabled={searching}>
          <Search size={14} />搜索
        </button>
        <button type="button" className="ud-btn" onClick={handleLocateMe} title="移到我附近" aria-label="移到我附近">
          <Crosshair size={14} />
        </button>
      </div>
      {results.length > 0 && (
        <div style={{ display: 'grid', gap: 6, maxHeight: 160, overflowY: 'auto', marginBottom: 8 }}>
          {results.map((r, i) => (
            <button
              key={i}
              type="button"
              onClick={() => {
                onSelect({ latitude: r.lat, longitude: r.lng, name: r.name, address: r.address });
                mapRef.current?.setZoomAndCenter(17, [r.lng, r.lat]);
                setResults([]);
                setStatus(`已选中「${r.name}」`);
              }}
              style={{
                textAlign: 'left', padding: '8px 10px', borderRadius: 6,
                border: '1px solid var(--border-card)', background: 'var(--bg-surface)',
              }}
            >
              <div style={{ fontWeight: 500, fontSize: 13 }}>{r.name}</div>
              <div style={{ fontSize: 11, color: 'var(--ink-secondary)' }}>{r.address}</div>
            </button>
          ))}
        </div>
      )}
      <div ref={containerRef} style={{ width: '100%', height: 240, borderRadius: 8, border: '1px solid var(--border-card)', background: 'var(--bg-subtle)' }} />
      <p className="ud-field-hint" style={{ marginTop: 6 }}>{status}{point && radius >= 10 && radius <= 5000 && ` · 半径 ${radius} 米`}</p>
    </div>
  );
}
