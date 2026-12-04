/** OPENMA_WORK_IDLE_EXIT_MS: how long a resident Environment Work runner
 * waits with no turn running before it ends its Work, so the host can pause
 * the Session's sandbox and free it until the next input (which enqueues new
 * Work that resumes it). Unset, "0" or "off": the runner stays resident, as
 * upstream. Set but empty: five minutes. Otherwise milliseconds, at least one
 * second. The host and the runner read the same value: the host passes it in
 * the runner's environment. */
export const DEFAULT_WORK_IDLE_EXIT_MS = 300_000;

export function workIdleExitMs(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const text = value.trim();
  if (text === "") return DEFAULT_WORK_IDLE_EXIT_MS;
  if (text === "0" || text.toLowerCase() === "off") return undefined;
  const ms = /^\d+$/u.test(text) ? Number(text) : Number.NaN;
  if (!Number.isSafeInteger(ms) || ms < 1_000) {
    throw new TypeError("OPENMA_WORK_IDLE_EXIT_MS must be empty (5 minutes), 0 or off, or whole milliseconds of at least 1000");
  }
  return ms;
}
