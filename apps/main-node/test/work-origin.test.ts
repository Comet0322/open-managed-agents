// A Work sealed for another gateway origin (PUBLIC_BASE_URL changed) is left
// for a host that still serves that origin only for the length of a rollout,
// then stopped; one sealed for an origin that does not parse is stopped at
// once. Neither is skipped forever (review M2).
import { describe, expect, it } from "vitest";
import { WORK_ORIGIN_GRACE_MS, workOriginDecision, workOriginGraceMs, createNodeEnvironmentWorkWorker } from "../../../packages/control-plane-node/src/lib/node-environment-work-worker";

const now = Date.parse("2026-12-04T12:00:00.000Z");
const decide = (sealedOrigin: string, createdAt: string, graceMs = WORK_ORIGIN_GRACE_MS) =>
  workOriginDecision({ sealedOrigin, origin: "https://oma.example/", createdAt, now, graceMs });

describe("workOriginDecision", () => {
  it("runs a Work sealed for this origin, spelled differently or not", () => {
    expect(decide("https://OMA.example:443", "2026-12-04T11:59:00.000Z")).toEqual({ type: "run" });
  });
  it("skips one sealed for another origin while a rollout may still serve it", () => {
    expect(decide("https://old.example/", "2026-12-04T11:55:00.000Z")).toEqual({ type: "skip" });
  });
  it("stops it once the grace ran out: no host is expected to serve the old origin", () => {
    expect(decide("https://old.example/", "2026-12-04T11:50:00.000Z")).toEqual({ type: "stop", reason: "gateway_origin_expired" });
    expect(decide("https://old.example/", "2026-12-04T11:59:00.000Z", 30_000)).toEqual({ type: "stop", reason: "gateway_origin_expired" });
  });
  it("stops a Work whose queue time does not parse rather than skip it forever", () => {
    expect(decide("https://old.example/", "not a time")).toEqual({ type: "stop", reason: "gateway_origin_expired" });
  });
  it("stops at once a Work sealed for an origin that does not parse", () => {
    expect(decide("not a url", "2026-12-04T11:59:59.000Z")).toEqual({ type: "stop", reason: "gateway_origin_invalid" });
  });
});

describe("OPENMA_WORK_ORIGIN_GRACE_MS", () => {
  it("defaults to ten minutes and takes positive milliseconds", () => {
    expect(workOriginGraceMs(undefined)).toBe(600_000);
    expect(workOriginGraceMs("")).toBe(600_000);
    expect(workOriginGraceMs("120000")).toBe(120_000);
    for (const bad of ["0", "-1", "1.5", "10m"]) expect(() => workOriginGraceMs(bad)).toThrow(TypeError);
  });
  it("a malformed value stops the host at start-up", () => {
    const config = { sandbox: { environment: { OPENMA_WORK_ORIGIN_GRACE_MS: "10m" } }, http: {}, execution: { ownerId: "node" } };
    expect(() => createNodeEnvironmentWorkWorker({ config } as never)).toThrow(/OPENMA_WORK_ORIGIN_GRACE_MS/);
  });
});
