'use strict';

import { describe, it, expect } from 'vitest';

// Use dynamic require so CommonJS modules work under vitest with interopRequireDefault
import { createRequire } from 'module';
const require = createRequire(import.meta.url);

const {
  chatsQuerySchema,
  dateEditorSchema,
  toolCallsQuerySchema,
  deepAnalyticsQuerySchema,
  costsQuerySchema,
  checkAiQuerySchema,
  artifactContentQuerySchema,
  shareImageQuerySchema,
  exportQuerySchema,
  validateQuery,
} = require('../validation');

// ---------------------------------------------------------------------------
// dateEditorSchema
// ---------------------------------------------------------------------------

describe('dateEditorSchema', () => {
  it('accepts empty query', () => {
    const r = dateEditorSchema.safeParse({});
    expect(r.success).toBe(true);
  });

  it('accepts valid editor string', () => {
    const r = dateEditorSchema.safeParse({ editor: 'cursor' });
    expect(r.success).toBe(true);
  });

  it('accepts valid Unix-ms timestamps', () => {
    const r = dateEditorSchema.safeParse({ dateFrom: '1700000000000', dateTo: '1800000000000' });
    expect(r.success).toBe(true);
    expect(r.data.dateFrom).toBe(1700000000000);
  });

  it('rejects non-numeric dateFrom', () => {
    const r = dateEditorSchema.safeParse({ dateFrom: 'tomorrow' });
    expect(r.success).toBe(false);
  });

  it('rejects negative timestamp', () => {
    const r = dateEditorSchema.safeParse({ dateFrom: '-1000' });
    expect(r.success).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// chatsQuerySchema
// ---------------------------------------------------------------------------

describe('chatsQuerySchema', () => {
  it('accepts all valid fields', () => {
    const r = chatsQuerySchema.safeParse({
      editor: 'vscode',
      folder: '/home/user/project',
      search: 'hello world',
      named: 'true',
      limit: '50',
      offset: '0',
      dateFrom: '1700000000000',
      dateTo: '1800000000000',
    });
    expect(r.success).toBe(true);
    expect(r.data.limit).toBe(50);
    expect(r.data.offset).toBe(0);
  });

  it('rejects negative limit', () => {
    const r = chatsQuerySchema.safeParse({ limit: '0' });
    expect(r.success).toBe(false);
  });

  it('rejects limit exceeding maximum', () => {
    const r = chatsQuerySchema.safeParse({ limit: '99999' });
    expect(r.success).toBe(false);
  });

  it('rejects negative offset', () => {
    // offset schema uses regex /^\d+$/ so it only accepts non-negative; '-1' would fail the regex
    const r = chatsQuerySchema.safeParse({ offset: '-1' });
    expect(r.success).toBe(false);
  });

  it('rejects search query longer than 500 chars', () => {
    const r = chatsQuerySchema.safeParse({ search: 'x'.repeat(501) });
    expect(r.success).toBe(false);
  });

  it('accepts empty query', () => {
    const r = chatsQuerySchema.safeParse({});
    expect(r.success).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// toolCallsQuerySchema
// ---------------------------------------------------------------------------

describe('toolCallsQuerySchema', () => {
  it('requires name field', () => {
    const r = toolCallsQuerySchema.safeParse({});
    expect(r.success).toBe(false);
  });

  it('accepts valid name', () => {
    const r = toolCallsQuerySchema.safeParse({ name: 'read_file' });
    expect(r.success).toBe(true);
  });

  it('rejects name longer than 200 chars', () => {
    const r = toolCallsQuerySchema.safeParse({ name: 'x'.repeat(201) });
    expect(r.success).toBe(false);
  });

  it('rejects empty name', () => {
    const r = toolCallsQuerySchema.safeParse({ name: '' });
    expect(r.success).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// checkAiQuerySchema
// ---------------------------------------------------------------------------

describe('checkAiQuerySchema', () => {
  it('requires folder', () => {
    const r = checkAiQuerySchema.safeParse({});
    expect(r.success).toBe(false);
  });

  it('rejects empty folder', () => {
    const r = checkAiQuerySchema.safeParse({ folder: '' });
    expect(r.success).toBe(false);
  });

  it('accepts valid folder path', () => {
    const r = checkAiQuerySchema.safeParse({ folder: '/home/user/project' });
    expect(r.success).toBe(true);
  });

  it('rejects folder path longer than 1024 chars', () => {
    const r = checkAiQuerySchema.safeParse({ folder: '/x'.repeat(513) });
    expect(r.success).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// artifactContentQuerySchema
// ---------------------------------------------------------------------------

describe('artifactContentQuerySchema', () => {
  it('requires path', () => {
    const r = artifactContentQuerySchema.safeParse({});
    expect(r.success).toBe(false);
  });

  it('accepts valid path', () => {
    const r = artifactContentQuerySchema.safeParse({ path: '/home/user/project/.mcp.json' });
    expect(r.success).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// shareImageQuerySchema
// ---------------------------------------------------------------------------

describe('shareImageQuerySchema', () => {
  it('accepts empty query', () => {
    const r = shareImageQuerySchema.safeParse({});
    expect(r.success).toBe(true);
  });

  it('accepts all valid optional fields', () => {
    const r = shareImageQuerySchema.safeParse({
      showEditors: 'true',
      showModels: 'false',
      username: 'alice',
      theme: 'dark',
    });
    expect(r.success).toBe(true);
  });

  it('rejects invalid showEditors value', () => {
    const r = shareImageQuerySchema.safeParse({ showEditors: 'yes' });
    expect(r.success).toBe(false);
  });

  it('rejects username longer than 64 chars', () => {
    const r = shareImageQuerySchema.safeParse({ username: 'x'.repeat(65) });
    expect(r.success).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// validateQuery middleware
// ---------------------------------------------------------------------------

describe('validateQuery middleware', () => {
  it('calls next() on valid input', () => {
    let nextCalled = false;
    const middleware = validateQuery(chatsQuerySchema);
    const req = { query: { limit: '10', offset: '0' } };
    const res = {};
    middleware(req, res, () => { nextCalled = true; });
    expect(nextCalled).toBe(true);
    expect(req.validatedQuery.limit).toBe(10);
  });

  it('returns 400 on invalid input', () => {
    const middleware = validateQuery(chatsQuerySchema);
    const req = { query: { limit: '-5' } };
    let statusCode = null;
    let body = null;
    const res = {
      status(code) { statusCode = code; return this; },
      json(b) { body = b; return this; },
    };
    middleware(req, res, () => {});
    expect(statusCode).toBe(400);
    expect(body.code).toBe('VALIDATION_ERROR');
    expect(Array.isArray(body.details)).toBe(true);
  });
});
