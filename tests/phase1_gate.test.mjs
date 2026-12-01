// Cổng kiểm thử Pha 1 (node --test tests/phase1_gate.test.mjs) — 0đ, không gọi mạng thật.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { assertModelAllowed, assertSpeechPayloadClean, assertTechniqueAllowed, LicenseGateError } from "../providers/license-gate.js";
import { createProviders, loadRegistry, profileModels, estimateEpisode, checkProfileReady, keysFromEnv } from "../providers/index.js";
import { splitSfx } from "../providers/tts.js";
import { withSafeZone } from "../providers/image.js";
import { scoreTranscript } from "../providers/asr.js";
import worker, { handle, isAllowedOrigin } from "../worker/src/index.js";
import { main as pilotMain, liveBlockers, dryRun, runLive, LiveLog, parseEbur128, judgeLoudness, measureLoudness, runAsr, prepareKlingInputs, ffprobeInfo, asrNames, detectLocalAsr, LOCAL_ASR_SCRIPT } from "../tools/pilot/pilot_runner.mjs";
import { estimateCost, formatPrice, isRiffWav, pcm16ToWav, callWorkerRoute, nodeOriginHeader, falStorageUpload, isFalDataUriRejection } from "../providers/common.js";
import { buildVideoInput, ensureImageTags } from "../providers/video.js";
import { buildTtsPayload, buildGeminiTtsBody, buildToneList, geminiAudioToWav } from "../providers/tts.js";
import { checkKlingInputs, klingTargetSize } from "../providers/lipsync.js";
import { findOnomatopoeia } from "../providers/license-gate.js";
import { _resetRateLimit } from "../worker/src/index.js";
import { execFile, execFileSync } from "node:child_process";
import { mkdtemp, readdir, stat as fstat, access } from "node:fs/promises";
import { tmpdir } from "node:os";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const reg = await loadRegistry(path.join(ROOT, "providers/registry.json"));
const FAKE_KEY = "fk_TEST_SECRET_123456789";

// ---------- License Gate ----------
const BANNED = ["Xenova/mms-tts-vie", "F5-TTS-Vietnamese", "ZipVoice-Vietnamese-2500h", "FLUX.1-Kontext-Dev", "black-forest-labs/FLUX.1-Kontext-dev", "FLUX.1-dev", "FLUX.2-klein-9B", "FLUX.2-dev", "LivePortrait", "UNO", "edge-tts", "vi-VN-HoaiMyNeural", "Seed-VC", "Plachta/Seed-VC"];
for (const id of BANNED) {
  test(`License Gate chặn model cấm: ${id}`, () => {
    assert.throws(() => assertModelAllowed(id, {}, reg), (e) => e instanceof LicenseGateError && e.code === "BANNED_MODEL");
  });
}
test("Seed-VC client-side bị chặn; chỉ server tách biệt mới qua lớp cấm (vẫn phải có trong allowlist)", () => {
  assert.throws(() => assertModelAllowed("Seed-VC", { clientSide: true }, reg), LicenseGateError);
  assert.throws(() => assertModelAllowed("Seed-VC", { clientSide: false, serverIsolated: true }, reg), (e) => e.code === "NOT_ALLOWLISTED");
});
test("License Gate chặn model không có trong allowlist và nhãn giấy phép NC/GPL/ToS", () => {
  assert.throws(() => assertModelAllowed("gpt-6.1-sol", {}, reg), (e) => e.code === "NOT_ALLOWLISTED");
  const r2 = structuredClone(reg);
  r2.models["x-nc"] = { kind: "image", provider: "fal", license: "cc-by-nc" };
  r2.models["x-gpl"] = { kind: "tts", provider: "local", license: "gpl-3.0" };
  r2.models["x-tos"] = { kind: "tts", provider: "local", license: "tos-risk" };
  for (const id of ["x-nc", "x-gpl", "x-tos"]) assert.throws(() => assertModelAllowed(id, {}, r2), LicenseGateError);
});
test("License Gate chặn kỹ thuật cấm: rubberband, playbackRate_pitch_hack, GitHub Actions render", () => {
  for (const t of ["rubberband", "playbackRate_pitch_hack", "asetrate", "github_actions_user_render", "genMusic"]) assert.throws(() => assertTechniqueAllowed(t, reg), LicenseGateError);
});
test("License Gate cho qua toàn bộ model thương mại trong registry (cả 3 cấu hình)", () => {
  let n = 0;
  for (const p of Object.keys(reg.profiles)) for (const row of profileModels(reg, p)) { assert.equal(row.gate, "allowed", `${p}/${row.id}: ${row.reason}`); n++; }
  for (const id of Object.keys(reg.models)) { assert.doesNotThrow(() => assertModelAllowed(id, {}, reg), id); }
  assert.ok(n >= 25);
});
test("assertSpeechPayloadClean chặn pitch/formant, playbackRate ≠ 1, edge-tts, mms-tts-vie, tiếng cười trong văn bản", () => {
  const bad = [
    { text: "Chào", voice_setting: { voice_id: "Lovely_Girl", pitch: 3 } },
    { text: "Chào", playbackRate: 1.26 },
    { text: "Chào", audio: { playback_rate: 1.18 } },
    { text: "Chào", formant_shift: 1.15 },
    { text: "Chào", filter: "asetrate=52000,aresample=44100" },
    { text: "Chào", rubberband: true },
    { text: "Chào", engine: "edge-tts" },
    { text: "Chào", voice: "vi-VN-HoaiMyNeural" },
    { text: "Chào", model: "Xenova/mms-tts-vie" },
    { text: "Hì hì, chào bạn" },
  ];
  for (const p of bad) assert.throws(() => assertSpeechPayloadClean(p, {}, reg), LicenseGateError, JSON.stringify(p));
  assert.doesNotThrow(() => assertSpeechPayloadClean({ prompt: "Chào bạn", voice_setting: { voice_id: "Lovely_Girl", speed: 1, vol: 1, pitch: 0 }, playbackRate: 1 }, {}, reg));
});

// ---------- registry ----------
test("registry: 3 cấu hình đúng Bản chốt, pro-api mặc định phát hành, chuẩn âm thanh −14 LUFS / −1 dBTP", () => {
  assert.deepEqual(Object.keys(reg.profiles), ["free-hybrid", "pro-api", "flagship"]);
  const f = reg.profiles["free-hybrid"], p = reg.profiles["pro-api"], fl = reg.profiles.flagship;
  assert.equal(f.label, "Bản nháp xem trước (Animatic — 0đ)"); assert.equal(f.release_ready, false);
  assert.equal(f.draft_watermark, "BẢN NHÁP XEM TRƯỚC — KHÔNG DÙNG PHÁT HÀNH");
  assert.equal(p.default_for_release, true); assert.equal(p.release_ready, true); assert.equal(p.label, "Chuẩn thị trường (BYOK — ~455.000đ/tập 3 phút)");
  assert.equal(fl.label, "Cao cấp (BYOK — ~1,25 triệu đ/tập 3 phút)");
  assert.equal(f.stages.image.primary, "@cf/black-forest-labs/flux-2-klein-4b");
  assert.equal(p.stages.image.primary, "fal-ai/flux-2-pro/edit");
  assert.equal(p.stages.lipsync.primary, "fal-ai/kling-video/lipsync/audio-to-video");
  assert.equal(p.separate_sfx, true);
  assert.deepEqual(reg.recommended_keys, ["FAL_KEY", "GEMINI_API_KEY"]);
  assert.equal(reg.models["fal-ai/kling-video/lipsync/audio-to-video"].estimated_latency_sec, 720);
  assert.equal(reg.audio_standard.target_lufs, -14); assert.equal(reg.audio_standard.lufs_tolerance, 1); assert.equal(reg.audio_standard.max_true_peak_dbtp, -1.0);
  assert.equal(reg.qc_thresholds.audio.asr_word_accuracy_min, 0.95);
  assert.equal(reg.qc_thresholds.auto_retry.max_retries_per_shot, 2);
  const ids = reg.banned_models.map((b) => b.id);
  for (const id of ["Xenova/mms-tts-vie", "F5-TTS-Vietnamese", "ZipVoice-Vietnamese-2500h", "FLUX.1-Kontext-Dev", "FLUX.1-dev", "FLUX.2-klein-9B", "FLUX.2-dev", "LivePortrait", "UNO", "edge-tts", "Seed-VC"]) assert.ok(ids.includes(id), id);
  const tech = reg.banned_techniques.map((b) => b.id);
  for (const t of ["rubberband", "playbackRate_pitch_hack", "github_actions_user_render"]) assert.ok(tech.includes(t), t);
});
test("Ước tính chi phí tập 3 phút pro-api khớp bảng giá registry", () => {
  const e = estimateEpisode(reg, "pro-api");
  const line = (re) => e.lines.find((l) => re.test(l.item)).usd;
  assert.equal(line(/^Keyframe/), 55 * 0.075);
  assert.equal(line(/^Video/), 273 * 0.03 + 55 * 0.01);
  assert.equal(line(/^LipSync/), 26 * 10 * 0.014); // 169s/26 shot ≈ 6,5s → làm tròn 10s/shot
  assert.ok(Math.abs(e.usd - 17.5) < 0.1, String(e.usd)); assert.ok(Math.abs(e.vnd - 455000) <= 2000, String(e.vnd));
});

// ---------- adapters (fetch giả lập) ----------
function mockFetch(routes) {
  const calls = [];
  const f = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    for (const [re, fn] of routes) if (re.test(String(url))) return fn(String(url), init);
    return new Response(JSON.stringify({ error: { message: "no route " + url } }), { status: 404 });
  };
  f.calls = calls; return f;
}
const J = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { "Content-Type": "application/json" } });
const falRoutes = (outputs) => [
  [/\/requests\/[^/]+\/status$/, () => J({ status: "COMPLETED" })],
  [/\/requests\/[^/]+$/, (u) => J(outputs(u))],
  [/queue\.fal\.run\//, (u) => J({ request_id: "req_1" })],
  [/^https:\/\/cdn\.test\//, () => new Response(new Uint8Array([1, 2, 3]), { status: 200 })],
];
const contract = (r, { provider, model }) => {
  assert.ok("blob" in r && "url" in r && "text" in r && Array.isArray(r.sfxCues));
  for (const k of ["provider", "model", "seed", "cost_usd", "license"]) assert.ok(k in r.meta, k);
  if (provider) assert.equal(r.meta.provider, provider);
  if (model) assert.equal(r.meta.model, model);
};

test("adapter image (fal FLUX.2 pro edit): đúng contract, gắn vùng an toàn 9:16, khóa mặt cần ≥2 ref", async () => {
  const f = mockFetch(falRoutes(() => ({ images: [{ url: "https://cdn.test/a.jpg" }], seed: 42 })));
  const pv = await createProviders({ registry: reg, profile: "pro-api", keys: { FAL_KEY: FAKE_KEY }, workerUrl: "https://w.test", fetchImpl: f, pollMs: 5 });
  await assert.rejects(pv.image({ prompt: "two sisters", refImages: ["https://x/1.png"], faceLock: true, purpose: "keyframe" }), (e) => e.code === "NEED_REFS");
  const r = await pv.image({ prompt: "two sisters", refImages: ["https://x/1.png", "https://x/2.png"], faceLock: true, purpose: "keyframe", seed: 7 });
  contract(r, { provider: "fal", model: "fal-ai/flux-2-pro/edit" });
  assert.equal(r.meta.cost_usd, 0.075); assert.equal(r.meta.safe_zone_9x16, true); assert.ok(r.blob);
  const submit = f.calls.find((c) => /\/proxy\/fal\/queue\.fal\.run\/fal-ai\/flux-2-pro\/edit$/.test(c.url));
  assert.ok(submit, "gọi qua Worker proxy");
  assert.equal(submit.init.headers["X-Provider-Key"], FAKE_KEY);
  assert.ok(JSON.parse(submit.init.body).prompt.includes(reg.framing.safe_zone_9x16_rule));
  assert.ok(withSafeZone("x", reg).includes("9:16"));
});
test("adapter tts (MiniMax 2.6 HD): tách tiếng cười/động vật sang sfxCues, pitch=0, language_boost Vietnamese", async () => {
  const f = mockFetch(falRoutes(() => ({ audio: { url: "https://cdn.test/v.mp3" } })));
  const pv = await createProviders({ registry: reg, profile: "pro-api", keys: { FAL_KEY: FAKE_KEY }, workerUrl: "https://w.test", fetchImpl: f, pollMs: 5 });
  const r = await pv.tts({ text: "Hì hì, chú ếch kêu ộp ộp kìa! Ộp ộp! Meo meo, gâu gâu, ha ha, hí hí.", role: "child_girl", emotion: "happy" });
  contract(r, { provider: "fal", model: "fal-ai/minimax/speech-2.6-hd" });
  assert.deepEqual(r.sfxCues.map((c) => c.token), ["hì hì", "ộp ộp", "meo meo", "gâu gâu", "ha ha", "hí hí"]);
  assert.equal(r.text, "chú ếch kêu ộp ộp kìa!", "câu kể giữ nguyên, chỉ tách âm thanh đứng độc lập");
  const body = JSON.parse(f.calls.find((c) => /speech-2\.6-hd$/.test(c.url)).init.body);
  assert.equal(body.voice_setting.pitch, 0); assert.equal(body.language_boost, "Vietnamese"); assert.equal(body.voice_setting.voice_id, "Lovely_Girl");
  assert.ok(r.meta.cost_usd > 0);
  const s = splitSfx("Ha ha! Thảo Nguyên ơi.", reg); assert.equal(s.speechText, "Thảo Nguyên ơi."); assert.equal(s.sfxCues[0].type, "laugh");
});
test("adapter tts Gemini (free-hybrid): gọi thẳng Gemini (CORS ok) khi chưa có Worker, trả WAV", async () => {
  const pcm = Buffer.from(new Uint8Array(480)).toString("base64");
  const f = mockFetch([[/generativelanguage\.googleapis\.com\/v1beta\/models\/gemini-3\.8-flash-tts:generateContent$/, () => J({ candidates: [{ content: { parts: [{ inlineData: { mimeType: "audio/L16;rate=24000", data: pcm } }] } }] })]]);
  const pv = await createProviders({ registry: reg, profile: "free-hybrid", keys: { GEMINI_API_KEY: FAKE_KEY }, fetchImpl: f });
  const r = await pv.tts({ text: "Chào các bạn", role: "child_girl" });
  contract(r, { provider: "gemini", model: "gemini-3.8-flash-tts" });
  assert.equal(r.blob.type, "audio/wav"); assert.equal(f.calls[0].init.headers["x-goog-api-key"], FAKE_KEY);
});
test("adapter llm: Gemini 2.5 Flash JSON; lỗi rỗng ném lỗi rõ ràng (không fallback truyện mẫu)", async () => {
  const f = mockFetch([[/gemini-2\.5-flash:generateContent/, () => J({ candidates: [{ content: { parts: [{ text: '{"title":"A"}' }] } }] })]]);
  const pv = await createProviders({ registry: reg, profile: "pro-api", keys: { GEMINI_API_KEY: FAKE_KEY }, fetchImpl: f });
  const r = await pv.llm({ system: "s", user: "u" }); contract(r, { provider: "gemini", model: "gemini-2.5-flash" }); assert.equal(r.text, '{"title":"A"}');
  const f2 = mockFetch([[/generateContent/, () => J({ candidates: [] })]]);
  const pv2 = await createProviders({ registry: reg, profile: "pro-api", keys: { GEMINI_API_KEY: FAKE_KEY }, fetchImpl: f2 });
  await assert.rejects(pv2.llm({ system: "s", user: "u" }), /Gemini không trả kịch bản/);
  const pv3 = await createProviders({ registry: reg, profile: "pro-api", keys: {}, fetchImpl: f });
  await assert.rejects(pv3.llm({ system: "s", user: "u" }), (e) => e.code === "NO_KEY");
});
test("adapter video (Grok Imagine 1.5 trên fal) + lipsync (Kling, hàng đợi dài) đúng contract", async () => {
  const f = mockFetch(falRoutes((u) => (/kling-video/.test(u) ? { video: { url: "https://cdn.test/l.mp4" } } : { video: { url: "https://cdn.test/v.mp4" } })));
  const pv = await createProviders({ registry: reg, profile: "pro-api", keys: { FAL_KEY: FAKE_KEY }, workerUrl: "https://w.test", fetchImpl: f, pollMs: 5 });
  const v = await pv.video({ image: "https://x/k.jpg", prompt: "walk", duration: 6 });
  contract(v, { provider: "fal", model: "xai/grok-imagine-video/v1.5/lite/image-to-video" });
  assert.ok(Math.abs(v.meta.cost_usd - (6 * 0.03 + 0.01)) < 1e-9); assert.equal(v.url, "https://cdn.test/v.mp4");
  await assert.rejects(pv.video({ prompt: "walk", duration: 6 }), (e) => e.code === "NEED_IMAGE");
  const probe = { videoWidth: 1280, videoHeight: 720, videoSec: 6, audioSec: 3, audioBytes: 50000 };
  await assert.rejects(pv.lipsync({ video: v.url, audio: "https://cdn.test/v.mp3", seconds: 6 }), (e) => e.code === "KLING_NO_PROBE");
  const l = await pv.lipsync({ video: v.url, audio: "https://cdn.test/v.mp3", seconds: 6, probe });
  contract(l, { provider: "fal", model: "fal-ai/kling-video/lipsync/audio-to-video" });
  assert.ok(Math.abs(l.meta.cost_usd - 10 * 0.014) < 1e-9); assert.equal(l.meta.estimated_latency_sec, 720); assert.ok(l.meta.poll_timeout_sec >= 900);
  await assert.rejects(pv.lipsync({ video: "a", audio: "b", seconds: 12 }), (e) => e.code === "CLIP_LEN");
  const st = f.calls.filter((c) => /\/status$/.test(c.url));
  assert.ok(st.length >= 2 && st.every((c) => c.init.method === "GET"));
}, { timeout: 60000 });
test("adapter asr: chấm 100% tên nhân vật + ≥95% từ; free-hybrid video = parallax cục bộ 0đ", async () => {
  const ok = scoreTranscript("chào các bạn mình là thảo nguyên đây", { expected: "Chào các bạn! Mình là Thảo Nguyên đây!", names: ["Thảo Nguyên"] }, reg);
  assert.equal(ok.pass, true); assert.equal(ok.word_accuracy, 1);
  const bad = scoreTranscript("chào các bạn mình là thảo nguyễn đây", { expected: "Chào các bạn! Mình là Thảo Nguyên đây!", names: ["Thảo Nguyên"] }, reg);
  assert.equal(bad.pass, false); assert.deepEqual(bad.missing_names, ["Thảo Nguyên"]);
  const f = mockFetch([[/\/cf\/asr$/, () => J({ text: "xin chào" })]]);
  const pv = await createProviders({ registry: reg, profile: "free-hybrid", keys: {}, workerUrl: "https://w.test", fetchImpl: f, pollMs: 5 });
  const a = await pv.asr({ audio: new Uint8Array([1, 2]), seconds: 60, hints: ["Thảo My"] }); contract(a, { provider: "cf-ai" }); assert.equal(a.text, "xin chào");
  const v = await pv.video({ image: "x", duration: 6 }); contract(v, { model: "parallax-2.5d" }); assert.equal(v.meta.cost_usd, 0); assert.equal(pv.watermark, "BẢN NHÁP XEM TRƯỚC — KHÔNG DÙNG PHÁT HÀNH");
});
test("checkProfileReady báo thiếu key/Worker; keysFromEnv đọc từ biến môi trường", () => {
  const r = checkProfileReady(reg, "pro-api", {}, "");
  assert.equal(r.ok, false); assert.deepEqual(r.missingKeys, ["FAL_KEY", "GEMINI_API_KEY"]); assert.equal(r.needsWorker, true);
  assert.deepEqual(keysFromEnv(reg, { FAL_KEY: "a", GEMINI_API_KEY: "b", OTHER: "c" }), { FAL_KEY: "a", GEMINI_API_KEY: "b" });
});

// ---------- Worker ----------
const origFetch = globalThis.fetch;
const W = "https://pitoon-worker.test";
test("Worker: CORS allowlist cho GitHub Pages + localhost, chặn origin lạ", async () => {
  assert.ok(isAllowedOrigin("https://giaangroup-ui.github.io")); assert.ok(isAllowedOrigin("http://localhost:5173")); assert.ok(isAllowedOrigin("http://127.0.0.1:8080"));
  for (const o of ["https://evil.example", "https://giaangroup-ui.github.io.evil.com", "http://localhost.evil.com", "null", ""]) assert.equal(isAllowedOrigin(o), false, o);
  const pre = await handle(new Request(W + "/proxy/fal/queue.fal.run/x", { method: "OPTIONS", headers: { Origin: "https://giaangroup-ui.github.io" } }));
  assert.equal(pre.status, 204); assert.equal(pre.headers.get("Access-Control-Allow-Origin"), "https://giaangroup-ui.github.io");
  const bad = await handle(new Request(W + "/proxy/fal/queue.fal.run/x", { method: "POST", headers: { Origin: "https://evil.example", "X-Provider-Key": FAKE_KEY } }));
  assert.equal(bad.status, 403); assert.equal(bad.headers.get("Access-Control-Allow-Origin"), null);
  const h = await worker.fetch(new Request(W + "/health"), {}, {}); assert.equal(h.status, 200);
});
test("Worker: chặn host/provider ngoài allowlist (chống SSRF/open proxy)", async () => {
  let called = 0; globalThis.fetch = async () => { called++; return new Response("{}"); };
  try {
    const O = { Origin: "https://giaangroup-ui.github.io", "X-Provider-Key": FAKE_KEY };
    for (const p of ["/proxy/fal/evil.com/x", "/proxy/fal/api.x.ai/v1/x", "/proxy/xai/169.254.169.254/latest", "/proxy/evil/api.x.ai/x", "/proxy/fal/queue.fal.run@evil.com/x", "/proxy/gemini/localhost/x"]) {
      const r = await handle(new Request(W + p, { method: "POST", headers: O, body: "{}" }));
      assert.equal(r.status, 403, p);
    }
    assert.equal(called, 0);
  } finally { globalThis.fetch = origFetch; }
});
test("Worker: chuyển key đúng header upstream, KHÔNG echo/log X-Provider-Key", async () => {
  const logs = []; const ol = console.log, oe = console.error, ow = console.warn;
  console.log = console.error = console.warn = (...a) => logs.push(a.join(" "));
  let seen;
  globalThis.fetch = async (url, init) => { seen = { url, init }; return new Response(JSON.stringify({ request_id: "r1", echo: "ok" }), { status: 200, headers: { "Content-Type": "application/json", "Set-Cookie": "a=b", Authorization: "Key leaked" } }); };
  try {
    const r = await handle(new Request(W + "/proxy/fal/queue.fal.run/fal-ai/flux-2-pro/edit", { method: "POST", headers: { Origin: "https://giaangroup-ui.github.io", "X-Provider-Key": FAKE_KEY, "Content-Type": "application/json" }, body: JSON.stringify({ prompt: "x" }) }), { LOG_LEVEL: "debug" });
    assert.equal(r.status, 200);
    assert.equal(seen.url, "https://queue.fal.run/fal-ai/flux-2-pro/edit");
    assert.equal(seen.init.headers.Authorization, "Key " + FAKE_KEY);
    assert.ok(!("X-Provider-Key" in seen.init.headers));
    const txt = await r.text();
    const hdrs = JSON.stringify([...r.headers]);
    assert.ok(!txt.includes(FAKE_KEY) && !hdrs.includes(FAKE_KEY) && !hdrs.toLowerCase().includes("authorization") && !hdrs.toLowerCase().includes("set-cookie"));
    assert.ok(!logs.join("\n").includes(FAKE_KEY), "không log key");
    const nok = await handle(new Request(W + "/proxy/fal/queue.fal.run/x", { method: "POST", headers: { Origin: "http://localhost:8080" } }));
    assert.equal(nok.status, 401);
    const job = await handle(new Request(W + "/jobs/job_123456", { method: "PUT", headers: { Origin: "http://localhost:8080" }, body: JSON.stringify({ api_key: "x" }) }), { JOBS: { put: async () => {}, get: async () => null } });
    assert.equal(job.status, 400);
  } finally { globalThis.fetch = origFetch; console.log = ol; console.error = oe; console.warn = ow; }
  const src = await readFile(path.join(ROOT, "worker/src/index.js"), "utf8");
  assert.ok(!/console\.(log|error|warn)\([^)]*(X-Provider-Key|headers|key\b)/i.test(src));
});

// ---------- quét mã nguồn ----------
const SCAN = ["index.html", "tappham.js", "tools/pitoon_pipeline.py", "providers/llm.js", "providers/image.js", "providers/tts.js", "providers/video.js", "providers/lipsync.js", "providers/asr.js", "providers/common.js", "providers/index.js", "providers/boot.js", "worker/src/index.js", "tools/pilot/pilot_runner.mjs", "tools/line/export.py", "films/thao_sisters_v2/assemble_v2.py", "films/thao_sisters_v2/make_plan.py", "films/thao_sisters_v2/SHOT_PLAN_v2.json"];
const stripComments = (s, py) => py ? s.split("\n").filter((l) => !/^\s*#/.test(l)).join("\n").replace(/"""[\s\S]*?"""/g, "") : s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/[^\n]*/g, "$1");
test("Quét mã: 0 vết code thực thi mms-tts-vie / edge-tts / playbackRate hack / demoScript fallback / genMusic / 6 model ID ảo", async () => {
  const rules = [
    [/mms-tts/i, "mms-tts-vie"],
    [/edge[-_]tts|run\(\s*"edge|vi-VN-(HoaiMy|NamMinh)Neural/i, "edge-tts"],
    [/\.playbackRate\b|playbackRate\.value|playbackRate\s*=/, "playbackRate hack"],
    [/rubberband|asetrate/i, "rubberband/asetrate"],
    [/return\s+JSON\.stringify\(\s*demoScript\(\)\s*\)|catch[^{]*\{[^}]*demoScript\(\)/, "demoScript silent fallback"],
    [/\bgenMusic\b|createOscillator/, "genMusic oscillator"],
    [/gpt-6\.1-sol|claude-fable-5-1|gpt-image-2\.5-flare|dreamina-seedance-2-5-260628|kling-4\.0|H3-Max/, "model ID ảo"],
    [/Xenova\//, "Transformers.js MMS"],
  ];
  const hits = [];
  for (const f of SCAN) {
    const raw = await readFile(path.join(ROOT, f), "utf8");
    const code = stripComments(raw, f.endsWith(".py"));
    for (const [re, name] of rules) if (re.test(code)) hits.push(`${f}: ${name} (${(code.match(re) || [])[0]})`);
  }
  assert.deepEqual(hits, []);
  const html = await readFile(path.join(ROOT, "index.html"), "utf8");
  const demoCalls = html.replace(/function demoScript\(\)/g, "").match(/demoScript\(\)/g) || [];
  assert.equal(demoCalls.length, 1, "demoScript() chỉ được gọi trong loadDemo() (nút “Thử truyện mẫu”)");
  assert.ok(/function loadDemo\(\)\{[^}]*applyScript\(demoScript\(\)\)/.test(html));
  assert.ok(html.includes('src="providers/boot.js"'));
});

// ---------- Pilot ----------
test("Pilot dry-run: 0 lỗi, 2 nhánh A/B, Kling ~12 phút, tách SFX, dự toán lõi ≈ $2,1, không cần key", async () => {
  const plan = JSON.parse(await readFile(path.join(ROOT, "tools/pilot/pilot_3shot_thao_sisters.json"), "utf8"));
  const rep = await dryRun(plan, reg, { branches: ["branch_a_grok_native", "branch_b_minimax_kling"] });
  assert.deepEqual(rep.errors, []);
  assert.equal(rep.shots.length, 3);
  const s1 = rep.shots[0];
  assert.ok(s1.branches.grok15lite_i2v_native.native_audio); assert.equal(s1.branches.grok15lite_i2v_noaudio_kling.lipsync.estimated_latency_sec, 720);
  assert.deepEqual(s1.sfx_cues.map((c) => c.token), ["hì hì"]);
  assert.ok(Math.abs(rep.pilot_core_total_usd - 2.1) < 0.1, String(rep.pilot_core_total_usd));
  assert.ok(Math.abs(rep.episode_scenarios.registry_unit_prices_usd - 17.5) < 0.1);
});
test("Pilot --live bị chặn cứng khi thiếu xác nhận chi phí / FAL_KEY / GEMINI_API_KEY", async () => {
  assert.equal(liveBlockers({}, reg).length, 3);
  assert.equal(liveBlockers({ PITOON_PILOT_LIVE_CONFIRM: "TOI_DONG_Y_CHI_PHI_PILOT", FAL_KEY: "a" }, reg).length, 1);
  const oe = console.error; const errs = []; console.error = (...a) => errs.push(a.join(" "));
  try { assert.equal(await pilotMain(["--live", "--quiet"], { FAL_KEY: FAKE_KEY }), 2); } finally { console.error = oe; }
  assert.ok(!errs.join("").includes(FAKE_KEY));
});


// =====================================================================================
// HỒI QUY KIỂM DUYỆT PHA 1 (PI_BIEN_TAP_PHASE1_AUDIT_2026_11.md) — B1–B11 & P1–P5
// =====================================================================================
const PLAN = JSON.parse(await readFile(path.join(ROOT, "tools/pilot/pilot_3shot_thao_sisters.json"), "utf8"));
const near = (a, b, eps = 1e-9) => Math.abs(a - b) < eps;
const HAS_FFMPEG = (() => { try { execFileSync("ffmpeg", ["-version"], { stdio: "ignore" }); execFileSync("ffprobe", ["-version"], { stdio: "ignore" }); return true; } catch { return false; } })();
const sh = (cmd, args) => new Promise((res) => execFile(cmd, args, { maxBuffer: 64 << 20 }, (e, so, se) => res({ code: e ? (e.code ?? 1) : 0, stdout: String(so), stderr: String(se) })));
const gitFiles = execFileSync("git", ["ls-files"], { cwd: ROOT, encoding: "utf8" }).split("\n").filter(Boolean);

// ---------- B1 ----------
test("B1: pro-api video primary = Grok 1.5 LITE i2v; bảng giá 720p Lite $0,03/s+$0,01/ảnh · r2v $0,14/s · v1.5 full $0,14/s · v1 $0,07/s", () => {
  const M = reg.models;
  assert.equal(reg.profiles["pro-api"].stages.video.primary, "xai/grok-imagine-video/v1.5/lite/image-to-video");
  const lite = M["xai/grok-imagine-video/v1.5/lite/image-to-video"], full = M["xai/grok-imagine-video/v1.5/image-to-video"], r2v = M["xai/grok-imagine-video/v1.5/reference-to-video"], v1 = M["xai/grok-imagine-video/image-to-video"];
  assert.equal(lite.endpoint, "xai/grok-imagine-video/v1.5/lite/image-to-video");
  assert.deepEqual([lite.pricing.usd, lite.pricing.plus_per_input_image, lite.pricing.by_resolution["720p"]], [0.03, 0.01, 0.03]);
  assert.deepEqual([full.pricing.by_resolution["720p"], r2v.pricing.by_resolution["720p"], v1.pricing.by_resolution["720p"]], [0.14, 0.14, 0.07]);
  assert.ok(near(estimateCost(lite, { seconds: 6, inputImages: 1, resolution: "720p" }), 0.19));
  assert.ok(near(estimateCost(full, { seconds: 6, inputImages: 1, resolution: "720p" }), 0.85));
  assert.ok(near(estimateCost(r2v, { seconds: 6, inputImages: 2, resolution: "720p" }), 0.86));
  assert.ok(near(estimateCost(v1, { seconds: 6, inputImages: 1, resolution: "720p" }), 0.42));
  assert.equal(estimateCost(lite, { seconds: 6, resolution: "1080p" }), null, "độ phân giải chưa xác minh → null");
  assert.ok(!Object.keys(M).some((k) => /reference-to-video/.test(k) && /lite/.test(k)), "không có r2v Lite");
  for (const s of PLAN.shots) for (const v of s.matrix.video || []) {
    if (/lite/i.test(v.id)) assert.match(v.video, /\/lite\//, `${s.id}/${v.id} gắn nhãn lite phải gọi endpoint /lite/`);
    if (/\/lite\//.test(v.video)) assert.match(v.id, /lite/, `${s.id}/${v.id}`);
    assert.ok(!/^grok_lite_/.test(v.id), "bỏ tên cũ grok_lite_*");
  }
});

// ---------- B2 ----------
test("B2: Kling LipSync = Math.ceil(s/5)×5×$0,014 ($0,07/khối 5s); tập 3 phút ≈ $17,5 ≈ 455.000đ; Pilot lõi ≈ $2,1", async () => {
  const k = reg.models["fal-ai/kling-video/lipsync/audio-to-video"];
  assert.equal(k.pricing.unit, "per_second_ceil_block"); assert.equal(k.pricing.usd, 0.014); assert.equal(k.pricing.block_s, 5);
  for (const d of [0.5, 2, 4.9, 5, 5.1, 6, 9.99, 10]) assert.ok(near(estimateCost(k, { seconds: d }), Math.ceil(d / 5) * 5 * 0.014), String(d));
  assert.ok(near(estimateCost(k, { seconds: 5 }), 0.07)); assert.ok(near(estimateCost(k, { seconds: 6 }), 0.14));
  assert.match(formatPrice(k.pricing), /0,07\/khối 5s/);
  const e = estimateEpisode(reg, "pro-api"); assert.ok(Math.abs(e.usd - 17.5) < 0.1); assert.equal(reg.profiles["pro-api"].cost_vnd_per_episode_3min, 455000);
  const rep = await dryRun(PLAN, reg, { branches: ["branch_a_grok_native", "branch_b_minimax_kling"] });
  assert.ok(Math.abs(rep.pilot_core_total_usd - 2.1) < 0.1, String(rep.pilot_core_total_usd));
  for (const s of rep.shots) for (const b of Object.values(s.branches)) if (b.lipsync) { assert.equal(b.lipsync.billed_seconds, Math.ceil(s.duration_s / 5) * 5); assert.ok(near(b.lipsync.cost_usd, Math.ceil(s.duration_s / 5) * 5 * 0.014)); }
  const html = await readFile(path.join(ROOT, "index.html"), "utf8");
  assert.ok(html.includes("Math.ceil(sec/5)*5") && html.includes("$0,014"), "index.html hiển thị phí Kling làm tròn bội 5s");
  const runner = await readFile(path.join(ROOT, "tools/pilot/pilot_runner.mjs"), "utf8");
  assert.ok(!/0\.014 \* e\.lipsync_seconds/.test(runner), "bỏ công thức tính thiếu cũ");
});

// ---------- B3 ----------
test("B3: reference-to-video gửi reference_image_urls (≤7, không image_urls) + thẻ <IMAGE_0>/<IMAGE_1>", async () => {
  const m = reg.models["xai/grok-imagine-video/v1.5/reference-to-video"];
  const inp = buildVideoInput(m, "xai/grok-imagine-video/v1.5/reference-to-video", { prompt: "Two sisters read.", nativeAudio: true, dialogue: "Chị ơi", refNames: ["Thảo Nguyên", "Thảo My"] }, { refs: ["u0", "u1"] });
  assert.deepEqual(inp.reference_image_urls, ["u0", "u1"]); assert.ok(!("image_urls" in inp) && !("image_url" in inp));
  assert.ok(inp.prompt.includes("<IMAGE_0> = Thảo Nguyên") && inp.prompt.includes("<IMAGE_1> = Thảo My"));
  assert.equal(ensureImageTags("<IMAGE_0> left, <IMAGE_1> right", 2), "<IMAGE_0> left, <IMAGE_1> right", "đã đủ thẻ thì giữ nguyên");
  assert.throws(() => ensureImageTags("x", 8), (e) => e.code === "TOO_MANY_REFS");
  assert.throws(() => ensureImageTags("<IMAGE_2> x", 2), (e) => e.code === "BAD_IMAGE_TAG");
  const s2 = PLAN.shots.find((s) => s.id === "S2");
  assert.ok(s2.motion_r2v.includes("<IMAGE_0> is Thảo Nguyên") && s2.motion_r2v.includes("<IMAGE_1> is Thảo My"));
  const f = mockFetch(falRoutes(() => ({ video: { url: "https://cdn.test/v.mp4" } })));
  const pv = await createProviders({ registry: reg, profile: "pro-api", keys: { FAL_KEY: FAKE_KEY }, workerUrl: "https://w.test", fetchImpl: f, pollMs: 1 });
  await pv.video({ model: "xai/grok-imagine-video/v1.5/reference-to-video", refImages: ["https://x/tn.png", "https://x/tm.png"], refNames: ["Thảo Nguyên", "Thảo My"], prompt: s2.motion_r2v, duration: 6, nativeAudio: true });
  const body = JSON.parse(f.calls.find((c) => /reference-to-video$/.test(c.url)).init.body);
  assert.deepEqual(body.reference_image_urls, ["https://x/tn.png", "https://x/tm.png"]); assert.ok(!("image_urls" in body));
  assert.ok(body.prompt.includes("<IMAGE_0>") && body.prompt.includes("<IMAGE_1>"));
  await assert.rejects(pv.video({ model: "xai/grok-imagine-video/v1.5/reference-to-video", refImages: Array(8).fill("https://x/a.png"), prompt: "x" }), (e) => e.code === "NEED_REFS");
});

// ---------- B4 ----------
test("B4: Gemini TTS — RIFF/WAV giữ nguyên (không bọc 2 lần), PCM L16 mới bọc; voiceConfig.voice; multi-speaker đúng 2 vai", async () => {
  const riff = new Uint8Array(await pcm16ToWav(new Uint8Array(4800), 24000).arrayBuffer());
  assert.ok(isRiffWav(riff));
  const kept = geminiAudioToWav({ mimeType: "audio/wav", data: Buffer.from(riff).toString("base64") });
  assert.equal(kept.wrapped, false); assert.deepEqual(new Uint8Array(await kept.blob.arrayBuffer()), riff, "byte-for-byte, không WAV lồng WAV");
  const kept2 = geminiAudioToWav({ mimeType: "audio/L16;rate=24000", data: Buffer.from(riff).toString("base64") });
  assert.equal(kept2.wrapped, false, "magic RIFF thắng mime sai");
  const pcm = geminiAudioToWav({ mimeType: "audio/L16;codec=pcm;rate=24000", data: Buffer.from(new Uint8Array(480)).toString("base64") });
  assert.equal(pcm.wrapped, true); assert.equal((await pcm.blob.arrayBuffer()).byteLength, 44 + 480);
  const m = reg.models["gemini-3.8-flash-tts"];
  const one = buildGeminiTtsBody(m, { text: "Chào em", role: "child_girl_older" });
  assert.equal(one.generationConfig.speechConfig.voiceConfig.voice, "Kore"); assert.ok(!("prebuiltVoiceConfig" in one.generationConfig.speechConfig.voiceConfig));
  const two = buildGeminiTtsBody(m, { turns: [{ speaker: "Thảo Nguyên", text: "Em ơi!" }, { speaker: "Thảo My", text: "Dạ!" }, { speaker: "Thảo Nguyên", text: "Đọc nhé." }], speakers: [{ name: "Thảo Nguyên", role: "child_girl_older" }, { name: "Thảo My", role: "child_girl_younger" }] });
  assert.equal(two.contents[0].parts.length, 3);
  assert.deepEqual(two.contents[0].parts.map((p) => p.speechMetadata.speaker), ["Thảo Nguyên", "Thảo My", "Thảo Nguyên"]);
  assert.deepEqual(two.generationConfig.speechConfig.multiSpeakerVoiceConfig.speakerVoiceConfigs.map((x) => [x.speaker, x.voiceConfig.voice]), [["Thảo Nguyên", "Kore"], ["Thảo My", "Leda"]]);
  assert.throws(() => buildGeminiTtsBody(m, { turns: [{ speaker: "A", text: "x" }, { speaker: "B", text: "y" }, { speaker: "C", text: "z" }] }), (e) => e.code === "SPEAKERS");
  assert.throws(() => buildGeminiTtsBody(m, { turns: [{ speaker: "A", text: "x" }] }), (e) => e.code === "SPEAKERS");
  const f = mockFetch([[/gemini-3\.8-flash-tts:generateContent$/, () => J({ candidates: [{ content: { parts: [{ inlineData: { mimeType: "audio/wav", data: Buffer.from(riff).toString("base64") } }] } }] })]]);
  const pv = await createProviders({ registry: reg, profile: "pro-api", keys: { GEMINI_API_KEY: FAKE_KEY, FAL_KEY: "x" }, fetchImpl: f, direct: true });
  const r = await pv.tts({ model: "gemini-3.8-flash-tts", text: "Chị ơi, chú Kiến đội mũ đỏ kìa!", role: "child_girl_younger" });
  assert.equal(r.meta.wav_wrapped, false); assert.equal((await r.blob.arrayBuffer()).byteLength, riff.length);
  const sent = JSON.parse(f.calls[0].init.body); assert.ok(!("text" in sent)); assert.equal(sent.generationConfig.speechConfig.voiceConfig.voice, "Leda");
});

// ---------- B5 ----------
test("B5: MiniMax pronunciation_dict = { tone_list: [\"text/(pronunciation)\"] }; rỗng → bỏ trường; không bao giờ { tone }", () => {
  const m = reg.models["fal-ai/minimax/speech-2.6-hd"], id = "fal-ai/minimax/speech-2.6-hd";
  for (const d of [undefined, [], ["Thảo My"]]) assert.ok(!("pronunciation_dict" in buildTtsPayload(m, id, { text: "Chào", pronunciationDict: d })), JSON.stringify(d));
  const p = buildTtsPayload(m, id, { text: "Chào", pronunciationDict: ["Kiến/(kiến)", { text: "PiToon", pronunciation: "pi tun" }, "bad"] });
  assert.deepEqual(p.pronunciation_dict, { tone_list: ["Kiến/(kiến)", "PiToon/(pi tun)"] }); assert.ok(!("tone" in p.pronunciation_dict));
  assert.deepEqual(buildToneList([{ text: "x" }]), []);
});

// ---------- B6 ----------
function fakeEbur(I = -14.2, TP = -1.6) { return `[Parsed_ebur128_0] Summary:\n\n  Integrated loudness:\n    I:         ${I} LUFS\n    Threshold: -24.0 LUFS\n\n  Loudness range:\n    LRA:         3.0 LU\n\n  True peak:\n    Peak:       ${TP} dBFS\n`; }
const fakeExec = async (cmd, args) => {
  if (cmd === "ffprobe") return { code: 0, stdout: JSON.stringify({ streams: [{ codec_type: "video", width: 1280, height: 720 }], format: { duration: "6.0", size: "40000" } }), stderr: "" };
  if (cmd === "ffmpeg") { const out = args[args.length - 1]; if (out !== "-" && /\.(wav|mp3|mp4)$/.test(out)) await (await import("node:fs/promises")).writeFile(out, "x"); return { code: 0, stdout: "", stderr: fakeEbur() }; }
  return { code: 1, stdout: "", stderr: "?" };
};
function fakePv({ failVariant } = {}) {
  const calls = [];
  const res = (meta, url) => ({ blob: new Blob([new Uint8Array([1, 2, 3])]), url, text: null, sfxCues: [], meta });
  let n = 0;
  return {
    calls,
    image: async (o) => { calls.push(["image"]); await o.onSubmit?.("req_img_" + ++n); return res({ cost_usd: 0.075, request_id: "req_img_" + n }, "https://cdn.test/k.jpg"); },
    tts: async (o) => { calls.push(["tts", o.model]); if (o.model === "fal-ai/minimax/speech-2.6-hd") await o.onSubmit?.("req_tts_" + ++n); return res({ cost_usd: 0.004, request_id: o.model.includes("minimax") ? "req_tts_" + n : null }, "https://cdn.test/v.mp3"); },
    video: async (o) => {
      calls.push(["video", o.model, o.nativeAudio]);
      await o.onSubmit?.("req_vid_" + ++n);
      if (failVariant && o.model === failVariant.model && !!o.nativeAudio === failVariant.native && !failVariant.done) { failVariant.done = true; const e = new Error("fal HTTP 422: Unprocessable Entity"); e.request_id = "req_vid_" + n; throw e; }
      return res({ cost_usd: 0.19, request_id: "req_vid_" + n }, "https://cdn.test/v.mp4");
    },
    lipsync: async (o) => { calls.push(["lipsync", o.probe]); await o.onSubmit?.("req_lip_" + ++n); return res({ cost_usd: 0.14, request_id: "req_lip_" + n }, "https://cdn.test/l.mp4"); },
  };
}
test("B6: --live không sập toàn bộ khi 1 biến thể ném 422; live_log.json flush NGAY sau từng bước (timestamp, shot_id, variant_id, step, endpoint, request_id, cost_usd, status, error)", async () => {
  const out = await mkdtemp(path.join(tmpdir(), "pilot-"));
  const lf = path.join(out, "probe_log.json"); const L = new LiveLog(lf);
  await L.add({ shot_id: "S1", variant_id: "v", step: "video", endpoint: "e", request_id: "r1", cost_usd: 0.19, status: "done" });
  const j1 = JSON.parse(await readFile(lf, "utf8")); assert.equal(j1.log.length, 1, "ghi file ngay sau bước đầu tiên"); assert.equal(j1.total_usd, 0.19);
  for (const k of ["timestamp", "shot_id", "variant_id", "step", "endpoint", "request_id", "cost_usd", "status", "error"]) assert.ok(k in j1.log[0], k);
  const pv = fakePv({ failVariant: { model: "xai/grok-imagine-video/v1.5/lite/image-to-video", native: true } });
  const args = { branches: ["branch_a_grok_native", "branch_b_minimax_kling"], budgetUsd: 5, quiet: true, controls: false, out };
  const prepareKling = async (v, a) => ({ video: v, audio: a, actions: [], probe: { videoWidth: 1280, videoHeight: 720, videoSec: 6, audioSec: 2.5, audioBytes: 1000 }, check: { ok: true, issues: [] } });
  const r = await runLive(PLAN, reg, args, { pv, exec: fakeExec, prepareKling, refBlob: async () => new Blob([new Uint8Array([9])], { type: "image/png" }), skipEstimate: true, outDir: path.join(out, "live"), env: {} });
  const log = JSON.parse(await readFile(path.join(out, "live", "live_log.json"), "utf8")).log;
  const failed = log.filter((e) => e.shot_id === "S1" && e.variant_id === "grok15lite_i2v_native" && e.step === "video");
  assert.deepEqual(failed.map((e) => e.status), ["submitted", "submitted_billed"], "đã submit (tính tiền) rồi lỗi → vẫn ghi request_id + chi phí");
  assert.equal(failed[1].request_id, failed[0].request_id); assert.match(failed[1].error, /422/); assert.ok(near(failed[1].cost_usd, 0.19));
  assert.ok(log.some((e) => e.shot_id === "S3" && e.step === "video" && e.status === "done"), "biến thể khác + shot sau vẫn chạy tiếp");
  assert.ok(log.some((e) => e.shot_id === "S2" && e.variant_id === "grok15_r2v_native" && e.status === "done"));
  assert.ok(log.filter((e) => e.step === "lipsync" && e.status === "done").length === 2);
  assert.equal(r.errors, 0); assert.ok(r.total_usd > 0);
  assert.ok(log.every((e) => !String(JSON.stringify(e)).includes(FAKE_KEY)));
  const n = log.length; assert.ok(n >= 20, String(n));
});

// ---------- B7 ----------
test("B7: --live chạy thật Gemini 3.8 Flash TTS đối chứng MiniMax ở S1 & S2; QC tự động LUFS/True Peak (ebur128) + ASR chấm tên 100% & từ ≥95%", async () => {
  const out = await mkdtemp(path.join(tmpdir(), "pilot7-"));
  const pv = fakePv();
  const asrPv = async () => ({ asr: async () => ({ text: "em ơi mình cùng đọc truyện chú kiến nhé", meta: {} }) });
  const r = await runLive(PLAN, reg, { branches: ["branch_a_grok_native", "branch_b_minimax_kling"], budgetUsd: 5, quiet: true, controls: false, out }, { pv, exec: fakeExec, prepareKling: async (v, a) => ({ video: v, audio: a, actions: [], probe: { videoWidth: 1280, videoHeight: 720, videoSec: 6, audioSec: 2.5, audioBytes: 1 }, check: { ok: true, issues: [] } }), refBlob: async () => new Blob([new Uint8Array([9])]), skipEstimate: true, outDir: path.join(out, "live"), env: { PITOON_WORKER_URL: "https://w.test" }, pvFactory: asrPv });
  const tts = pv.calls.filter((c) => c[0] === "tts").map((c) => c[1]);
  assert.deepEqual(tts.filter((m) => m === "gemini-3.8-flash-tts").length, 2, "Gemini TTS chạy live ở S1 và S2");
  assert.deepEqual(tts.filter((m) => m === "fal-ai/minimax/speech-2.6-hd").length, 2);
  const qc = JSON.parse(await readFile(path.join(out, "live", "qc_gate1.json"), "utf8"));
  assert.ok(qc.some((q) => q.variant_id === "tts:gemini-3.8-flash-tts") && qc.some((q) => q.kind === "lipsync") && qc.some((q) => q.kind === "video_native_audio"));
  const s1 = qc.find((q) => q.shot_id === "S1" && q.variant_id === "tts:fal-ai/minimax/speech-2.6-hd");
  assert.equal(s1.loudness_raw.lufs, -14.2); assert.equal(s1.loudness_raw.true_peak_dbtp, -1.6); assert.equal(s1.loudness_raw.pass, true);
  assert.equal(s1.asr.status, "measured"); assert.equal(s1.asr.word_accuracy, 1); assert.equal(s1.asr.names_match_ratio, 1); assert.deepEqual(asrNames(PLAN, "Thảo My ơi, đọc đi!"), ["Thảo My"]); assert.deepEqual(asrNames(PLAN, PLAN.shots[0].dialogue.line), [], "tên người nói không bị coi là phải nghe thấy");
  assert.ok((await readFile(path.join(out, "live", "live_report.md"), "utf8")).includes("QC Cổng 1"));
  // hàm đơn vị
  assert.deepEqual(parseEbur128(fakeEbur(-13.3, -1.2)), { lufs: -13.3, true_peak_dbtp: -1.2 });
  assert.equal(judgeLoudness({ lufs: -16, true_peak_dbtp: -2 }, reg).pass, false); assert.equal(judgeLoudness({ lufs: -14.5, true_peak_dbtp: -0.5 }, reg).pass, false); assert.equal(judgeLoudness({ lufs: -13.2, true_peak_dbtp: -1.1 }, reg).pass, true);
  const tmpA = path.join(await mkdtemp(path.join(tmpdir(), "asr-")), "a.wav"); await (await import("node:fs/promises")).writeFile(tmpA.replace(".wav", "_asr16k.wav"), "RIFF");
  const bad = await runAsr(tmpA, { expected: "Chị ơi, chú Kiến đội mũ đỏ kìa!", names: ["Thảo My"], env: { PITOON_WORKER_URL: "https://w.test" }, exec: fakeExec, registry: reg, pvFactory: async () => ({ asr: async () => ({ text: "chị ơi chú kiến đội mũ đỏ kìa" }) }) });
  assert.equal(bad.names_match_ratio, 0); assert.equal(bad.pass, false, "thiếu tên nhân vật → trượt");
  const none = await runAsr(tmpA, { expected: "x", env: {}, exec: fakeExec, registry: reg }); assert.equal(none.status, "not_measured"); assert.match(none.reason, /PITOON_WORKER_URL/);
});
test("B7: đo LUFS/True Peak THẬT bằng ffmpeg ebur128 trên file audio", { skip: !HAS_FFMPEG && "không có ffmpeg" }, async () => {
  const d = await mkdtemp(path.join(tmpdir(), "lufs-")); const f = path.join(d, "tone.wav");
  await sh("ffmpeg", ["-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=4", "-af", "volume=-12dB", f]);
  const m = await measureLoudness(f, { registry: reg });
  assert.ok(Number.isFinite(m.lufs) && m.lufs < -5 && m.lufs > -40, String(m.lufs)); assert.ok(Number.isFinite(m.true_peak_dbtp));
});

// ---------- B8 ----------
test("B8: tiền kiểm tra Kling — 1280×704 bị bắt (pad → 1280×720), audio 1,8s bị bắt (apad ≥ 2,2s), > 5 MB / > 60s / video > 10s", () => {
  const c = checkKlingInputs({ videoWidth: 1280, videoHeight: 704, videoSec: 6, audioSec: 1.8, audioBytes: 30000 });
  assert.equal(c.ok, false); assert.deepEqual(c.issues.map((i) => i.code).sort(), ["AUDIO_TOO_SHORT", "VIDEO_TOO_SMALL"]);
  assert.deepEqual(klingTargetSize(1280, 704), { width: 1280, height: 720, mode: "pad" });
  assert.deepEqual(klingTargetSize(640, 360), { width: 1280, height: 720, mode: "scale" });
  assert.deepEqual(klingTargetSize(3840, 2160), { width: 1920, height: 1080, mode: "scale" });
  assert.equal(checkKlingInputs({ videoWidth: 1280, videoHeight: 720, videoSec: 6, audioSec: 2.4, audioBytes: 1e5 }).ok, true);
  assert.deepEqual(checkKlingInputs({ audioSec: 61, audioBytes: 6 * 1048576, videoSec: 11 }).issues.map((i) => i.code).sort(), ["AUDIO_TOO_BIG", "AUDIO_TOO_LONG", "VIDEO_DURATION"]);
});
test("B8: lipsync adapter từ chối đầu vào chưa chuẩn hóa (trước khi gửi request)", async () => {
  const f = mockFetch(falRoutes(() => ({ video: { url: "https://cdn.test/l.mp4" } })));
  const pv = await createProviders({ registry: reg, profile: "pro-api", keys: { FAL_KEY: FAKE_KEY }, workerUrl: "https://w.test", fetchImpl: f, pollMs: 1 });
  await assert.rejects(pv.lipsync({ video: "https://x/v.mp4", audio: "https://x/a.mp3", seconds: 6, probe: { videoWidth: 1280, videoHeight: 704, videoSec: 6, audioSec: 1.8, audioBytes: 1 } }), (e) => e.code === "KLING_INPUT" && e.issues.length === 2);
  assert.equal(f.calls.length, 0, "không gọi API khi đầu vào sai");
});
test("B8: prepareKlingInputs (ffprobe + ffmpeg THẬT): 1280×704 → 1280×720 pad, audio 1,8s → ≥ 2,2s", { skip: !HAS_FFMPEG && "không có ffmpeg" }, async () => {
  const d = await mkdtemp(path.join(tmpdir(), "kling-")); const v = path.join(d, "grok.mp4"), a = path.join(d, "line.mp3");
  await sh("ffmpeg", ["-y", "-f", "lavfi", "-i", "testsrc2=size=1280x704:rate=24:duration=3", "-pix_fmt", "yuv420p", "-c:v", "libx264", "-preset", "ultrafast", v]);
  await sh("ffmpeg", ["-y", "-f", "lavfi", "-i", "sine=frequency=300:duration=1.8", "-c:a", "libmp3lame", a]);
  const before = await ffprobeInfo(v); assert.deepEqual([before.width, before.height], [1280, 704]);
  const r = await prepareKlingInputs(v, a, { outDir: d });
  assert.equal(r.check.ok, true, JSON.stringify(r.check.issues)); assert.deepEqual([r.probe.videoWidth, r.probe.videoHeight], [1280, 720]);
  assert.ok(r.probe.audioSec >= 2.2 - 0.03, String(r.probe.audioSec)); assert.ok(r.actions.some((x) => x.mode === "pad") && r.actions.some((x) => /apad/.test(x.filter)));
}, { timeout: 60000 });

// ---------- B9 ----------
test("B9: repo sạch giọng edge-tts — 0 file wav/mp3 giọng cũ trong git, không còn ngoại lệ .gitignore, 0 HoaiMyNeural/pitch-formant trong cấu hình phim", async () => {
  assert.deepEqual(gitFiles.filter((f) => /^films\/.*\.(wav|mp3|m4a|ogg)$/i.test(f)), []);
  assert.deepEqual(gitFiles.filter((f) => f.startsWith("films/thao_sisters/audio/")), []);
  const gi = await readFile(path.join(ROOT, ".gitignore"), "utf8");
  assert.ok(!gi.includes("!films/thao_sisters/audio/voices")); assert.ok(gi.includes("films/thao_sisters/audio/"));
  const allow = new Set(["providers/registry.json", "providers/license-gate.js", "tools/license_gate.py", "tests/phase1_gate.test.mjs"]);
  const hits = [];
  for (const f of gitFiles.filter((f) => /\.(py|js|mjs|json|html|md|sh)$/.test(f) && !allow.has(f))) {
    const t = await readFile(path.join(ROOT, f), "utf8").catch(() => "");
    if (/HoaiMyNeural|NamMinhNeural/.test(t)) hits.push(f);
  }
  assert.deepEqual(hits, []);
  for (const f of ["films/thao_sisters_v2/make_plan.py", "films/thao_sisters_v2/SHOT_PLAN_v2.json", "films/thao_sisters_v2/assemble_v2.py"]) {
    const t = await readFile(path.join(ROOT, f), "utf8");
    assert.ok(!/"formant"\s*:|"pitch_hz"|\bformant=|"engine"\s*:\s*"vi-VN|src="edge"|"fallback"\s*:\s*"edge"|voice_fallback/.test(t), f);
  }
  const plan = JSON.parse(await readFile(path.join(ROOT, "films/thao_sisters_v2/SHOT_PLAN_v2.json"), "utf8"));
  assert.equal(plan.voice_plan.source, "providers/registry.json"); assert.equal(plan.voice_plan.no_pitch_formant_dsp, true);
});

// ---------- B10 ----------
const QUAR = ["films/thao_sisters/bible/TWO_SISTERS_APPROVED_MASTER.png", "films/thao_sisters/bible/thao_my_master_bust.png", "films/thao_sisters/bible/thao_my_model_sheet.png", "films/thao_sisters/bible/thao_my_wardrobe_sheet.png", "films/thao_sisters/bible/thao_my_body_360.png", "films/thao_sisters/bible/thao_my_body_front.png", "films/thao_sisters/bible/thao_my_portrait.png", "films/thao_sisters/bible/thao_nguyen_wardrobe_sheet.png", "films/thao_sisters/bible/thao_my_expressions.png", "films/thao_sisters/bible/thao_my_face_turnaround.png", "films/thao_sisters/refs/TWO_SISTERS_APPROVED_MASTER.png", "films/thao_sisters/refs/sheet_wardrobe.png", "films/thao_sisters/refs/sheet_faces_360.png"];
test("B10: 0 file Powerpuff trong git/Pages, bible.json áo trắng trơn, QUARANTINE_NOTE đủ 13 file + điều kiện tái nhập, provenance ref_TM", async () => {
  for (const f of QUAR) { assert.ok(!gitFiles.includes(f), f); await assert.rejects(access(path.join(ROOT, f)), f); }
  const bible = await readFile(path.join(ROOT, "films/thao_sisters/bible/bible.json"), "utf8");
  assert.ok(!/powerpuff/i.test(bible)); assert.ok(bible.includes("plain white T-shirt, no print"));
  for (const q of QUAR.map((x) => path.basename(x))) assert.ok(!JSON.parse(bible).characters.ThaoMy.refs.includes(q));
  const charText = [];
  for (const f of gitFiles.filter((f) => /^(films|tools\/pilot)\/.*\.json$/.test(f))) charText.push([f, await readFile(path.join(ROOT, f), "utf8")]);
  assert.deepEqual(charText.filter(([, t]) => /powerpuff/i.test(t.replaceAll("ref_TM_orig_powerpuff_backup.png", ""))).map(([f]) => f), [], "không mô tả nhân vật nào còn chuỗi Powerpuff");
  const note = await readFile(path.join(ROOT, "films/thao_sisters/bible/QUARANTINE_NOTE.md"), "utf8");
  for (const q of QUAR) assert.ok(note.includes(q), q);
  assert.ok(note.includes("/workspace/ref/pitoon_free/quarantine_powerpuff_orig/") && /SSIM ≥ 0,93/.test(note) && /[Pp]rovenance/.test(note) && /trắng trơn/.test(note));
  const arch = "/workspace/ref/pitoon_free/quarantine_powerpuff_orig";
  if (await access(arch).then(() => true, () => false)) { const n = (await readdir(path.join(arch, "bible"))).length + (await readdir(path.join(arch, "refs"))).length; assert.equal(n, 13); }
  const tm = PLAN.refs_provenance.TM;
  assert.equal(tm.derived_from, "/workspace/ref/pitoon_free/ai_research_tests/ref_TM_orig_powerpuff_backup.png"); assert.equal(tm.created, "2026-11-24");
  assert.match(tm.tool, /Grok Bot \(GenerateImage\)/); assert.deepEqual(tm.qc.face_ssim_vs_original, [0.944, 0.978]); assert.equal(tm.qc.approved_by, "Pi Biên Tập");
  assert.match(tm.copyright_note, /fal-ai\/flux-2-pro\/edit/);
});

// ---------- B11 + P5 ----------
const ORI = { Origin: "https://giaangroup-ui.github.io" };
function fakeAI() { const runs = []; return { runs, run: async (model, input) => { runs.push({ model, input }); if (/flux/.test(model)) return { image: "iVBORw0KGgo=" }; return { text: "xin chào", words: [] }; } }; }
test("B11: Worker /cf/image chỉ nhận multipart, chuyển đúng prompt/width/height/input_image_0..3 (Blob) sang env.AI.run({ multipart }) — không JSON base64", async () => {
  _resetRateLimit();
  const AI = fakeAI();
  const js = await handle(new Request(W + "/cf/image", { method: "POST", headers: { ...ORI, "Content-Type": "application/json" }, body: JSON.stringify({ prompt: "x", refs: ["data:image/png;base64,AA"] }) }), { AI });
  assert.equal(js.status, 415); assert.equal(AI.runs.length, 0);
  const fd = new FormData(); fd.append("prompt", "two sisters"); fd.append("width", "1344"); fd.append("height", "768"); fd.append("seed", "7");
  fd.append("input_image_0", new Blob([new Uint8Array([137, 80, 78, 71])], { type: "image/png" }), "a.png"); fd.append("input_image_1", new Blob([new Uint8Array([255, 216])], { type: "image/jpeg" }), "b.jpg");
  const r = await handle(new Request(W + "/cf/image", { method: "POST", headers: { ...ORI, "CF-Connecting-IP": "1.1.1.1" }, body: fd }), { AI });
  assert.equal(r.status, 200); const j = await r.json(); assert.equal(j.image_b64, "iVBORw0KGgo=");
  const run = AI.runs[0]; assert.equal(run.model, "@cf/black-forest-labs/flux-2-klein-4b");
  assert.ok(run.input.multipart && /^multipart\/form-data; boundary=/.test(run.input.multipart.contentType)); assert.ok(!("prompt" in run.input) && !("images" in run.input));
  const back = await new Request("http://x", { method: "POST", body: run.input.multipart.body, headers: { "content-type": run.input.multipart.contentType }, duplex: "half" }).formData();
  assert.equal(back.get("prompt"), "two sisters"); assert.equal(back.get("width"), "1344"); assert.equal(back.get("height"), "768"); assert.equal(back.get("seed"), "7");
  assert.ok(back.get("input_image_0") instanceof Blob && back.get("input_image_1") instanceof Blob); assert.equal(back.get("input_image_2"), null);
  assert.deepEqual([...new Uint8Array(await back.get("input_image_0").arrayBuffer())], [137, 80, 78, 71]);
  // phía gọi (providers/image.js) gửi FormData thật
  const f = mockFetch([[/\/cf\/image$/, () => J({ image_b64: "iVBORw0KGgo=", mime: "image/png" })]]);
  const pv = await createProviders({ registry: reg, profile: "free-hybrid", keys: {}, workerUrl: "https://w.test", fetchImpl: f });
  const img = await pv.image({ prompt: "x", refImages: [new Blob([new Uint8Array([1])], { type: "image/png" }), new Blob([new Uint8Array([2])], { type: "image/png" })], faceLock: true, purpose: "keyframe" });
  const sent = f.calls[0].init.body; assert.ok(sent instanceof FormData); assert.ok(sent.get("input_image_0") instanceof Blob && sent.get("input_image_1") instanceof Blob); assert.equal(f.calls[0].init.headers["Content-Type"], undefined, "để fetch tự đặt boundary");
  assert.equal(img.blob.type, "image/png");
  const readme = await readFile(path.join(ROOT, "worker/README.md"), "utf8");
  // 02/12/2026: Bản nháp không còn cần Worker → Pages push độc lập; Worker vẫn phải Deploy → Smoke test → mới dán URL vào app.
  assert.ok(/1\. \*\*Deploy Worker\*\*[\s\S]*2\. \*\*Smoke test Worker\*\*[\s\S]*3\. Rồi mới dán địa chỉ Worker/.test(readme));
  assert.ok(/KHÔNG còn bắt buộc Worker/.test(readme));
});
test("P5: Worker rate limit /cf/image & /cf/asr (429 + Retry-After), ASR multipart audio_b64 không vòng lặp base64; README ghi localStorage dùng chung + gỡ ffmpeg-core GPL ở Pha 3", async () => {
  _resetRateLimit();
  const AI = fakeAI(); const H = { ...ORI, "CF-Connecting-IP": "9.9.9.9" };
  const mk = () => { const fd = new FormData(); fd.append("prompt", "x"); return new Request(W + "/cf/image", { method: "POST", headers: H, body: fd }); };
  const st = []; for (let i = 0; i < 7; i++) st.push((await handle(mk(), { AI })).status);
  assert.deepEqual(st, [200, 200, 200, 200, 200, 200, 429]);
  const lim = await handle(mk(), { AI }); assert.equal(lim.status, 429); assert.ok(+lim.headers.get("Retry-After") > 0); assert.equal(lim.headers.get("Access-Control-Allow-Origin"), ORI.Origin);
  const other = await handle(new Request(W + "/cf/image", { method: "POST", headers: { ...ORI, "CF-Connecting-IP": "8.8.8.8" }, body: (() => { const f = new FormData(); f.append("prompt", "x"); return f; })() }), { AI });
  assert.equal(other.status, 200, "IP khác không bị ảnh hưởng");
  const day = await handle(mk(), { AI, RL_IMAGE_PER_MIN: "100", RL_IMAGE_PER_DAY: "3" }); assert.equal(day.status, 429, "giới hạn theo ngày");
  _resetRateLimit();
  const fd = new FormData(); fd.append("audio_b64", "UklGRg=="); fd.append("language", "vi"); fd.append("prompt", "Thảo My");
  const a = await handle(new Request(W + "/cf/asr", { method: "POST", headers: H, body: fd }), { AI });
  assert.equal(a.status, 200); const run = AI.runs.at(-1); assert.equal(run.input.audio, "UklGRg==", "base64 đi thẳng"); assert.equal(run.input.initial_prompt, "Thảo My");
  const a2 = await handle(new Request(W + "/cf/asr?language=vi", { method: "POST", headers: { ...H, "Content-Type": "application/octet-stream" }, body: new Uint8Array([1, 2]) }), { AI }); assert.equal(a2.status, 415);
  _resetRateLimit();
  const asrSt = []; for (let i = 0; i < 21; i++) { const f = new FormData(); f.append("audio_b64", "AA=="); asrSt.push((await handle(new Request(W + "/cf/asr", { method: "POST", headers: H, body: f }), { AI })).status); }
  assert.equal(asrSt.filter((x) => x === 429).length, 1, "20/phút → lượt 21 bị chặn");
  const src = stripComments(await readFile(path.join(ROOT, "worker/src/index.js"), "utf8"));
  assert.ok(!/\batob\(|\bbtoa\(|charCodeAt|fromCharCode/.test(src), "không vòng lặp base64 trong Worker");
  const readme = await readFile(path.join(ROOT, "worker/README.md"), "utf8");
  assert.ok(/localStorage/.test(readme) && /giaangroup-ui\.github\.io/.test(readme) && /subdomain/.test(readme)); assert.ok(/ffmpeg-core\.wasm/.test(readme) && /Pha 3/.test(readme) && /GPL/.test(readme));
  const toml = await readFile(path.join(ROOT, "worker/wrangler.toml"), "utf8"); assert.ok(/binding = "RATE"/.test(toml));
});

// ---------- P1 ----------
test("P1: tách SFX — chuẩn hóa NFC, bắt trọn chuỗi cười lặp, chỉ tách âm đứng độc lập, giữ nguyên câu kể", () => {
  const nfd = (x) => x.normalize("NFD");
  const cases = [
    ["Hihihi", "", ["hihihi"]],
    ["Ha ha ha! Rùa ơi, cậu chậm quá.", "Rùa ơi, cậu chậm quá.", ["ha ha ha"]],
    ["Hì hì hì.", "", ["hì hì hì"]],
    ["Hí hí hí! Vui quá!", "Vui quá!", ["hí hí hí"]],
    ["Em ơi, mình cùng đọc truyện chú Kiến nhé! Hì hì.", "Em ơi, mình cùng đọc truyện chú Kiến nhé!", ["hì hì"]],
    ["Bé cười khúc khích.", "Bé cười khúc khích.", []],
    ["Gà mái kêu cục tác.", "Gà mái kêu cục tác.", []],
    ["Con dê kêu be be.", "Con dê kêu be be.", []],
    ["Meo meo meo! Mèo con đây.", "Mèo con đây.", ["meo meo"]],
    ["Đi thôi, hì hì!", "Đi thôi.", ["hì hì"]],
  ];
  for (const [inp, speech, toks] of cases) {
    for (const t of [inp, nfd(inp)]) {
      const r = splitSfx(t, reg);
      assert.equal(r.speechText, speech.normalize("NFC"), JSON.stringify(t)); assert.deepEqual(r.sfxCues.map((c) => c.token), toks, JSON.stringify(t));
      assert.ok(!/(^|\s)(ha|hì|hí)[.!]/i.test(r.speechText.normalize("NFC").replace(/kìa!/g, "")), "không sót 'ha!'/'hì.'");
    }
  }
  assert.doesNotThrow(() => assertSpeechPayloadClean({ prompt: "Bé cười khúc khích, con dê kêu be be." }, {}, reg));
  assert.throws(() => assertSpeechPayloadClean({ prompt: nfd("Hí hí hí! Vui quá") }, {}, reg), (e) => e.code === "ONOMATOPOEIA_IN_TTS");
  assert.equal(findOnomatopoeia(nfd("Hì hì."), reg)[0].index, 0);
});

// ---------- P2 ----------
test("P2: generate_audio tường minh (true Nhánh A / false Nhánh B + S3), không gửi seed cho Grok, không num_images cho FLUX", async () => {
  const lite = reg.models["xai/grok-imagine-video/v1.5/lite/image-to-video"];
  const A = buildVideoInput(lite, "xai/grok-imagine-video/v1.5/lite/image-to-video", { prompt: "x", nativeAudio: true, dialogue: "Em ơi", seed: 7 }, { image: "k" });
  const B = buildVideoInput(lite, "xai/grok-imagine-video/v1.5/lite/image-to-video", { prompt: "x", nativeAudio: false, seed: 7 }, { image: "k" });
  assert.equal(A.generate_audio, true); assert.equal(B.generate_audio, false); assert.ok(!("seed" in A) && !("seed" in B));
  for (const s of PLAN.shots) for (const v of s.matrix.video) {
    assert.equal(v.generate_audio, !!v.native_audio, `${s.id}/${v.id}`);
    if (v.branch === "branch_a_grok_native") assert.equal(v.generate_audio, true);
    if (v.branch === "branch_b_minimax_kling" || s.id === "S3") assert.equal(v.generate_audio, false);
  }
  const rep = await dryRun(PLAN, reg, { branches: ["branch_a_grok_native", "branch_b_minimax_kling"] });
  for (const s of rep.shots) for (const b of Object.values(s.branches)) if (b.request_preview) { assert.ok(b.request_preview.fields.includes("generate_audio")); assert.ok(!b.request_preview.fields.includes("seed")); }
  const f = mockFetch(falRoutes(() => ({ images: [{ url: "https://cdn.test/a.jpg" }] })));
  const pv = await createProviders({ registry: reg, profile: "pro-api", keys: { FAL_KEY: FAKE_KEY }, workerUrl: "https://w.test", fetchImpl: f, pollMs: 1 });
  await pv.image({ prompt: "x", refImages: ["https://x/1.png", "https://x/2.png"], faceLock: true, purpose: "keyframe", seed: 7 });
  const body = JSON.parse(f.calls.find((c) => /flux-2-pro\/edit$/.test(c.url)).init.body); assert.ok(!("num_images" in body));
});

// ---------- P3 ----------
async function htmlFns() {
  const html = await readFile(path.join(ROOT, "index.html"), "utf8");
  const grab = (re) => { const m = html.match(re); assert.ok(m, String(re)); return m[0]; };
  const code = [grab(/function tagSrc\(k,src\)\{[^\n]*\}/), grab(/function draftAssets\(\)\{[^\n]*\}/), grab(/function needsDraftWM\(\)\{[^\n]*\}/), grab(/const aLead=sh=>[^;]*;/)].join("\n");
  return { html, make: (ctx) => new Function("ctx", `let {P,PROF}=ctx;const window={PT_REG:ctx.PT_REG};${code};return {tagSrc,draftAssets,needsDraftWM,aLead,P}`)(ctx) };
}
test("P3: sourceProfile gắn trên từng asset — watermark BẢN NHÁP vẫn đóng dù đổi sang pro-api; lip-sync lệch 0 ms (bỏ đệm 0,3s khi ghép)", async () => {
  const { html, make } = await htmlFns();
  let prof = "free-hybrid";
  const P = { shots: [{ id: "a", img: "k_a", aud: "a_a", dialogue: [] }, { id: "b", img: "k_b", vid: "v_b", aud: "", dialogue: [] }] };
  const X = make({ P, PROF: () => prof, PT_REG: reg });
  X.tagSrc("k_a"); X.tagSrc("a_a"); X.tagSrc("v_b");
  assert.equal(P.sourceProfile.k_a, "free-hybrid"); assert.equal(X.needsDraftWM(), true);
  prof = "pro-api"; assert.equal(X.needsDraftWM(), true, "đổi profile sau khi sinh KHÔNG né được nhãn bản nháp");
  assert.equal(X.draftAssets().length, 3);
  X.tagSrc("k_a"); X.tagSrc("a_a"); X.tagSrc("v_b"); assert.equal(X.needsDraftWM(), false, "tạo lại toàn bộ ở pro-api → hết nhãn");
  P.sourceProfile.a_a = undefined; assert.equal(X.needsDraftWM(), true, "asset không rõ nguồn → vẫn đóng nhãn");
  X.tagSrc("a_a", "upload"); assert.equal(X.needsDraftWM(), false);
  assert.equal(X.aLead({ lipsynced: true, aud: "a", alead: 0.3 }), 0.3); assert.equal(X.aLead({ lipsynced: false, aud: "a", alead: 0.3 }), 0);
  assert.ok(html.includes("atrim=start=${aLead(sh)},asetpts=PTS-STARTPTS"), "ghép cắt đệm đầu cho cảnh đã nhép môi");
  assert.ok(/sh\.lipsynced=true;sh\.lipLead=0/.test(html) && /sh\.alead=\.3/.test(html));
  assert.ok(/async function draftWM\(W,H\)\{const r=window\.PT_REG;if\(!needsDraftWM\(\)\)return null/.test(html));
  for (const k of ['sh.img=tagSrc("k_"', 'sh.vid=tagSrc("v_"', 'sh.aud=tagSrc("a_"', 'c.img=tagSrc("c_"', 's.img=tagSrc("s_"']) assert.ok(html.includes(k), k);
});

// ---------- P4 ----------
test("P4: tools/license_gate.py ngang bằng JS (self-test) + assemble_v2.py/export.py dùng loudnorm_filter() động, không hardcode", async () => {
  const r = await sh("python3", [path.join(ROOT, "tools/license_gate.py"), "--self-test"]);
  assert.equal(r.code, 0, r.stderr); assert.match(r.stdout, /self-test: OK/);
  for (const f of ["films/thao_sisters_v2/assemble_v2.py", "tools/line/export.py"]) {
    const t = await readFile(path.join(ROOT, f), "utf8");
    assert.ok(!/loudnorm=I=-?\d/.test(t), `${f} còn loudnorm hardcode`); assert.ok(/loudnorm_filter\(/.test(t), f);
  }
  const lg = await readFile(path.join(ROOT, "tools/license_gate.py"), "utf8");
  for (const k of ["allowed_license_tags", "blocked_license_tags", "WRONG_KIND", "NOT_IN_PROFILE", "NO_CONSENT", "BANNED_TECHNIQUE", "assert_speech_payload_clean"]) assert.ok(lg.includes(k), k);
  const c = await sh("python3", ["-m", "py_compile", ...["films/thao_sisters_v2/assemble_v2.py", "tools/line/export.py", "films/thao_sisters_v2/make_plan.py", "tools/license_gate.py"].map((x) => path.join(ROOT, x))]);
  assert.equal(c.code, 0, c.stderr);
});
test("sw.js nâng phiên bản cache sau bản sửa kiểm duyệt", async () => {
  const s = await readFile(path.join(ROOT, "sw.js"), "utf8"); assert.match(s, /const REV="r4"/); assert.ok(s.includes("./providers/hfspace.js"));
});


// =====================================================================================
// SAU DUYỆT CỔNG CODE PHA 0–1 (4178557): 3 điểm 0đ — ASR cục bộ, Origin Node, sổ sách, fal storage fallback
// =====================================================================================
test("Origin Node: callWorkerRoute/callUpstream gắn Origin https://giaangroup-ui.github.io → Worker chấp nhận (không 403)", async () => {
  _resetRateLimit();
  assert.deepEqual(nodeOriginHeader({}), { Origin: process.env.PITOON_WORKER_ORIGIN || "https://giaangroup-ui.github.io" });
  assert.deepEqual(nodeOriginHeader({ workerOrigin: "http://localhost:8765" }), { Origin: "http://localhost:8765" });
  const AI = fakeAI(); const seen = [];
  const viaWorker = async (url, init = {}) => { const h = new Headers(init.headers || {}); seen.push(h.get("Origin")); return handle(new Request(url, { ...init, headers: h, duplex: "half" }), { AI }); };
  // không có Origin → Worker chặn (đối chứng)
  const blocked = await handle(new Request(W + "/cf/asr", { method: "POST", body: (() => { const f = new FormData(); f.append("audio_b64", "AA=="); return f; })() }), { AI });
  assert.equal(blocked.status, 403);
  const fd = new FormData(); fd.append("audio_b64", "UklGRg==");
  const r = await callWorkerRoute({ workerUrl: W, fetchImpl: viaWorker }, "/cf/asr", { body: fd });
  assert.equal(r.status, 200); assert.equal(seen[0], "https://giaangroup-ui.github.io");
  // qua adapter asr thật (Node) → Worker → AI mock
  const pv = await createProviders({ registry: reg, profile: "pro-api", keys: {}, workerUrl: W, fetchImpl: viaWorker });
  const a = await pv.asr({ audio: new Blob([new Uint8Array([82, 73, 70, 70])], { type: "audio/wav" }), hints: ["Thảo My"], seconds: 2 });
  assert.equal(a.text, "xin chào"); assert.equal(seen.at(-1), "https://giaangroup-ui.github.io");
  // proxy fal qua Worker cũng mang Origin
  const pf = mockFetch([[/\/proxy\/fal\//, (u, i) => { seen.push(i.headers.Origin); return J({ request_id: "r" }); }]]);
  const { callUpstream } = await import("../providers/common.js");
  await callUpstream({ registry: reg, keys: { FAL_KEY: FAKE_KEY }, workerUrl: W, fetchImpl: pf }, { provider: "fal", host: "queue.fal.run", path: "x/y", body: {} });
  assert.equal(seen.at(-1), "https://giaangroup-ui.github.io");
});

test("Sổ sách: plus_per_input_image $0,01 cho r2v (nhân số ảnh ref) và v1.5 i2v; dự toán Pilot khớp", async () => {
  const r2v = reg.models["xai/grok-imagine-video/v1.5/reference-to-video"], full = reg.models["xai/grok-imagine-video/v1.5/image-to-video"];
  assert.equal(r2v.pricing.plus_per_input_image, 0.01); assert.equal(full.pricing.plus_per_input_image, 0.01);
  assert.ok(near(estimateCost(r2v, { seconds: 6, inputImages: 2, resolution: "720p" }), 6 * 0.14 + 2 * 0.01));
  assert.ok(near(estimateCost(r2v, { seconds: 6, inputImages: 3, resolution: "720p" }), 6 * 0.14 + 3 * 0.01));
  assert.ok(near(estimateCost(full, { seconds: 6, inputImages: 1, resolution: "720p" }), 6 * 0.14 + 0.01));
  const rep = await dryRun(PLAN, reg, { branches: ["branch_a_grok_native", "branch_b_minimax_kling"] });
  const s2 = rep.shots.find((s) => s.id === "S2").branches;
  const r2vRow = Object.values(s2).find((b) => /reference-to-video/.test(b.video?.model || b.video || ""));
  assert.ok(r2vRow, "có hàng r2v"); assert.ok(near(r2vRow.video_cost_usd ?? r2vRow.video?.cost_usd, 0.86), JSON.stringify(r2vRow).slice(0, 300));
  assert.ok(near(rep.pilot_core_total_usd, 2.1022), String(rep.pilot_core_total_usd));
  // adapter video tính đúng theo số ảnh ref thực gửi
  const f = mockFetch(falRoutes(() => ({ video: { url: "https://cdn.test/v.mp4" } })));
  const pv = await createProviders({ registry: reg, profile: "pro-api", keys: { FAL_KEY: FAKE_KEY }, workerUrl: "https://w.test", fetchImpl: f, pollMs: 1 });
  const v = await pv.video({ model: "xai/grok-imagine-video/v1.5/reference-to-video", refImages: ["https://x/a.png", "https://x/b.png"], refNames: ["Thảo Nguyên", "Thảo My"], prompt: PLAN.shots[1].motion_r2v, duration: 6, nativeAudio: true });
  assert.ok(near(v.meta.cost_usd, 0.86));
  const v2 = await pv.video({ model: "xai/grok-imagine-video/v1.5/image-to-video", image: "https://x/k.png", prompt: "x", duration: 6 });
  assert.ok(near(v2.meta.cost_usd, 0.85));
});

test("Provenance ref_TM.png: ghi 'tái kết xuất' toàn ảnh + face SSIM 0,944–0,978, không còn 'không vẽ lại mặt'", async () => {
  const raw = await readFile(path.join(ROOT, "tools/pilot/pilot_3shot_thao_sisters.json"), "utf8");
  assert.ok(!/không vẽ lại/i.test(raw));
  const tm = PLAN.refs_provenance.TM;
  assert.equal(tm.process, "Toàn ảnh được tái kết xuất từ ảnh gốc `ref_TM_orig_powerpuff_backup.png` ngày 2026-11-24 bằng công cụ sửa ảnh tích hợp của Grok Bot (`GenerateImage`), giữ nguyên nhận diện khuôn mặt (face SSIM 0,944–0,978 đo độc lập bởi Pi Biên Tập), thay bìa sổ sang họa tiết gốc PiToon ngôi sao và chú kiến đeo kính, áo trắng trơn");
  assert.ok(tm.process.includes("tái kết xuất") && tm.process.includes("0,944–0,978"));
  for (const f of gitFiles.filter((f) => /\.(json|md)$/.test(f))) assert.ok(!/không vẽ lại (khuôn )?mặt/i.test(await readFile(path.join(ROOT, f), "utf8")), f);
});

test("fal storage fallback: Kling từ chối data URI (422/413) → initiate → PUT upload_url → chạy lại bằng file_url", async () => {
  const order = []; let submits = 0;
  const f = mockFetch([
    [/rest\.alpha\.fal\.ai\/storage\/upload\/initiate$/, (u, i) => { const b = JSON.parse(i.body); order.push("initiate:" + b.content_type); assert.equal(i.headers.Authorization, "Key " + FAKE_KEY); return J({ upload_url: `https://upload.test/put/${b.file_name}`, file_url: `https://v3.fal.media/files/${b.file_name}` }); }],
    [/^https:\/\/upload\.test\/put\//, (u, i) => { order.push("put:" + u.split("/").pop()); assert.equal(i.method, "PUT"); assert.ok(i.body instanceof Blob); return new Response("", { status: 200 }); }],
    [/\/requests\/[^/]+\/status$/, () => J({ status: "COMPLETED" })],
    [/\/requests\/[^/]+$/, () => J({ video: { url: "https://cdn.test/l.mp4" } })],
    [/queue\.fal\.run\/fal-ai\/kling-video\/lipsync\/audio-to-video$/, (u, i) => { submits++; const b = JSON.parse(i.body); order.push("submit:" + (b.video_url.startsWith("data:") ? "data" : "url")); if (b.video_url.startsWith("data:")) return J({ detail: [{ msg: "Invalid data URI: payload too large for video_url" }] }, 422); return J({ request_id: "req_ok" }); }],
    [/^https:\/\/cdn\.test\//, () => new Response(new Uint8Array([1, 2, 3]), { status: 200 })],
  ]);
  const pv = await createProviders({ registry: reg, profile: "pro-api", keys: { FAL_KEY: FAKE_KEY }, direct: true, fetchImpl: f, pollMs: 1 });
  const probe = { videoWidth: 1280, videoHeight: 720, videoSec: 6, audioSec: 2.5, audioBytes: 1000 };
  const r = await pv.lipsync({ video: new Blob([new Uint8Array(64)], { type: "video/mp4" }), audio: new Blob([new Uint8Array(32)], { type: "audio/mpeg" }), seconds: 6, probe });
  assert.deepEqual(order, ["submit:data", "initiate:video/mp4", "put:video_url.mp4", "initiate:audio/mpeg", "put:audio_url.mp3", "submit:url"]);
  assert.equal(submits, 2); assert.deepEqual(r.meta.fal_storage_fallback, ["video_url", "audio_url"]); assert.equal(r.meta.request_id, "req_ok"); assert.match(r.meta.first_error, /422/);
  assert.ok(r.blob instanceof Blob);
  // URL https sẵn → không upload; lỗi không phải data URI → không fallback
  assert.equal(isFalDataUriRejection({ status: 413, message: "x" }), true); assert.equal(isFalDataUriRejection({ status: 500, message: "Internal" }), false); assert.equal(isFalDataUriRejection({ status: 422, message: "prompt too long" }), false);
  const f2 = mockFetch([[/queue\.fal\.run\//, () => J({ detail: "Internal error" }, 500)]]);
  const pv2 = await createProviders({ registry: reg, profile: "pro-api", keys: { FAL_KEY: FAKE_KEY }, direct: true, fetchImpl: f2, pollMs: 1 });
  await assert.rejects(pv2.lipsync({ video: new Blob([new Uint8Array(4)], { type: "video/mp4" }), audio: new Blob([new Uint8Array(4)], { type: "audio/mpeg" }), seconds: 6, probe }), /500/);
  assert.ok(!f2.calls.some((c) => /storage\/upload/.test(c.url)));
  // initiate trả thiếu file_url → lỗi rõ ràng
  const f3 = mockFetch([[/initiate$/, () => J({ upload_url: "https://upload.test/x" })]]);
  await assert.rejects(falStorageUpload({ registry: reg, keys: { FAL_KEY: FAKE_KEY }, direct: true, fetchImpl: f3 }, new Blob([new Uint8Array(1)])), (e) => e.code === "FAL_UPLOAD");
  assert.ok(reg.providers.fal.hosts.includes("rest.alpha.fal.ai"));
  const wsrc = await readFile(path.join(ROOT, "worker/src/index.js"), "utf8"); assert.ok(wsrc.includes('"rest.alpha.fal.ai"'), "Worker proxy cho phép host storage");
});

test("ASR cục bộ: pilot_runner tự phát hiện faster-whisper → gọi tools/pilot/local_asr.py (không còn 'chưa đo')", async () => {
  const d = await mkdtemp(path.join(tmpdir(), "asrauto-")); const fA = path.join(d, "a.wav");
  const calls = [];
  const ex = async (cmd, args) => {
    calls.push([cmd, ...args]);
    if (cmd === "ffmpeg") { await (await import("node:fs/promises")).writeFile(args.at(-1), "x"); return { code: 0, stdout: "", stderr: "" }; }
    if (cmd === "python3" && args[0] === "-c") return { code: 0, stdout: "", stderr: "" };
    if (cmd === "python3" && args[0] === LOCAL_ASR_SCRIPT) return { code: 0, stdout: JSON.stringify({ text: "Thảo My ơi, đọc truyện chú Kiến nhé!", language: "vi", model: "small", license: "mit" }), stderr: "" };
    return { code: 1, stdout: "", stderr: "" };
  };
  assert.equal(await detectLocalAsr({ exec: ex, env: {} }), true);
  assert.equal(await detectLocalAsr({ exec: ex, env: { PITOON_LOCAL_ASR_AUTO: "0" } }), false);
  const r = await runAsr(fA, { expected: "Thảo My ơi, đọc truyện chú Kiến nhé!", names: ["Thảo My"], keywords: ["chú Kiến"], env: {}, exec: ex, registry: reg });
  assert.equal(r.status, "measured"); assert.match(r.engine, /faster-whisper \(small/); assert.equal(r.word_accuracy, 1); assert.equal(r.names_match_ratio, 1); assert.equal(r.pass, true);
  const call = calls.find((c) => c[1] === LOCAL_ASR_SCRIPT); assert.deepEqual(call.slice(3), ["--prompt", "Thảo My"]);
  assert.equal(path.relative(ROOT, LOCAL_ASR_SCRIPT), "tools/pilot/local_asr.py");
  const r2 = await runAsr(fA, { expected: "x", env: { PITOON_LOCAL_ASR_AUTO: "0" }, exec: ex, registry: reg }); assert.equal(r2.status, "not_measured");
  const gi = await readFile(path.join(ROOT, ".gitignore"), "utf8"); assert.ok(/\*\.bin|models?\//.test(gi) || !gitFiles.some((f) => /\.(bin|safetensors|pt|onnx)$/.test(f)), "không có trọng số model trong git");
  assert.deepEqual(gitFiles.filter((f) => /\.(bin|safetensors|pt|ckpt)$/.test(f) || /model\.bin|faster-whisper/.test(f)), []);
});

const FW = (() => { try { execFileSync("python3", ["-c", "import faster_whisper"], { stdio: "ignore" }); return true; } catch { return false; } })();
const FILM = "/workspace/ref/pitoon_free/thao_sisters_v2_16x9.mp4";
const HAS_FILM = (() => { try { execFileSync("test", ["-f", FILM]); return true; } catch { return false; } })();
test("ASR cục bộ THẬT (faster-whisper small, CPU int8): nhận đúng tiếng Việt từ đoạn thoại phim mẫu (file ngoài repo)", { skip: !(FW && HAS_FFMPEG && HAS_FILM) && "thiếu faster-whisper/ffmpeg/file mẫu", timeout: 300000 }, async () => {
  const d = await mkdtemp(path.join(tmpdir(), "asrreal-")); const clip = path.join(d, "line.wav");
  await sh("ffmpeg", ["-y", "-ss", "6.0", "-t", "6.5", "-i", FILM, "-vn", "-ac", "1", "-ar", "16000", clip]);
  const raw = await sh("python3", [LOCAL_ASR_SCRIPT, clip]);
  assert.equal(raw.code, 0, raw.stderr.slice(-400)); const j = JSON.parse(raw.stdout);
  assert.equal(j.language, "vi"); assert.equal(j.license, "mit"); assert.equal(j.model, "small");
  const r = await runAsr(clip, { expected: "Em ơi, đọc gì mà say thế?", names: [], env: {}, registry: reg });
  assert.equal(r.status, "measured", JSON.stringify(r)); assert.match(r.engine, /faster-whisper/);
  // ngưỡng test 6/7 từ (chấp nhận 1 lỗi đồng âm say/xay); ngưỡng phát hành ≥95% vẫn áp dụng trong qc_gate1.json
  assert.ok(r.word_accuracy >= 0.85, `${r.text} → ${r.word_accuracy}`);
  assert.match(j.text.normalize("NFC").toLowerCase(), /em ơi/);
});
