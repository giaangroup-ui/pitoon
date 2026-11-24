// LipSync adapter: Kling LipSync audio-to-video qua hàng đợi queue.fal.run (~12 phút/clip, timeout ~16 phút).
import { falQueue, gateModel, makeResult, estimateCost, timer, fetchBlob, blobToDataUrl, ProviderError } from "./common.js";

const toUrl = async (x) => (x == null ? null : typeof x === "string" ? x : (typeof Blob !== "undefined" && x instanceof Blob) ? await blobToDataUrl(x) : x.url);

/** opts: { video, audio, seconds, model, onStatus } */
export async function lipsync(ctx, opts = {}) {
  const stage = ctx.registry.profiles?.[ctx.profile]?.stages?.lipsync || {};
  const model = opts.model || stage.primary;
  if (!model) throw new ProviderError("Cấu hình này không có khâu nhép môi", { code: "NO_STAGE" });
  const m = gateModel(ctx, model, "lipsync");
  const secs = opts.seconds || 5;
  const [lo, hi] = m.clip_len_s || [2, 10];
  if (secs < lo || secs > hi) throw new ProviderError(`Kling LipSync nhận clip ${lo}–${hi}s (shot này ${secs}s) — cắt shot trước khi nhép môi`, { code: "CLIP_LEN" });
  const t = timer();
  const meta = { provider: m.provider, model, seed: null, license: m.license, profile: ctx.profile, cost_usd: estimateCost(m, { seconds: secs }), seconds: secs, estimated_latency_sec: m.estimated_latency_sec || null, poll_timeout_sec: m.poll_timeout_sec || 960 };
  if (!m.endpoint) throw new ProviderError(`${m.label}: endpoint chưa xác minh`, { code: "NOT_VERIFIED" });
  const input = ctx.dryRun ? { video_url: "<video>", audio_url: "<audio>" } : { video_url: await toUrl(opts.video), audio_url: await toUrl(opts.audio) };
  if (!ctx.dryRun && (!input.video_url || !input.audio_url)) throw new ProviderError("LipSync cần cả video và file giọng", { code: "MISSING_INPUT" });
  if (ctx.dryRun) return makeResult({ meta: { ...meta, dry_run: true, request: { endpoint: m.endpoint, input, transport: "queue.fal.run submit → status poll" } } });
  const r = await falQueue(ctx, m.endpoint, input, { pollMs: 10000, timeoutSec: m.poll_timeout_sec || 960, onStatus: opts.onStatus });
  const url = r.output?.video?.url;
  if (!url) throw new ProviderError("Kling LipSync: không có video trả về", { provider: "fal" });
  const blob = opts.download === false ? null : await fetchBlob(ctx, url);
  return makeResult({ blob, url, meta: { ...meta, request_id: r.request_id, duration_ms: t(), queue_elapsed_ms: r.elapsed_ms } });
}
