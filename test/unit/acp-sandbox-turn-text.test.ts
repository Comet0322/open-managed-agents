import { describe, expect, it } from "vitest";
import type { SessionEvent, UserMessageEvent } from "@open-managed-agents/shared";
import { turnUserText } from "../../apps/agent/src/harness/acp-sandbox-loop";

const user = (text: string): SessionEvent => ({ type: "user.message", content: [{ type: "text", text }] } as SessionEvent);
const agent = (text: string): SessionEvent => ({ type: "agent.message", content: [{ type: "text", text }] } as SessionEvent);
const empty: UserMessageEvent = { type: "user.message", content: [] };

/**
 * The Node managed runner hands every harness an empty `userMessage` and expects it to read the turn from
 * history (as the Pi harness does). The ACP sandbox harness must do the same, or every turn fails as empty.
 */
describe("turnUserText", () => {
  it("uses the explicit user message when the host passes one", () => {
    expect(turnUserText({ type: "user.message", content: [{ type: "text", text: "direct" }] }, [user("old")])).toBe("direct");
  });

  it("reads the pending messages from history when the host passes an empty one", () => {
    expect(turnUserText(empty, [user("first turn"), agent("done"), user("second"), user("and more")])).toBe("second\nand more");
  });

  it("is empty when nothing new was said since the last agent event", () => {
    expect(turnUserText(empty, [user("first turn"), agent("done")])).toBe("");
    expect(turnUserText(empty, [])).toBe("");
  });
});
