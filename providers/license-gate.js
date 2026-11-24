// PiToon License Gate — chặn model/kỹ thuật vi phạm bản quyền thương mại TRƯỚC khi gửi request.
// ES Module, chạy được cả trình duyệt lẫn Node.js. Nguồn chân lý: providers/registry.json.
export class LicenseGateError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = "LicenseGateError";
    this.code = details.code || "LICENSE_GATE";
    this.model = details.model || null;
    this.reason = details.reason || null;
  }
}

const norm = (s) => String(s ?? "").trim().toLowerCase();

/** Trả về mục cấm nếu modelId trùng id/alias (không phân biệt hoa thường, so cả phần đuôi sau "/"). */
export function findBanned(modelId, registry) {
  const id = norm(modelId);
  if (!id) return null;
  const tail = id.split("/").pop();
  for (const b of registry?.banned_models || []) {
    const names = [b.id, ...(b.aliases || [])].map(norm);
    if (names.some((n) => n === id || n === tail || id.endsWith("/" + n) || (n.length >= 6 && id.includes(n)))) return b;
  }
  return null;
}

/**
 * Ném LicenseGateError nếu model không được phép dùng thương mại.
 * options: { kind, profile, clientSide=true, serverIsolated=false, allowUnverified=false, consent }
 */
export function assertModelAllowed(modelId, options = {}, registry) {
  if (!registry || !registry.models) throw new LicenseGateError("License Gate: chưa nạp providers/registry.json", { code: "NO_REGISTRY" });
  const opt = { clientSide: true, serverIsolated: false, ...options };
  if (!modelId) throw new LicenseGateError("License Gate: thiếu mã model", { code: "NO_MODEL" });
  const banned = findBanned(modelId, registry);
  if (banned) {
    const okServer = banned.allowed_if === "server_isolated" && opt.serverIsolated && !opt.clientSide;
    if (!okServer) {
      throw new LicenseGateError(`License Gate: CẤM "${modelId}" — ${banned.reason} (${banned.license})`, { code: "BANNED_MODEL", model: modelId, reason: banned.reason });
    }
  }
  const m = registry.models[modelId];
  if (!m) throw new LicenseGateError(`License Gate: "${modelId}" không có trong allowlist thương mại của registry.json`, { code: "NOT_ALLOWLISTED", model: modelId });
  const lic = norm(m.license);
  const policy = registry.license_policy || {};
  const blocked = (policy.blocked_license_tags || []).map(norm);
  const allowed = (policy.allowed_license_tags || []).map(norm);
  if (blocked.includes(lic) || /(^|[-_ ])nc($|[-_ ])|non-?commercial|tos-risk/.test(lic) || (lic.includes("gpl") && opt.clientSide)) {
    throw new LicenseGateError(`License Gate: "${modelId}" mang giấy phép "${m.license}" bị chặn cho sản phẩm thương mại`, { code: "BLOCKED_LICENSE", model: modelId, reason: m.license });
  }
  if (!allowed.includes(lic)) throw new LicenseGateError(`License Gate: giấy phép "${m.license}" của "${modelId}" chưa nằm trong danh sách cho phép`, { code: "UNKNOWN_LICENSE", model: modelId });
  if (opt.kind && m.kind !== opt.kind) throw new LicenseGateError(`License Gate: "${modelId}" là model ${m.kind}, không dùng cho khâu ${opt.kind}`, { code: "WRONG_KIND", model: modelId });
  if (opt.profile) {
    const prof = registry.profiles?.[opt.profile];
    if (!prof) throw new LicenseGateError(`License Gate: không có cấu hình "${opt.profile}"`, { code: "NO_PROFILE" });
    const inProfile = Object.values(prof.stages || {}).some((s) => [s.primary, ...(s.alternates || []), ...(s.pilot_controls || []), ...(s.hero_shots || []), s.voice_clone].includes(modelId));
    if (!inProfile) throw new LicenseGateError(`License Gate: "${modelId}" không thuộc cấu hình ${opt.profile}`, { code: "NOT_IN_PROFILE", model: modelId });
  }
  if ((m.requires || []).includes("parent_consent_id") && opt.needsConsent !== false && opt.cloneFromSample && !opt.consent) {
    throw new LicenseGateError(`License Gate: "${modelId}" clone giọng bắt buộc có parent_consent_id (văn bản đồng ý của phụ huynh)`, { code: "NO_CONSENT", model: modelId });
  }
  return m;
}

const PITCH_KEYS = ["pitch", "pitch_shift", "pitchShift", "semitones", "formant", "formant_shift", "formantShift", "asetrate", "rubberband"];
const BANNED_ENGINE = /(edge[-_ ]?tts|read ?aloud|mms-tts|vi-VN-(HoaiMy|NamMinh)Neural|rubberband)/i;

function walk(obj, fn, path = "") {
  if (obj && typeof obj === "object") for (const [k, v] of Object.entries(obj)) { fn(k, v, path ? path + "." + k : k); walk(v, fn, path ? path + "." + k : k); }
}

const DEFAULT_LAUGH = ["hì hì", "hi hi", "ha ha", "hí hí", "hihi", "haha", "hehe", "khúc khích"];
const DEFAULT_ANIMAL = { "ộp ộp": "frog", "meo meo": "cat", "gâu gâu": "dog" };
const DEFAULT_SYL = ["hi", "hì", "hí", "ha", "há", "hà", "he", "hè", "hé", "hô", "hố", "hơ"];
const reEsc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// Ranh giới mệnh đề: dấu câu. Dấu nháy/ngoặc/gạch đầu dòng được bỏ khi xét "đứng độc lập".
const CLAUSE = /[^,.!?…;:\n]+[,.!?…;:\n]*/gu;
const WRAP = /^[\s"“”'‘’()\[\]«»\-–—*~]+|[\s"“”'‘’()\[\]«»\-–—*~]+$/gu;

/** Bộ khớp từ tượng thanh (chuẩn hóa NFC). Trả hàm classify(clauseBody) → {type, sfx, animal}|null. */
export function sfxMatcher(registry) {
  const pol = registry?.sfx_policy || {};
  const mt = pol.matching || {};
  const syl = (mt.laugh_syllables || DEFAULT_SYL).map((x) => x.normalize("NFC"));
  const single = (mt.single_laugh_ok || ["hì", "hí"]).map((x) => x.normalize("NFC"));
  const laughWords = (pol.laughter || DEFAULT_LAUGH).map((x) => x.normalize("NFC").toLowerCase());
  const animal = Object.entries(pol.animal || DEFAULT_ANIMAL).map(([w, a]) => [w.normalize("NFC").toLowerCase(), a]);
  const sylAlt = syl.sort((a, b) => b.length - a.length).map(reEsc).join("|");
  // Chuỗi cười lặp: "Hihihi", "Ha ha ha", "Hì hì hì", "hi-hi", "he he"… (≥ 2 âm tiết cười, không lẫn chữ khác)
  const laughRun = new RegExp(`^(?:(?:${sylAlt})[\\s\\-]*){2,}$`, "u");
  const laughSingle = new RegExp(`^(?:${single.map(reEsc).join("|")})$`, "u");
  const laughPhrase = new RegExp(`^(?:(?:${laughWords.map(reEsc).join("|")})[\\s\\-]*)+$`, "u");
  const animalRes = animal.map(([w, a]) => {
    const parts = w.split(/\s+/);
    const unit = parts.length > 1 && parts.every((p) => p === parts[0]) ? `(?:${reEsc(parts[0])}[\\s\\-]*){${parts.length},}` : `(?:${reEsc(w)}[\\s\\-]*)+`;
    return [new RegExp(`^${unit}$`, "u"), w, a];
  });
  return (body) => {
    const t = String(body || "").normalize("NFC").toLowerCase().replace(WRAP, "").trim();
    if (!t) return null;
    if (laughRun.test(t) || laughSingle.test(t) || laughPhrase.test(t)) return { type: "laugh", token: t, sfx: "laugh_kid" };
    for (const [re, w, a] of animalRes) if (re.test(t)) return { type: "animal", token: w, sfx: "animal_" + a, animal: a };
    return null;
  };
}

/**
 * Tìm từ tượng thanh ĐỨNG ĐỘC LẬP (cả mệnh đề chỉ là tiếng cười/tiếng con vật) — chuẩn hóa NFC.
 * Không đụng câu kể: "bé cười khúc khích", "gà mái kêu cục tác", "con dê kêu be be".
 * Trả [{ token, type, sfx, animal?, index, end }] với index/end tính trên văn bản NFC.
 */
export function findOnomatopoeia(text, registry) {
  const src = String(text || "").normalize("NFC");
  const classify = sfxMatcher(registry);
  const hits = [];
  for (const m of src.matchAll(CLAUSE)) {
    const seg = m[0];
    const body = seg.replace(/[,.!?…;:\n]+$/u, "");
    const c = classify(body);
    if (!c) continue;
    const lead = body.length - body.replace(/^[\s"“”'‘’()\[\]«»\-–—*~]+/u, "").length;
    hits.push({ ...c, index: m.index + lead, end: m.index + seg.length, segStart: m.index });
  }
  return hits;
}

/**
 * Kiểm tra payload TTS/âm thanh: cấm pitch/formant shift, playbackRate ≠ 1, edge-tts, mms-tts-vie.
 * Tiếng cười/động vật còn trong văn bản: mặc định ném lỗi (phải tách SFX trước). options.warnOnly → trả cảnh báo.
 */
export function assertSpeechPayloadClean(payload, options = {}, registry = null) {
  const warnings = [];
  if (!payload || typeof payload !== "object") throw new LicenseGateError("License Gate: payload giọng rỗng", { code: "EMPTY_PAYLOAD" });
  walk(payload, (k, v, path) => {
    const kl = k.toLowerCase();
    if (kl === "playbackrate" || kl === "playback_rate") {
      if (Number(v) !== 1) throw new LicenseGateError(`License Gate: CẤM ${path}=${v} — kéo playbackRate giả giọng trẻ em`, { code: "PLAYBACK_RATE_HACK" });
    }
    if (PITCH_KEYS.map((x) => x.toLowerCase()).includes(kl)) {
      const n = Number(v);
      if (typeof v === "boolean" ? v : (Number.isFinite(n) ? n !== 0 && !(kl.includes("formant") && n === 1) : v != null && v !== "")) {
        throw new LicenseGateError(`License Gate: CẤM ${path}=${JSON.stringify(v)} — kéo pitch/formant giả giọng`, { code: "PITCH_SHIFT" });
      }
    }
    if (typeof v === "string" && BANNED_ENGINE.test(v) && !["text", "prompt", "input"].includes(kl)) {
      throw new LicenseGateError(`License Gate: CẤM engine "${v}" tại ${path} (edge-tts / mms-tts-vie / rubberband)`, { code: "BANNED_ENGINE" });
    }
    if (typeof v === "string" && (kl === "filter" || kl === "af" || kl === "audio_filter") && /asetrate|rubberband|atempo.*asetrate/i.test(v)) {
      throw new LicenseGateError(`License Gate: CẤM bộ lọc "${v}" — DSP đổi cao độ`, { code: "PITCH_SHIFT" });
    }
  });
  for (const k of ["model", "engine", "voice_engine", "provider"]) {
    if (payload[k] && registry && findBanned(payload[k], registry)) {
      throw new LicenseGateError(`License Gate: CẤM ${k}="${payload[k]}"`, { code: "BANNED_MODEL", model: payload[k] });
    }
  }
  const text = payload.text ?? payload.prompt ?? payload.input ?? "";
  const hits = findOnomatopoeia(text, registry);
  if (hits.length) {
    const msg = `Tiếng cười/động vật "${hits.map((h) => h.token).join(", ")}" phải tách sang lớp SFX, không đưa vào văn bản TTS`;
    if (options.warnOnly) warnings.push(msg);
    else throw new LicenseGateError("License Gate: " + msg, { code: "ONOMATOPOEIA_IN_TTS" });
  }
  return { ok: true, warnings };
}

/** Python/tool side mirrors: kiểm tra một kỹ thuật theo id (rubberband, playbackRate_pitch_hack, ...). */
export function assertTechniqueAllowed(techId, registry) {
  const t = norm(techId);
  for (const b of registry?.banned_techniques || []) {
    if ([b.id, ...(b.aliases || [])].map(norm).includes(t)) throw new LicenseGateError(`License Gate: CẤM kỹ thuật "${techId}" — ${b.reason}`, { code: "BANNED_TECHNIQUE" });
  }
  return true;
}
