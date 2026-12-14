# DÀN Ý BÁO CÁO SẢN PHẨM — HỆ THỐNG LƯU TRỮ TỆP PHÂN TÁN (V2)

Tài liệu này khóa dàn ý chi tiết (Chế độ Gọn – Trọng tâm Hệ phân tán, dự kiến **22–28 trang**), ma trận phủ yêu cầu giảng viên và ngân sách Bảng/Hình/Ảnh minh chứng trước khi viết các chương `00-bia.md` → `03-ket-qua.md`.

---

## 1. Ma trận phủ yêu cầu giảng viên

| Yêu cầu trong thông báo của giảng viên | Phần đáp ứng trong báo cáo | Trọng tâm trình bày |
|---|---|---|
| Báo cáo ngắn gọn về sản phẩm (minh chứng thi Thực hành cuối kỳ) | Toàn văn `00-bia.md` → `03-ket-qua.md` | Bỏ khảo sát thị trường và phân rã 16 biểu đồ/24 bảng cột; tập trung kiến trúc phân tán, giải thích cơ chế và chứng thực số liệu |
| Đặt vấn đề bài toán giải quyết | `01-dat-van-de.md` (**PHẦN I**, ~18% dung lượng) | Bài toán truyền/lưu trữ tệp lớn đa node, 4 nhóm nghẽn phân tán cốt lõi, đối chiếu đánh đổi CAP/Control-Data Plane, mục tiêu và phạm vi |
| Bản thiết kế sản phẩm và giải thích | `02-thiet-ke.md` (**PHẦN II**, ~48% dung lượng) | HLD kiến trúc logic + Topo triển khai HA, thiết kế CSDL PostgreSQL + SQLite ledger (ERD), 4 cơ chế phân tán trọng tâm (Streaming/Resume, Fencing 3 tầng + Ledger, Repair/Scrub, HA đồng bộ & PITR), bảng API/gRPC/Trade-off/Failure Matrix và giao diện vận hành |
| Kết quả đạt được (bám các tiêu chí của một Hệ phân tán) | `03-ket-qua.md` (**PHẦN III**, ~34% dung lượng) | Bộ công cụ và môi trường kiểm chứng, kết quả định lượng theo 5 nhóm tiêu chí Hệ phân tán (Trong suốt & Sẵn sàng, Chịu lỗi & Tự phục hồi, Nhất quán & Đồng thời, Hiệu năng & RSS $O(1)$, Quan sát), bảng khép vòng mục tiêu và hướng phát triển |

---

## 2. Dàn ý chi tiết và ngân sách Bảng / Sơ đồ / Ảnh

### Tệp `00-bia.md` — Phần mở đầu quy chuẩn (khoảng 2–3 trang, không tính vào tỷ trọng nội dung)

- **Trang bìa** (`<!--PTIT_COVER_PAGE-->` từ `cover.json`)
- **Bảng phân công nhiệm vụ** *(chỉ giữ nếu làm theo nhóm; bỏ nếu làm cá nhân)*
- **Mục lục** (`<!--PTIT_TOC_PLACEHOLDER-->`)
- **Danh mục từ viết tắt và quy ước trạng thái**
  - *Bảng 0.1. Danh mục từ viết tắt và thuật ngữ chuyên ngành* (`API`, `CAS`, `DLQ/Quarantine`, `ERD`, `ETag`, `gRPC`, `HLD`, `PITR`, `POSIX`, `RF`, `RPO`, `RTO`, `RSS`, `TTFB`, `WAL`)
  - *Bảng 0.2. Quy ước trạng thái cốt lõi của hệ thống* (`files.state`, `upload_sessions.state`, `allocations.state`, `replica_health`, `storage_nodes.health_state`, `cluster_control.mode`)
- **Lời mở đầu** (1 đoạn bối cảnh đề tài, 1 đoạn mô hình giải pháp V2, 1 đoạn bố cục 3 phần)

---

### Tệp `01-dat-van-de.md` — PHẦN I. ĐẶT VẤN ĐỀ BÀI TOÁN GIẢI QUYẾT (~3–4 trang, ~18%)

- **1.1. Bối cảnh và bài toán lưu trữ tệp lớn phân tán**
  - Nhu cầu lưu trữ, truyền tải tệp kích thước lớn (1–10 GiB+) trên cụm nhiều node độc lập thay vì một máy đơn lẻ, giữ bộ nhớ ổn định và vẫn dùng chung trên một điểm truy cập hợp nhất.
  - Bốn vấn đề kỹ thuật cốt lõi khi phân tách thành hệ thống phân tán: (1) đệm toàn file gây tràn RAM khi tải lên/tải xuống đồng thời và mất tiến độ khi rớt mạng; (2) tranh chấp ghi/xóa và sai lệch dung lượng (*capacity ledger*) khi nhiều tiến trình thao tác song song; (3) lỗi node/hỏng chunk âm thầm (*silent corruption*, mất failure domain); (4) điểm lỗi đơn (*SPOF*) ở tầng metadata/ingress và rủi ro mất nhất quán khi khôi phục backup.
  - *Hình 1.1 (SVG): Mô hình bài toán lưu trữ tệp lớn và bốn nhóm điểm nghẽn phân tán*
- **1.2. Định vị lựa chọn kiến trúc và phạm vi sản phẩm**
  - Ràng buộc thiết kế theo bài toán Hệ phân tán: ưu tiên tính nhất quán (`CP`) cho metadata/fencing, tách *Control Plane* khỏi *Data Plane*, nhân bản theo *failure domain* (`RF = 2`).
  - *Bảng 1.1. Đối chiếu phương án kiến trúc truyền thống và giải pháp V2* (một máy chủ đơn / đồng bộ bất đồng bộ / dịch vụ đối tượng đóng gói ↔ mô hình V2 tự chủ giao thức)
  - Khoanh rõ **Mục tiêu đề tài** (3 mục tiêu gắn với truyền tải streaming, nhất quán/chịu lỗi, HA/observability) và **Phạm vi triển khai** (kho dùng chung, bỏ qua quản trị tài khoản/quota người dùng và cổng thanh toán).

---

### Tệp `02-thiet-ke.md` — PHẦN II. BẢN THIẾT KẾ SẢN PHẨM VÀ GIẢI THÍCH (~10–13 trang, ~48%)

- **2.1. Kiến trúc tổng thể (HLD) và phân bổ dịch vụ**
  - Giải thích mô hình tách vai trò: `Ingress` (HAProxy/Nginx), `API` (public control), `Internal` (state mutation nội bộ cho Transfer), `Transfer` (streaming HTTP ↔ gRPC data plane), `Worker` (finalize/reconcile/cleanup/repair/scrub/health), `Storage Node` (gRPC + SQLite local ledger + POSIX chunks), `PostgreSQL 16 HA` (Patroni + etcd + HAProxy).
  - *Hình 2.1 (SVG — HLD Logic): Sơ đồ kiến trúc tổng quan (HLD) hệ thống lưu trữ tệp phân tán V2*
  - *Hình 2.2 (SVG — HA Topology): Kiến trúc triển khai sẵn sàng cao với Patroni, etcd và hai lớp HAProxy*
  - *Bảng 2.1. Vai trò các thành phần dịch vụ và phân bổ cổng triển khai*
- **2.2. Thiết kế dữ liệu phân tán và hợp đồng giao tiếp**
  - *2.2.1. Lược đồ cơ sở dữ liệu PostgreSQL và SQLite local ledger:* Nguyên tắc PostgreSQL làm nguồn sự thật trạng thái/ledger, SQLite cục bộ giữ đối soát nguyên tử tại mỗi Storage Node, khóa dòng theo thứ tự cố định tránh deadlock.
    - *Hình 2.3 (SVG — ERD): Sơ đồ thực thể – liên kết tổng quát các nhóm bảng PostgreSQL 16 và SQLite local ledger*
    - *Bảng 2.2. Danh mục nhóm bảng cơ sở dữ liệu cốt lõi và bất biến ràng buộc* (gom 14 bảng nghiệp vụ + bảng migration + SQLite local ledger theo nhóm chức năng, không tách 24 bảng từng cột)
  - *2.2.2. Hợp đồng giao tiếp REST và gRPC streaming:* Tóm tắt giao tiếp client → API/Transfer và Transfer/Worker → Storage (`dfs.storage.v2`, 7 RPC).
    - *Bảng 2.3. Tổng hợp nhóm giao diện lập trình ứng dụng REST công khai và nội bộ (`/api/v2`, `/internal/v2`)*
    - *Bảng 2.4. Đặc tả bảy thủ tục gRPC trong gói `dfs.storage.v2`*
- **2.3. Giải thích các cơ chế xử lý phân tán trọng tâm**
  - *2.3.1. Truyền tải streaming có tiếp tục và kiểm soát bộ nhớ hữu hạn:* Pre-hash SHA-256 trên Web Worker, `Idempotency-Key` tạo phiên, upload theo phần có khả năng tiếp tục, backpressure 2 block/replica, download streaming + HTTP `Range`/`ETag` và `download_leases` chống xóa nhầm chunk đang đọc.
    - *Hình 2.4 (SVG): Luồng upload streaming có tiếp tục và cơ chế giữ bộ nhớ ổn định*
  - *2.3.2. Kiểm soát đồng thời, Fencing ba tầng và Capacity Ledger:* Giải thích tại sao cần đồng thời `generation` (từng attempt ghi/xóa), `node_incarnation` (vòng đời ổ/node) và `recovery_epoch` (vòng đời cụm sau phục hồi); cơ chế admission hai chiều (`new work` / `progress`) và đối chiếu `charged_bytes`.
    - *Hình 2.5 (SVG): Cơ chế Fencing ba tầng và vòng đời cấp phát – giải phóng dung lượng*
  - *2.3.3. Nhân bản theo miền lỗi, phát hiện sai lệch và tự phục hồi:* Đặt bản sao trên các `failure_domain` khác nhau (`RF = 2`), Worker theo dõi sức khỏe (`ACTIVE`/`SUSPECTED`/`DOWN`/`QUARANTINED`), tự động `REPAIR` khi thiếu bản sao/sai domain và `SCRUB` định kỳ theo ngân sách đọc để phát hiện `MISSING`/`CORRUPT`.
  - *2.3.4. Sẵn sàng cao đồng bộ và phục hồi thảm họa (PITR + Recovery Epoch):* Cấu hình Patroni `synchronous_mode_strict = true` (`RPO = 0`), chặn `503` khi mất standby thay vì hạ async, `pg_rewind` sau failover, `JsonClient` connect-only failover, và quy trình 2 pha phục hồi sau `pg_basebackup`/PITR đưa cụm về `RECOVERING` rồi quarantine dữ liệu vô chủ.
    - *Hình 2.6 (SVG): Cơ chế chuyển đổi dự phòng HA đồng bộ và quy trình phục hồi Recovery Epoch hai pha*
- **2.4. Lựa chọn công nghệ, đánh đổi kiến trúc và ma trận xử lý sự cố**
  - *Bảng 2.5. Ngăn xếp công nghệ, phương án đối chiếu và đánh đổi kiến trúc*
  - *Bảng 2.6. Ma trận xử lý các tình huống lỗi và tranh chấp phân tán* (đứt mạng giữa chừng, đĩa đầy `ENOSPC`, chết Storage Node, `SIGKILL` Primary DB, mất toàn bộ Standby, cô lập mạng Primary, khôi phục backup/PITR)
- **2.5. Giao diện vận hành và quan sát cụm**
  - Giới thiệu gọn luồng thao tác trên SPA React 19 (phiên bản UI sau commit `63ea6af`): danh sách tệp, hàng đợi upload/resume nền `TransferDock`, xem chi tiết chunk/replica và trang quan sát cụm.
  - *Hình 2.7 (Ảnh chụp UI): Giao diện kho tệp và hàng đợi truyền tải V2 (`/`)*
  - *Hình 2.8 (Ảnh chụp UI): Giao diện chi tiết phân mảnh chunk/replica (`/files/:fileId`) và quan sát cụm (`/cluster`)* *(có thể tách thành Hình 2.8 và Hình 2.9 nếu ảnh cần độ nét lớn)*

---

### Tệp `03-ket-qua.md` — PHẦN III. KẾT QUẢ ĐẠT ĐƯỢC VÀ ĐÁNH GIÁ THEO TIÊU CHÍ HỆ PHÂN TÁN (~6–8 trang, ~34%)

- **3.1. Công cụ và môi trường kiểm chứng**
  - Khai báo đúng bộ công cụ (`Pytest 9.1.1` trong Docker Linux, `benchmark_v2.py` + Prometheus `/metrics`, bộ diễn tập HA `verify_v2_h2_failover.py`, `verify_v2_h3_ingress_ha.py`, `verify_v2_h4_pitr.py`, `verify_v2_h4_full_drill.py`, `Ruff`, `ESLint 9.27`, Google Chrome E2E) và thông số môi trường Docker Compose (OS, CPU AMD Ryzen 5 6600H, RAM 23,2 GB, Docker 29.8.2, Compose v5.5.1).
  - *Bảng 3.1. Công cụ kiểm thử và đo đạc sử dụng trong quá trình nghiệm thu*
  - *Bảng 3.2. Cấu hình môi trường triển khai và kiểm chứng cụm Docker*
- **3.2. Đánh giá kết quả theo các tiêu chí của một Hệ phân tán**
  - *3.2.1. Tính trong suốt truy cập và sẵn sàng cao (Transparency & High Availability):* Kết quả kịch bản H3 qua HAProxy `edge-lb` (tắt `ingress-1` và tắt đồng thời 5 container `api-1`, `internal-1`, `transfer-1`, `pg-router-1`, `web-1` vẫn hoàn tất upload `16,5 MiB`, download toàn tệp khớp SHA-256 và HTTP `Range` `206`, chặn route nội bộ `404` và quá cỡ `413`).
    - *Bảng 3.3. Tổng hợp kết quả kiểm chứng sẵn sàng cao tầng Ingress và dịch vụ phi trạng thái (`H3`)*
  - *3.2.2. Tính chịu lỗi, chống split-brain và phục hồi thảm họa (Fault Tolerance & Recovery):* Kết quả 3 kịch bản `H02-A/B/C` (`SIGKILL` Primary đạt `RPO = 0`, `RTO = 24,828 s` + `pg_rewind`; mất toàn bộ standby chặn `503` giữ nguyên synchronous; cô lập mạng Primary cũ đạt `RTO = 27,360 s`, không split-brain) và phục hồi `PITR` + đối soát `recovery_epoch` / quarantine (`H4`). Kèm tổng hợp kết quả tự động `Pytest` các tầng (C5, D3–D5, E1–E4, F5, G1, H1/H4) và CI GitHub Actions.
    - *Bảng 3.4. Kết quả diễn tập chuyển đổi dự phòng, fencing và phục hồi dữ liệu (`H02`, `H4`)*
    - *Bảng 3.5. Tổng hợp các bộ kiểm thử tích hợp chịu lỗi và tranh chấp đa tiến trình*
  - *3.2.3. Tính nhất quán, kiểm soát đồng thời và khả năng quan sát (Consistency & Observability):* Kiểm chứng toàn vẹn dữ liệu qua SHA-256, đối chiếu `cleanup_charged_bytes = 0` trên mọi bài đo/sự cố, admission hai chiều chống quá tải dưới 16 phiên đồng thời (`E4`/`HA`), và kiểm tra zero-lock trên `/api/v2/cluster`, `/nodes`, `/jobs` cùng `/metrics` trên 4 role.
  - *3.2.4. Hiệu năng streaming và khả năng giữ ổn định bộ nhớ (Performance & Memory Scalability):* Đối chiếu benchmark tệp `1.024 MiB` (local) và `10.240 MiB` (`10 GiB`) + `16` phiên song song (HA), chứng minh RSS các dịch vụ giữ ổn định ở ngưỡng hằng số $O(\text{buffer})$ (~45–132 MiB với bài 1 GiB) dù kích thước tệp tăng gấp nhiều lần.
    - *Bảng 3.6. Kết quả đo thông lượng, độ trễ và tiêu thụ bộ nhớ (RSS) theo kích thước tệp và mức tải đồng thời*
    - *Hình 3.1 (SVG Chart hoặc ảnh chụp): Biểu đồ đối chiếu mức tiêu thụ bộ nhớ (RSS) các tiến trình qua các pha tải 1 GiB*
    - *Hình 3.2 (Ảnh chụp minh chứng công cụ): Kết quả chạy kiểm thử tích hợp / diễn tập HA và CI đạt yêu cầu*
- **3.3. Kết luận đối chiếu mục tiêu và hướng phát triển**
  - *Bảng 3.7. Bảng đối chiếu Mục tiêu Hệ phân tán – Cơ chế thiết kế – Bằng chứng thực nghiệm*
  - Hướng phát triển tiếp theo (3 ý ngắn gọn): mở rộng triển khai cụm nhiều máy chủ vật lý với Linux kernel `watchdog` và `keepalived` VRRP; tách kho WAL archive ra lưu trữ độc lập ngoài host DB; tích hợp bảng điều khiển biểu đồ Prometheus/Grafana chuyên sâu và hỗ trợ mã hóa phía client / phân quyền đa không gian tên khi chuyển sang mô hình nhiều người dùng.

---

## 3. Kế hoạch kiểm chứng và đồng bộ số liệu trước khi viết (Pha 4)

Để tuân thủ nguyên tắc **100% số liệu khớp bản ghi thô mới nhất** trước khi soạn nội dung `01-`..`03-`:
1. **Rà soát chênh lệch nhỏ giữa log JSON và docs:** Hiện `backend/.runtime/v2-h2/report.json` ghi `rto_seconds` là `24.828` (`H02-A`) và `27.36` (`H02-C`), còn `backend/.runtime/v2-h4/pitr_report.json` ghi `basebackup_seconds = 1.735` và `pitr_replay_rto_seconds = 2.094` (khác vài phần trăm giây so với lượt ghi trong `V2_H_IMPLEMENTATION_PLAN.md` do chạy nhiều lần). Toàn bộ số liệu trong Phần III sẽ lấy **thống nhất từ tệp JSON thô mới nhất** (hoặc chạy lại 1 lượt thống nhất nếu dựng stack HA).
2. **Ảnh chụp UI mới nhất:** Rebuild `dfs-v2-local` trên `HEAD` (`63ea6af`) tại `http://127.0.0.1:18080`, nạp dữ liệu mẫu đại diện (file `AVAILABLE` đủ 2 replica, trạng thái cụm `ACTIVE`, thử tiến trình upload) rồi chụp sạch màn hình `/`, `/files/:fileId`, `/cluster` vào `report/images/`.
3. **Thông tin trang bìa cần điền vào `report/cover.json`:** Trường/Khoa, tên học phần, mã lớp học phần, tên đề tài chính thức, giảng viên hướng dẫn, nhóm/danh sách sinh viên thực hiện.
