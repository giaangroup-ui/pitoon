// Video adapter: video 3D chuyển động thật (image-to-video / reference-to-video), có/không native audio.
// Kiểm duyệt Pha 1: primary pro-api = Grok 1.5 Lite ($0,03/s + $0,01/ảnh); r2v gửi reference_image_urls + thẻ <IMAGE_i>;
// luôn gửi generate_audio tường minh; KHÔNG gửi seed (ngoài schema Grok).
import { falQueue, gateModel, makeResult, estimateCost, timer, fetchBlob, blobToDataUrl, ProviderError } from "./common.js";

const toUrl = async (x) => (x == null ? null : typeof x === "string" ? x : (typeof Blob !== "undefined" && x instanceof Blob) ? await blobToDataUrl(x) : x.url);
export const isRefToVideo = (model) => /reference-to-video/.test(String(model || ""));
const MAX_REFS = 7;

/**
 * Bảo đảm prompt reference-to-video nhắc đủ thẻ <IMAGE_0>…<IMAGE_{n-1}> theo thứ tự ảnh ref.
 * refNames: tên nhân vật tương ứng từng ảnh (vd ["Thảo Nguyên","Thảo My"]). Thẻ nào thiếu → thêm dòng "Reference images: <IMAGE_0> = …".
 */
export function ensureImageTags(prompt, n, refNames = []) {
  let p = String(prompt || "");
  if (n < 1) return p;
  if (n > MAX_REFS) throw new ProviderError(`reference-to-video tối đa ${MAX_REFS} ảnh ref (đang có ${n})`, { code: "TOO_MANY_REFS" });
  const missing = [];
  for (let i = 0; i < n; i++) if (!p.includes(`<IMAGE_${i}>`)) missing.push(i);
  if (missing.length) p += `\nReference images: ${missing.map((i) => `<IMAGE_${i}> = ${refNames[i] || `reference ${i + 1}`}`).join("; ")}.`;
  const extra = [...p.matchAll(/<IMAGE_(\d+)>/g)].map((x) => +x[1]).filter((i) => i >= n);
  if (extra.length) throw new ProviderError(`Prompt nhắc <IMAGE_${extra[0]}> nhưng chỉ có ${n} ảnh ref`, { code: "BAD_IMAGE_TAG" });
  return p;
}

/** opts: { image, refImages, refNames, prompt, duration=6, model, nativeAudio=false, dialogue, resolution="720p" } */
export function buildVideoInput(m, model, opts, urls = {}) {
  const dur = Math.max(1, Math.round(opts.duration || 6));
  let prompt = opts.prompt || "";
  const native = !!opts.nativeAudio;
  if (native && opts.dialogue) prompt += `\nThe character speaks in natural Vietnamese, clear child voice, mouth synced: "${opts.dialogue}"`;
  if (!native) prompt += "\nNo speech.";
  // P2: generate_audio luôn tường minh; không gửi seed cho Grok (registry params.seed=false).
  const base = { prompt, duration: dur, resolution: opts.resolution || m.resolution || "720p", generate_audio: native };
  if (m.params?.seed !== false && opts.seed != null) base.seed = opts.seed;
  if (isRefToVideo(model)) {
    const refs = (urls.refs || []).slice(0, MAX_REFS);
    return { ...base, prompt: ensureImageTags(prompt, refs.length, opts.refNames), reference_image_urls: refs };
  }
  return { ...base, image_url: urls.image || null };
}

export async function generateVideo(ctx, opts = {}) {
  const stage = ctx.registry.profiles?.[ctx.profile]?.stages?.video || {};
  const model = opts.model || stage.primary;
  const m = gateModel(ctx, model, m0kind(ctx, model));
  const t = timer();
  const dur = Math.max(1, Math.round(opts.duration || 6));
  const r2v = isRefToVideo(model);
  const nImg = r2v ? (opts.refImages || []).length : 1;
  const res = opts.resolution || m.resolution || "720p";
  const meta = { provider: m.provider, model, seed: null, license: m.license, profile: ctx.profile, cost_usd: estimateCost(m, { seconds: dur, inputImages: nImg, resolution: res }), native_audio: !!opts.nativeAudio, generate_audio: !!opts.nativeAudio, seconds: dur, resolution: res };
  if (m.kind === "motion" || m.provider === "local") return makeResult({ meta: { ...meta, cost_usd: 0, local_render: "parallax-2.5d" } });
  if (m.provider === "hf-zerogpu") throw new ProviderError(`${m.label}: shot cao trào ZeroGPU nối ở Pha 4 (đăng nhập Hugging Face của người dùng).`, { code: "NOT_WIRED" });
  if (m.provider !== "fal" || !m.endpoint) throw new ProviderError(`${m.label}: endpoint chưa xác minh — chỉ bật sau Pilot.`, { code: "NOT_VERIFIED" });
  if (r2v) {
    const n = (opts.refImages || []).length; const [lo, hi] = m.refs || [1, MAX_REFS];
    if (n < lo || n > Math.min(hi, MAX_REFS)) throw new ProviderError(`reference-to-video cần ${lo}–${Math.min(hi, MAX_REFS)} ảnh ref (đang có ${n})`, { code: "NEED_REFS" });
  } else if (!opts.image) throw new ProviderError("image-to-video cần khung hình đầu (tạo khung hình ở bước Phân cảnh)", { code: "NEED_IMAGE" });
  const urls = ctx.dryRun ? { image: opts.image ? "<keyframe>" : null, refs: (opts.refImages || []).map((_, i) => `<ref_${i}>`) }
    : { image: await toUrl(opts.image), refs: await Promise.all((opts.refImages || []).map(toUrl)) };
  const input = buildVideoInput(m, model, opts, urls);
  if (ctx.dryRun) return makeResult({ meta: { ...meta, dry_run: true, estimated_latency_sec: m.estimated_latency_sec || null, request: { endpoint: m.endpoint, input } } });
  const r = await falQueue(ctx, m.endpoint, input, { timeoutSec: Math.max(600, (m.estimated_latency_sec || 120) * 3), onStatus: opts.onStatus, onSubmit: opts.onSubmit });
  const url = r.output?.video?.url || r.output?.video_url;
  if (!url) throw new ProviderError("fal.ai: không có video trả về", { provider: "fal" });
  const blob = opts.download === false ? null : await fetchBlob(ctx, url);
  return makeResult({ blob, url, meta: { ...meta, request_id: r.request_id, duration_ms: t(), width: r.output?.video?.width ?? null, height: r.output?.video?.height ?? null } });
}
function m0kind(ctx, model) { return ctx.registry.models?.[model]?.kind === "motion" ? "motion" : "video"; }
