import { setInlineFeedback } from '../components/inline_feedback.js';
import { showConfirmDialog } from '../components/confirm_dialog.js';
import { createEmptyState } from '../components/empty_state.js';

export function initBitsView({ store, api, onEnsureDockOpen, refreshStatus }) {
  const modeSelect = document.getElementById('runMode');
  const courseSelect = document.getElementById('courseFilter');
  const limitSelect = document.getElementById('runLimit');
  const btnRun = document.getElementById('btnRun');
  const btnStop = document.getElementById('btnStop');
  const btnSync = document.getElementById('btnSyncLiveCourses');
  const btnLoginCoursera = document.getElementById('btnLoginCoursera');
  const btnRefresh = document.getElementById('btnRefreshStatus');
  const feedbackEl = document.getElementById('bitsFeedback');
  const statsContainer = document.getElementById('statsGridContainer');
  const coursesContainer = document.getElementById('courseCardsContainer');
  const deadlinesContainer = document.getElementById('bitsDeadlinesContainer');

  async function launchBitsRun({ mode = 'dry-run', course = '', limit = 0 }) {
    if (mode === 'submit') {
      const ok = await showConfirmDialog({
        title: 'Confirm Graded Portal Action',
        message: 'Live mode submits answers on Coursera assessments. Verify institutional academic-integrity rules before continuing.',
        confirmLabel: 'Proceed Live',
        tone: 'warn',
        requirePhrase: 'LIVE'
      });
      if (!ok) return;
    }

    onEnsureDockOpen('logs');
    setInlineFeedback(feedbackEl, { type: 'info', message: `Starting BITS workflow (${mode})...` });
    try {
      const res = await api.post('/api/run', {
        platform: 'bits',
        mode,
        course,
        limit: Number(limit) || 0
      });
      if (res.lifecycle) store.setLifecycle(res.lifecycle);
      setInlineFeedback(feedbackEl, { type: 'ok', message: `Run started (${res.runId || 'active'}) in ${mode} mode.` });
    } catch (err) {
      setInlineFeedback(feedbackEl, { type: 'err', message: err.message });
    }
  }

  btnRun?.addEventListener('click', () => {
    launchBitsRun({
      mode: modeSelect?.value || 'dry-run',
      course: courseSelect?.value || '',
      limit: Number(limitSelect?.value) || 0
    });
  });

  btnStop?.addEventListener('click', async () => {
    const ok = await showConfirmDialog({
      title: 'Stop Active BITS Run',
      message: 'Terminate the active BITS Coursera session immediately?',
      confirmLabel: 'Stop Process',
      tone: 'danger'
    });
    if (!ok) return;
    try {
      const res = await api.post('/api/stop', {});
      if (res.lifecycle) store.setLifecycle(res.lifecycle);
      setInlineFeedback(feedbackEl, { type: 'warn', message: res.message || 'Stop signal sent.' });
    } catch (err) {
      setInlineFeedback(feedbackEl, { type: 'err', message: err.message });
    }
  });

  btnSync?.addEventListener('click', async () => {
    onEnsureDockOpen('logs');
    btnSync.disabled = true;
    setInlineFeedback(feedbackEl, { type: 'info', message: 'Scanning live Coursera Degree Dashboard...' });
    try {
      const res = await api.post('/api/sync-courses', {});
      setInlineFeedback(feedbackEl, {
        type: 'ok',
        message: `Synced ${res.courses?.length || 0} enrolled course(s) and ${res.deadlines?.length || 0} deadline item(s).`
      });
      await refreshStatus();
    } catch (err) {
      setInlineFeedback(feedbackEl, { type: 'err', message: err.message });
    } finally {
      btnSync.disabled = false;
    }
  });

  btnLoginCoursera?.addEventListener('click', async () => {
    onEnsureDockOpen('logs');
    try {
      const res = await api.post('/api/auth/bits', {});
      setInlineFeedback(feedbackEl, { type: 'info', message: res.message });
    } catch (err) {
      setInlineFeedback(feedbackEl, { type: 'err', message: err.message });
    }
  });

  btnRefresh?.addEventListener('click', () => refreshStatus());

  function render(state) {
    const active = ['PREFLIGHT', 'STARTING', 'RUNNING', 'STOPPING'].includes(state.lifecycle?.state);
    if (btnRun) btnRun.disabled = active;
    if (btnStop) btnStop.disabled = !active;

    const courses = state.status.courses || [];
    const pendingTotal = courses.reduce((sum, c) => sum + (c.pendingCount || 0), 0);
    const passedTotal = courses.filter((c) => c.status === 'pass').length;
    const syncedAtStr = state.status.liveCache?.syncedAt
      ? new Date(state.status.liveCache.syncedAt).toLocaleString()
      : 'Not synced';

    if (statsContainer) {
      statsContainer.innerHTML = `
        <div class="stat-card">
          <span class="stat-card__label">Enrolled Courses</span>
          <span class="stat-card__value">${courses.length}</span>
        </div>
        <div class="stat-card">
          <span class="stat-card__label">Courses Passed</span>
          <span class="stat-card__value">${passedTotal}/${courses.length}</span>
        </div>
        <div class="stat-card">
          <span class="stat-card__label">Pending Deadlines</span>
          <span class="stat-card__value">${pendingTotal}</span>
        </div>
        <div class="stat-card">
          <span class="stat-card__label">Last Degree Sync</span>
          <span class="stat-card__value" style="font-size:13px; padding-top:4px;">${syncedAtStr}</span>
        </div>
      `;
    }

    if (courseSelect) {
      const prevVal = courseSelect.value;
      courseSelect.innerHTML = '<option value="">All Pending Deadlines</option>';
      courses.forEach((c) => {
        const opt = document.createElement('option');
        opt.value = c.slug;
        opt.textContent = c.name;
        courseSelect.appendChild(opt);
      });
      if (prevVal) courseSelect.value = prevVal;
    }

    if (coursesContainer) {
      coursesContainer.innerHTML = '';
      if (courses.length === 0) {
        coursesContainer.appendChild(createEmptyState({
          title: 'No Enrolled Courses Cached',
          description: 'Run Sync Live Account to inspect active BITS Pilani Coursera enrollments and deadlines.',
          actionLabel: 'Sync Account',
          onAction: () => btnSync?.click()
        }));
      } else {
        courses.forEach((c) => {
          const card = document.createElement('div');
          card.className = 'panel';
          const statusTone = c.status === 'pass' ? 'badge--ok' : 'badge--warn';
          const gradeStr = c.grade !== null && c.grade !== undefined ? `${c.grade}%` : 'Pending';
          card.innerHTML = `
            <div class="panel__header">
              <h4 class="panel__title"></h4>
              <span class="badge ${statusTone}">${c.status === 'pass' ? 'PASSED' : `${c.pendingCount || 0} DUE`}</span>
            </div>
            <div class="panel__body" style="display:flex; flex-direction:column; gap:6px; font-size:12px;">
              <div style="color:var(--text-secondary);">Next Item: <span class="mono"></span></div>
              <div style="color:var(--text-muted);">Recorded Grade: <span class="mono">${gradeStr}</span></div>
            </div>
          `;
          card.querySelector('.panel__title').textContent = c.name;
          card.querySelector('.mono').textContent = c.currentQuiz || 'Graded Assessment';
          coursesContainer.appendChild(card);
        });
      }
    }

    if (deadlinesContainer) {
      const deadlines = state.status.deadlines || [];
      deadlinesContainer.innerHTML = '';
      if (deadlines.length === 0) {
        deadlinesContainer.appendChild(createEmptyState({
          title: 'Deadlines Queue Empty',
          description: 'Sync with Coursera to populate upcoming graded quizzes and manual project milestones.'
        }));
      } else {
        const wrap = document.createElement('div');
        wrap.className = 'table-wrap';
        const table = document.createElement('table');
        table.className = 'data-table';
        table.innerHTML = `
          <thead>
            <tr>
              <th>Assessment</th>
              <th>Course</th>
              <th>Due</th>
              <th>Status / Type</th>
              <th>Action</th>
            </tr>
          </thead>
          <tbody></tbody>
        `;
        const tbody = table.querySelector('tbody');
        deadlines.forEach((item) => {
          const isManual = item.isStaffGraded || /peer|staff|project|group submission/i.test(`${item.title || ''} ${item.type || ''}`);
          const isDone = item.status === 'COMPLETED' || item.completed;
          const tr = document.createElement('tr');
          const badgeClass = isDone ? 'badge--ok' : (isManual ? 'badge' : 'badge--warn');
          const badgeLabel = isDone ? 'COMPLETED' : (isManual ? 'MANUAL ONLY' : 'PENDING QUIZ');
          tr.innerHTML = `
            <td></td>
            <td></td>
            <td class="mono"></td>
            <td><span class="badge ${badgeClass}">${badgeLabel}</span></td>
            <td></td>
          `;
          tr.children[0].textContent = item.title || 'Assessment';
          tr.children[1].textContent = item.course || 'BITS Degree';
          tr.children[2].textContent = item.due || '—';

          if (!isDone && !isManual) {
            const actionBtn = document.createElement('button');
            actionBtn.type = 'button';
            actionBtn.className = 'btn btn--sm';
            actionBtn.textContent = 'Practice Preview';
            actionBtn.disabled = active;
            actionBtn.addEventListener('click', () => {
              launchBitsRun({ mode: 'dry-run', course: item.courseSlug || item.course || '', limit: 1 });
            });
            tr.children[4].appendChild(actionBtn);
          } else {
            const muted = document.createElement('span');
            muted.className = 'field__hint';
            muted.textContent = isManual ? 'Manual submission only' : 'Done';
            tr.children[4].appendChild(muted);
          }

          tbody.appendChild(tr);
        });
        wrap.appendChild(table);
        deadlinesContainer.appendChild(wrap);
      }
    }
  }

  return { render };
}
