# PiToon Worker (Cloudflare, gói Free) — CHƯA DEPLOY

> ## ⛔ THỨ TỰ PHÁT HÀNH BẮT BUỘC
> 1. **Deploy Worker** (`npx wrangler deploy` — chỉ khi chủ dự án duyệt).
> 2. **Smoke test Worker**: `GET /health` · `POST /cf/image` (multipart) · `POST /cf/asr` (multipart) · CORS (Origin hợp lệ được phép, Origin lạ bị 403) · rate limit trả 429.
> 3. **Chỉ sau đó mới được `git push` `index.html` lên GitHub Pages.**
>
> Lý do: `index.html` đã gỡ Pollinations và bắt buộc Worker URL cho chế độ Bản nháp — đẩy Pages trước khi Worker chạy thật sẽ làm hỏng ngay trang đang phục vụ.

Worker mỏng phục vụ app PiToon:
- `GET /health` — kiểm tra sống.
- `GET|POST /proxy/:provider/:host/*` — CORS proxy BYOK cho `xai` (api.x.ai), `fal` (queue.fal.run, fal.run), `kling` (api.klingai.com), `minimax` (api.minimax.io), `vbee` (vbee.vn), `gemini` (generativelanguage.googleapis.com), `elevenlabs` (api.elevenlabs.io). Host ngoài danh sách bị chặn (chống SSRF/open proxy).
- `POST /cf/image` — Workers AI `@cf/black-forest-labs/flux-2-klein-4b` (Apache-2.0) cho Bản nháp 0đ. **Chỉ nhận `multipart/form-data`**: `prompt`, `width`, `height` (256–1920), `seed` (tùy chọn), `input_image_0`..`input_image_3` (Blob/File PNG/JPEG/WebP, < 512×512, ≤ 2 MB). Worker dựng lại FormData và gọi `env.AI.run(model, { multipart: { body, contentType } })` đúng chuẩn Cloudflare; trả `{ image_b64, mime }` nguyên trạng (không giải mã base64 trong Worker).
- `POST /cf/asr` — Workers AI `@cf/openai/whisper-large-v3-turbo` cho Auto-QC. `multipart/form-data`: `audio_b64` (client đã mã hóa base64), `language` (mặc định `vi`), `prompt` (tên riêng gợi ý).
- `GET|PUT /jobs/:jobId` — checkpoint job (cần bật KV `JOBS`).

## Bảo mật & hardening (P5)
- Chỉ nhận Origin `https://giaangroup-ui.github.io`, `http://localhost:*`, `http://127.0.0.1:*`.
- Key người dùng đi theo header `X-Provider-Key` từng request, Worker gắn sang header upstream rồi bỏ đi. **Không lưu, không log key** (không có `console.log` header/body; job chứa chuỗi giống key bị từ chối).
- **Rate limit** cho `/cf/image` và `/cf/asr` (chống bị gọi ngoài trình duyệt đốt sạch 10.000 neurons/ngày): bộ đếm in-memory theo IP/phút + theo IP/ngày; bật thêm KV `RATE` để đếm theo ngày bền vững giữa các isolate. Mặc định `/cf/image` 6/phút · 60/ngày, `/cf/asr` 20/phút · 300/ngày (đổi bằng biến `RL_*`). Vượt ngưỡng → `429` + `Retry-After`.
- **Không vòng lặp base64 nặng CPU** (gói Free giới hạn 10 ms CPU/request): ảnh ref đi dạng Blob trong FormData; ảnh kết quả trả base64 nguyên trạng; audio ASR do client mã hóa sẵn (hoặc dùng `Uint8Array.prototype.toBase64` gốc của runtime nếu có).
- Không dùng GitHub Actions để render cho người dùng.

## Ghi chú kiến trúc (trước khi mở BYOK công khai)
- **localStorage dùng chung domain**: mọi repo phục vụ dưới `giaangroup-ui.github.io` chia sẻ chung một origin → chung `localStorage`, nghĩa là trang khác cùng origin đọc được key BYOK. **Trước khi mở BYOK công khai phải chuyển PiToon sang subdomain/domain riêng** (vd. `pitoon.<domain>` qua custom domain của GitHub Pages hoặc Cloudflare Pages) và cập nhật `ALLOWED_ORIGINS`.
- **`vendor/core/ffmpeg-core.wasm` (GPL)** hiện chỉ dùng cho dựng phim trong trình duyệt; theo lộ trình sẽ **gỡ hẳn ở Pha 3** khi chuyển sang WebCodecs/Mediabunny (giấy phép MIT/MPL) để không còn GPL phía client.

## Deploy 1 phút (khi chủ dự án duyệt)
1. Tạo tài khoản Cloudflare miễn phí (không cần thẻ) — **chỉ làm khi chủ dự án đồng ý**.
2. Trong thư mục `worker/`: `npx wrangler login` rồi `npx wrangler deploy`.
3. Smoke test (bước 2 ở trên), rồi mới copy địa chỉ `https://pitoon-worker.<tên>.workers.dev` vào app PiToon → ⚙ Cài đặt → "Cloudflare Worker URL" và mới push Pages.
4. (Tùy chọn) bật KV `JOBS` / `RATE`, R2 bằng lệnh trong `wrangler.toml` rồi deploy lại.

Kiểm thử cục bộ không cần tài khoản: `node --test tests/phase1_gate.test.mjs` (ở gốc repo) gọi thẳng handler với Request giả lập.
