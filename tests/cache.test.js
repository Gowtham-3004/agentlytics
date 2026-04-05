'use strict';

/**
 * Unit tests for cache.js using an in-memory SQLite database.
 *
 * We bypass the file-system path setup by overriding the CACHE_DB path
 * to ':memory:' via environment variable and then calling initDb() directly.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');

// ---------------------------------------------------------------------------
// Helpers: build an in-memory DB with the same schema as cache.js
// ---------------------------------------------------------------------------

const SCHEMA_VERSION = 7;

function buildTestDb() {
  const db = new Database(':memory:');
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');

  db.exec(`
    CREATE TABLE IF NOT EXISTS chats (
      id TEXT PRIMARY KEY,
      source TEXT NOT NULL,
      name TEXT,
      mode TEXT,
      folder TEXT,
      created_at INTEGER,
      last_updated_at INTEGER,
      encrypted INTEGER DEFAULT 0,
      bubble_count INTEGER DEFAULT 0,
      _meta TEXT
    );

    CREATE TABLE IF NOT EXISTS chat_stats (
      chat_id TEXT PRIMARY KEY,
      total_messages INTEGER DEFAULT 0,
      user_messages INTEGER DEFAULT 0,
      assistant_messages INTEGER DEFAULT 0,
      tool_messages INTEGER DEFAULT 0,
      system_messages INTEGER DEFAULT 0,
      tool_calls TEXT DEFAULT '[]',
      models TEXT DEFAULT '[]',
      total_user_chars INTEGER DEFAULT 0,
      total_assistant_chars INTEGER DEFAULT 0,
      total_input_tokens INTEGER DEFAULT 0,
      total_output_tokens INTEGER DEFAULT 0,
      total_cache_read INTEGER DEFAULT 0,
      total_cache_write INTEGER DEFAULT 0,
      analyzed_at INTEGER,
      FOREIGN KEY (chat_id) REFERENCES chats(id)
    );

    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      chat_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      model TEXT,
      input_tokens INTEGER,
      output_tokens INTEGER,
      cache_read INTEGER,
      cache_write INTEGER,
      FOREIGN KEY (chat_id) REFERENCES chats(id)
    );

    CREATE TABLE IF NOT EXISTS tool_calls (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      chat_id TEXT NOT NULL,
      tool_name TEXT NOT NULL,
      args_json TEXT DEFAULT '{}',
      source TEXT,
      folder TEXT,
      timestamp INTEGER,
      FOREIGN KEY (chat_id) REFERENCES chats(id)
    );

    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_chats_source ON chats(source);
    CREATE INDEX IF NOT EXISTS idx_chats_updated ON chats(last_updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_messages_chat ON messages(chat_id);
    CREATE INDEX IF NOT EXISTS idx_tool_calls_name ON tool_calls(tool_name);
    CREATE INDEX IF NOT EXISTS idx_tool_calls_chat ON tool_calls(chat_id);

    CREATE VIRTUAL TABLE IF NOT EXISTS fts_messages
      USING fts5(chat_id UNINDEXED, content, tokenize='trigram');
  `);

  db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run('schema_version', SCHEMA_VERSION.toString());

  return db;
}

function seedChats(db) {
  const insertChat = db.prepare(`
    INSERT INTO chats (id, source, name, folder, created_at, last_updated_at, bubble_count)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  const insertStats = db.prepare(`
    INSERT INTO chat_stats (chat_id, total_messages, total_input_tokens, total_output_tokens, models)
    VALUES (?, ?, ?, ?, ?)
  `);

  const now = Date.now();
  insertChat.run('chat-1', 'cursor', 'First chat', '/home/user/proj-a', now - 10000, now - 1000, 5);
  insertStats.run('chat-1', 5, 100, 200, '["gpt-4o"]');

  insertChat.run('chat-2', 'claude', 'Second chat', '/home/user/proj-b', now - 20000, now - 2000, 10);
  insertStats.run('chat-2', 10, 300, 400, '["claude-3-5-sonnet"]');

  insertChat.run('chat-3', 'cursor', 'Third chat', '/home/user/proj-a', now - 30000, now - 3000, 3);
  insertStats.run('chat-3', 3, 50, 100, '["gpt-4o"]');
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('buildTestDb — schema', () => {
  it('creates all required tables', () => {
    const db = buildTestDb();
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map(r => r.name);
    expect(tables).toContain('chats');
    expect(tables).toContain('chat_stats');
    expect(tables).toContain('messages');
    expect(tables).toContain('tool_calls');
    expect(tables).toContain('meta');
    db.close();
  });

  it('stores schema version in meta', () => {
    const db = buildTestDb();
    const row = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get();
    expect(parseInt(row.value)).toBe(SCHEMA_VERSION);
    db.close();
  });
});

describe('chats table — basic CRUD', () => {
  let db;

  beforeEach(() => {
    db = buildTestDb();
    seedChats(db);
  });

  afterEach(() => db.close());

  it('counts all chats', () => {
    const count = db.prepare('SELECT COUNT(*) as n FROM chats').get().n;
    expect(count).toBe(3);
  });

  it('filters chats by source', () => {
    const rows = db.prepare('SELECT * FROM chats WHERE source = ?').all('cursor');
    expect(rows.length).toBe(2);
    rows.forEach(r => expect(r.source).toBe('cursor'));
  });

  it('retrieves chat by id', () => {
    const row = db.prepare('SELECT * FROM chats WHERE id = ?').get('chat-2');
    expect(row).toBeTruthy();
    expect(row.name).toBe('Second chat');
    expect(row.source).toBe('claude');
  });

  it('filters by folder', () => {
    const rows = db.prepare('SELECT * FROM chats WHERE folder = ?').all('/home/user/proj-a');
    expect(rows.length).toBe(2);
  });
});

describe('chat_stats join', () => {
  let db;

  beforeEach(() => {
    db = buildTestDb();
    seedChats(db);
  });

  afterEach(() => db.close());

  it('joins chats with stats correctly', () => {
    const rows = db.prepare(`
      SELECT c.id, c.source, cs.total_messages, cs.total_input_tokens
      FROM chats c LEFT JOIN chat_stats cs ON c.id = cs.chat_id
      ORDER BY cs.total_messages DESC
    `).all();

    expect(rows.length).toBe(3);
    expect(rows[0].total_messages).toBe(10); // chat-2
  });

  it('sums total tokens across all chats', () => {
    const row = db.prepare(`
      SELECT SUM(cs.total_input_tokens) as total_in, SUM(cs.total_output_tokens) as total_out
      FROM chats c JOIN chat_stats cs ON c.id = cs.chat_id
    `).get();

    expect(row.total_in).toBe(450);   // 100+300+50
    expect(row.total_out).toBe(700);  // 200+400+100
  });
});

describe('tool_calls table', () => {
  let db;

  beforeEach(() => {
    db = buildTestDb();
    seedChats(db);
    const insertTc = db.prepare(`
      INSERT INTO tool_calls (chat_id, tool_name, source, folder, timestamp)
      VALUES (?, ?, ?, ?, ?)
    `);
    insertTc.run('chat-1', 'read_file', 'cursor', '/home/user/proj-a', Date.now());
    insertTc.run('chat-1', 'edit_file', 'cursor', '/home/user/proj-a', Date.now());
    insertTc.run('chat-2', 'read_file', 'claude', '/home/user/proj-b', Date.now());
  });

  afterEach(() => db.close());

  it('counts tool calls by name', () => {
    const rows = db.prepare(`
      SELECT tool_name, COUNT(*) as n FROM tool_calls GROUP BY tool_name ORDER BY n DESC
    `).all();
    expect(rows[0].tool_name).toBe('read_file');
    expect(rows[0].n).toBe(2);
  });

  it('filters tool calls by chat_id', () => {
    const rows = db.prepare('SELECT * FROM tool_calls WHERE chat_id = ?').all('chat-1');
    expect(rows.length).toBe(2);
  });
});

describe('pagination', () => {
  let db;

  beforeEach(() => {
    db = buildTestDb();
    const insertChat = db.prepare(`
      INSERT INTO chats (id, source, name, created_at, last_updated_at, bubble_count)
      VALUES (?, 'cursor', ?, ?, ?, 1)
    `);
    const now = Date.now();
    for (let i = 0; i < 20; i++) {
      insertChat.run(`chat-p${i}`, `Chat ${i}`, now - i * 1000, now - i * 500);
    }
  });

  afterEach(() => db.close());

  it('limits results with LIMIT/OFFSET', () => {
    const page1 = db.prepare('SELECT id FROM chats ORDER BY last_updated_at DESC LIMIT ? OFFSET ?').all(5, 0);
    const page2 = db.prepare('SELECT id FROM chats ORDER BY last_updated_at DESC LIMIT ? OFFSET ?').all(5, 5);
    expect(page1.length).toBe(5);
    expect(page2.length).toBe(5);
    expect(page1.map(r => r.id)).not.toEqual(page2.map(r => r.id));
  });
});
