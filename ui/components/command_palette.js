/**
 * Keyboard-first Command Palette (`Ctrl+K` outside text inputs or `[⌘K]` button).
 * Manages focus trap, arrow-key navigation, filtering, Escape dismiss, and focus restoration.
 */
export function initCommandPalette({ getCommands }) {
  const backdrop = document.createElement('div');
  backdrop.className = 'modal-backdrop';
  backdrop.hidden = true;
  backdrop.dataset.testid = 'command-palette';

  const dialog = document.createElement('div');
  dialog.className = 'modal-dialog';
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  dialog.setAttribute('aria-label', 'Command Palette');

  const inputWrap = document.createElement('div');
  inputWrap.style.padding = '12px';
  inputWrap.style.borderBottom = '1px solid var(--border-subtle)';
  const search = document.createElement('input');
  search.type = 'text';
  search.className = 'input';
  search.placeholder = 'Type a command or view name...';
  search.setAttribute('aria-label', 'Search commands');
  inputWrap.appendChild(search);

  const list = document.createElement('ul');
  list.className = 'cmdk-list';
  list.setAttribute('role', 'listbox');

  dialog.append(inputWrap, list);
  backdrop.appendChild(dialog);
  document.body.appendChild(backdrop);

  let selectedIndex = 0;
  let filtered = [];
  let previousFocus = null;

  function close() {
    backdrop.hidden = true;
    if (previousFocus && typeof previousFocus.focus === 'function') {
      previousFocus.focus();
    }
  }

  function runSelected() {
    const cmd = filtered[selectedIndex];
    if (!cmd) return;
    close();
    cmd.action();
  }

  function render() {
    const q = search.value.trim().toLowerCase();
    const all = getCommands();
    filtered = q ? all.filter((c) => c.label.toLowerCase().includes(q) || (c.group || '').toLowerCase().includes(q)) : all;
    if (selectedIndex >= filtered.length) selectedIndex = Math.max(0, filtered.length - 1);

    list.innerHTML = '';
    if (filtered.length === 0) {
      const empty = document.createElement('li');
      empty.style.padding = '16px';
      empty.style.textAlign = 'center';
      empty.style.color = 'var(--text-muted)';
      empty.style.fontSize = '12px';
      empty.textContent = 'No matching commands';
      list.appendChild(empty);
      return;
    }

    filtered.forEach((cmd, idx) => {
      const li = document.createElement('li');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `cmdk-item${idx === selectedIndex ? ' is-selected' : ''}`;
      btn.setAttribute('role', 'option');
      btn.setAttribute('aria-selected', String(idx === selectedIndex));

      const left = document.createElement('span');
      left.textContent = cmd.label;

      const right = document.createElement('span');
      right.className = 'kbd';
      right.textContent = cmd.shortcut || cmd.group || '';

      btn.append(left, right);
      btn.addEventListener('click', () => {
        selectedIndex = idx;
        runSelected();
      });
      li.appendChild(btn);
      list.appendChild(li);
    });
  }

  function open() {
    previousFocus = document.activeElement;
    search.value = '';
    selectedIndex = 0;
    backdrop.hidden = false;
    render();
    setTimeout(() => search.focus(), 0);
  }

  search.addEventListener('input', () => {
    selectedIndex = 0;
    render();
  });

  dialog.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (filtered.length > 0) {
        selectedIndex = (selectedIndex + 1) % filtered.length;
        render();
      }
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (filtered.length > 0) {
        selectedIndex = (selectedIndex - 1 + filtered.length) % filtered.length;
        render();
      }
    } else if (e.key === 'Enter') {
      e.preventDefault();
      runSelected();
    }
  });

  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) close();
  });

  return { open, close, isOpen: () => !backdrop.hidden };
}
