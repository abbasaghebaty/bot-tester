// Canonical structure of every character's Power catalog.
// A section describes a category only. Sections marked "pending-rules" must not
// gain costs, conditions or mechanics until those rules are supplied separately.
export const POWER_SECTION_KEYS = Object.freeze([
  'attack',
  'attackWithTools',
  'defense',
  'moodAttack',
  'summonAttack',
  'domainExpansion',
  'antiDomain',
  'seal',
  'mood',
  'summon',
  'buff',
  'specialTechnique',
]);

export const POWER_SECTIONS = Object.freeze([
  Object.freeze({
    id: 'attack',
    fa: 'حمله',
    en: 'Attack',
    description: 'حمله‌های عادی کاراکتر.',
    status: 'implemented',
  }),
  Object.freeze({
    id: 'attackWithTools',
    fa: 'حمله با ابزار',
    en: 'Attack with Tools',
    description: 'حمله‌هایی که با ابزار یا سلاح کاراکتر مثل کاتانا انجام می‌شوند.',
    status: 'catalog-only',
  }),
  Object.freeze({
    id: 'defense',
    fa: 'دفاع',
    en: 'Defense',
    description: 'توانایی‌های دفاعی کاراکتر در برابر حمله‌ی ورودی.',
    status: 'implemented',
  }),
  Object.freeze({
    id: 'moodAttack',
    fa: 'حمله‌ی مود',
    en: 'Mood Attack',
    description: 'حمله‌ها و تکنیک‌هایی که فقط از طریق مود کاراکتر فعال می‌شوند.',
    status: 'pending-rules',
  }),
  Object.freeze({
    id: 'summonAttack',
    fa: 'حمله‌ی احضار',
    en: 'Summon Attack',
    description: 'حمله‌ها و تکنیک‌هایی که از طریق احضار کاراکتر انجام می‌شوند.',
    status: 'pending-rules',
  }),
  Object.freeze({
    id: 'domainExpansion',
    fa: 'گسترش قلمرو',
    en: 'Domain Expansion',
    description: 'تکنیک گسترش قلمرو و توضیحات مرتبط با قلمروی کاراکتر.',
    status: 'pending-rules',
  }),
  Object.freeze({
    id: 'antiDomain',
    fa: 'ضدقلمرو',
    en: 'Anti Domain',
    description: 'تکنیک‌ها و توانایی‌های مقابله با گسترش قلمرو.',
    status: 'pending-rules',
  }),
  Object.freeze({
    id: 'seal',
    fa: 'سیل',
    en: 'Seal',
    description: 'گرفتن توانایی انجام عمل از هدف در نوبت خودش.',
    status: 'pending-rules',
  }),
  Object.freeze({
    id: 'mood',
    fa: 'مود',
    en: 'Mood',
    description: 'مکانیک فعال‌سازی قدرت کاراکتر.',
    status: 'pending-rules',
  }),
  Object.freeze({
    id: 'summon',
    fa: 'احضار',
    en: 'Summon',
    description: 'احضار شیکیگامی، ساخت جسد و مکانیک‌های مشابه.',
    status: 'pending-rules',
  }),
  Object.freeze({
    id: 'buff',
    fa: 'باف',
    en: 'Buff',
    description: 'توانایی‌های افزایش HP یا NP کاراکتر.',
    status: 'partial',
  }),
  Object.freeze({
    id: 'specialTechnique',
    fa: 'تکنیک ویژه',
    en: 'Special Technique',
    description: 'تکنیک‌های ویژه و منحصربه‌فرد کاراکتر.',
    status: 'pending-rules',
  }),
]);

export function emptyPowerSections() {
  return Object.fromEntries(POWER_SECTION_KEYS.map((key) => [key, []]));
}
