// PiToon providers — tiện ích chung (trình duyệt + Node.js).
// Kết quả chuẩn của mọi adapter: { blob, url, text, sfxCues, meta: { provider, model, seed, cost_usd, license, profile, duration_ms } }
import { assertModelAllowed, LicenseGateError } from "./license-gate.js";

export class ProviderError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = "ProviderError";
    this.code = details.code || "PROVIDER";
    this.provider = details.provider || null;
    this.status = details.status ?? null;
  }
}
export { LicenseGateError };

export const isNode = typeof process !== "undefined" && !!process.versions?.node && typeof window === "undefined";
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => (typeof performance !== "undefined" ? performance.now() : Date.now());

/** Đơn giá theo độ phân giải (nếu registry có by_resolution); độ phân giải lạ → null (chưa xác minh). */
export function unitPrice(p, resolution) {
  if (!p) return 0;
  if (p.by_resolution && resolution) return p.by_resolution[resolution] ?? null;
  return p.usd;
}

/** Kling LipSync: $0,014/s làm tròn lên bội 5 giây → Math.ceil(s/5)×5×$0,014 ($0,07/khối 5s). */
export function ceilBlockSeconds(seconds, block = 5) {
  const s = Math.max(0, +seconds || 0);
  return Math.ceil(s / block - 1e-9) * block;
}

/** Ước tính chi phí USD từ bảng giá registry. units: { images, seconds, chars, minutes, calls, inputImages, episodes, resolution } */
export function estimateCost(model, units = {}) {
  const p = model?.pricing;
  if (!p) return 0;
  const usd = unitPrice(p, units.resolution);
  if (usd == null) return null; // chưa xác minh giá
  let c = 0;
  switch (p.unit) {
    case "per_image": c = usd * (units.images ?? 1); break;
    case "per_second": c = usd * (units.seconds ?? 0) + (p.plus_per_input_image || 0) * (units.inputImages ?? 0); break;
    case "per_second_ceil_block": c = usd * ceilBlockSeconds(units.seconds ?? 0, p.block_s || 5); break;
    case "per_5s_block": c = usd * Math.ceil((units.seconds ?? 0) / 5); break;
    case "per_1k_chars": c = usd * (units.chars ?? 0) / 1000; break;
    case "per_minute": c = usd * (units.minutes ?? (units.seconds ?? 0) / 60); break;
    case "per_call": c = usd * (units.calls ?? 1); break;
    case "per_episode_estimate": c = usd * (units.episodes ?? 1); break;
    default: c = 0;
  }
  return Math.round(c * 1e6) / 1e6;
}

/** Chuỗi đơn giá dễ đọc (bảng model trong ⚙ Cài đặt). */
export function formatPrice(p) {
  if (!p) return "—";
  if (p.usd == null) return "chưa xác minh";
  const $ = (x) => "$" + String(+x.toFixed(4)).replace(".", ",");
  switch (p.unit) {
    case "per_image": return p.usd ? `${$(p.usd)}/ảnh` : "0đ";
    case "per_second": return `${$(p.usd)}/s${p.by_resolution ? " (720p)" : ""}${p.plus_per_input_image ? ` + ${$(p.plus_per_input_image)}/ảnh vào` : ""}`;
    case "per_second_ceil_block": return `${$(p.usd)}/s, làm tròn lên bội ${p.block_s || 5}s (= ${$(p.usd * (p.block_s || 5))}/khối ${p.block_s || 5}s)`;
    case "per_1k_chars": return `${$(p.usd)}/1.000 ký tự`;
    case "per_minute": return `${$(p.usd)}/phút`;
    case "per_call": return `${$(p.usd)}/lần`;
    case "per_episode_estimate": return `~${$(p.usd)}/tập`;
    default: return $(p.usd);
  }
}

/** Nhận dạng WAV hoàn chỉnh (magic bytes "RIFF" … "WAVE"). */
export function isRiffWav(u8) {
  return !!u8 && u8.length >= 12 && u8[0] === 0x52 && u8[1] === 0x49 && u8[2] === 0x46 && u8[3] === 0x46 && u8[8] === 0x57 && u8[9] === 0x41 && u8[10] === 0x56 && u8[11] === 0x45;
}

export function makeResult({ blob = null, url = null, text = null, sfxCues = [], meta = {} } = {}) {
  return {
    blob, url, text, sfxCues,
    meta: {
      provider: meta.provider ?? null, model: meta.model ?? null, seed: meta.seed ?? null,
      cost_usd: meta.cost_usd ?? 0, license: meta.license ?? null, profile: meta.profile ?? null,
      duration_ms: meta.duration_ms ?? 0, ...meta,
    },
  };
}

/** Tạo header xác thực upstream theo kiểu của provider (dùng khi gọi trực tiếp từ Node, hoặc trong Worker). */
export function upstreamAuthHeaders(providerCfg, key) {
  if (!key) return {};
  switch (providerCfg?.auth) {
    case "Key": return { Authorization: "Key " + key };
    case "Bearer": return { Authorization: "Bearer " + key };
    case "x-goog-api-key": return { "x-goog-api-key": key };
    case "xi-api-key": return { "xi-api-key": key };
    default: return {};
  }
}

/**
 * Gọi upstream qua Cloudflare Worker (trình duyệt) hoặc trực tiếp (Node, ctx.direct=true).
 * ctx: { registry, workerUrl, keys, fetchImpl, direct, timeoutMs }
 */
export async function callUpstream(ctx, { provider, host, path, method = "POST", body, headers = {}, timeoutMs, raw = false }) {
  const pc = ctx.registry?.providers?.[provider];
  if (!pc) throw new ProviderError(`Không có provider "${provider}" trong registry`, { provider, code: "NO_PROVIDER" });
  host = host || pc.hosts[0];
  if (!pc.hosts.includes(host)) throw new ProviderError(`Host "${host}" không nằm trong allowlist của ${provider}`, { provider, code: "HOST_NOT_ALLOWED" });
  const keyName = pc.key_slot;
  const key = keyName ? ctx.keys?.[keyName] : null;
  if (keyName && !key) throw new ProviderError(`Thiếu ${keyName} — mở ⚙ Cài đặt để nhập key (chỉ lưu trên trình duyệt này).`, { provider, code: "NO_KEY" });
  const f = ctx.fetchImpl || globalThis.fetch;
  const p = String(path || "").replace(/^\/+/, "");
  let url, hd;
  if (ctx.direct || (pc.browser_cors && !ctx.workerUrl)) {
    url = `https://${host}/${p}`;
    hd = { ...upstreamAuthHeaders(pc, key), ...headers };
  } else {
    if (!ctx.workerUrl) throw new ProviderError("Chưa có địa chỉ Cloudflare Worker — mở ⚙ Cài đặt để nhập (bắt buộc ở chế độ trả phí do chặn CORS).", { provider, code: "NO_WORKER" });
    url = `${String(ctx.workerUrl).replace(/\/+$/, "")}/proxy/${provider}/${host}/${p}`;
    hd = { ...nodeOriginHeader(ctx), ...headers, "X-Provider-Key": key || "" };
  }
  if (body !== undefined && !(body instanceof Uint8Array) && !(typeof Blob !== "undefined" && body instanceof Blob) && typeof body !== "string") {
    hd["Content-Type"] = "application/json";
    body = JSON.stringify(body);
  }
  const ac = new AbortController();
  const to = setTimeout(() => ac.abort(), timeoutMs || ctx.timeoutMs || 120000);
  let r;
  try {
    r = await f(url, { method, headers: hd, body: method === "GET" ? undefined : body, signal: ac.signal });
  } catch (e) {
    throw new ProviderError(`${provider}: lỗi mạng hoặc quá thời gian (${e.name === "AbortError" ? "timeout" : e.message})`, { provider, code: e.name === "AbortError" ? "TIMEOUT" : "NETWORK" });
  } finally { clearTimeout(to); }
  if (raw) return r;
  const txt = await r.text();
  let j; try { j = txt ? JSON.parse(txt) : {}; } catch { j = { raw: txt }; }
  if (!r.ok) {
    const msg = j?.error?.message || j?.detail?.[0]?.msg || (typeof j?.detail === "string" ? j.detail : "") || j?.message || txt.slice(0, 200);
    if (r.status === 429) throw new ProviderError(`${provider} HTTP 429: hết lượt miễn phí/giới hạn tốc độ${provider === "gemini" ? " của Gemini (gói free: TTS ~10 lượt/ngày, 3 lượt/phút; lượt ngày hồi lúc 15:00 giờ VN)" : ""} — đợi rồi thử lại. (${String(msg).slice(0, 120)})`, { provider, status: 429, code: "RATE_LIMIT" });
    if ((r.status === 400 || r.status === 403) && provider === "gemini" && /api key|API_KEY|permission/i.test(msg)) throw new ProviderError(`Gemini từ chối key (HTTP ${r.status}) — kiểm tra lại GEMINI_API_KEY trong ⚙ Cài đặt. (${String(msg).slice(0, 120)})`, { provider, status: r.status, code: "BAD_KEY" });
    throw new ProviderError(`${provider} HTTP ${r.status}: ${msg}`, { provider, status: r.status, code: "HTTP" });
  }
  return j;
}

/** Hàng đợi fal.ai: submit → poll status → lấy kết quả. Hỗ trợ job dài (Kling LipSync ~12 phút). */
export async function falQueue(ctx, endpoint, input, { pollMs = 5000, timeoutSec = 600, onStatus, onSubmit } = {}) {
  if (ctx.pollMs != null) pollMs = ctx.pollMs;
  const sub = await callUpstream(ctx, { provider: "fal", host: "queue.fal.run", path: endpoint, body: input });
  const rid = sub.request_id;
  if (!rid) throw new ProviderError("fal.ai: không nhận được request_id", { provider: "fal" });
  // Ghi request_id NGAY khi submit (job đã tính tiền) — để log chi phí không mất nếu bước sau lỗi/timeout.
  if (onSubmit) { try { await onSubmit(rid, endpoint); } catch { /* log không được chặn job */ } }
  const rel = (u, fallback) => {
    if (!u) return fallback;
    const m = String(u).match(/^https:\/\/queue\.fal\.run\/(.+)$/);
    return m ? m[1] : fallback;
  };
  const base = endpoint.split("/").slice(0, 2).join("/");
  const statusPath = rel(sub.status_url, `${base}/requests/${rid}/status`);
  const resultPath = rel(sub.response_url, `${base}/requests/${rid}`);
  const t0 = Date.now();
  while (true) {
    if (Date.now() - t0 > timeoutSec * 1000) { const e = new ProviderError(`fal.ai ${endpoint}: quá ${timeoutSec}s chưa xong (request ${rid})`, { provider: "fal", code: "TIMEOUT" }); e.request_id = rid; throw e; }
    await sleep(pollMs);
    const st = await callUpstream(ctx, { provider: "fal", host: "queue.fal.run", path: statusPath, method: "GET" });
    onStatus && onStatus(st.status, st);
    if (st.status === "COMPLETED") break;
    if (st.status === "FAILED" || st.status === "ERROR" || st.error) { const e = new ProviderError(`fal.ai ${endpoint}: ${st.error || st.status}`, { provider: "fal" }); e.request_id = rid; throw e; }
  }
  const out = await callUpstream(ctx, { provider: "fal", host: "queue.fal.run", path: resultPath, method: "GET" });
  return { request_id: rid, output: out, elapsed_ms: Date.now() - t0 };
}

/** Lấy model + kiểm tra License Gate (bắt buộc trước mọi request). */
export function gateModel(ctx, modelId, kind, extra = {}) {
  const m = assertModelAllowed(modelId, { kind, profile: ctx.profile, ...extra }, ctx.registry);
  return m;
}

export async function fetchBlob(ctx, url) {
  if (!url) return null;
  if (String(url).startsWith("data:")) return dataUrlToBlob(url);
  const f = ctx.fetchImpl || globalThis.fetch;
  const r = await f(url);
  if (!r.ok) throw new ProviderError(`Tải file kết quả lỗi HTTP ${r.status}`, { code: "DOWNLOAD" });
  return await r.blob();
}

export function dataUrlToBlob(du) {
  const [h, b64] = String(du).split(",");
  const mime = (h.match(/data:([^;]+)/) || [])[1] || "application/octet-stream";
  const bin = typeof atob === "function" ? atob(b64) : Buffer.from(b64, "base64").toString("binary");
  const u8 = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  return new Blob([u8], { type: mime });
}

export async function blobToDataUrl(blob) {
  const buf = new Uint8Array(await blob.arrayBuffer());
  let s = "";
  for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
  const b64 = typeof btoa === "function" ? btoa(s) : Buffer.from(s, "binary").toString("base64");
  return `data:${blob.type || "application/octet-stream"};base64,${b64}`;
}

/** PCM 16-bit little-endian → WAV Blob (Gemini TTS trả PCM 24 kHz). */
export function pcm16ToWav(u8, sampleRate = 24000, channels = 1) {
  const b = new ArrayBuffer(44 + u8.length), v = new DataView(b);
  const w = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  w(0, "RIFF"); v.setUint32(4, 36 + u8.length, true); w(8, "WAVE"); w(12, "fmt ");
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, channels, true); v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * channels * 2, true); v.setUint16(32, channels * 2, true); v.setUint16(34, 16, true);
  w(36, "data"); v.setUint32(40, u8.length, true); new Uint8Array(b, 44).set(u8);
  return new Blob([b], { type: "audio/wav" });
}

export function b64ToU8(b64) {
  const bin = typeof atob === "function" ? atob(b64) : Buffer.from(b64, "base64").toString("binary");
  const u8 = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  return u8;
}

export const timer = () => { const t0 = now(); return () => Math.round(now() - t0); };

/** Gọi route riêng của Worker (/cf/image, /cf/asr, /jobs/...). */
/** Origin hợp lệ khi gọi Worker từ Node (không có window.location.origin) — Worker chỉ nhận origin trong allowlist (CORS → 403). */
export const DEFAULT_WORKER_ORIGIN = "https://giaangroup-ui.github.io";
export function nodeOriginHeader(ctx = {}) {
  const inBrowser = typeof window !== "undefined" && window.location && window.location.origin && window.location.origin !== "null";
  if (inBrowser) return {}; // trình duyệt tự gắn Origin (header cấm, không ghi đè)
  const env = (typeof process !== "undefined" && process.env) || {};
  return { Origin: ctx.workerOrigin || env.PITOON_WORKER_ORIGIN || DEFAULT_WORKER_ORIGIN };
}

/** fal từ chối data URI base64 (payload quá lớn / data URI không hợp lệ)? → dùng fal storage. */
export function isFalDataUriRejection(e) {
  if (!e) return false;
  const msg = String(e.message || "");
  if (e.status === 413) return true;
  if (e.status === 422 || e.status === 400 || e.status == null) return /data[ _:-]?ur[il]|base64|payload|too large|entity too large|request body|could not (download|fetch)|invalid (url|uri)|file_url/i.test(msg);
  return false;
}

/** Upload Blob lên fal storage: POST rest.alpha.fal.ai/storage/upload/initiate → PUT upload_url → trả file_url. */
export async function falStorageUpload(ctx, blob, fileName = "upload.bin") {
  const type = blob.type || "application/octet-stream";
  const init = await callUpstream(ctx, { provider: "fal", host: "rest.alpha.fal.ai", path: "storage/upload/initiate", body: { content_type: type, file_name: fileName } });
  if (!init || !/^https:\/\//.test(init.upload_url || "") || !/^https:\/\//.test(init.file_url || "")) throw new ProviderError("fal storage: initiate không trả upload_url/file_url hợp lệ", { provider: "fal", code: "FAL_UPLOAD" });
  const f = ctx.fetchImpl || globalThis.fetch;
  let r;
  try { r = await f(init.upload_url, { method: "PUT", headers: { "Content-Type": type }, body: blob }); }
  catch (e) { throw new ProviderError(`fal storage: PUT lỗi mạng (${e.message})`, { provider: "fal", code: "FAL_UPLOAD" }); }
  if (!r.ok) throw new ProviderError(`fal storage: PUT HTTP ${r.status}`, { provider: "fal", status: r.status, code: "FAL_UPLOAD" });
  return init.file_url;
}

/**
 * Chạy job fal với input data URI; nếu fal từ chối data URI (413/422…) → tự upload các Blob lên fal storage và chạy lại bằng file_url.
 * blobs: { field: Blob } — chỉ các trường đang là data URI mới upload.
 */
export async function withFalUploadFallback(ctx, input, blobs, run) {
  const dataFields = Object.keys(blobs || {}).filter((k) => typeof input[k] === "string" && input[k].startsWith("data:"));
  try { return { ...(await run(input)), uploaded: null }; }
  catch (e) {
    if (!dataFields.length || !isFalDataUriRejection(e)) throw e;
    const next = { ...input }, uploaded = {};
    for (const k of dataFields) { const b = blobs[k]; const ext = (b.type.split("/")[1] || "bin").replace("mpeg", "mp3"); next[k] = uploaded[k] = await falStorageUpload(ctx, b, `${k}.${ext}`); }
    const out = await run(next);
    return { ...out, uploaded, first_error: e.message, first_request_id: e.request_id || null };
  }
}

export async function callWorkerRoute(ctx, route, { method = "POST", body, headers = {}, timeoutMs } = {}) {
  if (!ctx.workerUrl) throw new ProviderError("Chưa có địa chỉ Cloudflare Worker — mở ⚙ Cài đặt để nhập.", { provider: "cf-ai", code: "NO_WORKER" });
  const f = ctx.fetchImpl || globalThis.fetch;
  const hd = { ...nodeOriginHeader(ctx), ...headers };
  if (body !== undefined && typeof body === "object" && !(body instanceof Uint8Array) && !(typeof Blob !== "undefined" && body instanceof Blob) && !(typeof FormData !== "undefined" && body instanceof FormData)) { hd["Content-Type"] = "application/json"; body = JSON.stringify(body); }
  const ac = new AbortController(); const to = setTimeout(() => ac.abort(), timeoutMs || ctx.timeoutMs || 120000);
  let r;
  try { r = await f(String(ctx.workerUrl).replace(/\/+$/, "") + route, { method, headers: hd, body, signal: ac.signal }); }
  catch (e) { throw new ProviderError(`Worker ${route}: lỗi mạng/timeout (${e.message})`, { provider: "cf-ai", code: "NETWORK" }); }
  finally { clearTimeout(to); }
  if (!r.ok) { const t = await r.text().catch(() => ""); throw new ProviderError(`Worker ${route} HTTP ${r.status}: ${t.slice(0, 200)}`, { provider: "cf-ai", status: r.status }); }
  return r;
}
