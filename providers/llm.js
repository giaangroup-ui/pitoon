// LLM adapter: kịch bản, phân cảnh, duyệt nội dung trẻ em. Không có fallback im lặng — lỗi luôn được ném ra.
import { callUpstream, gateModel, makeResult, estimateCost, timer, ProviderError } from "./common.js";

export function stageModel(ctx, stage) {
  return ctx.registry.profiles?.[ctx.profile]?.stages?.[stage]?.primary || null;
}

export function buildGeminiRequest({ system, user, json = true, temperature = 0.8, maxTokens = 16000 }) {
  return {
    systemInstruction: system ? { parts: [{ text: system }] } : undefined,
    contents: [{ role: "user", parts: [{ text: user }] }],
    generationConfig: { temperature, maxOutputTokens: maxTokens, ...(json ? { responseMimeType: "application/json" } : {}) },
  };
}

export async function generateText(ctx, { system, user, json = true, model, temperature, seed } = {}) {
  model = model || stageModel(ctx, "llm");
  const m = gateModel(ctx, model, "llm");
  const t = timer();
  const body = buildGeminiRequest({ system, user, json, temperature });
  const meta = { provider: m.provider, model, seed: seed ?? null, license: m.license, profile: ctx.profile, cost_usd: estimateCost(m, { episodes: 1 }) };
  if (ctx.dryRun) return makeResult({ text: null, meta: { ...meta, dry_run: true, request: { endpoint: m.endpoint, body } } });
  if (m.provider !== "gemini") throw new ProviderError(`LLM provider ${m.provider} chưa được nối`, { code: "NOT_WIRED" });
  const j = await callUpstream(ctx, { provider: "gemini", path: m.endpoint, body });
  const text = (j.candidates?.[0]?.content?.parts || []).map((p) => p.text || "").join("");
  if (!text) {
    const why = j.promptFeedback?.blockReason || j.candidates?.[0]?.finishReason || "không có nội dung";
    throw new ProviderError(`Gemini không trả kịch bản (${why}). Kiểm tra key / kết nối rồi thử lại.`, { provider: "gemini", code: "EMPTY" });
  }
  return makeResult({ text, meta: { ...meta, duration_ms: t() } });
}
