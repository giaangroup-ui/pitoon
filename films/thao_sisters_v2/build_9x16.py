#!/usr/bin/env python3
"""9:16 build for thao_sisters_v2: true reframe (no blur fill) via tools/studio/reframe_9x16.py,
native 9:16 cards (motion/cards916), subtitles re-laid out for 9:16, audio stream copied
bit-for-bit from the passed 16:9 master. The 16:9 file is only read, never written."""
import json, subprocess as sp, sys, os, re
from pathlib import Path
ROOT = Path(__file__).resolve().parent; EX = ROOT / "export"; REF = Path("/workspace/ref/pitoon_free")
OUT16 = REF / "thao_sisters_v2_16x9.mp4"; OUT916 = REF / "thao_sisters_v2_9x16.mp4"
FONTDIR = "/usr/share/fonts/truetype/sand-box/google/Be Vietnam Pro"
RF = "/workspace/pitoon/tools/studio/reframe_9x16.py"
L = json.load(open(EX / "assembly_log.json")); P = json.load(open(ROOT / "SHOT_PLAN_v2.json"))
plan_shots = {s["id"]: s for s in P["shots"]}
REFS = {"Thảo Nguyên": str(ROOT / "assembly" / "tn_src.png"), "Thảo My": str(ROOT / "assembly" / "tm_src.png"), "Khang": str(ROOT / "assembly" / "kh_src.png")}
REFN = {"TN": "Thảo Nguyên", "TM": "Thảo My", "Khang": "Khang", "KH": "Khang"}
# 9:16 dissolves: the crop magnifies every frame-to-frame change ~1.6x, so a dissolve that is smooth in 16:9 can
# read as a jump in 9:16. Per cut we lengthen the dissolve (outgoing shot keeps playing from its raw clip, the
# incoming shot and all audio stay exactly where they are) up to the incoming speech start + 0.15s.
FPS = 24
XF916 = json.load(open(EX / "xfade916.json")) if (EX / "xfade916.json").exists() else {}
def clipdur(c): return float(sp.check_output(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(ROOT / "clips" / f"{c}.mp4")]))
segs = []
for k, s in enumerate(L["shots"]):
    sp_ = s.get("sp") or [None, None]
    speech = [[round(sp_[0] - s["start"], 3), round(sp_[1] - s["start"], 3)]] if sp_[0] is not None else []
    ln = plan_shots.get(s["id"], {}).get("line") or {}
    xf = s["tail"] if k + 1 < len(L["shots"]) else 0
    if s["id"] in XF916 and k + 1 < len(L["shots"]):
        nx = L["shots"][k + 1]; lim = clipdur(s["clip"]) - s["start"] - s["D"] - 2 / FPS
        if nx.get("sp", [None])[0] is not None: lim = min(lim, nx["sp"][0] - nx["start"] + .15)
        xf = max(xf, min(XF916[s["id"]], lim)); xf = round(round(xf * FPS) / FPS, 4)
    segs.append(dict(id=s["id"], path=str(ROOT / "clips" / f"{s['clip']}.mp4"), ss=s["start"], dur=round(s["D"] + xf + 2 / FPS, 4), at=s["frm"], xfade=xf,
                     speech=speech, speaker=ln.get("who"),
                     cast_refs=REFS))
# 9:16 subtitle style: full-frame picture -> bottom safe area (above app UI), 100px side margins
src = (EX / "subs_9x16.ass").read_text(encoding="utf-8")
src = re.sub(r"^(Style: Default,[^,]+,)\d+(,.*)$", lambda m: m.group(1) + "60" + m.group(2), src, flags=re.M)
src = re.sub(r"^(Style: Nar,[^,]+,)\d+(,.*)$", lambda m: m.group(1) + "54" + m.group(2), src, flags=re.M)
def margins(line):
    p = line.split(","); p[-4], p[-3], p[-2] = "100", "100", "380"; return ",".join(p)
src = "\n".join(margins(l) if l.startswith("Style:") else l for l in src.splitlines()) + "\n"
(EX / "subs_9x16_full.ass").write_text(src, encoding="utf-8")
NBODY = int(sp.check_output(["ffprobe", "-v", "error", "-count_packets", "-select_streams", "v:0", "-show_entries", "stream=nb_read_packets", "-of", "csv=p=0", str(EX / "body_v.mp4")]))
plan = dict(fps=24, W=1080, H=1920, frames=NBODY, out=str(EX / "body_subs_9x16_full.mp4"), ass=str(EX / "subs_9x16_full.ass"), fontsdir=FONTDIR,
            track_json=str(EX / "reframe_track.json"), debug_sheet=str(EX / "reframe_debug.jpg"), sub_bottom_mv=380, sub_top_mv=250, segments=segs)
json.dump(plan, open(EX / "reframe_plan.json", "w"), ensure_ascii=False, indent=1)
args = [sys.executable, RF, str(EX / "reframe_plan.json")] + sys.argv[1:]
sp.run(args, check=True)
if "--analyze-only" in sys.argv: sys.exit(0)
# ---- package: native 9:16 cards + reframed body; audio = exact copy of the 16:9 master ----
MO = ROOT / "motion" / "cards916"
def nfr(p): return int(sp.check_output(["ffprobe", "-v", "error", "-count_packets", "-select_streams", "v:0", "-show_entries", "stream=nb_read_packets", "-of", "csv=p=0", str(p)]).decode())
def dur(p): return float(sp.check_output(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(p)]).decode())
n16 = nfr(OUT16)
tmp = EX / "v916_video.mp4"
fc = ("[0:v]fps=24,setsar=1,format=yuv420p[v0];[1:v]fps=24,setsar=1,format=yuv420p[v1];[2:v]fps=24,setsar=1,format=yuv420p[v2];"
      "[v0][v1][v2]concat=n=3:v=1:a=0[v]")
sp.run(["ffmpeg", "-v", "error", "-y", "-i", str(MO / "intro_9x16.mp4"), "-i", plan["out"], "-i", str(MO / "outro_9x16.mp4"), "-filter_complex", fc,
        "-map", "[v]", "-c:v", "libx264", "-preset", "medium", "-crf", "18", "-pix_fmt", "yuv420p", "-frames:v", str(n16), str(tmp)], check=True)
n9 = nfr(tmp); print("frames 16x9", n16, "9x16", n9)
assert abs(n9 - n16) <= 1, (n9, n16)
sp.run(["ffmpeg", "-v", "error", "-y", "-i", str(tmp), "-i", str(OUT16), "-map", "0:v", "-map", "1:a", "-c", "copy", "-movflags", "+faststart", str(OUT916)], check=True)
tmp.unlink()
print("PACKAGED", OUT916, round(dur(OUT916), 3), "s (16x9", round(dur(OUT16), 3), "s)")
