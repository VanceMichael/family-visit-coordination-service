// 时间工具：fixtures 中的 date + HH:MM 按 UTC 解释（与门条的 ISO 时间同一参照系）。
// 所有比较一律使用毫秒时间戳，展示时再转回 ISO 字符串。

export function slotStartInstant(date, hhmm) {
  return Date.parse(`${date}T${hhmm}:00Z`);
}

export function slotRange(offer) {
  const [startHm, endHm] = offer.hours;
  return {
    start: slotStartInstant(offer.date, startHm),
    end: slotStartInstant(offer.date, endHm),
  };
}

export function iso(ms) {
  return new Date(ms).toISOString();
}

export function parseInstant(value, field = '时间') {
  if (typeof value !== 'string') {
    throw Object.assign(new Error(`${field}应为 ISO 时间字符串`), { code: 'BAD_TIME' });
  }
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) {
    throw Object.assign(new Error(`${field}无法解析：${value}`), { code: 'BAD_TIME' });
  }
  return ms;
}

// 两个半开区间 [aStart,aEnd) 与 [bStart,bEnd) 是否重叠。
export function overlaps(aStart, aEnd, bStart, bEnd) {
  return aStart < bEnd && bStart < aEnd;
}

export function within(ms, start, end) {
  return ms >= start && ms < end;
}
