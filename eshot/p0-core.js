const HTML_ESCAPE_MAP = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;"
};

export function escapeHtml(value) {
  if (value === null || value === undefined) return "";
  return String(value).replace(/[&<>"']/g, (ch) => HTML_ESCAPE_MAP[ch]);
}

export function combineAbortSignals(signals, timeoutMs = 0) {
  const valid = signals.filter(Boolean);
  let timerId = null;
  let timeoutCtrl = null;

  if (timeoutMs > 0) {
    timeoutCtrl = new AbortController();
    timerId = setTimeout(() => {
      timerId = null;
      const err = typeof DOMException !== "undefined"
        ? new DOMException("The operation was aborted due to timeout", "TimeoutError")
        : new Error("TimeoutError");
      timeoutCtrl.abort(err);
    }, timeoutMs);
    valid.push(timeoutCtrl.signal);
  }

  const clearTimer = () => {
    if (timerId !== null) {
      clearTimeout(timerId);
      timerId = null;
    }
  };

  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.any === "function" && valid.length > 0) {
    return { signal: AbortSignal.any(valid), cleanup: clearTimer };
  }

  const ctrl = new AbortController();
  const cleanups = [];

  const cleanup = () => {
    clearTimer();
    while (cleanups.length) {
      const fn = cleanups.pop();
      fn();
    }
  };

  const onAbort = (reason) => {
    if (!ctrl.signal.aborted) ctrl.abort(reason);
    cleanup();
  };

  for (const sig of valid) {
    if (sig.aborted) {
      clearTimer();
      ctrl.abort(sig.reason);
      return { signal: ctrl.signal, cleanup };
    }
    const listener = () => onAbort(sig.reason);
    sig.addEventListener("abort", listener, { once: true });
    cleanups.push(() => sig.removeEventListener("abort", listener));
  }

  return { signal: ctrl.signal, cleanup };
}

export function createPollingCoordinator({ clientTimeoutMs = 8000 } = {}) {
  let viewSeq = 0;
  let viewAbort = null;
  let pollTimer = null;
  let pollAbort = null;

  function stopPoll() {
    if (pollTimer !== null) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
    if (pollAbort) {
      pollAbort.abort();
      pollAbort = null;
    }
  }

  function beginView(_label = "") {
    viewSeq += 1;
    stopPoll();
    if (viewAbort) {
      viewAbort.abort();
    }
    viewAbort = new AbortController();
    return { seq: viewSeq, signal: viewAbort.signal };
  }

  function isCurrentView(seq) {
    return seq === viewSeq && Boolean(viewAbort && !viewAbort.signal.aborted);
  }

  function getActiveViewSignal() {
    return viewAbort ? viewAbort.signal : null;
  }

  function createScopedSignal(extraSignal = null, timeoutMs = clientTimeoutMs) {
    return combineAbortSignals([viewAbort?.signal, extraSignal], timeoutMs);
  }

  function startSequentialPoll(seq, intervalMs, taskFn) {
    stopPoll();
    if (!isCurrentView(seq)) return;

    const runTick = async () => {
      pollTimer = null;
      if (!isCurrentView(seq)) return;

      const tickCtrl = new AbortController();
      pollAbort = tickCtrl;
      const { signal, cleanup } = combineAbortSignals([viewAbort?.signal, tickCtrl.signal], clientTimeoutMs);

      try {
        await taskFn(signal, seq);
      } finally {
        cleanup();
        if (pollAbort === tickCtrl) {
          pollAbort = null;
        }
      }

      if (isCurrentView(seq) && !tickCtrl.signal.aborted) {
        pollTimer = setTimeout(runTick, intervalMs);
      }
    };

    runTick();
  }

  function isPolling() {
    return pollTimer !== null || pollAbort !== null;
  }

  return {
    beginView,
    isCurrentView,
    getActiveViewSignal,
    createScopedSignal,
    startSequentialPoll,
    stopPoll,
    isPolling
  };
}
