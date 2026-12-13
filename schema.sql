-- اجرای دوباره‌ی این فایل بی‌خطر است (همه‌چیز IF NOT EXISTS است).
CREATE TABLE IF NOT EXISTS games (
  chat_id INTEGER PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'lobby',
  turn_user INTEGER NOT NULL DEFAULT 0,
  session_id TEXT,
  selection_token_hash TEXT,
  selection_expires_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_games_session_id
ON games(session_id) WHERE session_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS character_selection_requests (
  request_id TEXT PRIMARY KEY,
  chat_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  session_id TEXT NOT NULL,
  private_chat_id INTEGER NOT NULL,
  user_name TEXT NOT NULL DEFAULT 'بازیکن',
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'completed', 'cancelled', 'expired')),
  search_query TEXT NOT NULL DEFAULT '',
  selected_char_key TEXT,
  prompt_message_id INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at TEXT NOT NULL,
  completed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_selection_requests_owner
ON character_selection_requests(private_chat_id, user_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_selection_requests_session
ON character_selection_requests(chat_id, session_id, status);
CREATE UNIQUE INDEX IF NOT EXISTS idx_selection_requests_one_pending
ON character_selection_requests(chat_id, user_id, session_id)
WHERE status='pending';

CREATE TABLE IF NOT EXISTS players (
  chat_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  char_key TEXT NOT NULL,
  hp INTEGER NOT NULL,
  max_hp INTEGER NOT NULL,
  np INTEGER NOT NULL,
  max_np INTEGER NOT NULL,
  team TEXT NOT NULL DEFAULT '',
  alive INTEGER NOT NULL DEFAULT 1,
  seat INTEGER NOT NULL DEFAULT 0,
  poisoned INTEGER NOT NULL DEFAULT 0,
  drained INTEGER NOT NULL DEFAULT 0,
  last_tech TEXT NOT NULL DEFAULT '',
  spam INTEGER NOT NULL DEFAULT 0,
  departed INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (chat_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_players_eligible
ON players (chat_id, departed, alive);

CREATE TABLE IF NOT EXISTS pending (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id INTEGER NOT NULL,
  attacker_id INTEGER NOT NULL,
  target_id INTEGER NOT NULL,
  dmg INTEGER NOT NULL,
  tech TEXT NOT NULL
);

-- ---------- لاگ و گزارش مشکل ----------

-- لاگ همه‌ی دستورهای ورودی، پیام‌های خروجی ربات، رویدادهای بازی (تاس و دمیج) و خطاها
CREATE TABLE IF NOT EXISTS logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL DEFAULT (datetime('now')),
  chat_id INTEGER NOT NULL DEFAULT 0,
  user_id INTEGER NOT NULL DEFAULT 0,
  kind TEXT NOT NULL,              -- in | out | event | error
  tg_msg_id INTEGER,
  text TEXT NOT NULL DEFAULT '',
  data TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_logs_chat ON logs (chat_id, id);

-- گزارش‌هایی که با /bug ثبت می‌شوند (به‌همراه عکس لحظه‌ای از بازی و لاگ‌های اطراف)
CREATE TABLE IF NOT EXISTS reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL DEFAULT (datetime('now')),
  chat_id INTEGER NOT NULL,
  reporter_id INTEGER NOT NULL,
  reporter_name TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  ref_msg_id INTEGER,
  ref_from_id INTEGER,
  ref_from_bot INTEGER NOT NULL DEFAULT 0,
  ref_text TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL DEFAULT '',
  logs TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open',   -- open | done
  resolution TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_reports_status ON reports (status, id);

-- جلوگیری از اجرای دوباره‌ی یک آپدیت تلگرام (ریتری)
CREATE TABLE IF NOT EXISTS processed_updates (
  update_id INTEGER PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'done',   -- processing | done
  reserved_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_processed_updates_status
ON processed_updates (status, reserved_at);


-- پیام‌های موقت ربات (نتیجه‌ها و دکمه‌های دفاع) برای پاک‌سازی دقیق.
CREATE TABLE IF NOT EXISTS bot_msgs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id INTEGER NOT NULL,
  message_id INTEGER NOT NULL,
  kind TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_bot_msgs_chat_kind ON bot_msgs (chat_id, kind);

-- پیام ثابت پنل مبارزه؛ افزودن این جدول داده‌های بازی‌های قبلی را تغییر نمی‌دهد.
CREATE TABLE IF NOT EXISTS battle_ui (
  chat_id INTEGER PRIMARY KEY,
  message_id INTEGER NOT NULL
);


-- آخرین بازیکنی که پیام نوبت اختصاصی برایش ارسال شده؛ برای جلوگیری از اعلان تکراری.
CREATE TABLE IF NOT EXISTS battle_turn_ui (
  chat_id INTEGER PRIMARY KEY,
  turn_user INTEGER NOT NULL
);


-- Idempotency ledger for state-changing combat actions; existing game data is untouched.
CREATE TABLE IF NOT EXISTS combat_actions (
  operation_id TEXT PRIMARY KEY,
  chat_id INTEGER NOT NULL,
  actor_id INTEGER NOT NULL,
  action_type TEXT NOT NULL,
  completed INTEGER NOT NULL DEFAULT 0,
  turn_claim INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_combat_actions_chat_created ON combat_actions (chat_id, created_at);

CREATE UNIQUE INDEX IF NOT EXISTS idx_combat_actions_active_turn ON combat_actions (chat_id) WHERE turn_claim=1;

-- همگام‌سازی سقف Catalog پس از هر Deploy فقط یک‌بار برای هر چت اجرا می‌شود.
CREATE TABLE IF NOT EXISTS catalog_sync (
  chat_id INTEGER PRIMARY KEY,
  version TEXT NOT NULL,
  checked_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- شمارنده‌های پنجره‌ی ثابت برای محدودیت نرخ کاربر؛ D1 مرجع مشترک همه‌ی Workerهاست.
CREATE TABLE IF NOT EXISTS rate_limits (
  bucket_key TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rate_limits_window
ON rate_limits (window_start);
