import React, { useEffect, useRef, useState } from 'react';
import { Search, Crosshair, MapPin } from 'lucide-react';
import { loadAmapSdk, acquirePosition } from '../api/client';

interface AmapPickerProps {
  mode: 'feishu' | 'demo';
  mapConfigured: boolean;
  latitude: number | '';
  longitude: number | '';
  radius: number;
  onSelect: (patch: { latitude: number; longitude: number; name?: string; address?: string }) => void;
}

export function AmapPicker({ mode, mapConfigured, latitude, longitude, radius, onSelect }: AmapPickerProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<any>(null);
  const circleRef = useRef<any>(null);
  const markerRef = useRef<any>(null);
  const placesRef = useRef<any>(null);

  const [keyword, setKeyword] = useState('');
  const [results, setResults] = useState<Array<{ name: string; address: string; lng: number; lat: number }>>([]);
  const [status, setStatus] = useState(mapConfigured ? '正在加载高德地图…' : '未配置高德地图 Key，可直接输入经纬度坐标');
  const [searching, setSearching] = useState(false);

  const renderFence = (lng: number, lat: number, rad: number) => {
    const map = mapRef.current;
    const AMap = window.AMap;
    if (!map || !AMap) return;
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
      map.setFitView([circleRef.current], true, [24, 24, 24, 24], 17);
    }
  };

  useEffect(() => {
    if (!mapConfigured) return;
    let alive = true;
    loadAmapSdk().then(AMap => {
      if (!alive || !containerRef.current) return;
      const hasCoord = typeof latitude === 'number' && typeof longitude === 'number';
      const center = hasCoord ? [longitude, latitude] : [111.689252, 40.814426];
      const map = new AMap.Map(containerRef.current, { viewMode: '2D', center, zoom: hasCoord ? 16 : 12 });
      map.addControl(new AMap.ToolBar());
      map.addControl(new AMap.Scale());
      placesRef.current = new AMap.PlaceSearch({ pageSize: 6, extensions: 'base', citylimit: false });
      map.on('click', (ev: any) => {
        const lng = Number(ev.lnglat.getLng().toFixed(6));
        const lat = Number(ev.lnglat.getLat().toFixed(6));
        onSelect({ latitude: lat, longitude: lng });
        setStatus(`已选定考勤中心（${lat}, ${lng}）· 半径 ${radius} 米`);
      });
      mapRef.current = map;
      if (hasCoord) renderFence(longitude as number, latitude as number, radius);
      setStatus('搜索园区/大楼，或在地图上直接点击选取考勤中心');
    }).catch(err => {
      if (alive) setStatus(err.message || '高德地图加载失败，可手动填写坐标');
    });
    return () => {
      alive = false;
      mapRef.current?.destroy();
      mapRef.current = null;
      circleRef.current = null;
      markerRef.current = null;
    };
  }, [mapConfigured]);

  useEffect(() => {
    if (typeof latitude === 'number' && typeof longitude === 'number') {
      renderFence(longitude, latitude, radius);
    }
  }, [latitude, longitude, radius]);

  const handleSearch = () => {
    if (!keyword.trim() || !placesRef.current) return;
    setSearching(true);
    setResults([]);
    placesRef.current.search(keyword.trim(), (code: string, data: any) => {
      setSearching(false);
      if (code !== 'complete' || !data?.poiList?.pois?.length) {
        setStatus('未找到匹配地点，可加上“呼和浩特”等城市名重试');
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
      mapRef.current?.setZoomAndCenter(17, [pos.longitude, pos.latitude]);
      setStatus('已定位到你附近，请点击地图确认考勤中心');
    } catch (e: any) {
      setStatus(e.message || '无法获取当前位置，请直接搜索地点');
    }
  };

  if (!mapConfigured) {
    return (
      <div className="ud-banner" style={{ marginBottom: 12 }}>
        <MapPin size={16} style={{ flexShrink: 0, marginTop: 2 }} />
        <div>高德地图未配置，当前可直接输入 GCJ-02 经纬度（示例：内蒙古大学北校区计算机学院 `40.814426, 111.689252`）。</div>
      </div>
    );
  }

  return (
    <div style={{ marginBottom: 14 }}>
      <div style={{ display: 'flex', gap: 8, marginBottom: 8 }}>
        <input
          className="ud-input"
          placeholder="搜索地点，如：内蒙古大学计算机学院 / 呼和浩特市大数据服务中心"
          value={keyword}
          onChange={e => setKeyword(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); handleSearch(); } }}
        />
        <button type="button" className="ud-btn" onClick={handleSearch} disabled={searching}>
          <Search size={14} />搜索
        </button>
        <button type="button" className="ud-btn" onClick={handleLocateMe} title="移到我附近">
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
                setStatus(`已选中「${r.name}」· 半径 ${radius} 米`);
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
      <p className="ud-field-hint" style={{ marginTop: 6 }}>{status}</p>
    </div>
  );
}
