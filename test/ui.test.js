import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createUiServer } from '../ui_server.js';
import { launchBrowser } from './helpers/browser.js';

const REPO_UI_DIR = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', 'ui');

function setupTempData() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'saab-ui-e2e-'));
  fs.mkdirSync(path.join(dir, 'answers'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'runs'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.solver-cache'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'debug'), { recursive: true });

  fs.writeFileSync(
    path.join(dir, '.solver-cache', 'cached_q1.json'),
    JSON.stringify({ answer: 'Option A' }),
    'utf8'
  );

  fs.writeFileSync(
    path.join(dir, 'curriculum-cache-bits.json'),
    JSON.stringify({
      syncedAt: '2026-12-11T10:00:00Z',
      courses: [{ name: 'Information Security', slug: 'information-security-' }],
      pending: [{ title: 'Graded Quiz Week 1', course: 'Information Security', url: 'https://coursera.org/learn/information-security-/quiz1' }],
      deadlines: [
        {
          title: 'Graded Quiz Week 1',
          course: 'Information Security',
          courseSlug: 'information-security-',
          due: 'Tonight 11:59 PM',
          status: 'PENDING',
          url: 'https://coursera.org/learn/information-security-/quiz1'
        },
        {
          title: 'Study Project Phase 1: Group Submission',
          course: 'Information Security',
          isStaffGraded: true,
          due: 'Next Sunday',
          status: 'PENDING'
        }
      ]
    }),
    'utf8'
  );

  fs.writeFileSync(
    path.join(dir, 'runs', 'run_ui_e2e_1.json'),
    JSON.stringify({
      runId: 'run_ui_e2e_1',
      startedAt: '2026-12-11T11:00:00Z',
      finishedAt: '2026-12-11T11:02:00Z',
      mode: 'dry-run',
      metrics: { problemsSolved: 1, problemsDryRun: 2, problemsFailed: 1 },
      entries: [
        { title: 'Q1. Window Functions', result: 'pass', language: 'mysql' },
        { title: 'Q2. Spark Shuffle', result: 'fail', error: 'Key AIzaFakeSecretExposedInHistory99999 failed' }
      ]
    }),
    'utf8'
  );

  return dir;
}

test('SAAB V2 Operations Console: Shell, Views, Keyboard A11y, Dock Resize, and Visual Geometry', async (t) => {
  const tempRoot = setupTempData();
  const env = {
    GEMINI_API_KEYS: 'AIzaTestMockKeyForUI123456789',
    GEMINI_MODEL: 'gemini-3.5-flash-lite',
    PREFERRED_LANGUAGE: 'auto',
    SOLVE_CONCURRENCY: '4',
    API_SPACING_MS: '2200'
  };

  let activeMockChild = null;

  const srv = createUiServer({
    rootDir: tempRoot,
    uiDir: REPO_UI_DIR,
    envFilePath: path.join(tempRoot, '.env'),
    env,
    skipAnswerWarmup: true,
    answerStore: {
      entries: [{ source: 'demo.json', question: 'What is normalization in DBMS?', answer: 'Reducing redundancy' }],
      loadDirectory: async () => {},
      loadFile: async () => {}
    },
    telemetryFn: () => ({ gemini: { rpm: 3, limit: 15 }, groq: { circuitOpen: false } }),
    spawnFn: (cmd) => {
      const p = new EventEmitter();
      p.pid = cmd === 'taskkill' ? 99999 : 77777;
      p.stdout = new PassThrough();
      p.stderr = new PassThrough();
      p.kill = () => {};
      if (cmd !== 'taskkill') activeMockChild = p;
      return p;
    }
  });

  const { port } = await srv.start(0);
  const browser = await launchBrowser();

  t.after(async () => {
    await browser.close();
    await srv.stop();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  const pageErrors = [];
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  page.on('pageerror', (err) => pageErrors.push(err.message));

  // Verify no native blocking alert/confirm dialogs fire anywhere
  page.on('dialog', async (d) => {
    await d.dismiss();
    pageErrors.push(`Unexpected native dialog: ${d.message()}`);
  });

  await page.goto(baseUrl);
  await page.waitForSelector('#sseStatusText');
  await page.waitForFunction(() => document.getElementById('sseStatusText')?.textContent?.includes('Live'));

  // 1. Visual Geometry & Desktop Overflow Check + Non-blank Screenshot Baseline
  const desktopMetrics = await page.evaluate(() => {
    const doc = document.documentElement;
    const dock = document.getElementById('monitorDock');
    const rail = document.querySelector('.rail');
    const mutedColor = getComputedStyle(doc).getPropertyValue('--text-muted').trim();
    return {
      overflow: doc.scrollWidth > doc.clientWidth,
      railWidth: rail.getBoundingClientRect().width,
      dockHeight: dock.getBoundingClientRect().height,
      mutedColor
    };
  });
  assert.equal(desktopMetrics.overflow, false, 'Desktop 1440px should have zero horizontal overflow');
  assert.ok(desktopMetrics.railWidth >= 200, 'Expanded rail should be visible on desktop');
  assert.ok(desktopMetrics.dockHeight >= 140, 'Live monitor dock should render cleanly');
  assert.equal(desktopMetrics.mutedColor, '#94949f');

  const desktopPng = await page.screenshot({ fullPage: true });
  assert.ok(desktopPng.length > 5000, 'Desktop visual baseline screenshot should be non-trivial');

  // 2. Keyboard-Accessible Dock Resizing + LocalStorage Persistence Across Reload
  const resizer = page.locator('#dockResizer');
  const initialValNow = Number(await resizer.getAttribute('aria-valuenow'));
  await resizer.focus();
  await page.keyboard.press('Shift+ArrowUp');
  const grownValNow = Number(await resizer.getAttribute('aria-valuenow'));
  assert.ok(grownValNow > initialValNow, 'Shift+ArrowUp on separator should increase dock height');

  await page.reload();
  await page.waitForFunction(() => document.getElementById('sseStatusText')?.textContent?.includes('Live'));
  const persistedValNow = Number(await page.locator('#dockResizer').getAttribute('aria-valuenow'));
  assert.equal(persistedValNow, grownValNow, 'Dock height preference should persist across reload');

  // Switch dock to Right split and verify horizontal layout change
  await page.click('#btnToggleDockPosition');
  assert.equal(await page.getAttribute('#workspaceHost', 'data-dock-position'), 'right');
  const rightPng = await page.screenshot({ fullPage: true });
  assert.ok(rightPng.length > 5000);
  await page.click('#btnToggleDockPosition');
  assert.equal(await page.getAttribute('#workspaceHost', 'data-dock-position'), 'bottom');

  // Ctrl+J collapses and re-expands dock
  await page.keyboard.press('Control+j');
  assert.equal(await page.getAttribute('#workspaceHost', 'data-dock-open'), 'false');
  await page.keyboard.press('Control+j');
  assert.equal(await page.getAttribute('#workspaceHost', 'data-dock-open'), 'true');

  // 3. Practice Default + ConfirmDialog Gate & Escape Focus Restore
  assert.equal(await page.getAttribute('#scalerModeGroup [data-value="dry-run"]', 'aria-checked'), 'true');
  await page.click('#scalerModeGroup [data-value="submit"]');
  await page.click('#btnRunScaler');

  const confirmDialog = page.locator('[data-testid="confirm-dialog-backdrop"] [role="dialog"]');
  await confirmDialog.waitFor({ state: 'visible' });
  await page.keyboard.press('Escape');
  await confirmDialog.waitFor({ state: 'hidden' });
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'btnRunScaler', 'Focus should restore after Escape');

  // Switch safely back to dry-run
  await page.click('#scalerModeGroup [data-value="dry-run"]');

  // 4. Command Palette (Ctrl+K guarded inside inputs, opens outside inputs, switches to BITS view)
  await page.focus('#scalerSubjectInput');
  await page.keyboard.press('Control+k');
  assert.equal(await page.locator('[data-testid="command-palette"]').isVisible(), false, 'Ctrl+K should ignore focused text input');

  await page.click('#btnRunScaler', { trial: true });
  await page.evaluate(() => document.getElementById('btnCommandPalette').focus());
  await page.keyboard.press('Control+k');
  await page.locator('[data-testid="command-palette"]').waitFor({ state: 'visible' });
  await page.fill('[data-testid="command-palette"] input', 'BITS Pilani');
  await page.keyboard.press('Enter');
  assert.equal(await page.getAttribute('#nav-bits', 'aria-selected'), 'true');

  // BITS Deadlines Queue checks: Peer/Staff manual item must not enable Run action
  const deadlinesText = await page.locator('#bitsDeadlinesContainer').innerText();
  assert.ok(deadlinesText.includes('Study Project Phase 1'));
  assert.ok(deadlinesText.includes('MANUAL ONLY'));

  // 5. Run History Master-Detail + Search + Redacted Secrets
  await page.click('#nav-history');
  await page.click('.run-card');
  await page.waitForFunction(() => document.getElementById('detailRunTitle')?.textContent?.includes('run_ui_e2e_1'));
  const historyHtml = await page.locator('#detailRunEntries').innerText();
  assert.ok(historyHtml.includes('Window Functions'));
  assert.ok(!historyHtml.includes('AIzaFakeSecretExposedInHistory99999'), 'History view must render redacted key');

  await page.fill('#historyEntrySearch', 'Spark');
  const filteredText = await page.locator('#detailRunEntries').innerText();
  assert.ok(filteredText.includes('Spark Shuffle'));
  assert.ok(!filteredText.includes('Window Functions'));

  // 6. Settings 3-Tab Modal, Model Waterfall Preset, Live Cache Readout & Save Persistence
  await page.click('#btnOpenSettings');
  await page.locator('#settingsModal').waitFor({ state: 'visible' });
  await page.click('#btnApplyDefaultPool');
  assert.equal(
    await page.inputValue('#inputGeminiModels'),
    'gemini-3.5-flash-lite,gemini-3.1-flash-lite,gemini-2.5-flash'
  );
  await page.click('[data-settings-tab="engine"]');
  const readout = await page.locator('#settingsCacheReadout').innerText();
  assert.ok(readout.includes('1 entries'), `Expected 1 cached entry in readout, got: ${readout}`);

  await page.fill('#inputTargetTerm', 'SEM 4');
  await page.fill('#inputSolveConcurrency', '2');
  await page.click('#btnSaveSettings');
  await page.waitForFunction(() => document.getElementById('settingsSaveFeedback')?.textContent?.includes('successfully'));
  const savedEnvText = fs.readFileSync(path.join(tempRoot, '.env'), 'utf8');
  assert.match(savedEnvText, /SOLVE_CONCURRENCY=2/);
  assert.match(savedEnvText, /TARGET_TERM=SEM 4/);
  assert.match(savedEnvText, /GEMINI_MODELS=gemini-3\.5-flash-lite,gemini-3\.1-flash-lite,gemini-2\.5-flash/);
  await page.click('#btnCloseSettings');
  assert.equal(await page.inputValue('#scalerTermInput'), 'SEM 4');

  // 7. Study Notes Search + EmptyState Recovery
  await page.click('#nav-notes');
  await page.waitForFunction(() => document.getElementById('questionsContainer')?.innerText?.includes('normalization'));
  await page.fill('#filterQuestionsInput', 'zzzznonexistent');
  assert.ok((await page.locator('#questionsContainer').innerText()).includes('No Matching Questions'));
  await page.click('#questionsContainer button:has-text("Clear Search")');
  assert.ok((await page.locator('#questionsContainer').innerText()).includes('normalization'));

  // 8. Visual Layout Non-Overlap & Screenshot Stability Check (Desktop)
  await page.click('#nav-scaler');
  const layoutRects = await page.evaluate(() => {
    const header = document.querySelector('.topbar').getBoundingClientRect();
    const rail = document.querySelector('.rail').getBoundingClientRect();
    const workspace = document.getElementById('workspaceScroll').getBoundingClientRect();
    const resizer = document.getElementById('dockResizer').getBoundingClientRect();
    const dock = document.getElementById('monitorDock').getBoundingClientRect();
    return { header, rail, workspace, resizer, dock };
  });
  assert.ok(layoutRects.rail.right <= layoutRects.workspace.left + 1, 'Rail must not overlap workspace');
  assert.ok(layoutRects.workspace.bottom <= layoutRects.resizer.top + 1, 'Workspace must not overlap resizer');
  assert.ok(layoutRects.resizer.bottom <= layoutRects.dock.top + 1, 'Resizer must not overlap dock');
  const snap1 = await page.screenshot();
  const snap2 = await page.screenshot();
  assert.equal(Buffer.compare(snap1, snap2), 0, 'Static desktop shell must produce deterministic zero-jitter screenshots');

  // 8b. Live Workers & Execution Trace Tabs, Deduplication, Reload Restoration, and Termination Cleanup
  assert.equal((await page.locator('[data-dock-tab="react"]').innerText()).trim(), 'Execution Trace');
  await page.click('#btnRunScaler');
  await page.waitForFunction(() => Boolean(document.getElementById('systemStatusText')?.textContent?.includes('RUNNING') || document.getElementById('systemStatusText')?.textContent?.includes('STARTING')));

  activeMockChild.emit('spawn');
  activeMockChild.stdout.write('  [Worker 0] ReAct Self-Correction on Q1: Attempt 1 failed\n');
  activeMockChild.emit('message', { type: 'worker_update', payload: { workerId: 0, state: 'solving', title: 'Practice task 04', language: 'mysql', seq: 1 } });
  activeMockChild.emit('message', { type: 'worker_update', payload: { workerId: 1, state: 'waiting_mutex', title: 'Practice task 05', seq: 1 } });
  activeMockChild.emit('message', { type: 'worker_update', payload: { workerId: 2, state: 'completed', title: 'Practice task 06', durationMs: 2400, seq: 1 } });
  activeMockChild.emit('message', { type: 'worker_update', payload: { workerId: 3, state: 'idle', seq: 1 } });
  activeMockChild.emit('message', {
    type: 'trace_event',
    payload: { eventKey: 'ui_dedupe_1', workerId: 0, stage: 'self_correct', title: 'Practice task 04', detail: 'Retry attempt 2/3' }
  });
  activeMockChild.emit('message', {
    type: 'trace_event',
    payload: { eventKey: 'ui_dedupe_1', workerId: 0, stage: 'self_correct', title: 'Practice task 04', detail: 'Duplicate frame' }
  });

  await page.click('[data-dock-tab="workers"]');
  await page.waitForFunction(() => (document.getElementById('workersGrid')?.innerText || '').includes('Practice task 04'));
  const workersText = await page.locator('#workersGrid').innerText();
  assert.ok(workersText.includes('Worker 0'));
  assert.ok(workersText.includes('Processing'));
  assert.ok(workersText.includes('MYSQL'));
  assert.ok(workersText.includes('Resource lock'));
  assert.ok(workersText.includes('Completed in 2.4s'));
  assert.ok(workersText.includes('Available'));

  await page.click('[data-dock-tab="react"]');
  await page.waitForFunction(() => document.querySelectorAll('#reactEventFeed .trace-row').length === 1);
  assert.equal(await page.locator('#reactEventFeed .trace-row').count(), 1, 'Expected zero duplicate trace rows');

  // Reload mid-run -> confirm SSE connected & /api/status restore Workers + Execution Trace!
  await page.reload();
  await page.waitForFunction(() => document.getElementById('sseStatusText')?.textContent?.includes('Live'));
  await page.click('[data-dock-tab="workers"]');
  assert.ok((await page.locator('#workersGrid').innerText()).includes('Practice task 04'));
  await page.click('[data-dock-tab="react"]');
  assert.equal(await page.locator('#reactEventFeed .trace-row').count(), 1);

  // Unexpected child termination clears active workers -> Failed
  activeMockChild.emit('close', 1);
  await page.click('[data-dock-tab="workers"]');
  await page.waitForFunction(() => (document.getElementById('workersGrid')?.innerText || '').includes('Failed'));

  // 9. SSE Disconnect -> Reconnecting Banner Transition
  await page.route('**/api/stream*', (route) => route.abort());
  await page.reload();
  await page.waitForFunction(() => {
    const txt = document.getElementById('sseStatusText')?.textContent || '';
    const reconnectBtn = document.getElementById('btnSseReconnect');
    return txt.includes('Reconnecting') && reconnectBtn && !reconnectBtn.hidden;
  });

  // 10. Mobile (390x844) & Compact Tablet (1024x768) Overflow Verification
  await page.unroute('**/api/stream*');
  await page.setViewportSize({ width: 1024, height: 768 });
  const tabletOverflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
  assert.equal(tabletOverflow, false, 'Tablet 1024px should have zero horizontal overflow');

  const mobilePage = await browser.newPage({ viewport: { width: 390, height: 844 } });
  mobilePage.on('pageerror', (err) => pageErrors.push(err.message));
  await mobilePage.goto(baseUrl);
  await mobilePage.waitForFunction(() => document.getElementById('sseStatusText')?.textContent?.includes('Live'));
  const mobileOverflow = await mobilePage.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
  assert.equal(mobileOverflow, false, 'Mobile 390px should have zero horizontal overflow');
  const mobilePng = await mobilePage.screenshot({ fullPage: true });
  assert.ok(mobilePng.length > 3000, 'Mobile screenshot baseline should be non-trivial');
  await mobilePage.close();

  assert.deepEqual(pageErrors, [], `Expected zero page errors/dialogs, saw: ${pageErrors.join('; ')}`);
});
