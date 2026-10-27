// قوانین پایه‌ی بازی. همه‌ی عددها اینجا یا در پوشه‌ی data تغییر می‌کنند.

export const MAX_SPAM = 2; // حداکثر دو بار پشت هم؛ بار سوم ممنوع
export const STEP = 5; // افزایش دمیج به ازای هر عدد تاس
export const AOE_EXTRA = 10; // هزینه‌ی اضافه‌ی همگانی
export const UNDEFENDABLE_EXTRA = 5; // هزینه‌ی اضافه‌ی غیرقابل‌دفاع

export const d10 = () => 1 + Math.floor(Math.random() * 10);

// دو تاس: مثبت و منفی. نتیجه = مثبت - منفی (سقف ۹). صفر یا منفی یعنی خنثی.
export function rollAttack() {
  const pos = d10();
  const neg = d10();
  return { pos, neg, result: pos - neg };
}

// عدد ۱ = دمیج پایه، هر عدد بعدی ۵ بیشتر
export function techDamage(tech, result) {
  return tech.base + STEP * (result - 1);
}

// نصف دمیج، گرد به پایین تا مضرب ۵، بعد ۵ اضافه. همگانی +۱۰، غیرقابل‌دفاع +۵
export function npCost(dmg, kind) {
  let cost = Math.floor(dmg / 2 / 5) * 5 + 5;
  if (kind === 'aoe') cost += AOE_EXTRA;
  if (kind === 'undefendable') cost += UNDEFENDABLE_EXTRA;
  return cost;
}

// دفاع: تاس مخصوص هر دفاع، مقدار = پایه + (افزایش به ازای هر عدد × عدد تاس)
export function defenseValue(def, roll) {
  return def.base + def.perDie * roll;
}
