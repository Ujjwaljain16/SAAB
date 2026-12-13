import 'dotenv/config';
import { chromium } from 'playwright';
import { getQueue, parseProgressCount } from './crawler.js';
import {
  solve, solverStats, looksTruncated, solveMCQ, solveWorkspace,
  commitSolution, evictSolution, recordWrongMCQOption, recordWrongMCQCombination,
  assertProviderConfigured, allProvidersExhausted, getQuotaReport,
  getWrongMCQOptions, getWrongMCQCombinations, makeMCQCacheKey, getProviderTelemetry
} from './solver.js';
import { injectAndSubmit } from './injector.js';
import { slurpWorkspaceContext, injectWorkspaceContext, waitForWorkspaceReady } from './workspace_manager.js';
import { slurpMCQContext, injectMCQAnswer } from './mcq_handler.js';
import { executeLabTask } from './lab_handler.js';
import { SEL } from './config.js';
import { snapshotPage } from './page_utils.js';
import { dataPath, envNumber } from './paths.js';
import { createCoalescedRunner, runWithDeadline } from './concurrency_utils.js';
import { makeRunState, markClassComplete, markProblemComplete } from './run_state.js';
import {
  previewCode, classifyFailureFeedback, resolveTargetLanguage, resolveActualProblemLanguage, selectProblemLanguage,
  getCurrentSelectedLanguageLabel, extractProblemContent, extractTestCases, extractEditorStarterCode,
  collectAssignmentProblems, collectQuestionTabs, mergeProblems, isSolvedNow, buildProblemsUrl, isLoginUrl, detectProblemType,
  isProblemLocked
} from './scaler_page.js';
import { pathToFileURL } from 'url';
import { normalizeScalerUrl, canonicalProblemUrl } from './scaler_url.js';
import { loginToScaler } from './scaler_login.js';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

let globalHaltRun = false;
let globalHaltReason = '';

let signalCount = 0;
function handleStopSignal(name, reason) {
  signalCount += 1;
  if (signalCount > 1) {
    console.log(`\n[${name}] Second signal received. Forcing exit.`);
    process.exit(130);
  }
  console.log(`\n[${name}] Halting gracefully after current operations to save state... (send again to force quit)`);
  globalHaltRun = true;
  globalHaltReason = reason;
}

process.on('SIGINT', () => handleStopSignal('SIGINT', 'Manually interrupted (SIGINT)'));
process.on('SIGTERM', () => handleStopSignal('SIGTERM', 'Terminated (SIGTERM)'));

const DELAY = (ms) => new Promise(r => setTimeout(r, ms));

function emitRunnerEvent(type, payload) {
  if (typeof process.send === 'function') {
    try {
      process.send({ type, timestamp: Date.now(), payload });
    } catch {}
  }
}

// Refuse unknown CLI arguments: a typo like `npm run start :mcq` used to be ignored and silently ran EVERYTHING in live-submit mode.
const KNOWN_FLAGS = ['--log-time', '--dry-run', '--submit', '--skip-labs', '--only-mcq', '--only-labs', '--bits', '--recheck', '--force', '--refresh-curriculum', '--live', '--clear-cache'];
const KNOWN_PREFIXES = ['--class=', '--subject=', '--term=', '--max-submissions=', '--course=', '--assignment=', '--e2e-class=', '--e2e-submit-lab=', '--lang=', '--language='];
const unknownArgs = process.argv.slice(2).filter((a) => !KNOWN_FLAGS.includes(a) && !KNOWN_PREFIXES.some((p) => a.startsWith(p)));
if (unknownArgs.length > 0) {
  console.error(`Unknown argument(s): ${unknownArgs.join(' ')}`);
  console.error(`Known flags: ${KNOWN_FLAGS.join(' ')} ${KNOWN_PREFIXES.map((p) => `${p}<value>`).join(' ')}`);
  console.error('For MCQ-only use: npm run start:mcq   (no space before the colon)');
  process.exit(2);
}
// Safe by default: runs in dry-run preview mode unless --submit or --live is explicitly requested.
const DRY_RUN = !process.argv.includes('--submit') && !process.argv.includes('--live');
const CLASS_FILTER = process.argv.find(a => a.startsWith('--class='))?.split('=')[1] || '';
const SUBJECT_FILTER = process.argv.find(a => a.startsWith('--subject='))?.split('=')[1] || '';
const TERM_FILTER = (process.argv.find(a => a.startsWith('--term='))?.split('=').slice(1).join('=') || process.env.TARGET_TERM || '').trim();
const USER_PREFERRED_LANGUAGE = (process.argv.find(a => a.startsWith('--lang=') || a.startsWith('--language='))?.split('=')[1] || process.env.PREFERRED_LANGUAGE || process.env.CODING_LANGUAGE || '').trim();
const SKIP_LABS = process.argv.includes('--skip-labs') || process.env.SKIP_LABS === 'true';
const ONLY_MCQ = process.argv.includes('--only-mcq') || process.env.ONLY_MCQ === 'true';
const ONLY_LABS = process.argv.includes('--only-labs') || process.env.ONLY_LABS === 'true';
const IS_BITS = process.argv.includes('--bits') || process.env.BITS === 'true';
const RUN_STATE_PATH = dataPath('run-state.json');
// TEST ONLY: --e2e-class=<id> runs the whole pipeline on ONE class even if it is fully solved (discovery, solved-skips and the
// checkpoint are bypassed; progress goes to run-state.e2e.json, never your real checkpoint). Never use it for real work.
const E2E_CLASS = process.argv.find(a => a.startsWith('--e2e-class='))?.split('=')[1] || '';
// Prefix every log line with seconds since start, to find where a run lags.
const LOG_TIME = process.argv.includes('--log-time') || process.env.SAAB_LOG_TIME === 'true';
if (LOG_TIME) {
  const t0 = Date.now();
  for (const method of ['log', 'warn', 'error']) {
    const original = console[method].bind(console);
    console[method] = (...args) => original(`[+${((Date.now() - t0) / 1000).toFixed(1).padStart(6)}s]`, ...args);
  }
}
// TEST ONLY, needs --e2e-class: press Run Task on ONE already-solved lab whose title contains this text, to exercise the submit path.
// Scaler warns that running a completed task resets later tasks; the agent cancels that warning and stops (never confirms it).
const E2E_SUBMIT_LAB = E2E_CLASS ? (process.argv.find(a => a.startsWith('--e2e-submit-lab='))?.split('=').slice(1).join('=') || '') : '';
const labOptionsFor = (title) =>
  E2E_SUBMIT_LAB && String(title).toLowerCase().includes(E2E_SUBMIT_LAB.toLowerCase()) ? { forceSubmit: true } : {};
const solvedGuard = (page, opts) => (E2E_CLASS ? Promise.resolve(false) : isSolvedNow(page, opts));

const SOLVE_CONCURRENCY = Math.max(1, Number(process.env.SOLVE_CONCURRENCY) || 4);
const PROBLEM_TIMEOUT_MS = envNumber('PROBLEM_TIMEOUT_MS', 180000);
// Safety valve: stop after this many submissions in one run (0 = unlimited). Workers may overshoot by SOLVE_CONCURRENCY - 1.
// Tries per MCQ (each wrong answer is excluded from the next try); after that the question is left alone.
const MAX_MCQ_TRIES = Math.max(1, Number(process.env.MCQ_MAX_TRIES) || 3);
const MAX_SUBMISSIONS = Math.max(0, Number(process.argv.find(a => a.startsWith('--max-submissions='))?.split('=')[1] ?? process.env.MAX_SUBMISSIONS) || 0);

class AsyncMutex {
  constructor() {
    this._queue = [];
    this._locked = false;
  }

  async acquire() {
    if (!this._locked) {
      this._locked = true;
      return () => this.release();
    }
    return new Promise((resolve) => {
      this._queue.push(resolve);
    }).then(() => () => this.release());
  }

  isLocked() {
    return this._locked;
  }

  release() {
    if (this._queue.length > 0) {
      const next = this._queue.shift();
      next();
    } else {
      this._locked = false;
    }
  }
}

const workspaceMutex = new AsyncMutex();

function createRunMetrics(runId = `run_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`) {
  return {
    runId,
    startedAt: Date.now(),
    classesSeen: 0,
    classesSkipped: 0,
    classesLocked: 0,
    problemsRead: 0,
    problemsSolved: 0,
    problemsDryRun: 0,
    problemsFailed: 0,
    problemsSkipped: 0,
    solveAttempts: 0,
    submitAttempts: 0,
    pageRecoveries: 0
  };
}

function printRunSummary(metrics, log) {
  const elapsedMs = Date.now() - metrics.startedAt;
  const elapsedSec = Math.round(elapsedMs / 1000);
  const totalDone = log.filter((entry) => entry.result === 'pass' || entry.result === 'dry-run').length;

  console.log('\n=== Run Summary ===');
  console.log(`Run ID: ${metrics.runId}`);
  console.log(`Classes seen: ${metrics.classesSeen}`);
  console.log(`Classes skipped from checkpoint: ${metrics.classesSkipped}`);
  if (metrics.classesLocked > 0) {
    console.log(`Classes locked: ${metrics.classesLocked}`);
  }
  console.log(`Problems read: ${metrics.problemsRead}`);
  console.log(`Solved: ${metrics.problemsSolved}`);
  console.log(`Dry-run previewed: ${metrics.problemsDryRun}`);
  console.log(`Failed: ${metrics.problemsFailed}`);
  console.log(`Skipped: ${metrics.problemsSkipped}`);
  console.log(`Solve attempts: ${metrics.solveAttempts}`);
  console.log(`Submit attempts: ${metrics.submitAttempts}`);
  if (metrics.pageRecoveries > 0) {
    console.log(`Page recoveries: ${metrics.pageRecoveries}`);
  }
  console.log(`Elapsed: ${elapsedSec}s`);
  console.log(`Provider requests: Gemini ${solverStats.geminiRequests}, Groq ${solverStats.groqRequests}, Grok ${solverStats.grokRequests}`);
  console.log(`Cache hits: ${solverStats.cacheHits}, misses: ${solverStats.cacheMisses}`);
  console.log(`Provider rate limits: ${solverStats.rateLimits}, server errors: ${solverStats.serverErrors}`);
  console.log(`Provider failures: ${solverStats.providerFailures}`);
  for (const q of getQuotaReport()) {
    const rate = Number.isFinite(q.effectiveRpm) ? `${q.effectiveRpm}/min` : 'unlimited';
    console.log(`Quota ${q.name}: ${q.used} request(s) today${q.rpd ? ` of ${q.rpd}` : ''}, rate ${rate}${q.exhausted ? ' [OUT OF QUOTA TODAY]' : ''}`);
  }
  console.log(`Completed entries: ${totalDone}/${log.length}`);
}

async function safeGoto(page, url, options = {}) {
  const maxRetries = 3;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    const opts = {
      waitUntil: attempt === 1 ? 'domcontentloaded' : 'commit',
      timeout: attempt === 1 ? 45000 : 60000,
      ...options
    };
    try {
      const response = await page.goto(url, opts);
      if (opts.waitUntil === 'commit') {
        await page.waitForLoadState('domcontentloaded', { timeout: 30000 }).catch(() => {});
      }
      return response;
    } catch (err) {
      const isAbort = /ERR_ABORTED|net::ERR_|aborted/i.test(err.message || '');
      const isTimeout = err.name === 'TimeoutError' || /timeout/i.test(err.message || '');
      if (attempt < maxRetries && (isAbort || isTimeout)) {
        // Exponential backoff with ±25% random jitter to avoid concurrent worker stampedes
        const baseDelay = 1500 * attempt;
        const jitter = (Math.random() * 0.5 - 0.25) * baseDelay;
        const delayMs = Math.round(baseDelay + jitter);
        console.log(`  [safeGoto] Navigation to ${url.slice(0, 65)} failed (${isAbort ? 'ERR_ABORTED' : 'timeout'}). Retrying in ${delayMs}ms (attempt ${attempt + 1}/${maxRetries})...`);
        await DELAY(delayMs);
        continue;
      }
      throw err;
    }
  }
}

const runCoalescedReauth = createCoalescedRunner(async (page, ctx, reason) => {
  console.log(`Session expired (${reason}). Re-authenticating...`);
  await loginToScaler(page);
  await ctx.storageState({ path: dataPath('session.json') }).catch(() => {});
});

async function ensureLoggedIn(page, ctx, reason = 'session check', intendedUrl = '') {
  if (!isLoginUrl(page.url())) {
    return;
  }
  const { leader } = await runCoalescedReauth(page, ctx, reason);
  if (!leader && !page.isClosed()) {
    const destination = intendedUrl || page.url();
    if (destination) await safeGoto(page, destination).catch(() => {});
  }
}

async function run() {
  if (process.argv.includes('--clear-cache')) {
    const { pruneCache } = await import('./scripts/prune_cache.js');
    pruneCache({ all: true });
  }

  if (IS_BITS) {
    const { runBits } = await import('./bits_main.js');
    return runBits();
  }

  assertProviderConfigured();

  // A first-time user who types `npm start` by reflex would otherwise start submitting for real without any warning.
  if (!DRY_RUN && !E2E_CLASS && process.env.SAAB_NO_BANNER !== 'true') {
    console.log('\n==================================================================');
    console.log(' LIVE MODE: SAAB will SUBMIT answers on your Scaler account.');
    console.log(' Wrong MCQ answers use up attempts. First time? Press Ctrl+C now and run:');
    console.log('   npm run dry-run:mcq                          (previews answers, submits nothing)');
    console.log('   node main.js --only-mcq --max-submissions=3  (a small live test)');
    console.log('==================================================================\n');
    await DELAY(8000);
  }

  const runState = makeRunState(RUN_STATE_PATH);
  if (E2E_CLASS) {
    console.warn(`\n!!! TEST MODE (--e2e-class=${E2E_CLASS}): solved-skips are DISABLED for this one class. Progress goes to run-state.e2e.json. Do not use this for real work. !!!\n`);
    runState.filePath = dataPath('run-state.e2e.json');
    runState.completedProblems.clear();
    runState.completedClasses.clear();
  }
  const metrics = createRunMetrics();
  let telemetryTimer = null;
  let totalPlannedClasses = 0;
  const emitProgressSnapshot = (phase = 'running') => {
    emitRunnerEvent('run_progress', {
      runId: metrics.runId,
      phase,
      classesDone: metrics.classesSeen,
      classesTotal: totalPlannedClasses,
      solved: metrics.problemsSolved,
      dryRun: metrics.problemsDryRun,
      failed: metrics.problemsFailed,
      skipped: metrics.problemsSkipped
    });
  };
  if (typeof process.send === 'function') {
    emitRunnerEvent('telemetry', getProviderTelemetry());
    emitProgressSnapshot('starting');
    telemetryTimer = setInterval(() => {
      emitRunnerEvent('telemetry', getProviderTelemetry());
      emitProgressSnapshot('running');
    }, 3000);
    telemetryTimer.unref?.();
  }
  const userDataDir = process.env.SAAB_PROFILE_DIR
    ? path.resolve(process.env.SAAB_PROFILE_DIR)
    : path.join(process.cwd(), 'temp_chrome_profile');
  // SAAB_HEADLESS / SAAB_BROWSER_CHANNEL exist so the test-suite can drive this file against a mock site.
  const browserChannel = process.env.SAAB_BROWSER_CHANNEL === undefined ? 'chrome' : process.env.SAAB_BROWSER_CHANNEL;
  const profileName = 'Profile 3';

  if (!fs.existsSync(userDataDir)) {
    console.error("temp_chrome_profile not found. Please run 'npm run auth' first.");
    process.exit(1);
  }

  console.log(`Launching Chrome with high-speed Page Pool (${SOLVE_CONCURRENCY} workers)... Mode: ${DRY_RUN ? 'dry-run' : 'submit'}${ONLY_MCQ ? ' [ONLY-MCQ]' : ''}${SKIP_LABS ? ' [SKIP-LABS]' : ''}`);

  const ctx = await chromium.launchPersistentContext(userDataDir, {
    headless: process.env.SAAB_HEADLESS === 'true',
    ...(browserChannel ? { channel: browserChannel } : {}),
    permissions: ['clipboard-read', 'clipboard-write'],
    args: [
      `--profile-directory=${profileName}`,
      '--disable-extensions',
      '--disable-sync',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--no-first-run',
      '--no-default-browser-check'
    ],
    viewport: { width: 1280, height: 720 }
  });

  // High-speed route optimization: block tracking, analytics, ads, and heavy media
  await ctx.route('**/*', (route) => {
    const req = route.request();
    const url = req.url();
    if (/google-analytics|googletagmanager|mixpanel|datadoghq|hotjar|sentry\.io|clarity\.ms|segment\.io|amplitude\.com|fullstory|facebook\.net|doubleclick/i.test(url)) {
      return route.abort();
    }
    if (['media'].includes(req.resourceType()) || /\.(mp4|webm|avi|mov|mp3|wav|ogg)(\?.*)?$/i.test(url)) {
      return route.abort();
    }
    return route.continue();
  });

  // Test-only hook: a module exporting `setup(ctx)` that registers mock routes on the browser context.
  if (process.env.SAAB_TEST_ROUTES) {
    const hook = await import(pathToFileURL(path.resolve(process.env.SAAB_TEST_ROUTES)).href);
    await hook.setup(ctx);
  }

  const log = [];
  const rawPush = log.push.bind(log);
  log.push = (entry) => {
    return rawPush({
      runId: metrics.runId,
      timestamp: new Date().toISOString(),
      ...entry
    });
  };

  try {
    let mainPage = ctx.pages()[0] || await ctx.newPage();

    console.log('Checking session on curriculum dashboard...');
    await safeGoto(mainPage, normalizeScalerUrl('https://www.scaler.com/academy/mentee-dashboard/core-curriculum/'));
    await ensureLoggedIn(mainPage, ctx, 'initial dashboard open');

    const queue = E2E_CLASS
      ? [{ classUrl: normalizeScalerUrl(`/academy/mentee-dashboard/class/${E2E_CLASS}`), pending: 'Assignment 0/0', subject: process.env.E2E_SUBJECT || 'SST DevOps & Cloud' }]
      : await getQueue(mainPage, { term: TERM_FILTER });
    let filteredQueue = queue;
    if (SUBJECT_FILTER) {
      filteredQueue = filteredQueue.filter(({ subject }) => (subject || '').toLowerCase().includes(SUBJECT_FILTER.toLowerCase()));
      console.log(`--subject filter active: "${SUBJECT_FILTER}", ${filteredQueue.length} class(es) matched.`);
    }
    if (CLASS_FILTER) {
      filteredQueue = filteredQueue.filter(({ classUrl }) => classUrl.includes(CLASS_FILTER));
      console.log(`--class filter active: "${CLASS_FILTER}", ${filteredQueue.length} class(es) matched.`);
    }

    if (queue.length === 0) {
      console.log("No pending questions found. Exiting.");
      await ctx.close();
      return;
    }

    if (filteredQueue.length !== queue.length) {
      console.log(`Skipping ${queue.length - filteredQueue.length} already completed classes from checkpoint.`);
      metrics.classesSkipped = queue.length - filteredQueue.length;
    }
    totalPlannedClasses = filteredQueue.length;
    emitProgressSnapshot('running');

    const lockedClasses = new Set();
    const permanentlySkippedUrls = new Set();
    const retryEligibleClasses = new Set();
    const workerSeqMap = new Map();

    function reportWorker(workerId, state, extra = {}) {
      const key = String(workerId);
      const nextSeq = (workerSeqMap.get(key) || 0) + 1;
      workerSeqMap.set(key, nextSeq);
      emitRunnerEvent('worker_update', {
        runId: metrics.runId,
        workerId,
        state,
        seq: nextSeq,
        ...extra
      });
    }

    async function processClass({ classUrl, pending, subject }, passNum = 1) {
      if (globalHaltRun || lockedClasses.has(classUrl)) return;

      if (mainPage.isClosed()) {
        try {
          mainPage = await ctx.newPage();
        } catch {
          globalHaltRun = true;
          globalHaltReason = 'The browser window was closed';
          return;
        }
      }

      metrics.classesSeen += 1;
      console.log(`\n============================================================`);
      console.log(`Processing class (Pass ${passNum}): ${classUrl}\nPending: ${pending}\nSubject: ${subject}`);
      console.log(`============================================================`);

      try {
        let problemsUrl = normalizeScalerUrl(`${classUrl}/assignment/problems?navref=cl_tb_br`);
        await safeGoto(mainPage, problemsUrl);
        await ensureLoggedIn(mainPage, ctx, 'assignment problems navigation', problemsUrl);

        // Check if class assignment problems are locked
        if (await isProblemLocked(mainPage)) {
          console.log(`\n  🔒 [LOCKED CLASS] Assignment problems are locked right now ("Problems will open in..."). Skipping class: ${classUrl}\n`);
          lockedClasses.add(classUrl);
          log.push({ title: `Class: ${classUrl}`, result: 'skipped' });
          metrics.classesLocked += 1;
          return;
        }

        const hasDirectProblems = await mainPage.waitForSelector('tr.table__row a[href*="/assignment/problems/"], a.cr-p-navigation-dock-item[href*="/assignment/problems/"]', { timeout: 8000 }).catch(() => null);
        if (!hasDirectProblems && !mainPage.url().includes('/assignment/problems')) {
          console.log(`  Falling back to tab navigation for class ${classUrl}...`);
          await safeGoto(mainPage, classUrl);
          await ensureLoggedIn(mainPage, ctx, 'class navigation', classUrl);

          const assignmentTab = mainPage.locator(SEL.assignmentTab).first();
          await assignmentTab.waitFor({ state: 'visible', timeout: 8000 }).catch(() => {});
          const assignmentHref = await assignmentTab.getAttribute('href').catch(() => null);
          if (assignmentHref) {
            problemsUrl = buildProblemsUrl(normalizeScalerUrl(assignmentHref.startsWith('http') ? assignmentHref : `https://www.scaler.com${assignmentHref}`));
            await safeGoto(mainPage, problemsUrl);
          } else {
            await assignmentTab.click().catch(() => {});
            await DELAY(1500);
          }
          await ensureLoggedIn(mainPage, ctx, 'assignment problems navigation', problemsUrl);
        }

        await mainPage.waitForSelector('tr.table__row a[href*="/assignment/problems/"], a.cr-p-navigation-dock-item[href*="/assignment/problems/"]', { timeout: 12000 }).catch(() => {});

        // The question dock renders before the problems table. Reading too early gave dock-only data (titles like "Q 1") and lost
        // the table's solved flags, so wait for the table itself (short, because some layouts only have the dock).
        await mainPage.waitForSelector('tr.table__row a.me-cr-problem-list__name, tr.table__row a.me-cr-problem-actions__btn', { timeout: 6000 }).catch(() => {});
        // Only real question links; if the table OR the dock says a problem is solved, it is solved and never touched.
        const readProblems = async () => mergeProblems(await collectAssignmentProblems(mainPage), await collectQuestionTabs(mainPage));
        let problems = await readProblems();
        for (let reloadN = 1; problems.length === 0 && reloadN <= 2; reloadN++) {
          // An empty list is almost always a slow page, not a class without questions (seen live after navigation timeouts).
          console.log(`  No problems rendered yet (slow page?); reloading (${reloadN}/2)...`);
          await mainPage.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
          await ensureLoggedIn(mainPage, ctx, 'assignment problems reload', problemsUrl);
          await mainPage.waitForSelector('tr.table__row a.me-cr-problem-list__name, a.cr-p-navigation-dock-item[href*="/assignment/problems/"]', { timeout: 25000 }).catch(() => {});
          problems = await readProblems();
        }
        for (const p of problems) {
          if (p.isSolved && !E2E_CLASS) runState.completedProblems.add(p.solveUrl);
        }

        if (problems.length === 0 || (await isProblemLocked(mainPage))) {
          if (await isProblemLocked(mainPage)) {
            console.log(`\n  🔒 [LOCKED CLASS] Assignment problems are locked right now ("Problems will open in..."). Skipping class: ${classUrl}\n`);
            lockedClasses.add(classUrl);
            log.push({ title: `Class: ${classUrl}`, result: 'skipped' });
            metrics.classesLocked += 1;
            return;
          }
          console.log('No assignment problems found on this page.');
          await snapshotPage(mainPage, 'no-problems-found', classUrl);
          return;
        }

      console.log(`Found ${problems.length} assignment problem(s). Initiating Page Pool workers...`);

      // Filter unsolved & cross-pass permanently skipped URLs
      let pendingProblems = problems.filter((p) => {
        const canon = canonicalProblemUrl(p.solveUrl);
        return !runState.completedProblems.has(canon) && !permanentlySkippedUrls.has(canon);
      });

      if (pendingProblems.length === 0) {
        console.log('All extracted problems in this class are already completed from checkpoint.');
        const progress = parseProgressCount(pending);
        if (!progress || progress.completed >= progress.total || problems.length >= progress.total) {
          markClassComplete(runState, classUrl);
        } else {
          console.log(`Class has ${pending} on dashboard, but extracted table had 0 pending. Retaining class for recheck.`);
        }
        return;
      }

      console.log(`Pending problems to solve: ${pendingProblems.length}/${problems.length}`);

      // Spawn Page Pool
      const requeuedProblems = new Set();
      const skippedInPass = new Set();
      const poolSize = Math.min(SOLVE_CONCURRENCY, pendingProblems.length);
      const workerPages = [];
      workerPages.push(mainPage); // Main page serves as worker 0
      for (let i = 1; i < poolSize; i++) {
        const workerPage = await ctx.newPage();
        workerPage.on('crash', () => console.warn(`  [Worker ${i}] Page crash detected.`));
        workerPages.push(workerPage);
      }

      let problemQueueIndex = 0;
      let scopeOrExhaustedSkipped = false;
      let transientFailureOccurred = false;
      let classIsLocked = false;
      // Labs / IDE problems need the single shared container slot and take 30-40s each. A worker that finds the slot busy defers
      // the problem instead of sitting idle, keeps doing other problems, and comes back to it when the slot is free.
      const deferredLabs = [];
      let inFlight = 0;
      // A worker that took a deferred lab spends several seconds navigating before it actually locks the slot; count it as taken so a
      // second worker does not grab another deferred lab in that window and end up blocked on the mutex.
      let labsReserved = 0;

      async function runWorker(initialPage, workerId) {
        let page = initialPage;
        let pageRecoveries = 0;
        let emittedIdleWait = false;
        let workerFatalErr = null;
        reportWorker(workerId, 'idle', { pass: passNum, detail: 'Worker ready' });

        try {
        while (!globalHaltRun && !classIsLocked) {
          if (allProvidersExhausted()) {
            globalHaltRun = true;
            globalHaltReason = 'All AI providers are out of daily quota. Add GROQ_API_KEY (free) or more GEMINI_API_KEYS, or resume tomorrow - progress is checkpointed.';
            break;
          }
          if (MAX_SUBMISSIONS && metrics.submitAttempts >= MAX_SUBMISSIONS) {
            globalHaltRun = true;
            globalHaltReason = `Reached submission cap (${MAX_SUBMISSIONS})`;
            break;
          }
          let problem;
          let tookDeferred = false;
          if (deferredLabs.length > 0 && !workspaceMutex.isLocked() && labsReserved === 0) {
            // The lab/IDE slot is the bottleneck (one container at a time, 30-60s each): the moment it is free, refill it from the
            // deferred labs instead of letting it sit idle until every other problem has been handed out.
            problem = deferredLabs.shift();
            tookDeferred = true;
            labsReserved += 1;
            emittedIdleWait = false;
          } else if (problemQueueIndex < pendingProblems.length) {
            problem = pendingProblems[problemQueueIndex++];
            emittedIdleWait = false;
          } else if (deferredLabs.length > 0 || inFlight > 0) {
            // Nothing free to do right now, but another worker may still defer a lab or be about to finish one: wait, don't leave early.
            if (!emittedIdleWait) {
              emittedIdleWait = true;
              reportWorker(workerId, 'idle', { pass: passNum, detail: 'Waiting for deferred slot' });
            }
            await DELAY(500);
            continue;
          } else {
            break;
          }
          inFlight += 1;

          const processProblemTask = async (problem) => {
          const solveUrl = problem.solveUrl.startsWith('http') ? problem.solveUrl : `https://www.scaler.com${problem.solveUrl}`;
          const canonicalSolveUrl = canonicalProblemUrl(solveUrl);
          if (runState.completedProblems.has(canonicalSolveUrl) || runState.completedProblems.has(solveUrl)) {
            console.log(`  [Worker ${workerId}] Checkpoint hit: ${problem.title}`);
            log.push({ title: problem.title, result: 'skipped' });
            metrics.problemsSkipped += 1;
            return;
          }

          if (classIsLocked) {
            console.log(`  [Worker ${workerId}] 🔒 Class assignment is locked. Skipping: ${problem.title}`);
            log.push({ title: problem.title, result: 'skipped' });
            metrics.problemsSkipped += 1;
            return;
          }

          console.log(`\n  [Worker ${workerId}] Navigating to: ${problem.title}`);
          metrics.problemsRead += 1;
          reportWorker(workerId, 'navigating', { pass: passNum, title: problem.title });

          const normalizedSolveUrl = normalizeScalerUrl(solveUrl);
          await safeGoto(page, normalizedSolveUrl);
          await ensureLoggedIn(page, ctx, `worker ${workerId} problem page`, normalizedSolveUrl);

          if (await isProblemLocked(page)) {
            console.log(`  [Worker ${workerId}] 🔒 Assignment problems are locked right now on Scaler ("Problems will open in..."). Skipping: ${problem.title}`);
            log.push({ title: problem.title, result: 'skipped' });
            metrics.problemsSkipped += 1;
            classIsLocked = true;
            return;
          }

          if (await solvedGuard(page, { wait: true })) {
            console.log(`  [Worker ${workerId}] Already solved on Scaler: ${problem.title}`);
            log.push({ title: problem.title, result: 'skipped' });
            metrics.problemsSkipped += 1;
            markProblemComplete(runState, solveUrl);
            return;
          }

          const targetLanguage = resolveTargetLanguage(subject);
          reportWorker(workerId, 'detecting', { pass: passNum, title: problem.title });
          let type = await detectProblemType(page);

          if (type === 'locked' || (await isProblemLocked(page))) {
            console.log(`  [Worker ${workerId}] 🔒 Assignment problems are locked right now on Scaler ("Problems will open in..."). Skipping: ${problem.title}`);
            log.push({ title: problem.title, result: 'skipped' });
            metrics.problemsSkipped += 1;
            classIsLocked = true;
            return;
          }

          for (let reloadN = 1; type === 'unknown' && reloadN <= 2; reloadN++) {
            if (classIsLocked || (await isProblemLocked(page))) {
              type = 'locked';
              break;
            }
            // Nothing recognisable has rendered (a slow page). Reload and look again; never guess a problem type.
            console.log(`  [Worker ${workerId}] Page not recognised yet; reloading (${reloadN}/2): ${problem.title}`);
            await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
            await ensureLoggedIn(page, ctx, `worker ${workerId} reload`, normalizedSolveUrl);
            type = await detectProblemType(page);
          }

          if (type === 'locked') {
            console.log(`  [Worker ${workerId}] 🔒 Assignment problems are locked right now on Scaler ("Problems will open in..."). Skipping: ${problem.title}`);
            log.push({ title: problem.title, result: 'skipped' });
            metrics.problemsSkipped += 1;
            classIsLocked = true;
            return;
          }
          if (type === 'unknown' && !requeuedProblems.has(solveUrl)) {
            // Usually a slow network, not a broken page: try it again after the rest of the queue, when the connection is less busy.
            requeuedProblems.add(solveUrl);
            pendingProblems.push(problem);
            console.log(`  [Worker ${workerId}] ↻ Page still not recognised; will retry it at the end of the queue: ${problem.title}`);
            return;
          }
          if (type === 'unknown') {
            console.log(`  [Worker ${workerId}] ✗ Could not recognise the problem type; skipping (no AI calls made): ${problem.title}`);
            await snapshotPage(page, 'unrecognized-problem-type', problem.title);
            metrics.problemsFailed += 1;
            transientFailureOccurred = true;
            log.push({ title: problem.title, result: 'fail' });
            return;
          }
          console.log(`  [Worker ${workerId}] Detected problem type: ${type} for ${problem.title}`);
          if (type === 'coding' && (await page.locator(SEL.problemEditor).count()) === 0) {
            await snapshotPage(page, 'unrecognized-problem-type', problem.title);
          }

          if (ONLY_MCQ && type !== 'mcq') {
            console.log(`  [Worker ${workerId}] ⏭️ Skipping non-MCQ problem (--only-mcq active): ${problem.title}`);
            skippedInPass.add(canonicalSolveUrl);
            permanentlySkippedUrls.add(canonicalSolveUrl);
            scopeOrExhaustedSkipped = true;
            metrics.problemsSkipped += 1;
            log.push({ title: problem.title, result: 'skipped' });
            return;
          }

          if (ONLY_LABS && type !== 'lab' && type !== 'vscode') {
            console.log(`  [Worker ${workerId}] ⏭️ Skipping non-lab problem (--only-labs active): ${problem.title}`);
            skippedInPass.add(canonicalSolveUrl);
            permanentlySkippedUrls.add(canonicalSolveUrl);
            scopeOrExhaustedSkipped = true;
            metrics.problemsSkipped += 1;
            log.push({ title: problem.title, result: 'skipped' });
            return;
          }

          let problemContent = await extractProblemContent(page);

          if (type === 'lab') {
            if (SKIP_LABS || ONLY_MCQ) {
              console.log(`  [Worker ${workerId}] ⏭️ Skipping terminal lab (${SKIP_LABS ? '--skip-labs' : '--only-mcq'} active): ${problem.title}`);
              skippedInPass.add(canonicalSolveUrl);
              permanentlySkippedUrls.add(canonicalSolveUrl);
              scopeOrExhaustedSkipped = true;
              metrics.problemsSkipped += 1;
              log.push({ title: problem.title, result: 'skipped' });
              return;
            }

            if (workspaceMutex.isLocked() && !problem.deferred) {
              problem.deferred = true;
              deferredLabs.push(problem);
              console.log(`  [Worker ${workerId}] Lab/IDE slot is busy; moving on and coming back to: ${problem.title}`);
              return;
            }
            if (workspaceMutex.isLocked()) {
              reportWorker(workerId, 'waiting_mutex', { pass: passNum, title: problem.title, problemType: 'lab', detail: 'Waiting for container slot' });
            }
            const release = await workspaceMutex.acquire();
            try {
              reportWorker(workerId, 'solving', { pass: passNum, title: problem.title, problemType: 'lab' });
              console.log(`  [Worker ${workerId}] Executing Maxwell container lab: ${problem.title}...`);
              // Waiting for the shared lab slot can take minutes: re-check before touching a container.
              if (await solvedGuard(page)) {
                console.log(`  [Worker ${workerId}] Already solved (found while waiting for the lab slot): ${problem.title}`);
                log.push({ title: problem.title, result: 'skipped' });
                metrics.problemsSkipped += 1;
                markProblemComplete(runState, solveUrl);
                return;
              }
              if (DRY_RUN) {
                metrics.problemsDryRun += 1;
                log.push({ title: problem.title, result: 'dry-run' });
                console.log(`  [Worker ${workerId}] ↺ DRY-RUN Lab: ${problem.title}`);
                return;
              }

              metrics.solveAttempts += 1;
              metrics.submitAttempts += 1;

              const labOptions = labOptionsFor(problem.title);
              if (labOptions.forceSubmit) {
                console.warn(`  [Worker ${workerId}] !!! TEST MODE: Run Task WILL be pressed on this already-solved lab: ${problem.title} !!!`);
              }
              const labResult = await executeLabTask(
                page,
                problem.title,
                `${problemContent.title}\n\n${problemContent.body}`,
                labOptions
              );

              log.push({ title: problem.title, result: labResult.status });

              if (labResult.status === 'pass') {
                metrics.problemsSolved += 1;
                console.log(`  [Worker ${workerId}] ✓ Lab Passed: ${problem.title}`);
                markProblemComplete(runState, solveUrl);
              } else {
                metrics.problemsFailed += 1;
                transientFailureOccurred = true;
                console.log(`  [Worker ${workerId}] ✗ Lab ${labResult.verdict}: ${problem.title}`);
                await snapshotPage(page, 'lab-fail', `${problem.title} :: ${labResult.verdict}`);
              }
            } finally {
              release();
            }
            return;
          }

          if (type === 'vscode') {
            if (SKIP_LABS || ONLY_MCQ) {
              console.log(`  [Worker ${workerId}] ⏭️ Skipping VS Code IDE problem (${SKIP_LABS ? '--skip-labs' : '--only-mcq'} active): ${problem.title}`);
              skippedInPass.add(canonicalSolveUrl);
              permanentlySkippedUrls.add(canonicalSolveUrl);
              scopeOrExhaustedSkipped = true;
              metrics.problemsSkipped += 1;
              log.push({ title: problem.title, result: 'skipped' });
              return;
            }

            if (DRY_RUN) {
              metrics.problemsDryRun += 1;
              log.push({ title: problem.title, result: 'dry-run' });
              console.log(`  [Worker ${workerId}] ↺ DRY-RUN VS Code IDE: ${problem.title}`);
              return;
            }

            if (workspaceMutex.isLocked() && !problem.deferred) {
              problem.deferred = true;
              deferredLabs.push(problem);
              console.log(`  [Worker ${workerId}] Lab/IDE slot is busy; moving on and coming back to: ${problem.title}`);
              return;
            }
            if (workspaceMutex.isLocked()) {
              reportWorker(workerId, 'waiting_mutex', { pass: passNum, title: problem.title, problemType: 'vscode', detail: 'Waiting for IDE slot' });
            }
            const release = await workspaceMutex.acquire();
            try {
              reportWorker(workerId, 'solving', { pass: passNum, title: problem.title, problemType: 'vscode' });
              console.log(`  [Worker ${workerId}] Solving VS Code IDE problem: ${problem.title}...`);
              if (await solvedGuard(page)) {
                console.log(`  [Worker ${workerId}] Already solved (found while waiting for the IDE slot): ${problem.title}`);
                log.push({ title: problem.title, result: 'skipped' });
                metrics.problemsSkipped += 1;
                markProblemComplete(runState, solveUrl);
                return;
              }
              metrics.solveAttempts += 1;

              // Open the IDE if it hasn't loaded yet
              const openBtn = page.locator('button:has-text("Open IDE"), a:has-text("Open IDE"), button:has-text("VS Code")').first();
              if (await openBtn.isVisible({ timeout: 3000 }).catch(() => false)) {
                await openBtn.click().catch(() => {});
                await page.waitForTimeout(3000);
              }

              await waitForWorkspaceReady(page);
              const workspaceFiles = await slurpWorkspaceContext(page);

              if (Object.keys(workspaceFiles).length === 0) {
                console.log(`  [Worker ${workerId}] ✗ Could not extract VS Code workspace files.`);
                metrics.problemsFailed += 1;
                transientFailureOccurred = true;
                log.push({ title: problem.title, result: 'fail' });
                return;
              }

              const wsResult = await solveWorkspace(problemContent, workspaceFiles);
              if (!wsResult?.fileMap || Object.keys(wsResult.fileMap).length === 0) {
                console.log(`  [Worker ${workerId}] ✗ AI returned empty fileMap for: ${problem.title}`);
                metrics.problemsFailed += 1;
                transientFailureOccurred = true;
                log.push({ title: problem.title, result: 'fail' });
                return;
              }

              if (await solvedGuard(page)) {
                console.log(`  [Worker ${workerId}] Became solved while the AI was working; not submitting: ${problem.title}`);
                log.push({ title: problem.title, result: 'skipped' });
                metrics.problemsSkipped += 1;
                markProblemComplete(runState, solveUrl);
                return;
              }
              await injectWorkspaceContext(page, wsResult.fileMap);
              reportWorker(workerId, 'submitting', { pass: passNum, title: problem.title, problemType: 'vscode' });
              metrics.submitAttempts += 1;

              // Click Run/Submit if available
              const submitBtn = page.locator(SEL.submitBtn).first();
              if (await submitBtn.isVisible({ timeout: 5000 }).catch(() => false)) {
                await submitBtn.click().catch(() => {});
                await page.waitForFunction(() => {
                  const t = (document.body.innerText || '').toLowerCase();
                  return t.includes('correct answer') || t.includes('all test cases passed') || t.includes('wrong answer') || t.includes('failed');
                }, { timeout: 40000 }).then(() => true).catch(() => false);

                const bodyText = await page.locator('body').innerText().catch(() => '');
                const passed = /correct answer|all test cases passed/i.test(bodyText);

                if (passed) {
                  metrics.problemsSolved += 1;
                  console.log(`  [Worker ${workerId}] ✓ VS Code IDE Passed: ${problem.title}`);
                  markProblemComplete(runState, solveUrl);
                  log.push({ title: problem.title, result: 'pass' });
                } else {
                  metrics.problemsFailed += 1;
                  transientFailureOccurred = true;
                  console.log(`  [Worker ${workerId}] ✗ VS Code IDE Failed: ${problem.title}`);
                  log.push({ title: problem.title, result: 'fail' });
                }
              } else {
                console.log(`  [Worker ${workerId}] ✗ No submit button found for VS Code problem.`);
                metrics.problemsFailed += 1;
                transientFailureOccurred = true;
                log.push({ title: problem.title, result: 'fail' });
              }
            } finally {
              release();
            }
            return;
          }

          if (type === 'mcq') {
            if (ONLY_LABS) {
              console.log(`  [Worker ${workerId}] ⏭️ Skipping MCQ (--only-labs active): ${problem.title}`);
              skippedInPass.add(canonicalSolveUrl);
              permanentlySkippedUrls.add(canonicalSolveUrl);
              scopeOrExhaustedSkipped = true;
              metrics.problemsSkipped += 1;
              log.push({ title: problem.title, result: 'skipped' });
              return;
            }
            // Up to MAX_MCQ_TRIES tries per question (default 3). Each wrong answer is remembered and excluded from the next try; after
            // the last try (or if earlier runs already burned that many) the question is left alone.
            let mcqFinished = false;
            for (let mcqTry = 1; mcqTry <= MAX_MCQ_TRIES && !mcqFinished && !globalHaltRun; mcqTry++) {
              if (mcqTry > 1) {
                // After a wrong answer the page can be left in an odd state: reload for a clean question and a fresh solved check.
                await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
                await ensureLoggedIn(page, ctx, `worker ${workerId} mcq retry`, normalizedSolveUrl);
                if (await solvedGuard(page, { wait: true })) {
                  console.log(`  [Worker ${workerId}] Already solved; stopping retries: ${problem.title}`);
                  log.push({ title: problem.title, result: 'skipped' });
                  metrics.problemsSkipped += 1;
                  markProblemComplete(runState, solveUrl);
                  break;
                }
              }

              problemContent = await slurpMCQContext(page);
              const isMulti = Boolean(problemContent.isMultiSelect);
              const mcqCacheKey = makeMCQCacheKey(problemContent);
              const triedWrong = isMulti ? getWrongMCQCombinations(mcqCacheKey) : getWrongMCQOptions(mcqCacheKey);
              if (triedWrong.length >= MAX_MCQ_TRIES) {
                console.log(`  [Worker ${workerId}] Already tried ${triedWrong.length} wrong answers (limit ${MAX_MCQ_TRIES}); leaving it: ${problem.title}`);
                skippedInPass.add(canonicalSolveUrl);
                permanentlySkippedUrls.add(canonicalSolveUrl);
                scopeOrExhaustedSkipped = true;
                metrics.problemsSkipped += 1;
                log.push({ title: problem.title, result: 'skipped' });
                break;
              }

              if (problemContent.attemptsLeft === 0) {
                console.log(`  [Worker ${workerId}] No attempts left on this question; nothing to do (no AI call made): ${problem.title}`);
                skippedInPass.add(canonicalSolveUrl);
                permanentlySkippedUrls.add(canonicalSolveUrl);
                scopeOrExhaustedSkipped = true;
                metrics.problemsSkipped += 1;
                log.push({ title: problem.title, result: 'skipped' });
                break;
              }

              const attemptsNote = problemContent.attemptsLeft == null ? '' : `, ${problemContent.attemptsLeft} attempt(s) left on page`;
              console.log(`  [Worker ${workerId}] Solving ${isMulti ? 'multi-select ' : ''}MCQ (try ${mcqTry}/${MAX_MCQ_TRIES}${attemptsNote}): ${problem.title}`);
              reportWorker(workerId, 'solving', {
                pass: passNum,
                title: problem.title,
                problemType: 'mcq',
                attempt: mcqTry,
                maxAttempts: MAX_MCQ_TRIES
              });
              metrics.solveAttempts += 1;
              const mcqResult = await solveMCQ(problemContent);

              if (mcqResult.failed) {
                if (mcqResult.fatal) {
                  globalHaltRun = true;
                  globalHaltReason = 'All AI providers are out of daily quota. Add GROQ_API_KEY (free) or more GEMINI_API_KEYS, or resume tomorrow - progress is checkpointed.';
                }
                metrics.problemsFailed += 1;
                transientFailureOccurred = true;
                log.push({ title: problem.title, result: 'fail' });
                console.log(`  [Worker ${workerId}] ✗ MCQ not answered (no valid AI answer, nothing submitted): ${problem.title}`);
                emitRunnerEvent('trace_event', {
                  eventKey: `p${passNum}:w${workerId}:${canonicalSolveUrl}:mcq_fail:${mcqTry}`,
                  workerId,
                  stage: 'error',
                  title: problem.title,
                  attempt: mcqTry,
                  maxAttempts: MAX_MCQ_TRIES,
                  detail: 'No valid AI answer (nothing submitted)'
                });
                break;
              }

              const targetMcqAnswer = isMulti
                ? (Array.isArray(mcqResult.selectedIndices) && mcqResult.selectedIndices.length > 0 ? mcqResult.selectedIndices : [mcqResult.bestOptionIndex])
                : mcqResult.bestOptionIndex;

              if (DRY_RUN) {
                metrics.problemsDryRun += 1;
                log.push({ title: problem.title, result: 'dry-run' });
                const previewText = isMulti
                  ? targetMcqAnswer.map((i) => i + 1).join(', ')
                  : String(mcqResult.bestOptionIndex + 1);
                console.log(`  [Worker ${workerId}] ↺ DRY-RUN MCQ Option(s): ${previewText}`);
                break;
              }

              // The AI call takes time; make sure the problem is still unsolved right before clicking anything.
              if (await solvedGuard(page)) {
                console.log(`  [Worker ${workerId}] Became solved while the AI was working; not submitting: ${problem.title}`);
                log.push({ title: problem.title, result: 'skipped' });
                metrics.problemsSkipped += 1;
                markProblemComplete(runState, solveUrl);
                break;
              }

              reportWorker(workerId, 'submitting', {
                pass: passNum,
                title: problem.title,
                problemType: 'mcq',
                attempt: mcqTry,
                maxAttempts: MAX_MCQ_TRIES
              });
              metrics.submitAttempts += 1;
              const mcqInjectResult = await injectMCQAnswer(page, targetMcqAnswer);

              if (mcqInjectResult.status === 'pass') {
                metrics.problemsSolved += 1;
                log.push({ title: problem.title, result: 'pass' });
                console.log(`  [Worker ${workerId}] ✓ MCQ Passed (try ${mcqTry}): ${problem.title}`);
                commitSolution(mcqResult.cacheKey, {
                  selectedIndices: isMulti ? targetMcqAnswer : [mcqResult.bestOptionIndex],
                  bestOptionIndex: mcqResult.bestOptionIndex,
                  reasoning: mcqResult.reasoning
                });
                markProblemComplete(runState, solveUrl);
                break;
              }

              evictSolution(mcqResult.cacheKey);
              console.log(`  [Worker ${workerId}] ✗ MCQ ${mcqInjectResult.verdict} (try ${mcqTry}/${MAX_MCQ_TRIES}): ${problem.title}`);

              if (mcqInjectResult.exhausted) {
                skippedInPass.add(canonicalSolveUrl);
                permanentlySkippedUrls.add(canonicalSolveUrl);
                scopeOrExhaustedSkipped = true;
                metrics.problemsSkipped += 1;
                log.push({ title: problem.title, result: 'skipped' });
                mcqFinished = true;
                break;
              }

              const confirmedWrong = mcqInjectResult.verdict === 'Incorrect';
              if (confirmedWrong) {
                if (isMulti) {
                  recordWrongMCQCombination(mcqResult.cacheKey, targetMcqAnswer);
                } else {
                  recordWrongMCQOption(mcqResult.cacheKey, mcqResult.bestOptionIndex);
                }
                const wrongLabel = isMulti
                  ? `Options [${targetMcqAnswer.map((i) => String.fromCharCode(65 + i)).join(', ')}]`
                  : `Option ${String.fromCharCode(65 + mcqResult.bestOptionIndex)}`;
                console.log(`  [Worker ${workerId}] 🔁 ReAct Self-Correction on ${problem.title}: ${wrongLabel} wrong (${mcqInjectResult.verdict}). Excluding from retry ${mcqTry + 1}/${MAX_MCQ_TRIES}...`);
                reportWorker(workerId, 'retrying', {
                  pass: passNum,
                  title: problem.title,
                  problemType: 'mcq',
                  attempt: mcqTry + 1,
                  maxAttempts: MAX_MCQ_TRIES,
                  detail: `Excluding ${wrongLabel}`
                });
                emitRunnerEvent('trace_event', {
                  eventKey: `p${passNum}:w${workerId}:${canonicalSolveUrl}:mcq_retry:${mcqTry}`,
                  workerId,
                  stage: 'self_correct',
                  title: problem.title,
                  attempt: mcqTry + 1,
                  maxAttempts: MAX_MCQ_TRIES,
                  detail: `${wrongLabel} wrong (${mcqInjectResult.verdict})`
                });
              }

              // Only a confirmed wrong answer earns another try; a timeout / unknown verdict must not keep clicking blindly.
              if (!confirmedWrong || mcqTry === MAX_MCQ_TRIES) {
                metrics.problemsFailed += 1;
                transientFailureOccurred = true;
                log.push({ title: problem.title, result: 'fail' });
                await snapshotPage(page, 'mcq-fail', `${problem.title} :: ${mcqInjectResult.verdict}`);
                mcqFinished = true;
              }
            }
            return;
          }

          // Coding problem — adapt dynamically to single-language domains (e.g. MySQL) OR switch to user's configured preference when multiple options exist
          const MAX_CODING_ATTEMPTS = 3;
          const preferredCodingLanguage = USER_PREFERRED_LANGUAGE || targetLanguage;
          await selectProblemLanguage(page, preferredCodingLanguage);
          const actualLang = await resolveActualProblemLanguage(page, preferredCodingLanguage);
          const codingLanguage = actualLang.language || targetLanguage;
          const selectedLanguageLabel = actualLang.label || (await getCurrentSelectedLanguageLabel(page));
          const starterCode = await extractEditorStarterCode(page);

          // Capture problem statement image if SQL/problem description embeds schema/sample screenshots
          let statementScreenshotBase64 = null;
          const statementImgCount = await page.locator('.cr-p-statement img').count().catch(() => 0);
          if (statementImgCount > 0) {
            statementScreenshotBase64 = await page
              .locator('.cr-p-statement')
              .first()
              .screenshot({ timeout: 5000 })
              .then((buf) => buf.toString('base64'))
              .catch(() => null);
          }

          let result = 'fail';
          let failureFeedback = '';
          let alreadySolved = false;

          for (let attempt = 1; attempt <= MAX_CODING_ATTEMPTS; attempt++) {
            if (globalHaltRun) break;

            // A slow judge verdict (or another worker / the user) may already have solved it: never submit onto a solved problem.
            if (attempt > 1 && (await solvedGuard(page))) {
              alreadySolved = true;
              break;
            }

            metrics.solveAttempts += 1;
            console.log(`  [Worker ${workerId}] Solving coding [${selectedLanguageLabel || codingLanguage}] (attempt ${attempt}): ${problem.title}`);
            reportWorker(workerId, attempt > 1 ? 'retrying' : 'solving', {
              pass: passNum,
              title: problem.title,
              problemType: 'coding',
              language: codingLanguage,
              attempt,
              maxAttempts: MAX_CODING_ATTEMPTS
            });

            const solveResult = await solve(
              `${problemContent.title}\n\n${problemContent.body}`,
              extractTestCases(problemContent.body),
              codingLanguage,
              {
                starterCode,
                selectedLanguageLabel,
                screenshotBase64: statementScreenshotBase64,
                previousFeedback: failureFeedback
                  ? `${classifyFailureFeedback(failureFeedback)}\nJudge Output:\n${failureFeedback}`
                  : '',
                attempt
              }
            );

            if (!solveResult?.ok) {
              if (solveResult?.type === 'rate_limit') {
                const waitSec = Number(solveResult.retryAfterSeconds || 5);
                if (solveResult.fatal) {
                  transientFailureOccurred = true;
                  globalHaltRun = true;
                  globalHaltReason = `Provider quota exhausted. ${solveResult.message || ''}`;
                  console.log(`  [Worker ${workerId}] Quota exhausted. Halting run.`);
                  break;
                }
                console.log(`  [Worker ${workerId}] Rate limited. Waiting ${waitSec}s...`);
                await DELAY((waitSec + 1) * 1000);
              }
              failureFeedback = solveResult?.message || 'Solver failed.';
              continue;
            }

            const code = solveResult.code;
            if (!code || looksTruncated(code, codingLanguage)) {
              failureFeedback = 'Generated code appears truncated. Regenerate full compilable code preserving starter scaffold.';
              console.log(`  [Worker ${workerId}] Code truncated, retrying without submit...`);
              continue;
            }

            if (DRY_RUN) {
              result = 'dry-run';
              metrics.problemsDryRun += 1;
              console.log(`  [Worker ${workerId}] Dry-run preview:\n${previewCode(code)}\n`);
              break;
            }

            if (await solvedGuard(page)) {
              alreadySolved = true;
              break;
            }

            reportWorker(workerId, 'submitting', {
              pass: passNum,
              title: problem.title,
              problemType: 'coding',
              language: codingLanguage,
              attempt,
              maxAttempts: MAX_CODING_ATTEMPTS
            });
            metrics.submitAttempts += 1;
            const submitResult = await injectAndSubmit(page, code);
            result = submitResult.status;

            if (result === 'pass') {
              metrics.problemsSolved += 1;
              console.log(`  [Worker ${workerId}] ✓ Passed! Verdict: ${submitResult.verdict}`);
              commitSolution(solveResult.cacheKey, { code, language: codingLanguage });
              break;
            }

            evictSolution(solveResult.cacheKey);
            failureFeedback = submitResult.feedback || submitResult.verdict || 'Submission failed.';
            console.log(`  [Worker ${workerId}] 🔁 ReAct Self-Correction on ${problem.title}: Attempt ${attempt} failed: ${failureFeedback.slice(0, 160)}... Reflecting on failure & adapting code for attempt ${attempt + 1}/${MAX_CODING_ATTEMPTS}...`);
            emitRunnerEvent('trace_event', {
              eventKey: `p${passNum}:w${workerId}:${canonicalSolveUrl}:coding_retry:${attempt}`,
              workerId,
              stage: 'self_correct',
              title: problem.title,
              language: codingLanguage,
              attempt: attempt + 1,
              maxAttempts: MAX_CODING_ATTEMPTS,
              detail: failureFeedback.slice(0, 140)
            });
            await DELAY(500);
          }

          if (alreadySolved) {
            console.log(`  [Worker ${workerId}] Already solved on Scaler; stopped without submitting: ${problem.title}`);
            log.push({ title: problem.title, result: 'skipped' });
            metrics.problemsSkipped += 1;
            markProblemComplete(runState, solveUrl);
            return;
          }

          if (!['pass', 'dry-run'].includes(result)) {
            metrics.problemsFailed += 1;
            transientFailureOccurred = true;
            await snapshotPage(page, 'coding-fail', `${problem.title} :: ${failureFeedback.slice(0, 300)}`);
          }

          log.push({ title: problem.title, result });
          const mark = result === 'pass' ? '✓' : (result === 'dry-run' ? '↺' : '✗');
          console.log(`  [Worker ${workerId}] ${mark} ${problem.title}`);

          if (result === 'pass') {
            markProblemComplete(runState, solveUrl);
          }
          };

          try {
            await runWithDeadline(() => processProblemTask(problem), {
              timeoutMs: PROBLEM_TIMEOUT_MS,
              label: problem.title,
              onTimeout: () => page.close().catch(() => {})
            });
          } catch (err) {
            const pageDied = page.isClosed();
            if (err?.code === 'PROBLEM_TIMEOUT') {
              metrics.problemsFailed += 1;
              transientFailureOccurred = true;
              log.push({ title: problem?.title || 'unknown', result: 'fail' });
              console.error(`  [Worker ${workerId}] ⏱️ Problem timeout on "${problem?.title}": ${err.message}`);
              emitRunnerEvent('trace_event', {
                eventKey: `p${passNum}:w${workerId}:timeout:${Date.now()}`,
                workerId,
                stage: 'error',
                title: problem?.title || 'Timed out task',
                detail: err.message
              });
            } else if (pageDied && problem && !problem.requeued) {
              // The browser page died under us (not the problem's fault): give the problem one more chance on a fresh page.
              problem.requeued = true;
              pendingProblems.push(problem);
              console.warn(`  [Worker ${workerId}] Page closed while on "${problem.title}"; re-queued once.`);
            } else {
              metrics.problemsFailed += 1;
              transientFailureOccurred = true;
              log.push({ title: problem?.title || 'unknown', result: 'fail' });
              console.error(`  [Worker ${workerId}] ✗ Unexpected error on "${problem?.title}": ${err.message}`);
              await snapshotPage(page, 'worker-error', `${problem?.title} :: ${err.message}`);
            }

            if (pageDied) {
              if (pageRecoveries >= 2) {
                console.error(`  [Worker ${workerId}] Its page keeps closing. Stopping this worker.`);
                workerFatalErr = new Error('Worker page closed repeatedly');
                reportWorker(workerId, 'error', { pass: passNum, title: problem?.title || '', detail: workerFatalErr.message });
                break;
              }
              pageRecoveries += 1;
              metrics.pageRecoveries += 1;
              reportWorker(workerId, 'recovering', { pass: passNum, title: problem?.title || '', detail: `Opening fresh page (${pageRecoveries}/2)` });
              emitRunnerEvent('trace_event', {
                eventKey: `p${passNum}:w${workerId}:recover:${pageRecoveries}:${Date.now()}`,
                workerId,
                stage: 'recovery',
                title: problem?.title || 'Browser Worker',
                detail: `Recovered crashed browser page (${pageRecoveries}/2)`
              });
              try {
                page = await ctx.newPage();
                page.on('crash', () => console.warn(`  [Worker ${workerId}] Page crash detected.`));
                workerPages[workerId] = page;
                console.log(`  [Worker ${workerId}] Opened a fresh page (recovery ${pageRecoveries}/2).`);
              } catch (openErr) {
                console.error(`  [Worker ${workerId}] Cannot open a new page (${openErr.message}). Stopping this worker.`);
                workerFatalErr = openErr;
                reportWorker(workerId, 'error', { pass: passNum, detail: openErr.message });
                break;
              }
            }
          } finally {
            inFlight -= 1;
            if (tookDeferred) labsReserved -= 1;
          }
        }
        } catch (unexpectedWorkerErr) {
          workerFatalErr = unexpectedWorkerErr;
          reportWorker(workerId, 'error', { pass: passNum, detail: unexpectedWorkerErr?.message || 'Worker loop failed' });
        } finally {
          if (!workerFatalErr) {
            const terminalState = globalHaltRun ? 'cancelled' : 'completed';
            reportWorker(workerId, terminalState, {
              pass: passNum,
              detail: globalHaltRun ? (globalHaltReason || 'Cancelled') : 'Class queue finished'
            });
          }
        }
      }

      // Execute all workers concurrently (Pass 1)
      const workers = workerPages.map((workerPage, i) => runWorker(workerPage, i));
      await Promise.all(workers);

      // ReAct Multi-Pass Retry Sweep within this class (excludes problems intentionally skipped by scope/attempts)
      const getRemainingUnsolved = () => problems.filter((p) => {
        const canonical = canonicalProblemUrl(p.solveUrl);
        return !runState.completedProblems.has(canonical) && !skippedInPass.has(canonical) && !permanentlySkippedUrls.has(canonical);
      });

      let remainingUnsolved = getRemainingUnsolved();
      if (remainingUnsolved.length > 0 && !globalHaltRun && !classIsLocked && !DRY_RUN && !allProvidersExhausted()) {
        console.log(`\n============================================================`);
        console.log(`🔁 [ReAct Retry Sweep] Pass 1 finished. ${remainingUnsolved.length} problem(s) remain unsolved in this class.`);
        console.log(`Starting self-correcting retry sweep: ${remainingUnsolved.map(p => p.title).join(', ')}`);
        console.log(`============================================================\n`);
        emitRunnerEvent('trace_event', {
          eventKey: `sweep:class:${classUrl}:${passNum}`,
          stage: 'sweep_start',
          title: `Class Retry Sweep (Pass ${passNum})`,
          detail: `${remainingUnsolved.length} problem(s): ${remainingUnsolved.map((p) => p.title).join(', ').slice(0, 140)}`
        });

        pendingProblems = remainingUnsolved;
        problemQueueIndex = 0;
        transientFailureOccurred = false;
        deferredLabs.length = 0;
        requeuedProblems.clear();

        const activeSweepPages = workerPages.filter(p => !p.isClosed());
        if (activeSweepPages.length === 0) {
          activeSweepPages.push(await ctx.newPage());
        }
        const sweepWorkers = activeSweepPages.map((workerPage, i) => runWorker(workerPage, i));
        await Promise.all(sweepWorkers);
      }

      if (!workerPages[0].isClosed()) mainPage = workerPages[0];

      // Close extra worker pages to release memory, keeping mainPage
      for (let i = 1; i < workerPages.length; i++) {
        await workerPages[i].close().catch(() => {});
      }

      const remainingAfterSweep = getRemainingUnsolved();
      const curriculumFullyDone = remainingAfterSweep.length === 0;

      if (!DRY_RUN && curriculumFullyDone && !scopeOrExhaustedSkipped && !transientFailureOccurred && !globalHaltRun && !classIsLocked) {
        console.log(`✓ All problems passed for class: ${classUrl}. Marking class complete!`);
        markClassComplete(runState, classUrl);
        retryEligibleClasses.delete(classUrl);
      } else if (!DRY_RUN && (!curriculumFullyDone || transientFailureOccurred) && !globalHaltRun && !classIsLocked) {
        retryEligibleClasses.add(classUrl);
        console.log(`Class ${classUrl} has ${remainingAfterSweep.length} retry-eligible problem(s) remaining.`);
      } else if (DRY_RUN) {
        console.log(`↺ Dry-run preview completed for class: ${classUrl}`);
      } else {
        retryEligibleClasses.delete(classUrl);
        console.log(`Class ${classUrl} has ${remainingAfterSweep.length} unsolved problem(s) remaining.`);
      }
    } catch (classErr) {
      console.error(`  ⚠️ Error processing class ${classUrl}:`, classErr.message);
      metrics.classesSkipped += 1;
    }
  }

  // Pass 1: Process each class in the initial queue
  for (const item of filteredQueue) {
    if (globalHaltRun) break;
    await processClass(item, 1);
  }

  // Global Multi-Pass ReAct Sweep across classes with actual unsolved/retry-eligible problems (skips scope-only classes)
  const classesForGlobalSweep = filteredQueue.filter(
    (c) => retryEligibleClasses.has(c.classUrl) && !runState.completedClasses.has(c.classUrl) && !lockedClasses.has(c.classUrl)
  );

  if (classesForGlobalSweep.length > 0 && !globalHaltRun && !DRY_RUN && !allProvidersExhausted()) {
    console.log(`\n============================================================`);
    console.log(`🔁 [Global ReAct Sweep] Initial class queue completed.`);
    console.log(`${classesForGlobalSweep.length} class(es) still have pending problems. Starting final global retry sweep...`);
    console.log(`============================================================\n`);
    emitRunnerEvent('trace_event', {
      eventKey: `sweep:global:${metrics.runId}`,
      stage: 'sweep_start',
      title: 'Global Retry Sweep',
      detail: `${classesForGlobalSweep.length} class(es) with retry-eligible problems`
    });

    for (const item of classesForGlobalSweep) {
      if (globalHaltRun || allProvidersExhausted()) break;
      await processClass(item, 2);
    }
  }
  } finally {
    if (telemetryTimer) clearInterval(telemetryTimer);
    emitRunnerEvent('telemetry', getProviderTelemetry());
    emitProgressSnapshot(globalHaltRun ? 'stopped' : 'completed');
    try {
      const runRecord = {
        runId: metrics.runId,
        startedAt: new Date(metrics.startedAt).toISOString(),
        finishedAt: new Date().toISOString(),
        mode: DRY_RUN ? 'dry-run' : 'submit',
        metrics,
        entries: log
      };
      const logJson = JSON.stringify(log, null, 2);
      fs.writeFileSync(dataPath('run-log.json'), logJson);
      // Keep a per-run history indexed by runId so runs can be correlated and audited
      fs.mkdirSync(dataPath('runs'), { recursive: true });
      fs.writeFileSync(dataPath('runs', `${metrics.runId}.json`), JSON.stringify(runRecord, null, 2));
    } catch {}

    if (globalHaltRun) {
      console.log(`\nStopped: ${globalHaltReason}`);
    }

    printRunSummary(metrics, log);
    console.log(`\nDone. ${log.filter(l => l.result === 'pass').length}/${log.length} passed. Run log saved to run-log.json.`);
    await ctx.close().catch(() => {});
  }
}

run().catch((err) => {
  // Setup mistakes (no API key, ...) get a plain message, not a stack trace; real bugs keep theirs.
  if (err?.expected) console.error(`\n${err.message}\n`);
  else console.error(err);
  process.exitCode = 1;
});
