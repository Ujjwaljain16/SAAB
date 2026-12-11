/**
 * Builds an accessible Empty / Error State panel with optional action CTA.
 */
export function createEmptyState({ title, description, actionLabel = '', onAction = null }) {
  const wrap = document.createElement('div');
  wrap.className = 'empty-state';

  const h = document.createElement('h4');
  h.className = 'empty-state__title';
  h.textContent = title;

  const p = document.createElement('p');
  p.className = 'empty-state__desc';
  p.textContent = description;

  wrap.append(h, p);

  if (actionLabel && typeof onAction === 'function') {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn btn--sm';
    btn.style.marginTop = '8px';
    btn.textContent = actionLabel;
    btn.addEventListener('click', onAction);
    wrap.appendChild(btn);
  }

  return wrap;
}
