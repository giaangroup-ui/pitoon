// Video adapter: video 3D chuyển động thật (image-to-video / reference-to-video), có/không native audio.
import { falQueue, gateModel, makeResult, estimateCost, timer, fetchBlob, blobToDataUrl, ProviderError } from "./common.js";

const toUrl = async (x) => (x == null ? null : typeof x === "string" ? x : (typeof Blob !== "undefined" && x instanceof Blob) ? await blobToDataUrl(x) : x.url);

/** opts: { image, refImages, prompt, duration=6, model, nativeAudio=false, dialogue, resolution="720p", seed } */
export function buildVideoInput(m, model, opts, urls = {}) {
  const dur = Math.max(1, Math.round(opts.duration || 6));
  let prompt = opts.prompt || "";
  if (opts.nativeAudio && opts.dialogue) prompt += `\nThe character speaks in natural Vietnamese, clear child voice, mouth synced: "${opts.dialogue}"`;
  if (!opts.nativeAudio) prompt += "\nNo speech.";
  const base = { prompt, duration: dur, resolution: opts.resolution || m.resolution || "720p", ...(opts.seed != null ? { seed: opts.seed } : {}) };
  if (/reference-to-video/.test(model)) return { ...base, image_urls: urls.refs || [] };
  return { ...base, image_url: urls.image || null };
}

export async function generateVideo(ctx, opts = {}) {
  const stage = ctx.registry.profiles?.[ctx.profile]?.stages?.video || {};
  const model = opts.model || stage.primary;
  const m = gateModel(ctx, model, m0kind(ctx, model));
  const t = timer();
  const dur = Math.max(1, Math.round(opts.duration || 6));
  const nImg = /reference-to-video/.test(model) ? (opts.refImages || []).length : 1;
  const meta = { provider: m.provider, model, seed: opts.seed ?? null, license: m.license, profile: ctx.profile, cost_usd: estimateCost(m, { seconds: dur, inputImages: nImg }), native_audio: !!opts.nativeAudio, seconds: dur };
  if (m.kind === "motion" || m.provider === "local") return makeResult({ meta: { ...meta, cost_usd: 0, local_render: "parallax-2.5d" } });
  if (m.provider === "hf-zerogpu") throw new ProviderError(`${m.label}: shot cao trào ZeroGPU nối ở Pha 4 (đăng nhập Hugging Face của người dùng).`, { code: "NOT_WIRED" });
  if (m.provider !== "fal" || !m.endpoint) throw new ProviderError(`${m.label}: endpoint chưa xác minh — chỉ bật sau Pilot.`, { code: "NOT_VERIFIED" });
  if (/reference-to-video/.test(model)) {
    const n = (opts.refImages || []).length; const [lo, hi] = m.refs || [1, 7];
    if (n < lo || n > hi) throw new ProviderError(`reference-to-video cần ${lo}–${hi} ảnh ref (đang có ${n})`, { code: "NEED_REFS" });
  } else if (!opts.image) throw new ProviderError("image-to-video cần khung hình đầu (tạo khung hình ở bước Phân cảnh)", { code: "NEED_IMAGE" });
  const urls = ctx.dryRun ? { image: opts.image ? "<keyframe>" : null, refs: (opts.refImages || []).map(() => "<ref>") }
    : { image: await toUrl(opts.image), refs: await Promise.all((opts.refImages || []).map(toUrl)) };
  const input = buildVideoInput(m, model, opts, urls);
  if (ctx.dryRun) return makeResult({ meta: { ...meta, dry_run: true, estimated_latency_sec: m.estimated_latency_sec || null, request: { endpoint: m.endpoint, input } } });
  const r = await falQueue(ctx, m.endpoint, input, { timeoutSec: Math.max(600, (m.estimated_latency_sec || 120) * 3), onStatus: opts.onStatus });
  const url = r.output?.video?.url || r.output?.video_url;
  if (!url) throw new ProviderError("fal.ai: không có video trả về", { provider: "fal" });
  const blob = opts.download === false ? null : await fetchBlob(ctx, url);
  return makeResult({ blob, url, meta: { ...meta, request_id: r.request_id, duration_ms: t() } });
}
function m0kind(ctx, model) { return ctx.registry.models?.[model]?.kind === "motion" ? "motion" : "video"; }
