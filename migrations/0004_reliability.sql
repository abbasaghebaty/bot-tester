-- Reliability, concurrency and anti-spam support.
-- Additive only: existing game/player/report rows are preserved.

-- Distinguish a player who left the group from a player who was defeated.
-- Turn, victory and targeting logic treat departed players as unavailable,
-- while the historical row (and its HP/NP at departure time) stays intact.
ALTER TABLE players ADD COLUMN departed INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS idx_players_eligible
ON players (chat_id, departed, alive);

-- Track the deployment of the character Catalog per chat. This lets the
-- Worker skip the expensive cap-reconciliation batch on every group command.
CREATE TABLE IF NOT EXISTS catalog_sync (
  chat_id INTEGER PRIMARY KEY,
  version TEXT NOT NULL,
  checked_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Shared fixed-window counters for user-level rate limiting. D1 is the
-- authority, so limits are shared by all Worker instances.
CREATE TABLE IF NOT EXISTS rate_limits (
  bucket_key TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rate_limits_window
ON rate_limits (window_start);

-- Update processing becomes explicit so a crashed Worker leaves an
-- inspectable "processing" reservation instead of an indistinguishable
-- successful one. Existing rows are completed updates.
ALTER TABLE processed_updates ADD COLUMN status TEXT NOT NULL DEFAULT 'done';
ALTER TABLE processed_updates ADD COLUMN reserved_at TEXT;
CREATE INDEX IF NOT EXISTS idx_processed_updates_status
ON processed_updates (status, reserved_at);

-- Collapse accidental duplicate pending selection requests for the same
-- user/session before enforcing the invariant. The newest request wins.
UPDATE character_selection_requests
SET status='cancelled'
WHERE status='pending'
  AND rowid NOT IN (
    SELECT MAX(rowid)
    FROM character_selection_requests
    WHERE status='pending'
    GROUP BY chat_id, user_id, session_id
  );

CREATE UNIQUE INDEX IF NOT EXISTS idx_selection_requests_one_pending
ON character_selection_requests (chat_id, user_id, session_id)
WHERE status='pending';
