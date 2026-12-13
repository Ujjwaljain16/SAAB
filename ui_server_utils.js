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

export const WORKER_STATES = Object.freeze({
  IDLE: 'idle',
  NAVIGATING: 'navigating',
  DETECTING: 'detecting',
  WAITING_MUTEX: 'waiting_mutex',
  SOLVING: 'solving',
  SUBMITTING: 'submitting',
  RETRYING: 'retrying',
  RECOVERING: 'recovering',
  COMPLETED: 'completed',
  CANCELLED: 'cancelled',
  FAILED: 'failed',
  ERROR: 'error'
});

const VALID_WORKER_STATES = new Set(Object.values(WORKER_STATES));
const TERMINAL_WORKER_STATES = new Set([
  WORKER_STATES.IDLE,
  WORKER_STATES.COMPLETED,
  WORKER_STATES.CANCELLED,
  WORKER_STATES.FAILED,
  WORKER_STATES.ERROR
]);

export const TRACE_STAGES = Object.freeze({
  SELF_CORRECT: 'self_correct',
  GROUND_TRUTH: 'ground_truth',
  AUDIT_PASS: 'audit_pass',
  SWEEP_START: 'sweep_start',
  RECOVERY: 'recovery',
  LIFECYCLE: 'lifecycle',
  WAITING: 'waiting',
  COMPLETED: 'completed',
  ERROR: 'error'
});
const VALID_TRACE_STAGES = new Set(Object.values(TRACE_STAGES));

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

  const termCheck = checkSafeText('scalerTerm', body.scalerTerm);
  if (!termCheck.ok) return { valid: false, error: termCheck.error };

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
    if (termCheck.value) {
      args.push(`--term=${termCheck.value}`);
      envOverrides.TARGET_TERM = termCheck.value;
    }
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
      scalerTerm: termCheck.value,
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

  if (body.geminiModels !== undefined) {
    const rawList = String(body.geminiModels).trim();
    if (rawList === '') {
      updates.GEMINI_MODELS = '';
    } else {
      const parsed = rawList.split(',').map((m) => m.trim()).filter(Boolean);
      const invalid = parsed.find((m) => !VALID_MODELS.has(m) && !/^[a-zA-Z0-9._-]{3,64}$/.test(m));
      if (invalid || parsed.length === 0) {
        return { valid: false, error: `Invalid model in geminiModels: "${invalid || rawList}".` };
      }
      updates.GEMINI_MODELS = parsed.join(',');
    }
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

  if (typeof body.targetTerm === 'string') {
    if (!noNewlines(body.targetTerm)) return { valid: false, error: 'Invalid targetTerm.' };
    updates.TARGET_TERM = body.targetTerm.trim();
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
 * Validates and normalizes incoming worker telemetry payloads.
 * Returns null for malformed events instead of corrupting lifecycle state.
 */
export function sanitizeWorkerPayload(payload) {
  if (!payload || typeof payload !== 'object') return null;
  if (payload.workerId === undefined || payload.workerId === null || payload.workerId === '') return null;
  const workerId = String(payload.workerId).trim().slice(0, 24);
  const rawState = typeof payload.state === 'string' ? payload.state.trim().toLowerCase() : '';
  if (!VALID_WORKER_STATES.has(rawState)) return null;

  const capStr = (v, max) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '');
  const toNonNegInt = (v) => (Number.isInteger(v) && v >= 0 ? v : undefined);

  return {
    workerId,
    state: rawState,
    runId: capStr(payload.runId, 64) || undefined,
    seq: toNonNegInt(payload.seq),
    pass: Number.isInteger(payload.pass) && payload.pass >= 1 ? payload.pass : undefined,
    title: capStr(payload.title, 140),
    problemType: capStr(payload.problemType, 24),
    language: capStr(payload.language, 24),
    attempt: toNonNegInt(payload.attempt),
    maxAttempts: toNonNegInt(payload.maxAttempts),
    detail: capStr(payload.detail, 200),
    durationMs: toNonNegInt(payload.durationMs)
  };
}

/**
 * Bounded execution-trace buffer with O(1) bounded eventKey deduplication.
 */
export function createBoundedTraceBuffer(maxEntries = 100) {
  const entries = [];
  const seenKeys = new Set();
  const keyQueue = [];
  const maxKeys = maxEntries * 3;

  return {
    push(rawStep) {
      if (!rawStep || typeof rawStep !== 'object') return null;
      const stage = typeof rawStep.stage === 'string' && VALID_TRACE_STAGES.has(rawStep.stage)
        ? rawStep.stage
        : (typeof rawStep.type === 'string' && VALID_TRACE_STAGES.has(rawStep.type) ? rawStep.type : 'lifecycle');

      const eventKey = typeof rawStep.eventKey === 'string' ? rawStep.eventKey.trim().slice(0, 160) : '';
      if (eventKey && seenKeys.has(eventKey)) {
        return null;
      }

      const capStr = (v, max) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '');
      const normalized = {
        eventKey: eventKey || undefined,
        workerId: rawStep.workerId !== undefined && rawStep.workerId !== null ? String(rawStep.workerId).slice(0, 24) : undefined,
        stage,
        type: stage,
        title: capStr(rawStep.title, 140),
        language: capStr(rawStep.language, 24),
        attempt: Number.isInteger(rawStep.attempt) && rawStep.attempt >= 0 ? rawStep.attempt : undefined,
        maxAttempts: Number.isInteger(rawStep.maxAttempts) && rawStep.maxAttempts >= 0 ? rawStep.maxAttempts : undefined,
        detail: capStr(rawStep.detail || rawStep.line || '', 240),
        timestamp: Number.isFinite(rawStep.timestamp) ? rawStep.timestamp : Date.now()
      };

      if (eventKey) {
        seenKeys.add(eventKey);
        keyQueue.push(eventKey);
        if (keyQueue.length > maxKeys) {
          const evictedKey = keyQueue.shift();
          seenKeys.delete(evictedKey);
        }
      }

      entries.push(normalized);
      if (entries.length > maxEntries) {
        entries.shift();
      }
      return normalized;
    },
    clear() {
      entries.length = 0;
      seenKeys.clear();
      keyQueue.length = 0;
    },
    list() {
      return entries.slice();
    }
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
      const sanitized = sanitizeWorkerPayload(payload);
      if (!sanitized) return { accepted: false, worker: null };

      if (sanitized.runId && snapshot.runId && sanitized.runId !== snapshot.runId) {
        return { accepted: false, worker: null };
      }

      const key = sanitized.workerId;
      const existing = snapshot.workers[key];
      if (existing && typeof sanitized.seq === 'number' && typeof existing.seq === 'number') {
        if (sanitized.seq <= existing.seq) {
          return { accepted: false, worker: existing };
        }
      }

      const now = Date.now();
      const unchangedPhase = existing &&
        existing.state === sanitized.state &&
        existing.title === sanitized.title &&
        existing.attempt === sanitized.attempt;

      const stateChangedAt = unchangedPhase ? existing.stateChangedAt : now;
      const computedDuration = TERMINAL_WORKER_STATES.has(sanitized.state)
        ? (sanitized.durationMs ?? (existing?.stateChangedAt ? Math.max(0, now - existing.stateChangedAt) : 0))
        : undefined;

      const record = {
        ...sanitized,
        stateChangedAt,
        lastActivityAt: now,
        durationMs: computedDuration,
        updatedAt: now
      };
      snapshot.workers[key] = record;
      return { accepted: true, worker: record };
    },
    finalizeActiveWorkers(terminalState = WORKER_STATES.CANCELLED, detail = 'Run terminated') {
      if (!VALID_WORKER_STATES.has(terminalState)) return [];
      const now = Date.now();
      const updated = [];
      for (const [key, w] of Object.entries(snapshot.workers)) {
        if (!TERMINAL_WORKER_STATES.has(w.state)) {
          const next = {
            ...w,
            state: terminalState,
            detail,
            durationMs: w.stateChangedAt ? Math.max(0, now - w.stateChangedAt) : 0,
            lastActivityAt: now,
            updatedAt: now
          };
          snapshot.workers[key] = next;
          updated.push(next);
        }
      }
      return updated;
    },
    resetWorkers() {
      snapshot.workers = {};
    }
  };
}
