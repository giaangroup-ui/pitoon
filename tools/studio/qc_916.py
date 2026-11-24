#!/usr/bin/env python3
"""QC for a reframed 9:16 film (owner rule: picture fills the frame, NO blurred-background fill).

Usage: qc_916.py film_9x16.mp4 --master film_16x9.mp4 --intro 3.6 --outro 4.0
         [--source clean_16x9_body.mp4 --source-offset 3.6]   (picture reference without burned subs; default master)
         [--lines lines.json] [--ass subs_9x16.ass] [--report qc916.md] [--json qc916.json] [--sheet sheet.png]
Checks
  1. 1080x1920, same duration (±1 frame) and bit-identical audio stream vs the 16:9 master
  2. full-frame picture: every sampled body frame matches a 9:16 window of the 16:9 master over the
     WHOLE height (NCC ≥ 0.80 top band, middle band and bottom band separately) -> no bars / blurred fill
  3. no blurred band: top/bottom 22% bands are not much softer than the middle band (Laplacian ratio)
  4. speaking face in frame: at the middle of every dialogue line a face is fully inside the frame
     (big close-ups wider than 9:16: eyes, nose and mouth inside and ≤ 20% of the face box off-frame)
  3b. cut smoothness relative to in-shot motion (--plan reframe_plan.json)
  5. subtitles inside the 9:16 safe area (ASS margins)
  6. contact sheet (one frame per ~7 s + every dialogue line) for eye review"""
import sys, json, subprocess as sp, re, math
from pathlib import Path
import numpy as np, cv2
HERE = Path(__file__).resolve().parent


def frame_at(path, t, w, h):
    o = sp.run(["ffmpeg", "-v", "error", "-ss", f"{t:.3f}", "-i", str(path), "-frames:v", "1", "-vf", f"scale={w}:{h}", "-f", "rawvideo", "-pix_fmt", "bgr24", "-"],
               capture_output=True).stdout
    return np.frombuffer(o, np.uint8).reshape(h, w, 3) if len(o) == w * h * 3 else None


def gray_win(path, t0, w, h, d=.2):
    r = sp.run(["ffmpeg", "-v", "error", "-ss", f"{max(t0, 0):.3f}", "-t", f"{d:.3f}", "-i", str(path), "-vf", f"fps=24,scale={w}:{h},format=gray", "-f", "rawvideo", "-"], capture_output=True).stdout
    return np.frombuffer(r, np.uint8).astype(np.float32).reshape(-1, h, w)


def probe(p):
    j = json.loads(sp.check_output(["ffprobe", "-v", "error", "-show_entries", "stream=codec_type,width,height,nb_frames:format=duration", "-of", "json", str(p)]))
    v = [s for s in j["streams"] if s["codec_type"] == "video"][0]; return v, float(j["format"]["duration"])


def audio_md5(p):
    return sp.check_output(["ffmpeg", "-v", "error", "-i", str(p), "-map", "0:a", "-c", "copy", "-f", "md5", "-"]).decode().strip()


def main():
    a = [x for x in sys.argv[1:]]; film = a[0]; opt = lambda k, d=None: a[a.index(k) + 1] if k in a else d
    master = opt("--master"); src = opt("--source", master); src_off = float(opt("--source-offset", 0)); intro = float(opt("--intro", 0)); outro = float(opt("--outro", 0))
    R = []; item = lambda n, ok, d="": R.append((n, bool(ok), d))
    v, dur = probe(film); W, H = int(v["width"]), int(v["height"])
    item("9:16 1080x1920", (W, H) == (1080, 1920), f"{W}x{H}")
    if master:
        vm, dm = probe(master)
        item("Cùng độ dài với bản 16:9 (±1 khung)", abs(dur - dm) <= 1 / 24 + 1e-3, f"{dur:.3f}s vs {dm:.3f}s")
        m1, m2 = audio_md5(film), audio_md5(master); item("Âm thanh giống hệt bản 16:9 (md5 luồng audio)", m1 == m2, m1[-12:] + (" = " if m1 == m2 else " ≠ ") + m2[-12:])
    # 2/3 full-frame + no blur bands
    ts = np.arange(intro + .5, dur - outro - .3, 1.0); bad_ncc, bad_blur, nccs, ratios = [], [], [], []
    for t in ts:
        f9 = frame_at(film, t, 270, 480)
        if f9 is None: continue
        g9 = cv2.cvtColor(f9, cv2.COLOR_BGR2GRAY).astype(np.float32)
        if src:
            best = (-1, -1, -1)
            # decode short windows through the fps filter (frame-exact, unlike single-frame seeks) and compare aligned frames
            A9 = gray_win(film, t - .1, 270, 480); A16 = gray_win(src, t - src_off - .1, 853, 480); c = min(len(A9), len(A16)) // 2
            for sh in (-1, 0, 1):
                if not (0 <= c + sh < len(A16)) or c >= len(A9): continue
                g16, g9w = A16[c + sh], A9[c]
                r = cv2.matchTemplate(g16[150:330], g9w[150:330], cv2.TM_CCOEFF_NORMED); x = int(r.argmax())
                xs = slice(max(0, x - 3), min(853, x + 273))
                band = lambda y0, y1: float(cv2.matchTemplate(g16[y0:y1, xs], g9w[y0:y1], cv2.TM_CCOEFF_NORMED).max())
                sc = (band(5, 60), float(r.max()), band(395, 475))   # bands avoid the 9:16 subtitle slots (top 62-105, bottom 347-390)
                if min(sc) > min(best): best = sc
            sc = best; nccs.append(min(sc))
            if min(sc) < .80: bad_ncc.append(f"{t:.0f}s ({sc[0]:.2f}/{sc[1]:.2f}/{sc[2]:.2f})")
        lap = lambda im: float(cv2.Laplacian(im, cv2.CV_32F).var())
        top, midb, bot = lap(g9[:105]), lap(g9[180:300]), lap(g9[-105:])
        rr = min(top, bot) / (midb + 1e-6); ratios.append(rr)
        if rr < .04 and midb > 30: bad_blur.append(f"{t:.0f}s ({rr:.2f})")
    if src: item("Hình chính phủ kín khung (khớp cửa sổ 9:16 của bản 16:9, cả trên/giữa/dưới)", not bad_ncc,
                    (", ".join(bad_ncc[:8]) or f"{len(nccs)} khung, NCC nhỏ nhất {min(nccs):.2f}, trung vị {np.median(nccs):.2f}"))
    item("Không có dải mờ trên/dưới (nền mờ)", not bad_blur, ", ".join(bad_blur[:8]) or f"tỉ lệ nét dải biên/giữa trung vị {np.median(ratios):.2f}")
    # 3b cuts: a 9:16 crop magnifies all motion ~1.8x, so qc.py's absolute 16:9 jump limit (18) also flags plain in-shot
    # motion of big close-ups. Here a cut is jerky only if its peak jump exceeds max(18, 1.2 x the in-shot motion peak
    # of the shots on either side) - i.e. the transition itself must not be the biggest jolt.
    if opt("--plan"):
        PL = json.load(open(opt("--plan"))); sg = PL["segments"]; badc = []; rows = []
        def diffs(t0, d):
            r = sp.run(["ffmpeg", "-v", "error", "-ss", f"{max(t0, 0):.3f}", "-t", f"{d:.3f}", "-i", film, "-vf", "fps=24,scale=90:160,format=gray", "-f", "rawvideo", "-"], capture_output=True).stdout
            fr = np.frombuffer(r, np.uint8).astype(float).reshape(-1, 160 * 90); return np.abs(np.diff(fr, axis=0)).mean(axis=1) if len(fr) > 1 else np.zeros(1)
        for k in range(1, len(sg)):
            t = sg[k]["at"] + intro; xf = sg[k - 1].get("xfade", 0)
            peak = float(diffs(t - .05, xf + .15).max()); before = float(np.percentile(diffs(t - 1.0, .9), 95)); after = float(np.percentile(diffs(t + xf + .1, 1.0), 95))
            lim = max(18.0, 1.2 * max(before, after)); rows.append(f"{t:.2f}s {peak:.1f}/{lim:.1f}")
            if peak > lim: badc.append(f"{t:.2f}s Δ={peak:.1f} (cảnh {before:.1f}/{after:.1f})")
        item("Chuyển cảnh mượt trong 9:16 (bước nhảy tại điểm nối ≤ max(18, 1,2× chuyển động trong cảnh))", not badc, ", ".join(badc) or f"{len(rows)} điểm nối ok")
    # 4 speaking faces
    lines = json.load(open(opt("--lines"))) if opt("--lines") else []
    det = cv2.FaceDetectorYN.create(str(HERE / "models" / "yunet.onnx"), "", (540, 960), .55, .3, 50)
    miss = []; sheet_frames = []
    for l in lines:
        if l.get("who") in (None, "Người dẫn"): continue
        t = (l["win"][0] + l["win"][1]) / 2; f = frame_at(film, t, 540, 960); _, r = det.detect(f)
        ok = r is not None and any(x[0] > 2 and x[0] + x[2] < 538 and x[1] > 2 and x[2] > 40 for x in r)
        if not ok:   # big close-up: face can be wider than the frame -> detect on a padded copy, need eyes+nose+mouth inside
            pad = cv2.copyMakeBorder(f, 480, 480, 270, 270, cv2.BORDER_CONSTANT, value=(128, 128, 128)); pad = cv2.resize(pad, (540, 960))
            _, r2 = det.detect(pad)
            for x in (r2 if r2 is not None else []):
                pts = (np.array(x[4:14]).reshape(5, 2) * 2 - [270, 480])
                bw = x[2] * 2; clip = (max(0, -(x[0] * 2 - 270)) + max(0, x[0] * 2 - 270 + bw - 540)) / bw
                if bw > 120 and (pts[:, 0] > 5).all() and (pts[:, 0] < 535).all() and (pts[:, 1] > 5).all() and (pts[:, 1] < 955).all() and clip <= .2: ok = True
        if not ok: miss.append(f'{t:.1f}s {l.get("who")}')
        sheet_frames.append((t, f"{t:.1f}s {l.get('who')}"))
    if lines: item("Mặt người đang nói nằm trọn trong khung (mỗi câu thoại)", not miss, ", ".join(miss) or f"{len(sheet_frames)} câu")
    # 5 subtitle safe area
    if opt("--ass"):
        txt = Path(opt("--ass")).read_text(encoding="utf-8"); bad = []
        for l in txt.splitlines():
            if l.startswith("Style:"):
                p = l.split(","); ml, mr, mv = int(p[-4]), int(p[-3]), int(p[-2])
                if ml < 60 or mr < 60 or mv < 200: bad.append(l.split(",")[0])
            if l.startswith("Dialogue:"):
                p = l.split(",", 9)
                if p[7] not in ("0", "") and int(p[7]) < 200: bad.append(p[1])
        item("Phụ đề trong vùng an toàn 9:16 (lề ≥ 60px, cách mép trên/dưới ≥ 200px)", not bad, ", ".join(bad) or "ok")
    # 6 sheet
    if opt("--sheet"):
        tt = sorted(set([round(x, 1) for x in [intro / 2] + list(np.arange(intro + 2, dur - outro, 7.0)) + [dur - outro / 2]] + [round(t, 1) for t, _ in sheet_frames]))
        tiles = []
        for t in tt:
            f = frame_at(film, t, 216, 384); f = f.copy()
            cv2.rectangle(f, (0, 0), (215, 383), (60, 60, 60), 1)
            cv2.putText(f, f"{int(t//60)}:{t%60:04.1f}", (6, 20), cv2.FONT_HERSHEY_SIMPLEX, .55, (0, 0, 0), 3); cv2.putText(f, f"{int(t//60)}:{t%60:04.1f}", (6, 20), cv2.FONT_HERSHEY_SIMPLEX, .55, (255, 255, 255), 1)
            tiles.append(f)
        cols = 10; rows = math.ceil(len(tiles) / cols); blank = np.full_like(tiles[0], 24)
        tiles += [blank] * (rows * cols - len(tiles))
        cv2.imwrite(opt("--sheet"), np.vstack([np.hstack(tiles[r * cols:(r + 1) * cols]) for r in range(rows)]))
    ok = all(x[1] for x in R)
    md = [f"# QC 9:16 — {Path(film).name}", "", f"**KẾT QUẢ: {'ĐẠT ✅' if ok else 'CHƯA ĐẠT ❌'}** ({sum(x[1] for x in R)}/{len(R)})", "", "| Hạng mục | KQ | Chi tiết |", "|---|---|---|"]
    md += [f"| {n} | {'✅' if o else '❌'} | {d} |" for n, o, d in R]
    print("\n".join(md))
    if opt("--report"): Path(opt("--report")).write_text("\n".join(md) + "\n", encoding="utf-8")
    if opt("--json"): json.dump(dict(ok=ok, items=[dict(name=n, ok=o, detail=d) for n, o, d in R]), open(opt("--json"), "w"), ensure_ascii=False, indent=1)
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
