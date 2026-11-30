import { createAssistantMessageEventStream, getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import type { Api, AssistantMessage, Model, Provider, StreamOptions, TranscriptContext } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { configuredProfile, GEMINI_APP, GeminiWebError, loadCatalog, PROVIDER_ID } from "./profile.ts";
import { generate } from "./web.ts";

const MAX_PROMPT_BYTES = 64_000;
const COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

export function buildPrompt(context: TranscriptContext): string {
  const system = getCurrentSystemPrompt(context.messages).trim();
  const history = context.messages.flatMap((message) => {
    if (message.role === "system") return [];
    if (message.role === "toolResult")
      throw new GeminiWebError("Gemini Web is text-only. Start a new Pi session to discard tool history.");
    if (message.role === "assistant" && (message.stopReason === "error" || message.stopReason === "aborted")) return [];
    const texts =
      typeof message.content === "string"
        ? [message.content]
        : message.content.flatMap((block) => {
            if (block.type === "thinking") return [];
            if (block.type !== "text")
              throw new GeminiWebError("Gemini Web cannot send images or tool calls. Start a text-only Pi session.");
            return [block.text];
          });
    return [{ role: message.role, text: texts.join("\n") }];
  });
  const latest = history.at(-1);
  if (latest?.role !== "user" || !latest.text.trim())
    throw new GeminiWebError("Gemini Web needs a nonempty user message.");
  if (!system && history.length === 1) return latest.text;
  return `Continue the following conversation. Reply to its final user message.\n${JSON.stringify({ system, history })}`;
}

function validatePrompt(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw new GeminiWebError("Gemini Web payload must be nonempty text.");
  if (Buffer.byteLength(value) > MAX_PROMPT_BYTES)
    throw new GeminiWebError("Gemini Web prompt exceeds the 64 kB adapter limit; start a shorter session.");
  return value;
}

export function createProvider({ profile = configuredProfile(), send = generate } = {}): Provider {
  const models = loadCatalog(profile).map(({ id, label }): Model<Api> => ({
    id,
    name: `Gemini Web: ${label}`,
    api: PROVIDER_ID,
    provider: PROVIDER_ID,
    baseUrl: GEMINI_APP,
    reasoning: false,
    input: ["text"],
    cost: COST,
    // Local budgeting estimates, not Gemini Web limits.
    contextWindow: 16_000,
    maxTokens: 4_000,
  }));

  function stream(model: Model<Api>, context: TranscriptContext, options?: StreamOptions) {
    const events = createAssistantMessageEventStream();
    const output: AssistantMessage = {
      role: "assistant",
      content: [],
      provider: PROVIDER_ID,
      api: PROVIDER_ID,
      model: model.id,
      usage: { ...COST, input: 0, output: 0, totalTokens: 0, cost: { ...COST, total: 0 } },
      stopReason: "pending",
      timestamp: Date.now(),
    };
    void (async () => {
      try {
        options?.signal?.throwIfAborted();
        if (process.env.PI_GEMINI_WEB_ALLOW_SAVED_CHATS !== "1") {
          throw new GeminiWebError(
            "Gemini Web may save the full Pi transcript in Google chat history. Set PI_GEMINI_WEB_ALLOW_SAVED_CHATS=1 to opt in.",
          );
        }
        if (!models.some(({ id }) => id === model.id))
          throw new GeminiWebError("Unknown Gemini Web mode. Refresh the catalog and reload Pi.");
        const prompt = buildPrompt(context);
        const replacement = await options?.onPayload?.(prompt, model);
        const payload = validatePrompt(replacement === undefined ? prompt : replacement);
        const text = await send(
          profile,
          model.id,
          payload,
          () => {
            events.push({ type: "start", partial: output });
          },
          options?.signal,
        );
        options?.signal?.throwIfAborted();
        output.content.push({ type: "text", text: "" });
        events.push({ type: "text_start", contentIndex: 0, partial: output });
        output.content[0] = { type: "text", text };
        events.push({ type: "text_delta", contentIndex: 0, delta: text, partial: output });
        events.push({ type: "text_end", contentIndex: 0, content: text, partial: output });
        output.stopReason = "stop";
        events.push({ type: "done", reason: "stop", message: output });
      } catch (error) {
        const aborted = options?.signal?.aborted === true;
        output.stopReason = aborted ? "aborted" : "error";
        output.errorMessage = aborted
          ? "Gemini Web cancelled."
          : error instanceof GeminiWebError
            ? error.message
            : "Gemini Web request failed.";
        events.push({ type: "error", reason: output.stopReason, error: output });
      } finally {
        events.end();
      }
    })();
    return events;
  }

  return {
    id: PROVIDER_ID,
    name: "Gemini Web (browser profile)",
    baseUrl: GEMINI_APP,
    auth: {
      apiKey: {
        name: "Local Gemini browser profile",
        // Availability only. The adapter checks the actual signed-in page on every call.
        resolve: () =>
          Promise.resolve(models.length > 0 ? { auth: {}, source: "Local Gemini browser profile" } : undefined),
      },
    },
    getModels: () => models,
    stream,
    streamSimple: stream,
  };
}

export default function geminiWeb(pi: ExtensionAPI): void {
  pi.registerProvider(createProvider());
}
