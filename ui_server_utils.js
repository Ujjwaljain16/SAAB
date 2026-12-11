import fs from 'fs';
import path from 'path';

export const LIFECYCLE_STATES = Object.freeze({
  IDLE: 'IDLE',
  PREFLIGHT: 'PREFLIGHT',
  STARTING: 'STARTING',
  RUNNING: 'RUNNING',
  STOPPING: 'STOPPING',
  COMPLETED: 'COMPLETED',
  STOPPED: 'STOPPED',
  FAILED: 'FAILED',
  STARTUP_ERROR: 'STARTUP_ERROR'
});

const ACTIVE_STATES = new Set([
  LIFECYCLE_STATES.PREFLIGHT,
  LIFECYCLE_STATES.STARTING,
  LIFECYCLE_STATES.RUNNING,
  LIFECYCLE_STATES.STOPPING
]);

const VALID_PLATFORMS = new Set(['bits', 'scaler']);
const VALID_MODES = new Set(['dry-run', 'submit']);
const VALID_SCALER_SCOPES = new Set(['all', 'only-mcq', 'only-labs', 'skip-labs']);
const VALID_LANGUAGES = new Set(['', 'auto', 'java', 'python', 'cpp', 'javascript', 'mysql', 'sql']);
const VALID_MODELS = new Set([
  'gemini-3.5-flash-lite',
  'gemini-3.8-flash',
  'gemini-4-hydrogen',
  'gemini-3.1-flash-lite',
  'gemini-2.5-flash',
  'gemini-2.5-pro'
]);

const SAFE_FILTER_RE = /^[a-zA-Z0-9 _.,:/-]*$/;

/**
 * Redacts API keys, passwords, and configured secrets from strings or nested objects.
 * Used before logging to SSE, returning error messages, or exporting run history JSON.
 */
export function redactSecrets(input, env = process.env, seen = new WeakSet()) {
  if (input === null || input === undefined) return input;

  if (typeof input === 'string') {
    let sanitized = input
      .replace(/AIza[0-9A-Za-z_-]{16,}/g, '[REDACTED_GEMINI_KEY]')
      .replace(/gsk_[0-9A-Za-z_-]{16,}/g, '[REDACTED_GROQ_KEY]')
      .replace(/xai-[0-9A-Za-z_-]{16,}/g, '[REDACTED_XAI_KEY]')
      .replace(/\b(GEMINI_API_KEYS?|GROQ_API_KEY|GROK_API_KEY|BITS_PASS|SCALER_PASS)=([^\s\r\n"']+)/gi, '$1=[REDACTED]')
      .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, '$1[REDACTED_TOKEN]');

    const secretKeys = ['GEMINI_API_KEY', 'GEMINI_API_KEYS', 'GROQ_API_KEY', 'GROK_API_KEY', 'BITS_PASS', 'SCALER_PASS'];
    for (const key of secretKeys) {
      const raw = env?.[key];
      if (!raw || typeof raw !== 'string') continue;
      const parts = key === 'GEMINI_API_KEYS' ? raw.split(',') : [raw];
      for (const part of parts) {
        const secret = part.trim();
        if (secret.length >= 6) {
          sanitized = sanitized.split(secret).join('[REDACTED]');
        }
      }
    }
    return sanitized;
  }

  if (Array.isArray(input)) {
    if (seen.has(input)) return '[Circular]';
    seen.add(input);
    return input.map((item) => redactSecrets(item, env, seen));
  }

  if (typeof input === 'object') {
    if (seen.has(input)) return '[Circular]';
    seen.add(input);
    const out = {};
    for (const [k, v] of Object.entries(input)) {
      if (/^(apiKey|geminiApiKey|groqApiKey|password|bitsPassword|scalerPassword|token|secret)$/i.test(k) && typeof v === 'string' && v.length > 0) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = redactSecrets(v, env, seen);
      }
    }
    return out;
  }

  return input;
}

/**
 * Validates that HTTP Host and mutating Origin/Referer headers point strictly to localhost/127.0.0.1.
 * Prevents cross-site requests and DNS rebinding attacks against the local console server.
 */
export function isLocalhostOrigin(req) {
  const host = String(req.headers?.host || '').toLowerCase();
  if (host && !/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(host)) {
    return { allowed: false, reason: `Disallowed Host header: ${host}` };
  }

  const method = String(req.method || 'GET').toUpperCase();
  const isMutating = method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS';
  const origin = req.headers?.origin;

  if (origin) {
    try {
      const parsed = new URL(origin);
      if (!['http:', 'https:'].includes(parsed.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)) {
        return { allowed: false, reason: `Cross-origin request blocked: ${origin}` };
      }
    } catch {
      return { allowed: false, reason: 'Malformed Origin header blocked' };
    }
  } else if (isMutating && req.headers?.referer) {
    try {
      const parsed = new URL(req.headers.referer);
      if (!['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)) {
        return { allowed: false, reason: `Cross-origin referer blocked: ${req.headers.referer}` };
      }
    } catch {
      return { allowed: false, reason: 'Malformed Referer header blocked' };
    }
  }

  return { allowed: true };
}

/**
 * Strictly validates `/api/run` parameters against explicit allowlists to guarantee
 * safe argument assembly with `shell: false`.
 */
export function validateRunRequest(body = {}, options = {}) {
  const { answersDir = path.join(process.cwd(), 'answers') } = options;

  const platform = typeof body.platform === 'string' ? body.platform.trim() : 'bits';
  if (!VALID_PLATFORMS.has(platform)) {
    return { valid: false, error: `Invalid platform "${platform}". Expected "bits" or "scaler".` };
  }

  // Practice/dry-run is the default mode unless submit is explicitly requested.
  const mode = typeof body.mode === 'string' ? body.mode.trim() : 'dry-run';
  if (!VALID_MODES.has(mode)) {
    return { valid: false, error: `Invalid mode "${mode}". Expected "dry-run" or "submit".` };
  }

  const scalerScope = typeof body.scalerScope === 'string' ? body.scalerScope.trim() : 'all';
  if (!VALID_SCALER_SCOPES.has(scalerScope)) {
    return { valid: false, error: `Invalid scalerScope "${scalerScope}".` };
  }

  const preferredLanguage = typeof body.preferredLanguage === 'string' ? body.preferredLanguage.trim().toLowerCase() : '';
  if (!VALID_LANGUAGES.has(preferredLanguage)) {
    return { valid: false, error: `Unsupported preferredLanguage "${preferredLanguage}".` };
  }

  const limitNum = body.limit === undefined || body.limit === '' ? 0 : Number(body.limit);
  if (!Number.isInteger(limitNum) || limitNum < 0 || limitNum > 500) {
    return { valid: false, error: 'limit must be an integer between 0 and 500.' };
  }

  const maxSubNum = body.maxSubmissions === undefined || body.maxSubmissions === '' ? 0 : Number(body.maxSubmissions);
  if (!Number.isInteger(maxSubNum) || maxSubNum < 0 || maxSubNum > 500) {
    return { valid: false, error: 'maxSubmissions must be an integer between 0 and 500.' };
  }

  const checkSafeText = (field, raw) => {
    if (raw === undefined || raw === null || raw === '') return { ok: true, value: '' };
    if (typeof raw !== 'string') return { ok: false, error: `${field} must be a string.` };
    const val = raw.trim();
    if (val.length > 120) return { ok: false, error: `${field} exceeds maximum length (120).` };
    if (val.startsWith('-') || !SAFE_FILTER_RE.test(val) || /[;&|`$<>\\!\r\n\0]/.test(val)) {
      return { ok: false, error: `${field} contains disallowed characters.` };
    }
    return { ok: true, value: val };
  };

  const courseCheck = checkSafeText('course', body.course);
  if (!courseCheck.ok) return { valid: false, error: courseCheck.error };

  const classCheck = checkSafeText('scalerClass', body.scalerClass);
  if (!classCheck.ok) return { valid: false, error: classCheck.error };

  const subjectCheck = checkSafeText('scalerSubject', body.scalerSubject);
  if (!subjectCheck.ok) return { valid: false, error: subjectCheck.error };

  let safeAnswersPath = '';
  if (body.answersPath !== undefined && body.answersPath !== null && String(body.answersPath).trim() !== '') {
    const rawAnswers = String(body.answersPath).trim();
    if (/[\0\r\n;|&$`]/.test(rawAnswers)) {
      return { valid: false, error: 'answersPath contains invalid characters.' };
    }
    const resolvedAnswersRoot = path.resolve(answersDir);
    const resolvedTarget = path.resolve(resolvedAnswersRoot, rawAnswers);
    if (!resolvedTarget.startsWith(resolvedAnswersRoot + path.sep) && resolvedTarget !== resolvedAnswersRoot) {
      return { valid: false, error: 'answersPath must stay within the answers directory.' };
    }
    safeAnswersPath = resolvedTarget;
  }

  const args = ['main.js'];
  const envOverrides = { FORCE_COLOR: '1' };

  if (platform === 'bits') {
    args.push('--bits');
    args.push(mode === 'submit' ? '--submit' : '--dry-run');
    if (courseCheck.value) args.push(`--course=${courseCheck.value}`);
    if (limitNum > 0) args.push(`--limit=${limitNum}`);
    if (safeAnswersPath) args.push(`--answers=${safeAnswersPath}`);
  } else {
    args.push(mode === 'submit' ? '--submit' : '--dry-run');
    if (scalerScope !== 'all') args.push(`--${scalerScope}`);
    if (classCheck.value) args.push(`--class=${classCheck.value}`);
    if (subjectCheck.value) envOverrides.TARGET_SUBJECTS = subjectCheck.value;
    if (preferredLanguage && preferredLanguage !== 'auto') {
      args.push(`--lang=${preferredLanguage}`);
      envOverrides.PREFERRED_LANGUAGE = preferredLanguage;
    } else if (preferredLanguage === 'auto') {
      envOverrides.PREFERRED_LANGUAGE = 'auto';
    }
    if (maxSubNum > 0) {
      args.push(`--max-submissions=${maxSubNum}`);
    }
  }

  if (typeof body.apiKey === 'string' && body.apiKey.trim()) {
    const cleanedKey = body.apiKey.trim();
    if (/[\r\n\0]/.test(cleanedKey)) {
      return { valid: false, error: 'apiKey contains invalid characters.' };
    }
    envOverrides.GEMINI_API_KEYS = cleanedKey;
    envOverrides.GEMINI_API_KEY = cleanedKey;
  }

  return {
    valid: true,
    args,
    envOverrides,
    meta: {
      platform,
      mode,
      course: courseCheck.value,
      limit: limitNum,
      scalerScope,
      preferredLanguage: preferredLanguage || 'auto',
      scalerClass: classCheck.value,
      scalerSubject: subjectCheck.value,
      maxSubmissions: maxSubNum
    }
  };
}

/**
 * Validates settings payload bounds and returns sanitized `.env` key/value pairs.
 */
export function validateSettingsPayload(body = {}) {
  const updates = {};

  const noNewlines = (s) => typeof s === 'string' && !/[\r\n\0]/.test(s);

  if (body.geminiApiKey !== undefined && body.geminiApiKey !== '') {
    if (!noNewlines(body.geminiApiKey)) return { valid: false, error: 'Invalid geminiApiKey.' };
    const trimmed = body.geminiApiKey.trim();
    updates.GEMINI_API_KEYS = trimmed;
    updates.GEMINI_API_KEY = trimmed;
  }

  if (body.groqApiKey !== undefined && body.groqApiKey !== '') {
    if (!noNewlines(body.groqApiKey)) return { valid: false, error: 'Invalid groqApiKey.' };
    updates.GROQ_API_KEY = body.groqApiKey.trim();
  }

  if (body.geminiModel !== undefined && body.geminiModel !== '') {
    const model = String(body.geminiModel).trim();
    if (!VALID_MODELS.has(model) && !/^[a-zA-Z0-9._-]{3,64}$/.test(model)) {
      return { valid: false, error: `Invalid geminiModel "${model}".` };
    }
    updates.GEMINI_MODEL = model;
  }

  if (body.preferredLanguage !== undefined && body.preferredLanguage !== '') {
    const lang = String(body.preferredLanguage).trim().toLowerCase();
    if (!VALID_LANGUAGES.has(lang)) {
      return { valid: false, error: `Unsupported preferredLanguage "${lang}".` };
    }
    updates.PREFERRED_LANGUAGE = lang;
  }

  if (body.solveConcurrency !== undefined && body.solveConcurrency !== '') {
    const n = Number(body.solveConcurrency);
    if (!Number.isInteger(n) || n < 1 || n > 8) {
      return { valid: false, error: 'solveConcurrency must be an integer between 1 and 8.' };
    }
    updates.SOLVE_CONCURRENCY = String(n);
  }

  if (body.apiSpacingMs !== undefined && body.apiSpacingMs !== '') {
    const n = Number(body.apiSpacingMs);
    if (!Number.isFinite(n) || n < 0 || n > 30000) {
      return { valid: false, error: 'apiSpacingMs must be between 0 and 30000 ms.' };
    }
    updates.API_SPACING_MS = String(Math.round(n));
  }

  if (typeof body.targetSubjects === 'string') {
    if (!noNewlines(body.targetSubjects)) return { valid: false, error: 'Invalid targetSubjects.' };
    updates.TARGET_SUBJECTS = body.targetSubjects.trim();
  }

  if (body.bitsEmail !== undefined && body.bitsEmail !== '') {
    if (!noNewlines(body.bitsEmail)) return { valid: false, error: 'Invalid bitsEmail.' };
    updates.BITS_EMAIL = body.bitsEmail.trim();
  }
  if (body.bitsPassword !== undefined && body.bitsPassword !== '') {
    if (!noNewlines(body.bitsPassword)) return { valid: false, error: 'Invalid bitsPassword.' };
    updates.BITS_PASS = body.bitsPassword.trim();
  }
  if (body.scalerEmail !== undefined && body.scalerEmail !== '') {
    if (!noNewlines(body.scalerEmail)) return { valid: false, error: 'Invalid scalerEmail.' };
    updates.SCALER_EMAIL = body.scalerEmail.trim();
  }
  if (body.scalerPassword !== undefined && body.scalerPassword !== '') {
    if (!noNewlines(body.scalerPassword)) return { valid: false, error: 'Invalid scalerPassword.' };
    updates.SCALER_PASS = body.scalerPassword.trim();
  }

  return { valid: true, updates };
}

/**
 * Inspects `.solver-cache` entry counts and byte size without mutating cache files.
 */
export function getCacheStats(cacheDir, maxAgeDays = 30) {
  if (!cacheDir || !fs.existsSync(cacheDir)) {
    return { count: 0, bytes: 0, kb: 0, staleCount: 0 };
  }

  const now = Date.now();
  const maxAgeMs = maxAgeDays * 24 * 60 * 60 * 1000;
  let count = 0;
  let bytes = 0;
  let staleCount = 0;

  const walk = (dir) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile() && entry.name.endsWith('.json')) {
        try {
          const stat = fs.statSync(fullPath);
          count += 1;
          bytes += stat.size;
          if (now - stat.mtimeMs > maxAgeMs) {
            staleCount += 1;
          }
        } catch {}
      }
    }
  };

  walk(cacheDir);
  return {
    count,
    bytes,
    kb: Math.round(bytes / 1024),
    staleCount
  };
}

/**
 * Authoritative server-side run lifecycle manager preventing duplicate launches,
 * tracking startup failures, and separating user-initiated stops from normal exits.
 */
export function createLifecycleManager() {
  const snapshot = {
    state: LIFECYCLE_STATES.IDLE,
    runId: null,
    platform: null,
    mode: null,
    startedAt: null,
    finishedAt: null,
    exitCode: null,
    error: null,
    progress: {
      phase: null,
      classesDone: 0,
      classesTotal: 0,
      solved: 0,
      dryRun: 0,
      failed: 0,
      skipped: 0
    },
    workers: {}
  };

  return {
    isActive() {
      return ACTIVE_STATES.has(snapshot.state);
    },
    getSnapshot() {
      return {
        ...snapshot,
        progress: { ...snapshot.progress },
        workers: { ...snapshot.workers }
      };
    },
    beginPreflight({ platform, mode }) {
      if (ACTIVE_STATES.has(snapshot.state)) {
        return false;
      }
      snapshot.state = LIFECYCLE_STATES.PREFLIGHT;
      snapshot.runId = `ui_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      snapshot.platform = platform;
      snapshot.mode = mode;
      snapshot.startedAt = new Date().toISOString();
      snapshot.finishedAt = null;
      snapshot.exitCode = null;
      snapshot.error = null;
      snapshot.progress = {
        phase: 'preflight',
        classesDone: 0,
        classesTotal: 0,
        solved: 0,
        dryRun: 0,
        failed: 0,
        skipped: 0
      };
      snapshot.workers = {};
      return true;
    },
    markStarting() {
      snapshot.state = LIFECYCLE_STATES.STARTING;
      snapshot.progress.phase = 'starting';
    },
    markRunning(runId) {
      snapshot.state = LIFECYCLE_STATES.RUNNING;
      if (runId) snapshot.runId = runId;
      snapshot.progress.phase = 'running';
    },
    markStartupError(message) {
      snapshot.state = LIFECYCLE_STATES.STARTUP_ERROR;
      snapshot.finishedAt = new Date().toISOString();
      snapshot.error = message || 'Process failed to start.';
    },
    markStopping() {
      if (!ACTIVE_STATES.has(snapshot.state)) return false;
      snapshot.state = LIFECYCLE_STATES.STOPPING;
      snapshot.progress.phase = 'stopping';
      return true;
    },
    markExited(code) {
      snapshot.finishedAt = new Date().toISOString();
      snapshot.exitCode = code;
      if (snapshot.state === LIFECYCLE_STATES.STARTUP_ERROR) {
        return snapshot.state;
      }
      if (snapshot.state === LIFECYCLE_STATES.STOPPING) {
        snapshot.state = LIFECYCLE_STATES.STOPPED;
        snapshot.progress.phase = 'stopped';
        return snapshot.state;
      }
      snapshot.state = code === 0 ? LIFECYCLE_STATES.COMPLETED : LIFECYCLE_STATES.FAILED;
      snapshot.progress.phase = code === 0 ? 'completed' : 'failed';
      return snapshot.state;
    },
    updateProgress(payload) {
      if (payload && typeof payload === 'object') {
        if (payload.runId) snapshot.runId = payload.runId;
        Object.assign(snapshot.progress, payload);
      }
    },
    updateWorker(payload) {
      if (payload && payload.workerId !== undefined) {
        snapshot.workers[String(payload.workerId)] = {
          ...payload,
          updatedAt: Date.now()
        };
      }
    }
  };
}
