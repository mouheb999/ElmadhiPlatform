import {
  ESTIMATE_SCHEMA,
  SYSTEM_PROMPT,
  normalizeItems,
  type MealEstimate,
  type RawEstimatedItem,
} from "@/lib/ai/estimate-shape";

/**
 * Gemini meal estimation, for evaluating it against Claude on real Tunisian
 * meals before committing to a provider.
 *
 * Uses the Interactions API (`/v1beta/interactions`) over plain fetch — the
 * older `models/{id}:generateContent` surface is marked legacy, and the REST
 * call is small enough that an SDK dependency would only add version drift.
 *
 * Billing is enabled on the key's Google Cloud project, so requests bill at
 * the paid tier: submitted content is not used to train Google's models and is
 * not held for human review. That is what makes it safe to send real users'
 * meal photos through here.
 *
 * ⚠️ This property belongs to the PROJECT, not to the code or the key string.
 * A key minted from a project without billing silently reverts to free-tier
 * terms — same API, same responses, different data handling. Never point this
 * at a key whose project you have not confirmed is billed.
 */

const INTERACTIONS_URL = "https://generativelanguage.googleapis.com/v1beta/interactions";

/**
 * Overridable so a bake-off can pin a different Gemini without a redeploy.
 *
 * NOT 2.5: `gemini-2.5-flash` and `-flash-lite` return 404 "no longer
 * available to new users" on both the interactions and generateContent
 * endpoints, even though /v1beta/models still lists them. Verified working on
 * a fresh key: gemini-3.6-flash, gemini-3.5-flash-lite, gemini-3.1-flash-lite,
 * gemini-flash-latest. (gemini-3.5-flash was returning 503 overloaded.)
 *
 * The models tried, in order: `GEMINI_MODEL` first, then the fallbacks.
 *
 * A busy model is the common failure — "This model is currently experiencing
 * high demand" (503), mostly in the Tunis evening, which is the US midday.
 * Each model has its own capacity, so the lighter ones are usually still
 * answering when the main one is not, and a slightly rougher estimate from a
 * real model beats the catalog fallback. Override the list with
 * `GEMINI_FALLBACK_MODELS` (comma-separated; empty to turn fallbacks off).
 */
export function modelChain(
  env: Record<string, string | undefined> = process.env,
): string[] {
  const primary = env.GEMINI_MODEL?.trim() || "gemini-3.6-flash";
  const fallbacks = (env.GEMINI_FALLBACK_MODELS ?? "gemini-3.5-flash-lite,gemini-3.1-flash-lite")
    .split(",")
    .map((model) => model.trim())
    .filter(Boolean);
  return [...new Set([primary, ...fallbacks])];
}

/**
 * The whole estimate has to fit inside the AI page's 60-second `maxDuration`,
 * with the USDA grounding still to run after it. One slow model must not eat
 * the time the next one needs.
 */
const TOTAL_BUDGET_MS = 40_000;
const ATTEMPT_TIMEOUT_MS = 20_000;
/** Not worth starting a model call with less than this left. */
const MIN_ATTEMPT_MS = 4_000;

/** A failed call, with what is needed to decide whether another model can help. */
export class GeminiError extends Error {
  constructor(
    message: string,
    /** HTTP status, when the API answered at all. */
    readonly status?: number,
  ) {
    super(message);
    this.name = "GeminiError";
  }
}

/**
 * Whether the next model in the chain is worth a try.
 *
 * Yes for anything about one model on one moment: busy or rate-limited
 * (429, 5xx), a model id that has gone away (404), a timeout or dropped
 * connection, and an answer that came back empty or unreadable. No for
 * anything about the key or the account — 400, 401, 403 (a revoked key, an
 * unpaid bill) — because every model would fail the same way, and for a photo
 * in which the model found no food.
 */
export function isRetryableGeminiFailure(error: unknown): boolean {
  if (error instanceof GeminiError) {
    if (error.status === undefined) return true; // empty or unreadable answer
    return error.status === 404 || error.status === 408 || error.status === 429 || error.status >= 500;
  }
  if (error instanceof SyntaxError) return true; // the JSON did not parse
  // fetch() rejects with a TypeError on a network failure, and with a
  // DOMException named TimeoutError / AbortError when the signal fires.
  if (error instanceof TypeError) return true;
  const name = (error as { name?: string } | null)?.name;
  return name === "TimeoutError" || name === "AbortError";
}

// Inline bytes cap the whole request at 20MB; the client downscale keeps us
// far below that, and the action already rejects anything over ~3MB.
type InputPart =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mime_type: string };

/**
 * Real REST response shape, confirmed against the live API. Google's docs
 * describe an `output_text` convenience field — that is an SDK-level nicety
 * and is absent over REST. The generated text is inside `steps`, alongside
 * `thought` steps these models also emit.
 */
type InteractionResponse = {
  status?: string;
  output_text?: string;
  steps?: { type?: string; content?: { type?: string; text?: string }[] }[];
  usage?: { total_input_tokens?: number; total_output_tokens?: number };
};

/** Concatenates the text of every model_output step, in order. */
export function readOutputText(body: InteractionResponse): string {
  if (body.output_text) return body.output_text;
  return (body.steps ?? [])
    .filter((step) => step.type === "model_output")
    .flatMap((step) => step.content ?? [])
    .filter((part) => part.type === "text" && typeof part.text === "string")
    .map((part) => part.text as string)
    .join("")
    .trim();
}

export async function estimateWithGemini(input: {
  description: string;
  imageBase64?: string;
  imageMediaType?: "image/jpeg" | "image/png" | "image/webp";
}): Promise<MealEstimate> {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) throw new Error("GEMINI_API_KEY is not set.");

  // The Interactions API has no separately verified system-instruction field,
  // so the persona leads the input as text. Same words as the Claude path —
  // the comparison must isolate the model, not the prompt.
  const parts: InputPart[] = [
    { type: "text", text: SYSTEM_PROMPT },
    { type: "text", text: input.description.trim() || "Estimate the meal in this photo." },
  ];
  if (input.imageBase64 && input.imageMediaType) {
    parts.push({
      type: "image",
      data: input.imageBase64,
      mime_type: input.imageMediaType,
    });
  }

  const deadline = Date.now() + TOTAL_BUDGET_MS;
  const chain = modelChain();
  let lastError: unknown = new GeminiError("No Gemini model was tried.");
  for (const [index, model] of chain.entries()) {
    const remaining = deadline - Date.now();
    if (remaining < MIN_ATTEMPT_MS) break;
    try {
      return await requestEstimate(apiKey, model, parts, Math.min(ATTEMPT_TIMEOUT_MS, remaining));
    } catch (error) {
      lastError = error;
      if (!isRetryableGeminiFailure(error) || index === chain.length - 1) break;
      // A warning, not an error: the next model is about to answer instead.
      console.warn(`[gemini] ${model} failed, trying ${chain[index + 1]}:`, (error as Error)?.message ?? error);
    }
  }
  throw lastError;
}

/** One model, one attempt. */
async function requestEstimate(
  apiKey: string,
  model: string,
  parts: InputPart[],
  timeoutMs: number,
): Promise<MealEstimate> {
  const response = await fetch(INTERACTIONS_URL, {
    method: "POST",
    headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
    // Never cache: a new photo is a new request, and Next does not cache POST.
    cache: "no-store",
    signal: AbortSignal.timeout(timeoutMs),
    body: JSON.stringify({
      model,
      input: parts,
      response_format: {
        type: "text",
        mime_type: "application/json",
        schema: ESTIMATE_SCHEMA,
      },
    }),
  });

  if (!response.ok) {
    // Surface the status so a 429 (free-tier quota) is distinguishable from a
    // 400 (bad model id) in logs, instead of silently becoming a fallback.
    const detail = await response.text().catch(() => "");
    throw new GeminiError(`Gemini HTTP ${response.status} (${model}): ${detail.slice(0, 200)}`, response.status);
  }

  const body = (await response.json()) as InteractionResponse;
  const outputText = readOutputText(body);
  if (!outputText) {
    throw new GeminiError(`Gemini returned no model_output text (${model}, status=${body.status ?? "?"}).`);
  }

  const parsed = JSON.parse(outputText) as { items?: RawEstimatedItem[] };
  const items = normalizeItems(parsed.items);
  // Not a GeminiError: the model answered and saw no food. Another model
  // would most likely agree, so this goes straight to the catalog fallback.
  if (items.length === 0) throw new Error("Gemini detected no items.");

  return { items, simulated: false, provider: "gemini" };
}
