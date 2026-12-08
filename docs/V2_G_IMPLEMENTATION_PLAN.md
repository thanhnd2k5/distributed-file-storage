# Mốc G — Web UI V2, Metrics/Observability, Benchmark và Multi-host

Tài liệu này khóa phạm vi, contract, kiến trúc và tiêu chí nghiệm thu cho **Mốc G** (giai đoạn cuối hoàn thiện vận hành V2 sau khi hoàn tất Mốc C–F và gate nhiều process F5 ngày 06/12/2026).

Đọc cùng [thiết kế V2](V2_DESIGN.md), [API V2](V2_API_CONTRACTS.md), [schema logic V2](V2_METADATA_SCHEMA.md), [runtime HTTP V2](V2_C3_RUNTIME.md) và [client C4 `/uploads-v2`](V2_C4_CLIENT.md).

## 1. Nguyên tắc và phạm vi tổng thể

1. **Cách ly V1 hoàn toàn:** không sửa schema/volume/route V1. Stack V2 dùng DB, schema, Storage volumes, ingress và port độc lập.
2. **Kho dùng chung, không auth/quota người dùng:** mọi route V2 trên web và API tuân theo mô hình kho dùng chung; không thêm đăng nhập, token người dùng hay quota theo tài khoản.
3. **Không lộ bí mật/endpoint nội bộ ra public:** `GET /api/v2/nodes`, `GET /api/v2/cluster`, `GET /api/v2/jobs` và web UI chỉ mang thông tin quan sát công khai; không trả `host`, `port`, `incarnation`, `namespace_id`, `recovery_epoch`, `lease_token`, `claim_token`, `claim_owner`, `allocation_id`, `destinations`, `revision`, `lease_owner`, `fencing_token` hay `payload` nội bộ.
4. **Thứ tự triển khai theo 3 giai đoạn (`G1 → G2 → G3`):**

| Giai đoạn | Phạm vi | Gate nhỏ nhất đủ |
|---|---|---|
| G1 | Backend observability API (`/api/v2/nodes`, `/api/v2/cluster`, `/api/v2/jobs`) và Prometheus `/metrics` theo từng role (`api`, `internal`, `transfer`, `worker`) | Ruff check/format; unit/DTO validation tests; PostgreSQL + HTTP + Worker + Transfer integration (zero lock trên read path, privacy envelope, metric counters/gauges/TTFB/RSS) |
| G2 | Chuyển toàn bộ web route chính (`/`, `/cluster`, `/files/:fileId`) sang `/api/v2`, tích hợp Upload V2 (`/uploads-v2`) vào luồng chính, dọn starter template routes và thêm standalone V2 Compose + Nginx runtime ingress | ESLint + Vite production build; `compose.v2-local.yml config -q`; E2E stack V2 thật trên Docker Linux (upload resumable → finalize → catalog → detail/chunks → streaming download → delete → cluster observatory) |
| G3 | Benchmark 1 GiB+, RSS/TTFB/mixed load và cấu hình + diễn tập multi-host LAN (`compose.v2-machine-a.yml`, `compose.v2-machine-b.yml`) | Compose config validation; script/gate benchmark có số đo thật về throughput, TTFB, peak RSS bị chặn dưới budget trên mọi role và multi-domain LAN |

---

## 2. G1 — Observability API & Per-Service `/metrics`

### 2.1 Public Read-Only APIs (trên listener `api`)

Mọi endpoint G1 chạy **read-only SQL snapshot** (`ACCESS SHARE`, không `FOR UPDATE`, không gọi gRPC Storage, không giữ buffer stream) và đi qua admission middleware như request đọc thông thường:

- **`GET /api/v2/nodes`**
  - Không nhận query parameter (`422 VALIDATION_ERROR` nếu truyền query dư/lặp).
  - Tổng hợp `storage_nodes` + `node_incarnations` + `node_budgets` + `node_health_polls` + thống kê `allocations` thuộc `active_incarnation`:
    - `node_id`, `failure_domain`, `enabled`, `health_state` (`ACTIVE`/`SUSPECTED`/`DOWN`/`QUARANTINED`), `incarnation_state` (`JOINING`/`ACTIVE`/`QUARANTINED`/`RETIRED`)
    - `writable` (`bool | null`), `allocatable_bytes`, `charged_bytes`, `available_budget_bytes` (`max(0, allocatable_bytes - charged_bytes)`), `available_bytes` (`int | null`)
    - `health_observed_at` (`ISO-8601 | null`), `consecutive_failures`, `consecutive_successes`
    - `stored_allocations`, `corrupt_allocations`, `missing_allocations`, `cleanup_pending_allocations`
- **`GET /api/v2/cluster`**
  - Không nhận query parameter.
  - Trả snapshot toàn cụm:
    - Chính sách cụm từ `cluster_control` + config runtime/env của API (`cluster_mode`, `chunk_size_bytes`, `replication_factor`, `min_distinct_domains`, `max_parallel_parts`, `max_file_bytes`, `max_job_backlog`)
    - `capacity`: tổng `allocatable_bytes`, `charged_bytes`, `available_budget_bytes`, `reported_free_bytes` trên các node `enabled` có incarnation `ACTIVE`
    - `sessions`: `active_upload_sessions`, `upload_sessions_limit` (từ `admission_counters`), `open`, `finalizing`
    - `downloads`: `active_read_leases` (`download_leases WHERE state='ACTIVE' AND expires_at > clock_timestamp()` hoặc state ACTIVE)
    - `files`: `available`, `uploading`, `verifying`, `deleting`, `failed`, `total_available_bytes`
    - `nodes`: `total`, `active`, `suspected`, `down`, `quarantined`, `disabled`, `writable`, `configured_domains`, `active_domains`
    - `chunks` (tính trên `manifest_parts` của `files.state='AVAILABLE'`, dùng đúng điều kiện replica khỏe: `a.state='STORED'`, `a.replica_health NOT IN ('MISSING','CORRUPT')`, `sn.enabled`, `sn.health_state='ACTIVE'`, `ni.state='ACTIVE'`, `a.incarnation=sn.active_incarnation`, `a.recovery_epoch=cc.recovery_epoch`):
      - Phân hoạch loại trừ lẫn nhau cộng lại bằng `available_chunks`: `healthy_chunks`, `under_replicated_chunks`, `domain_degraded_chunks`, `unavailable_chunks`
      - Thống kê bổ sung: `over_replicated_chunks`, `corrupt_allocations`, `missing_allocations`, `cleanup_pending_allocations`
    - `jobs`: `ready`, `running`, `retry`, `dead`, `backlog` (`ready + running + retry + dead`), `by_kind` theo từng `kind` (`FINALIZE`, `RECONCILE`, `CLEANUP`, `REPAIR`, `SCRUB`, `HEALTH`)
- **`GET /api/v2/jobs`**
  - Query params được phép: `kind` (`FINALIZE|RECONCILE|CLEANUP|REPAIR|SCRUB|HEALTH`), `state` (`READY|RUNNING|RETRY|DEAD|DONE`), `limit` (`1..100`, mặc định `50`). Query dư/sai enum trả `422 VALIDATION_ERROR`.
  - Mặc định khi không truyền `state`: trả job chưa hoàn tất (`READY`, `RUNNING`, `RETRY`, `DEAD`) theo `created_at ASC, job_id ASC` để ưu tiên hiển thị backlog đang chạy/tắc.
  - Trường trả về: `job_id`, `kind`, `state`, `target_id`, `attempts`, `run_after`, `created_at`, `lease_expires_at`, `last_error` (đã chuẩn hóa ngắn gọn, không chứa path/host nội bộ).

### 2.2 Per-Service Prometheus `/metrics`

- Mọi service HTTP V2 (`api`, `internal`, `transfer`, `worker`) phục vụ `GET /metrics` (`text/plain; version=0.0.4; charset=utf-8`), không nhận query parameter.
- Có gate đồng thời riêng nhỏ trong `Admission` (`metrics < 4`, vượt quá trả `429 RATE_LIMITED` + `Retry-After: 1`) để scrape không làm nghẽn admission lane người dùng và không mở unbounded work khi bị flood.
- Nhóm chỉ số chuẩn theo §8 `V2_DESIGN.md`:
  - **Chung mọi role:** `v2_service_info{role}`, `process_resident_memory_bytes`, `v2_http_requests_total{role,method,route,status}`, `v2_http_request_duration_seconds_{bucket,sum,count}`, `v2_admission_active{lane}`, `v2_admission_rejected_total{lane}`.
  - **Transfer:** `v2_transfer_active_streams{direction}`, `v2_transfer_upload_parts_total{status}`, `v2_transfer_upload_bytes_total`, `v2_transfer_download_requests_total{status}`, `v2_transfer_download_bytes_total`, `v2_transfer_storage_retries_total`, `v2_transfer_download_ttfb_seconds_{bucket,sum,count}`, `v2_transfer_rpc_duration_seconds_{op,status,sum,count}`.
  - **API / Cluster snapshot:** `v2_cluster_files{state}`, `v2_cluster_capacity_bytes{metric}`, `v2_cluster_nodes{health_state}`, `v2_cluster_chunks{status}`, `v2_cluster_jobs{kind,state}`, `v2_cluster_oldest_job_age_seconds`, `v2_cluster_upload_sessions_active`, `v2_cluster_download_leases_active`.
  - **Worker:** `v2_worker_ticks_total`, `v2_worker_resident_jobs{kind}`, `v2_worker_jobs_total{kind,outcome}`, `v2_worker_job_duration_seconds_{kind,sum,count}`, `v2_worker_health_polls_total{outcome}`, `v2_worker_read_bytes_total`, `v2_worker_scrub_bytes_total`.

---

## 3. G2 — Frontend V2 & Standalone Runtime Compose

1. **Router & dọn starter template:**
   - Giữ `StorageLayout` làm shell duy nhất cho kho dùng chung:
     - `/` — Kho tệp V2: tích hợp panel **Tải lên có tiếp tục (V2)** (Web Worker SHA-256 + journal `localStorage` + Web Locks) ngay trên trang chính kèm danh sách file phân trang theo cursor (`GET /api/v2/files`), tìm kiếm/lọc cục bộ trang hiện tại hoặc tải trang kế, tải xuống streaming và xóa.
     - `/cluster` — Quan sát cụm V2: trạng thái cụm, policy hiệu lực, dung lượng ledger (`allocatable` / `charged` / `available_budget` / `reported_free`), bảng Storage node theo failure domain, sức khỏe replica/chunk và danh sách background job (`REPAIR`, `SCRUB`, `FINALIZE`, `CLEANUP`, `RECONCILE`).
     - `/files/:fileId` — Chi tiết tệp V2: metadata SHA-256, `part_count`, `chunk_size_bytes`, bảng chi tiết chunk phân trang (`GET /api/v2/files/{id}/chunks`) kèm trạng thái replica/domain từng chunk, nút tải xuống streaming (`<a href="/api/v2/files/{id}/download" download>` / `HEAD` kiểm tra trạng thái trước khi mở link, không buffer `Blob` vào RAM) và nút xóa (`DELETE /api/v2/files/{id}`).
     - `/uploads-v2` — giữ tương thích đường dẫn (redirect về `/` hoặc render uploader V2 trong `StorageLayout`) để bookmark cũ không lỗi.
   - Gỡ bỏ hoàn toàn starter routes (`/login`, `/dashboards/home`, `/settings/*`), `protected.jsx`, `ghost.jsx`, `StarterLayout`, `AuthBootstrap`, `authContext`/`useAuth` và mọi phụ thuộc UI mẫu không liên quan tới kho lưu trữ. Không gửi `authToken`/`Authorization` header từ HTTP client V2.
2. **Docker Compose V2 cục bộ (`deploy/compose.v2-local.yml`):**
   - Tách biệt hoàn toàn với `deploy/compose.local.yml` (V1).
   - Thành phần: `postgres` (PG 16, volume `v2-postgres-data`), `v2-init` (chạy `migrate_v2_metadata.py` + bootstrap/kích hoạt 3 node `node-1..3` và budget ban đầu có idempotent check), `storage-node-1..3` (`domain-a`, `domain-b`, `domain-c`, explicit `--provision`, 3 volume riêng), `api`, `internal`, `transfer`, `worker`, và `ingress` (build SPA từ `deploy/Dockerfile.frontend` hoặc phục vụ tĩnh trong Nginx + proxy `/api/v2/` đúng routing upload/download sang `transfer` và control/metadata sang `api`).

---

## 4. G3 — Benchmark 1 GiB+ & Multi-Host LAN V2

1. **Benchmark tự động (`backend/scripts/benchmark_v2.py` / evidence `backend/.runtime/v2-g3/`):**
   - Streaming upload + finalize + streaming download file **>= 1 GiB (1024 MiB)** qua Nginx ingress → Transfer → 3 Storage nodes, đo:
     - Upload throughput (MiB/s) và tổng thời gian finalize
     - Download TTFB (ms) và download throughput (MiB/s)
     - Peak RSS đọc từ `/metrics` (`process_resident_memory_bytes`) trên từng process (`api`, `internal`, `transfer`, `worker`, và tiến trình Storage) chứng minh RAM ổn định $O(\text{buffer})$, không tăng tuyến tính theo kích thước tệp.
   - Mixed workload benchmark: upload/download song song + node down/repair + polling `/api/v2/cluster`, `/api/v2/nodes`, `/metrics`.
2. **Multi-host LAN Compose V2:**
   - `deploy/compose.v2-machine-a.yml` + `deploy/.env.v2-machine-a.example`: `postgres`, `v2-init`, `storage-node-1` (`machine_A`), `api`, `internal`, `transfer`, `worker`, `ingress` (SPA + Nginx).
   - `deploy/compose.v2-machine-b.yml` + `deploy/.env.v2-machine-b.example`: `storage-node-2`, `storage-node-3` (`machine_B`, publish gRPC ports tới Machine A với đúng `V2_NAMESPACE_ID` / `V2_RECOVERY_EPOCH` / `V2_NODE_INCARNATION`).

---

## 5. Tiến độ và Evidence

### Evidence G1 (07/12/2026)

- **Phạm vi kiểm tra:**
  - Native unit/lint (Windows `.venv`): `tests/test_v2_g1.py` (**3 passed** in `0.37s`) và `ruff check` + `ruff format --check` trên 9 file Python mới/chỉnh sửa (`metrics.py`, `observability.py`, `admission.py`, `api.py`, `runtime.py`, `worker.py`, `transfer/v2/app.py`, `test_v2_g1.py`, `test_v2_g1_integration.py`) đạt cleanly.
  - Focused Docker Linux + PostgreSQL 16 + HTTP/Nginx/gRPC/Worker integration (`dfs-v2-tests`):
    ```powershell
    docker compose -f deploy/compose.v2-metadata-tests.yml -f deploy/compose.v2-http-tests.yml build tests
    docker compose -f deploy/compose.v2-metadata-tests.yml -f deploy/compose.v2-http-tests.yml run --rm --no-deps tests python -m pytest -v -x tests/test_v2_g1.py tests/test_v2_g1_integration.py tests/test_v2_e1_integration.py tests/test_v2_d3.py
    ```
    Kết quả: **65 passed in 47.89s**, 0 failed, 0 skipped (gồm 3 ca G1 unit, 3 ca G1 HTTP/PostgreSQL/Worker/Transfer integration mới, cùng toàn bộ direct regression `test_v2_e1_integration.py` và `test_v2_d3.py`).
- **Xác minh chính của G1:**
  - `GET /api/v2/nodes`, `GET /api/v2/cluster`, `GET /api/v2/jobs` tuân thủ query validation chặt (`422`), privacy public (không lộ `host`, `port`, `incarnation`, `namespace_id`, `recovery_epoch`, `lease_token`, `claim_token`, `allocation_id`, `destinations`, `revision`, `lease_owner`, `fencing_token`, `payload`), listener `internal` trả `404` cho ba route public.
  - `READ COMMITTED READ ONLY` không xin row lock: giữ `FOR UPDATE` đồng thời trên `cluster_control`, `storage_nodes`, `files` từ kết nối khác không làm nghẽn `/api/v2/nodes`, `/api/v2/cluster`, `/api/v2/jobs`.
  - Theo dõi chính xác chuyển pha chunk (`healthy_chunks` → `under_replicated_chunks` → `domain_degraded_chunks` → `unavailable_chunks`), `mode='RECOVERING'`, và `RECOVERY_REQUIRED` (`503`) khi lệch epoch.
  - `/metrics` hoạt động trên cả 4 role (`api`, `internal`, `transfer`, `worker`) với `process_resident_memory_bytes`, histogram TTFB/RPC/HTTP, Worker ticks/health polls/read bytes, và gate đồng thời hữu hạn trong `Admission`.
  - *(Chưa chạy trong G1: G2 web/runtime compose và G3 benchmark 1 GiB+ / multi-host).*

### Evidence G2 (07/12/2026)

- **Chuyển hoàn toàn Web UI sang V2 & dọn starter:**
  - `frontend/src/api/storageV2/` (`catalog.js`, `queryKeys.js`, `index.js`) phục vụ `cluster`, `nodes`, `jobs`, cursor `files`, `chunks`, `DELETE` và streaming download (`HEAD` preflight + native `<a download>`, không buffer toàn file vào RAM; không gửi auth header/credentials).
  - Các route chính `/` (tích hợp Upload V2 pre-hash/resumable + danh sách `AVAILABLE` theo cursor), `/cluster` (ngân sách, node theo domain, chunk health, background jobs), `/files/:fileId` (metadata, chunks/replicas phân trang, tải xuống streaming, xóa) và `/uploads-v2` chạy hoàn toàn trên `/api/v2/` dưới `StorageLayout`.
  - Đã gỡ bỏ route và bootstrap starter (`/login`, `/dashboards/home`, `/settings/*`, `StarterLayout`, `AuthBootstrap`, `protected.jsx`, `ghost.jsx`, `useTransfer`/V1 client hooks) và bỏ chữ `"Tên dự án"` trong `app.constant.js`.
- **Kiểm tra Build / Lint / Compose:**
  - `npm exec -- eslint ...` trên toàn bộ file tạo/sửa thuộc `src/utils/formatStorage.js`, `src/api/storageV2/*`, `src/app/queryClient.js`, `src/app/layouts/StorageLayout.jsx`, `src/app/router/*`, `src/app/pages/storage`, `src/app/pages/storageV2`, `src/constants/app.constant.js`, `src/app/pages/errors/404.jsx`: **0 errors** (chỉ 1 cảnh báo `react-refresh` có sẵn ở `src/components/ui/Table/index.jsx`).
  - `npm run build` (`vite build`): **1599 modules**, thành công trong `8.90s–9.71s`, bundle có `hash.worker-*.js` và không còn reference `/api/v1` trong `frontend/dist/`.
  - `deploy/compose.v2-local.yml`: `config -q` hợp lệ; `up -d --build --wait` đưa toàn bộ `postgres`, `storage-node-1..3`, `v2-init` (`Exited 0`, idempotent khi `up` lại), `api`, `internal`, `worker`, `transfer`, `ingress` lên `healthy` trên cổng `18080` (cách ly hoàn toàn V1).
  - Kiểm tra ingress `http://127.0.0.1:18080`: `/internal/v2/downloads` → `404`, `/metrics` → `404`, `/api/v2/cluster` → `200`.
- **Kiểm tra trình duyệt live (`http://127.0.0.1:18080`):**
  - Đã chạy E2E trên bản build G2 đầu tiên: `/login` trả 404 (không form login/auth call), `/` upload file 256 KiB (`v2-e2e-sample.bin`) qua Web Worker SHA-256 → `POST /api/v2/uploads` (`201`) → `PUT` part → `complete` (`202`) → `AVAILABLE`, xem `/files/<uuid>` (`Part #0`, 2 replica `VERIFIED` trên `node-1`/`domain-a` và `node-2`/`domain-b`), tải xuống streaming khớp SHA-256 (`31a1f9de...`), kiểm tra `/cluster` (`512 KiB` charged), và `DELETE` (`202`) + Worker cleanup trả `charged_bytes` về `0`. Zero console error, zero `/api/v1/` call.
  - Sau chỉnh sửa polish UI (`app.constant.js`, `404.jsx`, banner `deleteMutation.isSuccess` trên `detail.jsx`), ESLint + `vite build` + recreate `ingress` đã pass; trong phiên kiểm tra bổ sung qua `browser` subagent, `/login` (title `"Không tìm thấy trang (404) - Distributed File Storage V2"`, `"Không tìm thấy đường dẫn này"`), `/uploads-v2` và `/` đều load sạch không console error (bước click xóa lặp lại trên trình duyệt bị block do server tool của `webview_browser` restart đổi schema bỏ `setInputFiles`; đã bù xác minh `DELETE` + cleanup `charged_bytes == 0` và restart idempotent bằng Compose/API).

### Evidence G3 (07/12/2026)

- **Benchmark 1024 MiB (1 GiB) + Mixed Load trên `dfs-v2-local` (`backend/scripts/benchmark_v2.py`):**
  - Lệnh: `.\backend\.venv\Scripts\python.exe backend\scripts\benchmark_v2.py --size-mib 1024 --chunk-mib 8 --concurrency 4 --report-path backend\.runtime\v2-g3\benchmark_report.json`
  - Kết quả (`128` parts × `8 MiB`, `RF=2`, `min_distinct_domains=2`, `concurrency=4`):
    - **Upload:** `18.547s` (**55.21 MiB/s**)
    - **Finalize SHA-256 (Worker):** `62.813s`
    - **Download streaming (full 1024 MiB, SHA-256 khớp):** TTFB **78.0 ms**, tổng `31.047s` (**32.98 MiB/s**)
    - **Mixed concurrent load (2 uploads 2 MiB + 2 Range reads 1 MiB + 20 dashboard polls `/cluster`, `/nodes`, `/files`):** `1.953s`, latency dashboard **p50 32.0 ms / p95 109.0 ms**
    - **Cleanup sau DELETE:** `cleanup_charged_bytes = 0`
  - **RSS theo từng role (`process_resident_memory_bytes` / `/proc/<pid>/statm` — baseline → after upload/finalize → after download/mixed):**
    - `api`: `92,905,472` → `92,864,512` → `92,958,720` bytes (~88.6 MiB)
    - `internal`: `92,729,344` → `92,766,208` → `92,811,264` bytes (~88.5 MiB)
    - `transfer`: `126,836,736` → `137,428,992` → `134,664,192` bytes (~131.1 MiB peak)
    - `worker`: `105,365,504` → `107,728,896` → `106,790,912` bytes (~102.7 MiB peak)
    - `storage-node-1`: `71,249,920` → `83,763,200` → `88,248,320` bytes (~84.2 MiB)
    - `storage-node-2`: `66,129,920` → `84,520,960` → `86,372,352` bytes (~82.4 MiB)
    - `storage-node-3`: `47,259,648` → `47,259,648` → `47,259,648` bytes (~45.1 MiB)
    - Toàn bộ tiến trình giữ RSS ổn định mức 45–132 MiB khi xử lý tệp 1024 MiB (`RF=2`).
- **Multi-host LAN V2 (`deploy/compose.v2-machine-a.yml`, `deploy/compose.v2-machine-b.yml`):**
  - `config -q` hợp lệ cho cả Machine A và Machine B; biến môi trường dùng prefix `V2_` để cách ly hoàn toàn với `deploy/.env` của V1.
  - **Diễn tập hai stack tách biệt (`dfs-v2-machine-b` + `dfs-v2-machine-a` qua cổng gRPC host `50062`/`50063`, gateway VM `192.168.16.1`, và ingress `18081`):**
    - `v2-init` kích hoạt đủ `node-1` (`machine_A`), `node-2` & `node-3` (`machine_B`), `configured_domains=2`, `active_domains=2`.
    - Upload `16,800,000` bytes (`3` chunks): toàn bộ 3 chunk đặt replica trên đủ cả `['machine_A', 'machine_B']`; download khớp từng byte; `DELETE` thu hồi về `charged_bytes=0`; dọn sạch hai stack rehearsal (`down -v`).
    - *(Lưu ý phạm vi: diễn tập chạy qua gateway giữa hai network Docker trên cùng một Docker host; HA database / backup restore và mở rộng benchmark `10 GiB` + `16` phiên song song trên `dfs-v2-ha` xem tại [Evidence H5 mở rộng](V2_H_IMPLEMENTATION_PLAN.md#evidence-h5-mở-rộng--10-gib-16-phiên-đồng-thời-browser-e2e-ha--full-cli-drill-08122026).)*
