import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createWorkTurnCoordinator } from "../src/work-turn-coordinator";
import { onWorkIdleExit } from "../src/work-stop-notice";
import type { WorkControlRuntime } from "../src/work-control-runtime";

type Command = { type: string; [key: string]: unknown };

/** A control channel whose commands the test pushes. */
function fakeChannel() {
  const queue: Command[] = [];
  let wake: (() => void) | undefined;
  const published: Command[] = [];
  return {
    queue, published,
    push(command: Command) { queue.push(command); wake?.(); },
    channel: {
      async *commands(signal: AbortSignal) {
        while (!signal.aborted) {
          const next = queue.shift();
          if (next) { yield next; continue; }
          await new Promise<void>(resolve => { wake = resolve; });
        }
      },
      async publish(event: Command) { published.push(event); },
      async close() {},
      async beforeDispatch() {},
    },
  };
}

function connect(idleExitMs: number | undefined) {
  const fake = fakeChannel();
  const runtime = { createControlChannel: () => fake.channel } as unknown as WorkControlRuntime;
  const coordinator = createWorkTurnCoordinator({
    runtime, fallbackHarnessId: "claude-acp", hasOutcomeEvaluator: false,
    fetch: (async () => { throw new Error("no network in this test"); }) as typeof fetch,
    loadSession: () => [], failRun: () => {},
    ...(idleExitMs === undefined ? {} : { idleExitMs }),
  });
  const signal = new AbortController().signal;
  const scope = { workspaceId: "ws", environmentId: "env", sessionId: "sess", workId: "work" };
  coordinator.reset({ ...scope, generation: 1, holder: "h" }, signal);
  const channel = coordinator.connect({ scope, harness: { id: "claude-acp", version: "1" }, workspacePath: "/workspace",
    apiBaseUrl: "http://oma.invalid", sessionsToken: "t", signal });
  return { fake, channel, signal };
}

/** Collects what the coordinator yields until it ends or `count` arrive. */
async function take(iterator: AsyncIterator<unknown>, count: number) {
  const out: Command[] = [];
  for (let i = 0; i < count; i++) {
    const next = await iterator.next();
    if (next.done) break;
    out.push(next.value as Command);
  }
  return out;
}

describe("Work idle exit (OPENMA_WORK_IDLE_EXIT_MS)", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("ends the control stream with dispose and complete after the idle window, and says so", async () => {
    const { channel, signal } = connect(60_000);
    const notices: number[] = [];
    const off = onWorkIdleExit(() => notices.push(Date.now()));
    const iterator = channel.commands(signal)[Symbol.asyncIterator]();
    const done = take(iterator, 3);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(notices).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(await done).toEqual([
      { type: "session.dispose", sessionId: "sess" },
      { type: "control.complete", workId: "work" },
    ]);
    expect(notices).toHaveLength(1);
    off();
  });

  it("an idle exit leaves the Session idle: its dispose is not published as the Session ending", async () => {
    const { fake, channel, signal } = connect(60_000);
    const iterator = channel.commands(signal)[Symbol.asyncIterator]();
    const done = take(iterator, 2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await done).toMatchObject([{ type: "session.dispose" }, { type: "control.complete" }]);
    // The harness answers the dispose as it always does.
    await channel.publish({ type: "session.disposed", sessionId: "sess" } as never);
    expect(fake.published).toEqual([]);
  });

  it("an ordinary dispose (the Session ending) is still published", async () => {
    const { fake, channel } = connect(60_000);
    await channel.publish({ type: "session.disposed", sessionId: "sess" } as never);
    expect(fake.published).toEqual([{ type: "session.disposed", sessionId: "sess" }]);
  });

  it("never exits while a turn runs, and counts the window from its completion", async () => {
    const { fake, channel, signal } = connect(60_000);
    const iterator = channel.commands(signal)[Symbol.asyncIterator]();
    fake.push({ type: "session.prompt", sessionId: "sess", turnId: "turn-1", text: "hi" });
    expect(await take(iterator, 1)).toMatchObject([{ type: "session.prompt", turnId: "turn-1" }]);
    const rest = take(iterator, 2);
    // A long turn: no exit however long it runs.
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    await channel.publish({ type: "session.complete", sessionId: "sess", turnId: "turn-1" } as never);
    await vi.advanceTimersByTimeAsync(59_000);
    let settled = false;
    void rest.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await rest).toMatchObject([{ type: "session.dispose" }, { type: "control.complete" }]);
  });

  it("a command restarts the window", async () => {
    const { fake, channel, signal } = connect(60_000);
    const iterator = channel.commands(signal)[Symbol.asyncIterator]();
    await vi.advanceTimersByTimeAsync(50_000);
    fake.push({ type: "session.start", sessionId: "sess" });
    expect(await take(iterator, 1)).toMatchObject([{ type: "session.start" }]);
    const rest = take(iterator, 2);
    let settled = false;
    void rest.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(59_000);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await rest).toMatchObject([{ type: "session.dispose" }, { type: "control.complete" }]);
  });

  it("without the setting the runner stays resident", async () => {
    const { fake, channel, signal } = connect(undefined);
    const iterator = channel.commands(signal)[Symbol.asyncIterator]();
    const first = take(iterator, 1);
    let settled = false;
    void first.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
    expect(settled).toBe(false);
    fake.push({ type: "session.start", sessionId: "sess" });
    expect(await first).toMatchObject([{ type: "session.start" }]);
  });
});
