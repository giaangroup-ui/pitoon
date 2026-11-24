# PiToon Worker (Cloudflare, gói Free) — CHƯA DEPLOY

Worker mỏng phục vụ app PiToon:
- `GET /health` — kiểm tra sống.
- `GET|POST /proxy/:provider/:host/*` — CORS proxy BYOK cho `xai` (api.x.ai), `fal` (queue.fal.run, fal.run), `kling` (api.klingai.com), `minimax` (api.minimax.io), `vbee` (vbee.vn), `gemini` (generativelanguage.googleapis.com), `elevenlabs` (api.elevenlabs.io). Host ngoài danh sách bị chặn (chống SSRF/open proxy).
- `POST /cf/image` — Workers AI `@cf/black-forest-labs/flux-2-klein-4b` (Apache-2.0) cho Bản nháp 0đ.
- `POST /cf/asr?language=vi&prompt=<tên riêng>` — Workers AI `@cf/openai/whisper-large-v3-turbo` cho Auto-QC.
- `GET|PUT /jobs/:jobId` — checkpoint job (cần bật KV `JOBS`).

Bảo mật:
- Chỉ nhận Origin `https://giaangroup-ui.github.io`, `http://localhost:*`, `http://127.0.0.1:*`.
- Key người dùng đi theo header `X-Provider-Key` từng request, Worker gắn sang header upstream rồi bỏ đi. **Không lưu, không log key** (không có `console.log` header/body; job chứa chuỗi giống key bị từ chối).
- Không dùng GitHub Actions để render cho người dùng.

## Deploy 1 phút (khi chủ dự án duyệt)
1. Tạo tài khoản Cloudflare miễn phí (không cần thẻ) — **chỉ làm khi chủ dự án đồng ý**.
2. Trong thư mục `worker/`: `npx wrangler login` rồi `npx wrangler deploy`.
3. Copy địa chỉ `https://pitoon-worker.<tên>.workers.dev` vào app PiToon → ⚙ Cài đặt → "Cloudflare Worker URL".
4. (Tùy chọn) bật KV/R2 bằng lệnh trong `wrangler.toml` rồi deploy lại.

Kiểm thử cục bộ không cần tài khoản: `node --test tests/phase1_gate.test.mjs` (ở gốc repo) gọi thẳng handler với Request giả lập.
