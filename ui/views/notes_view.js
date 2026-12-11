import { setInlineFeedback } from '../components/inline_feedback.js';
import { createEmptyState } from '../components/empty_state.js';

const ALLOWED_EXT = /\.(pdf|json|txt|md)$/i;

export function initNotesView({ store, refreshAnswers }) {
  const dropzone = document.getElementById('dropzone');
  const fileInput = document.getElementById('fileInput');
  const btnBrowse = document.getElementById('btnBrowse');
  const filterInput = document.getElementById('filterQuestionsInput');
  const container = document.getElementById('questionsContainer');
  const countEl = document.getElementById('totalQuestionsCount');
  const feedbackEl = document.getElementById('notesFeedback');

  async function uploadFile(file) {
    if (!file) return;
    if (!ALLOWED_EXT.test(file.name)) {
      setInlineFeedback(feedbackEl, {
        type: 'err',
        message: `Unsupported file "${file.name}". Allowed types: .pdf, .json, .txt, .md`
      });
      return;
    }

    setInlineFeedback(feedbackEl, { type: 'info', message: `Uploading and indexing ${file.name}...` });
    try {
      const res = await fetch(`/api/upload?filename=${encodeURIComponent(file.name)}`, {
        method: 'POST',
        body: file
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Upload failed');
      setInlineFeedback(feedbackEl, {
        type: 'ok',
        message: `Indexed ${json.questionsParsed ?? 0} question(s) from ${json.filename}.`
      });
      await refreshAnswers(true);
    } catch (err) {
      setInlineFeedback(feedbackEl, { type: 'err', message: err.message });
    }
  }

  btnBrowse?.addEventListener('click', () => fileInput?.click());
  dropzone?.addEventListener('click', (e) => {
    if (e.target === btnBrowse) return;
    fileInput?.click();
  });
  dropzone?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      fileInput?.click();
    }
  });
  fileInput?.addEventListener('change', () => {
    if (fileInput.files?.[0]) uploadFile(fileInput.files[0]);
    fileInput.value = '';
  });

  dropzone?.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropzone.classList.add('is-dragover');
  });
  dropzone?.addEventListener('dragleave', () => {
    dropzone.classList.remove('is-dragover');
  });
  dropzone?.addEventListener('drop', (e) => {
    e.preventDefault();
    dropzone.classList.remove('is-dragover');
    if (e.dataTransfer?.files?.[0]) uploadFile(e.dataTransfer.files[0]);
  });

  filterInput?.addEventListener('input', () => render(store.getState()));

  function render(state) {
    const all = state.answers || [];
    const q = (filterInput?.value || '').trim().toLowerCase();
    const filtered = q
      ? all.filter((e) => `${e.question || ''} ${e.answer || ''} ${e.source || ''}`.toLowerCase().includes(q))
      : all;

    if (countEl) {
      countEl.textContent = `${filtered.length} / ${all.length} entries`;
    }

    if (!container) return;
    container.innerHTML = '';

    if (all.length === 0) {
      container.appendChild(createEmptyState({
        title: 'No Study Notes Indexed',
        description: 'Drop PDF, JSON, TXT, or Markdown study files above to populate the ground-truth Q&A reference store.',
        actionLabel: 'Upload Notes',
        onAction: () => fileInput?.click()
      }));
      return;
    }

    if (filtered.length === 0) {
      container.appendChild(createEmptyState({
        title: 'No Matching Questions',
        description: `No indexed entries match "${filterInput.value.trim()}".`,
        actionLabel: 'Clear Search',
        onAction: () => {
          filterInput.value = '';
          render(store.getState());
        }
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
          <th style="width:180px;">Source</th>
          <th>Question Prompt</th>
          <th style="width:280px;">Verified Reference Answer</th>
        </tr>
      </thead>
      <tbody></tbody>
    `;
    const tbody = table.querySelector('tbody');
    filtered.slice(0, 150).forEach((entry) => {
      const tr = document.createElement('tr');
      const ansText = Array.isArray(entry.answers) ? entry.answers.join(', ') : (entry.answer || '—');
      tr.innerHTML = '<td class="mono"></td><td></td><td class="mono" style="color:var(--status-ok-text);"></td>';
      tr.children[0].textContent = entry.source || 'notes';
      tr.children[1].textContent = entry.question || entry.prompt || '';
      tr.children[2].textContent = ansText;
      tbody.appendChild(tr);
    });
    wrap.appendChild(table);
    container.appendChild(wrap);
  }

  return { render };
}
