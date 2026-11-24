// TTS adapter: giọng tiếng Việt sạch thương mại. CẤM kéo pitch/formant/playbackRate.
// Tiếng cười & tiếng động vật ĐỨNG ĐỘC LẬP được tách khỏi văn bản sang sfxCues (lớp SFX thật); câu kể giữ nguyên.
import { callUpstream, falQueue, gateModel, makeResult, estimateCost, timer, fetchBlob, pcm16ToWav, b64ToU8, isRiffWav, ProviderError } from "./common.js";
import { assertSpeechPayloadClean, findOnomatopoeia } from "./license-gate.js";

/** Tách từ tượng thanh (NFC, chỉ khi đứng độc lập thành mệnh đề): trả { speechText, sfxCues:[{type, token, sfx, index}] } */
export function splitSfx(text, registry) {
  const src = String(text || "").normalize("NFC");
  const hits = findOnomatopoeia(src, registry);
  const sfxCues = hits.map((h) => ({ type: h.type, token: h.token, sfx: h.sfx, ...(h.animal ? { animal: h.animal } : {}), index: h.index }));
  let out = "", pos = 0;
  for (const h of hits) { out += src.slice(pos, h.segStart); pos = h.end; }
  out += src.slice(pos);
  const speechText = out
    .replace(/\s+([,.!?…;:])/g, "$1")
    .replace(/([.!?…])[.,;:]+/g, "$1")
    .replace(/,([.!?…])/g, "$1")
    .replace(/^[\s,.!?…;:]+/, "")
    .replace(/[,;:]\s*$/, ".")
    .replace(/\s{2,}/g, " ")
    .trim();
  return { speechText, sfxCues };
}

const MINIMAX_EMO = { happy: "happy", cheeky: "happy", excited: "happy", laugh: "happy", surprised: "surprised", scared: "fearful", sad: "sad", angry: "angry", neutral: "neutral" };

/**
 * B5: MiniMax pronunciation_dict = { tone_list: ["text/(pronunciation)", …] }.
 * Nhận chuỗi đã đúng dạng "text/(pron)" hoặc object { text, pronunciation }. Mục không có cách đọc → bỏ. Rỗng → không gửi.
 */
export function buildToneList(dict) {
  const out = [];
  for (const d of dict || []) {
    if (typeof d === "string") { if (/^[^/]+\/\(.+\)$/.test(d.trim())) out.push(d.trim()); }
    else if (d && d.text && d.pronunciation) out.push(`${String(d.text).trim()}/(${String(d.pronunciation).trim()})`);
  }
  return out;
}

/** B4: Gemini TTS — voiceConfig.voice; multi-speaker = 1 part/lượt thoại + speechMetadata.speaker, đúng 2 người nói. */
export function buildGeminiTtsBody(m, { text, role, voiceId, speakers, turns }) {
  const vr = m.voice_roles || {};
  const exact = m.speech_schema?.exact_speakers_multi || m.max_speakers_per_call || 2;
  if (turns && turns.length) {
    const names = [...new Set(turns.map((t) => t.speaker))];
    if (names.length !== exact) throw new ProviderError(`Gemini TTS nhiều giọng cần đúng ${exact} vai (đang có ${names.length}: ${names.join(", ")})`, { code: "SPEAKERS" });
    const spk = names.map((n) => { const sp = (speakers || []).find((x) => x.name === n) || {}; return { speaker: n, voiceConfig: { voice: sp.voiceId || vr[sp.role] || "Kore" } }; });
    return {
      contents: [{ role: "user", parts: turns.map((t) => ({ text: t.text, speechMetadata: { speaker: t.speaker } })) }],
      generationConfig: { responseModalities: ["AUDIO"], speechConfig: { multiSpeakerVoiceConfig: { speakerVoiceConfigs: spk } } },
    };
  }
  return { contents: [{ role: "user", parts: [{ text }] }], generationConfig: { responseModalities: ["AUDIO"], speechConfig: { voiceConfig: { voice: voiceId || vr[role] || "Kore" } } } };
}

export function buildTtsPayload(m, model, { text, role, voiceId, emotion, pronunciationDict, speakers, turns }) {
  const vr = m.voice_roles || {};
  if (model === "fal-ai/minimax/speech-2.6-hd") {
    const tone = buildToneList(pronunciationDict);
    return {
      prompt: text,
      voice_setting: { voice_id: voiceId || vr[role] || vr.child_girl || "Lovely_Girl", speed: 1, vol: 1, pitch: 0, ...(emotion && MINIMAX_EMO[emotion] ? { emotion: MINIMAX_EMO[emotion] } : {}) },
      language_boost: (m.params && m.params.language_boost) || "Vietnamese",
      output_format: "url",
      ...(tone.length ? { pronunciation_dict: { tone_list: tone } } : {}),
    };
  }
  if (m.provider === "gemini") return { ...buildGeminiTtsBody(m, { text, role, voiceId, speakers, turns }), text };
  return { text, voice_id: voiceId || null, role: role || null };
}

/** B4: dữ liệu inlineData Gemini → Blob WAV. RIFF/`audio/wav` giữ nguyên; chỉ PCM thô (audio/L16, audio/pcm) mới bọc header. */
export function geminiAudioToWav(inlineData) {
  const u8 = b64ToU8(inlineData.data || "");
  const mime = String(inlineData.mimeType || "").toLowerCase();
  if (isRiffWav(u8) || /audio\/(x-)?wav|audio\/wave/.test(mime)) {
    if (!isRiffWav(u8)) throw new ProviderError("Gemini TTS: mime audio/wav nhưng thiếu header RIFF", { provider: "gemini", code: "BAD_AUDIO" });
    return { blob: new Blob([u8], { type: "audio/wav" }), wrapped: false };
  }
  if (!mime || /audio\/(l16|pcm)/.test(mime)) {
    const rate = +(mime.match(/rate=(\d+)/) || [])[1] || 24000;
    return { blob: pcm16ToWav(u8, rate), wrapped: true, rate };
  }
  return { blob: new Blob([u8], { type: mime }), wrapped: false };
}

/**
 * opts: { text, role, voiceId, emotion, model, pronunciationDict, consentId, speakers, turns:[{speaker,text}] }
 * Trả { blob, url, text: speechText, sfxCues, meta }
 */
export async function synthesize(ctx, opts = {}) {
  const stage = ctx.registry.profiles?.[ctx.profile]?.stages?.tts || {};
  const model = opts.model || stage.primary;
  const m = gateModel(ctx, model, "tts", { cloneFromSample: !!opts.cloneFromSample, consent: opts.consentId });
  let speechText, sfxCues, turns = null;
  if (opts.turns && opts.turns.length) {
    sfxCues = [];
    turns = opts.turns.map((t, i) => { const sp = splitSfx(t.text, ctx.registry); sp.sfxCues.forEach((c) => sfxCues.push({ ...c, turn: i, speaker: t.speaker })); return { speaker: t.speaker, text: sp.speechText }; }).filter((t) => t.text);
    speechText = turns.map((t) => t.text).join(" ");
  } else ({ speechText, sfxCues } = splitSfx(opts.text, ctx.registry));
  const t = timer();
  const payload = buildTtsPayload(m, model, { ...opts, text: speechText, turns });
  assertSpeechPayloadClean(payload, {}, ctx.registry);
  const gv = payload.generationConfig?.speechConfig;
  const meta = { provider: m.provider, model, seed: null, license: m.license, profile: ctx.profile, cost_usd: estimateCost(m, { chars: speechText.length, episodes: 0 }), chars: speechText.length, voice: payload.voice_setting?.voice_id || gv?.voiceConfig?.voice || (gv?.multiSpeakerVoiceConfig ? gv.multiSpeakerVoiceConfig.speakerVoiceConfigs.map((x) => `${x.speaker}:${x.voiceConfig.voice}`).join(",") : null) };
  if (!speechText) return makeResult({ text: "", sfxCues, meta: { ...meta, cost_usd: 0, sfx_only: true } });
  const wired = model === "fal-ai/minimax/speech-2.6-hd" || (m.provider === "gemini" && !!m.endpoint_verified);
  if (ctx.dryRun) return makeResult({ text: speechText, sfxCues, meta: { ...meta, dry_run: true, wired, request: { endpoint: m.endpoint, payload } } });
  if (model === "fal-ai/minimax/speech-2.6-hd") {
    const r = await falQueue(ctx, m.endpoint, payload, { timeoutSec: 180, onSubmit: opts.onSubmit });
    const url = r.output?.audio?.url || r.output?.audio_url;
    if (!url) throw new ProviderError("MiniMax: không có file giọng trả về", { provider: "fal" });
    const blob = await fetchBlob(ctx, url);
    return makeResult({ blob, url, text: speechText, sfxCues, meta: { ...meta, request_id: r.request_id, duration_ms: t() } });
  }
  if (m.provider === "gemini") {
    const { text: _omit, ...body } = payload;
    const j = await callUpstream(ctx, { provider: "gemini", path: m.endpoint, body, timeoutMs: 120000 });
    const part = (j.candidates?.[0]?.content?.parts || []).find((p) => p.inlineData);
    if (!part) throw new ProviderError("Gemini TTS: không có âm thanh trả về (có thể hết 10 lượt/ngày miễn phí)", { provider: "gemini" });
    const { blob, wrapped } = geminiAudioToWav(part.inlineData);
    return makeResult({ blob, text: speechText, sfxCues, meta: { ...meta, duration_ms: t(), wav_wrapped: wrapped, mime: part.inlineData.mimeType || null } });
  }
  throw new ProviderError(`${m.label}: chưa nối API (xác minh endpoint ở Pilot).`, { code: "NOT_WIRED" });
}
