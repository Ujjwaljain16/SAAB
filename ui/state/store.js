const WORKSPACE_STORAGE_KEY = 'saab.workspace.v2';

const DEFAULT_PREFS = {
  sidebarCollapsed: false,
  activeView: 'scaler',
  dockOpen: true,
  dockPosition: 'bottom',
  dockHeightPx: 250,
  dockWidthPx: 440
};

export function loadWorkspacePrefs() {
  try {
    const raw = window.localStorage.getItem(WORKSPACE_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_PREFS };
    const parsed = JSON.parse(raw);
    return {
      sidebarCollapsed: Boolean(parsed.sidebarCollapsed),
      activeView: ['scaler', 'bits', 'notes', 'history'].includes(parsed.activeView) ? parsed.activeView : 'scaler',
      dockOpen: parsed.dockOpen !== undefined ? Boolean(parsed.dockOpen) : true,
      dockPosition: parsed.dockPosition === 'right' ? 'right' : 'bottom',
      dockHeightPx: Number(parsed.dockHeightPx) || 250,
      dockWidthPx: Number(parsed.dockWidthPx) || 440
    };
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

export function saveWorkspacePrefs(prefs) {
  try {
    window.localStorage.setItem(WORKSPACE_STORAGE_KEY, JSON.stringify(prefs));
  } catch {}
}

/**
 * Minimal reactive store backing SAAB Operations Console views without framework overhead.
 */
export function createAppStore() {
  const state = {
    prefs: loadWorkspacePrefs(),
    sseState: 'CONNECTING',
    sseRetryInSec: 0,
    lastEventSeq: 0,
    lifecycle: {
      state: 'IDLE',
      runId: null,
      platform: null,
      mode: 'dry-run',
      progress: { phase: null, classesDone: 0, classesTotal: 0, solved: 0, dryRun: 0, failed: 0, skipped: 0 },
      workers: {}
    },
    status: {
      isRunning: false,
      courses: [],
      deadlines: [],
      pendingDeadlines: [],
      runState: {},
      liveCache: null,
      answerFilesCount: 0,
      answerFiles: []
    },
    settings: null,
    telemetry: null,
    cacheStats: { count: 0, bytes: 0, kb: 0, staleCount: 0 },
    answers: [],
    runs: [],
    selectedRunDetail: null,
    reactSteps: []
  };

  const listeners = new Set();

  function notify(topic) {
    for (const fn of listeners) {
      try {
        fn(state, topic);
      } catch {}
    }
  }

  return {
    getState: () => state,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    updatePrefs(patch) {
      state.prefs = { ...state.prefs, ...patch };
      saveWorkspacePrefs(state.prefs);
      notify('prefs');
    },
    setSseState(sseState, sseRetryInSec = 0) {
      state.sseState = sseState;
      state.sseRetryInSec = sseRetryInSec;
      notify('sse');
    },
    setLifecycle(lifecycle) {
      if (!lifecycle) return;
      state.lifecycle = {
        ...state.lifecycle,
        ...lifecycle,
        progress: { ...(state.lifecycle.progress || {}), ...(lifecycle.progress || {}) },
        workers: lifecycle.workers || state.lifecycle.workers
      };
      state.status.isRunning = ['PREFLIGHT', 'STARTING', 'RUNNING', 'STOPPING'].includes(state.lifecycle.state);
      notify('lifecycle');
    },
    setStatusData(data) {
      if (!data) return;
      state.status = {
        isRunning: Boolean(data.isRunning),
        courses: Array.isArray(data.courses) ? data.courses : [],
        deadlines: Array.isArray(data.deadlines) ? data.deadlines : [],
        pendingDeadlines: Array.isArray(data.pendingDeadlines) ? data.pendingDeadlines : [],
        runState: data.runState || {},
        liveCache: data.liveCache || null,
        answerFilesCount: Number(data.answerFilesCount) || 0,
        answerFiles: Array.isArray(data.answerFiles) ? data.answerFiles : []
      };
      if (data.lifecycle) {
        state.lifecycle = {
          ...state.lifecycle,
          ...data.lifecycle,
          progress: { ...(state.lifecycle.progress || {}), ...(data.lifecycle.progress || {}) },
          workers: data.lifecycle.workers || {}
        };
      }
      if (Array.isArray(data.traceSteps)) {
        state.reactSteps = data.traceSteps.slice(-100).reverse();
      }
      if (typeof data.lastEventSeq === 'number') {
        state.lastEventSeq = Math.max(state.lastEventSeq, data.lastEventSeq);
      }
      notify('status');
    },
    setSettings(settings) {
      state.settings = settings;
      notify('settings');
    },
    setTelemetry(telemetry) {
      state.telemetry = telemetry;
      notify('telemetry');
    },
    setCacheStats(cacheStats) {
      state.cacheStats = cacheStats || { count: 0, bytes: 0, kb: 0, staleCount: 0 };
      notify('cache');
    },
    setAnswers(entries) {
      state.answers = Array.isArray(entries) ? entries : [];
      notify('answers');
    },
    setRuns(runs) {
      state.runs = Array.isArray(runs) ? runs : [];
      notify('runs');
    },
    setSelectedRunDetail(run) {
      state.selectedRunDetail = run || null;
      notify('runDetail');
    },
    setTraceSteps(steps) {
      if (!Array.isArray(steps)) return;
      state.reactSteps = steps.slice(-100).reverse();
      notify('react');
    },
    pushReactStep(step) {
      if (!step || typeof step !== 'object') return;
      if (step.eventKey && state.reactSteps.some((s) => s.eventKey === step.eventKey)) {
        return;
      }
      state.reactSteps.unshift(step);
      if (state.reactSteps.length > 100) state.reactSteps.length = 100;
      notify('react');
    }
  };
}
