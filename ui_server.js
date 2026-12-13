import express from 'express';
import http from 'http';
import path from 'path';
import fs from 'fs';
import { spawn as defaultSpawn } from 'child_process';
import { fileURLToPath } from 'url';
import { answerStore as defaultAnswerStore } from './answer_indexer.js';
import { getProviderTelemetry as defaultGetProviderTelemetry } from './solver.js';
import {
  redactSecrets,
  isLocalhostOrigin,
  validateRunRequest,
  validateSettingsPayload,
  getCacheStats,
  createLifecycleManager,
  createBoundedTraceBuffer,
  WORKER_STATES
} from './ui_server_utils.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * Factory creating a self-contained SAAB Operations Console HTTP + SSE server.
 * Supports dependency injection for isolated unit/integration tests on ephemeral ports.
 */
export function createUiServer(options = {}) {
  const rootDir = options.rootDir || __dirname;
  const uiDir = options.uiDir || path.join(rootDir, 'ui');
  const answersDir = options.answersDir || path.join(rootDir, 'answers');
  const runsDir = options.runsDir || path.join(rootDir, 'runs');
  const cacheDir = options.cacheDir || path.join(rootDir, '.solver-cache');
  const debugDir = options.debugDir || path.join(rootDir, 'debug');
  const envFilePath = options.envFilePath || path.join(rootDir, '.env');
  const envExamplePath = path.join(rootDir, '.env.example');
  const envRef = options.env || process.env;
  const spawnFn = options.spawnFn || defaultSpawn;
  const telemetryFn = options.telemetryFn || defaultGetProviderTelemetry;
  const answerStore = options.answerStore || defaultAnswerStore;

  const app = express();
  const server = http.createServer(app);

  // Connected SSE clients + monotonic replay ring buffer
  const sseClients = new Set();
  const EVENT_BUFFER_MAX = 500;
  const LOG_BUFFER_MAX = 300;
  const eventRingBuffer = [];
  const logBuffer = [];
  const traceBuffer = createBoundedTraceBuffer(100);
  let nextEventSeq = 1;

  const lifecycle = createLifecycleManager();
  let activeProcess = null;
  let lastChildTelemetry = null;
  let lastScreenshotMtime = 0;

  if (!fs.existsSync(answersDir)) {
    fs.mkdirSync(answersDir, { recursive: true });
  }

  function broadcastEvent(type, rawData) {
    const seq = nextEventSeq++;
    const sanitized = redactSecrets(rawData, envRef);
    const envelope = { id: seq, type, data: sanitized };
    eventRingBuffer.push(envelope);
    if (eventRingBuffer.length > EVENT_BUFFER_MAX) {
      eventRingBuffer.shift();
    }

    const payload = `id: ${seq}\nevent: ${type}\ndata: ${JSON.stringify(sanitized)}\n\n`;
    for (const client of sseClients) {
      try {
        client.write(payload);
      } catch {
        sseClients.delete(client);
      }
    }
    return seq;
  }

  function recordLog(stream, text) {
    const entry = {
      stream,
      text: redactSecrets(text, envRef),
      timestamp: Date.now()
    };
    logBuffer.push(entry);
    if (logBuffer.length > LOG_BUFFER_MAX) logBuffer.shift();
    broadcastEvent('log', entry);
  }

  function recordTraceEvent(step) {
    const sanitized = redactSecrets(step, envRef);
    const saved = traceBuffer.push(sanitized);
    if (!saved) return null;
    broadcastEvent('trace_event', saved);
    return saved;
  }

  function killProcessTree(proc) {
    if (!proc || !proc.pid) return;
    try {
      if (process.platform === 'win32') {
        const killer = spawnFn('taskkill', ['/pid', String(proc.pid), '/f', '/t'], {
          shell: false,
          windowsHide: true
        });
        killer.on?.('error', () => {});
      } else {
        try {
          process.kill(-proc.pid, 'SIGKILL');
        } catch {
          proc.kill?.('SIGKILL');
        }
      }
    } catch {
      try { proc.kill?.('SIGKILL'); } catch {}
    }
  }

  // In-memory AnswerStore cache management
  let answersInitPromise = null;
  function ensureAnswerStoreLoaded(forceReload = false) {
    if (forceReload || !answersInitPromise) {
      answersInitPromise = (async () => {
        if (forceReload) {
          answerStore.entries = [];
        }
        await answerStore.loadDirectory(answersDir);
      })().catch((err) => {
        console.error(`[Answer Store] Directory load failed: ${err.message}`);
      });
    }
    return answersInitPromise;
  }

  if (!options.skipAnswerWarmup) {
    ensureAnswerStoreLoaded();
  }

  // Atomic .env writer preserving comments & key order
  function updateEnvFile(updates) {
    let content = '';
    if (fs.existsSync(envFilePath)) {
      content = fs.readFileSync(envFilePath, 'utf8');
    } else if (fs.existsSync(envExamplePath)) {
      content = fs.readFileSync(envExamplePath, 'utf8');
    }

    let lines = content.split('\n');
    for (const [key, val] of Object.entries(updates)) {
      if (val === undefined || val === null || val === '') continue;
      let found = false;
      lines = lines.map((line) => {
        if (line.trim().startsWith(`${key}=`)) {
          found = true;
          return `${key}=${val}`;
        }
        return line;
      });
      if (!found) {
        lines.push(`${key}=${val}`);
      }
      envRef[key] = val;
    }

    const tmpPath = `${envFilePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, lines.join('\n'), 'utf8');
    fs.renameSync(tmpPath, envFilePath);
  }

  function getActiveTelemetry() {
    if (lifecycle.isActive() && lastChildTelemetry) {
      return lastChildTelemetry;
    }
    return telemetryFn();
  }

  // Middleware
  app.use('/api', (req, res, next) => {
    const originCheck = isLocalhostOrigin(req);
    if (!originCheck.allowed) {
      return res.status(403).json({ error: originCheck.reason });
    }
    next();
  });

  app.use(express.json({ limit: '50mb' }));
  app.use(express.static(uiDir));

  // 1. Get authoritative system status, courses, passed quizzes, and lifecycle state
  app.get('/api/status', (req, res) => {
    let runState = {};
    const runStatePath = path.join(rootDir, 'bits-run-state.json');
    if (fs.existsSync(runStatePath)) {
      try {
        runState = JSON.parse(fs.readFileSync(runStatePath, 'utf8'));
      } catch {
        runState = {};
      }
    }

    let runLog = [];
    const runLogPath = path.join(rootDir, 'bits-run-log.json');
    if (fs.existsSync(runLogPath)) {
      try {
        runLog = JSON.parse(fs.readFileSync(runLogPath, 'utf8'));
      } catch {
        runLog = [];
      }
    }

    let liveCache = null;
    const cachePath = path.join(rootDir, 'curriculum-cache-bits.json');
    if (fs.existsSync(cachePath)) {
      try {
        liveCache = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
      } catch {
        liveCache = null;
      }
    }

    let answerFiles = [];
    if (fs.existsSync(answersDir)) {
      answerFiles = fs.readdirSync(answersDir).filter((f) => !f.startsWith('.'));
    }

    const KNOWN_COURSE_NAMES = {
      'modern-databases': 'Modern Databases',
      'network-programming-client-server-programming': 'Network Programming and Client-Server Programming',
      'network-programming': 'Network Programming and Client-Server Programming',
      'software-development-practices-bits': 'Software Development Practices',
      'software-development-practices': 'Software Development Practices'
    };

    const formatCourseName = (slug) => {
      if (KNOWN_COURSE_NAMES[slug]) return KNOWN_COURSE_NAMES[slug];
      const matchingKey = Object.keys(KNOWN_COURSE_NAMES).find((k) => slug.includes(k) || k.includes(slug));
      if (matchingKey) return KNOWN_COURSE_NAMES[matchingKey];
      return slug
        .replace(/-bits$/i, '')
        .split('-')
        .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
        .join(' ');
    };

    const formatQuizTitle = (url) => {
      if (!url) return 'Graded Assessment';
      const match = url.match(/(graded-quiz-for-[^/?#]+)/i) || url.match(/\/team\/[^/]+\/([^/?#]+)/i);
      if (match) {
        return match[1]
          .split('-')
          .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
          .join(' ');
      }
      return 'Graded Assessment';
    };

    const courseSlugSet = new Set();
    if (liveCache && Array.isArray(liveCache.courses) && liveCache.courses.length > 0) {
      liveCache.courses.forEach((c) => {
        if (c.slug) courseSlugSet.add(c.slug);
      });
    } else {
      Object.keys(runState).forEach((url) => {
        const m = url.match(/\/learn\/([^/?#]+)/);
        if (m) courseSlugSet.add(m[1]);
      });
      runLog.forEach((item) => {
        if (item.url) {
          const m = item.url.match(/\/learn\/([^/?#]+)/);
          if (m) courseSlugSet.add(m[1]);
        }
      });
    }

    if (courseSlugSet.size === 0) {
      courseSlugSet.add('modern-databases');
      courseSlugSet.add('network-programming-client-server-programming');
      courseSlugSet.add('software-development-practices-bits');
    }

    const enrolledCourses = [];
    for (const slug of courseSlugSet) {
      const courseEntries = Object.entries(runState).filter(([url]) => url.includes(slug));
      courseEntries.sort(([urlA, dataA], [urlB, dataB]) => {
        const getWeek = (u) => {
          const m = u.match(/week-?(\d+)/i);
          return m ? parseInt(m[1], 10) : 0;
        };
        const wDiff = getWeek(urlB) - getWeek(urlA);
        if (wDiff !== 0) return wDiff;
        const tA = dataA.solvedAt ? new Date(dataA.solvedAt).getTime() : 0;
        const tB = dataB.solvedAt ? new Date(dataB.solvedAt).getTime() : 0;
        return tB - tA;
      });

      const latestSolved = courseEntries[0];
      let courseName = formatCourseName(slug);
      if (liveCache && Array.isArray(liveCache.courses)) {
        const cObj = liveCache.courses.find((c) => c.slug === slug);
        if (cObj && cObj.name) courseName = cObj.name;
      }

      const coursePending = (liveCache && Array.isArray(liveCache.pending))
        ? liveCache.pending.filter((d) => d.url && d.url.includes(slug))
        : [];

      let currentQuiz = 'Graded Assessment';
      let quizUrl = '';
      let status = 'pending';
      let grade = null;
      let questionsSolved = null;

      if (coursePending.length > 0) {
        const nextDue = coursePending[0];
        currentQuiz = nextDue.title || 'Upcoming Graded Assessment';
        quizUrl = nextDue.url || '';
        status = 'pending';
        grade = null;
      } else if (latestSolved) {
        quizUrl = latestSolved[0];
        status = latestSolved[1].status || 'pass';
        grade = latestSolved[1].grade !== undefined ? latestSolved[1].grade : 100;
        questionsSolved = latestSolved[1].questionsSolved || 10;
        currentQuiz = formatQuizTitle(quizUrl);
      } else if (liveCache && Array.isArray(liveCache.deadlines)) {
        const dObj = liveCache.deadlines.find((d) => d.url && d.url.includes(slug));
        if (dObj) {
          currentQuiz = dObj.title || 'Upcoming Graded Assessment';
          quizUrl = dObj.url || '';
          status = dObj.status === 'COMPLETED' ? 'pass' : 'pending';
          grade = dObj.grade || null;
        }
      }

      enrolledCourses.push({
        id: slug,
        name: courseName,
        slug,
        currentQuiz,
        url: quizUrl,
        status,
        grade,
        questionsSolved,
        pendingCount: coursePending.length,
        totalQuizzesAttempted: courseEntries.length
      });
    }

    enrolledCourses.sort((a, b) => a.name.localeCompare(b.name));

    res.json({
      isRunning: lifecycle.isActive(),
      lifecycle: lifecycle.getSnapshot(),
      traceSteps: traceBuffer.list(),
      lastEventSeq: nextEventSeq - 1,
      courses: enrolledCourses,
      deadlines: Array.isArray(liveCache?.deadlines) ? liveCache.deadlines : [],
      pendingDeadlines: Array.isArray(liveCache?.pending) ? liveCache.pending : [],
      runState,
      liveCache: liveCache ? { syncedAt: liveCache.syncedAt, count: liveCache.courses?.length } : null,
      answerFilesCount: answerFiles.length,
      answerFiles
    });
  });

  // 1.1 Trigger live sync from authenticated Coursera degree account
  app.post('/api/sync-courses', async (req, res) => {
    try {
      recordLog('stdout', '[Degree Sync] Initiating real-time scan of Coursera Degree Dashboard...\n');
      const { syncLiveDegreeStatus } = await import('./sync_degree_status.js');
      const syncResult = await syncLiveDegreeStatus({ headless: true });
      recordLog('stdout', `[Degree Sync] ✓ Successfully refreshed ${syncResult.courses.length} enrolled courses and ${syncResult.deadlines.length} deadlines.\n`);
      res.json({ success: true, ...syncResult });
    } catch (err) {
      const safeMsg = redactSecrets(err.message, envRef);
      recordLog('stderr', `[Degree Sync] Sync failed: ${safeMsg}\n`);
      res.status(500).json({ error: `Sync failed: ${safeMsg}` });
    }
  });

  // 1.2 Interactive Google SSO Authenticator for Coursera / BITS Pilani
  app.post('/api/auth/bits', async (req, res) => {
    try {
      recordLog('stdout', '[BITS Auth] Opening visible Chrome browser for Coursera / BITS Google login...\n');
      const { loginBits } = await import('./bits_auth.js');
      loginBits()
        .then(() => {
          recordLog('stdout', '[BITS Auth] ✓ Coursera login completed and session saved!\n');
        })
        .catch((err) => {
          recordLog('stderr', `[BITS Auth] Login error: ${redactSecrets(err.message, envRef)}\n`);
        });
      res.json({ success: true, message: 'Chrome window opened for Coursera login. Please sign in and close when finished.' });
    } catch (err) {
      res.status(500).json({ error: redactSecrets(err.message, envRef) });
    }
  });

  // 1.3 Interactive Authenticator for Scaler
  app.post('/api/auth/scaler', async (req, res) => {
    try {
      recordLog('stdout', '[Scaler Auth] Opening visible Chrome browser for Scaler login...\n');
      const { login } = await import('./auth.js');
      login()
        .then(() => {
          recordLog('stdout', '[Scaler Auth] ✓ Scaler login completed and session saved!\n');
        })
        .catch((err) => {
          recordLog('stderr', `[Scaler Auth] Login error: ${redactSecrets(err.message, envRef)}\n`);
        });
      res.json({ success: true, message: 'Chrome window opened for Scaler login. Please sign in and close when finished.' });
    } catch (err) {
      res.status(500).json({ error: redactSecrets(err.message, envRef) });
    }
  });

  // 2. Get detailed parsed questions from the AnswerStore
  app.get('/api/answers', async (req, res) => {
    try {
      if (req.query.reload === 'true') {
        await ensureAnswerStoreLoaded(true);
      } else {
        await ensureAnswerStoreLoaded(false);
      }
      res.json({
        totalQuestions: answerStore.entries.length,
        entries: answerStore.entries
      });
    } catch (err) {
      res.status(500).json({ error: redactSecrets(err.message, envRef) });
    }
  });

  // 3. Upload answer key file (PDF, JSON, TXT, MD)
  app.post('/api/upload', (req, res) => {
    const rawFileName = req.query.filename || `answers_${Date.now()}.txt`;
    const safeFileName = path.basename(String(rawFileName)).replace(/[^a-zA-Z0-9_.-]/g, '_');
    const targetPath = path.join(answersDir, safeFileName);

    const writeStream = fs.createWriteStream(targetPath);
    req.pipe(writeStream);

    writeStream.on('finish', async () => {
      try {
        await ensureAnswerStoreLoaded(false);
        await answerStore.loadFile(targetPath);
        const fileEntries = answerStore.entries.filter((e) => e.source === safeFileName);
        broadcastEvent('answer_uploaded', {
          filename: safeFileName,
          questionsCount: fileEntries.length,
          totalQuestions: answerStore.entries.length
        });
        res.json({
          success: true,
          filename: safeFileName,
          questionsParsed: fileEntries.length,
          entries: fileEntries
        });
      } catch (err) {
        res.status(500).json({ error: `Saved file, but parsing failed: ${redactSecrets(err.message, envRef)}` });
      }
    });

    writeStream.on('error', (err) => {
      res.status(500).json({ error: `File write failed: ${redactSecrets(err.message, envRef)}` });
    });
  });

  // 4. Get current user settings (strictly masked credentials)
  app.get('/api/settings', (req, res) => {
    const geminiKey = envRef.GEMINI_API_KEYS || envRef.GEMINI_API_KEY || '';
    const maskedKey = geminiKey ? `${geminiKey.slice(0, 6)}...${geminiKey.slice(-4)}` : '';
    const groqKey = envRef.GROQ_API_KEY || '';
    const groqKeyMasked = groqKey ? `${groqKey.slice(0, 6)}...${groqKey.slice(-4)}` : '';

    const primaryModel = envRef.GEMINI_MODEL || 'gemini-3.5-flash-lite';
    const waterfall = envRef.GEMINI_MODELS || `${primaryModel},gemini-3.1-flash-lite,gemini-2.5-flash`;

    res.json({
      hasGeminiKey: Boolean(geminiKey),
      geminiKeyMasked: maskedKey,
      hasGroqKey: Boolean(groqKey),
      groqKeyMasked,
      geminiModel: primaryModel,
      geminiModels: waterfall,
      preferredLanguage: envRef.PREFERRED_LANGUAGE || 'auto',
      solveConcurrency: Number(envRef.SOLVE_CONCURRENCY) || 4,
      apiSpacingMs: Number(envRef.API_SPACING_MS) || 2200,
      targetSubjects: envRef.TARGET_SUBJECTS || '',
      targetTerm: envRef.TARGET_TERM || '',
      bitsEmail: envRef.BITS_EMAIL || '',
      hasBitsPass: Boolean(envRef.BITS_PASS),
      scalerEmail: envRef.SCALER_EMAIL || '',
      hasScalerPass: Boolean(envRef.SCALER_PASS)
    });
  });

  // 5. Update user credentials & API keys atomically with validation
  app.post('/api/settings', (req, res) => {
    try {
      const validation = validateSettingsPayload(req.body || {});
      if (!validation.valid) {
        return res.status(400).json({ error: validation.error });
      }
      updateEnvFile(validation.updates);
      res.json({ success: true, message: 'Settings saved to local environment successfully.' });
    } catch (err) {
      res.status(500).json({ error: `Failed to save settings: ${redactSecrets(err.message, envRef)}` });
    }
  });

  // 5.1 Read-only solver cache statistics
  app.get('/api/cache/stats', (req, res) => {
    try {
      const stats = getCacheStats(cacheDir);
      res.json({ ok: true, ...stats });
    } catch (err) {
      res.status(500).json({ ok: false, error: redactSecrets(err.message, envRef) });
    }
  });

  // 5.2 Clear / Prune solver cache from UI
  app.post('/api/cache/clear', async (req, res) => {
    try {
      const { pruneCache } = await import('./scripts/prune_cache.js');
      const summary = pruneCache({ all: true, dir: cacheDir });
      res.json({
        success: true,
        summary,
        stats: getCacheStats(cacheDir),
        message: `Cleared ${summary?.pruned ?? 0} cached solution(s) (${Math.round((summary?.bytesFreed ?? 0) / 1024)} KB freed).`
      });
    } catch (err) {
      res.status(500).json({ error: `Failed to clear cache: ${redactSecrets(err.message, envRef)}` });
    }
  });

  app.post('/api/cache/prune', async (req, res) => {
    try {
      const { pruneCache } = await import('./scripts/prune_cache.js');
      const summary = pruneCache({ all: false, dir: cacheDir });
      res.json({
        success: true,
        summary,
        stats: getCacheStats(cacheDir),
        message: `Pruned ${summary?.pruned ?? 0} expired/corrupt entries out of ${summary?.scanned ?? 0} scanned.`
      });
    } catch (err) {
      res.status(500).json({ error: `Failed to prune cache: ${redactSecrets(err.message, envRef)}` });
    }
  });

  // 6. Test Gemini API Key connectivity
  app.post('/api/test-key', async (req, res) => {
    const apiKey = (req.body?.apiKey || envRef.GEMINI_API_KEYS || envRef.GEMINI_API_KEY || '').trim();
    const modelName = (req.body?.model || envRef.GEMINI_MODEL || 'gemini-3.5-flash-lite').trim();
    const configuredPool = String(envRef.GEMINI_MODELS || '')
      .split(',')
      .map((m) => m.trim())
      .filter(Boolean);

    if (!apiKey) {
      return res.status(400).json({ success: false, message: 'API key is required to test connectivity.' });
    }

    const modelsToTry = Array.from(new Set([modelName, ...configuredPool, 'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-2.5-flash', 'gemini-3.8-flash'].filter(Boolean)));
    let lastError = null;

    try {
      const { GoogleGenAI } = await import('@google/genai');
      const firstKey = apiKey.split(',')[0].trim();
      const ai = new GoogleGenAI({ apiKey: firstKey });

      for (const m of modelsToTry) {
        try {
          await ai.models.generateContent({
            model: m,
            contents: [{ role: 'user', parts: [{ text: 'Ping' }] }]
          });
          const fallbackNote = m !== modelName ? ` (tested via fallback ${m} as ${modelName} was unavailable)` : '';
          return res.json({ success: true, message: `Connected successfully to Google Gemini (${m})!${fallbackNote}` });
        } catch (mErr) {
          lastError = mErr;
          const msg = mErr?.message || '';
          if (/api.?key|invalid argument|permission|unauthenticated|401|403/i.test(msg) && !/404|not found/i.test(msg)) {
            break;
          }
        }
      }
      res.json({ success: false, message: `Connection failed: ${redactSecrets(lastError?.message || 'Could not reach Gemini.', envRef)}` });
    } catch (err) {
      res.json({ success: false, message: `Connection failed: ${redactSecrets(err.message, envRef)}` });
    }
  });

  // 7. Trigger runner execution with authoritative lifecycle lock & `shell: false`
  app.post('/api/run', (req, res) => {
    if (lifecycle.isActive() || activeProcess) {
      return res.status(409).json({
        error: 'A run is already in progress. Stop it first or wait for completion.',
        lifecycle: lifecycle.getSnapshot()
      });
    }

    const validation = validateRunRequest(req.body || {}, { answersDir });
    if (!validation.valid) {
      return res.status(400).json({ error: validation.error });
    }

    const { args, envOverrides, meta } = validation;
    if (!lifecycle.beginPreflight({ platform: meta.platform, mode: meta.mode })) {
      return res.status(409).json({ error: 'A run is already in progress.' });
    }

    lastChildTelemetry = null;
    logBuffer.length = 0;
    traceBuffer.clear();

    lifecycle.markStarting();
    broadcastEvent('lifecycle', lifecycle.getSnapshot());
    broadcastEvent('run_start', { ...meta, args, runId: lifecycle.getSnapshot().runId });

    // Declares single authoritative IPC trace channel at spawn time (zero stdout-vs-IPC races).
    const ipcAuthoritative = envOverrides.SAAB_IPC_TRACE !== '0' && envRef.SAAB_IPC_TRACE !== '0';
    const procEnv = { ...envRef, ...envOverrides, ...(ipcAuthoritative ? { SAAB_IPC_TRACE: '1' } : {}) };

    try {
      activeProcess = spawnFn(process.execPath, args, {
        cwd: rootDir,
        shell: false,
        windowsHide: false,
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        env: procEnv
      });
    } catch (spawnErr) {
      const safeErr = redactSecrets(spawnErr.message, procEnv);
      lifecycle.markStartupError(safeErr);
      activeProcess = null;
      broadcastEvent('lifecycle', lifecycle.getSnapshot());
      broadcastEvent('run_end', { code: -1, error: safeErr, state: lifecycle.getSnapshot().state });
      return res.status(500).json({ error: safeErr, lifecycle: lifecycle.getSnapshot() });
    }

    const spawnedProc = activeProcess;
    let settled = false;

    const handleChildSettlement = (finalState, code, extra = {}) => {
      if (settled) return;
      settled = true;
      if (activeProcess === spawnedProc) {
        activeProcess = null;
      }
      const terminalWorkerState = finalState === 'STOPPED'
        ? WORKER_STATES.CANCELLED
        : (finalState === 'COMPLETED' ? WORKER_STATES.COMPLETED : WORKER_STATES.FAILED);
      const terminalReason = finalState === 'STOPPED'
        ? 'Cancelled by operator'
        : (finalState === 'COMPLETED' ? 'Run finished' : (extra.error || `Exited (${code ?? -1})`));
      const swept = lifecycle.finalizeActiveWorkers(terminalWorkerState, terminalReason);
      for (const w of swept) {
        broadcastEvent('worker_update', w);
      }
      broadcastEvent('lifecycle', lifecycle.getSnapshot());
      broadcastEvent('run_end', { code, state: finalState, ...extra });
    };

    spawnedProc.on?.('spawn', () => {
      if (lifecycle.getSnapshot().state === 'STARTING') {
        lifecycle.markRunning();
        broadcastEvent('lifecycle', lifecycle.getSnapshot());
      }
    });

    spawnedProc.stdout?.on?.('data', (chunk) => {
      const text = chunk.toString();
      recordLog('stdout', text);

      // Single authoritative source: skip stdout trace scraping when child emits structured IPC trace
      if (ipcAuthoritative) return;

      if (text.includes('ReAct Self-Correction') || text.includes('ReAct Retry Sweep')) {
        recordTraceEvent({ stage: 'self_correct', detail: text.trim() });
      } else if (text.includes('VERIFIED KEY')) {
        recordTraceEvent({ stage: 'ground_truth', detail: text.trim() });
      } else if (text.includes('Pre-submission audit passed')) {
        recordTraceEvent({ stage: 'audit_pass', detail: text.trim() });
      }
    });

    spawnedProc.stderr?.on?.('data', (chunk) => {
      recordLog('stderr', chunk.toString());
    });

    spawnedProc.on?.('message', (msg) => {
      if (!msg || typeof msg !== 'object') return;
      const safePayload = redactSecrets(msg.payload, procEnv);
      if (msg.type === 'telemetry' && safePayload) {
        lastChildTelemetry = safePayload;
        broadcastEvent('telemetry', safePayload);
      } else if (msg.type === 'run_progress') {
        lifecycle.updateProgress(safePayload);
        broadcastEvent('run_progress', safePayload);
        broadcastEvent('lifecycle', lifecycle.getSnapshot());
      } else if (msg.type === 'worker_update') {
        const resWorker = lifecycle.updateWorker(safePayload);
        if (resWorker.accepted && resWorker.worker) {
          broadcastEvent('worker_update', resWorker.worker);
        }
      } else if ((msg.type === 'trace_event' || msg.type === 'react_event') && safePayload) {
        recordTraceEvent(safePayload);
      }
    });

    spawnedProc.on?.('error', (err) => {
      const safeErr = redactSecrets(err.message, procEnv);
      lifecycle.markStartupError(safeErr);
      handleChildSettlement(lifecycle.getSnapshot().state, -1, { error: safeErr });
    });

    spawnedProc.on?.('close', (code) => {
      const finalState = lifecycle.markExited(code);
      handleChildSettlement(finalState, code, { killed: finalState === 'STOPPED' });
    });

    res.json({
      success: true,
      message: 'Academic assistant task initiated.',
      runId: lifecycle.getSnapshot().runId,
      lifecycle: lifecycle.getSnapshot(),
      args
    });
  });

  // 8. Terminate running process cleanly
  app.post('/api/stop', (req, res) => {
    if (!activeProcess && !lifecycle.isActive()) {
      return res.json({ message: 'No active process is running.', lifecycle: lifecycle.getSnapshot() });
    }

    try {
      lifecycle.markStopping();
      broadcastEvent('lifecycle', lifecycle.getSnapshot());
      const procToKill = activeProcess;
      killProcessTree(procToKill);
      res.json({
        success: true,
        message: 'Stop signal sent to active process.',
        lifecycle: lifecycle.getSnapshot()
      });
    } catch (err) {
      res.status(500).json({ error: redactSecrets(err.message, envRef) });
    }
  });

  // 9. SSE Stream Endpoint with monotonic ID & Last-Event-ID replay recovery
  app.get('/api/stream', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    const rawLastId = req.headers['last-event-id'] ?? req.query.sinceSeq;
    const hasSinceSeq = rawLastId !== undefined && rawLastId !== '' && /^\d+$/.test(String(rawLastId));
    const sinceSeq = hasSinceSeq ? parseInt(String(rawLastId), 10) : null;

    const oldestBufferedSeq = eventRingBuffer.length > 0 ? eventRingBuffer[0].id : nextEventSeq;
    const replayTruncated = sinceSeq !== null && sinceSeq < oldestBufferedSeq - 1;

    sseClients.add(res);

    res.write(`event: connected\ndata: ${JSON.stringify({
      time: new Date().toISOString(),
      latestSeq: nextEventSeq - 1,
      replayTruncated,
      lifecycle: lifecycle.getSnapshot(),
      traceSteps: traceBuffer.list()
    })}\n\n`);

    try {
      res.write(`event: telemetry\ndata: ${JSON.stringify(getActiveTelemetry())}\n\n`);
    } catch {}

    if (sinceSeq !== null) {
      for (const ev of eventRingBuffer) {
        if (ev.id > sinceSeq) {
          res.write(`id: ${ev.id}\nevent: ${ev.type}\ndata: ${JSON.stringify(ev.data)}\n\n`);
        }
      }
    } else {
      for (const item of logBuffer) {
        res.write(`event: log\ndata: ${JSON.stringify(item)}\n\n`);
      }
      for (const step of traceBuffer.list()) {
        res.write(`event: trace_event\ndata: ${JSON.stringify(step)}\n\n`);
      }
    }

    req.on('close', () => {
      sseClients.delete(res);
    });
  });

  // 10. System & AI Telemetry (returns running child telemetry when active)
  app.get('/api/telemetry', (req, res) => {
    try {
      res.json({ ok: true, telemetry: getActiveTelemetry() });
    } catch (err) {
      res.status(500).json({ ok: false, error: redactSecrets(err.message, envRef) });
    }
  });

  // 11. Run History Listing
  app.get('/api/runs', (req, res) => {
    try {
      if (!fs.existsSync(runsDir)) {
        return res.json({ ok: true, runs: [] });
      }
      const files = fs.readdirSync(runsDir).filter((f) => f.endsWith('.json'));
      const runs = [];
      for (const f of files) {
        try {
          const content = fs.readFileSync(path.join(runsDir, f), 'utf8');
          const parsed = JSON.parse(content);
          runs.push({
            runId: parsed.runId || f.replace('.json', ''),
            startedAt: parsed.startedAt || null,
            finishedAt: parsed.finishedAt || null,
            mode: parsed.mode || 'dry-run',
            metrics: parsed.metrics || {},
            entryCount: Array.isArray(parsed.entries) ? parsed.entries.length : 0
          });
        } catch {}
      }
      runs.sort((a, b) => new Date(b.startedAt || 0) - new Date(a.startedAt || 0));
      res.json({ ok: true, runs });
    } catch (err) {
      res.status(500).json({ ok: false, error: redactSecrets(err.message, envRef) });
    }
  });

  // 12. Run Record Detail & Redacted Export Inspector
  app.get('/api/runs/:runId', (req, res) => {
    const { runId } = req.params;
    if (!/^[a-zA-Z0-9_-]+$/.test(runId)) {
      return res.status(400).json({ ok: false, error: 'Invalid runId format' });
    }
    const filePath = path.join(runsDir, `${runId}.json`);
    if (!fs.existsSync(filePath)) {
      return res.status(404).json({ ok: false, error: 'Run record not found' });
    }
    try {
      const record = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      res.json({ ok: true, run: redactSecrets(record, envRef) });
    } catch (err) {
      res.status(500).json({ ok: false, error: redactSecrets(err.message, envRef) });
    }
  });

  // 13. Live Viewport Screenshot Stream
  app.get('/api/screenshot/latest', (req, res) => {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');

    const latestPath = path.join(debugDir, 'latest.png');
    if (fs.existsSync(latestPath)) {
      res.setHeader('Content-Type', 'image/png');
      return fs.createReadStream(latestPath).pipe(res);
    }

    if (fs.existsSync(debugDir)) {
      const pngs = fs.readdirSync(debugDir).filter((f) => f.endsWith('.png')).map((f) => ({
        name: f,
        time: fs.statSync(path.join(debugDir, f)).mtimeMs
      })).sort((a, b) => b.time - a.time);

      if (pngs.length > 0) {
        res.setHeader('Content-Type', 'image/png');
        return fs.createReadStream(path.join(debugDir, pngs[0].name)).pipe(res);
      }
    }

    res.setHeader('Content-Type', 'image/svg+xml');
    res.send(`<svg xmlns="http://www.w3.org/2000/svg" width="800" height="450" viewBox="0 0 800 450">
      <rect width="800" height="450" fill="#09090b" rx="8"/>
      <rect x="20" y="20" width="760" height="410" fill="none" stroke="#27272a" stroke-width="2" stroke-dasharray="6,6" rx="6"/>
      <circle cx="400" cy="200" r="32" fill="#18181d"/>
      <polygon points="392,188 414,200 392,212" fill="#a1a1aa"/>
      <text x="50%" y="260" text-anchor="middle" fill="#fafafa" font-family="-apple-system, BlinkMacSystemFont, Segoe UI, Roboto, sans-serif" font-size="16" font-weight="600">Headless Browser Stream Idle</text>
      <text x="50%" y="285" text-anchor="middle" fill="#94949f" font-family="-apple-system, BlinkMacSystemFont, Segoe UI, Roboto, sans-serif" font-size="13">Live Playwright viewports will mirror here when a run starts</text>
    </svg>`);
  });

  // Periodic SSE Telemetry and Screenshot Dispatcher (runs only while server active)
  const telemetryInterval = setInterval(() => {
    if (sseClients.size === 0) return;
    try {
      broadcastEvent('telemetry', getActiveTelemetry());
    } catch {}

    const latestPng = path.join(debugDir, 'latest.png');
    if (fs.existsSync(latestPng)) {
      try {
        const mtime = fs.statSync(latestPng).mtimeMs;
        if (mtime > lastScreenshotMtime) {
          lastScreenshotMtime = mtime;
          broadcastEvent('screenshot', { timestamp: mtime, url: `/api/screenshot/latest?t=${mtime}` });
        }
      } catch {}
    }
  }, options.telemetryIntervalMs || 3000);
  telemetryInterval.unref?.();

  // Fallback HTML route
  app.use((req, res) => {
    res.sendFile(path.join(uiDir, 'index.html'));
  });

  function start(portToUse = Number(envRef.UI_PORT) || 3000, remainingAttempts = 5) {
    return new Promise((resolve, reject) => {
      const tryListen = (p, left) => {
        const onError = (err) => {
          if (err.code === 'EADDRINUSE' && !envRef.UI_PORT && left > 0 && p !== 0) {
            const nextPort = Number(p) + 1;
            console.warn(`⚠️ Port ${p} is already in use. Retrying on port ${nextPort}...`);
            tryListen(nextPort, left - 1);
          } else if (err.code === 'EADDRINUSE') {
            console.error(`\n❌ Port ${p} is already in use by another running instance of Mission Control.`);
            reject(err);
          } else {
            reject(err);
          }
        };

        server.once('error', onError);
        server.listen(p, '127.0.0.1', () => {
          server.removeListener('error', onError);
          const addr = server.address();
          const boundPort = typeof addr === 'object' && addr ? addr.port : p;
          resolve({ port: boundPort, host: '127.0.0.1' });
        });
      };

      tryListen(portToUse, remainingAttempts);
    });
  }

  function stop() {
    clearInterval(telemetryInterval);
    if (activeProcess) {
      killProcessTree(activeProcess);
      activeProcess = null;
    }
    for (const client of sseClients) {
      try { client.end(); } catch {}
    }
    sseClients.clear();
    return new Promise((resolve) => {
      if (!server.listening) return resolve();
      server.close(() => resolve());
    });
  }

  return {
    app,
    server,
    lifecycle,
    broadcastEvent,
    start,
    stop
  };
}

const isMainModule = process.argv[1] && (
  process.platform === 'win32'
    ? path.resolve(process.argv[1]).toLowerCase() === path.resolve(__filename).toLowerCase()
    : path.resolve(process.argv[1]) === path.resolve(__filename)
);

if (isMainModule) {
  const instance = createUiServer();
  const cleanupAndExit = async (signal) => {
    await instance.stop();
    if (signal) process.exit(0);
  };
  process.on('SIGINT', () => cleanupAndExit('SIGINT'));
  process.on('SIGTERM', () => cleanupAndExit('SIGTERM'));
  process.on('exit', () => {
    instance.stop();
  });

  instance.start(process.env.UI_PORT || 3000)
    .then(({ port }) => {
      console.log(`\n============================================================`);
      console.log(`🚀 Mission Control Dashboard is live!`);
      console.log(`📡 URL: http://localhost:${port}`);
      console.log(`============================================================\n`);
    })
    .catch((err) => {
      console.error('Failed to start Mission Control server:', err.message);
      process.exit(1);
    });
}
