// PiToon providers facade — nạp registry.json, chọn cấu hình, gọi adapter chuẩn.
// Dùng: const pv = await createProviders({ registry | registryUrl, profile, keys, workerUrl });
import { assertModelAllowed, assertSpeechPayloadClean, LicenseGateError, findBanned, findOnomatopoeia } from "./license-gate.js";
import { estimateCost, formatPrice, ceilBlockSeconds, isRiffWav, ProviderError, isNode, falStorageUpload, isFalDataUriRejection, withFalUploadFallback, nodeOriginHeader, DEFAULT_WORKER_ORIGIN } from "./common.js";
import { generateText } from "./llm.js";
import { generateImage, withSafeZone, buildCfImageForm, resolveImageModel, fitSize } from "./image.js";
import { spaceHost, spaceErrorMessage, firstFileUrl, fnIndexFromConfig, readQueueStream, callSpace } from "./hfspace.js";
import { synthesize, splitSfx, buildToneList, buildTtsPayload, geminiAudioToWav } from "./tts.js";
import { generateVideo, buildVideoInput, ensureImageTags } from "./video.js";
import { lipsync, checkKlingInputs, klingTargetSize } from "./lipsync.js";
import { transcribe, scoreTranscript, wordAccuracy } from "./asr.js";

export { LicenseGateError, ProviderError, assertModelAllowed, assertSpeechPayloadClean, findBanned, findOnomatopoeia, splitSfx, withSafeZone, scoreTranscript, wordAccuracy, estimateCost, formatPrice, ceilBlockSeconds, isRiffWav, buildToneList, buildTtsPayload, geminiAudioToWav, buildVideoInput, ensureImageTags, checkKlingInputs, klingTargetSize, buildCfImageForm, falStorageUpload, isFalDataUriRejection, withFalUploadFallback, nodeOriginHeader, DEFAULT_WORKER_ORIGIN, resolveImageModel, fitSize, spaceHost, spaceErrorMessage, firstFileUrl, fnIndexFromConfig, readQueueStream, callSpace };

export async function loadRegistry(src) {
  if (src && typeof src === "object") return src;
  if (isNode && (!src || !/^https?:/.test(src))) {
    const { readFile } = await import("node:fs/promises");
    const url = src ? new URL(src, "file://" + process.cwd() + "/") : new URL("./registry.json", import.meta.url);
    return JSON.parse(await readFile(url, "utf8"));
  }
  const r = await fetch(src || new URL("./registry.json", import.meta.url), { cache: "no-store" });
  if (!r.ok) throw new ProviderError(`Không tải được providers/registry.json (HTTP ${r.status})`, { code: "NO_REGISTRY" });
  return await r.json();
}

/** Đọc key BYOK từ localStorage (trình duyệt) — chỉ đọc, không gửi đi đâu ngoài Worker/nhà cung cấp. */
export function keysFromStorage(registry, storage) {
  const out = {};
  for (const [name, slot] of Object.entries(registry.key_slots || {})) { const v = storage?.getItem?.(slot.storage); if (v) out[name] = v; }
  return out;
}
/** Đọc key từ biến môi trường (Node / Pilot harness). */
export function keysFromEnv(registry, env = (typeof process !== "undefined" ? process.env : {})) {
  const out = {};
  for (const [name, slot] of Object.entries(registry.key_slots || {})) if (env[slot.env]) out[name] = env[slot.env];
  return out;
}

/** Kiểm tra cấu hình đã đủ key/Worker chưa. Trả { ok, missingKeys, needsWorker, messages } */
export function checkProfileReady(registry, profile, keys = {}, workerUrl = "") {
  const p = registry.profiles?.[profile];
  if (!p) return { ok: false, missingKeys: [], needsWorker: false, messages: [`Không có cấu hình ${profile}`] };
  const missingKeys = (p.keys?.required || []).filter((k) => !keys[k]);
  const needsWorker = !!p.needs_worker && !workerUrl;
  const messages = [
    ...missingKeys.map((k) => `Thiếu ${k} (${registry.key_slots?.[k]?.label || k})`),
    ...(needsWorker ? ["Thiếu địa chỉ Cloudflare Worker (CORS proxy + Workers AI)"] : []),
  ];
  const notes = [];
  if (p.worker_optional && !workerUrl && p.without_worker) notes.push(p.without_worker);
  return { ok: !missingKeys.length && !needsWorker, missingKeys, needsWorker, messages, notes };
}

/**
 * Bảng "mỗi khâu đang chạy bằng gì" cho cấu hình + hạ tầng hiện có (hiển thị trong ⚙ Cài đặt, test được trong Node).
 * Trả [{ stage, label, model, modelLabel, status: "ok"|"need_key"|"need_worker"|"local"|"none", need: "…" }]
 */
export function stageStatus(registry, profile, keys = {}, workerUrl = "") {
  const p = registry.profiles?.[profile]; if (!p) return [];
  const L = { llm: "Kịch bản", image: "Ảnh nhân vật / bối cảnh / khung hình", motion: "Chuyển động", tts: "Giọng đọc", video: "Video", lipsync: "Nhép môi", asr: "Kiểm tra giọng (ASR)" };
  const rows = [];
  for (const [stage, s] of Object.entries(p.stages || {})) {
    if (stage === "motion" && p.stages.video && p.stages.video.primary === s.primary) continue;
    let id = s.primary, note = "";
    if (!id) { rows.push({ stage, label: L[stage] || stage, model: null, modelLabel: "—", status: "none", need: "Không có ở chế độ này" }); continue; }
    if (stage === "image") { const r = resolveImageModel(registry, profile, { workerUrl, refCount: 1 }); if (r.route === "no_worker") { id = r.model; const t = resolveImageModel(registry, profile, { workerUrl, refCount: 0 }).model; note = `chưa có Worker → Hugging Face Space (${registry.models[id]?.endpoint} có ảnh tham chiếu; ${registry.models[t]?.endpoint} không tham chiếu), quota GPU miễn phí ~2 phút/ngày (5 phút nếu có HF_TOKEN)`; } }
    const m = registry.models[id] || {}, pc = registry.providers?.[m.provider] || {};
    let status = "ok", need = "";
    if (m.provider === "local") status = "local";
    else if (pc.key_slot && !pc.key_optional && !keys[pc.key_slot]) { status = "need_key"; need = `Cần ${pc.key_slot}`; }
    if (m.provider === "cf-ai" && !workerUrl) { status = "need_worker"; need = stage === "asr" ? "Cần Cloudflare Worker (chưa có thì bỏ qua đo ASR)" : "Cần Cloudflare Worker URL"; }
    else if (!pc.browser_cors && !["local", "cf-ai", "hf-space", "hf-zerogpu"].includes(m.provider) && !workerUrl) { status = status === "need_key" ? "need_key" : "need_worker"; need = [need, "Cần Cloudflare Worker URL (CORS proxy)"].filter(Boolean).join(" + "); }
    if (m.provider === "hf-zerogpu") { status = "none"; need = "Chưa nối (Pha 4)"; }
    rows.push({ stage, label: L[stage] || stage, model: id, modelLabel: m.label || id, status, need, note });
  }
  return rows;
}

/** Liệt kê model của một cấu hình theo khâu, kèm trạng thái License Gate. */
export function profileModels(registry, profile) {
  const p = registry.profiles?.[profile]; if (!p) return [];
  const rows = [];
  for (const [stage, s] of Object.entries(p.stages || {})) {
    const ids = [s.primary, ...(s.alternates || []), ...(s.hero_shots || []), ...(s.pilot_controls || []), s.voice_clone].filter(Boolean);
    ids.forEach((id, i) => {
      const m = registry.models[id] || {};
      let gate = "allowed", reason = "";
      try { assertModelAllowed(id, { profile }, registry); } catch (e) { gate = "blocked"; reason = e.message; }
      rows.push({ stage, id, role: i === 0 ? "primary" : (s.voice_clone === id ? "voice_clone" : (s.pilot_controls || []).includes(id) ? "pilot_control" : "alternate"), label: m.label || id, license: m.license, pricing: m.pricing, endpoint_verified: !!m.endpoint_verified, gate, reason });
    });
  }
  return rows;
}

/** Ước tính chi phí 1 tập theo episode_model của cấu hình (đơn giá trong registry). */
export function estimateEpisode(registry, profile = "pro-api", { ttsModel } = {}) {
  const p = registry.profiles[profile]; const e = p.episode_model;
  if (!e) return { profile, usd: p.cost_usd_per_episode_3min ?? 0, vnd: p.cost_vnd_per_episode_3min ?? 0, lines: [], reference_only: true };
  const M = (id) => registry.models[id];
  const st = p.stages;
  const tts = ttsModel || st.tts.primary;
  const lines = [
    ["Kịch bản + duyệt trẻ em", st.llm.primary, estimateCost(M(st.llm.primary), { episodes: 1 })],
    ["Bảng nhân vật/bối cảnh (1 lần/series)", st.image.primary, e.character_sheet_usd_total],
    [`Keyframe ×${e.keyframes}`, st.image.primary, estimateCost(M(st.image.primary), { images: e.keyframes })],
    ["Giọng thoại", tts, M(tts).pricing.unit === "per_1k_chars" ? estimateCost(M(tts), { chars: (e.dialogue_chars || 4000) }) : estimateCost(M(tts), { episodes: 1 })],
    [`Video ${e.video_seconds}s + ${e.keyframes} ảnh vào`, st.video.primary, estimateCost(M(st.video.primary), { seconds: e.video_seconds, inputImages: e.keyframes })],
    [`LipSync ${e.dialogue_shots} shot / ${e.lipsync_seconds}s (làm tròn lên bội 5s mỗi shot)`, st.lipsync.primary, (() => { const m = M(st.lipsync.primary); const per = e.lipsync_seconds / e.dialogue_shots; return Math.round(estimateCost(m, { seconds: per }) * e.dialogue_shots * 1e4) / 1e4; })()],
    ["ASR Auto-QC", st.asr.primary, estimateCost(M(st.asr.primary), { seconds: e.video_seconds })],
  ].map(([item, model, usd]) => ({ item, model, usd }));
  const usd = Math.round(lines.reduce((a, l) => a + (l.usd || 0), 0) * 100) / 100;
  return { profile, usd, vnd: Math.round(usd * registry.fx_vnd_per_usd / 1000) * 1000, lines, reference_usd: p.cost_usd_per_episode_3min };
}

export async function createProviders(opts = {}) {
  const registry = await loadRegistry(opts.registry || opts.registryUrl);
  const profile = opts.profile || registry.default_profile;
  if (!registry.profiles[profile]) throw new ProviderError(`Không có cấu hình ${profile}`, { code: "NO_PROFILE" });
  const ctx = { registry, profile, keys: opts.keys || {}, workerUrl: opts.workerUrl || "", fetchImpl: opts.fetchImpl, direct: !!opts.direct, dryRun: !!opts.dryRun, timeoutMs: opts.timeoutMs, pollMs: opts.pollMs };
  const prof = registry.profiles[profile];
  return {
    registry, profile, ctx,
    info: prof,
    releaseReady: !!prof.release_ready,
    watermark: prof.release_ready ? null : prof.draft_watermark,
    ready: () => checkProfileReady(registry, profile, ctx.keys, ctx.workerUrl),
    stageStatus: () => stageStatus(registry, profile, ctx.keys, ctx.workerUrl),
    imageModel: (refCount = 0) => resolveImageModel(registry, profile, { workerUrl: ctx.workerUrl, refCount }),
    models: () => profileModels(registry, profile),
    estimateEpisode: (o) => estimateEpisode(registry, profile, o),
    llm: (o) => generateText(ctx, o),
    image: (o) => generateImage(ctx, o),
    tts: (o) => synthesize(ctx, o),
    video: (o) => generateVideo(ctx, o),
    lipsync: (o) => lipsync(ctx, o),
    asr: (o) => transcribe(ctx, o),
    score: (hyp, exp) => scoreTranscript(hyp, exp, registry),
  };
}
