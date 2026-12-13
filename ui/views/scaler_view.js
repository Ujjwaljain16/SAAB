import { setInlineFeedback } from '../components/inline_feedback.js';
import { showConfirmDialog } from '../components/confirm_dialog.js';

export function initScalerView({ store, api, onEnsureDockOpen, refreshStatus }) {
  const modeRadios = document.getElementById('scalerModeGroup');
  const scopeRadios = document.getElementById('scalerScopeGroup');
  const langSelect = document.getElementById('scalerPreferredLang');
  const subjectInput = document.getElementById('scalerSubjectInput');
  const termInput = document.getElementById('scalerTermInput');
  const classInput = document.getElementById('scalerClassInput');
  const maxSubInput = document.getElementById('scalerMaxSubmissions');
  const btnRun = document.getElementById('btnRunScaler');
  const btnStop = document.getElementById('btnStopScaler');
  const btnAuth = document.getElementById('btnAuthScaler');
  const btnClearCache = document.getElementById('btnClearCache');
  const feedbackEl = document.getElementById('scalerFeedback');

  const badgeGemini = document.getElementById('preflightGemini');
  const badgeProfile = document.getElementById('preflightProfile');
  const badgeNotes = document.getElementById('preflightNotes');
  const badgeLifecycle = document.getElementById('preflightLifecycle');
  const cacheLabelEl = document.getElementById('scalerCacheSummary');

  let selectedMode = 'dry-run';
  let selectedScope = 'all';

  function bindRadioGroup(groupEl, onSelect) {
    if (!groupEl) return;
    const buttons = Array.from(groupEl.querySelectorAll('[role="radio"]'));
    buttons.forEach((btn, idx) => {
      btn.addEventListener('click', () => {
        buttons.forEach((b) => b.setAttribute('aria-checked', String(b === btn)));
        onSelect(btn.dataset.value);
      });
      btn.addEventListener('keydown', (e) => {
        if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
          e.preventDefault();
          const next = buttons[(idx + 1) % buttons.length];
          next.click();
          next.focus();
        } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
          e.preventDefault();
          const prev = buttons[(idx - 1 + buttons.length) % buttons.length];
          prev.click();
          prev.focus();
        }
      });
    });
  }

  function updateRunButtonAppearance() {
    const { lifecycle } = store.getState();
    const active = ['PREFLIGHT', 'STARTING', 'RUNNING', 'STOPPING'].includes(lifecycle.state);
    btnRun.disabled = active;
    btnStop.disabled = !active;

    if (selectedMode === 'submit') {
      btnRun.className = 'btn btn--warn';
      btnRun.textContent = active ? 'Running Live Session...' : '▶ Run Assessed Live Session';
    } else {
      btnRun.className = 'btn btn--primary';
      btnRun.textContent = active ? 'Running Practice Preview...' : '▶ Start Scaler Practice Run';
    }
  }

  bindRadioGroup(modeRadios, (val) => {
    selectedMode = val === 'submit' ? 'submit' : 'dry-run';
    updateRunButtonAppearance();
    if (selectedMode === 'submit') {
      setInlineFeedback(feedbackEl, {
        type: 'warn',
        message: 'Live mode armed: confirmation is required before submitting answers on Scaler.'
      });
    } else {
      setInlineFeedback(feedbackEl, {
        type: 'ok',
        message: 'Practice & Dry-Run active: solutions and diagnostics preview safely without portal submission.'
      });
    }
  });

  bindRadioGroup(scopeRadios, (val) => {
    selectedScope = val || 'all';
  });

  btnRun?.addEventListener('click', async () => {
    if (selectedMode === 'submit') {
      const ok = await showConfirmDialog({
        title: 'Confirm Live Scaler Submission Run',
        message: 'Live mode submits solved MCQs and passing workspace code directly on your Scaler account. Wrong MCQs consume attempts. Continue?',
        confirmLabel: 'Launch Live Run',
        tone: 'warn',
        requirePhrase: 'LIVE'
      });
      if (!ok) return;
    }

    onEnsureDockOpen('logs');
    setInlineFeedback(feedbackEl, { type: 'info', message: 'Starting Scaler workflow...' });

    try {
      const res = await api.post('/api/run', {
        platform: 'scaler',
        mode: selectedMode,
        scalerScope: selectedScope,
        preferredLanguage: langSelect?.value || 'auto',
        scalerSubject: subjectInput?.value.trim() || '',
        scalerTerm: termInput?.value.trim() || '',
        scalerClass: classInput?.value.trim() || '',
        maxSubmissions: Number(maxSubInput?.value) || 0
      });
      if (res.lifecycle) store.setLifecycle(res.lifecycle);
      setInlineFeedback(feedbackEl, {
        type: 'ok',
        message: `Run started (${res.runId || 'active'}) in ${selectedMode} mode.`
      });
    } catch (err) {
      setInlineFeedback(feedbackEl, { type: 'err', message: err.message });
    }
  });

  btnStop?.addEventListener('click', async () => {
    const ok = await showConfirmDialog({
      title: 'Stop Active Run',
      message: 'This immediately terminates the active runner process and browser workers. Unsaved progress in the current problem will be aborted.',
      confirmLabel: 'Stop Process',
      tone: 'danger'
    });
    if (!ok) return;

    try {
      const res = await api.post('/api/stop', {});
      if (res.lifecycle) store.setLifecycle(res.lifecycle);
      setInlineFeedback(feedbackEl, { type: 'warn', message: res.message || 'Stop signal delivered.' });
    } catch (err) {
      setInlineFeedback(feedbackEl, { type: 'err', message: err.message });
    }
  });

  btnAuth?.addEventListener('click', async () => {
    onEnsureDockOpen('logs');
    try {
      const res = await api.post('/api/auth/scaler', {});
      setInlineFeedback(feedbackEl, { type: 'info', message: res.message });
    } catch (err) {
      setInlineFeedback(feedbackEl, { type: 'err', message: err.message });
    }
  });

  btnClearCache?.addEventListener('click', async () => {
    const ok = await showConfirmDialog({
      title: 'Clear Solver Cache',
      message: 'Remove all locally cached MCQ and workspace solutions? Fresh AI calls will be used next run.',
      confirmLabel: 'Clear Cache',
      tone: 'danger'
    });
    if (!ok) return;

    try {
      const res = await api.post('/api/cache/clear', {});
      if (res.stats) store.setCacheStats(res.stats);
      setInlineFeedback(feedbackEl, { type: 'ok', message: res.message });
    } catch (err) {
      setInlineFeedback(feedbackEl, { type: 'err', message: err.message });
    }
  });

  document.getElementById('btnScalerSyncStatus')?.addEventListener('click', () => {
    refreshStatus();
  });

  function render(state) {
    updateRunButtonAppearance();

    if (state.settings) {
      const hasAi = state.settings.hasGeminiKey || state.settings.hasGroqKey;
      const poolCount = String(state.settings.geminiModels || '').split(',').filter(Boolean).length;
      const modelLabel = poolCount > 1
        ? `${state.settings.geminiModel} (+${poolCount - 1} fallback)`
        : state.settings.geminiModel;
      badgeGemini.className = `badge ${hasAi ? 'badge--ok' : 'badge--err'}`;
      badgeGemini.innerHTML = `<span class="badge__dot"></span>${hasAi ? `${modelLabel} Ready` : 'No AI Key Configured'}`;

      const hasScaler = Boolean(state.settings.scalerEmail);
      badgeProfile.className = `badge ${hasScaler ? 'badge--ok' : 'badge--warn'}`;
      badgeProfile.innerHTML = `<span class="badge__dot"></span>${hasScaler ? 'Scaler Credentials Saved' : 'Configure Scaler Auth'}`;

      if (langSelect && document.activeElement !== langSelect && !langSelect.dataset.userEdited) {
        langSelect.value = state.settings.preferredLanguage || 'auto';
      }
      if (termInput && document.activeElement !== termInput && !termInput.dataset.userEdited) {
        termInput.value = state.settings.targetTerm || '';
      }
    }

    const qCount = state.answers?.length || 0;
    badgeNotes.className = 'badge';
    badgeNotes.innerHTML = `<span class="badge__dot"></span>Notes Store: ${qCount} Qs (${state.status.answerFilesCount} files)`;

    const lcState = state.lifecycle?.state || 'IDLE';
    const lcClass = lcState === 'RUNNING' || lcState === 'COMPLETED'
      ? 'badge--ok'
      : (lcState === 'FAILED' || lcState === 'STARTUP_ERROR' ? 'badge--err' : (lcState === 'STOPPING' ? 'badge--warn' : 'badge--info'));
    badgeLifecycle.className = `badge ${lcClass}`;
    badgeLifecycle.innerHTML = `<span class="badge__dot"></span>Lifecycle: ${lcState}`;

    if (cacheLabelEl && state.cacheStats) {
      cacheLabelEl.textContent = `Cache: ${state.cacheStats.count} items (${state.cacheStats.kb} KB)`;
    }
  }

  langSelect?.addEventListener('change', () => {
    langSelect.dataset.userEdited = 'true';
  });
  termInput?.addEventListener('input', () => {
    termInput.dataset.userEdited = 'true';
  });

  return { render };
}
