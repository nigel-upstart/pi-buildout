import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function codexFast(pi: ExtensionAPI): void {
  pi.on("before_provider_request", ({ payload }, ctx) => {
    const model = ctx.model;
    if (model?.provider !== "openai-codex") return;
    if (!payload || typeof payload !== "object" || !("model" in payload) || payload.model !== model.id) return;

    return { ...payload, service_tier: "priority" };
  });
}
