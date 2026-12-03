import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  categorizeProviderFailure,
  CLASSIFIER_FAILURE_CATEGORIES,
  ClassifierCandidatesError,
  ClassifierEndpointError,
  classifierFailureOf,
} from "./classifier-failure.ts";

describe("categorizeProviderFailure", () => {
  it("prefers a structured HTTP status over the message", () => {
    const cases = [
      [401, "anything", "auth", "4xx"],
      [403, "anything", "auth", "4xx"],
      [429, "anything", "rate_limited", "4xx"],
      [408, "anything", "transport_timeout", "4xx"],
      [400, "Invalid request body", "client_error", "4xx"],
      [404, "The model `gpt-5.6-terra` does not exist or you do not have access to it.", "model_unsupported", "4xx"],
      [500, "anything", "server_error", "5xx"],
      [503, "anything", "server_error", "5xx"],
    ];
    for (const [status, message, category, httpStatusClass] of cases) {
      assert.deepEqual(categorizeProviderFailure({ status, message }), { category, httpStatusClass }, `${status}`);
    }
  });

  it("ignores a non-error response status and falls back to the message", () => {
    // A stream can fail after a 200 response; the status says nothing about the failure.
    assert.deepEqual(categorizeProviderFailure({ status: 200, message: "Codex response failed" }), {
      category: "unknown",
    });
  });

  it("maps the provider error strings pi-ai produces", () => {
    const cases = [
      // openai SDK raw message and formatProviderError prefixes.
      ["429 Too Many Requests", "rate_limited", "4xx"],
      ["403 status code (no body)", "auth", "4xx"],
      ['400: {"error":{"message":"Unsupported parameter: tool_choice"}}', "client_error", "4xx"],
      ["Anthropic API error (529): overloaded", "server_error", "5xx"],
      // openai-codex-responses.
      ["You have hit your ChatGPT usage limit (plus plan). Try again in ~12 min.", "rate_limited"],
      ["Codex SSE response headers timed out after 30000ms", "transport_timeout"],
      ["No API key for provider: openai-codex", "auth"],
      ["Failed to extract accountId from token", "auth"],
      [
        "Codex error: The 'gpt-5.6-terra' model is not supported when using Codex with a ChatGPT account.",
        "model_unsupported",
      ],
      ["WebSocket stream closed before response.completed", "unknown"],
      ["Request was aborted", "aborted"],
      // bedrock-converse-stream prefixes.
      ["Throttling error: Too many tokens, please wait before trying again.", "rate_limited"],
      ["Service unavailable: try again later", "server_error"],
      ["Internal server error: boom", "server_error"],
      ["Validation error: The provided request is not valid", "client_error"],
      ["AccessDeniedException: You don't have access to the model with the specified model ID.", "auth"],
    ];
    for (const [message, category, httpStatusClass] of cases) {
      assert.deepEqual(
        categorizeProviderFailure({ message }),
        { category, ...(httpStatusClass ? { httpStatusClass } : {}) },
        message,
      );
    }
  });

  it("does not trust a status number that appears later in the body", () => {
    const failure = categorizeProviderFailure({ message: "Input of 400 tokens exceeds the 512 limit" });
    assert.equal(failure.httpStatusClass, undefined);
  });

  it("only ever returns a category from the closed set", () => {
    for (const message of ["", "???", "prompt text credential=secret", "x".repeat(10_000)]) {
      assert.ok(CLASSIFIER_FAILURE_CATEGORIES.includes(categorizeProviderFailure({ message }).category));
    }
  });
});

describe("classifierFailureOf", () => {
  it("reads SDK status fields from thrown provider errors", () => {
    const openai = Object.assign(new Error("Rate limited"), { status: 429 });
    const mistral = Object.assign(new Error("Nope"), { statusCode: 401 });
    const bedrock = Object.assign(new Error("Denied"), { $metadata: { httpStatusCode: 503 } });
    assert.deepEqual(classifierFailureOf(openai), { category: "rate_limited", httpStatusClass: "4xx" });
    assert.deepEqual(classifierFailureOf(mistral), { category: "auth", httpStatusClass: "4xx" });
    assert.deepEqual(classifierFailureOf(bedrock), { category: "server_error", httpStatusClass: "5xx" });
  });

  it("keeps a category decided where the failure happened", () => {
    const error = new ClassifierEndpointError("429 but the call never forced a tool", { category: "unsupported_api" });
    assert.deepEqual(classifierFailureOf(error), { category: "unsupported_api" });
  });

  it("names cancellation and timeout errors", () => {
    const abort = Object.assign(new Error("x"), { name: "AbortError" });
    const timeout = Object.assign(new Error("x"), { name: "TimeoutError" });
    assert.deepEqual(classifierFailureOf(abort), { category: "aborted" });
    assert.deepEqual(classifierFailureOf(timeout), { category: "transport_timeout" });
  });

  it("summarizes an exhausted candidate list by its last failure", () => {
    assert.deepEqual(classifierFailureOf(new ClassifierCandidatesError("none", [])), { category: "no_endpoint" });
    const error = new ClassifierCandidatesError("all failed", [
      { provider: "amazon-bedrock", modelId: "openai.gpt-5.6-terra", outcome: "failure", category: "unsupported_api" },
      {
        provider: "openai-codex",
        modelId: "gpt-5.6-terra",
        outcome: "failure",
        category: "client_error",
        httpStatusClass: "4xx",
      },
    ]);
    assert.deepEqual(classifierFailureOf(error), { category: "client_error", httpStatusClass: "4xx" });
  });

  it("handles non-Error throws", () => {
    assert.deepEqual(classifierFailureOf("429 Too Many Requests"), {
      category: "rate_limited",
      httpStatusClass: "4xx",
    });
    assert.deepEqual(classifierFailureOf(undefined), { category: "unknown" });
  });
});
