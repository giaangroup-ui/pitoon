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
import { main as pilotMain, liveBlockers, dryRun } from "../tools/pilot/pilot_runner.mjs";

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
  assert.equal(p.default_for_release, true); assert.equal(p.release_ready, true); assert.equal(p.label, "Chuẩn thị trường (BYOK — ~407.000đ/tập 3 phút)");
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
  assert.equal(line(/^LipSync/), 26 * 2 * 0.014);
  assert.ok(e.usd > 13 && e.usd < 17, String(e.usd));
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
  const r = await pv.tts({ text: "Hì hì, chú ếch kêu ộp ộp kìa! Meo meo, gâu gâu, ha ha, hí hí.", role: "child_girl", emotion: "happy" });
  contract(r, { provider: "fal", model: "fal-ai/minimax/speech-2.6-hd" });
  assert.deepEqual(r.sfxCues.map((c) => c.token), ["hì hì", "ộp ộp", "meo meo", "gâu gâu", "ha ha", "hí hí"]);
  assert.ok(!/hì hì|ộp|meo|gâu|ha ha|hí hí/i.test(r.text), r.text);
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
  contract(v, { provider: "fal", model: "xai/grok-imagine-video/v1.5/image-to-video" });
  assert.equal(v.meta.cost_usd, 6 * 0.03 + 0.01); assert.equal(v.url, "https://cdn.test/v.mp4");
  await assert.rejects(pv.video({ prompt: "walk", duration: 6 }), (e) => e.code === "NEED_IMAGE");
  const l = await pv.lipsync({ video: v.url, audio: "https://cdn.test/v.mp3", seconds: 6 });
  contract(l, { provider: "fal", model: "fal-ai/kling-video/lipsync/audio-to-video" });
  assert.equal(l.meta.cost_usd, 2 * 0.014); assert.equal(l.meta.estimated_latency_sec, 720); assert.ok(l.meta.poll_timeout_sec >= 900);
  await assert.rejects(pv.lipsync({ video: "a", audio: "b", seconds: 12 }), (e) => e.code === "CLIP_LEN");
  const st = f.calls.filter((c) => /\/status$/.test(c.url));
  assert.ok(st.length >= 2 && st.every((c) => c.init.method === "GET"));
}, { timeout: 60000 });
test("adapter asr: chấm 100% tên nhân vật + ≥95% từ; free-hybrid video = parallax cục bộ 0đ", async () => {
  const ok = scoreTranscript("chào các bạn mình là thảo nguyên đây", { expected: "Chào các bạn! Mình là Thảo Nguyên đây!", names: ["Thảo Nguyên"] }, reg);
  assert.equal(ok.pass, true); assert.equal(ok.word_accuracy, 1);
  const bad = scoreTranscript("chào các bạn mình là thảo nguyễn đây", { expected: "Chào các bạn! Mình là Thảo Nguyên đây!", names: ["Thảo Nguyên"] }, reg);
  assert.equal(bad.pass, false); assert.deepEqual(bad.missing_names, ["Thảo Nguyên"]);
  const f = mockFetch([[/\/cf\/asr\?/, () => J({ text: "xin chào" })]]);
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
const SCAN = ["index.html", "tappham.js", "tools/pitoon_pipeline.py", "providers/llm.js", "providers/image.js", "providers/tts.js", "providers/video.js", "providers/lipsync.js", "providers/asr.js", "providers/common.js", "providers/index.js", "providers/boot.js", "worker/src/index.js"];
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
test("Pilot dry-run: 0 lỗi, 2 nhánh A/B, Kling ~12 phút, tách SFX, không cần key", async () => {
  const plan = JSON.parse(await readFile(path.join(ROOT, "tools/pilot/pilot_3shot_thao_sisters.json"), "utf8"));
  const rep = await dryRun(plan, reg, { branches: ["branch_a_grok_native", "branch_b_minimax_kling"] });
  assert.deepEqual(rep.errors, []);
  assert.equal(rep.shots.length, 3);
  const s1 = rep.shots[0];
  assert.ok(s1.branches.grok_lite_native.native_audio); assert.equal(s1.branches.grok_lite_plus_kling.lipsync.estimated_latency_sec, 720);
  assert.deepEqual(s1.sfx_cues.map((c) => c.token), ["hì hì"]);
  assert.ok(rep.pilot_matrix_total_usd > 0 && rep.pilot_matrix_total_usd < 5);
  assert.equal(rep.episode_scenarios.decision_section1_usd, 15.7);
  assert.ok(Math.abs(rep.episode_scenarios.decision_formula_recomputed_usd - 15.7) < 0.1, "công thức §1 tính lại ≈ $15,7");
});
test("Pilot --live bị chặn cứng khi thiếu xác nhận chi phí / FAL_KEY / GEMINI_API_KEY", async () => {
  assert.equal(liveBlockers({}, reg).length, 3);
  assert.equal(liveBlockers({ PITOON_PILOT_LIVE_CONFIRM: "TOI_DONG_Y_CHI_PHI_PILOT", FAL_KEY: "a" }, reg).length, 1);
  const oe = console.error; const errs = []; console.error = (...a) => errs.push(a.join(" "));
  try { assert.equal(await pilotMain(["--live", "--quiet"], { FAL_KEY: FAKE_KEY }), 2); } finally { console.error = oe; }
  assert.ok(!errs.join("").includes(FAKE_KEY));
});
