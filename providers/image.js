// Image adapter: keyframe 1080p khóa ≥2 ảnh ref + quy tắc vùng an toàn 9:16; bảng nhân vật/bối cảnh.
import { callUpstream, callWorkerRoute, falQueue, gateModel, makeResult, estimateCost, timer, fetchBlob, blobToDataUrl, ProviderError } from "./common.js";
import { stageModel } from "./llm.js";

export const DEFAULT_SAFE_ZONE_RULE = "COMPOSITION RULE: keep every speaking character's full face and hands inside the central vertical 9:16 safe zone; nothing important near the left/right edges.";

export function withSafeZone(prompt, registry, enabled = true) {
  const rule = registry?.framing?.safe_zone_9x16_rule || DEFAULT_SAFE_ZONE_RULE;
  if (!enabled || String(prompt).includes(rule)) return String(prompt);
  return `${prompt}\n${rule}`;
}

async function refToUrl(r) {
  if (!r) return null;
  if (typeof r === "string") return r; // http(s) URL hoặc data URL
  if (typeof Blob !== "undefined" && r instanceof Blob) return await blobToDataUrl(r);
  if (r.url) return r.url;
  throw new ProviderError("Ảnh tham chiếu không hợp lệ", { code: "BAD_REF" });
}

/**
 * opts: { prompt, refImages=[], faceLock=false, safeZone=true, seed, model, width=1920, height=1080, purpose: "keyframe"|"sheet"|"set" }
 */
export async function generateImage(ctx, opts = {}) {
  const { prompt, refImages = [], faceLock = false, seed = null, width = 1920, height = 1080 } = opts;
  const safeZone = opts.safeZone ?? (opts.purpose ? opts.purpose === "keyframe" : true);
  const stage = ctx.registry.profiles?.[ctx.profile]?.stages?.image || {};
  let model = opts.model || stage.primary;
  if (!model) model = stageModel(ctx, "image");
  if (!opts.model && !refImages.length && !faceLock && stage.text_to_image && /\/edit$/.test(ctx.registry.models[model]?.endpoint || "")) model = stage.text_to_image;
  const m = gateModel(ctx, model, "image");
  const minRefs = m.min_refs_face_lock || stage.min_refs_face_lock || 2;
  if (faceLock && refImages.length < minRefs) {
    throw new ProviderError(`Cảnh khóa mặt cần ≥ ${minRefs} ảnh tham chiếu nhân vật (đang có ${refImages.length}). Tạo/tải ảnh nhân vật trước.`, { code: "NEED_REFS" });
  }
  const finalPrompt = withSafeZone(prompt, ctx.registry, safeZone);
  const t = timer();
  const meta = { provider: m.provider, model, seed, license: m.license, profile: ctx.profile, cost_usd: estimateCost(m, { images: 1 }), safe_zone_9x16: !!safeZone, refs: refImages.length };
  if (m.provider === "fal") {
    if (!m.endpoint) throw new ProviderError(`${m.label}: endpoint chưa xác minh — chỉ bật sau Pilot`, { code: "NOT_VERIFIED" });
    if (/\/edit$/.test(m.endpoint) && !refImages.length) throw new ProviderError(`${m.label} cần ít nhất 1 ảnh tham chiếu (tải ảnh nhân vật/bối cảnh lên trước).`, { code: "NEED_REFS" });
    const input = { prompt: finalPrompt, image_urls: ctx.dryRun ? refImages.map((r) => (typeof r === "string" ? r : "<blob>")) : await Promise.all(refImages.slice(0, m.max_refs || 9).map(refToUrl)), image_size: { width, height }, num_images: 1, output_format: "jpeg", ...(seed != null ? { seed } : {}) };
    if (ctx.dryRun) return makeResult({ meta: { ...meta, dry_run: true, request: { endpoint: m.endpoint, input } } });
    const r = await falQueue(ctx, m.endpoint, input, { timeoutSec: 300 });
    const url = r.output?.images?.[0]?.url || r.output?.image?.url;
    if (!url) throw new ProviderError("fal.ai: không có ảnh trả về", { provider: "fal" });
    const blob = await fetchBlob(ctx, url);
    return makeResult({ blob, url, meta: { ...meta, seed: r.output?.seed ?? seed, request_id: r.request_id, duration_ms: t() } });
  }
  if (m.provider === "cf-ai") {
    const body = { model, prompt: finalPrompt, width: Math.min(width, 1344), height: Math.min(height, 768), seed, refs: ctx.dryRun ? refImages.map(() => "<ref ≤512px>") : await Promise.all(refImages.slice(0, 4).map(refToUrl)) };
    if (ctx.dryRun) return makeResult({ meta: { ...meta, dry_run: true, request: { route: "/cf/image", body } } });
    const r = await callWorkerRoute(ctx, "/cf/image", { body, timeoutMs: 180000 });
    const blob = await r.blob();
    return makeResult({ blob, meta: { ...meta, duration_ms: t() } });
  }
  throw new ProviderError(`Nhà cung cấp ảnh ${m.provider} chưa được nối`, { code: "NOT_WIRED" });
}
