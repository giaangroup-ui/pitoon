# PiToon – pipeline miễn phí (chạy trên máy)
1. Ảnh nhân vật / khung hình đầu: GenerateImage (prompt có mô tả KHAN – khăn xếp cứng, hình trụ thấp, nếp xếp song song, đỉnh phẳng, KHÔNG phải turban).
2. Clip: GenerateVideo (image-to-video, 15s, 720p). Trong prompt ghi rõ thời điểm nhân vật nói và câu thoại, ví dụ "0-4s: cậu bé nói với miệng cử động rõ: '...' rồi ngậm miệng".
3. `python3 tools/pitoon_pipeline.py scene.json` (cần ffmpeg, numpy):
   - giọng: `native` (giọng khớp môi của clip) hoặc `file` (file giọng sạch do app tạo qua `providers/`, kèm `model` để License Gate kiểm tra). **edge-tts, piper vais1000, kéo pitch/formant đã bị cấm** (Bản chốt Pi Biên Tập 24/11/2026);
   - tự dò đoạn miệng nói trong âm thanh gốc của clip (trong khung `win`), co giãn câu thoại (giữ cao độ) cho khớp miệng;
   - giữ tiếng động gốc (nước bắn, chó sủa), tắt tiếng nói gốc; nhạc nền chỉ từ `music_file` CC0/royalty-free (không có thì không nhạc), tự hạ nhạc khi có thoại; chuẩn hoá âm lượng −14 LUFS, đỉnh ≤ −1 dBTP (`providers/registry.json`).
Ví dụ: tools/scene_mau.json → /workspace/ref/pitoon_free/canh_mau_v2.mp4

## v3 (scene.json có lớp âm thanh)
- `lines[].src`: `native` (giữ giọng nói khớp môi của clip) hoặc `file` (+ `file`, `model` — file giọng sạch từ lớp providers/ của app). `edge`/`piper` bị License Gate chặn.
- `sfx`: [{t, name, gain, len}] – file trong tools/sfx hoặc tiếng tổng hợp (whoosh, boing, slide_down/up, pop, thud, twinkle, zip).
- `ambience`: birds / wind / wind_synth / rain_synth, có from/to.
- `music_file`: đường dẫn nhạc CC0/royalty-free (ghi nguồn). Nhạc synth `mood` cũ đã tắt cho sản phẩm.
- Prompt GenerateVideo nên ghi: squash-and-stretch, anticipation/overshoot, máy quay whip-pan/push-in, mốc thời gian từng hành động và câu thoại trong ngoặc kép.
Ví dụ: tools/scene_mau_v3.json → /workspace/ref/pitoon_free/canh_mau_v3.mp4

## v4 – An toàn cho trẻ em
- Đọc `tools/HUONG_DAN_NOI_DUNG.md` trước khi viết kịch bản.
- scene.json có thêm `title`, `lesson`, `look`, `beats` [{from,to,action}].
- `python3 tools/pitoon_pipeline.py scene.json --prompt` → in prompt GenerateVideo (tự gắn luật an toàn + câu thoại theo mốc thời gian).
- Pipeline tự chạy `tools/safety_check.py`; có hành động nguy hiểm / thiếu bài học / câu thoại > 12 từ → dừng (trừ khi `--force`).
Ví dụ: tools/scene_mau_v4.json → /workspace/ref/pitoon_free/canh_mau_v4.mp4

## v5 – Đồng bộ nhân vật & bối cảnh (bible)
- `tools/bible/`: model sheet Tí, Cún, plate bối cảnh sân làng + `bible.json` (mô tả khoá cho từng nhân vật/đạo cụ/bối cảnh, style, palette).
- scene.json `shots[]`: {id, from, to, set, chars, action, key_pose, continuity:{start:{prop:holder}, end:{...}}}.
- `python3 tools/pitoon_pipeline.py scene.json --plan` → danh sách lệnh GenerateImage (keyframe shot 1 từ ảnh bible) và GenerateVideo cho từng shot: luôn kèm 3 ảnh tham chiếu + mô tả khoá + trạng thái đầu/cuối + luật một-đạo-cụ (ai đội khăn thì người kia đầu trần) + luật an toàn.
- Shot sau bắt đầu từ khung CUỐI của shot trước: `python3 tools/continuity.py x --lastframe shot_s1.mp4 last_s1.png`.
- Pipeline tự kiểm tra: end của shot i phải bằng start của shot i+1; nhân vật/bối cảnh/đạo cụ phải có trong bible. Nếu chưa có film.mp4 thì tự ghép shot_*.mp4.
Ví dụ: tools/scene_mau_v5.json → /workspace/ref/pitoon_free/canh_mau_v5.mp4

## Studio (v6)
Quy trình nhà sản xuất: xem tools/studio/README.md. QC: `python3 tools/studio/qc.py scene.json film.mp4 --report qc.md`.
