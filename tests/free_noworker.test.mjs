// Bản nháp chạy được KHI CHƯA CÓ Cloudflare Worker (02/12/2026) — 0đ, không gọi mạng thật.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createProviders, loadRegistry, checkProfileReady, stageStatus, resolveImageModel, spaceHost, spaceErrorMessage, firstFileUrl, fnIndexFromConfig, assertModelAllowed, profileModels } from "../providers/index.js";
import { fitSize } from "../providers/image.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const reg = await loadRegistry(path.join(ROOT, "providers/registry.json"));
const ZI = "hf-space/Tongyi-MAI/Z-Image-Turbo", KL = "hf-space/black-forest-labs/FLUX.2-klein-4B";

test("registry: bản nháp không bắt buộc Worker; ảnh không-Worker = 2 Space Apache-2.0 qua License Gate", () => {
  const f = reg.profiles["free-hybrid"];
  assert.equal(f.needs_worker, false); assert.equal(f.worker_optional, true); assert.equal(f.release_ready, false);
  assert.equal(f.draft_watermark, "BẢN NHÁP XEM TRƯỚC — KHÔNG DÙNG PHÁT HÀNH");
  assert.deepEqual(f.stages.image.no_worker, { refs: KL, text: ZI });
  for (const id of [ZI, KL]) { const m = assertModelAllowed(id, { kind: "image", profile: "free-hybrid" }, reg); assert.equal(m.license, "apache-2.0"); assert.equal(m.provider, "hf-space"); }
  assert.throws(() => assertModelAllowed(KL, { kind: "image", profile: "pro-api" }, reg), (e) => e.code === "NOT_IN_PROFILE");
  assert.ok(profileModels(reg, "free-hybrid").every((r) => r.gate === "allowed"));
  // không đưa lại model cấm / Pollinations
  const txt = JSON.stringify(reg.profiles);
  for (const bad of ["pollinations", "mms-tts", "edge-tts", "FLUX.1-Kontext", "klein-9B"]) assert.ok(!txt.toLowerCase().includes(bad.toLowerCase()), bad);
  assert.equal(reg.key_slots.HF_TOKEN.storage, "pt_key_HF_TOKEN"); assert.equal(reg.providers["hf-space"].key_optional, true);
  // pro-api vẫn cần Worker (không đổi)
  assert.equal(reg.profiles["pro-api"].needs_worker, true);
});

test("checkProfileReady/stageStatus: free chỉ cần GEMINI_API_KEY; ASR báo cần Worker; pro báo FAL_KEY + Worker", () => {
  const a = checkProfileReady(reg, "free-hybrid", {}, "");
  assert.equal(a.ok, false); assert.deepEqual(a.missingKeys, ["GEMINI_API_KEY"]); assert.equal(a.needsWorker, false); assert.ok(a.notes[0].includes("Chưa có Worker vẫn làm được"));
  const b = checkProfileReady(reg, "free-hybrid", { GEMINI_API_KEY: "k" }, "");
  assert.equal(b.ok, true);
  const st = Object.fromEntries(stageStatus(reg, "free-hybrid", { GEMINI_API_KEY: "k" }, "").map((r) => [r.stage, r]));
  assert.equal(st.llm.status, "ok"); assert.equal(st.tts.status, "ok"); assert.equal(st.image.status, "ok"); assert.equal(st.image.model, KL);
  assert.match(st.image.note, /Hugging Face Space/); assert.equal(st.video.status, "local"); assert.equal(st.asr.status, "need_worker"); assert.equal(st.lipsync.status, "none");
  const noKey = Object.fromEntries(stageStatus(reg, "free-hybrid", {}, "").map((r) => [r.stage, r]));
  assert.equal(noKey.llm.status, "need_key"); assert.equal(noKey.llm.need, "Cần GEMINI_API_KEY"); assert.equal(noKey.image.status, "ok", "ảnh HF không cần key");
  const w = Object.fromEntries(stageStatus(reg, "free-hybrid", { GEMINI_API_KEY: "k" }, "https://w.test").map((r) => [r.stage, r]));
  assert.equal(w.image.model, "@cf/black-forest-labs/flux-2-klein-4b"); assert.equal(w.asr.status, "ok");
  const pro = Object.fromEntries(stageStatus(reg, "pro-api", { GEMINI_API_KEY: "k" }, "").map((r) => [r.stage, r]));
  assert.match(pro.video.need, /FAL_KEY/); assert.match(pro.video.need, /Worker/);
});

test("resolveImageModel: có Worker → Workers AI; chưa có → klein (có ref) / Z-Image (không ref); pro không đổi", () => {
  assert.deepEqual(resolveImageModel(reg, "free-hybrid", { workerUrl: "", refCount: 0 }), { model: ZI, route: "no_worker" });
  assert.deepEqual(resolveImageModel(reg, "free-hybrid", { workerUrl: "", refCount: 3 }), { model: KL, route: "no_worker" });
  assert.equal(resolveImageModel(reg, "free-hybrid", { workerUrl: "https://w.test", refCount: 3 }).route, "primary");
  assert.equal(resolveImageModel(reg, "pro-api", { workerUrl: "", refCount: 2 }).model, "fal-ai/flux-2-pro/edit");
  assert.deepEqual(fitSize(1920, 1080, 1024), { width: 1024, height: 576 });
  assert.deepEqual(fitSize(1024, 1024, 1024), { width: 1024, height: 1024 });
});

test("hfspace: host, fn_index, URL file, thông báo quota tiếng Việt", () => {
  assert.equal(spaceHost("Tongyi-MAI/Z-Image-Turbo"), "https://tongyi-mai-z-image-turbo.hf.space");
  assert.equal(spaceHost("black-forest-labs/FLUX.2-klein-4B"), "https://black-forest-labs-flux-2-klein-4b.hf.space");
  assert.equal(fnIndexFromConfig({ dependencies: [{ id: 3, api_name: "x" }, { id: 6, api_name: "infer" }] }, "/infer"), 6);
  assert.throws(() => fnIndexFromConfig({ dependencies: [] }, "/infer"), (e) => e.code === "NO_API");
  assert.equal(firstFileUrl([[{ image: { url: "https://h.hf.space/gradio_api/file=/tmp/a.png" }, caption: null }], "42", 42]), "https://h.hf.space/gradio_api/file=/tmp/a.png");
  assert.equal(firstFileUrl([{ path: "/tmp/gradio/b.webp", meta: { _type: "gradio.FileData" } }, 1], "https://h.hf.space"), "https://h.hf.space/gradio_api/file=/tmp/gradio/b.webp");
  const q = spaceErrorMessage("You have exceeded your ZeroGPU runs limit.", { space: "S", hasToken: false });
  assert.equal(q.code, "QUOTA"); assert.match(q.msg, /Hết lượt GPU miễn phí/); assert.match(q.msg, /HF_TOKEN/); assert.match(q.msg, /tải ảnh lên/);
  assert.ok(!spaceErrorMessage("exceeded your ZeroGPU", { space: "S", hasToken: true }).msg.includes("nhập HF_TOKEN"));
});

function sse(objs) { return new Response(objs.map((o) => "data: " + JSON.stringify(o) + "\n\n").join(""), { status: 200, headers: { "content-type": "text/event-stream" } }); }
function hfFetch({ fail = null } = {}) {
  const calls = [];
  const f = async (url, init = {}) => {
    url = String(url); calls.push({ url, init });
    if (url.endsWith("/config")) return Response.json({ dependencies: [{ id: 0, api_name: "generate" }, { id: 6, api_name: "infer" }] });
    if (url.includes("/gradio_api/upload")) { assert.ok(init.body instanceof FormData); return Response.json(["/tmp/gradio/u/ref_0.jpg"]); }
    if (url.includes("/queue/join")) return Response.json({ event_id: "E1" });
    if (url.includes("/queue/data")) return fail
      ? sse([{ msg: "estimation", event_id: "E1", rank: 0 }, { msg: "process_completed", event_id: "E1", success: false, output: { error: fail }, title: "ZeroGPU quota exceeded" }])
      : sse([{ msg: "estimation", event_id: "E1", rank: 2 }, { msg: "process_starts", event_id: "E1" }, { msg: "process_completed", event_id: "E1", success: true, output: { data: [{ path: "/tmp/gradio/o/image.webp", url: url.split("/gradio_api")[0] + "/gradio_api/file=/tmp/gradio/o/image.webp", meta: { _type: "gradio.FileData" } }, 7] } }]);
    if (url.includes("/gradio_api/file=")) return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), { headers: { "content-type": "image/png" } });
    return new Response("nf", { status: 404 });
  };
  f.calls = calls; return f;
}

test("adapter ảnh free-hybrid KHÔNG Worker: FLUX.2 klein qua HF Space — upload ref, queue/join đúng schema /infer, tải ảnh; token HF gửi kèm nếu có", async () => {
  const f = hfFetch();
  const pv = await createProviders({ registry: reg, profile: "free-hybrid", keys: { HF_TOKEN: "hf_TEST" }, workerUrl: "", fetchImpl: f });
  const st = [];
  const r = await pv.image({ prompt: "two friends", refImages: [new Blob([new Uint8Array([1, 2])], { type: "image/jpeg" }), new Blob([new Uint8Array([3])], { type: "image/jpeg" })], faceLock: true, seed: 7, width: 1920, height: 1080, purpose: "keyframe", onStatus: (m) => st.push(m) });
  assert.equal(r.meta.model, KL); assert.equal(r.meta.route, "no_worker"); assert.equal(r.meta.license, "apache-2.0"); assert.equal(r.meta.cost_usd, 0);
  assert.ok(r.blob instanceof Blob && r.blob.size === 4);
  assert.equal(f.calls.filter((c) => c.url.includes("/gradio_api/upload")).length, 2);
  const join = f.calls.find((c) => c.url.includes("/queue/join")); const b = JSON.parse(join.init.body);
  assert.ok(join.url.startsWith("https://black-forest-labs-flux-2-klein-4b.hf.space/"));
  assert.equal(b.fn_index, 6); assert.equal(b.data.length, 10);
  assert.match(b.data[0], /9:16 safe zone/i, "keyframe giữ quy tắc vùng an toàn 9:16");
  assert.equal(b.data[1].length, 2); assert.equal(b.data[1][0].image.path, "/tmp/gradio/u/ref_0.jpg"); assert.equal(b.data[1][0].image.meta._type, "gradio.FileData");
  assert.deepEqual(b.data.slice(2), ["Distilled (4 steps)", 7, false, 1024, 576, 4, 1.0, false]);
  assert.equal(new Headers(join.init.headers).get("Authorization"), "Bearer hf_TEST");
  assert.ok(st.includes("estimation") && st.includes("process_starts"));
  assert.ok(!f.calls.some((c) => /workers\.dev|w\.test|\/proxy\//.test(c.url)), "không gọi Worker");
});

test("adapter ảnh: Z-Image (không ref) chọn độ phân giải 16:9 / 1:1; quota hết → ProviderError QUOTA tiếng Việt (không fallback im lặng)", async () => {
  const f = hfFetch();
  const pv = await createProviders({ registry: reg, profile: "free-hybrid", keys: {}, workerUrl: "", fetchImpl: f });
  await pv.image({ prompt: "garden", refImages: [], width: 1920, height: 1080, purpose: "set" });
  let b = JSON.parse(f.calls.find((c) => c.url.includes("/queue/join")).init.body);
  assert.equal(b.fn_index, 0); assert.equal(b.data[1], "1536x864 ( 16:9 )"); assert.equal(b.data[5], true, "seed null → random");
  assert.ok(!new Headers(f.calls.find((c) => c.url.includes("/queue/join")).init.headers).get("Authorization"), "không có token thì không gửi");
  const f2 = hfFetch();
  const pv2 = await createProviders({ registry: reg, profile: "free-hybrid", keys: {}, workerUrl: "", fetchImpl: f2 });
  await pv2.image({ prompt: "sheet", refImages: [], width: 1024, height: 1024, seed: 7, purpose: "sheet" });
  b = JSON.parse(f2.calls.find((c) => c.url.includes("/queue/join")).init.body); assert.equal(b.data[1], "1024x1024 ( 1:1 )"); assert.equal(b.data[2], 7);
  const f3 = hfFetch({ fail: "You have exceeded your ZeroGPU runs limit. Authenticate with a Hugging Face token" });
  const pv3 = await createProviders({ registry: reg, profile: "free-hybrid", keys: {}, workerUrl: "", fetchImpl: f3 });
  await assert.rejects(pv3.image({ prompt: "x", refImages: [] }), (e) => e.code === "QUOTA" && /Hết lượt GPU miễn phí/.test(e.message));
  // dry-run không gọi mạng
  const f4 = hfFetch();
  const pv4 = await createProviders({ registry: reg, profile: "free-hybrid", keys: {}, workerUrl: "", fetchImpl: f4, dryRun: true });
  const d = await pv4.image({ prompt: "x", refImages: ["<a>"], faceLock: true, purpose: "keyframe" });
  assert.equal(d.meta.request.space, "black-forest-labs/FLUX.2-klein-4B"); assert.equal(f4.calls.length, 0);
});

test("free-hybrid có Worker vẫn đi Workers AI (/cf/image multipart) như cũ", async () => {
  const calls = [];
  const f = async (url, init) => { calls.push(String(url)); return new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "image/jpeg" } }); };
  const pv = await createProviders({ registry: reg, profile: "free-hybrid", keys: {}, workerUrl: "https://w.test", fetchImpl: f });
  const r = await pv.image({ prompt: "x", refImages: [] });
  assert.equal(r.meta.model, "@cf/black-forest-labs/flux-2-klein-4b"); assert.equal(calls[0], "https://w.test/cf/image");
});

test("Gemini 429 / key sai → thông báo tiếng Việt rõ", async () => {
  const f = async () => new Response(JSON.stringify({ error: { message: "Resource has been exhausted (e.g. check quota)." } }), { status: 429 });
  const pv = await createProviders({ registry: reg, profile: "free-hybrid", keys: { GEMINI_API_KEY: "k" }, fetchImpl: f });
  await assert.rejects(pv.tts({ text: "Chào bạn", role: "child_girl" }), (e) => e.code === "RATE_LIMIT" && /15:00 giờ VN/.test(e.message));
  const f2 = async () => new Response(JSON.stringify({ error: { message: "API key not valid. Please pass a valid API key." } }), { status: 400 });
  const pv2 = await createProviders({ registry: reg, profile: "free-hybrid", keys: { GEMINI_API_KEY: "k" }, fetchImpl: f2 });
  await assert.rejects(pv2.llm({ system: "s", user: "u" }), (e) => e.code === "BAD_KEY" && /GEMINI_API_KEY/.test(e.message));
});

test("index.html: 9:16 phủ kín (crop quanh nhân vật, không pad/nền mờ), nạp/thu giọng, bảng khâu, không Pollinations/playbackRate/demo im lặng", async () => {
  const h = await readFile(path.join(ROOT, "index.html"), "utf8");
  assert.ok(!/force_original_aspect_ratio=decrease,pad=/.test(h), "không còn đệm viền");
  assert.ok(!/boxblur|gblur/.test(h), "không nền mờ");
  assert.ok(h.includes("force_original_aspect_ratio=increase,crop=${W}:${Hh}"));
  assert.ok(h.includes("function reframeVF(sh)") && h.includes("async function focusX(blob)") && h.includes("assemble({aspect:'9:16'})"));
  assert.ok(h.includes("async function setShotAudio(sh,blob,src)") && h.includes("function recVoice(i)") && h.includes("function upVoice(inp,i)"));
  assert.ok(h.includes('id="stageTbl"') && h.includes("PiToonProviders.stageStatus("));
  assert.ok(!/pollinations/i.test(h)); assert.ok(!/playbackRate\s*=/.test(h)); assert.ok(!/mms-tts|edge-tts/i.test(h));
  assert.ok(!/catch\([^)]*\)\{[^}]*demoScript\(\)/.test(h), "không rơi im lặng về truyện mẫu");
  const t = await readFile(path.join(ROOT, "tappham.js"), "utf8");
  assert.ok(!t.includes("Phim hoạt hình thật do xưởng phim làm"), "phim tạo 100% trong app");
  assert.ok(t.includes("if (sh.aud) return"), "pipeline không đốt lại lượt TTS free / không ghi đè giọng nạp");
});

test("reframeVF: biểu thức crop ffmpeg hợp lệ (ffmpeg thật) cho ảnh 16:9 → 9:16 tại tâm fx", async () => {
  const h = await readFile(path.join(ROOT, "index.html"), "utf8");
  const src = h.match(/function reframeVF\(sh\)\{[^\n]*\}/)[0];
  const reframeVF = new Function(src + ";return reframeVF")();
  const vf = reframeVF({ fx: 0.7 });
  assert.equal(vf, "crop=w='trunc(min(iw,ih*9/16)/2)*2':h=ih:x='max(0,min(iw-ow,0.700*iw-ow/2))':y=0,");
  const { execFileSync } = await import("node:child_process");
  try { execFileSync("ffmpeg", ["-version"], { stdio: "ignore" }); } catch { return; }
  const out = execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=size=1280x720:duration=0.2", "-vf", vf + "scale=720:1280", "-f", "null", "-"], { encoding: "utf8" });
  assert.equal(out.trim(), "");
});
