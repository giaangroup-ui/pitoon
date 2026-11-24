#!/usr/bin/env node
// PiToon Pilot 3 shot — harness đối chứng Nhánh A (Grok native audio) vs Nhánh B (TTS MiniMax/Gemini + Kling LipSync).
// Mặc định --dry-run (0đ): kiểm registry, License Gate, payload từng shot, tách SFX, ước tính chi phí.
// --live CHỈ chạy khi: PITOON_PILOT_LIVE_CONFIRM=TOI_DONG_Y_CHI_PHI_PILOT + FAL_KEY + GEMINI_API_KEY (đọc từ process.env).
// Không bao giờ in/lưu key. --live: try/catch riêng từng bước & từng biến thể; live_log.json ghi (atomic) NGAY sau mỗi bước gọi API;
// QC Cổng 1 tự động: LUFS + True Peak (ffmpeg ebur128) + Whisper ASR (Worker /cf/asr hoặc ASR cục bộ) chấm tên nhân vật & độ khớp từ.
import { readFile, writeFile, mkdir, access, rename, stat } from "node:fs/promises";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import {
  createProviders, loadRegistry, keysFromEnv, estimateEpisode, assertModelAllowed, splitSfx, estimateCost, LicenseGateError,
  scoreTranscript, checkKlingInputs, klingTargetSize,
} from "../../providers/index.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../..");
const CONFIRM = "TOI_DONG_Y_CHI_PHI_PILOT";
const LIVE_TTS = ["fal-ai/minimax/speech-2.6-hd", "gemini-3.8-flash-tts"];
const LIP_TTS = "fal-ai/minimax/speech-2.6-hd";

export function parseArgs(argv) {
  const a = { live: false, dryRun: true, plan: path.join(HERE, "pilot_3shot_thao_sisters.json"), out: path.join(HERE, "out"), budgetUsd: 5, branches: ["branch_a_grok_native", "branch_b_minimax_kling"], quiet: false, controls: false };
  for (let i = 0; i < argv.length; i++) {
    const x = argv[i];
    if (x === "--live") { a.live = true; a.dryRun = false; }
    else if (x === "--dry-run") { a.live = false; a.dryRun = true; }
    else if (x === "--plan") a.plan = path.resolve(argv[++i]);
    else if (x === "--out") a.out = path.resolve(argv[++i]);
    else if (x === "--budget-usd") a.budgetUsd = +argv[++i];
    else if (x === "--branch") a.branches = argv[++i].split(",");
    else if (x === "--with-controls") a.controls = true;
    else if (x === "--quiet") a.quiet = true;
  }
  return a;
}

const exists = (p) => access(p).then(() => true, () => false);
const r4 = (x) => (x == null ? null : Math.round(x * 1e4) / 1e4);

/** Kiểm tra cổng live: trả danh sách lý do chặn (rỗng = được phép). */
export function liveBlockers(env, registry) {
  const why = [];
  if (env.PITOON_PILOT_LIVE_CONFIRM !== CONFIRM) why.push(`Thiếu xác nhận chi phí: đặt PITOON_PILOT_LIVE_CONFIRM=${CONFIRM} (chỉ sau khi chủ dự án duyệt ngân sách)`);
  const keys = keysFromEnv(registry, env);
  for (const k of registry.recommended_keys) if (!keys[k]) why.push(`Thiếu biến môi trường ${k}`);
  return why;
}

const charPrompt = (plan, sh) => `${sh.keyframe.prompt}\nCharacters: ${sh.characters.map((c) => `${c}: ${plan.characters[c].look}`).join("; ")}. ${plan.style}`;
const variantPrompt = (sh, v) => (v.prompt_key ? sh[v.prompt_key] : sh.motion);
const refNamesOf = (plan, sh, v) => sh.ref_names || (v.refs || []).map((r) => Object.keys(plan.characters).find((c) => plan.characters[c].ref === r) || r);
/** Tên nhân vật THỰC SỰ xuất hiện trong lời thoại (không phải tên người nói) — ASR phải nghe đúng 100% các tên này. */
const asrNames = (plan, line) => {
  const low = String(line || "").normalize("NFC").toLowerCase();
  const out = [];
  for (const [c, ch] of Object.entries(plan.characters || {})) for (const n of ch.asr_names || [c]) if (low.includes(String(n).normalize("NFC").toLowerCase())) out.push(n);
  return [...new Set(out)];
};

export async function dryRun(plan, registry, { branches, controls = false } = {}) {
  const errors = [], warnings = [], shots = [];
  const pv = await createProviders({ registry, profile: plan.profile, keys: {}, dryRun: true, direct: true });
  for (const [k, p] of Object.entries(plan.refs)) if (!(await exists(p))) errors.push(`Thiếu ảnh ref ${k}: ${p}`);
  const gate = (id, kind, opts = {}) => {
    try {
      const m = assertModelAllowed(id, { kind, ...opts }, registry);
      if (!m.endpoint_verified) warnings.push(`${id}: endpoint chưa xác minh — chỉ chạy sau khi xác nhận schema`);
      if (m.pricing?.usd == null) warnings.push(`${id}: chưa có đơn giá xác minh`);
      return m;
    } catch (e) { errors.push(`${id}: ${e.message}`); return null; }
  };
  for (const sh of plan.shots) {
    const rec = { id: sh.id, title: sh.title, type: sh.type, duration_s: sh.duration_s, steps: [], branches: {} };
    const kmod = gate(sh.keyframe.model, "image");
    const refs = sh.keyframe.refs.map((r) => plan.refs[r]);
    if (kmod) {
      try {
        const kr = await pv.image({ prompt: charPrompt(plan, sh), refImages: refs, faceLock: !!sh.keyframe.face_lock, purpose: "keyframe", model: sh.keyframe.model, seed: 7 });
        rec.steps.push({ step: "keyframe", model: kr.meta.model, cost_usd: kr.meta.cost_usd, safe_zone_9x16: kr.meta.safe_zone_9x16, refs: kr.meta.refs });
        if (!kr.meta.request.input.prompt.includes(registry.framing.safe_zone_9x16_rule)) errors.push(`${sh.id}: prompt keyframe thiếu quy tắc vùng an toàn 9:16`);
        if ("num_images" in kr.meta.request.input) errors.push(`${sh.id}: payload FLUX còn num_images (ngoài schema)`);
      } catch (e) { errors.push(`${sh.id} keyframe: ${e.message}`); }
    }
    const keyCost = rec.steps.find((s) => s.step === "keyframe")?.cost_usd || 0;
    let speech = null;
    if (sh.dialogue) {
      const sp = splitSfx(sh.dialogue.line, registry);
      speech = sp;
      rec.sfx_cues = sp.sfxCues;
      rec.speech_text = sp.speechText;
      rec.tts_matrix = [];
      for (const tm of sh.matrix.tts || []) {
        const m = gate(tm, "tts");
        if (!m) continue;
        try {
          const ch = plan.characters[sh.dialogue.who] || {};
          const r = await pv.tts({ text: sh.dialogue.line, role: ch.role, emotion: sh.dialogue.emo, model: tm, pronunciationDict: ch.tone_list });
          const needConsent = (m.requires || []).includes("parent_consent_id");
          const body = r.meta.request?.payload || {};
          if (tm === LIP_TTS && body.pronunciation_dict && !Array.isArray(body.pronunciation_dict.tone_list)) errors.push(`${sh.id} ${tm}: pronunciation_dict phải là { tone_list: [...] }`);
          if (needConsent) rec.tts_matrix.push({ model: tm, status: "needs_consent", note: "cần mẫu giọng bé thật 3–8s + parent_consent_id", cost_usd: r.meta.cost_usd });
          else if (!r.meta.wired) rec.tts_matrix.push({ model: tm, status: "needs_setup", note: "endpoint chưa xác minh / cần key tùy chọn", cost_usd: r.meta.cost_usd, chars: r.meta.chars });
          else rec.tts_matrix.push({ model: tm, voice: r.meta.voice, cost_usd: r.meta.cost_usd, chars: r.meta.chars, dry_payload_ok: true, live: LIVE_TTS.includes(tm) });
        } catch (e) {
          if (e.code === "NOT_WIRED" || e.code === "NO_CONSENT") { warnings.push(`${sh.id} ${tm}: ${e.message}`); rec.tts_matrix.push({ model: tm, status: "needs_setup", note: e.message }); }
          else errors.push(`${sh.id} tts ${tm}: ${e.message}`);
        }
      }
    }
    for (const v of sh.matrix.video || []) {
      const isControl = v.branch === "control";
      if (branches && !isControl && v.branch !== "both" && !branches.includes(v.branch)) continue;
      const vm = gate(v.video, "video");
      if (!vm) continue;
      if (v.generate_audio !== undefined && v.generate_audio !== !!v.native_audio) errors.push(`${sh.id}/${v.id}: generate_audio (${v.generate_audio}) lệch native_audio (${!!v.native_audio})`);
      const r2v = /reference-to-video/.test(v.video);
      if (/grok_lite|lite/.test(v.id) && !/\/lite\//.test(v.video)) errors.push(`${sh.id}/${v.id}: tên biến thể ghi "lite" nhưng endpoint là ${v.video}`);
      if (/\/lite\//.test(v.video) && !/lite/.test(v.id)) warnings.push(`${sh.id}/${v.id}: endpoint Lite nhưng tên biến thể không ghi lite`);
      const nImg = r2v ? (v.refs || []).length : 1;
      let vcost = estimateCost(vm, { seconds: sh.duration_s, inputImages: nImg, resolution: vm.resolution });
      let request = null;
      try {
        if (vm.endpoint) {
          const vr = await pv.video({ model: v.video, image: "<keyframe>", refImages: (v.refs || []).map((r) => plan.refs[r]), refNames: refNamesOf(plan, sh, v), prompt: variantPrompt(sh, v), duration: sh.duration_s, nativeAudio: !!v.native_audio, dialogue: v.native_audio ? speech?.speechText : null });
          vcost = vr.meta.cost_usd; request = vr.meta.request;
          const inp = request.input;
          if (inp.generate_audio !== !!v.native_audio) errors.push(`${sh.id}/${v.id}: payload generate_audio sai`);
          if ("seed" in inp) errors.push(`${sh.id}/${v.id}: payload Grok còn seed (ngoài schema)`);
          if (r2v) {
            if (!Array.isArray(inp.reference_image_urls) || "image_urls" in inp) errors.push(`${sh.id}/${v.id}: reference-to-video phải gửi reference_image_urls`);
            for (let i = 0; i < (inp.reference_image_urls || []).length; i++) if (!inp.prompt.includes(`<IMAGE_${i}>`)) errors.push(`${sh.id}/${v.id}: prompt thiếu <IMAGE_${i}>`);
          }
        }
      } catch (e) { errors.push(`${sh.id} video ${v.video}: ${e.message}`); }
      const row = { video: v.video, native_audio: !!v.native_audio, generate_audio: !!v.native_audio, video_cost_usd: vcost, keyframe_cost_usd: r2v ? 0 : keyCost, control: isControl, request_preview: request ? { endpoint: request.endpoint, fields: Object.keys(request.input) } : null };
      if (v.alt_video) { const am = gate(v.alt_video, "video"); if (am) row.alt_video = { model: v.alt_video, cost_usd: estimateCost(am, { seconds: sh.duration_s, inputImages: 1 }) }; }
      if (v.lipsync) {
        const lm = gate(v.lipsync, "lipsync");
        if (lm) {
          try {
            const lr = await pv.lipsync({ model: v.lipsync, seconds: sh.duration_s });
            row.lipsync = { model: v.lipsync, cost_usd: lr.meta.cost_usd, billed_seconds: lr.meta.billed_seconds, estimated_latency_sec: lr.meta.estimated_latency_sec, poll_timeout_sec: lr.meta.poll_timeout_sec, transport: lr.meta.request.transport, constraints: lr.meta.constraints };
          } catch (e) { errors.push(`${sh.id} lipsync: ${e.message}`); }
        }
        const tts = (rec.tts_matrix || []).find((t) => t.model === LIP_TTS);
        row.tts = tts ? { model: tts.model, cost_usd: tts.cost_usd } : null;
      }
      row.total_usd = r4(row.keyframe_cost_usd + (vcost || 0) + (row.lipsync?.cost_usd || 0) + (row.tts?.cost_usd || 0));
      row.est_wall_time_sec = (vm.estimated_latency_sec || 120) + (row.lipsync?.estimated_latency_sec || 0);
      rec.branches[v.id] = { branch: v.branch, ...row };
    }
    shots.push(rec);
  }
  // Dự toán: lõi A+B (keyframe + video + LipSync + TTS chạy live) và phần đối chứng (control, TTS cần key tùy chọn).
  let core = 0, ctrl = 0;
  for (const s of shots) {
    core += s.steps.reduce((a, x) => a + (x.cost_usd || 0), 0);
    for (const b of Object.values(s.branches)) {
      const c = (b.video_cost_usd || 0) + (b.lipsync?.cost_usd || 0);
      if (b.control) ctrl += c + (b.alt_video?.cost_usd || 0); else core += c;
    }
    for (const t of s.tts_matrix || []) if (t.live) core += t.cost_usd || 0; else ctrl += t.cost_usd || 0;
  }
  const ep = estimateEpisode(registry, "pro-api");
  const fx = registry.fx_vnd_per_usd;
  return {
    mode: "dry-run", cost_vnd_per_usd: fx, errors, warnings: [...new Set(warnings)], shots,
    pilot_core_total_usd: r4(core), pilot_core_total_vnd: Math.round(core * fx),
    pilot_controls_usd: r4(ctrl), pilot_matrix_total_usd: r4(core + ctrl), pilot_matrix_total_vnd: Math.round((core + ctrl) * fx),
    episode_estimate_pro_api: ep,
    episode_scenarios: {
      registry_unit_prices_usd: ep.usd, registry_unit_prices_vnd: ep.vnd,
      reference_usd: registry.profiles["pro-api"].cost_usd_per_episode_3min,
      note: "Grok 1.5 Lite $0,03/s + $0,01/ảnh · Kling $0,014/s làm tròn lên bội 5s mỗi shot ($0,07/khối 5s) · MiniMax $0,10/1K ký tự. Chốt bằng hóa đơn Pilot.",
    },
  };
}

function toMarkdown(rep, plan) {
  const L = [`# ${plan.title}`, "", `Chế độ: **${rep.mode}** · cấu hình \`${plan.profile}\` · lỗi: **${rep.errors.length}** · cảnh báo: ${rep.warnings.length}`, ""];
  for (const s of rep.shots) {
    L.push(`## ${s.id} — ${s.title} (${s.duration_s}s)`);
    for (const st of s.steps) L.push(`- ${st.step}: \`${st.model}\` — $${st.cost_usd} · vùng an toàn 9:16: ${st.safe_zone_9x16 ? "có" : "không"} · ref: ${st.refs}`);
    if (s.speech_text !== undefined) L.push(`- Văn bản TTS: “${s.speech_text}” · SFX tách: ${(s.sfx_cues || []).map((c) => c.token + "→" + c.sfx).join(", ") || "—"}`);
    for (const t of s.tts_matrix || []) L.push(`  - TTS \`${t.model}\`: ${t.status ? `${t.status} — ${t.note}` : `$${t.cost_usd} (${t.chars} ký tự, giọng ${t.voice})${t.live ? " · chạy live" : ""}`}`);
    for (const [id, b] of Object.entries(s.branches)) L.push(`- **${id}** (${b.branch}): video \`${b.video}\` $${b.video_cost_usd} · generate_audio=${b.generate_audio}${b.lipsync ? ` · LipSync $${b.lipsync.cost_usd} (tính ${b.lipsync.billed_seconds}s, ~${Math.round(b.lipsync.estimated_latency_sec / 60)} phút, timeout ${b.lipsync.poll_timeout_sec}s)` : ""}${b.alt_video ? ` · thay thế \`${b.alt_video.model}\` $${b.alt_video.cost_usd}` : ""} → tổng shot $${b.total_usd} · ~${Math.round(b.est_wall_time_sec / 60)} phút`);
    L.push("");
  }
  L.push(`## Tổng`, `- **Dự toán lõi Pilot (Nhánh A + B, mỗi biến thể 1 lần): $${rep.pilot_core_total_usd}** ≈ ${rep.pilot_core_total_vnd.toLocaleString("vi-VN")}đ`);
  L.push(`- Đối chứng tùy chọn (control/key tùy chọn, chỉ chạy với --with-controls): $${rep.pilot_controls_usd} · toàn ma trận: $${rep.pilot_matrix_total_usd}`);
  L.push(`- Ước tính 1 tập 3 phút (pro-api, đơn giá registry): **$${rep.episode_scenarios.registry_unit_prices_usd}** ≈ ${rep.episode_scenarios.registry_unit_prices_vnd.toLocaleString("vi-VN")}đ`);
  for (const l of rep.episode_estimate_pro_api.lines) L.push(`  - ${l.item} (\`${l.model}\`): $${l.usd}`);
  if (rep.errors.length) L.push("", "## Lỗi", ...rep.errors.map((e) => "- " + e));
  if (rep.warnings.length) L.push("", "## Cảnh báo (cần xác minh trước khi live)", ...rep.warnings.map((e) => "- " + e));
  return L.join("\n") + "\n";
}

// ---------------- Live: log chi phí bền vững ----------------
/** B6: nhật ký live ghi atomic (tmp → rename) NGAY sau mỗi bước — không mất request_id/chi phí khi sập giữa chừng. */
export class LiveLog {
  constructor(file, now = () => new Date().toISOString()) { this.file = file; this.entries = []; this.now = now; }
  get total() { return r4(this.entries.filter((e) => e.status === "done" || e.status === "submitted_billed").reduce((a, e) => a + (e.cost_usd || 0), 0)); }
  async add(e) {
    const entry = { timestamp: this.now(), shot_id: e.shot_id ?? null, variant_id: e.variant_id ?? null, step: e.step, endpoint: e.endpoint ?? null, request_id: e.request_id ?? null, cost_usd: e.cost_usd ?? 0, status: e.status, error: e.error ?? null, ...(e.extra ? { extra: e.extra } : {}) };
    this.entries.push(entry);
    await this.flush();
    return entry;
  }
  async flush() {
    const tmp = this.file + ".tmp";
    await writeFile(tmp, JSON.stringify({ total_usd: this.total, updated: this.now(), log: this.entries }, null, 2));
    await rename(tmp, this.file);
  }
}

/** Chạy 1 bước gọi API: log "submitted" khi có request_id (đã tính tiền), "done"/"error" khi xong; không ném lỗi ra ngoài. */
export async function runStep(log, info, fn) {
  let rid = null;
  const onSubmit = async (requestId) => { rid = requestId; await log.add({ ...info, request_id: requestId, cost_usd: 0, status: "submitted" }); };
  try {
    const r = await fn(onSubmit);
    await log.add({ ...info, request_id: r?.meta?.request_id ?? rid, cost_usd: r?.meta?.cost_usd ?? info.cost_usd ?? 0, status: "done" });
    return { ok: true, result: r };
  } catch (e) {
    // Job đã submit mà lỗi về sau (timeout/422 khi lấy kết quả) vẫn có thể bị tính tiền → ghi chi phí ước tính để không thất thoát.
    const billed = rid || e.request_id ? (info.cost_usd ?? 0) : 0;
    await log.add({ ...info, request_id: e.request_id ?? rid, cost_usd: billed, status: billed ? "submitted_billed" : "error", error: String(e.message || e).slice(0, 500) });
    return { ok: false, error: e };
  }
}

// ---------------- QC Cổng 1 ----------------
export function defaultExec(cmd, args) {
  return new Promise((res) => execFile(cmd, args, { maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => res({ code: err ? (err.code ?? 1) : 0, stdout: String(stdout), stderr: String(stderr) })));
}

/** Đọc tóm tắt ffmpeg ebur128 (peak=true): Integrated loudness + True peak. */
export function parseEbur128(stderr) {
  const s = String(stderr || "");
  const k = s.lastIndexOf("Summary:");
  const sum = k >= 0 ? s.slice(k) : s;
  const I = sum.match(/I:\s+(-?[\d.]+|-inf)\s+LUFS/);
  const tpBlock = sum.slice(sum.indexOf("True peak"));
  const P = tpBlock.match(/Peak:\s+(-?[\d.]+|-inf)\s+dBFS/);
  const num = (m) => (m ? (m[1] === "-inf" ? -Infinity : +m[1]) : null);
  return { lufs: num(I), true_peak_dbtp: num(P) };
}

export function judgeLoudness(m, registry) {
  const A = registry.audio_standard;
  const okL = m.lufs != null && Math.abs(m.lufs - A.target_lufs) <= A.lufs_tolerance;
  const okP = m.true_peak_dbtp != null && m.true_peak_dbtp <= A.max_true_peak_dbtp;
  return { ...m, target_lufs: A.target_lufs, tolerance: A.lufs_tolerance, max_true_peak_dbtp: A.max_true_peak_dbtp, pass: okL && okP };
}

export async function measureLoudness(file, { exec = defaultExec, registry } = {}) {
  const r = await exec("ffmpeg", ["-hide_banner", "-nostats", "-i", file, "-af", "ebur128=peak=true", "-f", "null", "-"]);
  return judgeLoudness(parseEbur128(r.stderr), registry);
}

/** Bản xem thử đã chuẩn hóa (loudnorm từ registry) → đo lại: đây là số dùng chấm Cổng 1 cho thành phẩm. */
export async function normalizeAndMeasure(file, out, { exec = defaultExec, registry } = {}) {
  const A = registry.audio_standard;
  const r = await exec("ffmpeg", ["-hide_banner", "-y", "-i", file, "-vn", "-af", `loudnorm=I=${A.target_lufs}:TP=${A.loudnorm_target_tp}:LRA=${A.loudnorm_lra || 11},aresample=48000`, "-ar", "48000", out]);
  if (r.code) return { error: "ffmpeg loudnorm lỗi" };
  return { file: out, ...(await measureLoudness(out, { exec, registry })) };
}

/** Script ASR cục bộ 0đ (faster-whisper, MIT, CPU int8). */
export const LOCAL_ASR_SCRIPT = path.join(HERE, "local_asr.py");
const _fwCache = new WeakMap();
/** Máy có faster_whisper không? (PITOON_LOCAL_ASR_AUTO=0 để tắt tự phát hiện) */
export async function detectLocalAsr({ exec = defaultExec, env = process.env } = {}) {
  if (env.PITOON_LOCAL_ASR_AUTO === "0") return false;
  if (_fwCache.has(exec)) return _fwCache.get(exec);
  const r = await exec("python3", ["-c", "import faster_whisper"]).catch(() => ({ code: 1 }));
  const ok = r.code === 0; _fwCache.set(exec, ok); return ok;
}
const asrText = (stdout) => { const t = String(stdout || "").trim(); if (t.startsWith("{")) { try { const j = JSON.parse(t); return { text: j.text || "", model: j.model || null, error: j.error || null }; } catch { /* văn bản thô */ } } return { text: t, model: null, error: null }; };

/** Whisper ASR: Worker /cf/asr (PITOON_WORKER_URL) → lệnh tường minh PITOON_LOCAL_ASR_CMD "<cmd> {file}" → tự phát hiện faster-whisper (tools/pilot/local_asr.py) → không đo (ghi rõ). */
export { asrNames };
export async function runAsr(file, { expected, names = [], keywords = [], env = process.env, exec = defaultExec, registry, pvFactory } = {}) {
  const wav = file.replace(/\.[^.]+$/, "") + "_asr16k.wav";
  const x = await exec("ffmpeg", ["-hide_banner", "-y", "-i", file, "-vn", "-ac", "1", "-ar", "16000", wav]);
  if (x.code) return { status: "error", error: "không tách được audio cho ASR" };
  let text = null, engine = null;
  if (env.PITOON_WORKER_URL) {
    const pv = await (pvFactory || createProviders)({ registry, profile: "pro-api", workerUrl: env.PITOON_WORKER_URL, keys: {} });
    const r = await pv.asr({ audio: new Blob([await readFile(wav)], { type: "audio/wav" }), hints: names, seconds: 10 });
    text = r.text; engine = "cf-worker:/cf/asr (@cf/openai/whisper-large-v3-turbo)";
  } else if (env.PITOON_LOCAL_ASR_CMD) {
    const [cmd, ...rest] = env.PITOON_LOCAL_ASR_CMD.split(/\s+/);
    const r = await exec(cmd, rest.map((a) => a.replace("{file}", wav)));
    if (r.code) return { status: "error", engine: "local", error: r.stderr.slice(0, 300) };
    text = asrText(r.stdout).text; engine = "local:" + cmd;
  } else if (await detectLocalAsr({ exec, env })) {
    const r = await exec("python3", [LOCAL_ASR_SCRIPT, wav, ...(names.length ? ["--prompt", names.join(", ")] : [])]);
    const o = asrText(r.stdout);
    if (r.code || o.error) return { status: "error", engine: "local:faster-whisper", error: (o.error || r.stderr || "").slice(-300) };
    text = o.text; engine = `local:faster-whisper (${o.model || "small"}, CPU int8, MIT)`;
  } else {
    return { status: "not_measured", reason: "Chưa có PITOON_WORKER_URL (Worker chưa deploy), PITOON_LOCAL_ASR_CMD hay faster-whisper (pip install faster-whisper) — ASR chưa đo, phải nghe/đo bổ sung trước Cổng 1" };
  }
  const sc = scoreTranscript(text, { expected, names, keywords }, registry);
  const nameRatio = names.length ? (names.length - sc.missing_names.length) / names.length : 1;
  return { status: "measured", engine, text, ...sc, names_match_ratio: nameRatio, pass: sc.word_accuracy >= (registry.qc_thresholds?.audio?.asr_word_accuracy_min ?? 0.95) && nameRatio === 1 };
}

// ---------------- B8: chuẩn hóa đầu vào Kling ----------------
export async function ffprobeInfo(file, exec = defaultExec) {
  const r = await exec("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type,width,height:format=duration,size", "-of", "json", file]);
  if (r.code) throw new Error(`ffprobe lỗi: ${file}`);
  const j = JSON.parse(r.stdout || "{}");
  const v = (j.streams || []).find((s) => s.codec_type === "video");
  return { width: v ? +v.width : null, height: v ? +v.height : null, duration: j.format ? +j.format.duration : null, size: j.format ? +j.format.size : null };
}

/**
 * ffprobe video & audio → nếu cạnh video < 720 / > 1920 px: pad/scale (giữ tỷ lệ, không méo); audio < 2,2s: apad; > 5 MB: nén lại.
 * Trả { video, audio, actions, probe, check } — check là kết quả kiểm tra SAU chuẩn hóa (phải ok mới được gửi Kling).
 */
export async function prepareKlingInputs(videoPath, audioPath, { exec = defaultExec, constraints, outDir } = {}) {
  const C = constraints || { video: { min_side_px: 720, max_side_px: 1920, min_s: 2, max_s: 10 }, audio: { min_s: 2, max_s: 60, max_bytes: 5 * 1024 * 1024, pad_to_s: 2.2 } };
  const dir = outDir || path.dirname(videoPath);
  const actions = [];
  const vi = await ffprobeInfo(videoPath, exec), ai = await ffprobeInfo(audioPath, exec);
  const before = checkKlingInputs({ videoWidth: vi.width, videoHeight: vi.height, videoSec: vi.duration, audioSec: ai.duration, audioBytes: ai.size }, C);
  let video = videoPath, audio = audioPath;
  if (before.issues.some((i) => i.field === "video")) {
    const tgt = klingTargetSize(vi.width, vi.height, C);
    const vf = tgt.mode === "pad" ? `pad=${tgt.width}:${tgt.height}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1`
      : `scale=${tgt.width}:${tgt.height}:flags=lanczos,setsar=1`;
    const tooLong = vi.duration != null && vi.duration > C.video.max_s;
    const out = path.join(dir, path.basename(videoPath).replace(/\.[^.]+$/, "") + "_kling.mp4");
    if (tgt.mode !== "none" || tooLong) {
      const r = await exec("ffmpeg", ["-hide_banner", "-y", "-i", videoPath, ...(tooLong ? ["-t", String(C.video.max_s)] : []), "-vf", vf, "-c:v", "libx264", "-crf", "18", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-an", out]);
      if (r.code) throw new Error("ffmpeg chuẩn hóa video Kling lỗi");
      video = out; actions.push({ field: "video", from: `${vi.width}×${vi.height}`, to: `${tgt.width}×${tgt.height}`, mode: tgt.mode, filter: vf, ...(tooLong ? { trim_s: C.video.max_s } : {}) });
    }
  }
  const aIssues = before.issues.filter((i) => i.field === "audio");
  if (aIssues.length) {
    const pad = aIssues.some((i) => i.code === "AUDIO_TOO_SHORT");
    const out = path.join(dir, path.basename(audioPath).replace(/\.[^.]+$/, "") + "_kling.mp3");
    const af = pad ? `apad=whole_dur=${C.audio.pad_to_s || 2.2}` : "anull";
    const r = await exec("ffmpeg", ["-hide_banner", "-y", "-i", audioPath, "-af", af, ...(ai.duration > C.audio.max_s ? ["-t", String(C.audio.max_s)] : []), "-c:a", "libmp3lame", "-b:a", "128k", out]);
    if (r.code) throw new Error("ffmpeg chuẩn hóa audio Kling lỗi");
    audio = out; actions.push({ field: "audio", from_s: ai.duration, filter: af, codes: aIssues.map((i) => i.code) });
  }
  const v2 = video === videoPath ? vi : await ffprobeInfo(video, exec);
  const a2 = audio === audioPath ? ai : await ffprobeInfo(audio, exec);
  const probe = { videoWidth: v2.width, videoHeight: v2.height, videoSec: v2.duration, audioSec: a2.duration, audioBytes: a2.size };
  return { video, audio, actions, before, probe, check: checkKlingInputs(probe, C) };
}

// ---------------- Live ----------------
async function live(plan, registry, args, deps = {}) {
  const env = deps.env || process.env;
  const exec = deps.exec || defaultExec;
  const keys = keysFromEnv(registry, env);
  const pv = deps.pv || await createProviders({ registry, profile: plan.profile, keys, direct: true, timeoutMs: 180000 });
  const est = deps.skipEstimate ? { errors: [], pilot_core_total_usd: 0 } : await dryRun(plan, registry, { branches: args.branches, controls: args.controls });
  if (est.errors.length) throw new Error("Dry-run còn lỗi — không chạy live:\n" + est.errors.join("\n"));
  if (est.pilot_core_total_usd > args.budgetUsd) throw new Error(`Ước tính $${est.pilot_core_total_usd} vượt trần --budget-usd ${args.budgetUsd}`);
  const refBlob = deps.refBlob || (async (k) => new Blob([await readFile(plan.refs[k])], { type: "image/png" }));
  const outDir = deps.outDir || path.join(args.out, "live_" + Date.now()); await mkdir(outDir, { recursive: true });
  const log = new LiveLog(path.join(outDir, "live_log.json"));
  const qc = [];
  const say = (m) => !args.quiet && console.log(m);
  const save = async (name, blob) => { if (!blob) return null; const f = path.join(outDir, name); await writeFile(f, Buffer.from(await blob.arrayBuffer())); return f; };
  const M = (id) => registry.models[id] || {};
  const overBudget = (c) => log.total + (c || 0) > args.budgetUsd;
  const qcFile = async (shot, variant, kind, file, ref) => {
    const row = { shot_id: shot.id, variant_id: variant, kind, file: path.relative(outDir, file) };
    try { row.loudness_raw = await measureLoudness(file, { exec, registry }); } catch (e) { row.loudness_raw = { error: e.message }; }
    try { row.loudness_normalized = await normalizeAndMeasure(file, file.replace(/\.[^.]+$/, "") + "_norm.wav", { exec, registry }); } catch (e) { row.loudness_normalized = { error: e.message }; }
    if (ref) { try { row.asr = await runAsr(file, { ...ref, env, exec, registry, pvFactory: deps.pvFactory }); } catch (e) { row.asr = { status: "error", error: e.message }; } }
    qc.push(row);
    await writeFile(path.join(outDir, "qc_gate1.json"), JSON.stringify(qc, null, 2));
    return row;
  };
  for (const sh of plan.shots) {
    const ref = sh.dialogue ? { expected: splitSfx(sh.dialogue.line, registry).speechText, names: asrNames(plan, sh.dialogue.line), keywords: sh.dialogue.keywords || [] } : null;
    // 1) keyframe
    let kf = null;
    const kCost = estimateCost(M(sh.keyframe.model), { images: 1 });
    if (overBudget(kCost)) await log.add({ shot_id: sh.id, step: "keyframe", endpoint: sh.keyframe.model, status: "skipped_budget" });
    else {
      const r = await runStep(log, { shot_id: sh.id, step: "keyframe", endpoint: M(sh.keyframe.model).endpoint, cost_usd: kCost }, async (onSubmit) =>
        pv.image({ prompt: charPrompt(plan, sh), refImages: await Promise.all(sh.keyframe.refs.map(refBlob)), faceLock: true, purpose: "keyframe", model: sh.keyframe.model, seed: 7, onSubmit }));
      if (r.ok) { kf = r.result; await save(`${sh.id}_keyframe.jpg`, kf.blob); }
    }
    // 2) TTS đối chứng: MiniMax Speech 2.6 HD vs Gemini 3.8 Flash TTS (B7)
    const tts = {};
    if (sh.dialogue) {
      const ch = plan.characters[sh.dialogue.who] || {};
      for (const tm of (sh.matrix.tts || []).filter((x) => LIVE_TTS.includes(x))) {
        const c = estimateCost(M(tm), { chars: (ref.expected || "").length, episodes: 0 }) || 0;
        if (overBudget(c)) { await log.add({ shot_id: sh.id, variant_id: tm, step: "tts", endpoint: M(tm).endpoint, status: "skipped_budget" }); continue; }
        const r = await runStep(log, { shot_id: sh.id, variant_id: tm, step: "tts", endpoint: M(tm).endpoint, cost_usd: c }, (onSubmit) =>
          pv.tts({ model: tm, text: sh.dialogue.line, role: ch.role, emotion: sh.dialogue.emo, pronunciationDict: ch.tone_list, onSubmit }));
        if (!r.ok) continue;
        const ext = tm === LIP_TTS ? "mp3" : "wav";
        const f = await save(`${sh.id}_tts_${tm.replace(/[^a-z0-9.]+/gi, "_")}.${ext}`, r.result.blob);
        tts[tm] = { file: f, url: r.result.url, result: r.result };
        if (f) await qcFile(sh, "tts:" + tm, "tts", f, ref);
      }
    }
    // 3) biến thể video (+ LipSync) — lỗi biến thể nào chỉ dừng biến thể đó
    for (const v of sh.matrix.video || []) {
      if (v.branch === "control" && !args.controls) continue;
      if (v.branch !== "both" && v.branch !== "control" && !args.branches.includes(v.branch)) continue;
      try {
        const vm = M(v.video);
        if (!vm.endpoint) { await log.add({ shot_id: sh.id, variant_id: v.id, step: "video", status: "skipped", error: "endpoint chưa xác minh" }); continue; }
        const r2v = /reference-to-video/.test(v.video);
        if (!r2v && !kf) { await log.add({ shot_id: sh.id, variant_id: v.id, step: "video", endpoint: vm.endpoint, status: "skipped", error: "thiếu keyframe (bước keyframe lỗi)" }); continue; }
        const vc = estimateCost(vm, { seconds: sh.duration_s, inputImages: r2v ? (v.refs || []).length : 1, resolution: vm.resolution });
        if (overBudget(vc)) { await log.add({ shot_id: sh.id, variant_id: v.id, step: "video", endpoint: vm.endpoint, status: "skipped_budget" }); continue; }
        const vr = await runStep(log, { shot_id: sh.id, variant_id: v.id, step: "video", endpoint: vm.endpoint, cost_usd: vc }, async (onSubmit) =>
          pv.video({ model: v.video, image: kf?.url || kf?.blob, refImages: await Promise.all((v.refs || []).map(refBlob)), refNames: refNamesOf(plan, sh, v), prompt: variantPrompt(sh, v), duration: sh.duration_s, nativeAudio: !!v.native_audio, dialogue: v.native_audio && ref ? ref.expected : null, download: true, onSubmit, onStatus: (s) => say(`[${sh.id}/${v.id}] video ${s}`) }));
        if (!vr.ok) continue;
        const vf = await save(`${sh.id}_${v.id}_video.mp4`, vr.result.blob);
        if (vf && v.native_audio) await qcFile(sh, v.id, "video_native_audio", vf, ref);
        if (v.lipsync && sh.dialogue) {
          const t = tts[LIP_TTS];
          if (!t?.file) { await log.add({ shot_id: sh.id, variant_id: v.id, step: "lipsync", status: "skipped", error: "thiếu giọng MiniMax (bước TTS lỗi)" }); continue; }
          const prep = await (deps.prepareKling || prepareKlingInputs)(vf, t.file, { exec, constraints: M(v.lipsync).input_constraints, outDir });
          await log.add({ shot_id: sh.id, variant_id: v.id, step: "kling_precheck", status: prep.check.ok ? "done" : "error", error: prep.check.ok ? null : prep.check.issues.map((i) => i.msg).join("; "), extra: { actions: prep.actions, probe: prep.probe } });
          if (!prep.check.ok) continue;
          const lc = estimateCost(M(v.lipsync), { seconds: prep.probe.videoSec || sh.duration_s });
          if (overBudget(lc)) { await log.add({ shot_id: sh.id, variant_id: v.id, step: "lipsync", status: "skipped_budget" }); continue; }
          const videoIn = prep.video === vf ? vr.result.url : new Blob([await readFile(prep.video)], { type: "video/mp4" });
          const audioIn = prep.audio === t.file ? t.url : new Blob([await readFile(prep.audio)], { type: "audio/mpeg" });
          const lr = await runStep(log, { shot_id: sh.id, variant_id: v.id, step: "lipsync", endpoint: M(v.lipsync).endpoint, cost_usd: lc }, (onSubmit) =>
            pv.lipsync({ model: v.lipsync, video: videoIn, audio: audioIn, seconds: Math.round(prep.probe.videoSec || sh.duration_s), probe: prep.probe, onSubmit, onStatus: (s) => say(`[${sh.id}/${v.id}] lipsync ${s}`) }));
          if (!lr.ok) continue;
          const lf = await save(`${sh.id}_${v.id}_lipsync.mp4`, lr.result.blob);
          if (lf) await qcFile(sh, v.id, "lipsync", lf, ref);
        }
      } catch (e) {
        await log.add({ shot_id: sh.id, variant_id: v.id, step: "variant", status: "error", error: String(e.message || e).slice(0, 500) });
      }
    }
  }
  await writeFile(path.join(outDir, "live_report.md"), liveMarkdown(plan, log, qc));
  return { outDir, total_usd: log.total, steps: log.entries.length, errors: log.entries.filter((e) => e.status === "error").length, qc };
}
export { live as runLive };

function liveMarkdown(plan, log, qc) {
  const L = [`# ${plan.title} — kết quả LIVE`, "", `Tổng chi phí ghi nhận: **$${log.total}** · ${log.entries.length} bước · lỗi: ${log.entries.filter((e) => e.status === "error").length}`, "", "## QC Cổng 1 (LUFS/True Peak: ffmpeg ebur128 · ASR: Whisper)", "", "| Shot | Biến thể | Loại | LUFS gốc | TP gốc | LUFS chuẩn hóa | TP chuẩn hóa | ASR khớp từ | Tên nhân vật | Đạt |", "|---|---|---|---|---|---|---|---|---|---|"];
  for (const q of qc) {
    const a = q.asr || {};
    const asrCell = a.status === "measured" ? `${Math.round(a.word_accuracy * 100)}% (${a.engine})` : a.status ? `chưa đo — ${a.reason || a.error || a.status}` : "—";
    L.push(`| ${q.shot_id} | ${q.variant_id} | ${q.kind} | ${q.loudness_raw?.lufs ?? "?"} | ${q.loudness_raw?.true_peak_dbtp ?? "?"} | ${q.loudness_normalized?.lufs ?? "?"} | ${q.loudness_normalized?.true_peak_dbtp ?? "?"} | ${asrCell} | ${a.status === "measured" ? `${Math.round(a.names_match_ratio * 100)}%` : "—"} | ${q.loudness_normalized?.pass && (a.status ? a.pass : true) ? "✅" : "❌/chờ đo"} |`);
  }
  L.push("", "## Nhật ký bước (live_log.json)", ...log.entries.map((e) => `- ${e.timestamp} · ${e.shot_id || ""}/${e.variant_id || ""} · ${e.step} · ${e.status}${e.request_id ? ` · request ${e.request_id}` : ""} · $${e.cost_usd}${e.error ? ` · ${e.error}` : ""}`));
  return L.join("\n") + "\n";
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const args = parseArgs(argv);
  const registry = await loadRegistry(path.join(ROOT, "providers/registry.json"));
  const plan = JSON.parse(await readFile(args.plan, "utf8"));
  if (args.live) {
    const why = liveBlockers(env, registry);
    if (why.length) { console.error("⛔ CHẶN --live:\n- " + why.join("\n- ")); return 2; }
    const r = await live(plan, registry, args, { env });
    console.log(`✅ Live xong: ${r.steps} bước (${r.errors} lỗi), chi phí ghi nhận $${r.total_usd}. Kết quả: ${r.outDir}`);
    return r.errors ? 3 : 0;
  }
  const rep = await dryRun(plan, registry, { branches: args.branches, controls: args.controls });
  await mkdir(args.out, { recursive: true });
  await writeFile(path.join(args.out, "dry_run_report.json"), JSON.stringify(rep, null, 2));
  await writeFile(path.join(args.out, "dry_run_report.md"), toMarkdown(rep, plan));
  if (!args.quiet) {
    console.log(toMarkdown(rep, plan));
    console.log(`Báo cáo: ${path.relative(ROOT, path.join(args.out, "dry_run_report.md"))} · ${rep.errors.length} lỗi · 0đ (không gọi API)`);
  }
  return rep.errors.length ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((c) => process.exit(c), (e) => { console.error("Lỗi:", e instanceof LicenseGateError ? e.message : e.message); process.exit(1); });
}
