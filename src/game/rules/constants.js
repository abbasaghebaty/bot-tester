// Shared numeric constants used by pure combat calculations.
// ---------- ثابت‌های قوانین ----------
export const STEP = 5;                 // هر یک واحد finalRoll مثبت = +۵ دمیج
export const AOE_EXTRA = 10;           // هزینهٔ اضافهٔ NP برای حملهٔ همگانی
export const UNDEFENDABLE_EXTRA = 5;   // هزینهٔ اضافهٔ NP برای حملهٔ غیرقابل‌دفاع
export const REVEALING_EXTRA = 5;      // هزینهٔ اضافهٔ NP برای حملهٔ افشایندگی
// حداکثر استفاده‌ی پشت‌سرهم از یک تکنیک طبق متن قوانین (بار سوم ممنوع).
// اجرای زنده‌ی این محدودیت در مسیر Combat وجود ندارد؛ این مقدار فقط برای
// سازگاری راهنمای testmode و مصرف‌کننده‌های موجود نگهداری می‌شود.
export const MAX_SPAM = 2;
