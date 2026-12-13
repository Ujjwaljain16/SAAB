import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createUiServer } from '../ui_server.js';
import {
  redactSecrets,
  validateRunRequest,
  LIFECYCLE_STATES,
  WORKER_STATES,
  createBoundedTraceBuffer
} from '../ui_server_utils.js';

function makeTempWorkspace() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'saab-ui-test-'));
  fs.mkdirSync(path.join(dir, 'answers'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'runs'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.solver-cache'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'debug'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'ui'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'ui', 'index.html'), '<!doctype html><html><body>ok</body></html>', 'utf8');
  return dir;
}

function makeFakeChild(pid = 43210) {
  const proc = new EventEmitter();
  proc.pid = pid;
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.killed = false;
  proc.kill = () => {
    proc.killed = true;
  };
  return proc;
}

function requestJson(baseUrl, urlPath, options = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlPath, baseUrl);
    const body = options.body !== undefined ? JSON.stringify(options.body) : null;
    const req = http.request(parsed, {
      method: options.method || 'GET',
      headers: {
        ...(body ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } : {}),
        ...(options.headers || {})
      }
    }, (res) => {
      let raw = '';
      res.on('data', (c) => { raw += c; });
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, headers: res.headers, json: JSON.parse(raw), raw });
        } catch {
          resolve({ status: res.statusCode, headers: res.headers, json: null, raw });
        }
      });
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

test('redactSecrets strips Gemini/Groq keys, env secrets, and bearer tokens from text and nested objects', () => {
  const env = {
    GEMINI_API_KEYS: 'AIzaTestFakeSecretKey999888777666',
    GROQ_API_KEY: 'gsk_superSecretGroqToken1234567890',
    BITS_PASS: 'myCourseraPassword!'
  };

  const dirtyText = 'Error using AIzaTestFakeSecretKey999888777666 with BITS_PASS=myCourseraPassword! and Authorization: Bearer tok_abcdef1234567890';
  const cleaned = redactSecrets(dirtyText, env);
  assert.ok(!cleaned.includes('AIzaTestFakeSecretKey999888777666'));
  assert.ok(!cleaned.includes('myCourseraPassword!'));
  assert.ok(!cleaned.includes('tok_abcdef1234567890'));

  const nested = redactSecrets({
    apiKey: 'AIzaTestFakeSecretKey999888777666',
    entries: [{ note: 'key gsk_superSecretGroqToken1234567890 failed' }]
  }, env);
  assert.equal(nested.apiKey, '[REDACTED]');
  assert.ok(!nested.entries[0].note.includes('gsk_superSecretGroqToken1234567890'));
});

test('validateRunRequest enforces strict allowlists, safe dry-run default, and blocks injection attempts', () => {
  const answersDir = path.join(os.tmpdir(), 'saab-ans-check');
  const def = validateRunRequest({ platform: 'bits' }, { answersDir });
  assert.equal(def.valid, true);
  assert.deepEqual(def.args, ['main.js', '--bits', '--dry-run']);

  const badFlag = validateRunRequest({ platform: 'scaler', scalerClass: '--eval=bad' }, { answersDir });
  assert.equal(badFlag.valid, false);

  const badShell = validateRunRequest({ platform: 'bits', course: 'db; rm -rf /' }, { answersDir });
  assert.equal(badShell.valid, false);

  const badTraversal = validateRunRequest({ platform: 'bits', answersPath: '../../.env' }, { answersDir });
  assert.equal(badTraversal.valid, false);

  const validTerm = validateRunRequest({ platform: 'scaler', scalerTerm: 'SEM 5' }, { answersDir });
  assert.equal(validTerm.valid, true);
  assert.ok(validTerm.args.includes('--term=SEM 5'));
  assert.equal(validTerm.envOverrides.TARGET_TERM, 'SEM 5');

  const badTerm = validateRunRequest({ platform: 'scaler', scalerTerm: '--eval=bad' }, { answersDir });
  assert.equal(badTerm.valid, false);
});

test('ui_server binds on 127.0.0.1, enforces Origin checks, masks credentials, and updates .env atomically', async (t) => {
  const tempDir = makeTempWorkspace();
  const env = {
    GEMINI_API_KEYS: 'AIzaTestSecret1234567890ABCDEF',
    GROQ_API_KEY: 'gsk_testSecret9876543210ZYXWVU',
    BITS_EMAIL: 'student@online.bits-pilani.ac.in',
    BITS_PASS: 'topsecret123',
    PREFERRED_LANGUAGE: 'auto'
  };

  const srv = createUiServer({
    rootDir: tempDir,
    envFilePath: path.join(tempDir, '.env'),
    env,
    skipAnswerWarmup: true,
    answerStore: { entries: [], loadDirectory: async () => {}, loadFile: async () => {} },
    telemetryFn: () => ({ gemini: { rpm: 1, limit: 15, dailyUsed: 2, dailyLimit: 1500 }, groq: { circuitOpen: false } })
  });

  const started = await srv.start(0);
  t.after(async () => {
    await srv.stop();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  assert.equal(started.host, '127.0.0.1');
  const baseUrl = `http://127.0.0.1:${started.port}`;

  // Cross-origin POST blocked
  const crossOriginRes = await requestJson(baseUrl, '/api/settings', {
    method: 'POST',
    headers: { Origin: 'https://evil.example.com' },
    body: { solveConcurrency: 2 }
  });
  assert.equal(crossOriginRes.status, 403);

  // Settings endpoint strictly masks secrets
  const settingsRes = await requestJson(baseUrl, '/api/settings');
  assert.equal(settingsRes.status, 200);
  assert.equal(settingsRes.json.hasGeminiKey, true);
  assert.equal(settingsRes.json.hasBitsPass, true);
  assert.ok(!settingsRes.raw.includes('AIzaTestSecret1234567890ABCDEF'));
  assert.ok(!settingsRes.raw.includes('topsecret123'));

  // Settings bounds & model pool validation
  const badBounds = await requestJson(baseUrl, '/api/settings', {
    method: 'POST',
    body: { solveConcurrency: 99 }
  });
  assert.equal(badBounds.status, 400);

  const badModels = await requestJson(baseUrl, '/api/settings', {
    method: 'POST',
    body: { geminiModels: 'invalid model with spaces' }
  });
  assert.equal(badModels.status, 400);

  // Valid settings write atomically to .env
  const goodSave = await requestJson(baseUrl, '/api/settings', {
    method: 'POST',
    body: {
      solveConcurrency: 3,
      preferredLanguage: 'python',
      geminiModels: 'gemini-3.5-flash-lite, gemini-3.1-flash-lite, gemini-2.5-flash'
    }
  });
  assert.equal(goodSave.status, 200);
  const envOnDisk = fs.readFileSync(path.join(tempDir, '.env'), 'utf8');
  assert.match(envOnDisk, /SOLVE_CONCURRENCY=3/);
  assert.match(envOnDisk, /PREFERRED_LANGUAGE=python/);
  assert.match(envOnDisk, /GEMINI_MODELS=gemini-3\.5-flash-lite,gemini-3\.1-flash-lite,gemini-2\.5-flash/);
});

test('ui_server manages authoritative run lifecycle, shell:false spawn, duplicate start 409, IPC telemetry, and stop transition', async (t) => {
  const tempDir = makeTempWorkspace();
  const spawnCalls = [];
  let childProc = null;

  const srv = createUiServer({
    rootDir: tempDir,
    env: {},
    skipAnswerWarmup: true,
    answerStore: { entries: [], loadDirectory: async () => {}, loadFile: async () => {} },
    telemetryFn: () => ({ source: 'server-idle', gemini: { rpm: 0 } }),
    spawnFn: (cmd, args, opts) => {
      spawnCalls.push({ cmd, args, opts });
      if (cmd === 'taskkill') return makeFakeChild(99999);
      childProc = makeFakeChild(54321);
      return childProc;
    }
  });

  const started = await srv.start(0);
  t.after(async () => {
    await srv.stop();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  const baseUrl = `http://127.0.0.1:${started.port}`;

  // Start run -> shell: false and stdio includes 'ipc'
  const runRes = await requestJson(baseUrl, '/api/run', {
    method: 'POST',
    body: { platform: 'scaler', mode: 'dry-run', scalerScope: 'only-mcq', preferredLanguage: 'mysql' }
  });
  assert.equal(runRes.status, 200);
  assert.equal(spawnCalls.length, 1);
  assert.equal(spawnCalls[0].opts.shell, false);
  assert.deepEqual(spawnCalls[0].opts.stdio, ['ignore', 'pipe', 'pipe', 'ipc']);
  assert.ok(spawnCalls[0].args.includes('--dry-run'));
  assert.ok(spawnCalls[0].args.includes('--only-mcq'));
  assert.ok(spawnCalls[0].args.includes('--lang=mysql'));

  childProc.emit('spawn');
  let statusRes = await requestJson(baseUrl, '/api/status');
  assert.equal(statusRes.json.isRunning, true);
  assert.equal(statusRes.json.lifecycle.state, LIFECYCLE_STATES.RUNNING);

  // Duplicate start rejected with 409
  const dupRes = await requestJson(baseUrl, '/api/run', {
    method: 'POST',
    body: { platform: 'bits', mode: 'dry-run' }
  });
  assert.equal(dupRes.status, 409);

  // Child IPC telemetry overrides idle server telemetry
  childProc.emit('message', {
    type: 'telemetry',
    payload: { source: 'child-ipc', gemini: { rpm: 7, limit: 15 } }
  });
  const telRes = await requestJson(baseUrl, '/api/telemetry');
  assert.equal(telRes.json.telemetry.source, 'child-ipc');
  assert.equal(telRes.json.telemetry.gemini.rpm, 7);

  // Stop transitions to STOPPING -> close transitions to STOPPED (not FAILED)
  const stopRes = await requestJson(baseUrl, '/api/stop', { method: 'POST' });
  assert.equal(stopRes.status, 200);
  assert.equal(stopRes.json.lifecycle.state, LIFECYCLE_STATES.STOPPING);

  childProc.emit('close', 1);
  statusRes = await requestJson(baseUrl, '/api/status');
  assert.equal(statusRes.json.isRunning, false);
  assert.equal(statusRes.json.lifecycle.state, LIFECYCLE_STATES.STOPPED);

  // Subsequent spawn error transitions cleanly to STARTUP_ERROR without locking server
  const errRun = await requestJson(baseUrl, '/api/run', {
    method: 'POST',
    body: { platform: 'bits', mode: 'dry-run' }
  });
  assert.equal(errRun.status, 200);
  childProc.emit('error', new Error('ENOENT fake spawn failure'));
  statusRes = await requestJson(baseUrl, '/api/status');
  assert.equal(statusRes.json.isRunning, false);
  assert.equal(statusRes.json.lifecycle.state, LIFECYCLE_STATES.STARTUP_ERROR);
});

test('ui_server replays missed SSE events via Last-Event-ID and redacts /api/runs/:runId exports', async (t) => {
  const tempDir = makeTempWorkspace();
  const env = { GEMINI_API_KEY: 'AIzaRunHistorySecretValue999999' };
  fs.writeFileSync(
    path.join(tempDir, 'runs', 'run_test_1.json'),
    JSON.stringify({
      runId: 'run_test_1',
      mode: 'dry-run',
      startedAt: '2026-12-11T10:00:00Z',
      entries: [{ title: 'Q1', error: 'Failed with key AIzaRunHistorySecretValue999999' }]
    }),
    'utf8'
  );

  const srv = createUiServer({
    rootDir: tempDir,
    env,
    skipAnswerWarmup: true,
    answerStore: { entries: [], loadDirectory: async () => {}, loadFile: async () => {} }
  });

  const started = await srv.start(0);
  t.after(async () => {
    await srv.stop();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  const baseUrl = `http://127.0.0.1:${started.port}`;

  // Redacted run export
  const runDetail = await requestJson(baseUrl, '/api/runs/run_test_1');
  assert.equal(runDetail.status, 200);
  assert.ok(!runDetail.raw.includes('AIzaRunHistorySecretValue999999'));

  // Emit 3 events
  const seq1 = srv.broadcastEvent('log', { stream: 'stdout', text: 'line one' });
  srv.broadcastEvent('log', { stream: 'stdout', text: 'line two AIzaRunHistorySecretValue999999' });
  srv.broadcastEvent('log', { stream: 'stdout', text: 'line three' });

  // Connect to SSE requesting replay after seq1
  const sseText = await new Promise((resolve, reject) => {
    const req = http.get(`${baseUrl}/api/stream`, {
      headers: { 'Last-Event-ID': String(seq1) }
    }, (res) => {
      let buf = '';
      res.on('data', (chunk) => {
        buf += chunk.toString();
        if (buf.includes('line three')) {
          req.destroy();
          resolve(buf);
        }
      });
    });
    req.on('error', (err) => {
      if (err.code !== 'ECONNRESET') reject(err);
    });
  });

  assert.ok(!sseText.includes('line one'), 'Should not replay event at or before Last-Event-ID');
  assert.ok(sseText.includes('line two'), 'Should replay missed event 2');
  assert.ok(sseText.includes('line three'), 'Should replay missed event 3');
  assert.ok(!sseText.includes('AIzaRunHistorySecretValue999999'), 'Should redact secrets in SSE replay');
});

test('GET /api/cache/stats reports count and byte size without mutating, and clear empties temp cache', async (t) => {
  const tempDir = makeTempWorkspace();
  const cacheFile = path.join(tempDir, '.solver-cache', 'item1.json');
  fs.writeFileSync(cacheFile, JSON.stringify({ ok: true, padding: 'x'.repeat(256) }), 'utf8');

  const srv = createUiServer({
    rootDir: tempDir,
    skipAnswerWarmup: true,
    answerStore: { entries: [], loadDirectory: async () => {}, loadFile: async () => {} }
  });
  const started = await srv.start(0);
  t.after(async () => {
    await srv.stop();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  const baseUrl = `http://127.0.0.1:${started.port}`;

  const statsRes = await requestJson(baseUrl, '/api/cache/stats');
  assert.equal(statsRes.status, 200);
  assert.equal(statsRes.json.count, 1);
  assert.ok(statsRes.json.bytes > 200);
  assert.ok(fs.existsSync(cacheFile));

  const clearRes = await requestJson(baseUrl, '/api/cache/clear', { method: 'POST' });
  assert.equal(clearRes.status, 200);
  assert.equal(clearRes.json.stats.count, 0);
  assert.equal(fs.existsSync(cacheFile), false);
});

test('worker_update rejects duplicate/out-of-order seq & malformed payloads, sweeps active workers on crash/stop, and enforces single authoritative IPC trace', async (t) => {
  // Bounded trace buffer check
  const buf = createBoundedTraceBuffer(3);
  assert.ok(buf.push({ eventKey: 'k1', stage: 'lifecycle', detail: 'one' }));
  assert.equal(buf.push({ eventKey: 'k1', stage: 'lifecycle', detail: 'dup k1' }), null);
  buf.push({ eventKey: 'k2', stage: 'self_correct', detail: 'two' });
  buf.push({ eventKey: 'k3', stage: 'audit_pass', detail: 'three' });
  buf.push({ eventKey: 'k4', stage: 'completed', detail: 'four' });
  assert.equal(buf.list().length, 3);
  assert.equal(buf.list()[0].detail, 'two');

  const tempDir = makeTempWorkspace();
  let childProc = null;
  const env = { GEMINI_API_KEY: 'AIzaSecretInWorkerLog99999999' };

  const srv = createUiServer({
    rootDir: tempDir,
    env,
    skipAnswerWarmup: true,
    answerStore: { entries: [], loadDirectory: async () => {}, loadFile: async () => {} },
    spawnFn: (cmd) => {
      if (cmd === 'taskkill') return makeFakeChild(99999);
      childProc = makeFakeChild(65432);
      return childProc;
    }
  });

  const started = await srv.start(0);
  t.after(async () => {
    await srv.stop();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  const baseUrl = `http://127.0.0.1:${started.port}`;

  // Collect live SSE events from client connection
  const sseChunks = [];
  const sseReq = http.get(`${baseUrl}/api/stream`, (res) => {
    res.on('data', (c) => sseChunks.push(c.toString()));
  });
  sseReq.on('error', () => {});
  t.after(() => sseReq.destroy());

  await requestJson(baseUrl, '/api/run', { method: 'POST', body: { platform: 'scaler', mode: 'dry-run' } });
  childProc.emit('spawn');

  // Stdout arrives BEFORE IPC — must NOT emit duplicate trace_event when SAAB_IPC_TRACE=1
  childProc.stdout.write('  [Worker 0] ReAct Self-Correction on Q1: Attempt 1 failed\n');
  await new Promise((r) => setTimeout(r, 25));

  // Malformed worker updates must be safely ignored
  childProc.emit('message', { type: 'worker_update', payload: { workerId: 0, state: 'invented_bad_state', seq: 1 } });
  childProc.emit('message', { type: 'worker_update', payload: null });

  // Valid worker updates with seq 1 -> duplicate seq 1 (rejected) -> stale seq 0 (rejected) -> seq 2 (accepted)
  childProc.emit('message', { type: 'worker_update', payload: { workerId: 0, state: 'solving', title: 'Q1', seq: 1, language: 'mysql' } });
  childProc.emit('message', { type: 'worker_update', payload: { workerId: 0, state: 'failed', title: 'DUP', seq: 1 } });
  childProc.emit('message', { type: 'worker_update', payload: { workerId: 0, state: 'idle', title: 'STALE', seq: 0 } });
  childProc.emit('message', { type: 'worker_update', payload: { workerId: 1, state: 'waiting_mutex', title: 'Q2 Lab', seq: 1 } });

  // Duplicate trace_event with secret
  childProc.emit('message', {
    type: 'trace_event',
    payload: { eventKey: 'ev_1', workerId: 0, stage: 'self_correct', title: 'Q1', detail: 'Retry with AIzaSecretInWorkerLog99999999' }
  });
  childProc.emit('message', {
    type: 'trace_event',
    payload: { eventKey: 'ev_1', workerId: 0, stage: 'self_correct', title: 'Q1', detail: 'Duplicate IPC frame' }
  });

  await new Promise((r) => setTimeout(r, 40));

  let statusRes = await requestJson(baseUrl, '/api/status');
  assert.equal(statusRes.json.lifecycle.workers['0'].state, WORKER_STATES.SOLVING);
  assert.equal(statusRes.json.lifecycle.workers['0'].title, 'Q1');
  assert.equal(statusRes.json.lifecycle.workers['1'].state, WORKER_STATES.WAITING_MUTEX);
  assert.equal(statusRes.json.traceSteps.length, 1, 'Expected single authoritative IPC trace entry (zero stdout/duplicate)');
  assert.ok(!JSON.stringify(statusRes.json.traceSteps).includes('AIzaSecretInWorkerLog99999999'));

  // Unexpected non-zero child crash must sweep ALL non-terminal workers to failed
  childProc.emit('close', 137);
  await new Promise((r) => setTimeout(r, 30));
  statusRes = await requestJson(baseUrl, '/api/status');
  assert.equal(statusRes.json.lifecycle.state, LIFECYCLE_STATES.FAILED);
  assert.equal(statusRes.json.lifecycle.workers['0'].state, WORKER_STATES.FAILED);
  assert.equal(statusRes.json.lifecycle.workers['1'].state, WORKER_STATES.FAILED);

  // SSE stream must emit only the authoritative IPC trace_event (not a stdout trace_event), with zero secret leaks
  const allSse = sseChunks.join('');
  const traceFrames = allSse.split('\n\n').filter((f) => f.includes('event: trace_event'));
  assert.equal(traceFrames.length, 1, `Expected exactly 1 SSE trace_event frame, got ${traceFrames.length}`);
  assert.ok(!allSse.includes('Duplicate IPC frame'));
  assert.ok(!traceFrames[0].includes('Attempt 1 failed'));
  assert.ok(!allSse.includes('AIzaSecretInWorkerLog99999999'));
});

