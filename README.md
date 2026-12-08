# Distributed File Storage (V2)

Hệ thống lưu trữ tệp phân tán kiến trúc **V2** hỗ trợ tệp lớn (1–10 GiB+), upload có thể tiếp tục (pre-hash Web Worker + resumable parts), streaming download / HTTP `Range`, nhân bản theo failure domain (`RF=2`), tự động phát hiện/repair/scrub và triển khai **HA đồng bộ** (Patroni + etcd + PostgreSQL 16 + HAProxy).

> **Lưu ý về V1:** Kiến trúc V1 cũ (M0–M6) đã ngừng sử dụng và được chuyển vào [legacy/v1/](legacy/v1/README.md) (đồng thời gắn git tag `v1-final` để tra cứu lịch sử). Toàn bộ hệ thống hoạt động trên nhánh `main` là **V2**.

## Kiến trúc tổng quan

```text
React SPA (Web Worker SHA-256)
   │
   ├── Control / Catalog / Observability (/api/v2/...) ──▶ Ingress ──▶ API instances ──▶ PostgreSQL 16 (hoặc Patroni HA)
   │                                                                        ▲
   └── Streaming Upload / Download Bytes (/api/v2/...) ──▶ Ingress ──▶ Transfer instances
                                                                            │ (gRPC streaming)
   Worker instances (finalize, reconcile, cleanup, health, repair, scrub) ──┼──▶ Storage Nodes (SQLite ledger + POSIX chunks)
```

- **Kho dùng chung:** Không tài khoản/đăng nhập hay quota theo người dùng; tập trung vào tính đúng của giao thức lưu trữ phân tán, capacity ledger bền vững, fencing theo generation/incarnation/epoch và phục hồi sự cố.
- **Đặc tả & kế hoạch V2 (Mốc A → H):** xem [docs/README.md](docs/README.md).

## Cấu trúc repository

```text
backend/
  metadata/v2/    # FastAPI public/internal API, PostgreSQL ledger/repository, Worker, observability, recovery
  storage/v2/     # gRPC streaming Storage Node, SQLite local ledger, fencing & maintenance
  transfer/v2/    # Streaming upload/download data plane, HTTP Range/ETag, read/delete lease
  contracts/      # Protobuf gRPC V2 (v2_storage.proto)
  generated/      # Python gRPC stubs V2
  scripts/        # Bootstrap, migrate, backup/recovery CLI, benchmark & HA verification drills
  tests/          # Unit & integration test suites V2
frontend/         # React 19 / Vite SPA (/, /cluster, /files/:fileId, /uploads-v2)
deploy/           # Dockerfiles, Nginx/HAProxy configs, Patroni HA, Compose local / multi-host / HA / tests
docs/             # Đặc tả, ADR, kế hoạch và bằng chứng nghiệm thu V2 (A–H)
legacy/v1/        # Mã nguồn, deploy, tests và tài liệu V1 cũ (OUTDATED — chỉ lưu trữ lịch sử)
```

## Khởi chạy nhanh (Docker)

Chạy các lệnh Docker từ thư mục gốc repository.

### 1. Stack V2 cục bộ (khuyến nghị để chạy thử / phát triển)

Gồm `postgres`, `storage-node-1..3` (3 failure domain), `v2-init`, `api`, `internal`, `worker`, `transfer` và `ingress` (SPA + Nginx) trên cổng **`http://127.0.0.1:18080`**:

```powershell
docker compose -f deploy/compose.v2-local.yml up -d --build --wait
```

Mở trình duyệt tại `http://127.0.0.1:18080` (upload/catalog `/`, quan sát cụm `/cluster`, chi tiết tệp `/files/:fileId`).

Dừng stack (giữ dữ liệu):

```powershell
docker compose -f deploy/compose.v2-local.yml down
```

### 2. Stack V2 HA đầy đủ (Patroni + 3×etcd + 3×PostgreSQL 16 + 2×HAProxy + 2×stateless)

Chạy stack HA trên cổng **`http://127.0.0.1:18090`** (cách ly hoàn toàn với `dfs-v2-local`):

```powershell
docker compose --env-file deploy/.env.v2-ha.example -f deploy/compose.v2-ha.yml up -d --build --wait
```

Dừng và dọn stack HA tạm:

```powershell
docker compose --env-file deploy/.env.v2-ha.example -f deploy/compose.v2-ha.yml down -v
```

### 3. Triển khai nhiều máy (Multi-host LAN)

- **Máy B (Storage `node-2`, `node-3`):** copy `deploy/.env.v2-machine-b.example` → `deploy/.env.v2-machine-b`, chỉnh IP/biến môi trường và chạy `docker compose --env-file deploy/.env.v2-machine-b -f deploy/compose.v2-machine-b.yml up -d --build --wait`.
- **Máy A (Control plane + `node-1` + Ingress):** copy `deploy/.env.v2-machine-a.example` → `deploy/.env.v2-machine-a`, cấu hình địa chỉ máy B và chạy `docker compose --env-file deploy/.env.v2-machine-a -f deploy/compose.v2-machine-a.yml up -d --build --wait`.
- Mở rộng sang 3 host vật lý HA (`watchdog` + `keepalived` VRRP): xem [docs/V2_H_IMPLEMENTATION_PLAN.md](docs/V2_H_IMPLEMENTATION_PLAN.md#32-hướng-dẫn-ánh-xạ-sang-3-host-vật-lý--vm-lan-chịu-mất-1-máy-vật-lý).

## Thiết lập môi trường phát triển & Kiểm thử

### Backend (Python 3.12)

Khởi tạo `.venv` trên Windows:

```powershell
powershell -ExecutionPolicy Bypass -File backend/scripts/setup.ps1
```

Kiểm tra hợp đồng proto và lint/format từ `backend/`:

```powershell
.\.venv\Scripts\python.exe scripts/check_v2_contract.py
.\.venv\Scripts\python.exe -m ruff check metadata storage transfer scripts tests
.\.venv\Scripts\python.exe -m ruff format --check metadata storage transfer scripts tests
```

Chạy bộ test tích hợp V2 trên Docker Linux + PostgreSQL 16 (từ root repo):

```powershell
docker compose -f deploy/compose.v2-metadata-tests.yml -f deploy/compose.v2-tests.yml -f deploy/compose.v2-http-tests.yml up -d --wait postgres
docker compose -f deploy/compose.v2-metadata-tests.yml -f deploy/compose.v2-tests.yml -f deploy/compose.v2-http-tests.yml build tests
docker compose -f deploy/compose.v2-metadata-tests.yml -f deploy/compose.v2-tests.yml -f deploy/compose.v2-http-tests.yml run --rm --no-deps tests python -m pytest -v tests/test_v2_ledger.py tests/test_v2_streaming.py tests/test_v2_e3.py tests/test_v2_f4.py tests/test_v2_g1.py tests/test_v2_h1.py tests/test_v2_h1_integration.py tests/test_v2_g1_integration.py tests/test_v2_e1_integration.py tests/test_v2_h4_backup_recovery.py tests/test_v2_b4.py tests/test_v2_d3.py
```

### Frontend (Node 22 / Vite)

Từ `frontend/`:

```powershell
npm ci
npm run lint
npm run build
```

Dev server (proxy `/api/v2` sang `http://127.0.0.1:18080`):

```powershell
npm run dev
```

Chi tiết toàn bộ lệnh kiểm thử, benchmark (1 GiB / 10 GiB / 16 phiên đồng thời) và diễn tập failover/PITR/recovery xem tại [docs/V2_LOCAL_TESTS.md](docs/V2_LOCAL_TESTS.md) và [backend/AGENTS.md](backend/AGENTS.md).

## Trạng thái hoàn thành

Lộ trình V2 **Mốc A → H** đã hoàn tất đầy đủ (gồm GitHub Actions CI tại [.github/workflows/v2-ci.yml](.github/workflows/v2-ci.yml)). Xem chi tiết tiến độ và bằng chứng kiểm chứng từng mốc trong [docs/README.md](docs/README.md).
