'use strict';

/**
 * Integration tests for server.js Express API.
 *
 * Uses a real (but temporary) SQLite database so there is no ESM/CJS mock
 * interop problem. We point HOME at a temp dir, call cache.initDb(), then
 * test HTTP behaviour against a fully-initialised but empty database.
 *
 * LOG_LEVEL is set to 'silent' before any module is loaded so pino-http
 * doesn't spray output during the test run.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createRequire } from 'module';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import supertest from 'supertest';

// ── Test-environment setup ───────────────────────────────────────────────────
// Must happen before any agentlytics module is required.

const tmpHome = mkdtempSync(join(tmpdir(), 'agentlytics-srv-test-'));
process.env.HOME = tmpHome;
process.env.LOG_LEVEL = 'silent';   // Suppress pino / pino-http output
process.env.NODE_ENV = 'test';

// ── Load modules via CJS (same loader as the production code) ────────────────

const require = createRequire(import.meta.url);
const cache = require('../cache');
const app = require('../server');

// ── Lifecycle ────────────────────────────────────────────────────────────────

beforeAll(() => {
  cache.initDb();   // Creates .agentlytics/cache.db inside tmpHome
});

afterAll(() => {
  rmSync(tmpHome, { recursive: true, force: true });
});

// Helper
const request = () => supertest(app);

// ── Health check ─────────────────────────────────────────────────────────────

describe('GET /api/health', () => {
  it('returns 200 with status ok', async () => {
    const res = await request().get('/api/health');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ok');
    expect(res.body.version).toBeTruthy();
    expect(typeof res.body.uptime).toBe('number');
    expect(res.body.db).toBe('ok');
    expect(res.body.timestamp).toBeTruthy();
  });
});

// ── Security headers ─────────────────────────────────────────────────────────

describe('Security headers', () => {
  it('sets X-Content-Type-Options', async () => {
    const res = await request().get('/api/health');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
  });

  it('sets X-Frame-Options', async () => {
    const res = await request().get('/api/health');
    expect(res.headers['x-frame-options']).toBeTruthy();
  });
});

// ── /api/ping ─────────────────────────────────────────────────────────────────

describe('GET /api/ping', () => {
  it('returns 200 with app name and version', async () => {
    const res = await request().get('/api/ping');
    expect(res.status).toBe(200);
    expect(res.body.app).toBe('agentlytics');
    expect(res.body.version).toBeTruthy();
  });

  it('also responds on versioned route /api/v1/ping', async () => {
    const res = await request().get('/api/v1/ping');
    expect(res.status).toBe(200);
    expect(res.body.app).toBe('agentlytics');
  });

  it('unversioned route carries deprecation header', async () => {
    const res = await request().get('/api/ping');
    expect(res.headers['deprecation']).toBe('true');
    expect(res.headers['x-api-version']).toBe('1');
  });

  it('versioned route has no deprecation header', async () => {
    const res = await request().get('/api/v1/ping');
    expect(res.headers['deprecation']).toBeUndefined();
  });
});

// ── /api/mode ─────────────────────────────────────────────────────────────────

describe('GET /api/mode', () => {
  it('returns mode: local', async () => {
    const res = await request().get('/api/mode');
    expect(res.status).toBe(200);
    expect(res.body.mode).toBe('local');
  });
});

// ── /api/overview ─────────────────────────────────────────────────────────────

describe('GET /api/overview', () => {
  it('returns 200 with numeric fields (empty DB)', async () => {
    const res = await request().get('/api/overview');
    expect(res.status).toBe(200);
    expect(typeof res.body.totalChats).toBe('number');
    expect(res.body.totalChats).toBeGreaterThanOrEqual(0);
  });

  it('accepts valid editor param', async () => {
    const res = await request().get('/api/overview?editor=cursor');
    expect(res.status).toBe(200);
  });

  it('accepts valid date params', async () => {
    const res = await request().get('/api/overview?dateFrom=1700000000000&dateTo=1800000000000');
    expect(res.status).toBe(200);
  });

  it('returns 400 for non-numeric dateFrom', async () => {
    const res = await request().get('/api/overview?dateFrom=notanumber');
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_ERROR');
  });

  it('returns 400 for negative dateFrom', async () => {
    const res = await request().get('/api/overview?dateFrom=-1000');
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_ERROR');
  });
});

// ── /api/chats ────────────────────────────────────────────────────────────────

describe('GET /api/chats', () => {
  it('returns 200 with empty chats array', async () => {
    const res = await request().get('/api/chats');
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.chats)).toBe(true);
    expect(res.body.total).toBe(0);
  });

  it('accepts valid pagination', async () => {
    const res = await request().get('/api/chats?limit=10&offset=0');
    expect(res.status).toBe(200);
  });

  it('returns 400 for limit=0', async () => {
    const res = await request().get('/api/chats?limit=0');
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_ERROR');
  });

  it('returns 400 for limit too high', async () => {
    const res = await request().get('/api/chats?limit=99999');
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_ERROR');
  });

  it('returns 400 for negative offset', async () => {
    const res = await request().get('/api/chats?offset=-1');
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_ERROR');
  });

  it('returns 400 for search query > 500 chars', async () => {
    const res = await request().get(`/api/chats?search=${'x'.repeat(501)}`);
    expect(res.status).toBe(400);
  });
});

// ── /api/chats/:id ────────────────────────────────────────────────────────────

describe('GET /api/chats/:id', () => {
  it('returns 404 for unknown chat id', async () => {
    const res = await request().get('/api/chats/nonexistent-id');
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('NOT_FOUND');
  });
});

// ── /api/tool-calls ───────────────────────────────────────────────────────────

describe('GET /api/tool-calls', () => {
  it('returns 400 without name param', async () => {
    const res = await request().get('/api/tool-calls');
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_ERROR');
  });

  it('returns 200 with valid name (empty result)', async () => {
    const res = await request().get('/api/tool-calls?name=read_file');
    expect(res.status).toBe(200);
  });

  it('returns 400 for name > 200 chars', async () => {
    const res = await request().get(`/api/tool-calls?name=${'x'.repeat(201)}`);
    expect(res.status).toBe(400);
  });
});

// ── POST /api/query ───────────────────────────────────────────────────────────

describe('POST /api/query', () => {
  it('returns 400 without sql body', async () => {
    const res = await request().post('/api/query').send({});
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_ERROR');
  });

  it('returns 403 for non-SELECT sql', async () => {
    const res = await request().post('/api/query').send({ sql: 'DROP TABLE chats' });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('FORBIDDEN');
  });

  it('executes a valid SELECT and returns rows', async () => {
    const res = await request().post('/api/query').send({ sql: 'SELECT 1 AS n' });
    expect(res.status).toBe(200);
    expect(res.body.rows[0].n).toBe(1);
  });
});

// ── API versioning ────────────────────────────────────────────────────────────

describe('API versioning', () => {
  it('/api/v1/overview equals /api/overview response body', async () => {
    const [v1, unversioned] = await Promise.all([
      request().get('/api/v1/overview'),
      request().get('/api/overview'),
    ]);
    expect(v1.status).toBe(200);
    expect(unversioned.status).toBe(200);
    expect(v1.body).toEqual(unversioned.body);
  });

  it('/api/v1/chats returns 200', async () => {
    const res = await request().get('/api/v1/chats');
    expect(res.status).toBe(200);
  });

  it('/api/v1/projects returns 200', async () => {
    const res = await request().get('/api/v1/projects');
    expect(res.status).toBe(200);
  });
});

// ── /api/schema ───────────────────────────────────────────────────────────────

describe('GET /api/schema', () => {
  it('returns tables list with expected tables', async () => {
    const res = await request().get('/api/schema');
    expect(res.status).toBe(200);
    expect(res.body.tables).toContain('chats');
    expect(res.body.tables).toContain('messages');
    expect(res.body.tables).toContain('tool_calls');
  });
});
