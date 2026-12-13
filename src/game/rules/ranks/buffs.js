// Canonical base-value ranks and NP-cost rules for buffs.
import { scaledValue } from '../scaling.js';
import { standardNpCost } from '../energy.js';

// ---------- رنک‌های پایه باف ----------
export const BUFF_RANKS = Object.freeze({
  simple: Object.freeze({ id: "simple", name: "ساده", baseValue: 5, free: true }),
  super: Object.freeze({ id: "super", name: "سوپر", baseValue: 10 }),
  reinforced: Object.freeze({ id: "reinforced", name: "تقویت‌شده", baseValue: 15 }),
  special: Object.freeze({ id: "special", name: "ویژه", baseValue: 25 })
});

// دریافت مقدار پایه سطح باف؛ برای شناسه ناشناخته null برمی‌گرداند.
export function getBuffRankBaseValue(rankId) {
  return BUFF_RANKS[rankId]?.baseValue ?? null;
}

// مقدار باف با قانون مشترک تاس مثبت مقیاس می‌گیرد: پایه در نتیجه ۱، +۵ برای هر نقطه بعدی.
export function buffValue(rankId, positiveDice) {
  const rank = BUFF_RANKS[rankId];
  if (!rank) throw new RangeError('unknown buff rank: ' + String(rankId));
  return scaledValue(rank.baseValue, positiveDice);
}

// هزینه باف غیرساده: نصف مقدار باف، گرد به پایین‌ترین مضرب ۵.
// سطح ساده همیشه رایگان است؛ این تابع فقط هزینه را محاسبه می‌کند و منبعی را تغییر نمی‌دهد.
export function buffNpCost(value, rankId) {
  const rank = BUFF_RANKS[rankId];
  if (!rank) throw new RangeError('unknown buff rank: ' + String(rankId));
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new RangeError('buff value must be a finite non-negative number');
  }
  if (rank.free === true) return 0;
  return standardNpCost(value);
}

// HP Buff (non-RCT) uses the standard half-value cost. The RCT table keeps its
// own explicit NP costs and must not be routed through this helper.
export function hpBuffNpCost(hpBuffValue) {
  const value = Number(hpBuffValue);
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError('HP buff value must be a finite non-negative number');
  }
  return standardNpCost(value);
}
