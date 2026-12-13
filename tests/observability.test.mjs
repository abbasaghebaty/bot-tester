// Structured operational logging and secret redaction.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  redactSensitive,
  errorSummary,
  serverEvent,
  logDbFailure,
} from '../src/observability.js';
import { first } from '../src/db.js';
import { send } from '../src/telegram.js';

const TOKEN = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw';

function capture(level) {
  const original = console[level];
  const lines = [];
  console[level] = (...args) => lines.push(args.map(String).join(' '));
  return {
    lines,
    restore() { console[level] = original; },
  };
}

test('token-like values are redacted from operational strings', () => {
  const url = `https://api.telegram.org/bot${TOKEN}/sendMessage`;
  const redacted = redactSensitive(url);
  assert.equal(redacted.includes(TOKEN), false);
  assert.equal(redacted.includes('[redacted]'), true);

  assert.equal(redactSensitive(`token=${TOKEN}`).includes(TOKEN), false);
  assert.equal(redactSensitive(`Authorization: Bearer ${TOKEN}`).includes(TOKEN), false);
  assert.equal(redactSensitive(`?token=${TOKEN}&x=1`).includes(TOKEN), false);
});

test('error summaries are bounded and never carry the raw token', () => {
  const summary = errorSummary(new Error(`request to bot${TOKEN} failed`));
  assert.equal(summary.name, 'Error');
  assert.equal(summary.message.includes(TOKEN), false);
  assert.ok(summary.message.length <= 400);
});

test('structured server events are JSON lines without sensitive values', () => {
  const captured = capture('info');
  try {
    serverEvent('sample_event', {
      chat: 1,
      note: `bot${TOKEN}`,
      secret: `token=${TOKEN}`,
    });
  } finally {
    captured.restore();
  }

  assert.equal(captured.lines.length, 1);
  const entry = JSON.parse(captured.lines[0]);
  assert.equal(entry.event, 'sample_event');
  assert.equal(entry.chat, 1);
  assert.equal(captured.lines[0].includes(TOKEN), false);
});

test('D1 failures are logged once with a safe statement fingerprint', async () => {
  const captured = capture('warn');
  try {
    await assert.rejects(
      first({
        prepare() {
          throw new Error('no such table: hidden_values');
        },
      }, 'SELECT * FROM hidden_values WHERE secret=?', TOKEN),
      /no such table/
    );
    // A second identical failure is throttled and must not produce a log storm.
    await assert.rejects(
      first({
        prepare() {
          throw new Error('no such table: hidden_values');
        },
      }, 'SELECT * FROM hidden_values WHERE secret=?', TOKEN),
      /no such table/
    );
  } finally {
    captured.restore();
  }

  assert.equal(captured.lines.length, 1);
  const entry = JSON.parse(captured.lines[0]);
  assert.equal(entry.event, 'db_error');
  assert.equal(entry.schema_issue, true);
  assert.equal(entry.statement, 'SELECT hidden_values');
  assert.equal(captured.lines[0].includes(TOKEN), false);
  assert.equal(captured.lines[0].includes('secret=?'), false);
});

test('a non-schema D1 failure is reported at error level', () => {
  const captured = capture('error');
  try {
    logDbFailure({ operation: 'run', sql: 'UPDATE players SET hp=? WHERE chat_id=?' },
      new Error('D1 storage request failed'));
  } finally {
    captured.restore();
  }

  const entry = JSON.parse(captured.lines[0]);
  assert.equal(entry.event, 'db_error');
  assert.equal(entry.operation, 'run');
  assert.equal(entry.statement, 'UPDATE players');
  assert.equal(entry.error.message, 'D1 storage request failed');
});

test('final Telegram delivery failures produce a structured event', async () => {
  const originalFetch = globalThis.fetch;
  const captured = capture('error');
  globalThis.fetch = async () => {
    throw new Error('network down');
  };

  try {
    await assert.rejects(send({
      BOT_TOKEN: 'test-token',
      TELEGRAM_SEND_INTERVAL_MS: '0',
      TELEGRAM_RETRY_BASE_MS: '1',
      TELEGRAM_MAX_RETRY_WAIT_MS: '5',
    }, 1, 'hello'));

    const events = captured.lines
      .map((line) => { try { return JSON.parse(line); } catch { return null; } })
      .filter(Boolean)
      .filter((entry) => entry.event === 'telegram_api_failure');
    assert.equal(events.length, 1);
    assert.equal(events[0].method, 'sendMessage');
    assert.equal(events[0].error.message.includes('network down'), true);
    assert.equal(events[0].error.delivery, true);
    assert.equal(captured.lines.join('\n').includes('test-token'), false);
  } finally {
    captured.restore();
    if (originalFetch === undefined) delete globalThis.fetch;
    else globalThis.fetch = originalFetch;
  }
});
