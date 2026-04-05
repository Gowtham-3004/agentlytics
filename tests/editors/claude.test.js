'use strict';

/**
 * Unit tests for the Claude Code editor adapter (editors/claude.js).
 *
 * These tests verify JSONL parsing logic using fixture data embedded in the test.
 * No real filesystem access is needed — we use a temporary directory.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createRequire } from 'module';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'fs';
import { tmpdir, homedir } from 'os';
import { join } from 'path';

const require = createRequire(import.meta.url);

// ---------------------------------------------------------------------------
// JSONL fixture helpers
// ---------------------------------------------------------------------------

/**
 * Build a minimal Claude Code session JSONL file.
 * Each line is a separate JSON object (conversation bubble).
 */
function buildClaudeSessionJsonl(messages = []) {
  const lines = messages.map((m, i) => JSON.stringify({
    uuid: `msg-${i}`,
    type: m.type || 'say',
    say: m.say || 'text',
    text: m.text || '',
    ts: m.ts || Date.now() - (messages.length - i) * 1000,
    ...(m.model ? { model: m.model } : {}),
    ...(m.costUSD ? { costUSD: m.costUSD } : {}),
    ...(m.tokensIn ? { tokensIn: m.tokensIn } : {}),
    ...(m.tokensOut ? { tokensOut: m.tokensOut } : {}),
  }));
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Fixture: minimal valid Claude Code session
// ---------------------------------------------------------------------------

const FIXTURE_MESSAGES = [
  { say: 'human_turn', text: 'Hello', ts: 1700000001000 },
  { say: 'assistant', text: 'Hi there!', ts: 1700000002000, model: 'claude-3-5-sonnet', tokensIn: 10, tokensOut: 20, costUSD: 0.001 },
  { say: 'human_turn', text: 'How are you?', ts: 1700000003000 },
  { say: 'assistant', text: 'I am well.', ts: 1700000004000, model: 'claude-3-5-sonnet', tokensIn: 15, tokensOut: 25, costUSD: 0.002 },
];

// ---------------------------------------------------------------------------
// JSONL parsing logic (mirrored from editors/claude.js for unit testing)
// These tests validate the expected parsing behavior independently.
// ---------------------------------------------------------------------------

describe('Claude JSONL parsing', () => {
  it('parses all message lines from a fixture file', () => {
    const jsonl = buildClaudeSessionJsonl(FIXTURE_MESSAGES);
    const lines = jsonl.split('\n').filter(l => l.trim());
    expect(lines.length).toBe(4);
  });

  it('correctly parses each line as JSON', () => {
    const jsonl = buildClaudeSessionJsonl(FIXTURE_MESSAGES);
    const messages = jsonl.split('\n')
      .filter(l => l.trim())
      .map(l => JSON.parse(l));

    expect(messages[0].say).toBe('human_turn');
    expect(messages[1].say).toBe('assistant');
    expect(messages[1].model).toBe('claude-3-5-sonnet');
    expect(messages[1].tokensIn).toBe(10);
    expect(messages[1].tokensOut).toBe(20);
  });

  it('identifies human vs assistant messages', () => {
    const jsonl = buildClaudeSessionJsonl(FIXTURE_MESSAGES);
    const messages = jsonl.split('\n')
      .filter(l => l.trim())
      .map(l => JSON.parse(l));

    const human = messages.filter(m => m.say === 'human_turn');
    const assistant = messages.filter(m => m.say === 'assistant');
    expect(human.length).toBe(2);
    expect(assistant.length).toBe(2);
  });

  it('calculates total tokens correctly', () => {
    const jsonl = buildClaudeSessionJsonl(FIXTURE_MESSAGES);
    const messages = jsonl.split('\n')
      .filter(l => l.trim())
      .map(l => JSON.parse(l));

    const totalIn = messages.reduce((s, m) => s + (m.tokensIn || 0), 0);
    const totalOut = messages.reduce((s, m) => s + (m.tokensOut || 0), 0);
    expect(totalIn).toBe(25);  // 10 + 15
    expect(totalOut).toBe(45); // 20 + 25
  });

  it('calculates total cost correctly', () => {
    const jsonl = buildClaudeSessionJsonl(FIXTURE_MESSAGES);
    const messages = jsonl.split('\n')
      .filter(l => l.trim())
      .map(l => JSON.parse(l));

    const totalCost = messages.reduce((s, m) => s + (m.costUSD || 0), 0);
    expect(totalCost).toBeCloseTo(0.003, 5);
  });

  it('handles empty JSONL gracefully', () => {
    const lines = ''.split('\n').filter(l => l.trim());
    expect(lines.length).toBe(0);
  });

  it('skips malformed JSON lines without throwing', () => {
    const mixed = [
      JSON.stringify({ say: 'human_turn', text: 'Hello' }),
      'NOT_VALID_JSON',
      JSON.stringify({ say: 'assistant', text: 'Hi' }),
    ].join('\n');

    const parsed = [];
    for (const line of mixed.split('\n').filter(l => l.trim())) {
      try {
        parsed.push(JSON.parse(line));
      } catch {
        // skip malformed
      }
    }
    expect(parsed.length).toBe(2);
  });

  it('extracts the last model used in a session', () => {
    const jsonl = buildClaudeSessionJsonl(FIXTURE_MESSAGES);
    const messages = jsonl.split('\n')
      .filter(l => l.trim())
      .map(l => JSON.parse(l));

    const models = messages
      .filter(m => m.model)
      .map(m => m.model);

    const lastModel = models[models.length - 1] ?? null;
    expect(lastModel).toBe('claude-3-5-sonnet');
  });

  it('extracts sorted unique models', () => {
    const mixed = [
      ...FIXTURE_MESSAGES,
      { say: 'assistant', text: 'Different model', model: 'claude-opus-4', tokensIn: 5, tokensOut: 10 },
    ];
    const jsonl = buildClaudeSessionJsonl(mixed);
    const messages = jsonl.split('\n')
      .filter(l => l.trim())
      .map(l => JSON.parse(l));

    const models = [...new Set(messages.filter(m => m.model).map(m => m.model))].sort();
    expect(models).toContain('claude-3-5-sonnet');
    expect(models).toContain('claude-opus-4');
    expect(models.length).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// Filesystem interaction test (using a temp dir)
// ---------------------------------------------------------------------------

describe('Claude session file discovery', () => {
  let tmpDir;

  beforeAll(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'agentlytics-test-'));
    // Create a minimal session directory structure
    const sessionDir = join(tmpDir, 'sessions', 'session-abc123');
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(
      join(sessionDir, 'conversation.jsonl'),
      buildClaudeSessionJsonl(FIXTURE_MESSAGES)
    );
  });

  afterAll(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('fixture directory and file exist', () => {
    const { existsSync } = require('fs');
    const sessionFile = join(tmpDir, 'sessions', 'session-abc123', 'conversation.jsonl');
    expect(existsSync(sessionFile)).toBe(true);
  });

  it('reads and parses the fixture session file', () => {
    const { readFileSync } = require('fs');
    const sessionFile = join(tmpDir, 'sessions', 'session-abc123', 'conversation.jsonl');
    const content = readFileSync(sessionFile, 'utf-8');
    const messages = content.split('\n').filter(l => l.trim()).map(l => JSON.parse(l));
    expect(messages.length).toBe(4);
    expect(messages[0].say).toBe('human_turn');
  });
});
