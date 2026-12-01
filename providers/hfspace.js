// Hugging Face Space (Gradio) — gọi thẳng từ trình duyệt (CORS mở cho mọi origin), KHÔNG cần Cloudflare Worker.
// Dùng cho chế độ Bản nháp khi chưa có Worker: ảnh Z-Image Turbo / FLUX.2 klein 4B (Apache-2.0) trên ZeroGPU.
// Quota GPU tính cho NGƯỜI GỌI (IP khách ~2 phút/ngày; có HF_TOKEN miễn phí 5 phút/ngày). Lỗi luôn báo rõ, không fallback im lặng.
import { ProviderError } from "./common.js";

/** "Tongyi-MAI/Z-Image-Turbo" → "https://tongyi-mai-z-image-turbo.hf.space" */
export function spaceHost(id) {
  const s = String(id || "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  if (!s || !String(id).includes("/")) throw new ProviderError(`Space không hợp lệ: ${id}`, { provider: "hf-space", code: "BAD_SPACE" });
  return `https://${s}.hf.space`;
}

/** Thông báo tiếng Việt cho lỗi Space (quota ZeroGPU, Space ngủ, lỗi khác). */
export function spaceErrorMessage(raw, { space, hasToken } = {}) {
  const m = String(raw || "").trim();
  if (/zerogpu|gpu quota|quota exceeded|exceeded your|runs limit|requested gpu duration|larger than the maximum/i.test(m)) {
    return { code: "QUOTA", msg: `Hết lượt GPU miễn phí của Hugging Face (${space}) cho hôm nay${hasToken ? " (token HF free: 5 phút GPU/ngày)" : " (khách chưa đăng nhập: ~2 phút GPU/ngày)"}. Quota hồi sau ~24 giờ. Cách làm tiếp ngay: ${hasToken ? "" : "nhập HF_TOKEN miễn phí trong ⚙ Cài đặt, "}tải ảnh lên bằng nút ⬆, hoặc nhập Cloudflare Worker URL.` };
  }
  if (/sleeping|paused|building|not running|503|502/i.test(m)) return { code: "SPACE_DOWN", msg: `Space ${space} đang ngủ/khởi động — đợi 1–2 phút rồi bấm lại.` };
  return { code: "SPACE_ERROR", msg: `Space ${space} báo lỗi: ${m.slice(0, 200) || "không rõ (Space không trả chi tiết)"}` };
}

const sess = () => Math.random().toString(36).slice(2, 13);

async function fetchT(f, url, init, ms, space) {
  const ac = new AbortController(); const to = setTimeout(() => ac.abort(), ms);
  try { return await f(url, { ...init, signal: ac.signal }); }
  catch (e) { throw new ProviderError(`Hugging Face ${space}: ${e.name === "AbortError" ? "quá thời gian chờ" : "lỗi mạng (" + e.message + ")"} → kiểm tra mạng rồi thử lại.`, { provider: "hf-space", code: e.name === "AbortError" ? "TIMEOUT" : "NETWORK" }); }
  finally { clearTimeout(to); }
}

/** Tìm fn_index của api_name trong /config của Space. */
export function fnIndexFromConfig(cfg, apiName) {
  const name = String(apiName || "").replace(/^\//, "");
  const deps = cfg?.dependencies || [];
  for (let i = 0; i < deps.length; i++) if (deps[i].api_name === name) return deps[i].id ?? i;
  throw new ProviderError(`Space không có API /${name}`, { provider: "hf-space", code: "NO_API" });
}

/** Đọc luồng SSE /gradio_api/queue/data → trả output.data khi process_completed (success) hoặc ném lỗi tiếng Việt. */
export async function readQueueStream(res, { eventId, space, hasToken, onStatus } = {}) {
  if (!res.ok) { const t = await res.text().catch(() => ""); const e = spaceErrorMessage(`HTTP ${res.status} ${t}`, { space, hasToken }); throw new ProviderError(e.msg, { provider: "hf-space", code: e.code, status: res.status }); }
  const rd = res.body.getReader(); const dec = new TextDecoder(); let buf = "";
  const handle = (line) => {
    if (!line.startsWith("data:")) return null;
    let j; try { j = JSON.parse(line.slice(5).trim()); } catch { return null; }
    if (!j || (eventId && j.event_id && j.event_id !== eventId)) return null;
    if (j.msg === "estimation" || j.msg === "process_starts" || j.msg === "progress") { onStatus && onStatus(j.msg, j); return null; }
    if (j.msg === "process_completed") {
      if (j.success && j.output && !j.output.error) return { ok: true, data: j.output.data };
      const e = spaceErrorMessage(j.output?.error || j.title || "", { space, hasToken });
      return { ok: false, err: new ProviderError(e.msg, { provider: "hf-space", code: e.code }) };
    }
    if (j.msg === "unexpected_error" || j.msg === "queue_full") { const e = spaceErrorMessage(j.message || j.msg, { space, hasToken }); return { ok: false, err: new ProviderError(e.msg, { provider: "hf-space", code: e.code }) }; }
    return null;
  };
  for (;;) {
    const { value, done } = await rd.read();
    if (value) buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, ""); buf = buf.slice(i + 1);
      const r = handle(line);
      if (r) { try { rd.cancel(); } catch { /* bỏ qua */ } if (r.ok) return r.data; throw r.err; }
    }
    if (done) { const r = handle(buf.trim()); if (r) { if (r.ok) return r.data; throw r.err; } break; }
  }
  throw new ProviderError(`Hugging Face ${space}: luồng kết quả đóng mà chưa có ảnh — thử lại.`, { provider: "hf-space", code: "STREAM_CLOSED" });
}

/** Tìm URL file đầu tiên trong output Gradio (gallery / image / FileData). */
export function firstFileUrl(x, host) {
  if (!x) return null;
  if (typeof x === "string") return /^https?:\/\//.test(x) && /\/file=|\.(png|jpe?g|webp)(\?|$)/i.test(x) ? x : null;
  if (Array.isArray(x)) { for (const y of x) { const u = firstFileUrl(y, host); if (u) return u; } return null; }
  if (typeof x === "object") {
    if (x.url && typeof x.url === "string") return x.url;
    if (x.path && typeof x.path === "string" && host && (x.meta?._type === "gradio.FileData" || /^\/tmp\//.test(x.path))) return `${host}/gradio_api/file=${x.path}`;
    for (const k of ["image", "value", "data"]) if (x[k]) { const u = firstFileUrl(x[k], host); if (u) return u; }
  }
  return null;
}

/**
 * Gọi 1 API của Space qua hàng đợi Gradio (queue/join + queue/data SSE) — giống @gradio/client, không cần thư viện.
 * opts: { space, apiName, data(files) => array, files: [Blob], token, fetchImpl, timeoutMs, onStatus }
 */
export async function callSpace(opts) {
  const { space, apiName, token, onStatus } = opts;
  const f = opts.fetchImpl || globalThis.fetch;
  const host = spaceHost(space);
  const ms = opts.timeoutMs || 300000;
  const auth = token ? { Authorization: `Bearer ${token}` } : {};
  const cr = await fetchT(f, `${host}/config`, { headers: auth }, 60000, space);
  if (!cr.ok) { const e = spaceErrorMessage(`HTTP ${cr.status}`, { space, hasToken: !!token }); throw new ProviderError(e.msg, { provider: "hf-space", code: e.code, status: cr.status }); }
  const fnIndex = fnIndexFromConfig(await cr.json(), apiName);
  const uploaded = [];
  for (const [i, b] of (opts.files || []).entries()) {
    const fd = new FormData(); fd.append("files", b, `ref_${i}.${/png/.test(b.type) ? "png" : "jpg"}`);
    const ur = await fetchT(f, `${host}/gradio_api/upload`, { method: "POST", headers: auth, body: fd }, 120000, space);
    if (!ur.ok) { const e = spaceErrorMessage(`upload HTTP ${ur.status}`, { space, hasToken: !!token }); throw new ProviderError(e.msg, { provider: "hf-space", code: e.code }); }
    const paths = await ur.json(); uploaded.push({ path: paths[0], meta: { _type: "gradio.FileData" }, orig_name: `ref_${i}.jpg`, mime_type: b.type || "image/jpeg" });
  }
  const session_hash = sess();
  const body = { data: opts.data(uploaded), fn_index: fnIndex, session_hash, event_data: null, trigger_id: null };
  const jr = await fetchT(f, `${host}/gradio_api/queue/join`, { method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify(body) }, 60000, space);
  if (!jr.ok) { const t = await jr.text().catch(() => ""); const e = spaceErrorMessage(`HTTP ${jr.status} ${t}`, { space, hasToken: !!token }); throw new ProviderError(e.msg, { provider: "hf-space", code: e.code, status: jr.status }); }
  const { event_id } = await jr.json();
  // Timeout bao trùm cả luồng SSE (không chỉ lúc nhận header).
  const ac = new AbortController(); const to = setTimeout(() => ac.abort(), ms);
  try {
    let sr;
    try { sr = await f(`${host}/gradio_api/queue/data?session_hash=${session_hash}`, { headers: { ...auth, Accept: "text/event-stream" }, signal: ac.signal }); }
    catch (e) { throw new ProviderError(`Hugging Face ${space}: ${e.name === "AbortError" ? "quá thời gian chờ" : "lỗi mạng (" + e.message + ")"} → thử lại.`, { provider: "hf-space", code: e.name === "AbortError" ? "TIMEOUT" : "NETWORK" }); }
    const data = await readQueueStream(sr, { eventId: event_id, space, hasToken: !!token, onStatus }).catch((e) => {
      if (e && e.name === "AbortError") throw new ProviderError(`Hugging Face ${space}: quá ${Math.round(ms / 1000)}s chưa xong (hàng đợi đông) → thử lại sau.`, { provider: "hf-space", code: "TIMEOUT" });
      throw e;
    });
    return { data, host, event_id };
  } finally { clearTimeout(to); }
}
