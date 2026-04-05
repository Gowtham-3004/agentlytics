'use strict';

/**
 * Input validation schemas and middleware for the Agentlytics API.
 *
 * Uses zod for schema definition and validation.
 * All schemas are exported for use in tests as well as middleware.
 */

const { z } = require('zod');

// ============================================================
// Known editor names (keep in sync with editors/index.js)
// ============================================================

const KNOWN_EDITORS = [
  'cursor', 'windsurf', 'antigravity', 'claude', 'claude-code',
  'vscode', 'vscode-insiders', 'zed', 'opencode', 'codex',
  'gemini', 'gemini-cli', 'copilot', 'cursor-agent', 'commandcode',
  'goose', 'kiro',
];

// ============================================================
// Reusable field schemas
// ============================================================

const editorSchema = z.string().max(64).optional().nullable();

const dateFromSchema = z
  .string()
  .regex(/^\d+$/, 'dateFrom must be a Unix timestamp in ms')
  .transform(Number)
  .refine((n) => n > 0, 'dateFrom must be positive')
  .optional()
  .nullable();

const dateToSchema = z
  .string()
  .regex(/^\d+$/, 'dateTo must be a Unix timestamp in ms')
  .transform(Number)
  .refine((n) => n > 0, 'dateTo must be positive')
  .optional()
  .nullable();

const limitSchema = z
  .string()
  .regex(/^\d+$/, 'limit must be a non-negative integer')
  .transform(Number)
  .refine((n) => n >= 1 && n <= 10000, 'limit must be between 1 and 10000')
  .optional();

const offsetSchema = z
  .string()
  .regex(/^\d+$/, 'offset must be a non-negative integer')
  .transform(Number)
  .refine((n) => n >= 0, 'offset must be >= 0')
  .optional();

const folderSchema = z
  .string()
  .max(1024, 'folder path too long')
  .optional()
  .nullable();

const searchSchema = z
  .string()
  .max(500, 'search query too long (max 500 chars)')
  .optional()
  .nullable();

// ============================================================
// Endpoint-specific query schemas
// ============================================================

/** Shared date-range + editor filter used by most endpoints */
const dateEditorSchema = z.object({
  editor: editorSchema,
  dateFrom: dateFromSchema,
  dateTo: dateToSchema,
});

/** Schema for /api/chats */
const chatsQuerySchema = z.object({
  editor: editorSchema,
  folder: folderSchema,
  search: searchSchema,
  named: z.enum(['true', 'false']).optional(),
  limit: limitSchema,
  offset: offsetSchema,
  dateFrom: dateFromSchema,
  dateTo: dateToSchema,
});

/** Schema for /api/tool-calls */
const toolCallsQuerySchema = z.object({
  name: z.string().min(1, 'name is required').max(200, 'name too long'),
  folder: folderSchema,
  limit: limitSchema,
});

/** Schema for /api/deep-analytics */
const deepAnalyticsQuerySchema = z.object({
  editor: editorSchema,
  folder: folderSchema,
  limit: z
    .string()
    .regex(/^\d+$/)
    .transform(Number)
    .refine((n) => n >= 1 && n <= 5000, 'limit must be between 1 and 5000')
    .optional(),
  dateFrom: dateFromSchema,
  dateTo: dateToSchema,
});

/** Schema for /api/costs */
const costsQuerySchema = z.object({
  editor: editorSchema,
  folder: folderSchema,
  chatId: z.string().max(256).optional().nullable(),
  dateFrom: dateFromSchema,
  dateTo: dateToSchema,
});

/** Schema for /api/check-ai */
const checkAiQuerySchema = z.object({
  folder: z.string().min(1, 'folder is required').max(1024),
});

/** Schema for /api/artifact-content */
const artifactContentQuerySchema = z.object({
  path: z.string().min(1, 'path is required').max(2048),
});

/** Schema for /api/share-image */
const shareImageQuerySchema = z.object({
  folder: folderSchema,
  showEditors: z.enum(['true', 'false']).optional(),
  showModels: z.enum(['true', 'false']).optional(),
  showCosts: z.enum(['true', 'false']).optional(),
  showTokens: z.enum(['true', 'false']).optional(),
  showHours: z.enum(['true', 'false']).optional(),
  username: z.string().max(64).optional(),
  theme: z.string().max(32).optional(),
});

/** Schema for export endpoints */
const exportQuerySchema = z.object({
  editor: editorSchema,
  folder: folderSchema,
  search: searchSchema,
  named: z.enum(['true', 'false']).optional(),
  dateFrom: dateFromSchema,
  dateTo: dateToSchema,
});

// ============================================================
// Middleware factory
// ============================================================

/**
 * Returns an Express middleware that validates req.query against the given Zod schema.
 * Responds with 400 and structured errors if validation fails.
 *
 * @param {import('zod').ZodSchema} schema - The Zod schema to validate against.
 * @returns {import('express').RequestHandler}
 */
function validateQuery(schema) {
  return (req, res, next) => {
    const result = schema.safeParse(req.query);
    if (!result.success) {
      const details = result.error.errors.map((e) => ({
        field: e.path.join('.'),
        message: e.message,
      }));
      return res.status(400).json({
        error: 'Invalid query parameters',
        code: 'VALIDATION_ERROR',
        details,
      });
    }
    // Attach parsed (coerced) values back onto req.query
    req.validatedQuery = result.data;
    next();
  };
}

/**
 * Returns an Express middleware that validates req.body against the given Zod schema.
 * Responds with 400 and structured errors if validation fails.
 *
 * @param {import('zod').ZodSchema} schema - The Zod schema to validate against.
 * @returns {import('express').RequestHandler}
 */
function validateBody(schema) {
  return (req, res, next) => {
    const result = schema.safeParse(req.body);
    if (!result.success) {
      const details = result.error.errors.map((e) => ({
        field: e.path.join('.'),
        message: e.message,
      }));
      return res.status(400).json({
        error: 'Invalid request body',
        code: 'VALIDATION_ERROR',
        details,
      });
    }
    req.validatedBody = result.data;
    next();
  };
}

module.exports = {
  // Schemas (exported for testing)
  editorSchema,
  dateFromSchema,
  dateToSchema,
  limitSchema,
  offsetSchema,
  folderSchema,
  searchSchema,
  dateEditorSchema,
  chatsQuerySchema,
  toolCallsQuerySchema,
  deepAnalyticsQuerySchema,
  costsQuerySchema,
  checkAiQuerySchema,
  artifactContentQuerySchema,
  shareImageQuerySchema,
  exportQuerySchema,
  KNOWN_EDITORS,
  // Middleware factories
  validateQuery,
  validateBody,
};
