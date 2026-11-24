#!/usr/bin/env python3
"""PiToon reframe 16:9 -> 9:16 (true reframe, NO blurred-background fill).

Every output frame is the main picture itself: the 16:9 source is scaled to the
output height (1920) and a 1080-wide window is cut from it, so the 9:16 film is
picture edge to edge.  The window position is chosen per shot:

  * faces are detected on sampled frames (OpenCV YuNet; MediaPipe BlazeFace fallback),
    tracked across the shot and the background crowd is ignored (small faces);
  * if every main face fits in the window -> frame them all (static);
  * otherwise favour the SPEAKER: the track whose mouth moves most inside the
    shot's speech windows (Whisper / line timing) is kept fully in frame and the
    window is pushed toward the others as far as the speaker allows;
  * no face -> spectral-residual saliency centroid (blended to centre);
  * the window is static unless the subject really moves; then a slow, eased pan
    (smoothstep or heavy gaussian, speed-limited) - never jitter.

Dissolves are rebuilt AFTER reframing (each shot is cropped on its own, then the
same xfade offsets are applied), so no crop jump happens inside a dissolve.
Subtitles: an optional .ass (PlayRes 1080x1920) is re-laid out per line: bottom
safe area by default, moved to the top safe area when a face would be covered.

Usage
  reframe_9x16.py plan.json            # see PLAN FORMAT below
  reframe_9x16.py --single in.mp4 --cuts 0,3.5,6.0 --out out.mp4 [--ass subs.ass]

PLAN FORMAT (json)
  {"fps": 24, "out": "body_9x16.mp4", "W": 1080, "H": 1920,
   "ass": "subs_9x16.ass" (optional), "fontsdir": "..." (optional),
   "track_json": "reframe_track.json" (optional), "debug_sheet": "dbg.jpg" (optional),
   "frames": 2599 (optional: exact output frame count, e.g. the 16:9 body's),
   "segments": [ {"id": "A01", "path": "A01_n.mp4", "ss": 0, "dur": 3.9,
                  "at": 0.0,            # timeline start of this segment
                  "xfade": 0.4,         # dissolve from this segment into the next (0 = cut)
                  "speech": [[0.2, 1.9]],   # segment-local speech windows (optional)
                  "speaker": "Thảo My",
                  "cast_refs": {"Thảo My": "tm.png", "Thảo Nguyên": "tn.png"}} ] }
     # cast_refs (optional): reference image per character in the shot. With several faces the speaker's
     # face is found by SFace identity (one-to-one assignment); mouth activity is the fallback.
"""
import argparse, json, math, os, subprocess as sp, sys, tempfile
from pathlib import Path
import numpy as np
import cv2

HERE = Path(__file__).resolve().parent
MODELS = HERE / "models"
YUNET_URL = "https://github.com/opencv/opencv_zoo/raw/main/models/face_detection_yunet/face_detection_yunet_2023mar.onnx"
SFACE_URL = "https://github.com/opencv/opencv_zoo/raw/main/models/face_recognition_sface/face_recognition_sface_2021dec.onnx"
AN_W = 960            # analysis width
AN_FPS = 12.0         # analysis sample rate


def log(*a): print("[reframe]", *a, flush=True)


def probe(path):
    o = sp.check_output(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height,r_frame_rate:format=duration",
                         "-of", "json", str(path)]).decode()
    j = json.loads(o); s = j["streams"][0]; n, d = s["r_frame_rate"].split("/")
    return int(s["width"]), int(s["height"]), float(n) / float(d), float(j["format"]["duration"])


def frames(path, ss, dur, w, h, fps=None):
    """yield BGR frames (h, w, 3) from ffmpeg."""
    vf = (f"fps={fps}," if fps else "") + f"scale={w}:{h}:flags=area"
    cmd = ["ffmpeg", "-v", "error", "-ss", f"{ss:.4f}", "-i", str(path)] + (["-t", f"{dur:.4f}"] if dur else []) + \
          ["-vf", vf, "-f", "rawvideo", "-pix_fmt", "bgr24", "-"]
    p = sp.Popen(cmd, stdout=sp.PIPE, stderr=sp.DEVNULL, bufsize=w * h * 3 * 4); n = w * h * 3
    try:
        while True:
            b = p.stdout.read(n)
            if len(b) < n: break
            yield np.frombuffer(b, np.uint8).reshape(h, w, 3)
    finally:                      # always reap the decoder (an abandoned one holds lots of memory)
        if p.poll() is None: p.kill()
        p.stdout.close(); p.wait()


class Detector:
    def __init__(self, w, h):
        y = MODELS / "yunet.onnx"
        if not y.exists():
            MODELS.mkdir(parents=True, exist_ok=True); sp.run(["curl", "-sL", "-o", str(y), YUNET_URL], check=True)
        self.yn = cv2.FaceDetectorYN.create(str(y), "", (w, h), 0.55, 0.3, 100); self.an_h = h
        self.sf = None
        sfm = MODELS / "sface.onnx"
        if not sfm.exists():
            try: sp.run(["curl", "-sL", "-o", str(sfm), SFACE_URL], check=True)
            except Exception: pass
        if sfm.exists() and sfm.stat().st_size > 1e6: self.sf = cv2.FaceRecognizerSF.create(str(sfm), "")
        self.mp = None
        bf = MODELS / "blaze_face_short.tflite"
        if bf.exists():
            try:
                from mediapipe.tasks.python import vision, BaseOptions
                import mediapipe as mpl
                self.mpl = mpl
                self.mp = vision.FaceDetector.create_from_options(vision.FaceDetectorOptions(
                    base_options=BaseOptions(model_asset_path=str(bf)), min_detection_confidence=0.5))
            except Exception as e: log("mediapipe unavailable:", e)

    def __call__(self, img):
        _, r = self.yn.detect(img); out = []
        if r is not None:
            for x in r:
                out.append(dict(x=float(x[0]), y=float(x[1]), w=float(x[2]), h=float(x[3]), mouth=[float(x[10]), float(x[11]), float(x[12]), float(x[13])],
                                score=float(x[14]), raw=x.copy()))
        if not out and self.mp is not None:
            im = self.mpl.Image(image_format=self.mpl.ImageFormat.SRGB, data=cv2.cvtColor(img, cv2.COLOR_BGR2RGB))
            for d in self.mp.detect(im).detections:
                b = d.bounding_box
                out.append(dict(x=float(b.origin_x), y=float(b.origin_y), w=float(b.width), h=float(b.height),
                                mouth=[b.origin_x + b.width * .35, b.origin_y + b.height * .78, b.origin_x + b.width * .65, b.origin_y + b.height * .78],
                                score=float(d.categories[0].score)))
        return out


def mouth_patch(gray, d):
    mx = (d["mouth"][0] + d["mouth"][2]) / 2; my = (d["mouth"][1] + d["mouth"][3]) / 2
    mw = max(abs(d["mouth"][2] - d["mouth"][0]) * 1.8, d["w"] * .35); mh = d["h"] * .32
    x0, y0 = int(mx - mw / 2), int(my - mh * .45); x1, y1 = int(mx + mw / 2), int(my + mh * .55)
    H, W = gray.shape
    if x1 - x0 < 4 or y1 - y0 < 4 or x0 < 0 or y0 < 0 or x1 > W or y1 > H: return None
    p = cv2.resize(gray[y0:y1, x0:x1], (32, 20), interpolation=cv2.INTER_AREA).astype(np.float32)
    return (p - p.mean()) / (p.std() + 6)


def track_faces(dets_per_frame):
    tracks = []   # each: dict(items={fi: det})
    for fi, dets in enumerate(dets_per_frame):
        used = set()
        for d in sorted(dets, key=lambda d: -d["w"]):
            cx, cy = d["x"] + d["w"] / 2, d["y"] + d["h"] / 2; best, bd = None, 1e9
            for k, t in enumerate(tracks):
                if k in used: continue
                lf = max(t["items"]); ld = t["items"][lf]
                if fi - lf > AN_FPS * 1.0: continue
                dist = math.hypot(cx - ld["x"] - ld["w"] / 2, cy - ld["y"] - ld["h"] / 2)
                if dist < .7 * max(ld["w"], d["w"]) + 25 and 0.5 < d["w"] / ld["w"] < 2.0 and dist < bd: best, bd = k, dist
            if best is None: tracks.append(dict(items={fi: d})); used.add(len(tracks) - 1)
            else: tracks[best]["items"][fi] = d; used.add(best)
    return tracks


_REF = {}
def ref_feature(path, det):
    """SFace embedding of the largest face in a character reference image."""
    if path in _REF: return _REF[path]
    im = cv2.imread(str(path)); r = None
    if im is not None and det.sf is not None:
        h = int(round(AN_W * im.shape[0] / im.shape[1] / 2) * 2); im = cv2.resize(im, (AN_W, h))
        det.yn.setInputSize((AN_W, h)); _, rr = det.yn.detect(im); det.yn.setInputSize((AN_W, det.an_h))
        if rr is not None and len(rr): r = det.sf.feature(det.sf.alignCrop(im, max(rr, key=lambda x: x[2])))
    _REF[path] = r; return r


def ease(u): u = np.clip(u, 0, 1); return u * u * (3 - 2 * u)


def gauss_smooth(x, sigma):
    if sigma <= 0 or len(x) < 3: return x.copy()
    r = int(3 * sigma) + 1; k = np.exp(-0.5 * (np.arange(-r, r + 1) / sigma) ** 2); k /= k.sum()
    return np.convolve(np.pad(x, r, mode="edge"), k, mode="valid")


def analyze_segment(seg, det, an_h):
    """returns dict(times, center (fraction of source width, per sample), faces per sample, info)"""
    W0, H0, _, D0 = probe(seg["path"]); dur = seg.get("dur") or (D0 - seg.get("ss", 0))
    an_w = AN_W; an_h = int(round(an_w * H0 / W0 / 2) * 2)
    cw = an_h * 9 / 16                    # crop width at analysis scale
    dets, grays, sal, cols = [], [], [], []
    for f in frames(seg["path"], seg.get("ss", 0), dur, an_w, an_h, AN_FPS):
        g = cv2.cvtColor(f, cv2.COLOR_BGR2GRAY); grays.append(g); cols.append(f)
        ds = [d for d in det(f) if d["score"] >= .6 and d["w"] >= an_w * .03]
        if ds:
            mw = max(d["w"] for d in ds); ds = [d for d in ds if d["w"] >= .42 * mw]   # drop background crowd
        dets.append(ds)
    n = len(dets); t = np.arange(n) / AN_FPS
    tracks = [tr for tr in track_faces(dets) if len(tr["items"]) >= max(2, .2 * n)]
    # mouth activity per track
    sw = seg.get("speech") or []
    insp = np.zeros(n, bool)
    for a, b in sw: insp[(t >= a) & (t <= b)] = True
    for tr in tracks:
        act_in, act_out, prev = [], [], None
        for fi in range(n):
            d = tr["items"].get(fi)
            p = mouth_patch(grays[fi], d) if d else None
            if p is not None and prev is not None and prev[0] == fi - 1:
                a_ = float(np.abs(p - prev[1]).mean()); (act_in if insp[fi] else act_out).append(a_)
            prev = (fi, p) if p is not None else None
        tr["act_in"] = float(np.mean(act_in)) if act_in else 0.0
        tr["act_out"] = float(np.mean(act_out)) if act_out else 0.0
        tr["size"] = float(np.median([d["w"] for d in tr["items"].values()]))
        tr["presence"] = len(tr["items"]) / n
        tr["cx"] = float(np.median([d["x"] + d["w"] / 2 for d in tr["items"].values()]))
    primary = None; speaker_conf = 0.0; id_pick = None
    cast = seg.get("cast_refs") or {}; who = seg.get("speaker")
    if who in cast and len(tracks) > 1 and sw and det.sf is not None:
        names = [k for k in cast if ref_feature(cast[k], det) is not None]
        for tr in tracks:
            fs = []
            for fi in list(tr["items"])[::max(1, len(tr["items"]) // 8)]:
                d = tr["items"][fi]
                try: fs.append(det.sf.feature(det.sf.alignCrop(cols[fi], d["raw"])))
                except Exception: pass
            tr["sim"] = {k: float(np.mean([det.sf.match(f, ref_feature(cast[k], det), cv2.FaceRecognizerSF_FR_COSINE) for f in fs])) if fs else 0.0 for k in names}
    # speaker vote: identity (who vs other cast, per track) + mouth activity in speech + size prior
    cand = [tr for tr in tracks if tr["presence"] >= .35] or tracks
    if len(cand) > 1 and sw:
        acts = np.array([tr["act_in"] for tr in cand]); sizes = np.array([tr["size"] for tr in cand])
        z_m = np.clip((acts - acts.mean()) / (.1 * acts.mean() + 1e-6), -2, 2)
        rel = np.zeros(len(cand))
        if all("sim" in tr and who in tr["sim"] and len(tr["sim"]) > 1 for tr in cand):
            rel = np.array([tr["sim"][who] - max(v for k, v in tr["sim"].items() if k != who) for tr in cand])
        z_i = np.clip((rel - rel.mean()) / .05, -2, 2)
        vote = z_i + z_m + .8 * np.log(sizes / sizes.mean())
        for tr, v in zip(cand, vote): tr["vote"] = float(v)
        o = np.argsort(-vote); id_pick = cand[o[0]]; speaker_conf = float(vote[o[0]] - vote[o[1]])
    if id_pick is not None:
        primary = id_pick                          # chosen by the speaker vote
    elif tracks and sw and insp.any():
        sc = sorted(tracks, key=lambda tr: -(tr["act_in"] * (0.6 + 0.4 * tr["presence"])))
        primary = sc[0]
        if len(sc) > 1: speaker_conf = sc[0]["act_in"] / (sc[1]["act_in"] + 1e-6)
        else: speaker_conf = 9.0
        if len(sc) > 1 and speaker_conf < 1.15:      # ambiguous mouths -> bigger / more central face
            primary = max(tracks, key=lambda tr: tr["size"] * tr["presence"])
    elif tracks:
        primary = max(tracks, key=lambda tr: tr["size"] * tr["presence"])
    # per-sample desired centre
    want = np.full(n, np.nan); lo_req = np.full(n, np.nan); hi_req = np.full(n, np.nan)
    for fi in range(n):
        boxes = [tr["items"][fi] for tr in tracks if fi in tr["items"]]
        if not boxes: continue
        mar = lambda d: (.12 if d["w"] < .6 * cw else .04) * d["w"]
        u0 = min(d["x"] - mar(d) for d in boxes); u1 = max(d["x"] + d["w"] + mar(d) for d in boxes)
        pd = primary["items"].get(fi) if primary else None
        if pd is None:                      # primary not seen here: interpolate from neighbours
            if primary is None and u1 - u0 <= cw: want[fi] = (u0 + u1) / 2
            continue
        p0, p1 = pd["x"] - mar(pd), pd["x"] + pd["w"] + mar(pd)
        lo_c, hi_c = p1 - cw / 2, p0 + cw / 2          # centre range that keeps the primary face whole
        if lo_c > hi_c: lo_c = hi_c = (p0 + p1) / 2   # face wider than window: centre it
        if u1 - u0 <= cw: c = (u0 + u1) / 2
        else:
            # push toward the other faces (the side with more face area) as far as the primary allows
            others = [d for d in boxes if d is not pd]
            oc = np.average([d["x"] + d["w"] / 2 for d in others], weights=[d["w"] for d in others]) if others else (p0 + p1) / 2
            c = (p0 + p1) / 2 + 0.5 * (oc - (p0 + p1) / 2)
        want[fi] = float(np.clip(c, lo_c, hi_c)); lo_req[fi], hi_req[fi] = lo_c, hi_c
    mode = "faces"
    if np.isnan(want).all():
        mode = "saliency"
        try:
            s_ = cv2.saliency.StaticSaliencySpectralResidual_create(); cs = []
            for g in grays[::3]:
                ok, m = s_.computeSaliency(cv2.resize(g, (240, int(240 * an_h / an_w))))
                col = m.mean(axis=0) ** 2; cs.append(float((col * np.arange(len(col))).sum() / (col.sum() + 1e-9)) * an_w / len(col))
            c = .5 * float(np.median(cs)) + .5 * an_w / 2
        except Exception: c, mode = an_w / 2, "center"
        want[:] = c
    else:
        ok = ~np.isnan(want); want = np.interp(np.arange(n), np.flatnonzero(ok), want[ok])
    lo_c, hi_c = cw / 2, an_w - cw / 2
    want = np.clip(want, lo_c, hi_c)
    # ---- path: static unless needed, else eased pan ----
    wm = np.array([np.median(want[max(0, i - 3):i + 4]) for i in range(n)])
    path_kind = "static"
    # static candidate that satisfies the most primary constraints
    okr = ~np.isnan(lo_req)
    if okr.any():
        L, H_ = np.nanmax(lo_req), np.nanmin(hi_req)
        if L <= H_: static = float(np.clip(np.median(wm), L, H_))
        elif (L - H_) / 2 <= .035 * an_w: static = float((L + H_) / 2)     # tiny violation: a still frame beats a drift
        else: static = None
    else:
        static = float(np.median(wm)) if np.ptp(wm) < .05 * an_w else None
    if static is not None and np.ptp(wm) < .16 * an_w:
        if okr.any() and primary is not None and len(tracks) > 1:
            L, H_ = np.nanmax(lo_req), np.nanmin(hi_req)
            cands = np.linspace(L, H_, 41) if L < H_ else np.array([static])
            others = [tr for tr in tracks if tr is not primary]
            def cost(c):
                x0, x1 = c - cw / 2, c + cw / 2; k = 0.0
                for tr in others:
                    bx = np.median([d["x"] for d in tr["items"].values()]); bw = tr["size"]
                    vis = max(0, min(x1, bx + bw) - max(x0, bx)) / bw; k += min(vis, 1 - vis) * tr["presence"]
                return k + .15 * abs(c - static) / cw
            static = float(min(cands, key=cost))
        path = np.full(n, np.clip(static, lo_c, hi_c))
    else:
        q = max(1, n // 4); s0, e0 = float(np.median(wm[:q])), float(np.median(wm[-q:]))
        lin = s0 + (e0 - s0) * ease(np.linspace(0, 1, n))
        viol = np.nanmax(np.r_[0, (lo_req - lin)[okr], (lin - hi_req)[okr]]) if okr.any() else np.abs(lin - wm).max()
        if viol <= .02 * an_w: path, path_kind = lin, "ease"
        else:
            path = gauss_smooth(wm, AN_FPS * .7); path_kind = "smooth"
            vmax = .10 * an_w / AN_FPS                        # <= 10% of frame width per second
            for i in range(1, n): path[i] = path[i - 1] + np.clip(path[i] - path[i - 1], -vmax, vmax)
            path = gauss_smooth(path, AN_FPS * .35)
        path = np.clip(path, lo_c, hi_c)
    # how well is the primary kept?
    cut = []
    if primary:
        for fi, d in primary["items"].items():
            x0 = path[fi] - cw / 2; x1 = path[fi] + cw / 2
            vis = max(0, min(x1, d["x"] + d["w"]) - max(x0, d["x"])) / d["w"]; cut.append(vis)
    faces_out = []
    for fi in range(n):
        faces_out.append([[ (d["x"]) / an_w, d["y"] / an_h, d["w"] / an_w, d["h"] / an_h, 1 if (primary and primary["items"].get(fi) is d) else 0]
                          for tr in tracks for k_, d in tr["items"].items() if k_ == fi])
    info = dict(id=seg.get("id"), mode=mode, by_identity=id_pick is not None, path=path_kind, tracks=len(tracks), speaker_conf=round(speaker_conf, 2),
                primary_cx=round(primary["cx"] / an_w, 3) if primary else None,
                primary_min_visible=round(min(cut), 2) if cut else None,
                pan_px_out=round(float(np.ptp(path)) / an_h * 1920, 1),
                tracks_detail=[dict(cx=round(tr["cx"] / an_w, 3), size=round(tr["size"] / an_w, 3), presence=round(tr["presence"], 2),
                                    act_in=round(tr["act_in"], 3), act_out=round(tr["act_out"], 3), sim={k: round(v, 2) for k, v in tr.get("sim", {}).items()}, vote=round(tr.get("vote", 0), 2)) for tr in tracks])
    return dict(t=t.tolist(), c=(path / an_w).tolist(), cw=cw / an_w, faces=faces_out, info=info)


def render_segment(seg, tr, out, W, H, fps, sharpen=True):
    W0, H0, _, D0 = probe(seg["path"]); dur = seg.get("dur") or (D0 - seg.get("ss", 0))
    s = H / H0; cwp = W / s                                   # crop width in source px
    tt = np.array(tr["t"]); cc = np.array(tr["c"]) * W0
    enc = sp.Popen(["ffmpeg", "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "bgr24", "-s", f"{W}x{H}", "-r", str(fps), "-i", "-",
                    "-vf", ("unsharp=5:5:0.45:5:5:0," if sharpen else "") + "format=yuv420p", "-c:v", "libx264", "-preset", "medium", "-crf", "15", str(out)],
                   stdin=sp.PIPE)
    k = 0
    for f in frames(seg["path"], seg.get("ss", 0), dur, W0, H0, fps):
        t = k / fps; c = float(np.interp(t, tt, cc)); x0 = min(max(c - cwp / 2, 0), W0 - cwp)
        M = np.float32([[s, 0, -x0 * s], [0, s, 0]])
        o = cv2.warpAffine(f, M, (W, H), flags=cv2.INTER_LANCZOS4, borderMode=cv2.BORDER_REFLECT)
        enc.stdin.write(o.tobytes()); k += 1
    enc.stdin.close(); enc.wait()
    return k


def relayout_ass(ass_in, ass_out, segs, tracks, W=1080, H=1920, bottom_mv=380, top_mv=250, fs_lines=2):
    """move a line to the top safe area when its bottom slot would cover a face."""
    txt = Path(ass_in).read_text(encoding="utf-8").splitlines(); out = []; moved = []
    def tsec(s): h, m, x = s.split(":"); return int(h) * 3600 + int(m) * 60 + float(x)
    fsz = 56
    for l in txt:
        if l.startswith("Style: Default"): fsz = int(l.split(",")[2])
    zh = fsz * 1.25 * fs_lines + 20
    zb = (H - bottom_mv - zh, H - bottom_mv + 10); zt = (top_mv - 10, top_mv + zh)
    for l in txt:
        if not l.startswith("Dialogue:"): out.append(l); continue
        p = l.split(",", 9); a, b = tsec(p[1]), tsec(p[2]); ov_b = ov_t = 0.0
        for sg, tr in zip(segs, tracks):
            for ti, fc in zip(tr["t"], tr["faces"]):
                T = sg["at"] + ti
                if not (a <= T <= b): continue
                c = np.interp(ti, tr["t"], tr["c"]); x0n = c - tr["cw"] / 2
                for (fx, fy, fw, fh, prim) in fc:
                    X0 = (fx - x0n) / tr["cw"] * W; X1 = (fx + fw - x0n) / tr["cw"] * W
                    if X1 < 60 or X0 > W - 60: continue
                    Y0 = fy * H; Y1 = (fy + fh * 1.12) * H; wgt = 2 if prim else 1
                    ov_b += wgt * max(0, min(Y1, zb[1]) - max(Y0, zb[0])); ov_t += wgt * max(0, min(Y1, zt[1]) - max(Y0, zt[0]))
        if ov_b > 0 and ov_t < ov_b * .5:
            p[9] = "{\\an8}" + p[9]; p[7] = str(top_mv); moved.append((p[1], p[9][5:]))
        else: p[7] = str(bottom_mv)
        out.append(",".join(p))
    Path(ass_out).write_text("\n".join(out) + "\n", encoding="utf-8")
    return moved


def debug_sheet(segs, tracks, out, per=3):
    tiles = []
    for sg, tr in zip(segs, tracks):
        W0, H0, _, D0 = probe(sg["path"]); dur = sg.get("dur") or D0; an_h = int(round(AN_W * H0 / W0 / 2) * 2); row = []
        for u in np.linspace(.15, .85, per):
            t = dur * u; g_ = frames(sg["path"], sg.get("ss", 0) + t, 0.2, AN_W, an_h); f = next(g_, None); g_.close()
            if f is None: continue
            f = f.copy(); c = np.interp(t, tr["t"], tr["c"]) * AN_W; cw = tr["cw"] * AN_W
            fi = int(np.argmin(np.abs(np.array(tr["t"]) - t)))
            for (fx, fy, fw, fh, prim) in tr["faces"][fi]:
                cv2.rectangle(f, (int(fx * AN_W), int(fy * an_h)), (int((fx + fw) * AN_W), int((fy + fh) * an_h)), (0, 255, 0) if prim else (0, 200, 255), 2)
            dark = f.copy(); dark[:, :max(0, int(c - cw / 2))] //= 3; dark[:, int(c + cw / 2):] //= 3
            cv2.rectangle(dark, (int(c - cw / 2), 0), (int(c + cw / 2), an_h - 1), (255, 255, 255), 2)
            cv2.putText(dark, f"{sg.get('id')} t={t:.1f} {tr['info']['path']}", (8, 28), cv2.FONT_HERSHEY_SIMPLEX, .8, (255, 255, 255), 2)
            row.append(cv2.resize(dark, (480, int(480 * an_h / AN_W))))
        while len(row) < per: row.append(np.zeros_like(row[0]))
        tiles.append(np.hstack(row))
    cols = 2; rows = [np.hstack(tiles[i:i + cols] + [np.zeros_like(tiles[0])] * (cols - len(tiles[i:i + cols]))) for i in range(0, len(tiles), cols)]
    cv2.imwrite(str(out), np.vstack(rows))


def main():
    ap = argparse.ArgumentParser(); ap.add_argument("plan", nargs="?"); ap.add_argument("--single"); ap.add_argument("--cuts")
    ap.add_argument("--out"); ap.add_argument("--ass"); ap.add_argument("--fontsdir"); ap.add_argument("--analyze-only", action="store_true")
    ap.add_argument("--reuse-track", action="store_true", help="reuse track_json if present (skip analysis)")
    a = ap.parse_args()
    if a.plan: P = json.load(open(a.plan))
    else:
        _, _, fps, D = probe(a.single); cuts = [float(x) for x in a.cuts.split(",")] + [D]
        P = dict(fps=round(fps), out=a.out, segments=[dict(id=f"S{i+1:02d}", path=a.single, ss=cuts[i], dur=cuts[i + 1] - cuts[i], at=cuts[i], xfade=0)
                                                       for i in range(len(cuts) - 1) if cuts[i + 1] - cuts[i] > .05])
    if a.out: P["out"] = a.out
    if a.ass: P["ass"] = a.ass
    if a.fontsdir: P["fontsdir"] = a.fontsdir
    W, H, fps = P.get("W", 1080), P.get("H", 1920), P.get("fps", 24)
    segs = P["segments"]; out = Path(P["out"]); tj = Path(P.get("track_json") or out.with_suffix(".track.json"))
    if a.reuse_track and tj.exists(): tracks = json.load(open(tj))["tracks"]
    else:
        W0, H0, _, _ = probe(segs[0]["path"]); det = Detector(AN_W, int(round(AN_W * H0 / W0 / 2) * 2)); tracks = []
        for sg in segs:
            tr = analyze_segment(sg, det, None); tracks.append(tr)
            i = tr["info"]; log(sg.get("id"), i["mode"], i["path"], "tracks", i["tracks"], "spk_conf", i["speaker_conf"], "primary_vis", i["primary_min_visible"], "pan", i["pan_px_out"])
        json.dump(dict(tracks=tracks), open(tj, "w"))
    if P.get("debug_sheet"): debug_sheet(segs, tracks, P["debug_sheet"])
    if a.analyze_only: return
    with tempfile.TemporaryDirectory(prefix="rf916_", dir=str(out.parent)) as td:
        parts = []
        for sg, tr in zip(segs, tracks):
            o = Path(td) / f"{sg.get('id','seg')}_{len(parts):03d}.mp4"; k = render_segment(sg, tr, o, W, H, fps); parts.append(o)
        cmd = ["ffmpeg", "-v", "error", "-y"]; [cmd.extend(["-i", str(p)]) for p in parts]
        fc = []; last = "0:v"
        for k in range(1, len(parts)):
            xf = segs[k - 1].get("xfade", 0)
            if xf and xf > 0: fc.append(f"[{last}][{k}:v]xfade=transition=fade:duration={xf}:offset={segs[k]['at']:.3f}[x{k}]")
            else: fc.append(f"[{last}]trim=end={segs[k]['at']:.4f},setpts=PTS-STARTPTS[p{k}];[p{k}][{k}:v]concat=n=2:v=1:a=0[x{k}]")
            last = f"x{k}"
        post = []
        if P.get("ass"):
            lay = out.with_suffix(".ass"); moved = relayout_ass(P["ass"], lay, segs, tracks, W, H, P.get("sub_bottom_mv", 380), P.get("sub_top_mv", 250))
            log("subs moved to top:", len(moved), moved)
            post.append(f"ass={lay}" + (f":fontsdir={P['fontsdir']}" if P.get("fontsdir") else ""))
        if len(parts) == 1: fc = [f"[0:v]null[x0]"]; last = "x0"
        fc.append(f"[{last}]" + ",".join(["setsar=1", "format=yuv420p"] + post) + "[v]")
        nf = ["-frames:v", str(P["frames"])] if P.get("frames") else []    # pin length to the 16:9 body
        sp.run(cmd + ["-filter_complex", ";".join(fc), "-map", "[v]", "-r", str(fps), *nf, "-c:v", "libx264", "-preset", "medium", "-crf", "18",
                      "-pix_fmt", "yuv420p", "-an", str(out)], check=True)
    log("wrote", out)


if __name__ == "__main__":
    main()
