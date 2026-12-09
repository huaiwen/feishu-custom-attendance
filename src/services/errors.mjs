export class AppError extends Error {
  constructor(message, status = 400, code = '') {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
  }
}

export function assert(condition, message, status = 400, code = '') {
  if (!condition) throw new AppError(message, status, code);
}

export function assertObject(value, message = '请求内容必须是 JSON 对象') {
  assert(value !== null && typeof value === 'object' && !Array.isArray(value), message);
}

export function cleanText(value, label, max, required = false) {
  if ((value === undefined || value === null) && !required) return '';
  assert(typeof value === 'string', `${label}必须是文本`);
  const trimmed = value.trim();
  assert(!required || trimmed.length > 0, `请填写${label}`);
  assert(trimmed.length <= max, `${label}不能超过 ${max} 个字符`);
  return trimmed;
}

export function cleanNumber(value, label, min, max) {
  assert(typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max,
    `${label}必须是 ${min} 至 ${max} 之间的数值`);
  return value;
}

export function cleanBoolean(value, label, defaultValue = false) {
  if (value === undefined || value === null) return defaultValue;
  assert(typeof value === 'boolean', `${label}必须是布尔值`);
  return value;
}

export function formatWorkstationLabel(ws) {
  if (!ws) return '';
  return [ws.building_room || ws.buildingRoom, ws.seat_code || ws.seatCode].filter(Boolean).join(' · ');
}
