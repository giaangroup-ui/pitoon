#!/usr/bin/env python3
"""ASR tiếng Việt cục bộ 0đ cho QC Cổng 1 — faster-whisper (MIT), CPU int8.

    python3 tools/pilot/local_asr.py <audio|video> [--model small] [--prompt "Thảo My, Thảo Nguyên"]

stdout: {"text": "...", "language": "vi", "model": "small", "license": "mit", ...}
Trọng số model tải về cache hệ thống (~/.cache/huggingface) — KHÔNG lưu vào repo.
Biến môi trường: PITOON_ASR_MODEL (mặc định "small"), PITOON_ASR_THREADS (mặc định 1 — int8 đa luồng không tất định).
"""
import argparse
import json
import os
import sys
import time


def load_audio_16k(path):
    """Giải mã bằng ffmpeg CLI → float32 mono 16 kHz (tránh phụ thuộc phiên bản PyAV)."""
    import subprocess
    import numpy as np
    out = subprocess.run(["ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error", "-i", path, "-vn", "-ac", "1", "-ar", "16000",
                          "-f", "s16le", "-acodec", "pcm_s16le", "-"], capture_output=True, check=True).stdout
    return np.frombuffer(out, np.int16).astype(np.float32) / 32768.0


def main(argv=None):
    ap = argparse.ArgumentParser(description="faster-whisper ASR tiếng Việt (CPU int8)")
    ap.add_argument("file")
    ap.add_argument("--model", default=os.environ.get("PITOON_ASR_MODEL", "small"))
    ap.add_argument("--language", default="vi")
    ap.add_argument("--prompt", default=None, help="initial_prompt: tên riêng cần nhận đúng")
    ap.add_argument("--beam-size", type=int, default=5)
    a = ap.parse_args(argv)
    if not os.path.isfile(a.file):
        print(json.dumps({"error": f"không thấy file: {a.file}"}, ensure_ascii=False))
        return 2
    try:
        from faster_whisper import WhisperModel
    except ImportError:
        print(json.dumps({"error": "chưa cài faster-whisper (pip install faster-whisper)"}, ensure_ascii=False))
        return 3
    t0 = time.time()
    # int8 đa luồng trên CPU cho kết quả KHÔNG lặp lại (đo thực tế: 3 bản khác nhau / 3 lần chạy) → mặc định 1 luồng:
    # tất định, ~0,3× thời lượng audio với model small. Muốn nhanh hơn: PITOON_ASR_THREADS=n (chấp nhận dao động nhẹ).
    threads = int(os.environ.get("PITOON_ASR_THREADS", "1"))
    model = WhisperModel(a.model, device="cpu", compute_type="int8", cpu_threads=threads)
    audio = load_audio_16k(a.file)
    segs, info = model.transcribe(audio, language=a.language, beam_size=a.beam_size, vad_filter=True,
                                  initial_prompt=a.prompt, condition_on_previous_text=False,
                                  temperature=0.0)  # tắt fallback lấy mẫu ngẫu nhiên → kết quả ổn định, lặp lại được
    segs = list(segs)
    text = " ".join(s.text.strip() for s in segs).strip()
    print(json.dumps({
        "text": text, "language": info.language, "model": a.model, "license": "mit",
        "engine": "faster-whisper", "compute_type": "int8", "cpu_threads": threads, "duration_s": round(info.duration, 2),
        "elapsed_s": round(time.time() - t0, 2),
        "segments": [{"start": round(s.start, 2), "end": round(s.end, 2), "text": s.text.strip()} for s in segs],
    }, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
