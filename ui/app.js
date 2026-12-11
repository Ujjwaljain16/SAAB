import { createAppStore } from './state/store.js';
import { createSseClient } from './state/sse.js';
import { createLogViewer } from './components/log_viewer.js';
import { initResizableDock } from './components/resizable_dock.js';
import { initCommandPalette } from './components/command_palette.js';
import { createEmptyState } from './components/empty_state.js';
import { initScalerView } from './views/scaler_view.js';
import { initBitsView } from './views/bits_view.js';
import { initNotesView } from './views/notes_view.js';
import { initHistoryView } from './views/history_view.js';
import { initSettingsModal } from './views/settings_modal.js';

const store = createAppStore();

const api = {
  async get(url) {
    const res = await fetch(url);
    const json = await res.json();
    if (!res.ok) throw new Error(json.error || json.message || `HTTP ${res.status}`);
    return json;
  },
  async post(url, body) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    const json = await res.json();
    if (!res.ok) throw new Error(json.error || json.message || `HTTP ${res.status}`);
    return json;
  }
};

// Shell elements
const appShell = document.getElementById('appShell');
const btnToggleSidebar = document.getElementById('btnToggleSidebar');
const railBackdrop = document.getElementById('railBackdrop');
const navTabs = Array.from(document.querySelectorAll('.rail__item[data-view]'));
const viewPanels = {
  scaler: document.getElementById('view-scaler'),
  bits: document.getElementById('view-bits'),
  notes: document.getElementById('view-notes'),
  history: document.getElementById('view-history')
};

const systemStatusBadge = document.getElementById('systemStatusBadge');
const systemStatusText = document.getElementById('systemStatusText');
const sseStatusBadge = document.getElementById('sseStatusBadge');
const sseStatusText = document.getElementById('sseStatusText');
const btnSseReconnect = document.getElementById('btnSseReconnect');
const geminiRpmEl = document.getElementById('geminiRpm');
const groqStatusBadge = document.getElementById('groqStatusBadge');
const groqStatusEl = document.getElementById('groqStatus');
const navBitsPendingBadge = document.getElementById('navBitsPendingBadge');
const navNotesCountBadge = document.getElementById('navNotesCountBadge');
const navRunsCountBadge = document.getElementById('navRunsCountBadge');

// Live Monitor & Dock elements
const workspaceHost = document.getElementById('workspaceHost');
const dockEl = document.getElementById('monitorDock');
const resizerEl = document.getElementById('dockResizer');
const btnToggleDockPos = document.getElementById('btnToggleDockPosition');
const btnToggleDockOpen = document.getElementById('btnToggleDockOpen');
const dockTabs = Array.from(document.querySelectorAll('[data-dock-tab]'));
const dockPanes = Array.from(document.querySelectorAll('[data-dock-pane]'));
const liveCanvasImg = document.getElementById('liveCanvasImg');
const canvasLastUpdated = document.getElementById('canvasLastUpdated');
const btnRefreshCanvas = document.getElementById('btnRefreshCanvas');
const workersSummaryBar = document.getElementById('workersSummaryBar');
const workersGrid = document.getElementById('workersGrid');
const dockPaneWorkers = document.getElementById('dockPaneWorkers');
const reactEventFeed = document.getElementById('reactEventFeed');

const logViewer = createLogViewer(document.getElementById('terminalOutput'), { maxEntries: 300 });

const dock = initResizableDock({
  dockEl,
  resizerEl,
  shellBodyEl: workspaceHost,
  initialState: {
    open: store.getState().prefs.dockOpen,
    position: store.getState().prefs.dockPosition,
    heightPx: store.getState().prefs.dockHeightPx,
    widthPx: store.getState().prefs.dockWidthPx
  },
  onChange: (next) => {
    store.updatePrefs({
      dockOpen: next.open,
      dockPosition: next.position,
      dockHeightPx: next.heightPx,
      dockWidthPx: next.widthPx
    });
    syncDockHeaderLabels();
  }
});

function syncDockHeaderLabels() {
  const s = dock.getState();
  if (btnToggleDockPos) {
    btnToggleDockPos.textContent = s.position === 'right' ? 'Dock Bottom' : 'Dock Right';
  }
  if (btnToggleDockOpen) {
    btnToggleDockOpen.innerHTML = s.open
      ? 'Collapse <span class="kbd">Ctrl+J</span>'
      : 'Expand <span class="kbd">Ctrl+J</span>';
  }
}
syncDockHeaderLabels();

function switchDockTab(tabId) {
  dockTabs.forEach((t) => t.setAttribute('aria-selected', String(t.dataset.dockTab === tabId)));
  dockPanes.forEach((p) => { p.hidden = p.dataset.dockPane !== tabId; });
}

function ensureDockOpen(tabId = 'logs') {
  dock.setOpen(true);
  switchDockTab(tabId);
}

dockTabs.forEach((t) => {
  t.addEventListener('click', () => switchDockTab(t.dataset.dockTab));
});

btnToggleDockPos?.addEventListener('click', () => {
  const nextPos = dock.getState().position === 'right' ? 'bottom' : 'right';
  dock.setPosition(nextPos);
  syncDockHeaderLabels();
});

btnToggleDockOpen?.addEventListener('click', () => {
  dock.toggleOpen();
  syncDockHeaderLabels();
});

btnRefreshCanvas?.addEventListener('click', () => {
  if (!liveCanvasImg) return;
  const ts = Date.now();
  liveCanvasImg.src = `/api/screenshot/latest?t=${ts}`;
  if (canvasLastUpdated) canvasLastUpdated.textContent = `Refreshed ${new Date(ts).toLocaleTimeString()}`;
});

// Sidebar & Navigation Switching
function switchView(viewId) {
  if (!viewPanels[viewId]) return;
  store.updatePrefs({ activeView: viewId });
  navTabs.forEach((btn) => btn.setAttribute('aria-selected', String(btn.dataset.view === viewId)));
  Object.entries(viewPanels).forEach(([id, el]) => {
    el.hidden = id !== viewId;
  });
  appShell.dataset.mobileNav = 'closed';
  if (viewId === 'history') refreshRuns();
  if (viewId === 'notes') refreshAnswers(false);
}

navTabs.forEach((btn) => {
  btn.addEventListener('click', () => switchView(btn.dataset.view));
});

function toggleSidebar() {
  const isMobile = window.matchMedia('(max-width: 768px)').matches;
  if (isMobile) {
    appShell.dataset.mobileNav = appShell.dataset.mobileNav === 'open' ? 'closed' : 'open';
  } else {
    const next = !store.getState().prefs.sidebarCollapsed;
    store.updatePrefs({ sidebarCollapsed: next });
    appShell.dataset.sidebarCollapsed = String(next);
  }
}

btnToggleSidebar?.addEventListener('click', toggleSidebar);
railBackdrop?.addEventListener('click', () => {
  appShell.dataset.mobileNav = 'closed';
});

// Data Loaders
async function refreshStatus() {
  try {
    const data = await api.get('/api/status');
    store.setStatusData(data);
  } catch {}
}

async function refreshSettings() {
  try {
    const s = await api.get('/api/settings');
    store.setSettings(s);
  } catch {}
}

async function refreshTelemetry() {
  try {
    const res = await api.get('/api/telemetry');
    if (res.telemetry) store.setTelemetry(res.telemetry);
  } catch {}
}

async function refreshCacheStats() {
  try {
    const res = await api.get('/api/cache/stats');
    store.setCacheStats(res);
  } catch {}
}

async function refreshAnswers(reload = false) {
  try {
    const res = await api.get(reload ? '/api/answers?reload=true' : '/api/answers');
    store.setAnswers(res.entries || []);
  } catch {}
}

async function refreshRuns() {
  try {
    const res = await api.get('/api/runs');
    store.setRuns(res.runs || []);
  } catch {}
}

// Initialize Screen Views
const scalerView = initScalerView({ store, api, onEnsureDockOpen: ensureDockOpen, refreshStatus });
const bitsView = initBitsView({ store, api, onEnsureDockOpen: ensureDockOpen, refreshStatus });
const notesView = initNotesView({ store, refreshAnswers });
const historyView = initHistoryView({ store, api, refreshRuns });
const settingsModal = initSettingsModal({ store, api, refreshSettings, refreshCacheStats });

// Command Palette
const palette = initCommandPalette({
  getCommands: () => [
    { label: 'Go to Scaler Learning Hub', group: 'Navigate', action: () => switchView('scaler') },
    { label: 'Go to BITS Pilani Degree', group: 'Navigate', action: () => switchView('bits') },
    { label: 'Go to Study Notes', group: 'Navigate', action: () => switchView('notes') },
    { label: 'Go to Run History', group: 'Navigate', action: () => switchView('history') },
    { label: 'Open System Settings & Keys', group: 'System', action: () => settingsModal.openModal() },
    { label: 'Toggle Live Monitor Dock', group: 'Layout', shortcut: 'Ctrl+J', action: () => { dock.toggleOpen(); syncDockHeaderLabels(); } },
    { label: 'Toggle Dock Bottom / Right', group: 'Layout', action: () => { dock.setPosition(dock.getState().position === 'right' ? 'bottom' : 'right'); syncDockHeaderLabels(); } },
    { label: 'Toggle Navigation Sidebar', group: 'Layout', shortcut: 'Ctrl+B', action: toggleSidebar },
    { label: 'Refresh Live Status & Telemetry', group: 'Action', action: () => { refreshStatus(); refreshTelemetry(); refreshCacheStats(); } },
    { label: 'Reconnect SSE Stream', group: 'System', action: () => sseClient.reconnectNow() }
  ]
});

document.getElementById('btnCommandPalette')?.addEventListener('click', () => palette.open());

function classifyWorkerPresentation(w, runActive) {
  const st = (w.state || 'idle').toLowerCase();
  const now = Date.now();
  const changedAt = w.stateChangedAt || w.updatedAt || now;
  const lastActivity = w.lastActivityAt || w.updatedAt || changedAt;
  const elapsedSec = Math.max(0, Math.round((now - changedAt) / 1000));
  const silentSec = Math.max(0, Math.round((now - lastActivity) / 1000));

  if (st === 'failed' || st === 'error') {
    return { label: 'Failed', dotColor: 'var(--status-err-text)', meta: w.detail || 'Execution failed' };
  }
  if (st === 'cancelled') {
    return { label: 'Cancelled', dotColor: 'var(--status-warn-text)', meta: 'Cancelled' };
  }
  if (st === 'completed') {
    const durStr = typeof w.durationMs === 'number' ? `Completed in ${(w.durationMs / 1000).toFixed(1)}s` : 'Completed';
    return { label: 'Completed', dotColor: 'var(--status-ok-text)', meta: durStr };
  }
  if (st === 'idle') {
    return { label: 'Idle', dotColor: 'var(--text-muted)', meta: w.detail || 'Available' };
  }
  if (st === 'waiting_mutex') {
    return { label: 'Waiting', dotColor: 'var(--status-warn-text)', meta: `Resource lock · ${elapsedSec}s` };
  }
  if (st === 'recovering') {
    return { label: 'Recovering', dotColor: 'var(--status-warn-text)', meta: `Recovering · ${elapsedSec}s` };
  }
  if (st === 'retrying') {
    const att = w.attempt && w.maxAttempts ? ` (${w.attempt}/${w.maxAttempts})` : '';
    return { label: `Retrying${att}`, dotColor: 'var(--status-info-text)', meta: `Slow/Retry · ${elapsedSec}s` };
  }

  const stateTitle = st === 'navigating'
    ? 'Navigating'
    : (st === 'detecting' ? 'Inspecting' : (st === 'submitting' ? 'Submitting' : 'Processing'));

  if (runActive && silentSec > 60) {
    return { label: stateTitle, dotColor: 'var(--status-err-text)', meta: `Unresponsive · ${silentSec}s` };
  }
  if (elapsedSec > 25) {
    return { label: stateTitle, dotColor: 'var(--status-warn-text)', meta: `Slow · ${elapsedSec}s` };
  }
  const langTag = w.language ? `${w.language.toUpperCase()} · ` : '';
  return { label: stateTitle, dotColor: 'var(--status-ok-text)', meta: `${langTag}Active · ${elapsedSec}s` };
}

function renderWorkersGrid(state) {
  if (!workersGrid) return;
  const workers = Object.values(state.lifecycle?.workers || {}).sort((a, b) =>
    String(a.workerId).localeCompare(String(b.workerId), undefined, { numeric: true })
  );
  const runActive = ['PREFLIGHT', 'STARTING', 'RUNNING', 'STOPPING'].includes(state.lifecycle?.state);

  if (workersSummaryBar) {
    workersSummaryBar.textContent = workers.length > 0
      ? `${workers.length} worker(s) · ${runActive ? `${state.lifecycle?.mode || 'run'} active` : state.lifecycle?.state || 'IDLE'}`
      : 'Run Idle';
  }

  workersGrid.innerHTML = '';
  if (workers.length === 0) {
    workersGrid.appendChild(createEmptyState({
      title: 'Workers Idle',
      description: 'Compact worker status cards appear here while a Scaler or BITS run is active.'
    }));
    return;
  }

  workers.forEach((w) => {
    const view = classifyWorkerPresentation(w, runActive);
    const card = document.createElement('div');
    card.className = 'worker-card';

    const top = document.createElement('div');
    top.className = 'worker-card__top';
    const nameEl = document.createElement('span');
    nameEl.className = 'worker-card__name';
    nameEl.textContent = String(w.workerId).startsWith('bits') ? String(w.workerId).toUpperCase() : `Worker ${w.workerId}`;

    const stateEl = document.createElement('span');
    stateEl.className = 'worker-card__state';
    stateEl.style.color = view.dotColor;
    const dot = document.createElement('span');
    dot.textContent = '●';
    const stText = document.createElement('span');
    stText.textContent = view.label;
    stateEl.append(dot, stText);
    top.append(nameEl, stateEl);

    const titleEl = document.createElement('div');
    titleEl.className = 'worker-card__title';
    titleEl.textContent = w.title || 'No active task';

    const metaEl = document.createElement('div');
    metaEl.className = 'worker-card__meta';
    metaEl.textContent = view.meta;

    card.append(top, titleEl, metaEl);
    workersGrid.appendChild(card);
  });
}

// Global Store Render Subscribers (surgical updates, zero full-page rebuild on 3s telemetry ticks)
function renderHeaderAndMonitor(state, topic) {
  if (topic === 'sse' || topic === 'init') {
    const st = state.sseState;
    if (st === 'CONNECTED') {
      sseStatusBadge.className = 'badge badge--ok';
      sseStatusText.textContent = 'SSE: Live';
      btnSseReconnect.hidden = true;
    } else if (st === 'RECONNECTING') {
      sseStatusBadge.className = 'badge badge--warn';
      sseStatusText.textContent = `Reconnecting (${state.sseRetryInSec}s)`;
      btnSseReconnect.hidden = false;
    } else if (st === 'OFFLINE') {
      sseStatusBadge.className = 'badge badge--err';
      sseStatusText.textContent = 'SSE: Offline';
      btnSseReconnect.hidden = false;
    } else {
      sseStatusBadge.className = 'badge badge--info';
      sseStatusText.textContent = 'SSE: Connecting';
      btnSseReconnect.hidden = true;
    }
  }

  if (topic === 'lifecycle' || topic === 'status' || topic === 'init') {
    const lcState = state.lifecycle?.state || 'IDLE';
    systemStatusText.textContent = lcState;
    systemStatusBadge.className = `badge ${
      lcState === 'RUNNING' || lcState === 'COMPLETED' ? 'badge--ok'
        : (lcState === 'FAILED' || lcState === 'STARTUP_ERROR' ? 'badge--err'
          : (lcState === 'STOPPING' || lcState === 'STARTING' ? 'badge--warn' : ''))
    }`;

    const pendingTotal = (state.status.courses || []).reduce((sum, c) => sum + (c.pendingCount || 0), 0);
    if (navBitsPendingBadge) navBitsPendingBadge.textContent = `${pendingTotal} due`;
    if (navNotesCountBadge) navNotesCountBadge.textContent = String(state.answers?.length || state.status.answerFilesCount || 0);
    if (navRunsCountBadge) navRunsCountBadge.textContent = String(state.runs?.length || 0);

    renderWorkersGrid(state);
  }

  if (topic === 'telemetry' || topic === 'init') {
    const tel = state.telemetry;
    if (tel?.gemini && geminiRpmEl) {
      geminiRpmEl.textContent = `${tel.gemini.rpm ?? 0}/${tel.gemini.limit ?? 15}`;
    }
    if (tel?.groq && groqStatusEl && groqStatusBadge) {
      const open = Boolean(tel.groq.circuitOpen);
      groqStatusEl.textContent = open ? 'Cooldown' : 'Ready';
      groqStatusBadge.className = `badge topbar__meta-hide-mobile mono ${open ? 'badge--warn' : 'badge--ok'}`;
    }
  }

  if (topic === 'react' || topic === 'status' || topic === 'init') {
    if (reactEventFeed) {
      reactEventFeed.innerHTML = '';
      if (state.reactSteps.length === 0) {
        reactEventFeed.appendChild(createEmptyState({
          title: 'No Execution Trace Events',
          description: 'Worker transitions, retry adaptations, key hits, and pre-submission audits trace here live.'
        }));
      } else {
        const list = document.createElement('div');
        list.className = 'trace-list';
        state.reactSteps.forEach((step) => {
          const row = document.createElement('div');
          row.className = 'trace-row';

          const st = step.stage || step.type || 'lifecycle';
          const dotColor = (st === 'ground_truth' || st === 'audit_pass' || st === 'completed')
            ? 'var(--status-ok-text)'
            : (st === 'error' ? 'var(--status-err-text)'
              : (st === 'recovery' || st === 'waiting' ? 'var(--status-warn-text)' : 'var(--status-info-text)'));

          const timeEl = document.createElement('span');
          timeEl.className = 'trace-row__time';
          timeEl.textContent = new Date(step.timestamp || Date.now()).toTimeString().slice(0, 8);

          const workerEl = document.createElement('span');
          workerEl.className = 'trace-row__worker';
          workerEl.textContent = step.workerId !== undefined
            ? (String(step.workerId).startsWith('bits') ? 'BITS' : `W${step.workerId}`)
            : 'SYS';

          const dotEl = document.createElement('span');
          dotEl.className = 'trace-row__dot';
          dotEl.style.background = dotColor;

          const textEl = document.createElement('span');
          textEl.className = 'trace-row__text';
          const titlePart = step.title ? `${step.title} — ` : '';
          const msgPart = step.detail || step.line || st;
          textEl.textContent = `${titlePart}${msgPart}`;
          textEl.title = `${titlePart}${msgPart}`;

          row.append(timeEl, workerEl, dotEl, textEl);
          list.appendChild(row);
        });
        reactEventFeed.appendChild(list);
      }
    }
  }

  if (topic === 'answers' && navNotesCountBadge) {
    navNotesCountBadge.textContent = String(state.answers.length);
  }
  if (topic === 'runs' && navRunsCountBadge) {
    navRunsCountBadge.textContent = String(state.runs.length);
  }
}

store.subscribe((state, topic) => {
  renderHeaderAndMonitor(state, topic);
  if (topic === 'status' || topic === 'settings' || topic === 'answers' || topic === 'lifecycle' || topic === 'cache') {
    scalerView.render(state);
    bitsView.render(state);
    settingsModal.render(state);
  }
  if (topic === 'answers') notesView.render(state);
  if (topic === 'runs' || topic === 'runDetail') historyView.render(state);
});

// SSE Event Stream Wiring
const sseClient = createSseClient({
  onStateChange: (sseState, retryIn) => store.setSseState(sseState, retryIn),
  onReconcile: () => {
    refreshStatus();
    refreshTelemetry();
    refreshCacheStats();
  },
  onEvent: (type, data) => {
    if (type === 'connected') {
      if (data.lifecycle) store.setLifecycle(data.lifecycle);
      if (Array.isArray(data.traceSteps)) store.setTraceSteps(data.traceSteps);
    } else if (type === 'lifecycle') {
      store.setLifecycle(data);
    } else if (type === 'log') {
      logViewer.appendChunk(data);
    } else if (type === 'telemetry') {
      store.setTelemetry(data);
    } else if (type === 'trace_event' || type === 'react_step') {
      store.pushReactStep(data);
    } else if (type === 'run_progress') {
      store.setLifecycle({ progress: data });
    } else if (type === 'worker_update') {
      const workers = { ...(store.getState().lifecycle.workers || {}) };
      workers[String(data.workerId)] = data;
      store.setLifecycle({ workers });
    } else if (type === 'answer_uploaded') {
      refreshAnswers(false);
    } else if (type === 'screenshot' && liveCanvasImg) {
      liveCanvasImg.src = data.url;
      if (canvasLastUpdated) canvasLastUpdated.textContent = `Updated ${new Date(data.timestamp).toLocaleTimeString()}`;
    } else if (type === 'run_end') {
      refreshStatus();
      refreshRuns();
      refreshCacheStats();
    }
  }
});

btnSseReconnect?.addEventListener('click', () => sseClient.reconnectNow());

// Safe Keyboard Shortcuts (never collide with Chrome URL/Tab/Refresh shortcuts or text inputs)
function isEditableTarget(target) {
  if (!target) return false;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
}

window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && appShell.dataset.mobileNav === 'open') {
    appShell.dataset.mobileNav = 'closed';
    return;
  }

  const mod = e.ctrlKey || e.metaKey;
  if (!mod) return;

  const key = e.key.toLowerCase();
  if (key === 'k' && !e.shiftKey && !e.altKey) {
    if (isEditableTarget(e.target) || settingsModal.isOpen()) return;
    e.preventDefault();
    if (palette.isOpen()) palette.close();
    else palette.open();
  } else if (key === 'b' && !e.shiftKey && !e.altKey) {
    if (isEditableTarget(e.target)) return;
    e.preventDefault();
    toggleSidebar();
  } else if (key === 'j' && !e.shiftKey && !e.altKey) {
    if (isEditableTarget(e.target)) return;
    e.preventDefault();
    dock.toggleOpen();
    syncDockHeaderLabels();
  }
});

// Boot Sequence
(async function boot() {
  const initialPrefs = store.getState().prefs;
  appShell.dataset.sidebarCollapsed = String(initialPrefs.sidebarCollapsed);
  switchView(initialPrefs.activeView);

  renderHeaderAndMonitor(store.getState(), 'init');
  await Promise.all([
    refreshStatus(),
    refreshSettings(),
    refreshTelemetry(),
    refreshCacheStats(),
    refreshAnswers(false),
    refreshRuns()
  ]);

  sseClient.connect();
})();

const workersTickTimer = setInterval(() => {
  const s = store.getState();
  const isRunActive = ['PREFLIGHT', 'STARTING', 'RUNNING', 'STOPPING'].includes(s.lifecycle?.state);
  if (isRunActive && dock.getState().open && dockPaneWorkers && !dockPaneWorkers.hidden) {
    renderWorkersGrid(s);
  }
}, 1000);

window.addEventListener('beforeunload', () => {
  clearInterval(workersTickTimer);
  sseClient.close();
});
