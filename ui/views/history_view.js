import { createEmptyState } from '../components/empty_state.js';

export function initHistoryView({ store, api, refreshRuns }) {
  const listEl = document.getElementById('runsListContainer');
  const detailCard = document.getElementById('runDetailPanel');
  const detailTitleEl = document.getElementById('detailRunTitle');
  const detailMetricsEl = document.getElementById('detailRunMetrics');
  const detailEntriesEl = document.getElementById('detailRunEntries');
  const searchInput = document.getElementById('historyEntrySearch');
  const statusSelect = document.getElementById('historyStatusFilter');
  const btnRefresh = document.getElementById('btnRefreshRuns');
  const btnExportJson = document.getElementById('btnExportRunJson');

  let activeRunId = null;

  async function selectRun(runId) {
    activeRunId = runId;
    renderRunsList(store.getState());
    try {
      const res = await api.get(`/api/runs/${encodeURIComponent(runId)}`);
      if (res.run) store.setSelectedRunDetail(res.run);
    } catch {
      store.setSelectedRunDetail(null);
    }
  }

  btnRefresh?.addEventListener('click', () => refreshRuns());
  searchInput?.addEventListener('input', () => renderDetail(store.getState()));
  statusSelect?.addEventListener('change', () => renderDetail(store.getState()));

  btnExportJson?.addEventListener('click', () => {
    const run = store.getState().selectedRunDetail;
    if (!run) return;
    const blob = new Blob([JSON.stringify(run, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${run.runId || 'saab-run'}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });

  function renderRunsList(state) {
    if (!listEl) return;
    const runs = state.runs || [];
    listEl.innerHTML = '';

    if (runs.length === 0) {
      listEl.appendChild(createEmptyState({
        title: 'No Recorded Runs Yet',
        description: 'Completed practice previews and live runs save structured JSON logs inside runs/.'
      }));
      return;
    }

    runs.forEach((r) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `run-card${r.runId === activeRunId ? ' is-active' : ''}`;
      const isLive = r.mode === 'submit';
      const solved = r.metrics?.problemsSolved ?? r.metrics?.solved ?? 0;
      const dryRun = r.metrics?.problemsDryRun ?? r.metrics?.dryRun ?? 0;
      const failed = r.metrics?.problemsFailed ?? r.metrics?.failed ?? 0;
      const dateStr = r.startedAt ? new Date(r.startedAt).toLocaleString() : 'Unknown time';

      btn.innerHTML = `
        <div style="display:flex; justify-content:space-between; align-items:center; gap:8px;">
          <span class="mono" style="font-size:12px; font-weight:600;"></span>
          <span class="badge ${isLive ? 'badge--warn' : 'badge--ok'}">${isLive ? 'LIVE' : 'DRY-RUN'}</span>
        </div>
        <div style="font-size:11px; color:var(--text-muted);">${dateStr}</div>
        <div class="mono" style="font-size:11px; color:var(--text-secondary);">
          Pass: ${solved} · Preview: ${dryRun} · Fail: ${failed} (${r.entryCount} entries)
        </div>
      `;
      btn.querySelector('.mono').textContent = r.runId;
      btn.addEventListener('click', () => selectRun(r.runId));
      listEl.appendChild(btn);
    });
  }

  function renderDetail(state) {
    const run = state.selectedRunDetail;
    if (!detailCard || !detailEntriesEl) return;

    if (!run) {
      if (detailTitleEl) detailTitleEl.textContent = 'Select a Run to Inspect';
      if (detailMetricsEl) detailMetricsEl.innerHTML = '';
      if (btnExportJson) btnExportJson.disabled = true;
      detailEntriesEl.innerHTML = '';
      detailEntriesEl.appendChild(createEmptyState({
        title: 'Run Detail Inspector',
        description: 'Choose any run record on the left to search entries, filter verdicts, and export secret-redacted JSON.'
      }));
      return;
    }

    if (btnExportJson) btnExportJson.disabled = false;
    if (detailTitleEl) detailTitleEl.textContent = `${run.runId} (${run.mode || 'dry-run'})`;

    if (detailMetricsEl) {
      const m = run.metrics || {};
      detailMetricsEl.innerHTML = `
        <span class="badge badge--ok">Passed: ${m.problemsSolved ?? m.solved ?? 0}</span>
        <span class="badge badge--info">Dry-Run: ${m.problemsDryRun ?? m.dryRun ?? 0}</span>
        <span class="badge badge--err">Failed: ${m.problemsFailed ?? m.failed ?? 0}</span>
        <span class="badge">Entries: ${(run.entries || []).length}</span>
      `;
    }

    const q = (searchInput?.value || '').trim().toLowerCase();
    const statusFilter = statusSelect?.value || 'all';
    const entries = (run.entries || []).filter((e) => {
      const st = (e.result || e.status || '').toLowerCase();
      if (statusFilter !== 'all' && st !== statusFilter) return false;
      if (q && !`${e.title || ''} ${e.course || ''} ${e.error || ''} ${st}`.toLowerCase().includes(q)) return false;
      return true;
    });

    detailEntriesEl.innerHTML = '';
    if (entries.length === 0) {
      detailEntriesEl.appendChild(createEmptyState({
        title: 'No Matching Run Entries',
        description: 'Adjust the search box or status filter to inspect other items in this run.'
      }));
      return;
    }

    const wrap = document.createElement('div');
    wrap.className = 'table-wrap';
    const table = document.createElement('table');
    table.className = 'data-table';
    table.innerHTML = `
      <thead>
        <tr>
          <th>Assessment / Problem</th>
          <th>Result</th>
          <th>Details</th>
        </tr>
      </thead>
      <tbody></tbody>
    `;
    const tbody = table.querySelector('tbody');
    entries.forEach((e) => {
      const st = (e.result || e.status || 'unknown').toLowerCase();
      const tone = st === 'pass' ? 'badge--ok' : (st === 'fail' ? 'badge--err' : (st === 'dry-run' ? 'badge--info' : 'badge--warn'));
      const tr = document.createElement('tr');
      tr.innerHTML = `<td></td><td><span class="badge ${tone}">${st.toUpperCase()}</span></td><td class="mono" style="font-size:12px;"></td>`;
      tr.children[0].textContent = e.title || e.url || 'Untitled item';
      tr.children[2].textContent = e.error || (e.grade !== undefined ? `Grade: ${e.grade}%` : (e.language || 'Recorded'));
      tbody.appendChild(tr);
    });
    wrap.appendChild(table);
    detailEntriesEl.appendChild(wrap);
  }

  function render(state) {
    renderRunsList(state);
    renderDetail(state);
  }

  return { render, selectRun };
}
