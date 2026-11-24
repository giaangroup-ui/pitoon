#!/usr/bin/env python3
"""Thảo sisters v2 assembly: Whisper-aligned windows (never stretch/freeze), xfade 0.25s,
native dialogue + per-shot SFX + emo music (ducked) + 3 narration lines, subs, intro/outro,
16:9 + 9:16 at -14 LUFS, then studio QC."""
import json, os, sys, re, subprocess as sp, numpy as np, wave, shutil
# Phim THAM CHIẾU NỘI BỘ (đã duyệt hình ảnh, KHÔNG phát hành thương mại): dựng lại đúng bản cũ cần nhạc synth legacy.
# B9 (kiểm duyệt Pha 1): giọng thay thế/lời dẫn KHÔNG còn lấy từ file giọng cũ — chỉ nhận file sinh qua providers/ theo
# providers/registry.json (profile pro-api → khâu tts), đặt trong assembly/voice_registry/. Loudness theo license_gate.loudnorm_filter().
os.environ.setdefault("PITOON_LEGACY_REFERENCE", "1")
from pathlib import Path
ROOT = Path(__file__).resolve().parent; A = ROOT / "assembly"; EX = ROOT / "export"; EX.mkdir(exist_ok=True)
sys.path.insert(0, "/workspace/pitoon/tools"); sys.path.insert(0, "/workspace/pitoon/tools/studio")
import pitoon_pipeline as PP
import license_gate as LG
TTS_MODEL = LG.registry()["profiles"]["pro-api"]["stages"]["tts"]["primary"]; LG.assert_model_allowed(TTS_MODEL, kind="tts", profile="pro-api")
VR = A / "voice_registry"   # giọng sạch sinh bởi providers/ (MiniMax Speech 2.6 HD …), không pitch/formant
def voice_file(name):
    f = VR / name
    if not f.exists(): raise SystemExit(f"Thiếu giọng {f} — tạo bằng providers/ ({TTS_MODEL}) rồi chạy lại (không dùng giọng cũ đã cách ly).")
    return str(f)
from qc import motion_curve
P = json.load(open(ROOT / "SHOT_PLAN_v2.json")); AN = json.load(open(A / "analysis.json"))
SC = {s["id"]: s for s in json.load(open(ROOT / "scene.json"))["shots"]}
REF = Path("/workspace/ref/pitoon_free"); OUT16 = REF / "thao_sisters_v2_16x9.mp4"; OUT916 = REF / "thao_sisters_v2_9x16.mp4"
SR = PP.SR; XF = 0.25; FPS = 24; INTRO, OUTRO = 3.6, 4.0; L = 5.95
FONTDIR = "/usr/share/fonts/truetype/sand-box/google/Be Vietnam Pro"
CFG = json.loads((A / "overrides.json").read_text()) if (A / "overrides.json").exists() else {}
if os.environ.get("OVR"): CFG.update(json.loads(os.environ["OVR"]))
def run(cmd):
    r = sp.run(cmd, capture_output=True, text=True)
    if r.returncode: sys.stderr.write(r.stderr[-3000:]); raise SystemExit("fail: " + " ".join(map(str, cmd[:8])))
    return r
def dur_of(p): return float(sp.check_output(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(p)]).decode())

# ---------- 1. windows ----------
MC = {}
CLIP = {s["id"]: s.get("clip", s["id"]) for s in P["shots"]}
def mcurve(i):
    if i not in MC: MC[i] = motion_curve(str(ROOT / "clips" / f"{CLIP[i]}.mp4"))
    return MC[i]
def mean_m(i, a, d): c = mcurve(i); return float(c[int(a * FPS):max(int((a + d) * FPS), int(a * FPS) + 1)].mean())
shots = []; t = 0.0
for k, s in enumerate(P["shots"]):
    i = s["id"]; D = float(CFG.get("dur", {}).get(i, s["gen"]["use_s"])); last = k == len(P["shots"]) - 1
    tail = 0 if last else CFG.get("xf", {}).get(i, XF); hi_end = CFG.get("max_end", {}).get(i, L)
    words = AN[CLIP[i]]["words_novad" if i in CFG.get("use_novad", []) else "words"]
    sp0 = sp1 = None
    if s["line"] and words:
        sp0, sp1 = words[0][0], words[-1][1]
        LEAD = CFG.get("lead", 0.3); TP_ = CFG.get("tailpad", 0.25); need = sp1 + TP_ - max(0.0, sp0 - LEAD)
        D = min(5.0, max(D, round(need + 0.01, 2)))
        lo = max(0.0, sp1 + TP_ - D); hi = max(0.0, min(sp0 - LEAD, hi_end - D - tail))
        if hi < lo: hi = lo
    else:
        lo, hi = 0.0, max(0.0, hi_end - D - tail)
    D = round(D * FPS) / FPS
    cands = np.arange(np.ceil(lo * FPS) / FPS, hi + 1e-6, 1 / FPS) if hi > lo else np.array([np.floor(lo * FPS) / FPS])
    if not len(cands): cands = np.array([np.floor(max(lo, hi) * FPS) / FPS])
    def score(a):  # max motion, but avoid a big in-shot jump in the first 0.6s (reads as a jerky cut)
        c = mcurve(i); early = c[int(a * FPS):int(a * FPS) + 14]
        return mean_m(i, a, D) - (100 if k and len(early) and early.max() > 15 else 0)
    st = float(max(cands, key=score)) if i not in CFG.get("fixed_start", {}) else CFG["fixed_start"][i]
    shots.append(dict(id=i, clip=CLIP[i], start=round(st, 3), D=D, tail=tail, frm=round(t, 3), to=round(t + D, 3), sp=(sp0, sp1),
                      motion=round(mean_m(i, st, D), 2), plan=s))
    t += D
BODY = t
for k in range(1, len(shots)):
    nx = shots[k]
    if nx["sp"][0] is not None:
        pre = nx["sp"][0] - nx["start"]; nx["preroll"] = round(pre, 3)
        shots[k - 1]["tail"] = round(max(1 / FPS, min(shots[k - 1]["tail"], np.floor((pre - CFG.get("xf_margin", 0.0)) * FPS + 1e-6) / FPS)), 4)
for k in range(1, len(shots)): shots[k]["xin"] = shots[k - 1]["tail"]
print("body", round(BODY, 2))
for s in shots: print(s["id"], "clip %.2f-%.2f" % (s["start"], s["start"] + s["D"]), "film %.2f-%.2f" % (s["frm"], s["to"]), "m=%.2f" % s["motion"], s["sp"])

# ---------- 2. video body ----------
VF = "scale=1920:1080:flags=lanczos,fps=24,setsar=1,format=yuv420p"
SIG = json.dumps([(CLIP[s["id"]], s["start"], s["D"], s["tail"]) for s in shots]); sigf = EX / "video_sig.json"
VCACHE = sigf.exists() and sigf.read_text() == SIG and (EX / "body_v.mp4").exists()
parts = []
for s in (shots if not VCACHE else []):
    o = EX / f"{s['id']}_n.mp4"; d = s["D"] + s["tail"] + 2 / FPS
    run(["ffmpeg", "-v", "error", "-y", "-ss", f"{s['start']:.3f}", "-i", str(ROOT / "clips" / f"{CLIP[s['id']]}.mp4"), "-t", f"{d:.3f}",
         "-map", "0:v:0", "-vf", VF, "-an", "-c:v", "libx264", "-preset", "fast", "-crf", "16", str(o)])
    got = dur_of(o); assert got >= d - 2.5 / FPS, (s["id"], got, d)   # never stretched / padded
    parts.append(o)
cmd = ["ffmpeg", "-v", "error", "-y"]; [cmd.extend(["-i", str(p)]) for p in parts]
fc = []; lastv = "0:v"
for k in range(1, len(parts) if not VCACHE else 0):
    fc.append(f"[{lastv}][{k}:v]xfade=transition=fade:duration={shots[k-1]['tail']}:offset={shots[k]['frm']:.3f}[x{k}]"); lastv = f"x{k}"
if not VCACHE: run(cmd + ["-filter_complex", ";".join(fc), "-map", f"[{lastv}]", "-r", "24", "-c:v", "libx264", "-preset", "fast", "-crf", "17", "-pix_fmt", "yuv420p", str(EX / "body_v.mp4")]); sigf.write_text(SIG); (EX / "subs_sig.txt").unlink(missing_ok=True)
print("body_v", dur_of(EX / "body_v.mp4"))

# ---------- 3. audio ----------
rng = np.random.default_rng(11)
n = lambda x: int(x * SR); tt = lambda x: np.arange(n(x)) / SR
def bp(x, lo, hi):
    y = PP.ff(x, f"highpass=f={lo},lowpass=f={hi}"); z = np.zeros(len(x)); z[:min(len(x), len(y))] = y[:len(x)]; return z
def crackle(d, rate, lo, hi, amp=.6):
    x = np.zeros(n(d)); k = rng.integers(0, len(x), int(rate * d))
    for j in k: m = min(len(x) - j, n(.012)); x[j:j + m] += rng.standard_normal(m) * np.exp(-np.arange(m) / (SR * .003)) * rng.uniform(.2, 1)
    return bp(x, lo, hi) * amp
def bell(freqs, d=1.2, dec=3.0):
    return sum(np.sin(2 * np.pi * f * tt(d)) * np.exp(-tt(d) * dec * (1 + j * .4)) / (j + 1) for j, f in enumerate(freqs))
def claps(cnt, d):
    x = np.zeros(n(d))
    for j in sorted(rng.uniform(0, d - .1, cnt)): PP.add(x, bp(rng.standard_normal(n(.05)), 800, 5000) * np.exp(-tt(.05) * 70), j)
    return x
def env_fade(x, a=.05, r=.2):
    e = np.ones(len(x)); na, nr = max(1, n(a)), max(1, n(r)); e[:na] = np.linspace(0, 1, na); e[-nr:] *= np.linspace(1, 0, nr); return x * e
def giggle(notes):
    out = np.zeros(n(.16 * len(notes) + .3))
    for j, m in enumerate(notes): PP.add(out, PP.tone(m, .25, .5, "pluck"), j * .15)
    return out
def sfx(name):
    if name in ("rain_window", "rain_soft", "rain_awning"):
        x = bp(rng.standard_normal(n(2.2)), 1200, 7000) * .25 + crackle(2.2, 90 if name != "rain_soft" else 50, 1500, 7000)
        if name == "rain_awning": x += crackle(2.2, 25, 200, 1200, .8)
        return env_fade(x, .2, .6)
    if name in ("cafe_murmur", "kids_far"):
        base = bp(rng.standard_normal(n(2.5)), 250 if name == "cafe_murmur" else 500, 1400 if name == "cafe_murmur" else 3000)
        mod = 0.6 + 0.4 * np.abs(np.sin(2 * np.pi * tt(2.5) * (3.1 if name == "cafe_murmur" else 4.3)))
        x = base * mod + (crackle(2.5, 6, 2500, 6000, .5) if name == "cafe_murmur" else 0); return env_fade(x, .3, .7)
    if name == "bell": return bell([2350, 3120, 4410]) * .6 + 0.0
    if name in ("chime_soft",): return PP.synth("twinkle") * .7
    if name == "sparkle":
        out = np.zeros(n(1.0))
        for j, m in enumerate([96, 100, 103, 108]): PP.add(out, np.sin(2 * np.pi * PP.hz(m) * tt(.4)) * np.exp(-tt(.4) * 12) * .35, j * .08)
        return out
    if name in ("page", "paper", "paper_wrap", "paper_unroll"):
        d = {"page": .5, "paper": .7, "paper_wrap": 1.0, "paper_unroll": 1.2}[name]
        x = bp(rng.standard_normal(n(d)), 2000, 9000) * (0.3 + 0.7 * np.abs(np.sin(np.pi * tt(d) / d))) * .5 + crackle(d, 60, 1500, 8000, .7)
        return env_fade(x, .03, .15)
    if name == "giggle": return giggle([76, 79, 83, 79, 84])
    if name == "laugh_kids": return giggle([72, 76, 79, 76, 79, 84, 79])
    if name == "stomach_soft":
        d = .9; f = 95 + 40 * np.sin(2 * np.pi * 5 * tt(d)); x = np.sin(2 * np.pi * np.cumsum(f) / SR) * np.sin(np.pi * tt(d) / d) ** 2
        return x * .7
    if name == "clock_tick":
        x = np.zeros(n(2.6))
        for j in range(6): PP.add(x, bell([1900, 3400], .08, 45) * (1 if j % 2 else .75), .02 + j * .42)
        return x
    if name == "sofa": return bp(rng.standard_normal(n(.5)), 80, 900) * np.exp(-tt(.5) * 7) * .9
    if name in ("pop", "whoosh", "boing", "twinkle", "thud", "zip", "slide_up"): return PP.synth(name)
    if name == "pencil_rattle":
        x = np.zeros(n(.9))
        for j in sorted(rng.uniform(0, .8, 14)): PP.add(x, bell([1800 + rng.uniform(-300, 600)], .06, 60) * .5, j)
        return x
    if name == "clap": return claps(3, .7) * 1.4
    if name == "applause_small": return claps(26, 1.8) * 1.0
    if name == "school_bell":
        x = np.zeros(n(1.6))
        for j in range(3): PP.add(x, bell([1320, 2640, 3960], .6, 5) * .5, j * .45)
        return x
    if name in ("birds", "wind_leaves"):
        if name == "birds": x = PP.load(str(PP.SFXDIR / Path("birds.ogg")) if False else os.path.join(PP.SFXDIR, "birds.ogg"), ss=3, t=2.5)
        else:
            w = PP.load(os.path.join(PP.SFXDIR, "wind.ogg"), ss=1, t=2.5); r_ = bp(rng.standard_normal(len(w)), 3000, 9000); m_ = min(len(w), len(r_)); x = w[:m_] * .7 + r_[:m_] * .15
        return env_fade(PP.norm(x, .8), .3, .8)
    if name == "steps":
        x = np.zeros(n(1.2))
        for j in range(4): PP.add(x, bp(rng.standard_normal(n(.08)), 100, 1500) * np.exp(-tt(.08) * 40) * .8, j * .3)
        return x
    if name == "cup": return bell([3200, 5100], .4, 14) * .5
    raise KeyError(name)
SFX_GAIN = {"rain_window": .35, "rain_soft": .3, "rain_awning": .35, "cafe_murmur": .25, "kids_far": .07, "birds": .3, "wind_leaves": .3,
            "bell": .35, "page": .45, "paper": .45, "paper_wrap": .45, "paper_unroll": .45, "giggle": .3, "laugh_kids": .3, "chime_soft": .3,
            "sparkle": .3, "stomach_soft": .35, "clock_tick": .35, "sofa": .4, "pop": .35, "pencil_rattle": .4, "clap": .45, "applause_small": .35,
            "school_bell": .3, "steps": .35, "cup": .35, "whoosh": .25, "twinkle": .3}
EXTRA = CFG.get("extra_sfx", {})
voice = np.zeros(n(BODY + 1)); fx = np.zeros(n(BODY + 1)); bed = np.zeros(n(BODY + 1)); sfx_events = []
def clipaudio(i, a, d): return PP.load(str(ROOT / "clips" / f"{CLIP[i]}.mp4"), ss=a, t=d)
lines = []
REPL = CFG.get("fallback", {})   # id -> {"wav":..., "mute":[a,b] clip-time, "at": clip-time}
for s in shots:
    i, a, d = s["id"], s["start"], s["D"] + s["tail"]; x = clipaudio(i, a, d)
    e = np.ones(len(x)); fi = n(.01 if s["plan"]["line"] else max(s.get("xin", XF), .01)); e[:fi] = np.linspace(0, 1, fi)
    nxt = shots[shots.index(s) + 1] if shots.index(s) + 1 < len(shots) else None
    if s["tail"]:
        if nxt is not None and nxt["plan"]["line"]:   # hard audio cut at the join: nothing bleeds into the next line
            cut = n(s["D"]); e[cut:] = 0; r_ = n(.01); e[max(0, cut - r_):cut] *= np.linspace(1, 0, min(r_, cut))
        else: e[-n(s["tail"]):] *= np.linspace(1, 0, n(s["tail"]))
    x = x * e
    if i in CFG.get("mute_native", []): x = x * 0
    if s["plan"]["line"] and s["sp"][0] is not None:   # dialogue levelling: active speech to the same level
        seg = x[max(0, n(s["sp"][0] - a)):n(s["sp"][1] - a)]; H_ = SR // 20
        ee = np.sort(np.array([np.sqrt((seg[q:q + H_] ** 2).mean()) for q in range(0, len(seg) - H_, H_)]))
        if len(ee) > 4:
            lev = 20 * np.log10(ee[len(ee) // 2:].mean() + 1e-9); gdb = float(np.clip(CFG.get("dia_target", -14.5) - lev, -6, 6)) + CFG.get("dia_extra", {}).get(i, 0)
            x = x * 10 ** (gdb / 20); s["dia_gain_db"] = round(gdb, 1)
    if i in REPL:
        r = REPL[i]; m0, m1 = int((r["mute"][0] - a) * SR), int((r["mute"][1] - a) * SR)
        g = np.ones(len(x)); g[max(0, m0):max(0, m1)] = 0.06; x = x * g
        y = PP.load(voice_file(r["wav"])); y = PP.trim(y, .01); PP.add(voice, y * r.get("gain", .9), s["frm"] + r["at"] - a)
    if s["plan"]["line"]: PP.add(voice, x, s["frm"])
    else: PP.add(bed, x * 1.0, s["frm"])
    if s["plan"]["line"]:
        ln = s["plan"]["line"]; sp0, sp1 = s["sp"]
        if i in REPL: sp0, sp1 = REPL[i]["at"], REPL[i]["at"] + REPL[i]["len"]
        w0 = s["frm"] + sp0 - a; w1 = s["frm"] + sp1 - a
        lines.append(dict(who=ln["who"], text=ln["text"], emo=s["plan"]["emo"], win=[round(w0 - .25, 2), round(w1 + .3, 2)],
                          sub=[round(w0 - .08, 2), round(min(w1 + .6, s["to"] + s["tail"]), 2)],
                          src="tts_registry" if i in REPL else "native", voice=(f"{TTS_MODEL}:" + ln["who"]) if i in REPL else ("native:" + ln["who"]), shot=i))
    names = list(s["plan"]["sfx"]) + EXTRA.get(i, [])
    offs = CFG.get("sfx_at", {}).get(i, [0.25, 1.0, 1.8, 2.4])
    for j, nm in enumerate(names):
        tt0 = s["frm"] + min(offs[j % len(offs)], max(0.1, s["D"] - 0.5)); y = sfx(nm) * SFX_GAIN.get(nm, .3)
        PP.add(fx, y, tt0); sfx_events.append(dict(t=round(tt0, 2), name=nm, shot=i))
# ambience beds per set (quiet)
BED = {"cafe_rain": ("rain", .05), "cafe_porch": ("rain", .06), "park_day": ("birds", .05), "path_trees": ("birds", .06), "school_gate": ("birds", .04)}
for s in shots:
    b = BED.get(s["plan"]["set"])
    if not b: continue
    d = s["D"] + s["tail"]
    x = (bp(rng.standard_normal(n(d)), 1500, 7000) * .5 + crackle(d, 70, 1500, 7000)) if b[0] == "rain" else PP.ambience("birds", d)
    PP.add(bed, env_fade(x, XF, XF) * b[1] * 2, s["frm"])
# narration
NAR = []
for j, nr in enumerate(P["narration"]):
    s = next(x for x in shots if x["id"] == nr["at_shot"]); y = PP.trim(PP.load(voice_file(f"N{j+1}.wav")), .01)
    at = s["frm"] + CFG.get("nar_at", {}).get(nr["at_shot"], 0.15); y = y * CFG.get("nar_gain", 2.2); PP.add(voice, y, at)
    a0, a1 = n(at - .1), n(at + len(y) / SR + .2); bed[a0:a1] *= CFG.get("nar_fx_duck", .35); fx[a0:a1] *= CFG.get("nar_sfx_duck", .5)
    NAR.append(dict(who="Người dẫn", text=nr["text"], emo="calm", win=[round(at - .25, 2), round(at + len(y) / SR + .3, 2)],
                    sub=[round(at - .05, 2), round(at + len(y) / SR + .4, 2)], src="tts_registry", voice="narrator", tts=TTS_MODEL))
fx = fx + bed
# music by emo
EMO2MOOD = {"calm": "gentle", "focused": "gentle", "cheeky": "playful", "happy": "happy", "curious": "gentle", "tender": "sad", "sad": "sad",
            "kind": "gentle", "warm": "gentle", "grateful": "gentle", "wonder": "gentle", "excited": "happy", "sad_hope": "sad", "determined": "gentle",
            "playful": "playful", "hopeful": "gentle", "moved": "gentle", "bright": "happy", "proud": "happy", "shy": "gentle", "inspire": "gentle",
            "joy": "happy", "ending": "gentle"}
PP.MOODS["gentle"] = (.75, [[60, 64, 67], [57, 60, 64], [65, 69, 72], [67, 71, 74]], [76, 0, 79, 0, 77, 76, 74, 0], "pluck")
ml = []; prev = None
for s in shots:
    m = EMO2MOOD.get(s["plan"]["emo"], "gentle")
    if m != prev: ml.append(dict(t=s["frm"], mood=m)); prev = m
mus = PP.music(ml, BODY + 1, 92)
# duck
H = SR // 20; talk = np.zeros(len(voice), bool)
for k in range(0, len(voice) - H, H):
    if 20 * np.log10(np.sqrt((voice[k:k + H] ** 2).mean()) + 1e-9) > -38: talk[k:k + H] = True
LA = CFG.get("duck_lookahead", 0.0)   # duck starts this long before speech (look-ahead ducking), releases 0.3s after
if LA:
    t2 = talk.copy(); idx = np.flatnonzero(np.diff(talk.astype(np.int8)) == 1)
    for j in idx: t2[max(0, j - n(LA)):j + 1] = True
    idx2 = np.flatnonzero(np.diff(talk.astype(np.int8)) == -1)
    for j in idx2: t2[j:j + n(.3)] = True
    talk_d = t2
else: talk_d = talk
g = np.where(talk_d, CFG.get("duck_gain", 0.30), 1.0); kk = n(.15); g = np.convolve(g, np.ones(kk) / kk, mode="same")
if CFG.get("bed_duck"):
    gb = np.convolve(np.where(talk_d, CFG["bed_duck"], 1.0), np.ones(kk) / kk, mode="same"); fx = voice * 0 + (fx - bed) + bed * gb[:len(bed)]
for sid, (d0, d1, gg) in CFG.get("music_dip", {}).items():   # brief music dip under a hard-to-hear line
    s_ = next(x for x in shots if x["id"] == sid); a_, b_ = n(s_["frm"] + d0), n(s_["frm"] + d1); r_ = n(.08)
    env_ = np.ones(b_ - a_) * gg; env_[:r_] = np.linspace(1, gg, r_); env_[-r_:] = np.linspace(gg, 1, r_); g[a_:b_] *= env_
mus = mus * g * CFG.get("music_gain", .32)
mix = voice + fx + mus
pk = np.abs(mix).max(); mix = mix / pk * .89; sc = .89 / pk
L_ = n(BODY)
def pad_save(p, x):  # stems in packaged-film timeline (intro offset)
    y = np.concatenate([np.zeros(n(INTRO)), x[:L_] * sc, np.zeros(n(OUTRO))]); PP.save(str(p), y)
for nm, x in (("_stem_voice.wav", voice), ("_stem_fx.wav", fx), ("_stem_music.wav", mus)): pad_save(EX / nm, x)
PP.save(str(EX / "body_mix.wav"), mix[:L_])
run(["ffmpeg", "-v", "error", "-y", "-i", str(EX / "body_v.mp4"), "-i", str(EX / "body_mix.wav"), "-map", "0:v", "-map", "1:a", "-c:v", "copy",
     "-c:a", "aac", "-ar", "48000", "-ac", "2", "-b:a", "192k", "-shortest", str(EX / "body_a.mp4")])

# ---------- 4. subtitles ----------
ALL = sorted(lines + NAR, key=lambda l: l["win"][0])
if os.environ.get("QUICK"):
    json.dump([dict(text=l["text"], win=[l["win"][0] + INTRO, l["win"][1] + INTRO]) for l in ALL], open(EX / "quick_lines.json", "w"), ensure_ascii=False); sys.exit(0)
def ts(x): x = max(0, x); return f"{int(x//3600)}:{int(x%3600//60):02d}:{x%60:05.2f}"
def ass(path, W, H, fs, mv, ml):
    hdr = f"""[Script Info]
ScriptType: v4.00+
PlayResX: {W}
PlayResY: {H}
WrapStyle: 0
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,Be Vietnam Pro,{fs},&H00FFFFFF,&H000000FF,&H802B1A00,&H80000000,-1,0,0,0,100,100,0,0,1,5,2,2,{ml},{ml},{mv},1
Style: Nar,Be Vietnam Pro,{int(fs*.9)},&H0088E8FF,&H000000FF,&H802B1A00,&H80000000,-1,-1,0,0,100,100,0,0,1,5,2,2,{ml},{ml},{mv},1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
"""
    ev = []; sub = [dict(l) for l in ALL]
    for k in range(len(sub) - 1):  # no overlapping subs
        if sub[k]["sub"][1] > sub[k + 1]["sub"][0]: sub[k]["sub"][1] = sub[k + 1]["sub"][0] - .02
    for l in sub:
        st = "Nar" if l["who"] == "Người dẫn" else "Default"
        ev.append(f"Dialogue: 0,{ts(l['sub'][0])},{ts(l['sub'][1])},{st},{l['who']},0,0,0,,{l['text']}")
    Path(path).write_text(hdr + "\n".join(ev) + "\n", encoding="utf-8")
ass(EX / "subs_16x9.ass", 1920, 1080, 58, 72, 160)
ass(EX / "subs_9x16.ass", 1080, 1920, 56, 520, 110)
enc = ["-c:v", "libx264", "-preset", "medium", "-crf", "18", "-pix_fmt", "yuv420p"]
SSIG = SIG + (EX / "subs_16x9.ass").read_text() + (EX / "subs_9x16.ass").read_text(); ssf = EX / "subs_sig.txt"
SCACHE = ssf.exists() and ssf.read_text() == SSIG and (EX / "body_subs_16x9.mp4").exists()
if not SCACHE: run(["ffmpeg", "-v", "error", "-y", "-i", str(EX / "body_v.mp4"), "-vf", f"ass={EX/'subs_16x9.ass'}:fontsdir={FONTDIR}", *enc, "-an", str(EX / "body_subs_16x9.mp4")])
# 9:16: OWNER RULE - no blurred-background fill. The 9:16 is a true reframe built by build_9x16.py (end of this script).
ssf.write_text(SSIG); sigf.write_text(SIG)

# ---------- 5. package ----------
MO = ROOT / "motion" / "cards"
def package(intro, body, outro, out, W, H):
    tmp = EX / (out.stem + "_cat.mp4")
    fc = (f"[0:v]scale={W}:{H},fps=24,setsar=1,format=yuv420p[v0];[1:v]fps=24,setsar=1,format=yuv420p[v1];[2:v]scale={W}:{H},fps=24,setsar=1,format=yuv420p[v2];"
          f"[0:a]aresample=48000,aformat=channel_layouts=stereo,volume=-3dB[a0];[3:a]aresample=48000,aformat=channel_layouts=stereo,apad,atrim=0:{dur_of(body):.4f}[a1];[2:a]aresample=48000,aformat=channel_layouts=stereo[a2];"
          "[v0][a0][v1][a1][v2][a2]concat=n=3:v=1:a=1[v][a]")
    run(["ffmpeg", "-v", "error", "-y", "-i", str(intro), "-i", str(body), "-i", str(outro), "-i", str(EX / "body_mix.wav"), "-filter_complex", fc, "-map", "[v]", "-map", "[a]",
         *enc, "-c:a", "pcm_s16le", str(tmp.with_suffix(".mkv"))])
    tmp = tmp.with_suffix(".mkv")
    r = sp.run(["ffmpeg", "-i", str(tmp), "-af", LG.loudnorm_measure_filter(), "-f", "null", "-"], capture_output=True, text=True).stderr
    j = json.loads(r[r.rfind("{"):r.rfind("}") + 1])
    # P4: loudnorm động từ registry (−14 LUFS, TP −1,5) + limiter an toàn true-peak; không hardcode I/TP.
    ln = LG.loudnorm_filter(j, linear=False, tail=",aresample=192000,alimiter=limit=0.70:attack=2:release=50:level=disabled,aresample=48000")
    run(["ffmpeg", "-v", "error", "-y", "-i", str(tmp), "-map", "0:v", "-map", "0:a", "-c:v", "copy", "-af", ln, "-c:a", "aac", "-b:a", "192k", "-ar", "48000",
         "-movflags", "+faststart", str(out)])
    tmp.unlink()
    m = sp.run(["ffmpeg", "-i", str(out), "-af", "ebur128=peak=true", "-f", "null", "-"], capture_output=True, text=True).stderr
    I = re.findall(r"I:\s+(-?[\d.]+) LUFS", m)[-1]; TP = re.findall(r"Peak:\s+(-?[\d.]+) dBFS", m)[-1]
    print("PACKAGED", out, round(dur_of(out), 2), "s", I, "LUFS", TP, "dBTP")
    return float(I), float(TP)
lou = {}
lou["16x9"] = package(MO / "intro_16x9.mp4", EX / "body_subs_16x9.mp4", MO / "outro_16x9.mp4", OUT16, 1920, 1080)
lou["9x16"] = lou["16x9"]   # 9:16 carries the 16:9 audio stream bit-for-bit (build_9x16.py)

# ---------- 6. QC config ----------
q = dict(title=P["title"], lesson=P["lesson"], out=str(OUT16),
         shots=[dict(id=s["id"], **{"from": round(s["frm"] + INTRO, 3), "to": round(s["to"] + INTRO, 3)}, set=s["plan"]["set"], chars=s["plan"]["chars"],
                     action=SC[s["id"]].get("action", "")) for s in shots],
         lines=[dict({k: v for k, v in l.items() if k not in ("sub",)}, win=[l["win"][0] + INTRO, l["win"][1] + INTRO]) for l in ALL],
         sfx=[dict(e, t=round(e["t"] + INTRO, 2)) for e in sfx_events],
         qc=dict(length=[105, 130], freeze_d=0.8, continuity=False, max_line_words=12, speech_film=str(EX / "body_a.mp4"), speech_offset=INTRO))
(EX / "qc_scene.json").write_text(json.dumps(q, ensure_ascii=False, indent=1))
json.dump(dict(shots=[{k: v for k, v in s.items() if k != "plan"} for s in shots], loudness=lou, body=BODY, fallback=REPL,
               mute_native=CFG.get("mute_native", [])), open(EX / "assembly_log.json", "w"), ensure_ascii=False, indent=1)
print("sfx events", len(sfx_events), "lines", len(ALL))
# ---------- 7. 9:16 true reframe (reframe_9x16.py; no blur fill; audio copied from the 16:9) ----------
sp.run([sys.executable, str(ROOT / "build_9x16.py")], check=True)
