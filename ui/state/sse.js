/**
 * SSE client managing explicit connection states, sequence tracking (`sinceSeq`),
 * exponential backoff reconnection, and snapshot reconciliation.
 */
export function createSseClient({
  onStateChange = () => {},
  onEvent = () => {},
  onReconcile = () => {}
}) {
  let source = null;
  let lastSeq = 0;
  let attempts = 0;
  let retryTimer = null;
  let countdownTimer = null;
  let closed = false;

  const EVENT_TYPES = [
    'connected',
    'lifecycle',
    'telemetry',
    'log',
    'trace_event',
    'react_step',
    'run_progress',
    'worker_update',
    'answer_uploaded',
    'run_start',
    'run_end',
    'screenshot'
  ];

  function clearTimers() {
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    if (countdownTimer) {
      clearInterval(countdownTimer);
      countdownTimer = null;
    }
  }

  function scheduleReconnect() {
    if (closed) return;
    clearTimers();
    attempts += 1;
    if (attempts > 6) {
      onStateChange('OFFLINE', 0);
      return;
    }
    const delaySec = Math.min(15, Math.pow(2, attempts - 1));
    let remaining = delaySec;
    onStateChange('RECONNECTING', remaining);

    countdownTimer = setInterval(() => {
      remaining -= 1;
      if (remaining > 0) {
        onStateChange('RECONNECTING', remaining);
      }
    }, 1000);

    retryTimer = setTimeout(() => {
      clearTimers();
      connect(true);
    }, delaySec * 1000);
  }

  function connect(isReconnect = false) {
    if (closed) return;
    clearTimers();
    if (source) {
      source.close();
      source = null;
    }

    onStateChange(isReconnect ? 'RECONNECTING' : 'CONNECTING', 0);
    const url = lastSeq > 0 ? `/api/stream?sinceSeq=${lastSeq}` : '/api/stream';
    source = new EventSource(url);

    for (const type of EVENT_TYPES) {
      source.addEventListener(type, (ev) => {
        if (ev.lastEventId && /^\d+$/.test(ev.lastEventId)) {
          lastSeq = Math.max(lastSeq, parseInt(ev.lastEventId, 10));
        }
        let data = {};
        try {
          data = ev.data ? JSON.parse(ev.data) : {};
        } catch {}

        if (type === 'connected') {
          attempts = 0;
          if (typeof data.latestSeq === 'number' && lastSeq === 0) {
            lastSeq = data.latestSeq;
          }
          onStateChange('CONNECTED', 0);
          onEvent(type, data);
          if (isReconnect || data.replayTruncated) {
            onReconcile(data);
          }
          return;
        }

        onEvent(type, data);
      });
    }

    source.onerror = () => {
      if (source) {
        source.close();
        source = null;
      }
      scheduleReconnect();
    };
  }

  function reconnectNow() {
    attempts = 0;
    connect(true);
  }

  function close() {
    closed = true;
    clearTimers();
    if (source) {
      source.close();
      source = null;
    }
  }

  return {
    connect: () => connect(false),
    reconnectNow,
    close,
    getLastSeq: () => lastSeq
  };
}
