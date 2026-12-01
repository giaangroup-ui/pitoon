#!/usr/bin/env python3
"""E2E (Chrome headless) — app chạy được ở chế độ Bản nháp KHI CHƯA CÓ Cloudflare Worker.

0đ, không gọi API thật: Gemini & Hugging Face Space được giả lập bằng page.route() (chỉ trong test).
Kiểm: 0 lỗi JS; thiếu key báo rõ tiếng Việt; ảnh qua HF Space (queue/join + SSE + upload ảnh tham chiếu);
lỗi quota ZeroGPU báo rõ; giọng Gemini + nạp giọng; dựng 16:9 và 9:16 phủ kín (ffmpeg.wasm thật) có nhãn BẢN NHÁP;
khung dọc tự canh theo nhân vật; Cài đặt có bảng "mỗi khâu chạy bằng gì"; thongke/xuongphim/intro tải 0 lỗi; service worker.
Chạy: python3 tests/app_free_e2e.py   (BASE_URL=https://giaangroup-ui.github.io/pitoon/ để chỉ chạy smoke bản live)
"""
from __future__ import annotations

import base64, io, json, os, struct, subprocess, sys, tempfile, math
from pathlib import Path
from playwright.sync_api import sync_playwright

sys.path.insert(0, str(Path(__file__).resolve().parent))
from work_import_e2e import start_server  # server tĩnh phục vụ repo dưới /pitoon/

ROOT = Path(__file__).resolve().parents[1]
FAKE_GEMINI = "AIza_TEST_ONLY_not_a_real_key_000000"
OUT = Path(tempfile.mkdtemp(prefix="pitoon_e2e_"))
CHROME = os.environ.get("CHROME") or next((c for c in ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"] if os.path.exists(c)), None)
LAUNCH = {"headless": True, **({"executable_path": CHROME} if CHROME else {})}


def fixture_png(subject_x=0.72, w=1280, h=720) -> bytes:
    """Nền gradient mờ + 'nhân vật' nhiều chi tiết, đặt lệch phải (để thử tự canh khung dọc)."""
    from PIL import Image, ImageDraw, ImageFilter
    im = Image.new("RGB", (w, h))
    px = im.load()
    for y in range(h):
        for x in range(w):
            px[x, y] = (150 + int(60 * y / h), 200, 235 - int(40 * x / w))
    im = im.filter(ImageFilter.GaussianBlur(8))
    d = ImageDraw.Draw(im)
    cx, cy = int(subject_x * w), int(h * 0.55)
    d.ellipse([cx - 120, cy - 200, cx + 120, cy + 200], fill=(90, 200, 90), outline=(20, 60, 20), width=8)
    for k in range(12):
        d.line([cx - 110, cy - 180 + k * 30, cx + 110, cy - 170 + k * 30], fill=(250, 220, 60) if k % 2 else (200, 40, 40), width=6)
    d.ellipse([cx - 60, cy - 120, cx - 20, cy - 80], fill="white", outline="black", width=5)
    d.ellipse([cx + 20, cy - 120, cx + 60, cy - 80], fill="white", outline="black", width=5)
    b = io.BytesIO(); im.save(b, "PNG"); return b.getvalue()


def pcm(seconds=1.2, sr=24000) -> bytes:
    n = int(seconds * sr)
    return b"".join(struct.pack("<h", int(8000 * math.sin(2 * math.pi * 220 * i / sr))) for i in range(n))


SCRIPT_JSON = {
    "title": "Bé Na và chú Ốc Sên", "moral": "Kiên nhẫn thì làm được việc khó.", "summary": "Bé Na giúp Ốc Sên về nhà.",
    "characters": [{"name": "Bé Na", "role": "bé gái", "look": "little girl, red dress", "voice": "child_girl"},
                   {"name": "Ốc Sên", "role": "bạn chậm", "look": "cute snail, green shell", "voice": "child_boy"}],
    "sets": [{"name": "Vườn rau", "look": "sunny vegetable garden"}],
    "shots": [{"set": "Vườn rau", "characters": ["Bé Na", "Ốc Sên"], "action": "Hai bạn chào nhau", "camera": "medium shot",
               "dialogue": [{"who": "Bé Na", "line": "Chào Ốc Sên!"}], "duration": 6},
              {"set": "Vườn rau", "characters": ["Ốc Sên"], "action": "Ốc Sên cười", "camera": "close-up",
               "dialogue": [{"who": "Ốc Sên", "line": "Mình về nhà chậm thôi."}], "duration": 6}],
}


class Mocks:
    def __init__(self):
        self.png = fixture_png()
        self.calls = []
        self.quota_once = False

    def cors(self, extra=None):
        h = {"access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "*"}
        h.update(extra or {})
        return h

    def hf(self, route, request):
        url = request.url
        self.calls.append(("hf", request.method, url.split("?")[0]))
        if request.method == "OPTIONS":
            return route.fulfill(status=200, headers=self.cors(), body="")
        if url.endswith("/config"):
            return route.fulfill(status=200, headers=self.cors({"content-type": "application/json"}),
                                 body=json.dumps({"dependencies": [{"id": 0, "api_name": "generate"}, {"id": 6, "api_name": "infer"}]}))
        if "/gradio_api/upload" in url:
            return route.fulfill(status=200, headers=self.cors({"content-type": "application/json"}), body=json.dumps(["/tmp/gradio/abc/ref.jpg"]))
        if "/gradio_api/queue/join" in url:
            body = json.loads(request.post_data or "{}")
            self.calls.append(("join", body.get("fn_index"), json.dumps(body.get("data"))))
            return route.fulfill(status=200, headers=self.cors({"content-type": "application/json"}), body=json.dumps({"event_id": "ev1"}))
        if "/gradio_api/queue/data" in url:
            if self.quota_once:
                self.quota_once = False
                out = {"msg": "process_completed", "event_id": "ev1", "success": False, "title": "ZeroGPU quota exceeded",
                       "output": {"error": "You have exceeded your ZeroGPU runs limit. Authenticate with a Hugging Face token for more quota"}}
            else:
                host = url.split("/gradio_api")[0]
                out = {"msg": "process_completed", "event_id": "ev1", "success": True,
                       "output": {"data": [[{"image": {"path": "/tmp/gradio/x/image.png", "url": host + "/gradio_api/file=/tmp/gradio/x/image.png", "meta": {"_type": "gradio.FileData"}}, "caption": None}], "42", 42]}}
            sse = 'data: {"msg":"estimation","event_id":"ev1","rank":0,"queue_size":1}\n\n' + "data: " + json.dumps(out) + "\n\n" + 'data: {"msg":"close_stream","event_id":null}\n\n'
            return route.fulfill(status=200, headers=self.cors({"content-type": "text/event-stream"}), body=sse)
        if "/gradio_api/file=" in url:
            return route.fulfill(status=200, headers=self.cors({"content-type": "image/png"}), body=self.png)
        return route.fulfill(status=404, headers=self.cors(), body="nf")

    def gemini(self, route, request):
        url = request.url
        if request.method == "OPTIONS":
            return route.fulfill(status=200, headers=self.cors(), body="")
        key = request.headers.get("x-goog-api-key")
        self.calls.append(("gemini", url.split("/models/")[-1].split(":")[0], bool(key)))
        if "/models?" in url or url.endswith("/models"):
            return route.fulfill(status=200, headers=self.cors({"content-type": "application/json"}), body=json.dumps({"models": [{"name": "models/gemini-2.5-flash"}]}))
        if "tts" in url:
            b = base64.b64encode(pcm()).decode()
            return route.fulfill(status=200, headers=self.cors({"content-type": "application/json"}),
                                 body=json.dumps({"candidates": [{"content": {"parts": [{"inlineData": {"mimeType": "audio/L16;codec=pcm;rate=24000", "data": b}}]}}]}))
        return route.fulfill(status=200, headers=self.cors({"content-type": "application/json"}),
                             body=json.dumps({"candidates": [{"content": {"parts": [{"text": json.dumps(SCRIPT_JSON, ensure_ascii=False)}]}}]}))


results = []


def check(name, cond, detail=""):
    results.append((name, bool(cond), detail))
    print(("PASS " if cond else "FAIL ") + name + (" — " + str(detail) if detail else ""), flush=True)


def wait_idle(page, timeout=240000):
    page.wait_for_function("() => !BUSY", timeout=timeout)


def log_text(page):
    return page.evaluate("() => document.getElementById('log').textContent")


def boot(page, base):
    page.add_init_script("try{sessionStorage.setItem('pt_intro_skip','1');localStorage.setItem('pt_res','854');localStorage.setItem('pt_lang','vi')}catch(e){}")
    page.goto(base, wait_until="domcontentloaded", timeout=60000)
    page.wait_for_function("() => window.PiToonProviders && window.PT_REG && typeof P==='object' && P", timeout=30000)
    page.evaluate("""() => { const b=document.getElementById('installBanner'); if(b) b.hidden=true;
      const i=document.getElementById('pt-intro'); if(i){i.style.display='none';i.setAttribute('hidden','')} }""")


def blob_to_file(page, key_expr, path):
    b64 = page.evaluate("""async (k) => { const b = await getB(eval(k)); const u8 = new Uint8Array(await b.arrayBuffer());
      let s=''; for (let i=0;i<u8.length;i+=0x8000) s+=String.fromCharCode.apply(null,u8.subarray(i,i+0x8000)); return btoa(s); }""", key_expr)
    Path(path).write_bytes(base64.b64decode(b64))
    return path


def probe(path):
    j = json.loads(subprocess.run(["ffprobe", "-v", "error", "-show_entries", "stream=codec_type,width,height:format=duration", "-of", "json", str(path)], capture_output=True, text=True).stdout)
    v = [s for s in j["streams"] if s["codec_type"] == "video"][0]
    return v["width"], v["height"], float(j["format"]["duration"]), [s["codec_type"] for s in j["streams"]]


def edge_black_ratio(path, t=1.0):
    """Tỷ lệ pixel gần đen ở 4 mép khung (viền đệm sẽ ~1.0)."""
    from PIL import Image
    jpg = str(path) + ".jpg"
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-ss", str(t), "-i", str(path), "-frames:v", "1", jpg], check=True)
    im = Image.open(jpg).convert("L"); w, h = im.size; px = im.load()
    edge = [px[x, y] for x in range(w) for y in (2, h - 3)] + [px[x, y] for y in range(h) for x in (2, w - 3)]
    return sum(1 for v in edge if v < 12) / len(edge), jpg


def run_local():
    httpd = start_server()
    host, port = httpd.server_address
    base = f"http://127.0.0.1:{port}/pitoon/"
    print("serving", base)
    m = Mocks()
    with sync_playwright() as pw:
        br = pw.chromium.launch(**LAUNCH, args=["--autoplay-policy=no-user-gesture-required"])
        ctx = br.new_context(viewport={"width": 1280, "height": 900}, locale="vi-VN", service_workers="block")
        ctx.route("**/*.hf.space/**", m.hf)
        ctx.route("https://generativelanguage.googleapis.com/**", m.gemini)
        page = ctx.new_page()
        errs = []
        page.on("pageerror", lambda e: errs.append("pageerror: " + str(e)))
        page.on("console", lambda msg: errs.append("console.error: " + msg.text) if msg.type == "error" and "favicon" not in msg.text and "fonts.g" not in msg.text and "Failed to load resource" not in msg.text else None)
        page.on("dialog", lambda d: d.accept())
        page.on("response", lambda r: errs.append(f"HTTP {r.status} {r.url}") if r.status >= 400 and "/version.json" not in r.url else None)
        page.set_default_timeout(60000)
        boot(page, base)

        check("Mặc định chế độ Bản nháp 0đ", page.locator("#modeB").inner_text().startswith("📝"))
        page.evaluate("go(0)")
        check("Kịch bản: báo thiếu GEMINI_API_KEY ngay trên tab", "Cần GEMINI_API_KEY" in page.inner_text("#main"))
        page.click("#bWrite"); wait_idle(page, 30000)
        lt = log_text(page)
        check("Viết kịch bản khi chưa có key → lỗi tiếng Việt rõ, không treo", "GEMINI_API_KEY" in lt and "Cài đặt" in lt, lt[:160])
        page.click("#main button:has-text('Thử truyện mẫu')")
        check("Truyện mẫu nạp được không cần key", page.evaluate("P.shots.length") == 6, page.evaluate("[P.shots.length, P.demo, document.getElementById('log').textContent]"))
        page.evaluate("openSet()")
        page.wait_for_selector("#stageTbl")
        tbl = page.inner_text("#stageTbl")
        check("Cài đặt: bảng 'mỗi khâu chạy bằng gì' — ảnh qua HF Space khi chưa có Worker", "HF Space" in tbl and "Cần Cloudflare Worker" in tbl and "ngay trong trình duyệt" in tbl, tbl.replace("\n", " | ")[:400])
        check("Cài đặt: không còn báo bản nháp bắt buộc Worker", "Thiếu địa chỉ Cloudflare Worker" not in page.inner_text("#setBody"))
        page.evaluate("setDlg.classList.remove('on')")
        page.evaluate("()=>{localStorage.setItem('pt_key_GEMINI_API_KEY', %s); P.idea='Bé Na giúp Ốc Sên'; save(); render()}" % json.dumps(FAKE_GEMINI))
        page.click("#bWrite"); wait_idle(page, 30000)
        check("Viết kịch bản qua Gemini (gọi thẳng, không Worker)", page.evaluate("P.script&&P.script.title") == SCRIPT_JSON["title"] and any(c[0] == "gemini" and c[1] == "gemini-2.5-flash" and c[2] for c in m.calls), log_text(page)[:150])
        page.evaluate("go(1)")
        check("Tab Nhân vật hiện nguồn ảnh Hugging Face", "HF Space" in page.inner_text("#main"))
        page.click("#main >> text=Tạo tất cả"); wait_idle(page)
        check("Ảnh nhân vật tạo qua HF Space (Z-Image, không cần Worker)", page.evaluate("P.chars.every(c=>c.img)") and any(c[0] == "join" and c[1] == 0 for c in m.calls), log_text(page)[:150])
        m.quota_once = True
        page.evaluate("go(2)"); page.click("#main >> text=Tạo tất cả"); wait_idle(page)
        lt = log_text(page)
        check("Hết quota ZeroGPU → báo tiếng Việt rõ (HF_TOKEN / tải ảnh / Worker)", "Hết lượt GPU miễn phí" in lt and "HF_TOKEN" in lt, lt[:200])
        page.click("#main >> text=Tạo tất cả"); wait_idle(page)
        check("Bối cảnh tạo được sau khi thử lại", page.evaluate("P.sets.every(s=>s.img)"))
        page.evaluate("go(3)"); page.click("#main >> text=Tạo tất cả"); wait_idle(page)
        joins = [c for c in m.calls if c[0] == "join" and c[1] == 6]
        check("Khung hình khóa mặt qua FLUX.2 klein 4B (upload ảnh tham chiếu)", page.evaluate("P.shots.every(s=>s.img)") and bool(joins) and "/tmp/gradio/abc/ref.jpg" in joins[-1][2] and any("/gradio_api/upload" in c[2] for c in m.calls if c[0] == "hf"), log_text(page)[:150])
        page.evaluate("go(4)")
        check("Video bản nháp: chuyển động 2.5D trong trình duyệt", "parallax 2.5D" in page.inner_text("#main"))
        page.click("#main >> text=Tạo tất cả"); wait_idle(page)
        page.evaluate("go(5)")
        page.click("#main >> text=🗣 AI đọc >> nth=0"); wait_idle(page, 60000)
        check("Giọng cảnh 1 qua Gemini TTS (gọi thẳng)", page.evaluate("!!P.shots[0].aud") and any(c[0] == "gemini" and "tts" in c[1] for c in m.calls), log_text(page)[:120])
        wav_path = OUT / "voice.wav"
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=300:duration=1.5", str(wav_path)], check=True)
        page.locator("#main input[type=file][accept='audio/*']").nth(2).set_input_files(str(wav_path))
        page.wait_for_function("() => !!P.shots[1].aud", timeout=20000)
        check("Nạp giọng cho cảnh 2 (0đ) — nguồn upload, phụ đề chia đều", page.evaluate("(P.sourceProfile||{})[P.shots[1].aud]") == "upload" and page.evaluate("P.shots[1].subs.length") == 1)
        page.evaluate("go(6)")
        check("Dựng phim: báo nhãn BẢN NHÁP", "BẢN NHÁP XEM TRƯỚC" in page.inner_text("#main"))
        page.click("#bAsm"); wait_idle(page, 600000)
        ok16 = page.evaluate("!!P.film")
        check("Dựng 16:9 bằng ffmpeg.wasm trong trình duyệt", ok16, page.inner_text("#asmSt"))
        if ok16:
            f16 = blob_to_file(page, "P.film", OUT / "film16.mp4"); w, h, d, kinds = probe(f16)
            br16, j16 = edge_black_ratio(f16)
            check("Phim 16:9: 854×480, có tiếng + phụ đề, mép không đệm đen", (w, h) == (854, 480) and "audio" in kinds and "subtitle" in kinds and br16 < 0.2, f"{w}x{h} {d:.1f}s {kinds} viền đen={br16:.2f} {j16}")
        page.click("#bAsmV"); wait_idle(page, 600000)
        okv = page.evaluate("!!P.filmV")
        check("Dựng 9:16 bằng ffmpeg.wasm", okv, page.inner_text("#asmSt"))
        if okv:
            fv = blob_to_file(page, "P.filmV", OUT / "film916.mp4"); w, h, d, kinds = probe(fv)
            brv, jv = edge_black_ratio(fv)
            check("Phim 9:16: 480×854 phủ kín (không viền/nền mờ)", (w, h) == (480, 854) and brv < 0.2, f"{w}x{h} {d:.1f}s viền đen={brv:.2f} {jv}")
        fx = page.evaluate("P.shots.map(s=>s.fx)")
        check("Khung dọc tự canh theo nhân vật (nhân vật ở ~72% chiều ngang)", all(x is not None and 0.6 <= x <= 0.8 for x in fx), fx)
        check("Thanh chỉnh khung dọc hiển thị", page.locator("#main input[type=range][aria-label^='Khung dọc']").count() == len(fx))
        for i in range(7):
            page.evaluate(f"go({i})")
        page.evaluate("openProj()"); page.wait_for_selector("#projDlg.on"); page.evaluate("projDlg.classList.remove('on')")
        check("0 lỗi JS trong toàn bộ luồng app (local)", not errs, errs[:5])
        for sub in ["thongke.html", "xuongphim.html", "intro.html"]:
            p2 = ctx.new_page(); e2 = []
            p2.on("pageerror", lambda e: e2.append(str(e)))
            r = p2.goto(base + sub, wait_until="load"); p2.wait_for_timeout(1500)
            check(f"{sub} tải được, 0 lỗi JS", r.ok and not e2, e2[:3]); p2.close()
        ctx2 = br.new_context(); p3 = ctx2.new_page()
        p3.add_init_script("try{sessionStorage.setItem('pt_intro_skip','1')}catch(e){}")
        p3.goto(base, wait_until="load")
        sw = p3.evaluate("async()=>{const r=await Promise.race([navigator.serviceWorker.ready,new Promise(ok=>setTimeout(()=>ok(null),15000))]);return r&&r.active&&r.active.scriptURL}")
        check("Service worker đăng ký & kích hoạt", bool(sw) and "sw.js" in sw, sw)
        ctx2.close(); br.close()
    httpd.shutdown()


def run_live(base):
    with sync_playwright() as pw:
        br = pw.chromium.launch(**LAUNCH)
        ctx = br.new_context(viewport={"width": 1280, "height": 900}, locale="vi-VN")
        page = ctx.new_page(); errs = []
        page.on("pageerror", lambda e: errs.append("pageerror: " + str(e)))
        page.on("console", lambda msg: errs.append("console.error: " + msg.text) if msg.type == "error" and "favicon" not in msg.text else None)
        page.on("dialog", lambda d: d.accept())
        page.add_init_script("try{sessionStorage.setItem('pt_intro_skip','1')}catch(e){}")
        r = page.goto(base, wait_until="load", timeout=60000)
        page.wait_for_function("() => window.PiToonProviders && window.PT_REG", timeout=30000)
        ver = page.evaluate("fetch('version.json?t='+Date.now(),{cache:'no-store'}).then(r=>r.json())")
        app_v = page.evaluate("window.APP_VERSION")
        check("Live: tải được", r.ok)
        check("Live: version.json khớp APP_VERSION", ver.get("v") == app_v, f"{ver} app={app_v}")
        check("Live: có lớp hfspace (bản mới)", page.evaluate("typeof PiToonProviders.resolveImageModel==='function' && PiToonProviders.resolveImageModel(PT_REG,'free-hybrid',{workerUrl:'',refCount:1}).route==='no_worker'"))
        page.evaluate("()=>{const i=document.getElementById('pt-intro');if(i){i.style.display='none'}}")
        page.evaluate("loadDemo()")
        for i in range(7):
            page.evaluate(f"go({i})"); page.wait_for_timeout(300)
        page.evaluate("openSet()"); page.wait_for_selector("#stageTbl", timeout=15000)
        sw = page.evaluate("async()=>{const r=await Promise.race([navigator.serviceWorker.ready,new Promise(ok=>setTimeout(()=>ok(null),20000))]);return r&&r.active&&r.active.scriptURL}")
        check("Live: service worker bản mới (sw.js?v=<phiên bản mới>)", bool(sw) and ("v=" + str(app_v)) in sw, sw)
        swsrc = page.evaluate("fetch('sw.js',{cache:'no-store'}).then(r=>r.text()).then(t=>(t.match(/REV=\"(r\\d+)\"/)||[])[1])")
        check("Live: sw.js REV=r4", swsrc == "r4", swsrc)
        check("Live: 0 lỗi JS", not errs, errs[:5])
        br.close()
    return ver


if __name__ == "__main__":
    live = os.environ.get("BASE_URL")
    if live: run_live(live)
    else: run_local()
    bad = [r for r in results if not r[1]]
    print(f"\n{len(results) - len(bad)}/{len(results)} PASS · artefacts: {OUT}")
    sys.exit(1 if bad else 0)
