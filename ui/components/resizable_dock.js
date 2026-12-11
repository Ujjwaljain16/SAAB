/**
 * Resizable Live Monitor dock supporting Bottom vs Right split placement,
 * mouse/touch drag handle, keyboard Arrow key resizing (`role="separator"`),
 * and persisted size/position/open callbacks.
 */
export function initResizableDock({
  dockEl,
  resizerEl,
  shellBodyEl,
  initialState = { open: true, position: 'bottom', heightPx: 260, widthPx: 440 },
  onChange = () => {}
}) {
  const MIN_HEIGHT = 140;
  const MAX_HEIGHT = 560;
  const MIN_WIDTH = 300;
  const MAX_WIDTH = 720;

  let state = { ...initialState };

  const clampSize = (pos, px) => {
    if (pos === 'right') return Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, Math.round(px)));
    return Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, Math.round(px)));
  };

  function applyLayout() {
    const isRight = state.position === 'right';
    shellBodyEl.dataset.dockPosition = state.position;
    shellBodyEl.dataset.dockOpen = String(Boolean(state.open));

    dockEl.hidden = !state.open;
    resizerEl.hidden = !state.open;

    if (isRight) {
      state.widthPx = clampSize('right', state.widthPx || 440);
      dockEl.style.width = `${state.widthPx}px`;
      dockEl.style.height = '';
      resizerEl.setAttribute('aria-orientation', 'vertical');
      resizerEl.setAttribute('aria-valuemin', String(MIN_WIDTH));
      resizerEl.setAttribute('aria-valuemax', String(MAX_WIDTH));
      resizerEl.setAttribute('aria-valuenow', String(state.widthPx));
    } else {
      state.heightPx = clampSize('bottom', state.heightPx || 260);
      dockEl.style.height = `${state.heightPx}px`;
      dockEl.style.width = '';
      resizerEl.setAttribute('aria-orientation', 'horizontal');
      resizerEl.setAttribute('aria-valuemin', String(MIN_HEIGHT));
      resizerEl.setAttribute('aria-valuemax', String(MAX_HEIGHT));
      resizerEl.setAttribute('aria-valuenow', String(state.heightPx));
    }
  }

  let dragging = false;
  let startCoord = 0;
  let startSize = 0;

  resizerEl.addEventListener('pointerdown', (e) => {
    if (!state.open) return;
    dragging = true;
    const isRight = state.position === 'right';
    startCoord = isRight ? e.clientX : e.clientY;
    startSize = isRight ? state.widthPx : state.heightPx;
    resizerEl.setPointerCapture?.(e.pointerId);
    document.body.style.userSelect = 'none';
  });

  window.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    const isRight = state.position === 'right';
    const delta = isRight ? (startCoord - e.clientX) : (startCoord - e.clientY);
    if (isRight) {
      state.widthPx = clampSize('right', startSize + delta);
    } else {
      state.heightPx = clampSize('bottom', startSize + delta);
    }
    applyLayout();
  });

  window.addEventListener('pointerup', () => {
    if (!dragging) return;
    dragging = false;
    document.body.style.userSelect = '';
    onChange({ ...state });
  });

  // Keyboard-accessible resizing
  resizerEl.addEventListener('keydown', (e) => {
    if (!state.open) return;
    const step = e.shiftKey ? 40 : 16;
    const isRight = state.position === 'right';
    let changed = false;

    if (!isRight && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      e.preventDefault();
      state.heightPx = clampSize('bottom', state.heightPx + (e.key === 'ArrowUp' ? step : -step));
      changed = true;
    } else if (isRight && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
      e.preventDefault();
      state.widthPx = clampSize('right', state.widthPx + (e.key === 'ArrowLeft' ? step : -step));
      changed = true;
    }

    if (changed) {
      applyLayout();
      onChange({ ...state });
    }
  });

  applyLayout();

  return {
    getState: () => ({ ...state }),
    setOpen(open) {
      state.open = Boolean(open);
      applyLayout();
      onChange({ ...state });
    },
    toggleOpen() {
      this.setOpen(!state.open);
      return state.open;
    },
    setPosition(pos) {
      state.position = pos === 'right' ? 'right' : 'bottom';
      state.open = true;
      applyLayout();
      onChange({ ...state });
    }
  };
}
