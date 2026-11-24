// ASR adapter (Auto-QC): Cloudflare Whisper qua Worker + chấm đúng tên nhân vật / từ khóa / độ chính xác từ.
import { callWorkerRoute, gateModel, makeResult, estimateCost, timer, blobToDataUrl, ProviderError } from "./common.js";

const normWords = (s) => String(s || "").toLowerCase().normalize("NFC").replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/).filter(Boolean);

/** Độ chính xác từ = 1 − WER (Levenshtein theo từ). */
export function wordAccuracy(hyp, ref) {
  const h = normWords(hyp), r = normWords(ref);
  if (!r.length) return h.length ? 0 : 1;
  const d = Array.from({ length: r.length + 1 }, (_, i) => [i, ...Array(h.length).fill(0)]);
  for (let j = 1; j <= h.length; j++) d[0][j] = j;
  for (let i = 1; i <= r.length; i++) for (let j = 1; j <= h.length; j++)
    d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (r[i - 1] === h[j - 1] ? 0 : 1));
  return Math.max(0, 1 - d[r.length][h.length] / r.length);
}

export function scoreTranscript(hyp, { expected = "", names = [], keywords = [] } = {}, registry = null) {
  const H = " " + normWords(hyp).join(" ") + " ";
  const miss = (arr) => arr.filter((n) => !H.includes(" " + normWords(n).join(" ") + " "));
  const acc = wordAccuracy(hyp, expected);
  const th = registry?.qc_thresholds?.audio?.asr_word_accuracy_min ?? 0.95;
  const missingNames = miss(names), missingKeywords = miss(keywords);
  return { word_accuracy: Math.round(acc * 1000) / 1000, missing_names: missingNames, missing_keywords: missingKeywords, pass: acc >= th && !missingNames.length && !missingKeywords.length };
}

/** opts: { audio (Blob|Uint8Array), seconds, language="vi", hints:[tên riêng], model } */
export async function transcribe(ctx, opts = {}) {
  const stage = ctx.registry.profiles?.[ctx.profile]?.stages?.asr || {};
  const model = opts.model || stage.primary;
  const m = gateModel(ctx, model, "asr");
  const t = timer();
  const meta = { provider: m.provider, model, seed: null, license: m.license, profile: ctx.profile, cost_usd: estimateCost(m, { seconds: opts.seconds || 0 }) };
  if (ctx.dryRun) return makeResult({ meta: { ...meta, dry_run: true, request: { route: "/cf/asr", content_type: "multipart/form-data", fields: ["audio_b64", "language", "prompt"], language: opts.language || "vi", hints: opts.hints || [] } } });
  if (!opts.audio) throw new ProviderError("ASR cần file âm thanh", { code: "MISSING_INPUT" });
  // P5: Worker không base64 trong vòng lặp JS — client gửi multipart với audio_b64 sẵn (Whisper turbo nhận base64).
  const fd = new FormData();
  const blob = opts.audio instanceof Blob ? opts.audio : new Blob([opts.audio], { type: "application/octet-stream" });
  fd.append("audio_b64", (await blobToDataUrl(blob)).split(",")[1]);
  fd.append("language", opts.language || "vi");
  if (opts.hints?.length) fd.append("prompt", opts.hints.join(", ").slice(0, 400));
  const r = await callWorkerRoute(ctx, "/cf/asr", { body: fd, timeoutMs: 120000 });
  const j = await r.json();
  return makeResult({ text: j.text || "", meta: { ...meta, words: j.words || null, duration_ms: t() } });
}
