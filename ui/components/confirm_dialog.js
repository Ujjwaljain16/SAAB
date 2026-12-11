/**
 * Accessible confirmation modal replacing browser-blocking window.confirm() / window.alert().
 * Traps focus inside the dialog, supports Escape cancellation, optional confirmation phrase,
 * and restores focus to the trigger element on close.
 */
export function showConfirmDialog(options = {}) {
  const {
    title = 'Confirm Action',
    message = '',
    confirmLabel = 'Confirm',
    cancelLabel = 'Cancel',
    tone = 'primary',
    requirePhrase = ''
  } = options;

  const previousFocus = document.activeElement;

  return new Promise((resolve) => {
    const backdrop = document.createElement('div');
    backdrop.className = 'modal-backdrop';
    backdrop.dataset.testid = 'confirm-dialog-backdrop';

    const dialog = document.createElement('div');
    dialog.className = 'modal-dialog';
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    dialog.setAttribute('aria-labelledby', 'confirmDialogTitle');

    const header = document.createElement('div');
    header.className = 'modal-dialog__header';
    const h3 = document.createElement('h3');
    h3.id = 'confirmDialogTitle';
    h3.className = 'modal-dialog__title';
    h3.textContent = title;
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'btn btn--ghost btn--sm';
    closeBtn.setAttribute('aria-label', 'Close dialog');
    closeBtn.textContent = '✕';
    header.append(h3, closeBtn);

    const body = document.createElement('div');
    body.className = 'modal-dialog__body';
    const msgEl = document.createElement('p');
    msgEl.style.margin = '0';
    msgEl.textContent = message;
    body.appendChild(msgEl);

    let phraseInput = null;
    if (requirePhrase) {
      const wrap = document.createElement('div');
      wrap.className = 'field';
      const label = document.createElement('label');
      label.className = 'field__label';
      label.textContent = `Type "${requirePhrase}" to continue:`;
      phraseInput = document.createElement('input');
      phraseInput.type = 'text';
      phraseInput.className = 'input';
      phraseInput.placeholder = requirePhrase;
      wrap.append(label, phraseInput);
      body.appendChild(wrap);
    }

    const footer = document.createElement('div');
    footer.className = 'modal-dialog__footer';
    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'btn btn--ghost';
    cancelBtn.textContent = cancelLabel;

    const confirmBtn = document.createElement('button');
    confirmBtn.type = 'button';
    confirmBtn.className = tone === 'danger' ? 'btn btn--danger' : (tone === 'warn' ? 'btn btn--warn' : 'btn btn--primary');
    confirmBtn.textContent = confirmLabel;
    if (requirePhrase) {
      confirmBtn.disabled = true;
      phraseInput.addEventListener('input', () => {
        confirmBtn.disabled = phraseInput.value.trim() !== requirePhrase;
      });
    }

    footer.append(cancelBtn, confirmBtn);
    dialog.append(header, body, footer);
    backdrop.appendChild(dialog);
    document.body.appendChild(backdrop);

    const finish = (confirmed) => {
      document.removeEventListener('keydown', onKeyDown, true);
      backdrop.remove();
      if (previousFocus && typeof previousFocus.focus === 'function') {
        previousFocus.focus();
      }
      resolve(confirmed);
    };

    const getFocusable = () => Array.from(dialog.querySelectorAll('button:not(:disabled), input:not(:disabled)'));

    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        finish(false);
        return;
      }
      if (e.key === 'Tab') {
        const items = getFocusable();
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
    };

    closeBtn.addEventListener('click', () => finish(false));
    cancelBtn.addEventListener('click', () => finish(false));
    confirmBtn.addEventListener('click', () => finish(true));
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) finish(false);
    });
    document.addEventListener('keydown', onKeyDown, true);

    setTimeout(() => {
      (phraseInput || cancelBtn).focus();
    }, 0);
  });
}
