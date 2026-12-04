// The Work this runner process runs was stopped at the server mid-turn (an
// accepted user.interrupt stops it). The input reader hears it first, as the
// feed's refusal; the work item uses it to end the turn as interrupted without
// waiting for the agent to honour ACP cancel or for the next heartbeat.
const listeners = new Set<() => void>();

export function noticeWorkStopped(): void {
  for (const listener of [...listeners]) {
    try { listener(); } catch { /* A listener cannot stop the others. */ }
  }
}

export function onWorkStopped(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

// The runner went idle for OPENMA_WORK_IDLE_EXIT_MS with no turn running: the
// coordinator disposes the harness, and the work item, instead of staying
// resident, ends its Work so the host can pause the sandbox.
const idleListeners = new Set<() => void>();

export function noticeWorkIdleExit(): void {
  for (const listener of [...idleListeners]) {
    try { listener(); } catch { /* A listener cannot stop the others. */ }
  }
}

export function onWorkIdleExit(listener: () => void): () => void {
  idleListeners.add(listener);
  return () => { idleListeners.delete(listener); };
}
