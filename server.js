'use strict';

const express = require('express');
const path = require('path');
const fs = require('fs');
const os = require('os');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const pinoHttp = require('pino-http');
const cache = require('./cache');
const logger = require('./logger');
const { generateShareSvg } = require('./share-image');
const {
  validateQuery,
  validateBody,
  chatsQuerySchema,
  dateEditorSchema,
  toolCallsQuerySchema,
  deepAnalyticsQuerySchema,
  costsQuerySchema,
  checkAiQuerySchema,
  artifactContentQuerySchema,
  shareImageQuerySchema,
  exportQuerySchema,
} = require('./validation');
const { version } = require('./package.json');

const app = express();

// ============================================================
// Security & observability middleware
// ============================================================

// Security headers (X-Content-Type-Options, X-Frame-Options, etc.)
// Disable contentSecurityPolicy for the local SPA — it uses inline scripts via Vite
app.use(helmet({ contentSecurityPolicy: false }));

// Structured HTTP request logging
app.use(pinoHttp({
  logger,
  // Don't log health check polls at info level — they're noisy
  customLogLevel(req, res, err) {
    if (res.statusCode >= 500 || err) return 'error';
    if (req.url === '/api/health') return 'trace';
    return 'info';
  },
  serializers: {
    req(req) { return { method: req.method, url: req.url, remoteAddress: req.remoteAddress }; },
    res(res) { return { statusCode: res.statusCode }; },
  },
}));

// General API rate limiter — 300 requests/min per IP
const apiLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 300,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests', code: 'RATE_LIMITED' },
});
app.use('/api/', apiLimiter);

// CORS — allow only localhost origins (the embedded UI and dev server)
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (!origin || /^https?:\/\/localhost(:\d+)?$/.test(origin)) {
    if (origin) res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  }
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// ============================================================
// Config: ~/.agentlytics/config.json
// ============================================================

const CONFIG_PATH = path.join(os.homedir(), '.agentlytics', 'config.json');

/**
 * @returns {Record<string, any>}
 */
function readConfig() {
  try { return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf-8')); } catch { return {}; }
}

/**
 * @param {Record<string, any>} config
 */
function writeConfig(config) {
  const dir = path.dirname(CONFIG_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2));
}

/** @returns {string[]} */
function getHiddenFolders() {
  return readConfig().hiddenProjects || [];
}

// Pricing freshness check
const PRICING_PATH = path.join(__dirname, 'pricing.json');
/**
 * @returns {{ stale: boolean, staleDays?: number, lastVerified?: string }}
 */
function getPricingFreshness() {
  try {
    const { _meta } = JSON.parse(fs.readFileSync(PRICING_PATH, 'utf-8'));
    const lastVerified = _meta?.lastVerified; // "YYYY-MM"
    if (!lastVerified) return { stale: false };
    const [y, m] = lastVerified.split('-').map(Number);
    const verifiedDate = new Date(y, m - 1, 1);
    const staleDays = Math.floor((Date.now() - verifiedDate.getTime()) / 86400000);
    return { stale: staleDays > 60, staleDays, lastVerified };
  } catch { return { stale: false }; }
}

/**
 * Build a simple CSV string from an array of row objects.
 * @param {Record<string, any>[]} rows
 * @param {string[]} keys
 * @returns {string}
 */
function toCsv(rows, keys) {
  const header = keys.join(',');
  const lines = rows.map(r => keys.map(k => JSON.stringify(r[k] ?? '')).join(','));
  return [header, ...lines].join('\n');
}

// ============================================================
// API versioning helper
// ============================================================

/**
 * Register a route on both the unversioned (/api/*) and versioned (/api/v1/*) paths.
 * Unversioned routes carry a deprecation hint header pointing clients to /api/v1/*.
 *
 * @param {'get'|'post'|'put'|'delete'} method
 * @param {string} subPath  — path segment after /api, e.g. '/chats'
 * @param {...import('express').RequestHandler} handlers
 */
function apiRoute(method, subPath, ...handlers) {
  // Versioned route (canonical, no deprecation header)
  app[method](`/api/v1${subPath}`, ...handlers);

  // Unversioned route (backward-compat, adds deprecation hint)
  app[method](`/api${subPath}`, (req, res, next) => {
    res.setHeader('X-API-Version', '1');
    res.setHeader('Deprecation', 'true');
    res.setHeader('Link', `</api/v1${subPath}>; rel="successor-version"`);
    next();
  }, ...handlers);
}

// ============================================================
// Helper: parse date query params into Unix ms timestamps
// ============================================================

/**
 * @param {Record<string, string>} query
 * @returns {{ dateFrom?: number|null, dateTo?: number|null }}
 */
function parseDateOpts(query) {
  const opts = {};
  if (query.dateFrom) opts.dateFrom = parseInt(query.dateFrom) || null;
  if (query.dateTo) opts.dateTo = parseInt(query.dateTo) || null;
  return opts;
}

// ============================================================
// Health & meta endpoints (no versioning on health)
// ============================================================

/**
 * GET /api/health
 * Returns service health status. Safe to call without auth.
 */
app.get('/api/health', (req, res) => {
  let dbStatus = 'ok';
  try {
    const db = cache.getDb();
    if (!db) {
      dbStatus = 'not_initialized';
    } else {
      db.prepare('SELECT 1').get();
    }
  } catch (err) {
    dbStatus = 'error';
    logger.warn({ err }, 'Health check: DB error');
  }

  const status = dbStatus === 'ok' ? 'ok' : 'degraded';
  res.status(status === 'ok' ? 200 : 503).json({
    status,
    version,
    uptime: Math.floor(process.uptime()),
    db: dbStatus,
    timestamp: new Date().toISOString(),
  });
});

apiRoute('get', '/ping', (req, res) => {
  res.json({ app: 'agentlytics', pid: process.pid, version });
});

apiRoute('get', '/mode', (req, res) => {
  res.json({ mode: 'local' });
});

// ============================================================
// Analytics endpoints
// ============================================================

apiRoute('get', '/overview', validateQuery(dateEditorSchema), (req, res) => {
  try {
    const q = req.validatedQuery || req.query;
    const opts = { editor: q.editor || null, ...parseDateOpts(q), hiddenFolders: getHiddenFolders() };
    res.json(cache.getCachedOverview(opts));
  } catch (err) {
    logger.error({ err, url: req.url }, 'overview error');
    res.status(500).json({ error: 'Failed to fetch overview', code: 'INTERNAL_ERROR' });
  }
});

apiRoute('get', '/daily-activity', validateQuery(dateEditorSchema), (req, res) => {
  try {
    const q = req.validatedQuery || req.query;
    const opts = { editor: q.editor || null, ...parseDateOpts(q), hiddenFolders: getHiddenFolders() };
    res.json(cache.getCachedDailyActivity(opts));
  } catch (err) {
    logger.error({ err, url: req.url }, 'daily-activity error');
    res.status(500).json({ error: 'Failed to fetch daily activity', code: 'INTERNAL_ERROR' });
  }
});

apiRoute('get', '/chats', validateQuery(chatsQuerySchema), (req, res) => {
  try {
    const q = req.validatedQuery || req.query;
    const opts = {
      editor: q.editor || null,
      folder: q.folder || null,
      search: q.search || null,
      named: q.named !== 'false',
      limit: q.limit ? parseInt(q.limit) : 200,
      offset: q.offset ? parseInt(q.offset) : 0,
      ...parseDateOpts(q),
      hiddenFolders: getHiddenFolders(),
    };
    const total = cache.countCachedChats(opts);
    const rows = cache.getCachedChats(opts);
    res.json({
      total,
      chats: rows.map(c => ({
        id: c.id,
        source: c.source,
        name: c.name,
        mode: c.mode,
        folder: c.folder,
        createdAt: c.created_at,
        lastUpdatedAt: c.last_updated_at,
        encrypted: !!c.encrypted,
        bubbleCount: c.bubble_count,
        topModel: c.top_model || null,
        cost: c.cost || 0,
        durationMs: c.duration_ms || 0,
      })),
    });
  } catch (err) {
    logger.error({ err, url: req.url }, 'chats error');
    res.status(500).json({ error: 'Failed to fetch chats', code: 'INTERNAL_ERROR' });
  }
});

apiRoute('get', '/chats/:id', (req, res) => {
  try {
    const result = cache.getCachedChat(req.params.id);
    if (!result) return res.status(404).json({ error: 'Chat not found', code: 'NOT_FOUND' });
    res.json(result);
  } catch (err) {
    logger.error({ err, chatId: req.params.id }, 'chats/:id error');
    res.status(500).json({ error: 'Failed to fetch chat', code: 'INTERNAL_ERROR' });
  }
});

apiRoute('get', '/chats/:id/markdown', (req, res) => {
  try {
    const result = cache.getCachedChat(req.params.id);
    if (!result) return res.status(404).json({ error: 'Chat not found', code: 'NOT_FOUND' });

    const lines = [];
    const title = result.name || 'Untitled Session';
    lines.push(`# ${title}\n`);

    const meta = [];
    if (result.source) meta.push(`**Editor:** ${result.source}`);
    if (result.mode) meta.push(`**Mode:** ${result.mode}`);
    if (result.folder) meta.push(`**Project:** ${result.folder}`);
    if (result.createdAt) meta.push(`**Created:** ${new Date(result.createdAt).toISOString()}`);
    if (result.lastUpdatedAt) meta.push(`**Updated:** ${new Date(result.lastUpdatedAt).toISOString()}`);
    if (result.stats) {
      meta.push(`**Messages:** ${result.stats.totalMessages}`);
      if (result.stats.totalInputTokens) meta.push(`**Input Tokens:** ${result.stats.totalInputTokens}`);
      if (result.stats.totalOutputTokens) meta.push(`**Output Tokens:** ${result.stats.totalOutputTokens}`);
      const models = [...new Set(result.stats.models || [])];
      if (models.length > 0) meta.push(`**Models:** ${models.join(', ')}`);
    }
    if (meta.length > 0) lines.push(meta.join('  \n') + '\n');

    lines.push('---\n');

    for (const msg of result.messages) {
      const label = msg.role === 'user' ? '## User' : msg.role === 'assistant' ? '## Assistant' : `## ${msg.role.charAt(0).toUpperCase() + msg.role.slice(1)}`;
      const modelTag = msg.model ? ` *(${msg.model})*` : '';
      lines.push(`${label}${modelTag}\n`);
      lines.push(msg.content + '\n');
    }

    const md = lines.join('\n');
    const filename = title.replace(/[^a-zA-Z0-9_-]/g, '_').substring(0, 80) + '.md';
    res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(md);
  } catch (err) {
    logger.error({ err, chatId: req.params.id }, 'chats/:id/markdown error');
    res.status(500).json({ error: 'Failed to generate markdown', code: 'INTERNAL_ERROR' });
  }
});

apiRoute('get', '/projects', validateQuery(dateEditorSchema), (req, res) => {
  try {
    const q = req.validatedQuery || req.query;
    res.json(cache.getCachedProjects({ ...parseDateOpts(q), hiddenFolders: getHiddenFolders() }));
  } catch (err) {
    logger.error({ err, url: req.url }, 'projects error');
    res.status(500).json({ error: 'Failed to fetch projects', code: 'INTERNAL_ERROR' });
  }
});

apiRoute('get', '/deep-analytics', validateQuery(deepAnalyticsQuerySchema), (req, res) => {
  try {
    const q = req.validatedQuery || req.query;
    const opts = {
      editor: q.editor || null,
      folder: q.folder || null,
      limit: Math.min(parseInt(q.limit) || 500, 5000),
      ...parseDateOpts(q),
      hiddenFolders: getHiddenFolders(),
    };
    res.json(cache.getCachedDeepAnalytics(opts));
  } catch (err) {
    logger.error({ err, url: req.url }, 'deep-analytics error');
    res.status(500).json({ error: 'Failed to fetch deep analytics', code: 'INTERNAL_ERROR' });
  }
});

apiRoute('get', '/dashboard-stats', validateQuery(dateEditorSchema), (req, res) => {
  try {
    const q = req.validatedQuery || req.query;
    const opts = { editor: q.editor || null, ...parseDateOpts(q), hiddenFolders: getHiddenFolders() };
    res.json(cache.getCachedDashboardStats(opts));
  } catch (err) {
    logger.error({ err, url: req.url }, 'dashboard-stats error');
    res.status(500).json({ error: 'Failed to fetch dashboard stats', code: 'INTERNAL_ERROR' });
  }
});

apiRoute('get', '/cost-analytics', validateQuery(dateEditorSchema), (req, res) => {
  try {
    const q = req.validatedQuery || req.query;
    const opts = { editor: q.editor || null, ...parseDateOpts(q), hiddenFolders: getHiddenFolders() };
    res.json(cache.getCostAnalytics(opts));
  } catch (err) {
    logger.error({ err, url: req.url }, 'cost-analytics error');
    res.status(500).json({ error: 'Failed to fetch cost analytics', code: 'INTERNAL_ERROR' });
  }
});

apiRoute('get', '/costs', validateQuery(costsQuerySchema), (req, res) => {
  try {
    const q = req.validatedQuery || req.query;
    const opts = {
      editor: q.editor || null,
      folder: q.folder || null,
      chatId: q.chatId || null,
      ...parseDateOpts(q),
      hiddenFolders: getHiddenFolders(),
    };
    res.json(cache.getCostBreakdown(opts));
  } catch (err) {
    logger.error({ err, url: req.url }, 'costs error');
    res.status(500).json({ error: 'Failed to fetch costs', code: 'INTERNAL_ERROR' });
  }
});

apiRoute('get', '/tool-calls', validateQuery(toolCallsQuerySchema), (req, res) => {
  try {
    const q = req.validatedQuery || req.query;
    const opts = {
      limit: Math.min(parseInt(q.limit) || 200, 1000),
      folder: q.folder || null,
    };
    res.json(cache.getCachedToolCalls(q.name, opts));
  } catch (err) {
    logger.error({ err, url: req.url }, 'tool-calls error');
    res.status(500).json({ error: 'Failed to fetch tool calls', code: 'INTERNAL_ERROR' });
  }
});

apiRoute('post', '/query', (req, res) => {
  try {
    const { sql } = req.body;
    if (!sql || typeof sql !== 'string') {
      return res.status(400).json({ error: 'sql string required', code: 'VALIDATION_ERROR' });
    }
    // Only allow SELECT / PRAGMA / EXPLAIN / WITH statements
    const trimmed = sql.trim().replace(/^--.*$/gm, '').trim();
    const first = trimmed.split(/\s+/)[0].toUpperCase();
    if (!['SELECT', 'PRAGMA', 'EXPLAIN', 'WITH'].includes(first)) {
      return res.status(403).json({ error: 'Only SELECT queries are allowed', code: 'FORBIDDEN' });
    }
    const db = cache.getDb();
    if (!db) return res.status(500).json({ error: 'Database not initialized', code: 'INTERNAL_ERROR' });
    const stmt = db.prepare(sql);
    const rows = stmt.all();
    const columns = rows.length > 0 ? Object.keys(rows[0]) : [];
    res.json({ columns, rows, count: rows.length });
  } catch (err) {
    logger.error({ err }, 'query error');
    res.status(400).json({ error: err.message, code: 'QUERY_ERROR' });
  }
});

apiRoute('get', '/schema', (req, res) => {
  try {
    const db = cache.getDb();
    if (!db) return res.status(500).json({ error: 'Database not initialized', code: 'INTERNAL_ERROR' });
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all();
    const schema = {};
    for (const { name } of tables) {
      schema[name] = db.prepare(`PRAGMA table_info(${name})`).all();
    }
    res.json({ tables: tables.map(t => t.name), schema });
  } catch (err) {
    logger.error({ err }, 'schema error');
    res.status(500).json({ error: 'Failed to fetch schema', code: 'INTERNAL_ERROR' });
  }
});

apiRoute('get', '/share-image', validateQuery(shareImageQuerySchema), (req, res) => {
  try {
    const q = req.validatedQuery || req.query;
    const filterOpts = { hiddenFolders: getHiddenFolders() };
    if (q.folder) filterOpts.folder = q.folder;
    const overview = cache.getCachedOverview(filterOpts);
    const stats = cache.getCachedDashboardStats(filterOpts);
    const costs = cache.getCostAnalytics(filterOpts);
    const opts = {};
    if (q.showEditors !== undefined) opts.showEditors = q.showEditors !== 'false';
    if (q.showModels !== undefined) opts.showModels = q.showModels !== 'false';
    if (q.showCosts !== undefined) opts.showCosts = q.showCosts !== 'false';
    if (q.showTokens !== undefined) opts.showTokens = q.showTokens !== 'false';
    if (q.showHours !== undefined) opts.showHours = q.showHours !== 'false';
    if (q.username) opts.username = q.username;
    if (q.theme) opts.theme = q.theme;
    if (q.folder) opts.folder = q.folder;
    const svg = generateShareSvg(overview, stats, costs, opts);
    res.setHeader('Content-Type', 'image/svg+xml');
    res.send(svg);
  } catch (err) {
    logger.error({ err }, 'share-image error');
    res.status(500).json({ error: 'Failed to generate share image', code: 'INTERNAL_ERROR' });
  }
});

apiRoute('get', '/usage', async (req, res) => {
  try {
    const { getAllUsage } = require('./editors');
    const usage = await getAllUsage();
    res.json(usage);
  } catch (err) {
    logger.error({ err }, 'usage error');
    res.status(500).json({ error: 'Failed to fetch usage', code: 'INTERNAL_ERROR' });
  }
});

apiRoute('get', '/refetch', async (req, res) => {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
  });
  try {
    const cfg = readConfig();
    const result = await cache.resetAndRescanAsync((progress) => {
      res.write(`data: ${JSON.stringify(progress)}\n\n`);
    }, { disabledEditors: cfg.disabledEditors || [] });
    res.write(`data: ${JSON.stringify({ done: true, total: result.total, analyzed: result.analyzed })}\n\n`);
  } catch (err) {
    logger.error({ err }, 'refetch error');
    res.write(`data: ${JSON.stringify({ error: err.message })}\n\n`);
  }
  res.end();
});

// ============================================================
// Config endpoints
// ============================================================

apiRoute('get', '/config', (req, res) => {
  res.json({ ...readConfig(), pricingFreshness: getPricingFreshness() });
});

apiRoute('put', '/config', (req, res) => {
  try {
    const config = readConfig();
    Object.assign(config, req.body);
    writeConfig(config);
    logger.info({ keys: Object.keys(req.body) }, 'config updated');
    res.json(config);
  } catch (err) {
    logger.error({ err }, 'config update error');
    res.status(500).json({ error: 'Failed to update config', code: 'INTERNAL_ERROR' });
  }
});

apiRoute('get', '/export/sessions.csv', validateQuery(exportQuerySchema), (req, res) => {
  try {
    const q = req.validatedQuery || req.query;
    const opts = {
      editor: q.editor || null,
      folder: q.folder || null,
      search: q.search || null,
      named: q.named !== 'false',
      limit: 10000,
      offset: 0,
      ...parseDateOpts(q),
      hiddenFolders: getHiddenFolders(),
    };
    const rows = cache.getCachedChats(opts).map(c => ({
      id: c.id,
      name: c.name || '',
      source: c.source,
      mode: c.mode || '',
      folder: c.folder || '',
      createdAt: c.created_at ? new Date(c.created_at).toISOString() : '',
      lastUpdatedAt: c.last_updated_at ? new Date(c.last_updated_at).toISOString() : '',
      bubbleCount: c.bubble_count,
      topModel: c.top_model || '',
      cost: c.cost || 0,
      durationMs: c.duration_ms || 0,
    }));
    const csv = toCsv(rows, ['id', 'name', 'source', 'mode', 'folder', 'createdAt', 'lastUpdatedAt', 'bubbleCount', 'topModel', 'cost', 'durationMs']);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="sessions.csv"');
    res.send(csv);
  } catch (err) {
    logger.error({ err }, 'export/sessions.csv error');
    res.status(500).json({ error: 'Failed to export sessions', code: 'INTERNAL_ERROR' });
  }
});

apiRoute('get', '/export/costs.csv', validateQuery(dateEditorSchema), (req, res) => {
  try {
    const q = req.validatedQuery || req.query;
    const opts = { editor: q.editor || null, ...parseDateOpts(q), hiddenFolders: getHiddenFolders() };
    const data = cache.getCostAnalytics(opts);
    const rows = (data.byModel || []).map(m => ({
      model: m.model,
      cost: m.cost,
      sessions: m.sessions,
      avgCostPerSession: m.avgCostPerSession,
    }));
    const csv = toCsv(rows, ['model', 'cost', 'sessions', 'avgCostPerSession']);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="costs.csv"');
    res.send(csv);
  } catch (err) {
    logger.error({ err }, 'export/costs.csv error');
    res.status(500).json({ error: 'Failed to export costs', code: 'INTERNAL_ERROR' });
  }
});

apiRoute('get', '/check-ai', validateQuery(checkAiQuerySchema), async (req, res) => {
  const q = req.validatedQuery || req.query;
  try {
    const { execFile } = require('child_process');
    const isWindows = process.platform === 'win32';
    const cmd = isWindows ? 'npx.cmd' : 'npx';
    const result = await new Promise((resolve, reject) => {
      execFile(cmd, ['-y', 'check-ai', '--json', q.folder], {
        timeout: 60000,
        maxBuffer: 1024 * 1024,
        shell: isWindows,
      }, (err, stdout) => {
        try {
          const json = JSON.parse(stdout);
          resolve(json);
        } catch (e) {
          reject(new Error(err ? err.message : 'Failed to parse check-ai output'));
        }
      });
    });
    res.json(result);
  } catch (err) {
    logger.error({ err, folder: q.folder }, 'check-ai error');
    res.status(500).json({ error: err.message, code: 'INTERNAL_ERROR' });
  }
});

// ============================================================
// Artifacts
// ============================================================

apiRoute('get', '/artifacts', (req, res) => {
  try {
    const { getAllArtifacts } = require('./editors');
    const projects = cache.getCachedProjects({ hiddenFolders: getHiddenFolders() });
    const result = [];

    for (const project of projects) {
      const folder = project.folder;
      if (!folder) continue;

      const artifacts = getAllArtifacts(folder);
      if (artifacts.length === 0) continue;

      const byEditor = {};
      for (const a of artifacts) {
        if (!byEditor[a.editor]) byEditor[a.editor] = { editor: a.editor, label: a.editorLabel, files: [] };
        byEditor[a.editor].files.push(a);
      }

      result.push({
        folder,
        name: project.name || path.basename(folder),
        totalArtifacts: artifacts.length,
        editors: Object.values(byEditor),
      });
    }

    result.sort((a, b) => b.totalArtifacts - a.totalArtifacts);
    res.json(result);
  } catch (err) {
    logger.error({ err }, 'artifacts error');
    res.status(500).json({ error: 'Failed to fetch artifacts', code: 'INTERNAL_ERROR' });
  }
});

apiRoute('get', '/artifact-content', validateQuery(artifactContentQuerySchema), (req, res) => {
  try {
    const q = req.validatedQuery || req.query;
    const filePath = q.path;

    // Security: validate file exists in known artifact results for at least one project
    const { getAllArtifacts } = require('./editors');
    const projects = cache.getCachedProjects({ hiddenFolders: getHiddenFolders() });
    let allowed = false;
    for (const project of projects) {
      if (!project.folder) continue;
      const artifacts = getAllArtifacts(project.folder);
      if (artifacts.some(a => a.path === filePath)) { allowed = true; break; }
    }
    if (!allowed) return res.status(403).json({ error: 'Not an artifact file', code: 'FORBIDDEN' });

    if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'File not found', code: 'NOT_FOUND' });

    const content = fs.readFileSync(filePath, 'utf-8');
    const stat = fs.statSync(filePath);
    res.json({ path: filePath, name: path.basename(filePath), content, size: stat.size, modifiedAt: stat.mtime.getTime() });
  } catch (err) {
    logger.error({ err }, 'artifact-content error');
    res.status(500).json({ error: 'Failed to fetch artifact content', code: 'INTERNAL_ERROR' });
  }
});

// ============================================================
// MCPs
// ============================================================

let _mcpToolsCache = null;

async function initMcpToolsCache() {
  const { getAllMCPServers } = require('./editors');
  const { queryMcpServerTools } = require('./editors/base');
  const projects = cache.getCachedProjects({ hiddenFolders: getHiddenFolders() });
  const projectFolders = projects.map(p => p.folder).filter(Boolean);

  const servers = getAllMCPServers(projectFolders);

  const queryPromises = servers.map(async (server) => {
    if (server.disabled) return { server, tools: [] };
    try {
      const tools = await queryMcpServerTools(server);
      return { server, tools };
    } catch (err) {
      logger.warn({ err, server: server.name }, 'MCP server tool query failed');
      return { server, tools: [] };
    }
  });

  const serverToolResults = await Promise.all(queryPromises);

  const toolToServer = {};
  for (const { server, tools } of serverToolResults) {
    server.tools = tools;
    for (const toolName of tools) {
      toolToServer[toolName] = server.name;
    }
  }

  const serverToolPatterns = {};
  for (const { server, tools } of serverToolResults) {
    if (tools.length === 0) continue;
    serverToolPatterns[server.name] = new Set(tools.map(t => t.toLowerCase()));
  }

  _mcpToolsCache = { servers, serverToolResults, toolToServer, serverToolPatterns };
  return _mcpToolsCache;
}

app.initMcpToolsCache = initMcpToolsCache;

apiRoute('get', '/mcps', async (req, res) => {
  try {
    const db = cache.getDb();

    if (!_mcpToolsCache) await initMcpToolsCache();
    const { servers, serverToolResults, toolToServer, serverToolPatterns } = _mcpToolsCache;

    const toolRows = db.prepare(`
      SELECT tc.tool_name, tc.source, tc.chat_id, tc.folder, tc.timestamp, c.name as chat_name
      FROM tool_calls tc JOIN chats c ON tc.chat_id = c.id
      ORDER BY tc.timestamp DESC
    `).all();

    const toolCallMap = {};
    const sessionMap = {};

    for (const row of toolRows) {
      const name = row.tool_name;
      if (!toolCallMap[name]) toolCallMap[name] = { count: 0, editors: new Set(), sessions: new Set(), folders: new Set() };
      toolCallMap[name].count++;
      toolCallMap[name].editors.add(row.source);
      toolCallMap[name].sessions.add(row.chat_id);
      if (row.folder) toolCallMap[name].folders.add(row.folder);

      if (!sessionMap[row.chat_id]) {
        sessionMap[row.chat_id] = {
          composerId: row.chat_id,
          source: row.source,
          name: row.chat_name,
          folder: row.folder,
          createdAt: row.timestamp,
          totalToolCalls: 0,
          tools: {},
        };
      }
      sessionMap[row.chat_id].totalToolCalls++;
      sessionMap[row.chat_id].tools[name] = (sessionMap[row.chat_id].tools[name] || 0) + 1;
    }

    const toolCalls = Object.entries(toolCallMap)
      .map(([name, data]) => ({
        name,
        count: data.count,
        editors: [...data.editors],
        sessionCount: data.sessions.size,
        folders: [...data.folders],
      }))
      .sort((a, b) => b.count - a.count);

    const matchedTools = {};

    for (const tc of toolCalls) {
      const tcName = tc.name;
      let serverName = null;

      const windsurfMatch = tcName.match(/^mcp(\d+)_(.+)$/);
      if (windsurfMatch) {
        const stripped = windsurfMatch[2];
        serverName = toolToServer[stripped];
        if (!serverName) {
          for (const [sn, toolSet] of Object.entries(serverToolPatterns)) {
            if (toolSet.has(stripped.toLowerCase())) { serverName = sn; break; }
          }
        }
      }

      if (!serverName) {
        const cursorMatch = tcName.match(/^mcp_([^_]+)_(.+)$/);
        if (cursorMatch) {
          const sName = cursorMatch[1];
          const tName = cursorMatch[2];
          for (const [sn, toolSet] of Object.entries(serverToolPatterns)) {
            if (sn.toLowerCase() === sName.toLowerCase() && toolSet.has(tName.toLowerCase())) {
              serverName = sn; break;
            }
          }
          if (!serverName) {
            for (const s of servers) {
              if (s.name.toLowerCase() === sName.toLowerCase()) { serverName = s.name; break; }
            }
          }
        }
      }

      if (!serverName && tcName.startsWith('mcp_') && !tcName.match(/^mcp\d/)) {
        const suffix = tcName.slice(4).toLowerCase();
        for (const [sn, toolSet] of Object.entries(serverToolPatterns)) {
          for (const tool of toolSet) {
            if (suffix.endsWith('_' + tool) || suffix.endsWith(tool)) {
              serverName = sn; break;
            }
          }
          if (serverName) break;
        }
        if (!serverName) {
          let bestLen = 0;
          let bestServer = null;
          for (const s of servers) {
            const sanitized = s.name.toLowerCase().replace(/[^a-z0-9]/g, '_').replace(/_+/g, '_');
            if (suffix.startsWith(sanitized + '_') && sanitized.length > bestLen) {
              bestLen = sanitized.length; bestServer = s.name;
            }
            const minLen = Math.max(6, Math.ceil(sanitized.length * 0.6));
            for (let len = sanitized.length; len >= minLen; len--) {
              const prefix = sanitized.slice(0, len);
              if (suffix.startsWith(prefix + '_') && len > bestLen) {
                bestLen = len; bestServer = s.name; break;
              }
            }
          }
          if (bestServer) serverName = bestServer;
        }
      }

      if (!serverName) {
        const sepMatch = tcName.match(/^(.+?)__(.+)$/);
        if (sepMatch) {
          const tName = sepMatch[2];
          for (const [sn, toolSet] of Object.entries(serverToolPatterns)) {
            if (toolSet.has(tName.toLowerCase())) { serverName = sn; break; }
          }
        }
      }

      if (serverName) {
        if (!matchedTools[serverName]) matchedTools[serverName] = [];
        matchedTools[serverName].push(tc);
      }
    }

    const topSessions = Object.values(sessionMap)
      .sort((a, b) => b.totalToolCalls - a.totalToolCalls)
      .slice(0, 50);

    const projects = cache.getCachedProjects({ hiddenFolders: getHiddenFolders() });
    const projectMcpConfigs = [
      { file: '.mcp.json', editor: 'claude-code', label: 'Claude Code' },
      { file: '.cursor/mcp.json', editor: 'cursor', label: 'Cursor' },
      { file: '.vscode/mcp.json', editor: 'vscode', label: 'VS Code' },
      { file: '.gemini/settings.json', editor: 'gemini-cli', label: 'Gemini CLI' },
      { file: '.kiro/settings/mcp.json', editor: 'kiro', label: 'Kiro' },
    ];

    const projectMcps = [];
    for (const proj of projects) {
      if (!proj.folder) continue;
      const configs = [];
      for (const pc of projectMcpConfigs) {
        const configPath = path.join(proj.folder, pc.file);
        if (!fs.existsSync(configPath)) continue;
        try {
          const raw = fs.readFileSync(configPath, 'utf-8');
          const parsed = JSON.parse(raw);
          const mcpServers = parsed.mcpServers || parsed.mcp_servers || parsed.servers || {};
          configs.push({
            file: pc.file,
            editor: pc.editor,
            editorLabel: pc.label,
            serverCount: Object.keys(mcpServers).length,
            serverNames: Object.keys(mcpServers),
          });
        } catch (err) {
          logger.warn({ err, configPath }, 'Failed to parse MCP config');
        }
      }
      if (configs.length === 0) continue;

      const projToolCalls = toolRows.filter(r => r.folder === proj.folder);
      const mcpToolCallCount = projToolCalls.filter(r => {
        const n = r.tool_name;
        return n.startsWith('mcp') || n.includes('__');
      }).length;

      const configuredServerNames = new Set(configs.flatMap(c => c.serverNames));
      const matchedServerNames = [];
      for (const sn of configuredServerNames) {
        if (matchedTools[sn]) matchedServerNames.push(sn);
      }

      projectMcps.push({
        folder: proj.folder,
        name: proj.name,
        configs,
        totalServers: [...configuredServerNames].length,
        matchedServers: matchedServerNames.length,
        mcpToolCalls: mcpToolCallCount,
        totalSessions: proj.totalSessions || 0,
      });
    }

    projectMcps.sort((a, b) => b.totalServers - a.totalServers || b.mcpToolCalls - a.mcpToolCalls);

    // Strip _env from response (security)
    const safeServers = servers.map(({ _env, ...rest }) => rest);

    res.json({
      servers: safeServers,
      toolCalls,
      matchedTools,
      topSessions,
      projectMcps,
      summary: {
        totalServers: servers.length,
        totalToolCalls: toolRows.length,
        uniqueTools: toolCalls.length,
        sessionsWithTools: Object.keys(sessionMap).length,
        editorsWithServers: [...new Set(servers.map(s => s.editor))],
      },
    });
  } catch (err) {
    logger.error({ err }, 'mcps error');
    res.status(500).json({ error: 'Failed to fetch MCPs', code: 'INTERNAL_ERROR' });
  }
});

apiRoute('get', '/all-projects', validateQuery(dateEditorSchema), (req, res) => {
  try {
    const q = req.validatedQuery || req.query;
    res.json(cache.getCachedProjects({ ...parseDateOpts(q), includeHidden: true }));
  } catch (err) {
    logger.error({ err }, 'all-projects error');
    res.status(500).json({ error: 'Failed to fetch all projects', code: 'INTERNAL_ERROR' });
  }
});

// ============================================================
// Global error handler (must be last middleware)
// ============================================================

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, _next) => {
  logger.error({ err, method: req.method, url: req.url }, 'Unhandled server error');
  if (!res.headersSent) {
    res.status(500).json({ error: 'Internal server error', code: 'INTERNAL_ERROR' });
  }
});

// SPA fallback (must be after all API routes)
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

module.exports = app;
