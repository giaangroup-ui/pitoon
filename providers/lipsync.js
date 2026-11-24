// LipSync adapter: Kling LipSync audio-to-video qua hàng đợi queue.fal.run (~12 phút/clip, timeout ~16 phút).
// B8: tiền kiểm tra ràng buộc Kling — video 720–1920 px mỗi cạnh, 2–10s; audio 2–60s, ≤ 5 MB.
// B2: chi phí = Math.ceil(giây/5)×5×$0,014 ($0,07/khối 5s).
import { falQueue, withFalUploadFallback, dataUrlToBlob, gateModel, makeResult, estimateCost, timer, fetchBlob, blobToDataUrl, ProviderError } from "./common.js";

const toUrl = async (x) => (x == null ? null : typeof x === "string" ? x : (typeof Blob !== "undefined" && x instanceof Blob) ? await blobToDataUrl(x) : x.url);

export const KLING_DEFAULT_CONSTRAINTS = { video: { min_side_px: 720, max_side_px: 1920, min_s: 2, max_s: 10 }, audio: { min_s: 2, max_s: 60, max_bytes: 5 * 1024 * 1024, pad_to_s: 2.2 } };

/**
 * Kiểm tra đầu vào Kling. probe: { videoWidth, videoHeight, videoSec, audioSec, audioBytes } (trường thiếu = bỏ qua).
 * Trả { ok, issues:[{field, code, msg, fix}] } — fix gợi ý cách chuẩn hóa ("pad_video", "scale_video", "pad_audio", "reencode_audio", "trim").
 */
export function checkKlingInputs(probe = {}, constraints = KLING_DEFAULT_CONSTRAINTS) {
  const V = constraints.video || KLING_DEFAULT_CONSTRAINTS.video, A = constraints.audio || KLING_DEFAULT_CONSTRAINTS.audio;
  const issues = [];
  const { videoWidth: w, videoHeight: h, videoSec, audioSec, audioBytes } = probe;
  if (w != null && h != null) {
    if (Math.min(w, h) < V.min_side_px) issues.push({ field: "video", code: "VIDEO_TOO_SMALL", msg: `video ${w}×${h}: cạnh < ${V.min_side_px}px`, fix: "pad_or_scale_video" });
    if (Math.max(w, h) > V.max_side_px) issues.push({ field: "video", code: "VIDEO_TOO_LARGE", msg: `video ${w}×${h}: cạnh > ${V.max_side_px}px`, fix: "scale_video" });
  }
  if (videoSec != null && (videoSec < V.min_s || videoSec > V.max_s)) issues.push({ field: "video", code: "VIDEO_DURATION", msg: `video ${videoSec.toFixed(2)}s ngoài ${V.min_s}–${V.max_s}s`, fix: videoSec > V.max_s ? "trim" : "split_or_extend" });
  if (audioSec != null) {
    if (audioSec < (A.pad_to_s || A.min_s)) issues.push({ field: "audio", code: "AUDIO_TOO_SHORT", msg: `audio ${audioSec.toFixed(2)}s < ${A.pad_to_s || A.min_s}s`, fix: "pad_audio" });
    if (audioSec > A.max_s) issues.push({ field: "audio", code: "AUDIO_TOO_LONG", msg: `audio ${audioSec.toFixed(2)}s > ${A.max_s}s`, fix: "trim" });
  }
  if (audioBytes != null && audioBytes > A.max_bytes) issues.push({ field: "audio", code: "AUDIO_TOO_BIG", msg: `audio ${(audioBytes / 1048576).toFixed(2)} MB > ${(A.max_bytes / 1048576).toFixed(0)} MB`, fix: "reencode_audio" });
  return { ok: !issues.length, issues };
}

/** Kích thước đích (chẵn, giữ tỷ lệ, không méo): pad nếu thiếu ≤ 4%, ngược lại scale lên; quá lớn → scale xuống. */
export function klingTargetSize(w, h, constraints = KLING_DEFAULT_CONSTRAINTS) {
  const V = constraints.video || KLING_DEFAULT_CONSTRAINTS.video;
  const even = (x) => Math.round(x / 2) * 2;
  let W = w, H = h, mode = "none";
  if (Math.max(W, H) > V.max_side_px) { const s = V.max_side_px / Math.max(W, H); W = even(W * s); H = even(H * s); mode = "scale"; }
  if (Math.min(W, H) < V.min_side_px) {
    const deficit = (V.min_side_px - Math.min(W, H)) / V.min_side_px;
    if (deficit <= 0.04 && Math.max(W, H) <= V.max_side_px) { W = Math.max(W, V.min_side_px); H = Math.max(H, V.min_side_px); mode = mode === "scale" ? "scale+pad" : "pad"; }
    else { const s = V.min_side_px / Math.min(W, H); W = even(W * s); H = even(H * s); mode = "scale"; if (Math.max(W, H) > V.max_side_px) throw new ProviderError(`Tỷ lệ ${w}×${h} không đưa được về ${V.min_side_px}–${V.max_side_px}px mà không méo`, { code: "KLING_ASPECT" }); }
  }
  return { width: W, height: H, mode };
}

/** opts: { video, audio, seconds, model, onStatus, onSubmit, probe:{videoWidth,videoHeight,videoSec,audioSec,audioBytes} } */
export async function lipsync(ctx, opts = {}) {
  const stage = ctx.registry.profiles?.[ctx.profile]?.stages?.lipsync || {};
  const model = opts.model || stage.primary;
  if (!model) throw new ProviderError("Cấu hình này không có khâu nhép môi", { code: "NO_STAGE" });
  const m = gateModel(ctx, model, "lipsync");
  const secs = opts.seconds || opts.probe?.videoSec || 5;
  const C = m.input_constraints || KLING_DEFAULT_CONSTRAINTS;
  const [lo, hi] = m.clip_len_s || [C.video.min_s, C.video.max_s];
  if (secs < lo || secs > hi) throw new ProviderError(`Kling LipSync nhận clip ${lo}–${hi}s (shot này ${secs}s) — cắt shot trước khi nhép môi`, { code: "CLIP_LEN" });
  if (opts.probe) {
    const chk = checkKlingInputs(opts.probe, C);
    if (!chk.ok) { const e = new ProviderError("Kling LipSync: đầu vào chưa đạt — " + chk.issues.map((i) => i.msg).join("; ") + " (chuẩn hóa bằng ffmpeg trước khi gửi)", { code: "KLING_INPUT" }); e.issues = chk.issues; throw e; }
  } else if (!ctx.dryRun) {
    throw new ProviderError("Kling LipSync: thiếu tiền kiểm tra đầu vào (probe kích thước video + độ dài/dung lượng audio)", { code: "KLING_NO_PROBE" });
  }
  const t = timer();
  const meta = { provider: m.provider, model, seed: null, license: m.license, profile: ctx.profile, cost_usd: estimateCost(m, { seconds: secs }), seconds: secs, billed_seconds: Math.ceil(secs / (m.pricing?.block_s || 5) - 1e-9) * (m.pricing?.block_s || 5), estimated_latency_sec: m.estimated_latency_sec || null, poll_timeout_sec: m.poll_timeout_sec || 960 };
  if (!m.endpoint) throw new ProviderError(`${m.label}: endpoint chưa xác minh`, { code: "NOT_VERIFIED" });
  const input = ctx.dryRun ? { video_url: "<video>", audio_url: "<audio>" } : { video_url: await toUrl(opts.video), audio_url: await toUrl(opts.audio) };
  if (!ctx.dryRun && (!input.video_url || !input.audio_url)) throw new ProviderError("LipSync cần cả video và file giọng", { code: "MISSING_INPUT" });
  if (ctx.dryRun) return makeResult({ meta: { ...meta, dry_run: true, constraints: C, request: { endpoint: m.endpoint, input, transport: "queue.fal.run submit → status poll" } } });
  // Dự phòng: fal từ chối data URI base64 (413/422) → tự upload lên fal storage rồi chạy lại bằng file_url.
  const asBlob = (x, u) => ((typeof Blob !== "undefined" && x instanceof Blob) ? x : (typeof u === "string" && u.startsWith("data:")) ? dataUrlToBlob(u) : null);
  const blobs = {}; const vb = asBlob(opts.video, input.video_url), ab = asBlob(opts.audio, input.audio_url);
  if (vb) blobs.video_url = vb; if (ab) blobs.audio_url = ab;
  const r = await withFalUploadFallback(ctx, input, blobs, (inp) => falQueue(ctx, m.endpoint, inp, { pollMs: 10000, timeoutSec: m.poll_timeout_sec || 960, onStatus: opts.onStatus, onSubmit: opts.onSubmit }));
  if (r.uploaded) { meta.fal_storage_fallback = Object.keys(r.uploaded); meta.first_error = r.first_error; meta.first_request_id = r.first_request_id; }
  const url = r.output?.video?.url;
  if (!url) throw new ProviderError("Kling LipSync: không có video trả về", { provider: "fal" });
  const blob = opts.download === false ? null : await fetchBlob(ctx, url);
  return makeResult({ blob, url, meta: { ...meta, request_id: r.request_id, duration_ms: t(), queue_elapsed_ms: r.elapsed_ms } });
}
