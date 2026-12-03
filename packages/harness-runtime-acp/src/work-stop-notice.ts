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
