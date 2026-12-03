// A Work secret names the gateway origin it was sealed for. Spelling alone
// (case, default port, trailing slash) must not make it another origin.
import { describe, expect, it } from "vitest";
import { sameGatewayOrigin } from "../../../packages/control-plane-node/src/lib/node-environment-work-worker";

describe("sameGatewayOrigin", () => {
  it("compares origin and path, not spelling", () => {
    expect(sameGatewayOrigin("http://172.21.0.1:8792", "http://172.21.0.1:8792/")).toBe(true);
    expect(sameGatewayOrigin("HTTPS://OMA.example.test:443/base/", "https://oma.example.test/base")).toBe(true);
    expect(sameGatewayOrigin("http://172.21.0.1:8792", "http://172.21.0.1:8796")).toBe(false);
    expect(sameGatewayOrigin("https://oma.example.test/a", "https://oma.example.test/b")).toBe(false);
    expect(sameGatewayOrigin("http://old.example.test", "http://new.example.test")).toBe(false);
    expect(sameGatewayOrigin("not a url", "http://x.test")).toBeUndefined();
  });
});
