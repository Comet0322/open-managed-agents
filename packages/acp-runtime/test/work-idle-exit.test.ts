import { describe, expect, it } from "vitest";
import { DEFAULT_WORK_IDLE_EXIT_MS, workIdleExitMs } from "../src/work-idle-exit";

describe("OPENMA_WORK_IDLE_EXIT_MS", () => {
  it("is off when unset, 0 or off", () => {
    expect(workIdleExitMs(undefined)).toBeUndefined();
    expect(workIdleExitMs("0")).toBeUndefined();
    expect(workIdleExitMs(" OFF ")).toBeUndefined();
  });
  it("is five minutes when set but empty", () => {
    expect(DEFAULT_WORK_IDLE_EXIT_MS).toBe(300_000);
    expect(workIdleExitMs("")).toBe(300_000);
    expect(workIdleExitMs("  ")).toBe(300_000);
  });
  it("takes whole milliseconds of at least a second", () => {
    expect(workIdleExitMs("1000")).toBe(1_000);
    expect(workIdleExitMs("600000")).toBe(600_000);
    for (const bad of ["999", "1", "-5", "1.5", "5m", "1e6", "true"]) expect(() => workIdleExitMs(bad)).toThrow(TypeError);
  });
});
