// PiToon Cloudflare Worker mỏng (gói Free): CORS proxy BYOK + Workers AI (FLUX.2 klein 4B, Whisper) + checkpoint job.
// NGUYÊN TẮC: KHÔNG lưu, KHÔNG log bất kỳ API key / X-Provider-Key / Authorization nào. Không có open proxy.

export const ALLOWED_ORIGINS = ["https://giaangroup-ui.github.io"];
const LOCAL_ORIGIN = /^http:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?$/;

// Provider → host được phép + cách gắn key upstream. Chỉ những host này mới được proxy (chống SSRF/open proxy).
export const UPSTREAMS = {
  xai: { hosts: ["api.x.ai"], auth: (k) => ({ Authorization: "Bearer " + k }) },
  fal: { hosts: ["queue.fal.run", "fal.run", "rest.alpha.fal.ai"], auth: (k) => ({ Authorization: "Key " + k }) },
  kling: { hosts: ["api.klingai.com"], auth: (k) => ({ Authorization: "Bearer " + k }) },
  minimax: { hosts: ["api.minimax.io"], auth: (k) => ({ Authorization: "Bearer " + k }) },
  vbee: { hosts: ["vbee.vn"], auth: (k) => ({ Authorization: "Bearer " + k }) },
  gemini: { hosts: ["generativelanguage.googleapis.com"], auth: (k) => ({ "x-goog-api-key": k }) },
  elevenlabs: { hosts: ["api.elevenlabs.io"], auth: (k) => ({ "xi-api-key": k }) },
};
export const ALLOWED_HOSTS = [...new Set(Object.values(UPSTREAMS).flatMap((u) => u.hosts))];

const SENSITIVE = /^(x-provider-key|authorization|x-goog-api-key|xi-api-key|cookie|set-cookie|x-api-key)$/i;
const MAX_BODY = 25 * 1024 * 1024;
const JOB_ID = /^[A-Za-z0-9_-]{6,64}$/;

export function isAllowedOrigin(origin) {
  return !!origin && (ALLOWED_ORIGINS.includes(origin) || LOCAL_ORIGIN.test(origin));
}

function corsHeaders(origin) {
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, PUT, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Provider-Key",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

function json(data, status, origin) {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json; charset=utf-8", ...(origin ? corsHeaders(origin) : {}) } });
}

/** Chỉ log thông tin không nhạy cảm (không bao giờ có header/key/body). */
function safeLog(env, msg) {
  if (env && env.LOG_LEVEL === "debug") console.log(String(msg).replace(/(key|token|bearer|authorization)[^\s]*/gi, "[redacted]"));
}

async function proxy(request, env, origin, provider, rest) {
  const up = UPSTREAMS[provider];
  if (!up) return json({ error: "provider_not_allowed" }, 403, origin);
  const slash = rest.indexOf("/");
  const host = (slash < 0 ? rest : rest.slice(0, slash)).toLowerCase();
  const path = slash < 0 ? "" : rest.slice(slash + 1);
  if (!up.hosts.includes(host) || /[@:\\]/.test(host)) return json({ error: "host_not_allowed" }, 403, origin);
  if (!["GET", "POST"].includes(request.method)) return json({ error: "method_not_allowed" }, 405, origin);
  const key = request.headers.get("X-Provider-Key");
  if (!key) return json({ error: "missing_provider_key" }, 401, origin);
  const len = +(request.headers.get("Content-Length") || 0);
  if (len > MAX_BODY) return json({ error: "body_too_large" }, 413, origin);
  const src = new URL(request.url);
  const target = new URL(`https://${host}/${path}`);
  target.search = src.search;
  if (target.hostname !== host || target.protocol !== "https:") return json({ error: "host_not_allowed" }, 403, origin);
  const headers = { ...up.auth(key) };
  const ct = request.headers.get("Content-Type"); if (ct) headers["Content-Type"] = ct;
  safeLog(env, `proxy ${provider} ${host} ${request.method}`);
  let r;
  try {
    r = await fetch(target.toString(), { method: request.method, headers, body: request.method === "GET" ? undefined : request.body, redirect: "manual" });
  } catch (e) {
    return json({ error: "upstream_unreachable" }, 502, origin);
  }
  const out = new Headers();
  for (const [k, v] of r.headers) if (!SENSITIVE.test(k) && !/^(access-control-|content-encoding|content-length|transfer-encoding|connection)/i.test(k)) out.set(k, v);
  for (const [k, v] of Object.entries(corsHeaders(origin))) out.set(k, v);
  return new Response(r.body, { status: r.status, headers: out });
}

// ---------- P5: rate limit gọn nhẹ cho route tốn Neurons (/cf/image, /cf/asr) ----------
// Lớp 1: bộ đếm in-memory theo isolate (IP + route, cửa sổ phút). Lớp 2 (tùy chọn): KV `RATE` đếm theo ngày.
export const RATE_DEFAULTS = { "/cf/image": { perMin: 6, perDay: 60 }, "/cf/asr": { perMin: 20, perDay: 300 } };
const MEM = new Map();
export function _resetRateLimit() { MEM.clear(); }
function limitsFor(env, route) {
  const d = RATE_DEFAULTS[route];
  const k = route === "/cf/image" ? "IMAGE" : "ASR";
  return { perMin: +(env[`RL_${k}_PER_MIN`] || d.perMin), perDay: +(env[`RL_${k}_PER_DAY`] || d.perDay) };
}
export async function rateLimit(request, env, route, now = Date.now()) {
  const ip = request.headers.get("CF-Connecting-IP") || request.headers.get("X-Forwarded-For") || "unknown";
  const { perMin, perDay } = limitsFor(env, route);
  const minute = Math.floor(now / 60000), day = Math.floor(now / 86400000);
  const mk = `${route}|${ip}|m${minute}`, dk = `${route}|${ip}|d${day}`;
  if (MEM.size > 5000) MEM.clear();
  const m = (MEM.get(mk) || 0) + 1, d = (MEM.get(dk) || 0) + 1;
  MEM.set(mk, m); MEM.set(dk, d);
  if (m > perMin) return { ok: false, retryAfter: 60 - Math.floor((now / 1000) % 60), scope: "minute" };
  if (d > perDay) return { ok: false, retryAfter: 3600, scope: "day" };
  if (env.RATE) {
    const key = `rl:${route}:${ip}:${day}`;
    const n = (+(await env.RATE.get(key)) || 0) + 1;
    if (n > perDay) return { ok: false, retryAfter: 3600, scope: "day" };
    await env.RATE.put(key, String(n), { expirationTtl: 2 * 86400 });
  }
  return { ok: true };
}

const MAX_REF_BYTES = 2 * 1024 * 1024;
async function cfImage(request, env, origin) {
  if (!env.AI) return json({ error: "workers_ai_binding_missing" }, 501, origin);
  // B11: chỉ nhận multipart/form-data (prompt, width, height, seed, input_image_0..3 dạng Blob/File). Không JSON base64.
  if (!/^multipart\/form-data/i.test(request.headers.get("Content-Type") || "")) return json({ error: "multipart_required" }, 415, origin);
  const len = +(request.headers.get("Content-Length") || 0);
  if (len > MAX_BODY) return json({ error: "body_too_large" }, 413, origin);
  let inp;
  try { inp = await request.formData(); } catch { return json({ error: "bad_multipart" }, 400, origin); }
  const prompt = inp.get("prompt");
  if (!prompt || typeof prompt !== "string") return json({ error: "missing_prompt" }, 400, origin);
  const clamp = (v, d) => String(Math.max(256, Math.min(+v || d, 1920)));
  const form = new FormData();
  form.append("prompt", prompt.slice(0, 2048));
  form.append("width", clamp(inp.get("width"), 1024));
  form.append("height", clamp(inp.get("height"), 768));
  const seed = inp.get("seed"); if (seed != null && seed !== "" && Number.isFinite(+seed)) form.append("seed", String(Math.floor(+seed)));
  for (let i = 0; i < 4; i++) {
    const f = inp.get("input_image_" + i);
    if (f == null) continue;
    if (typeof f === "string") return json({ error: "input_image_must_be_file" }, 400, origin);
    if (f.size > MAX_REF_BYTES || !/^image\/(png|jpe?g|webp)$/i.test(f.type || "image/png")) return json({ error: "bad_input_image_" + i }, 400, origin);
    form.append("input_image_" + i, f, f.name || `ref_${i}.png`); // Blob đi thẳng, không giải mã/mã hóa trong Worker
  }
  const model = "@cf/black-forest-labs/flux-2-klein-4b"; // Apache-2.0 — model duy nhất được phép ở route này
  const fr = new Response(form);
  const res = await env.AI.run(model, { multipart: { body: fr.body, contentType: fr.headers.get("content-type") } });
  if (res instanceof ReadableStream) return new Response(res, { status: 200, headers: { "Content-Type": "image/jpeg", ...corsHeaders(origin) } });
  if (!res || !res.image) return json({ error: "no_image" }, 502, origin);
  // Trả base64 nguyên trạng (không vòng lặp giải mã trong Worker — trình duyệt tự giải mã).
  return json({ image_b64: res.image, mime: "image/jpeg" }, 200, origin);
}

async function cfAsr(request, env, origin) {
  if (!env.AI) return json({ error: "workers_ai_binding_missing" }, 501, origin);
  const len = +(request.headers.get("Content-Length") || 0);
  if (len > MAX_BODY) return json({ error: "body_too_large" }, 413, origin);
  if (!/^multipart\/form-data/i.test(request.headers.get("Content-Type") || "")) return json({ error: "multipart_required" }, 415, origin);
  let inp;
  try { inp = await request.formData(); } catch { return json({ error: "bad_multipart" }, 400, origin); }
  let audio = inp.get("audio_b64");
  if (typeof audio !== "string" || !audio) {
    const f = inp.get("audio");
    // Chỉ dùng mã hóa base64 GỐC của runtime (không vòng lặp JS); không có → yêu cầu client gửi audio_b64.
    if (f && typeof f !== "string" && typeof Uint8Array.prototype.toBase64 === "function") audio = new Uint8Array(await f.arrayBuffer()).toBase64();
    else return json({ error: "audio_b64_required" }, 400, origin);
  }
  if (audio.length > MAX_BODY || !/^[A-Za-z0-9+/=\s]+$/.test(audio.slice(0, 4096))) return json({ error: "bad_audio" }, 400, origin);
  const language = String(inp.get("language") || "vi").slice(0, 8);
  const prompt = inp.get("prompt");
  const res = await env.AI.run("@cf/openai/whisper-large-v3-turbo", { audio, language, ...(typeof prompt === "string" && prompt ? { initial_prompt: prompt.slice(0, 400) } : {}) });
  return json({ text: res?.text || "", words: res?.words || null }, 200, origin);
}

async function jobs(request, env, origin, id) {
  if (!JOB_ID.test(id)) return json({ error: "bad_job_id" }, 400, origin);
  const kv = env.JOBS;
  if (!kv) return json({ error: "kv_binding_missing" }, 501, origin);
  if (request.method === "GET") {
    const v = await kv.get("job:" + id);
    return v ? new Response(v, { status: 200, headers: { "Content-Type": "application/json", ...corsHeaders(origin) } }) : json({ error: "not_found" }, 404, origin);
  }
  if (request.method === "PUT") {
    const t = await request.text();
    if (t.length > 512 * 1024) return json({ error: "too_large" }, 413, origin);
    try { JSON.parse(t); } catch { return json({ error: "bad_json" }, 400, origin); }
    if (/(api[_-]?key|x-provider-key|authorization|bearer\s)/i.test(t)) return json({ error: "secrets_not_allowed_in_job" }, 400, origin);
    await kv.put("job:" + id, t, { expirationTtl: 60 * 60 * 24 * 7 });
    return json({ ok: true }, 200, origin);
  }
  return json({ error: "method_not_allowed" }, 405, origin);
}

export async function handle(request, env = {}) {
  const url = new URL(request.url);
  const origin = request.headers.get("Origin") || "";
  if (url.pathname === "/health" && request.method === "GET") {
    return json({ ok: true, service: "pitoon-worker", ai: !!env.AI, kv: !!env.JOBS, r2: !!env.ASSETS, rate_kv: !!env.RATE }, 200, isAllowedOrigin(origin) ? origin : null);
  }
  if (!isAllowedOrigin(origin)) return json({ error: "origin_not_allowed" }, 403, null);
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(origin) });
  const m = url.pathname.match(/^\/proxy\/([a-z0-9-]+)\/(.+)$/);
  try {
    if (m) return await proxy(request, env, origin, m[1], m[2]);
    if ((url.pathname === "/cf/image" || url.pathname === "/cf/asr") && request.method === "POST") {
      const rl = await rateLimit(request, env, url.pathname);
      if (!rl.ok) return new Response(JSON.stringify({ error: "rate_limited", scope: rl.scope }), { status: 429, headers: { "Content-Type": "application/json; charset=utf-8", "Retry-After": String(rl.retryAfter), ...corsHeaders(origin) } });
      return url.pathname === "/cf/image" ? await cfImage(request, env, origin) : await cfAsr(request, env, origin);
    }
    const j = url.pathname.match(/^\/jobs\/([^/]+)$/);
    if (j) return await jobs(request, env, origin, j[1]);
  } catch (e) {
    return json({ error: "worker_error" }, 500, origin); // không trả chi tiết (tránh lộ header/key)
  }
  return json({ error: "not_found" }, 404, origin);
}

export default { fetch: (request, env, ctx) => handle(request, env, ctx) };
