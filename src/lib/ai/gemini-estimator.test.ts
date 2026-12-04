import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  GeminiError,
  estimateWithGemini,
  isRetryableGeminiFailure,
  modelChain,
} from "./gemini-estimator";

const KOSKSI = {
  name: "Couscous with lamb",
  quantity_g: 400,
  calories: 620,
  protein_g: 32,
  carbs_g: 80,
  fat_g: 18,
  confidence: 0.8,
};

function answer(items: unknown[]): Response {
  return new Response(
    JSON.stringify({
      status: "completed",
      steps: [{ type: "model_output", content: [{ type: "text", text: JSON.stringify({ items }) }] }],
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

function refusal(status: number, message: string): Response {
  return new Response(JSON.stringify({ error: { code: status, message } }), { status });
}

/** The model each fetch call asked for, in order. */
function modelsAsked(fetchMock: ReturnType<typeof vi.fn>): string[] {
  return fetchMock.mock.calls.map(([, init]) => JSON.parse((init as RequestInit).body as string).model);
}

describe("modelChain", () => {
  it("tries GEMINI_MODEL first, then the lighter models", () => {
    expect(modelChain({ GEMINI_MODEL: "gemini-3.5-flash" })).toEqual([
      "gemini-3.5-flash",
      "gemini-3.5-flash-lite",
      "gemini-3.1-flash-lite",
    ]);
  });

  it("defaults the main model and never asks the same model twice", () => {
    expect(modelChain({})[0]).toBe("gemini-3.6-flash");
    expect(modelChain({ GEMINI_MODEL: "gemini-3.5-flash-lite" })).toEqual([
      "gemini-3.5-flash-lite",
      "gemini-3.1-flash-lite",
    ]);
  });

  it("takes its own fallback list, and an empty one turns fallbacks off", () => {
    expect(modelChain({ GEMINI_MODEL: "a", GEMINI_FALLBACK_MODELS: " b , c ," })).toEqual(["a", "b", "c"]);
    expect(modelChain({ GEMINI_MODEL: "a", GEMINI_FALLBACK_MODELS: "" })).toEqual(["a"]);
  });
});

describe("isRetryableGeminiFailure", () => {
  it("moves on when one model is busy, gone, slow or garbled", () => {
    for (const status of [404, 408, 429, 500, 503, 504]) {
      expect(isRetryableGeminiFailure(new GeminiError("x", status))).toBe(true);
    }
    expect(isRetryableGeminiFailure(new GeminiError("empty answer"))).toBe(true);
    expect(isRetryableGeminiFailure(new SyntaxError("bad JSON"))).toBe(true);
    expect(isRetryableGeminiFailure(new TypeError("fetch failed"))).toBe(true);
    expect(isRetryableGeminiFailure(new DOMException("slow", "TimeoutError"))).toBe(true);
  });

  it("stops when every model would fail the same way", () => {
    for (const status of [400, 401, 403]) {
      expect(isRetryableGeminiFailure(new GeminiError("x", status))).toBe(false);
    }
    expect(isRetryableGeminiFailure(new Error("Gemini detected no items."))).toBe(false);
  });
});

describe("estimateWithGemini", () => {
  const fetchMock = vi.fn();
  const saved = { ...process.env };

  beforeEach(() => {
    process.env.GEMINI_API_KEY = "test-key";
    process.env.GEMINI_MODEL = "gemini-3.5-flash";
    delete process.env.GEMINI_FALLBACK_MODELS;
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    process.env = { ...saved };
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("answers from a lighter model when the main one is overloaded", async () => {
    fetchMock
      .mockResolvedValueOnce(refusal(503, "This model is currently experiencing high demand."))
      .mockResolvedValueOnce(answer([KOSKSI]));

    const estimate = await estimateWithGemini({ description: "kosksi" });

    expect(estimate.provider).toBe("gemini");
    expect(estimate.simulated).toBe(false);
    expect(estimate.items[0]).toMatchObject({ name: "Couscous with lamb", calories: 620 });
    expect(modelsAsked(fetchMock)).toEqual(["gemini-3.5-flash", "gemini-3.5-flash-lite"]);
  });

  it("gives up after the last model and reports its error", async () => {
    fetchMock.mockImplementation(async () => refusal(503, "high demand"));

    await expect(estimateWithGemini({ description: "kosksi" })).rejects.toMatchObject({ status: 503 });
    expect(modelsAsked(fetchMock)).toEqual([
      "gemini-3.5-flash",
      "gemini-3.5-flash-lite",
      "gemini-3.1-flash-lite",
    ]);
  });

  it("does not try other models when the bill is unpaid", async () => {
    fetchMock.mockResolvedValue(refusal(403, "Your billing account has an outstanding balance."));

    await expect(estimateWithGemini({ description: "kosksi" })).rejects.toMatchObject({ status: 403 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not ask again when the model saw no food", async () => {
    fetchMock.mockResolvedValue(answer([]));

    await expect(estimateWithGemini({ description: "a shoe" })).rejects.toThrow("no items");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
