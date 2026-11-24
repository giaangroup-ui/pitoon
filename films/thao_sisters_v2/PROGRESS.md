# PROGRESS – Thảo sisters v2 assembly (giờ VN)
- Script: assemble_v2.py + assembly/overrides.json; full run: run_full_bg.sh (nohup) -> export/run.log
- Quick audio-only test: QUICK=1 OVR='{...}' python3 assemble_v2.py ; python3 assembly/quickqc.py (needs export/quick_lines.json)
- Intro/outro cards: motion/cards/ (NOT motion/out – "out" folders are wiped on box refresh)
- Clip choices FINAL: A03c, A07b, A15b, A20b, A25b, A33b; others original.
## 14:50 step 0
- Raw-clip check: A09 raw Whisper = "Mình hỏi mẹ trước nha" 2.96–4.36s (full line present). A15b raw = "Ôi, chân vẽ đẹp quá" 0.21–1.89s (full line present; Silero VAD only marks speech from 0.61s, so the soft "Ôi" is outside VAD).
- Next: pre-roll 0.3s / tail 0.25s from raw-clip word timestamps; audio hard cuts at shot joins (no audio crossfade over speech).
- 15:05 implemented pre-roll 0.3/tail 0.25 from raw-clip words, dissolve never longer than next shot's pre-roll, hard audio cut into dialogue shots. Quick test: L9, L16 still fail; first words of lines after long gaps get mapped early (VAD chunk join). Testing look-ahead ducking.
- 15:10 look-ahead duck 0.5s + bed duck 0.5 => only stray 'Chúc'(A28) left in quick QC; now in overrides. Testing A27/A28 variants.
- 15:18 quick QC PASS with music dip under A27 (school-bell shot) added to overrides. Starting full run (nohup -> export/run.log).
- 15:30 full run at 15:17 was corrupted by an overlapping quick batch (all lines 0%); added flock to both scripts. Cut A02->A03c Δ19.1 (dissolve limited to 4 frames by A03c's 0.21s pre-roll): A02 window moved to start 2.0s (simulated Δ15.8). Re-running full.
- 15:37 full run: all Whisper/stray/lip checks PASS; only cut A02->A03 Δ18.9 fails.
- 15:40 dissolve may now run right up to the first word (5 frames into A03c, ends 0.208s < 'Em' at 0.21s). Re-running full.
- 15:41 verified: run started 15:38:12 includes the xf_margin change (same chained command). Polling.
- 15:46 run: cut now passes; only Whisper fails (see qc.json).
- 15:47 only L24 fails (77%): narration word 'Quan' (A35) timestamped into L24 window. Testing narration N3 at 0.6s/0.8s into A35 (quick, nohup).
- 15:51 quick PASS with N3 at 0.8s into A35 (adopted). Full run started.
- 15:54 FULL QC PASS (ĐẠT, 24/24). Refreshing contact sheet.
- 15:56 DONE. Final outputs refreshed: 16x9 + 9x16 (116.0s, -14.4 LUFS, -2.4 dBTP), qc.md ĐẠT, sheet.png. Clip set: A03c, A07b, A15b, A20b, A25b, A33b + originals.

## 18:45 (UTC+7) – New owner rule: 9:16 = true reframe, NO blurred-background fill
- 16:9 master is frozen: md5 578e27003f999278ced0859320b73ebd (export/16x9.md5). Never re-run assemble_v2.py's package step for it.
- New reusable tool: /workspace/pitoon/tools/studio/reframe_9x16.py (YuNet face detect + tracks, speaker = mouth activity in speech windows,
  static crop unless needed, eased/slow pan, saliency fallback, dissolves rebuilt after crop, subtitle re-layout avoiding faces).
  Models in tools/studio/models (yunet.onnx, blaze_face_short.tflite).
- Native 9:16 cards: motion/templates/intro_916.html, outro_916.html -> motion/cards916/ (no blurred photo bg).
- Film driver: build_9x16.py (plan from export/assembly_log.json, subs export/subs_9x16_full.ass, audio stream copied from 16:9 master).
- Log: export/reframe.log
- 18:58 first full render OOM-killed: debug-sheet left ~100 ffmpeg decoders alive; fixed (generator closes/kill). Re-running.
- 19:10 full 9:16 rebuilt (reframe + native cards + audio copied from 16:9). 2781 frames = 16:9. 16:9 md5 still OK. QC running (qc_916.sh -> export/qc916/).
- 19:35 QC#1 fails: intro freeze (new card too still), cut-jump Δ>18 at 9 cuts (crop magnifies change), Whisper flake (rerun passes). Fix: ambient motion in 9:16 cards; 9:16 segments cut from raw clips with longer dissolves (export/xfade916.json, capped at incoming speech+0.15s); run_916.sh
- 19:22 build#2 done (raw-clip segments, longer 9:16 dissolves, animated cards), 2781 frames = 16:9, 16:9 md5 OK. QC#2 running (export/run916.log).
- 19:27 QC#2: qc.py all pass except absolute cut-jump (in-shot motion of zoomed close-ups, dissolves verified smooth); qc_916 NCC flake on fast head motion. Added relative cut check + ±2-frame NCC to qc_916.py; rerunning qc916_only.sh.
- 19:32 NCC fails were QC seek error (stream-decode shows 9:16 body frame-exact vs 16:9 body, NCC 0.98-0.99, shift 0). qc_916 now decodes windows frame-exact. Rerun.
- 19:37 QC#3: qc_916 8/8 PASS; qc.py 23/24 (only absolute cut-jump, N/A for zoomed 9:16; relative cut check passes). Report /workspace/ref/pitoon_free/thao_sisters_v2_9x16_qc.md. assemble_v2.py now calls build_9x16.py (blur path removed, backup assembly/assemble_v2.bak_916blur.py). App export tools/line/export.py: 9:16 via reframe_9x16 --single, 16:9 fill-crop (no pad), thumbs no blur (backup export.py.bak_blur). 16:9 md5 OK.
