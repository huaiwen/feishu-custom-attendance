import type { AttendanceNode } from '../types';

export function CorrectionArea({ areas }: {areas?: AttendanceNode['correctionAreas']}) {
  if (!areas?.length) return null;
  return <label className="ud-field">
    <span className="ud-field-label">实际签到地点 *</span>
    <select name="correctionArea" className="ud-select" required defaultValue={areas.length === 1 ? areas[0].id : ''}>
      <option value="" disabled>请选择当天实际签到地点</option>
      {areas.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
    </select>
    <span className="ud-field-hint">本时段按所选地点当天的奖励标准计算。</span>
  </label>;
}
