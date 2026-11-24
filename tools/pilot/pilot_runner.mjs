#!/usr/bin/env node
// PiToon Pilot 3 shot — harness đối chứng Nhánh A (Grok native audio) vs Nhánh B (MiniMax + Kling LipSync).
// Mặc định --dry-run (0đ): kiểm registry, License Gate, payload từng shot, tách SFX, ước tính chi phí.
// --live CHỈ chạy khi: PITOON_PILOT_LIVE_CONFIRM=TOI_DONG_Y_CHI_PHI_PILOT + FAL_KEY + GEMINI_API_KEY (đọc từ process.env).
// Không bao giờ in/lưu key.
import { readFile, writeFile, mkdir, access } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { createProviders, loadRegistry, keysFromEnv, estimateEpisode, assertModelAllowed, splitSfx, estimateCost, LicenseGateError } from "../../providers/index.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../..");
const CONFIRM = "TOI_DONG_Y_CHI_PHI_PILOT";

export function parseArgs(argv) {
  const a = { live: false, dryRun: true, plan: path.join(HERE, "pilot_3shot_thao_sisters.json"), out: path.join(HERE, "out"), budgetUsd: 5, branches: ["branch_a_grok_native", "branch_b_minimax_kling"], quiet: false };
  for (let i = 0; i < argv.length; i++) {
    const x = argv[i];
    if (x === "--live") { a.live = true; a.dryRun = false; }
    else if (x === "--dry-run") { a.live = false; a.dryRun = true; }
    else if (x === "--plan") a.plan = path.resolve(argv[++i]);
    else if (x === "--out") a.out = path.resolve(argv[++i]);
    else if (x === "--budget-usd") a.budgetUsd = +argv[++i];
    else if (x === "--branch") a.branches = argv[++i].split(",");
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

export async function dryRun(plan, registry, { branches } = {}) {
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
    // 1) keyframe khóa mặt
    const kmod = gate(sh.keyframe.model, "image");
    const refs = sh.keyframe.refs.map((r) => plan.refs[r]);
    if (kmod) {
      try {
        const kr = await pv.image({ prompt: `${sh.keyframe.prompt}\nCharacters: ${sh.characters.map((c) => `${c}: ${plan.characters[c].look}`).join("; ")}. ${plan.style}`, refImages: refs, faceLock: !!sh.keyframe.face_lock, purpose: "keyframe", model: sh.keyframe.model, seed: 7 });
        rec.steps.push({ step: "keyframe", model: kr.meta.model, cost_usd: kr.meta.cost_usd, safe_zone_9x16: kr.meta.safe_zone_9x16, refs: kr.meta.refs });
        if (!kr.meta.request.input.prompt.includes(registry.framing.safe_zone_9x16_rule)) errors.push(`${sh.id}: prompt keyframe thiếu quy tắc vùng an toàn 9:16`);
      } catch (e) { errors.push(`${sh.id} keyframe: ${e.message}`); }
    }
    const keyCost = rec.steps.find((s) => s.step === "keyframe")?.cost_usd || 0;
    // 2) thoại: tách SFX + payload TTS cho ma trận giọng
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
          const role = plan.characters[sh.dialogue.who]?.role;
          const r = await pv.tts({ text: sh.dialogue.line, role, emotion: sh.dialogue.emo, model: tm, pronunciationDict: plan.characters[sh.dialogue.who]?.pronunciation });
          const needConsent = (m.requires || []).includes("parent_consent_id");
          if (needConsent) rec.tts_matrix.push({ model: tm, status: "needs_consent", note: "cần mẫu giọng bé thật 3–8s + parent_consent_id", cost_usd: r.meta.cost_usd });
          else if (!r.meta.wired) rec.tts_matrix.push({ model: tm, status: "needs_setup", note: "endpoint chưa xác minh / cần key tùy chọn", cost_usd: r.meta.cost_usd, chars: r.meta.chars });
          else rec.tts_matrix.push({ model: tm, voice: r.meta.voice, cost_usd: r.meta.cost_usd, chars: r.meta.chars, dry_payload_ok: true });
        } catch (e) {
          if (e.code === "NOT_WIRED" || e.code === "NO_CONSENT") { warnings.push(`${sh.id} ${tm}: ${e.message}`); rec.tts_matrix.push({ model: tm, status: "needs_setup", note: e.message }); }
          else errors.push(`${sh.id} tts ${tm}: ${e.message}`);
        }
      }
    }
    // 3) video + lipsync theo nhánh
    for (const v of sh.matrix.video || []) {
      if (branches && v.branch !== "control" && v.branch !== "both" && !branches.includes(v.branch)) continue;
      const vm = gate(v.video, "video");
      if (!vm) continue;
      const nImg = /reference-to-video/.test(v.video) ? (v.refs || []).length : 1;
      let vcost = estimateCost(vm, { seconds: sh.duration_s, inputImages: nImg });
      try {
        if (vm.endpoint) {
          const vr = await pv.video({ model: v.video, image: "<keyframe>", refImages: (v.refs || []).map((r) => plan.refs[r]), prompt: sh.motion, duration: sh.duration_s, nativeAudio: !!v.native_audio, dialogue: v.native_audio ? speech?.speechText : null });
          vcost = vr.meta.cost_usd;
        }
      } catch (e) { errors.push(`${sh.id} video ${v.video}: ${e.message}`); }
      const row = { video: v.video, native_audio: !!v.native_audio, video_cost_usd: vcost, keyframe_cost_usd: keyCost };
      if (v.alt_video) { const am = gate(v.alt_video, "video"); if (am) row.alt_video = { model: v.alt_video, cost_usd: estimateCost(am, { seconds: sh.duration_s, inputImages: 1 }) }; }
      if (v.lipsync) {
        const lm = gate(v.lipsync, "lipsync");
        if (lm) {
          try {
            const lr = await pv.lipsync({ model: v.lipsync, seconds: sh.duration_s });
            row.lipsync = { model: v.lipsync, cost_usd: lr.meta.cost_usd, estimated_latency_sec: lr.meta.estimated_latency_sec, poll_timeout_sec: lr.meta.poll_timeout_sec, transport: lr.meta.request.transport };
          } catch (e) { errors.push(`${sh.id} lipsync: ${e.message}`); }
        }
        const tts = (rec.tts_matrix || []).find((t) => t.model === "fal-ai/minimax/speech-2.6-hd");
        row.tts = tts ? { model: tts.model, cost_usd: tts.cost_usd } : null;
      }
      row.total_usd = r4(keyCost + (vcost || 0) + (row.lipsync?.cost_usd || 0) + (row.tts?.cost_usd || 0));
      row.est_wall_time_sec = (vm.estimated_latency_sec || 120) + (row.lipsync?.estimated_latency_sec || 0);
      rec.branches[v.id] = { branch: v.branch, ...row };
    }
    shots.push(rec);
  }
  // Tổng pilot: mỗi biến thể chạy 1 lần (ma trận đầy đủ)
  let pilotTotal = 0;
  for (const s of shots) {
    pilotTotal += s.steps.reduce((a, x) => a + (x.cost_usd || 0), 0);
    for (const b of Object.values(s.branches)) pilotTotal += (b.video_cost_usd || 0) + (b.lipsync?.cost_usd || 0) + (b.alt_video?.cost_usd || 0);
    for (const t of s.tts_matrix || []) pilotTotal += t.cost_usd || 0;
  }
  const ep = estimateEpisode(registry, "pro-api");
  const e = registry.profiles["pro-api"].episode_model;
  const lipsyncPerSecondAlt = r4(0.014 * e.lipsync_seconds);
  const lipLine = ep.lines.find((l) => /LipSync/.test(l.item));
  const ttsLine = ep.lines.find((l) => /Giọng/.test(l.item));
  const decisionScenario = r4(ep.usd - lipLine.usd + lipsyncPerSecondAlt - ttsLine.usd + registry.models["gemini-3.8-flash-tts"].pricing.usd);
  return {
    mode: "dry-run", cost_vnd_per_usd: registry.fx_vnd_per_usd, errors, warnings: [...new Set(warnings)], shots,
    pilot_matrix_total_usd: r4(pilotTotal), pilot_matrix_total_vnd: Math.round(pilotTotal * registry.fx_vnd_per_usd),
    episode_estimate_pro_api: ep,
    episode_scenarios: {
      registry_unit_prices_usd: ep.usd,
      decision_section1_usd: registry.profiles["pro-api"].cost_usd_per_episode_3min,
      decision_formula_recomputed_usd: decisionScenario,
      note: "decision_formula_recomputed = Gemini TTS $0,05 + Kling $0,014/s (cách tính §1). registry = MiniMax $0,10/1K ký tự + Kling $0,014/5s (cập nhật mới). Chốt bằng hóa đơn Pilot.",
    },
  };
}

function toMarkdown(rep, plan) {
  const L = [`# ${plan.title}`, "", `Chế độ: **${rep.mode}** · cấu hình \`${plan.profile}\` · lỗi: **${rep.errors.length}** · cảnh báo: ${rep.warnings.length}`, ""];
  for (const s of rep.shots) {
    L.push(`## ${s.id} — ${s.title} (${s.duration_s}s)`);
    for (const st of s.steps) L.push(`- ${st.step}: \`${st.model}\` — $${st.cost_usd} · vùng an toàn 9:16: ${st.safe_zone_9x16 ? "có" : "không"} · ref: ${st.refs}`);
    if (s.speech_text !== undefined) L.push(`- Văn bản TTS: “${s.speech_text}” · SFX tách: ${(s.sfx_cues || []).map((c) => c.token + "→" + c.sfx).join(", ") || "—"}`);
    for (const t of s.tts_matrix || []) L.push(`  - TTS \`${t.model}\`: ${t.status ? `${t.status} — ${t.note}` : `$${t.cost_usd} (${t.chars} ký tự, giọng ${t.voice})`}`);
    for (const [id, b] of Object.entries(s.branches)) L.push(`- **${id}** (${b.branch}): video \`${b.video}\` $${b.video_cost_usd}${b.native_audio ? " · native audio" : ""}${b.lipsync ? ` · LipSync $${b.lipsync.cost_usd} (~${Math.round(b.lipsync.estimated_latency_sec / 60)} phút, timeout ${b.lipsync.poll_timeout_sec}s)` : ""}${b.alt_video ? ` · thay thế \`${b.alt_video.model}\` $${b.alt_video.cost_usd}` : ""} → tổng shot $${b.total_usd} · ~${Math.round(b.est_wall_time_sec / 60)} phút`);
    L.push("");
  }
  L.push(`## Tổng`, `- Toàn bộ ma trận Pilot (mỗi biến thể 1 lần): **$${rep.pilot_matrix_total_usd}** ≈ ${rep.pilot_matrix_total_vnd.toLocaleString("vi-VN")}đ`);
  L.push(`- Ước tính 1 tập 3 phút (pro-api, đơn giá registry): **$${rep.episode_scenarios.registry_unit_prices_usd}** · theo Bản chốt §1: $${rep.episode_scenarios.decision_section1_usd} · tính lại theo công thức §1: $${rep.episode_scenarios.decision_formula_recomputed_usd}`);
  for (const l of rep.episode_estimate_pro_api.lines) L.push(`  - ${l.item} (\`${l.model}\`): $${l.usd}`);
  if (rep.errors.length) L.push("", "## Lỗi", ...rep.errors.map((e) => "- " + e));
  if (rep.warnings.length) L.push("", "## Cảnh báo (cần xác minh trước khi live)", ...rep.warnings.map((e) => "- " + e));
  return L.join("\n") + "\n";
}

async function live(plan, registry, args) {
  const keys = keysFromEnv(registry, process.env);
  const pv = await createProviders({ registry, profile: plan.profile, keys, direct: true, timeoutMs: 180000 });
  const est = await dryRun(plan, registry, { branches: args.branches });
  if (est.errors.length) throw new Error("Dry-run còn lỗi — không chạy live:\n" + est.errors.join("\n"));
  if (est.pilot_matrix_total_usd > args.budgetUsd) throw new Error(`Ước tính $${est.pilot_matrix_total_usd} vượt trần --budget-usd ${args.budgetUsd}`);
  const refBlob = async (k) => new Blob([await readFile(plan.refs[k])], { type: "image/png" });
  const log = []; const outDir = path.join(args.out, "live_" + Date.now()); await mkdir(outDir, { recursive: true });
  const save = async (name, blob) => { if (blob) await writeFile(path.join(outDir, name), Buffer.from(await blob.arrayBuffer())); };
  for (const sh of plan.shots) {
    const refs = await Promise.all(sh.keyframe.refs.map(refBlob));
    const kf = await pv.image({ prompt: `${sh.keyframe.prompt}\nCharacters: ${sh.characters.map((c) => `${c}: ${plan.characters[c].look}`).join("; ")}. ${plan.style}`, refImages: refs, faceLock: true, purpose: "keyframe", model: sh.keyframe.model, seed: 7 });
    await save(`${sh.id}_keyframe.jpg`, kf.blob); log.push({ shot: sh.id, step: "keyframe", ...kf.meta });
    for (const v of sh.matrix.video || []) {
      if (v.branch !== "both" && !args.branches.includes(v.branch)) continue;
      const vm = registry.models[v.video];
      if (!vm.endpoint) { log.push({ shot: sh.id, variant: v.id, skipped: "endpoint chưa xác minh" }); continue; }
      const vr = await pv.video({ model: v.video, image: kf.url, refImages: await Promise.all((v.refs || []).map(refBlob)), prompt: sh.motion, duration: sh.duration_s, nativeAudio: !!v.native_audio, dialogue: v.native_audio && sh.dialogue ? splitSfx(sh.dialogue.line, registry).speechText : null, download: true, onStatus: (s) => !args.quiet && console.log(`[${sh.id}/${v.id}] video ${s}`) });
      await save(`${sh.id}_${v.id}_video.mp4`, vr.blob); log.push({ shot: sh.id, variant: v.id, step: "video", ...vr.meta, url: vr.url });
      if (v.lipsync && sh.dialogue) {
        const tr = await pv.tts({ model: "fal-ai/minimax/speech-2.6-hd", text: sh.dialogue.line, role: plan.characters[sh.dialogue.who].role, emotion: sh.dialogue.emo, pronunciationDict: plan.characters[sh.dialogue.who].pronunciation });
        await save(`${sh.id}_${v.id}_voice.mp3`, tr.blob); log.push({ shot: sh.id, variant: v.id, step: "tts", ...tr.meta, sfxCues: tr.sfxCues });
        const lr = await pv.lipsync({ model: v.lipsync, video: vr.url, audio: tr.url, seconds: sh.duration_s, onStatus: (s) => !args.quiet && console.log(`[${sh.id}/${v.id}] lipsync ${s}`) });
        await save(`${sh.id}_${v.id}_lipsync.mp4`, lr.blob); log.push({ shot: sh.id, variant: v.id, step: "lipsync", ...lr.meta, url: lr.url });
      }
    }
  }
  const total = log.reduce((a, x) => a + (x.cost_usd || 0), 0);
  await writeFile(path.join(outDir, "live_log.json"), JSON.stringify({ total_usd: r4(total), log }, null, 2));
  return { outDir, total_usd: r4(total), steps: log.length };
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const args = parseArgs(argv);
  const registry = await loadRegistry(path.join(ROOT, "providers/registry.json"));
  const plan = JSON.parse(await readFile(args.plan, "utf8"));
  if (args.live) {
    const why = liveBlockers(env, registry);
    if (why.length) { console.error("⛔ CHẶN --live:\n- " + why.join("\n- ")); return 2; }
    const r = await live(plan, registry, args);
    console.log(`✅ Live xong: ${r.steps} bước, chi phí ước tính $${r.total_usd}. Kết quả: ${r.outDir}`);
    return 0;
  }
  const rep = await dryRun(plan, registry, { branches: args.branches });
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
