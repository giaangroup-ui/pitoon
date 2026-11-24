// TTS adapter: giọng tiếng Việt sạch thương mại. CẤM kéo pitch/formant/playbackRate.
// Tiếng cười & tiếng động vật được tách khỏi văn bản sang sfxCues (lớp SFX thật).
import { callUpstream, falQueue, gateModel, makeResult, estimateCost, timer, fetchBlob, pcm16ToWav, b64ToU8, ProviderError } from "./common.js";
import { assertSpeechPayloadClean } from "./license-gate.js";

const DEFAULT_LAUGH = ["hì hì", "hi hi", "ha ha", "hí hí", "hihi", "haha", "hehe", "khúc khích"];
const DEFAULT_ANIMAL = { "ộp ộp": "frog", "meo meo": "cat", "gâu gâu": "dog" };
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Tách từ tượng thanh: trả { speechText, sfxCues:[{type, token, sfx, index}] } */
export function splitSfx(text, registry) {
  const pol = registry?.sfx_policy || {};
  const laugh = pol.laughter || DEFAULT_LAUGH;
  const animal = pol.animal || DEFAULT_ANIMAL;
  const toks = [...laugh.map((w) => ({ w, type: "laugh", sfx: "laugh_kid" })), ...Object.entries(animal).map(([w, a]) => ({ w, type: "animal", sfx: "animal_" + a, animal: a }))]
    .sort((a, b) => b.w.length - a.w.length);
  const sfxCues = [];
  const byTok = new Map(toks.map((t) => [t.w.toLowerCase(), t]));
  const re = new RegExp(`(^|[\\s,.!?…;:"“”(-])(${toks.map((t) => esc(t.w)).join("|")})(?=$|[\\s,.!?…;:"“”)-])`, "giu");
  const s = String(text || "").replace(re, (m0, pre, tok, off) => {
    const t = byTok.get(tok.toLowerCase());
    sfxCues.push({ type: t.type, token: tok.toLowerCase(), sfx: t.sfx, ...(t.animal ? { animal: t.animal } : {}), index: off + pre.length });
    return pre;
  });
  const speechText = s.replace(/\s+([,.!?…])/g, "$1").replace(/([.!?…,])[.,]+/g, "$1").replace(/,([.!?…])/g, "$1").replace(/^[\s,.!?…]+/, "").replace(/\s{2,}/g, " ").trim();
  return { speechText, sfxCues };
}

const MINIMAX_EMO = { happy: "happy", cheeky: "happy", excited: "happy", laugh: "happy", surprised: "surprised", scared: "fearful", sad: "sad", angry: "angry", neutral: "neutral" };

export function buildTtsPayload(m, model, { text, role, voiceId, emotion, pronunciationDict, speakers }) {
  const vr = m.voice_roles || {};
  if (model === "fal-ai/minimax/speech-2.6-hd") {
    return {
      prompt: text,
      voice_setting: { voice_id: voiceId || vr[role] || vr.child_girl || "Lovely_Girl", speed: 1, vol: 1, pitch: 0, ...(emotion && MINIMAX_EMO[emotion] ? { emotion: MINIMAX_EMO[emotion] } : {}) },
      language_boost: (m.params && m.params.language_boost) || "Vietnamese",
      output_format: "url",
      ...(pronunciationDict && pronunciationDict.length ? { pronunciation_dict: { tone: pronunciationDict } } : {}),
    };
  }
  if (m.provider === "gemini") {
    const speech = speakers && speakers.length > 1
      ? { multiSpeakerVoiceConfig: { speakerVoiceConfigs: speakers.slice(0, m.max_speakers_per_call || 2).map((sp) => ({ speaker: sp.name, voiceConfig: { prebuiltVoiceConfig: { voiceName: sp.voiceId || vr[sp.role] || "Kore" } } })) } }
      : { voiceConfig: { prebuiltVoiceConfig: { voiceName: voiceId || vr[role] || "Kore" } } };
    return { contents: [{ parts: [{ text }] }], generationConfig: { responseModalities: ["AUDIO"], speechConfig: speech }, text };
  }
  return { text, voice_id: voiceId || null, role: role || null };
}

/**
 * opts: { text, role, voiceId, emotion, model, pronunciationDict, consentId, speakers }
 * Trả { blob, url, text: speechText, sfxCues, meta }
 */
export async function synthesize(ctx, opts = {}) {
  const stage = ctx.registry.profiles?.[ctx.profile]?.stages?.tts || {};
  const model = opts.model || stage.primary;
  const m = gateModel(ctx, model, "tts", { cloneFromSample: !!opts.cloneFromSample, consent: opts.consentId });
  const { speechText, sfxCues } = splitSfx(opts.text, ctx.registry);
  const t = timer();
  const payload = buildTtsPayload(m, model, { ...opts, text: speechText });
  assertSpeechPayloadClean(payload, {}, ctx.registry);
  const meta = { provider: m.provider, model, seed: null, license: m.license, profile: ctx.profile, cost_usd: estimateCost(m, { chars: speechText.length, episodes: 0 }), chars: speechText.length, voice: payload.voice_setting?.voice_id || payload.generationConfig?.speechConfig?.voiceConfig?.prebuiltVoiceConfig?.voiceName || null };
  if (!speechText) return makeResult({ text: "", sfxCues, meta: { ...meta, cost_usd: 0, sfx_only: true } });
  const wired = model === "fal-ai/minimax/speech-2.6-hd" || m.provider === "gemini";
  if (ctx.dryRun) return makeResult({ text: speechText, sfxCues, meta: { ...meta, dry_run: true, wired, request: { endpoint: m.endpoint, payload } } });
  if (model === "fal-ai/minimax/speech-2.6-hd") {
    const r = await falQueue(ctx, m.endpoint, payload, { timeoutSec: 180 });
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
    const rate = +((part.inlineData.mimeType || "").match(/rate=(\d+)/) || [])[1] || 24000;
    const blob = pcm16ToWav(b64ToU8(part.inlineData.data), rate);
    return makeResult({ blob, text: speechText, sfxCues, meta: { ...meta, duration_ms: t() } });
  }
  throw new ProviderError(`${m.label}: chưa nối API (xác minh endpoint ở Pilot).`, { code: "NOT_WIRED" });
}
