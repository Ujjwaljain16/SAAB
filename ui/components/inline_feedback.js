/**
 * Contextual inline status strip with ARIA live announcement.
 */
export function setInlineFeedback(el, { type = 'info', message = '' } = {}) {
  if (!el) return;
  el.className = 'inline-feedback';
  el.setAttribute('role', 'status');
  el.setAttribute('aria-live', 'polite');

  if (!message) {
    el.textContent = '';
    return;
  }

  const normalizedType = ['ok', 'warn', 'err', 'info'].includes(type) ? type : 'info';
  el.classList.add('is-visible', `inline-feedback--${normalizedType}`);
  el.textContent = message;
}
