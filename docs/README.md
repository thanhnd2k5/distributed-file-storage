# Distributed File Storage — Bộ tài liệu V2

Hệ thống chính thức của repository là kiến trúc **V2**. Toàn bộ tài liệu và mã nguồn **V1 (M0–M6)** đã ngừng sử dụng và được lưu trữ tại [../legacy/v1/](../legacy/v1/README.md) (git tag `v1-final`).

## Đọc theo thứ tự

1. [V2_DESIGN.md](V2_DESIGN.md) — Kiến trúc tổng thể, mục tiêu, mô hình dữ liệu, upload/download streaming, fencing, capacity ledger, HA và ma trận nghiệm thu.
2. [V2_API_CONTRACTS.md](V2_API_CONTRACTS.md) — Hợp đồng public/internal REST, idempotency, upload part, complete/abort, read/delete lease và HTTP `Range`.
3. [V2_METADATA_SCHEMA.md](V2_METADATA_SCHEMA.md) — Schema logic PostgreSQL & SQLite local ledger, thứ tự khóa và ranh giới transaction.
4. [V2_CORRECTNESS.md](V2_CORRECTNESS.md) — State machines, ADR tính đúng, crash/race windows và bộ ca kiểm chứng `B01–H02`.
5. [backend/contracts/v2_storage.proto](../backend/contracts/v2_storage.proto) — Hợp đồng gRPC streaming (`dfs.storage.v2`, 7 RPC).
6. [V2_LOCAL_TESTS.md](V2_LOCAL_TESTS.md) — Hướng dẫn chạy test, benchmark, HA drills và backup/recovery tại máy phát triển.

## Tổng hợp tiến độ & bằng chứng V2 (`A → H`)

| Mốc | Nội dung chính | Tài liệu & Evidence | Trạng thái |
|---|---|---|---|
| **A** | Hợp đồng REST/gRPC streaming, schema logic, ADR correctness (`B01–H02`) | [V2_DESIGN.md §14](V2_DESIGN.md#14-mốc-a--baseline-contract-và-bàn-giao-b-22102026) | Hoàn tất (22/10/2026) |
| **B** | Storage V2 (SQLite ledger, prepare/store/inspect/delete, fencing, recovery epoch) & Metadata/capacity foundation | [V2_B_IMPLEMENTATION_PLAN.md](V2_B_IMPLEMENTATION_PLAN.md) | Hoàn tất (23/10/2026) |
| **C** | Streaming upload, Worker reconcile/cleanup/finalize, API/Transfer runtime, pre-hash/resume client `/uploads-v2` | [V2_C_IMPLEMENTATION_PLAN.md](V2_C_IMPLEMENTATION_PLAN.md), [V2_C3_RUNTIME.md](V2_C3_RUNTIME.md), [V2_C4_CLIENT.md](V2_C4_CLIENT.md) | Hoàn tất C1–C4; hạng mục tải lớn/browser C5 đã nghiệm thu bù ở G3 & H5 mở rộng |
| **D** | Streaming download, HTTP `Range`/ETag, read/delete lease và D5 nhiều instance | [V2_D_IMPLEMENTATION_PLAN.md](V2_D_IMPLEMENTATION_PLAN.md), [V2_D5_EVIDENCE.md](V2_D5_EVIDENCE.md), [V2_PRE_E_FIXES.md](V2_PRE_E_FIXES.md) | Hoàn tất (29/10/2026) |
| **E** | Admission reservation hai chiều, audit durable accounting, Worker fairness/shared read budget, E4 1/4/16 phiên & 16 stream | [V2_E_IMPLEMENTATION_PLAN.md](V2_E_IMPLEMENTATION_PLAN.md) | Hoàn tất (06/11/2026) |
| **F** | Health polling/fencing, automatic repair, node rejoin/reconcile, budgeted scrub và F5 gate nhiều process | [V2_F_IMPLEMENTATION_PLAN.md](V2_F_IMPLEMENTATION_PLAN.md) | Hoàn tất (06/12/2026) |
| **G** | Observability API (`/api/v2/nodes`, `/cluster`, `/jobs`), Prometheus `/metrics`, Web UI V2, `compose.v2-local.yml`, benchmark 1 GiB & multi-host A/B | [V2_G_IMPLEMENTATION_PLAN.md](V2_G_IMPLEMENTATION_PLAN.md) | Hoàn tất (07/12/2026) |
| **H** | PostgreSQL 16 HA đồng bộ (Patroni + 3×etcd + 3×PG16 + 2×HAProxy), Ingress/Stateless HA (`compose.v2-ha.yml`), `H02` failover/fencing, `H3`, backup + PITR + recovery epoch `B/H01`, benchmark HA 10 GiB & 16 phiên, Browser E2E HA | [V2_H_HA_ADR.md](V2_H_HA_ADR.md), [V2_H_IMPLEMENTATION_PLAN.md](V2_H_IMPLEMENTATION_PLAN.md) | Hoàn tất H1–H5 + H5 mở rộng (07–08/12/2026) |

## Tóm tắt kết quả nổi bật gần nhất (Mốc G & H)

- **Mốc H (07–08/12/2026):** Triển khai đầy đủ `deploy/compose.v2-ha.yml` (Patroni 4.0 + 3×etcd + 3×PostgreSQL 16 `synchronous_mode_strict=true` + 2×HAProxy DB router + 2×HAProxy Ingress + 2×Web/API/Internal/Transfer/Worker + `edge-lb`).
  - Gate **H02** pass cả 3 kịch bản: Primary `SIGKILL` failover đạt **`RPO=0` / `RTO=24.30s`** + `pg_rewind`; mất toàn bộ standby chặn ghi **`503`** không hạ async; cô lập mạng Primary fencing không split-brain (**`RTO=27.56s`**).
  - Gate **H3** pass upload resumable `16.5 MiB` + download/Range `206` khi tắt `ingress-1` và tắt đồng thời nửa cụm (`api-1`, `internal-1`, `transfer-1`, `pg-router-1`, `web-1`), cùng guard `413` và route nội bộ `404`.
  - Gate **H4 (`B/H01`)** pass Docker integration (`64 passed / 49.54s` cùng `d3`/`g1`/`h1`), live Patroni `pg_basebackup` (`1.984s`) + WAL PITR (`RTO 2.188s`), và **full live CLI drill** (`v2_backup.py` → Patroni PITR → `v2_cluster_recovery.py` → phục vụ lại `new_epoch` → `purge-quarantine`, `passed=true`).
  - **Benchmark HA & Browser E2E (`18090`):** **16 phiên đồng thời** (`19.296s`, `26.53 MiB/s`, `cleanup=0`), **10 GiB (`10240 MiB`)** (`32.71 MiB/s` upload / `37.68 MiB/s` download, RSS ổn định, `cleanup=0`) và Browser E2E sạch (`0` console error, `0` HTTP 4xx/5xx).
  - *(Giới hạn môi trường: toàn bộ gate H2–H4 chạy trên Docker 1 host; triển khai 3 host vật lý yêu cầu bổ sung kernel `/dev/watchdog` và `keepalived` VRRP theo [V2_H_HA_ADR.md §6](V2_H_HA_ADR.md#6-giới-hạn-failure-model-trung-thực-về-môi-trường-kiểm-chứng)).*
- **Mốc G (07/12/2026):** Hoàn tất G1–G3 — observability API zero-lock, Prometheus `/metrics` trên 4 role, Web UI V2 hoàn chỉnh, `compose.v2-local.yml` (`18080`), benchmark `1024 MiB` giữ peak RSS dưới `~132 MiB` và diễn tập tách 2 stack multi-host (`compose.v2-machine-a.yml` + `compose.v2-machine-b.yml`).

## Lưu trữ lịch sử V1

Kiến trúc V1 (M0–M6) không còn được dùng trong runtime hoặc CI. Nếu cần tham chiếu lại đặc tả hoặc kế hoạch cũ, xem [../legacy/v1/README.md](../legacy/v1/README.md) hoặc checkout git tag `v1-final`.
