import { setInlineFeedback } from '../components/inline_feedback.js';
import { showConfirmDialog } from '../components/confirm_dialog.js';

export function initSettingsModal({ store, api, refreshSettings, refreshCacheStats }) {
  const modal = document.getElementById('settingsModal');
  const btnOpen = document.getElementById('btnOpenSettings');
  const btnClose = document.getElementById('btnCloseSettings');
  const btnCancel = document.getElementById('btnCancelSettings');
  const btnSave = document.getElementById('btnSaveSettings');
  const feedbackEl = document.getElementById('settingsSaveFeedback');

  const inputGeminiKey = document.getElementById('inputGeminiKey');
  const btnToggleGeminiKey = document.getElementById('btnToggleGeminiKey');
  const selectGeminiModel = document.getElementById('selectGeminiModel');
  const inputGeminiModels = document.getElementById('inputGeminiModels');
  const btnApplyDefaultPool = document.getElementById('btnApplyDefaultPool');
  const inputGroqKey = document.getElementById('inputGroqKey');
  const selectPreferredLanguage = document.getElementById('selectPreferredLanguage');
  const btnTestGeminiKey = document.getElementById('btnTestGeminiKey');
  const testKeyFeedback = document.getElementById('testKeyFeedback');

  const inputScalerEmail = document.getElementById('inputScalerEmail');
  const inputScalerPass = document.getElementById('inputScalerPass');
  const inputBitsEmail = document.getElementById('inputBitsEmail');
  const inputBitsPass = document.getElementById('inputBitsPass');

  const inputSolveConcurrency = document.getElementById('inputSolveConcurrency');
  const inputApiSpacing = document.getElementById('inputApiSpacing');
  const inputTargetSubjects = document.getElementById('inputTargetSubjects');
  const inputTargetTerm = document.getElementById('inputTargetTerm');
  const cacheStatsReadout = document.getElementById('settingsCacheReadout');
  const btnPruneCache = document.getElementById('btnPruneCacheModal');
  const btnClearCache = document.getElementById('btnClearCacheModal');
  const cacheFeedback = document.getElementById('cacheFeedbackModal');

  const tabs = Array.from(modal?.querySelectorAll('[role="tab"]') || []);
  const panels = Array.from(modal?.querySelectorAll('[data-settings-panel]') || []);

  let previousFocus = null;

  function switchTab(tabId) {
    tabs.forEach((t) => t.setAttribute('aria-selected', String(t.dataset.settingsTab === tabId)));
    panels.forEach((p) => { p.hidden = p.dataset.settingsPanel !== tabId; });
  }

  tabs.forEach((tab) => {
    tab.addEventListener('click', () => switchTab(tab.dataset.settingsTab));
  });

  function populateFields(s) {
    if (!s) return;
    if (inputGeminiKey) {
      inputGeminiKey.value = '';
      inputGeminiKey.placeholder = s.hasGeminiKey ? `Saved (${s.geminiKeyMasked}) — enter to overwrite` : 'Paste AIza... key';
    }
    if (inputGroqKey) {
      inputGroqKey.value = '';
      inputGroqKey.placeholder = s.hasGroqKey ? `Saved (${s.groqKeyMasked}) — enter to overwrite` : 'Paste gsk_... key';
    }
    if (selectGeminiModel) selectGeminiModel.value = s.geminiModel || 'gemini-3.5-flash-lite';
    if (inputGeminiModels) inputGeminiModels.value = s.geminiModels || '';
    if (selectPreferredLanguage) selectPreferredLanguage.value = s.preferredLanguage || 'auto';
    if (inputScalerEmail) inputScalerEmail.value = s.scalerEmail || '';
    if (inputScalerPass) {
      inputScalerPass.value = '';
      inputScalerPass.placeholder = s.hasScalerPass ? 'Password stored (enter to change)' : 'Enter password';
    }
    if (inputBitsEmail) inputBitsEmail.value = s.bitsEmail || '';
    if (inputBitsPass) {
      inputBitsPass.value = '';
      inputBitsPass.placeholder = s.hasBitsPass ? 'Password stored (enter to change)' : 'Enter password';
    }
    if (inputSolveConcurrency) inputSolveConcurrency.value = s.solveConcurrency || 4;
    if (inputApiSpacing) inputApiSpacing.value = s.apiSpacingMs ?? 2200;
    if (inputTargetSubjects) inputTargetSubjects.value = s.targetSubjects || '';
    if (inputTargetTerm) inputTargetTerm.value = s.targetTerm || '';
  }

  async function openModal() {
    previousFocus = document.activeElement;
    setInlineFeedback(feedbackEl, { message: '' });
    setInlineFeedback(testKeyFeedback, { message: '' });
    setInlineFeedback(cacheFeedback, { message: '' });
    modal.hidden = false;
    switchTab('ai');
    await Promise.all([refreshSettings(), refreshCacheStats()]);
    populateFields(store.getState().settings);
    setTimeout(() => selectGeminiModel?.focus(), 0);
  }

  function closeModal() {
    modal.hidden = true;
    if (previousFocus && typeof previousFocus.focus === 'function') {
      previousFocus.focus();
    }
  }

  btnOpen?.addEventListener('click', openModal);
  btnClose?.addEventListener('click', closeModal);
  btnCancel?.addEventListener('click', closeModal);

  modal?.addEventListener('click', (e) => {
    if (e.target === modal) closeModal();
  });

  modal?.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeModal();
    } else if (e.key === 'Tab') {
      const dialog = modal.querySelector('.modal-dialog');
      const items = Array.from(dialog.querySelectorAll('button:not(:disabled), input:not(:disabled), select:not(:disabled)'))
        .filter((el) => el.offsetParent !== null);
      if (items.length === 0) return;
      const first = items[0];
      const last = items[items.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    }
  });

  btnApplyDefaultPool?.addEventListener('click', () => {
    if (inputGeminiModels) {
      inputGeminiModels.value = 'gemini-3.5-flash-lite,gemini-3.1-flash-lite,gemini-2.5-flash';
    }
    if (selectGeminiModel) {
      selectGeminiModel.value = 'gemini-3.5-flash-lite';
    }
  });

  btnToggleGeminiKey?.addEventListener('click', () => {
    if (!inputGeminiKey) return;
    const isPassword = inputGeminiKey.type === 'password';
    inputGeminiKey.type = isPassword ? 'text' : 'password';
    btnToggleGeminiKey.textContent = isPassword ? 'Hide' : 'Show';
  });

  btnTestGeminiKey?.addEventListener('click', async () => {
    setInlineFeedback(testKeyFeedback, { type: 'info', message: 'Testing Google Gemini API connectivity...' });
    btnTestGeminiKey.disabled = true;
    try {
      const res = await api.post('/api/test-key', {
        apiKey: inputGeminiKey?.value.trim() || undefined,
        model: selectGeminiModel?.value
      });
      setInlineFeedback(testKeyFeedback, {
        type: res.success ? 'ok' : 'err',
        message: res.message
      });
    } catch (err) {
      setInlineFeedback(testKeyFeedback, { type: 'err', message: err.message });
    } finally {
      btnTestGeminiKey.disabled = false;
    }
  });

  btnSave?.addEventListener('click', async () => {
    btnSave.disabled = true;
    try {
      const res = await api.post('/api/settings', {
        geminiApiKey: inputGeminiKey?.value.trim() || undefined,
        groqApiKey: inputGroqKey?.value.trim() || undefined,
        geminiModel: selectGeminiModel?.value,
        geminiModels: inputGeminiModels?.value.trim(),
        preferredLanguage: selectPreferredLanguage?.value,
        solveConcurrency: Number(inputSolveConcurrency?.value),
        apiSpacingMs: Number(inputApiSpacing?.value),
        targetSubjects: inputTargetSubjects?.value ?? '',
        targetTerm: inputTargetTerm?.value ?? '',
        bitsEmail: inputBitsEmail?.value.trim() || undefined,
        bitsPassword: inputBitsPass?.value.trim() || undefined,
        scalerEmail: inputScalerEmail?.value.trim() || undefined,
        scalerPassword: inputScalerPass?.value.trim() || undefined
      });
      await refreshSettings();
      populateFields(store.getState().settings);
      setInlineFeedback(feedbackEl, { type: 'ok', message: res.message || 'Settings saved cleanly.' });
    } catch (err) {
      setInlineFeedback(feedbackEl, { type: 'err', message: err.message });
    } finally {
      btnSave.disabled = false;
    }
  });

  btnPruneCache?.addEventListener('click', async () => {
    try {
      const res = await api.post('/api/cache/prune', {});
      if (res.stats) store.setCacheStats(res.stats);
      setInlineFeedback(cacheFeedback, { type: 'ok', message: res.message });
    } catch (err) {
      setInlineFeedback(cacheFeedback, { type: 'err', message: err.message });
    }
  });

  btnClearCache?.addEventListener('click', async () => {
    const ok = await showConfirmDialog({
      title: 'Confirm Clear All Cache',
      message: 'Delete all locally stored solution cache files? Future runs will recompute solutions.',
      confirmLabel: 'Clear All',
      tone: 'danger'
    });
    if (!ok) return;

    try {
      const res = await api.post('/api/cache/clear', {});
      if (res.stats) store.setCacheStats(res.stats);
      setInlineFeedback(cacheFeedback, { type: 'ok', message: res.message });
    } catch (err) {
      setInlineFeedback(cacheFeedback, { type: 'err', message: err.message });
    }
  });

  function render(state) {
    if (cacheStatsReadout && state.cacheStats) {
      cacheStatsReadout.textContent = `${state.cacheStats.count} entries · ${state.cacheStats.kb} KB (${state.cacheStats.staleCount} stale >30d)`;
    }
  }

  return { openModal, closeModal, render, isOpen: () => !modal.hidden };
}
