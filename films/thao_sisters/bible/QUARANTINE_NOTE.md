# CÁCH LY ẢNH DÍNH BẢN QUYỀN — Thảo My (kiểm duyệt Pha 1, B10)

**Ngày:** 24/11/2026 (giờ Việt Nam) · **Theo:** `PI_BIEN_TAP_PHASE1_AUDIT_2026_11.md` (B10)

13 ảnh dưới đây có hình in nhân vật Powerpuff Girls (bản quyền thứ ba) trên áo phông trắng của Thảo My. Đã **gỡ khỏi git** (`git rm`, không phục vụ lên GitHub Pages) và chặn commit lại bằng `.gitignore`.

## Danh sách 13 file đang cách ly
| # | Đường dẫn cũ trong repo |
|---|---|
| 1 | `films/thao_sisters/bible/TWO_SISTERS_APPROVED_MASTER.png` |
| 2 | `films/thao_sisters/bible/thao_my_master_bust.png` |
| 3 | `films/thao_sisters/bible/thao_my_model_sheet.png` |
| 4 | `films/thao_sisters/bible/thao_my_wardrobe_sheet.png` |
| 5 | `films/thao_sisters/bible/thao_my_body_360.png` |
| 6 | `films/thao_sisters/bible/thao_my_body_front.png` |
| 7 | `films/thao_sisters/bible/thao_my_portrait.png` |
| 8 | `films/thao_sisters/bible/thao_nguyen_wardrobe_sheet.png` (nửa dưới có áo Thảo My) |
| 9 | `films/thao_sisters/bible/thao_my_expressions.png` |
| 10 | `films/thao_sisters/bible/thao_my_face_turnaround.png` |
| 11 | `films/thao_sisters/refs/TWO_SISTERS_APPROVED_MASTER.png` |
| 12 | `films/thao_sisters/refs/sheet_wardrobe.png` |
| 13 | `films/thao_sisters/refs/sheet_faces_360.png` |

## Vị trí lưu trữ (ngoài repo, không lên Pages)
`/workspace/ref/pitoon_free/quarantine_powerpuff_orig/` — thư mục con `bible/` (10 file) và `refs/` (3 file), kèm `SHA256SUMS` để đối chiếu.

## Điều kiện tái nhập (đủ cả 3)
1. **Áo phông trắng trơn, không hình in** (không logo/nhân vật/hình in của bên thứ ba trên áo, sổ, đạo cụ).
2. **Face SSIM ≥ 0,93** giữa vùng mặt ảnh đã làm sạch và ảnh gốc tương ứng (đo từng ảnh, ghi số).
3. **Provenance**: ghi rõ công cụ/mô hình đã dùng (ưu tiên mô hình thương mại sạch như `fal-ai/flux-2-pro/edit`), ngày tạo, ảnh nguồn, người duyệt.

Ảnh đạt mới được thêm lại vào `bible/` (bỏ dòng tương ứng trong `.gitignore`) và cập nhật `bible.json → refs`.

## Ảnh thay thế đang dùng cho Pilot
`/workspace/ref/pitoon_free/ai_research_tests/ref_TM.png` — áo trắng trơn, bìa sổ họa tiết gốc PiToon; face SSIM 0,944–0,978; Pi Biên Tập duyệt 24/11/2026. Provenance đầy đủ: `tools/pilot/pilot_3shot_thao_sisters.json → refs_provenance.TM`.
