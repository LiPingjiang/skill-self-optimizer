import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  createSubagentInvoker,
  createLlmInvoker,
  extractAssistantText,
  type SubagentApi,
} from "./invoker.js";

function createMockSubagent(
  overrides?: Partial<SubagentApi>,
): SubagentApi {
  return {
    run: vi.fn().mockResolvedValue({ runId: "run-1" }),
    waitForRun: vi.fn().mockResolvedValue({ status: "ok" }),
    getSessionMessages: vi.fn().mockResolvedValue({
      messages: [
        { role: "user", content: "test prompt" },
        { role: "assistant", content: "optimized result" },
      ],
    }),
    deleteSession: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

function createMockLogger() {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
}

describe("extractAssistantText", () => {
  it("extracts text from string content", () => {
    const messages = [
      { role: "user", content: "hello" },
      { role: "assistant", content: "world" },
    ];
    expect(extractAssistantText(messages)).toBe("world");
  });

  it("extracts text from array content blocks", () => {
    const messages = [
      { role: "assistant", content: [{ type: "text", text: "block one" }, { type: "text", text: "block two" }] },
    ];
    expect(extractAssistantText(messages)).toBe("block one\nblock two");
  });

  it("returns last assistant message", () => {
    const messages = [
      { role: "assistant", content: "first" },
      { role: "user", content: "question" },
      { role: "assistant", content: "second" },
    ];
    expect(extractAssistantText(messages)).toBe("second");
  });

  it("returns undefined for no assistant messages", () => {
    const messages = [{ role: "user", content: "hello" }];
    expect(extractAssistantText(messages)).toBeUndefined();
  });

  it("returns undefined for empty messages", () => {
    expect(extractAssistantText([])).toBeUndefined();
  });

  it("handles mixed string and object content blocks", () => {
    const messages = [
      { role: "assistant", content: ["plain text", { type: "text", text: "structured" }] },
    ];
    expect(extractAssistantText(messages)).toBe("plain text\nstructured");
  });

  it("skips non-text content blocks", () => {
    const messages = [
      { role: "assistant", content: [{ type: "image", url: "..." }, { type: "text", text: "only text" }] },
    ];
    expect(extractAssistantText(messages)).toBe("only text");
  });
});

describe("createSubagentInvoker", () => {
  let mockSubagent: SubagentApi;
  let logger: ReturnType<typeof createMockLogger>;

  beforeEach(() => {
    mockSubagent = createMockSubagent();
    logger = createMockLogger();
  });

  it("runs a subagent session, waits, extracts text, and cleans up", async () => {
    const invoke = createSubagentInvoker(mockSubagent, undefined, logger);
    const result = await invoke("test prompt");

    expect(result).toBe("optimized result");
    expect(mockSubagent.run).toHaveBeenCalledOnce();
    expect(mockSubagent.waitForRun).toHaveBeenCalledWith({
      runId: "run-1",
      timeoutMs: 120_000,
    });
    expect(mockSubagent.getSessionMessages).toHaveBeenCalledOnce();
    expect(mockSubagent.deleteSession).toHaveBeenCalledOnce();
  });

  it("passes provider and model config to subagent.run", async () => {
    const invoke = createSubagentInvoker(
      mockSubagent,
      { provider: "anthropic", model: "sonnet-4.6" },
      logger,
    );
    await invoke("test");

    const runCall = vi.mocked(mockSubagent.run).mock.calls[0]![0];
    expect(runCall.provider).toBe("anthropic");
    expect(runCall.model).toBe("sonnet-4.6");
  });

  it("throws when subagent fails", async () => {
    mockSubagent = createMockSubagent({
      waitForRun: vi.fn().mockResolvedValue({ status: "error", error: "model error" }),
    });
    const invoke = createSubagentInvoker(mockSubagent, undefined, logger);

    await expect(invoke("test")).rejects.toThrow("LLM invocation failed: model error");
    // Should still clean up.
    expect(mockSubagent.deleteSession).toHaveBeenCalledOnce();
  });

  it("throws when no assistant text is returned", async () => {
    mockSubagent = createMockSubagent({
      getSessionMessages: vi.fn().mockResolvedValue({
        messages: [{ role: "user", content: "hello" }],
      }),
    });
    const invoke = createSubagentInvoker(mockSubagent, undefined, logger);

    await expect(invoke("test")).rejects.toThrow("LLM invocation returned empty response");
  });

  it("cleans up even when extraction fails", async () => {
    mockSubagent = createMockSubagent({
      getSessionMessages: vi.fn().mockRejectedValue(new Error("fetch failed")),
    });
    const invoke = createSubagentInvoker(mockSubagent, undefined, logger);

    await expect(invoke("test")).rejects.toThrow("fetch failed");
    expect(mockSubagent.deleteSession).toHaveBeenCalledOnce();
  });

  it("does not throw when cleanup itself fails", async () => {
    mockSubagent = createMockSubagent({
      deleteSession: vi.fn().mockRejectedValue(new Error("cleanup boom")),
    });
    const invoke = createSubagentInvoker(mockSubagent, undefined, logger);

    // Should still succeed despite cleanup failure.
    const result = await invoke("test");
    expect(result).toBe("optimized result");
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("session cleanup failed"),
    );
  });
});

describe("createLlmInvoker", () => {
  it("prefers subagent when available", async () => {
    const mockSubagent = createMockSubagent();
    const invoke = createLlmInvoker({ subagent: mockSubagent });
    const result = await invoke("test");

    expect(result).toBe("optimized result");
    expect(mockSubagent.run).toHaveBeenCalledOnce();
  });

  it("falls back to HTTP when subagent fails", async () => {
    const failingSubagent = createMockSubagent({
      run: vi.fn().mockRejectedValue(new Error("subagent unavailable")),
    });
    const logger = createMockLogger();

    // Mock global fetch for the HTTP fallback.
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ response: "http result" }),
    }) as unknown as typeof fetch;

    try {
      const invoke = createLlmInvoker({ subagent: failingSubagent, logger });
      const result = await invoke("test");

      expect(result).toBe("http result");
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("subagent invoke failed"),
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
