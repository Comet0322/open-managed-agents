import { describe, expect, it } from "vitest";
import {
  joinModelCardHeaders,
  sessionMetadataHeaderValues,
  splitModelCardHeaders,
  validateModelCardHeaders,
} from "@open-managed-agents/model-cards-store";
import { createInMemoryModelCardService } from "@open-managed-agents/model-cards-store/test-fakes";
import { resolveWorkspaceModelCredentials } from "@open-managed-agents/model-cards-store";

describe("model card Session metadata headers", () => {
  it("splits templates from literal headers, and joins them back for the API", () => {
    const stored = { "X-Static": "1", "X-OMA-Multica-Task-Id": "{{ session.metadata.multica_task_id }}", "x-api-version": "{{not a template" };
    const split = splitModelCardHeaders(stored);
    expect(split).toEqual({
      literal: { "X-Static": "1", "x-api-version": "{{not a template" },
      fromSessionMetadata: { "x-oma-multica-task-id": "multica_task_id" },
    });
    expect(joinModelCardHeaders(split.literal, split.fromSessionMetadata)).toEqual({
      "X-Static": "1", "x-api-version": "{{not a template", "x-oma-multica-task-id": "{{session.metadata.multica_task_id}}",
    });
    // A template on a header the proxy does not strip from callers is never sent.
    expect(splitModelCardHeaders({ "x-task": "{{session.metadata.t}}" })).toEqual({ literal: null, fromSessionMetadata: null });
    expect(splitModelCardHeaders(null)).toEqual({ literal: null, fromSessionMetadata: null });
  });

  it("refuses templates the proxy would not send as meant", () => {
    expect(() => validateModelCardHeaders({ "x-oma-task": "{{session.metadata.task_id}}", "x-static": "1" })).not.toThrow();
    expect(() => validateModelCardHeaders(null)).not.toThrow();
    expect(() => validateModelCardHeaders({ "x-task": "{{session.metadata.task_id}}" })).toThrow("x-oma-*");
    expect(() => validateModelCardHeaders({ "x-oma-task": "task-{{session.metadata.task_id}}" })).toThrow("whole value");
    expect(() => validateModelCardHeaders({ "x-oma-task": "{{session.title}}" })).toThrow("whole value");
    expect(() => validateModelCardHeaders("x" as never)).toThrow("object");
    expect(() => validateModelCardHeaders({ "x-oma-task": 3 } as never)).toThrow("string");
    // One header, two spellings: which value goes out would be up to a merge.
    expect(() => validateModelCardHeaders({ "X-Oma-Task": "literal", "x-oma-task": "{{session.metadata.task_id}}" })).toThrow("the same header");
    expect(() => validateModelCardHeaders({ "x-extra": "1", "X-EXTRA": "2" })).toThrow("the same header");
  });

  it("fills values only from sendable Session metadata strings", () => {
    const map = { "x-oma-task": "task", "x-oma-other": "other", "x-oma-long": "long", "x-oma-crlf": "crlf", "x-not-oma": "task" };
    expect(sessionMetadataHeaderValues(map, { task: "t-1", other: 5, long: "x".repeat(1025), crlf: "a\r\nb" })).toEqual({ "x-oma-task": "t-1" });
    expect(sessionMetadataHeaderValues(null, { task: "t" })).toEqual({});
    expect(sessionMetadataHeaderValues(map, null)).toEqual({});
  });

  it("keeps templates out of the card's custom headers for every other reader", async () => {
    const { service } = createInMemoryModelCardService();
    await service.create({ tenantId: "ws", modelId: "m", provider: "anthropic", apiKey: "key-01" + "23456789",
      customHeaders: { "x-static": "1", "x-oma-task": "{{session.metadata.task_id}}" } });
    const row = await service.findByModelId({ tenantId: "ws", modelId: "m" });
    expect(row?.custom_headers).toEqual({ "x-static": "1" });
    expect(row?.session_metadata_headers).toEqual({ "x-oma-task": "task_id" });
    const creds = await resolveWorkspaceModelCredentials(service, "ws", "m");
    expect(creds.customHeaders).toEqual({ "x-static": "1" });
    expect(creds.sessionMetadataHeaders).toEqual({ "x-oma-task": "task_id" });
  });
});
