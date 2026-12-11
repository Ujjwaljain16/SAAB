// eslint-disable-next-line no-control-regex
const ANSI_PATTERN = /\u001b\[[0-9;]*[a-zA-Z]/g;

export function stripAnsi(text = '') {
  return String(text).replace(ANSI_PATTERN, '');
}

export function classifyLogLevel(line, stream = 'stdout') {
  const s = line.trim();
  if (stream === 'stderr' || /✗|error:|failed|startup_error|enoent/i.test(s)) return 'err';
  if (/ReAct|Retry Sweep|attempt \d/i.test(s)) return 'react';
  if (/✓|passed|verified|completed|success/i.test(s)) return 'pass';
  if (/warn|rate limit|circuit|locked|skipped/i.test(s)) return 'warn';
  return 'info';
}

/**
 * Bounded structured log viewer with level filters, text search, ANSI stripping,
 * auto-scroll pause on upward user scroll, and clipboard copy.
 */
export function createLogViewer(container, options = {}) {
  const maxEntries = options.maxEntries || 300;
  const entries = [];
  let levelFilter = 'all';
  let searchQuery = '';
  let pinnedToBottom = true;

  container.className = 'log-viewer';
  container.innerHTML = '';

  const toolbar = document.createElement('div');
  toolbar.className = 'log-viewer__toolbar';

  const filterBar = document.createElement('div');
  filterBar.className = 'log-viewer__filters';
  filterBar.setAttribute('role', 'group');
  filterBar.setAttribute('aria-label', 'Log level filter');

  const levels = [
    { id: 'all', label: 'All' },
    { id: 'pass', label: 'Pass' },
    { id: 'react', label: 'ReAct' },
    { id: 'warn', label: 'Warn' },
    { id: 'err', label: 'Err' }
  ];

  const filterBtns = new Map();
  for (const lv of levels) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn btn--sm btn--ghost';
    btn.textContent = lv.label;
    btn.dataset.level = lv.id;
    btn.setAttribute('aria-pressed', String(lv.id === levelFilter));
    btn.addEventListener('click', () => {
      levelFilter = lv.id;
      for (const [k, b] of filterBtns.entries()) {
        b.setAttribute('aria-pressed', String(k === levelFilter));
        b.style.background = k === levelFilter ? 'var(--bg-surface-3)' : '';
        b.style.color = k === levelFilter ? 'var(--text-primary)' : '';
      }
      renderAll();
    });
    if (lv.id === levelFilter) {
      btn.style.background = 'var(--bg-surface-3)';
      btn.style.color = 'var(--text-primary)';
    }
    filterBtns.set(lv.id, btn);
    filterBar.appendChild(btn);
  }

  const controls = document.createElement('div');
  controls.style.display = 'flex';
  controls.style.alignItems = 'center';
  controls.style.gap = '6px';

  const searchInput = document.createElement('input');
  searchInput.type = 'search';
  searchInput.className = 'input';
  searchInput.style.height = '28px';
  searchInput.style.width = '180px';
  searchInput.style.fontSize = '12px';
  searchInput.placeholder = 'Filter logs...';
  searchInput.setAttribute('aria-label', 'Filter terminal logs');
  searchInput.addEventListener('input', () => {
    searchQuery = searchInput.value.trim().toLowerCase();
    renderAll();
  });

  const copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.className = 'btn btn--sm btn--ghost';
  copyBtn.textContent = 'Copy';
  copyBtn.addEventListener('click', async () => {
    const text = entries.map((e) => `${e.timeStr} [${e.level.toUpperCase()}] ${e.text}`).join('\n');
    try {
      await navigator.clipboard.writeText(text);
      copyBtn.textContent = 'Copied';
      setTimeout(() => { copyBtn.textContent = 'Copy'; }, 1500);
    } catch {}
  });

  const clearBtn = document.createElement('button');
  clearBtn.type = 'button';
  clearBtn.className = 'btn btn--sm btn--ghost';
  clearBtn.textContent = 'Clear';
  clearBtn.addEventListener('click', () => {
    clear();
    if (typeof options.onClear === 'function') options.onClear();
  });

  controls.append(searchInput, copyBtn, clearBtn);
  toolbar.append(filterBar, controls);

  const rowsEl = document.createElement('div');
  rowsEl.className = 'log-viewer__rows';
  rowsEl.setAttribute('role', 'log');
  rowsEl.setAttribute('aria-live', 'off');

  rowsEl.addEventListener('scroll', () => {
    const distanceFromBottom = rowsEl.scrollHeight - rowsEl.scrollTop - rowsEl.clientHeight;
    pinnedToBottom = distanceFromBottom < 24;
  });

  container.append(toolbar, rowsEl);

  function matchesFilter(entry) {
    if (levelFilter !== 'all' && entry.level !== levelFilter) return false;
    if (searchQuery && !entry.textLower.includes(searchQuery)) return false;
    return true;
  }

  function makeRowElement(entry) {
    const row = document.createElement('div');
    row.className = 'log-row';

    const t = document.createElement('span');
    t.className = 'log-row__time';
    t.textContent = entry.timeStr;

    const lvl = document.createElement('span');
    lvl.className = `log-row__level log-row__level--${entry.level}`;
    lvl.textContent = entry.level.toUpperCase();

    const msg = document.createElement('span');
    msg.className = 'log-row__msg';
    msg.textContent = entry.text;

    row.append(t, lvl, msg);
    return row;
  }

  function renderAll() {
    const frag = document.createDocumentFragment();
    for (const entry of entries) {
      if (matchesFilter(entry)) {
        frag.appendChild(makeRowElement(entry));
      }
    }
    rowsEl.textContent = '';
    rowsEl.appendChild(frag);
    if (pinnedToBottom) {
      rowsEl.scrollTop = rowsEl.scrollHeight;
    }
  }

  function appendChunk({ stream = 'stdout', text = '', timestamp = Date.now() }) {
    const clean = stripAnsi(text);
    const lines = clean.split(/\r?\n/);
    const d = new Date(timestamp);
    const timeStr = d.toTimeString().slice(0, 8);

    for (const line of lines) {
      if (!line.trim()) continue;
      const entry = {
        timeStr,
        level: classifyLogLevel(line, stream),
        text: line,
        textLower: line.toLowerCase()
      };
      entries.push(entry);
      if (entries.length > maxEntries) {
        entries.shift();
        if (rowsEl.firstChild && levelFilter === 'all' && !searchQuery) {
          rowsEl.removeChild(rowsEl.firstChild);
        }
      }
      if (matchesFilter(entry)) {
        rowsEl.appendChild(makeRowElement(entry));
      }
    }

    while (rowsEl.children.length > maxEntries) {
      rowsEl.removeChild(rowsEl.firstChild);
    }

    if (pinnedToBottom) {
      rowsEl.scrollTop = rowsEl.scrollHeight;
    }
  }

  function clear() {
    entries.length = 0;
    rowsEl.textContent = '';
  }

  function getCount() {
    return entries.length;
  }

  return {
    appendChunk,
    clear,
    getCount
  };
}
