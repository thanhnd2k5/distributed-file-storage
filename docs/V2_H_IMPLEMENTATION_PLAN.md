# Mốc H — HA Database/Ingress và Phục hồi Backup (V2)

Tài liệu này khóa kế hoạch triển khai, hợp đồng vận hành và bằng chứng nghiệm thu cho **Mốc H** — giai đoạn hoàn thiện HA database đồng bộ, HA ingress/control plane, backup/restore nhất quán và recovery epoch toàn cụm (`H1–H5` hoàn tất ngày 07/12/2026).

Đọc cùng [ADR V2-H](V2_H_HA_ADR.md), [thiết kế V2 §9–§11](V2_DESIGN.md), [ADR tính đúng B01–H02](V2_CORRECTNESS.md), [schema V2](V2_METADATA_SCHEMA.md) và [Mốc G](V2_G_IMPLEMENTATION_PLAN.md).

---

## 1. Nguyên tắc bất biến

1. **Cách ly hoàn toàn với V1 và V2 local:** không thay đổi schema/volumes/ports của V1 (`compose.local.yml`, cổng `8000`) hay `dfs-v2-local` (`compose.v2-local.yml`, cổng `18080`). Stack HA dùng project riêng `dfs-v2-ha` và cổng ingress riêng (`18090`, `18091`, `18092`).
2. **Đích `RPO = 0` trong failure model đồng bộ:** không bao giờ tự hạ xuống async replication khi mất standby (`synchronous_mode_strict: true`, `synchronous_commit: on`, `maximum_lag_on_failover: 0`). Mất sync standby trả `503 METADATA_UNAVAILABLE`, tuyệt đối không trả HTTP `200`/`201` giả.
3. **Fail-closed khi phục hồi backup (`B/H01`):** DB restore luôn khởi động ở `mode='RECOVERING'`, không tự chạy cleanup/repair/mutation, cấp `recovery_epoch` mới bên ngoài DB, adoption tường minh và **quarantine** mọi bytes vô chủ sau điểm backup.
4. **Không lộ bí mật/endpoint nội bộ ra public API:** giữ nguyên privacy envelope của `/api/v2/nodes`, `/api/v2/cluster`, `/api/v2/jobs`; chỉ số HA chỉ xuất qua `/metrics` nội bộ.

---

## 2. Thứ tự triển khai (`H1 → H5`)

| Giai đoạn | Phạm vi | Gate nhỏ nhất đủ | Trạng thái |
|---|---|---|---|
| **H1** | [ADR V2-H](V2_H_HA_ADR.md); `metadata/v2/db.py` (multi-host libpq, `pool_pre_ping` tách `is_pre_ping`, `pool_recycle=45` HA, eviction lỗi failover qua `weakref`, guard sync standby & chống false-positive `COMMIT`), primary-only `read_snapshot`, `JsonClient` multi-origin connect-only failover, `Worker.run()` chịu lỗi DB tạm thời, metrics HA | Ruff check/format; unit/TCP tests + focused PostgreSQL/HTTP integration (`test_v2_h1.py`, `test_v2_h1_integration.py`, regressions `test_v2_g1_integration.py`, `test_v2_e1_integration.py`) | **Hoàn tất (07/12/2026)** |
| **H2** | PostgreSQL HA stack (`deploy/Dockerfile.patroni`, `patroni.yml.tmpl`, `pg-router.cfg`, `compose.v2-ha.yml`: 3×etcd + 3×PG16 + 2×HAProxy) và gate **H02** (`verify_v2_h2_failover.py`) | `compose.v2-ha.yml config -q`; Primary `SIGKILL` failover (`RPO=0`, `RTO=24.30s`, `pg_rewind`), mất toàn bộ standby (`503`, không async), Primary network partition (fencing, `RTO=27.56s`, không split-brain) | **Hoàn tất (07/12/2026)** |
| **H3** | HA Ingress (`2×HAProxy ingress` dùng `resolvers docker`, `retry-on conn-failure`, guard 1 MiB body `413` + `2×Web SPA` + `edge-lb`), `2×API`, `2×Internal`, `2×Transfer`, `2×Worker` và gate failover stateless (`verify_v2_h3_ingress_ha.py`) | Dừng `ingress-1` giữa part 1 và dừng đồng thời `api-1`, `internal-1`, `transfer-1`, `pg-router-1`, `web-1` trước part 2, complete, streaming download 16.5 MiB và cross-chunk Range 206; guard `413` | **Hoàn tất (07/12/2026)** |
| **H4** | Backup nhất quán (`v2_backup.py`: `PGPASSWORD` env tách khỏi argv, DB + SQLite Online Backup API + verified chunks) và recovery epoch 2 pha toàn cụm (`metadata/v2/recovery.py`, `v2_cluster_recovery.py`) + gate **B/H01** (`test_v2_h4_backup_recovery.py`, `verify_v2_h4_pitr.py`) | `H01-A/B` + helper + 4 hồi quy `B4` (trong cụm **25 passed / 11.07s**) và `H01-B` live Patroni `pg_basebackup` + WAL archive PITR (`basebackup 1.984s`, `PITR RTO 2.188s`, `RECOVERING`) | **Hoàn tất (07/12/2026)** |
| **H5** | Hướng dẫn ánh xạ 3 host vật lý LAN, rà soát Ruff 17 file, kiểm tra `0` schema sót, dọn stack test tạm (`dfs-v2-ha`/`dfs-v2-tests`), xác nhận `dfs-v2-local`/V1 nguyên vẹn và chốt docs | Ruff 17 file `0` lỗi; `compose.v2-ha.yml config -q` pass; `dfs-v2-local` trên `18080` vẫn `200 ACTIVE`; tài liệu A–H đồng bộ | **Hoàn tất (07/12/2026)** |

---

## 3. Chi tiết hợp đồng kỹ thuật & Triển khai 3 host vật lý

### 3.1. Biến môi trường mới (Opt-in, tương thích ngược hoàn toàn với B–G)

| Biến môi trường | Mặc định | Ý nghĩa |
|---|---|---|
| `V2_DATABASE_URL` | Bắt buộc | Hỗ trợ cả URL đơn và multi-host libpq (`postgresql+psycopg://u:p@h1:5432,h2:5432/db?target_session_attrs=read-write`) |
| `V2_DB_HA_MODE` | `0` | Bật mặc định `target_session_attrs=read-write`, TCP keepalive chặt và `tcp_user_timeout=15000` (POSIX) |
| `V2_REQUIRE_SYNC_STANDBY` | `0` | Khi `1`: fail-fast `503 METADATA_UNAVAILABLE` nếu `pg_stat_replication` có `0` standby `streaming` ở trạng thái `sync`/`quorum`; tách `statement_timeout` khỏi pha `COMMIT` và kiểm tra `psycopg` notice hủy sync-rep |
| `V2_REQUIRE_PRIMARY_READS` | `0` | Khi `1`: `read_snapshot` xác minh `NOT pg_is_in_recovery()` |
| `V2_WAIT_FOR_SYNC_STANDBY` | `0` | Dùng cho `bootstrap_v2_cluster.py`: đợi Primary có `sync_standbys >= 1` trước khi chạy migration |
| `V2_API_URL`, `V2_INTERNAL_URL` | Bắt buộc (Transfer) | Hỗ trợ danh sách origin phân cách bởi dấu phẩy (`http://api-1:8080,http://api-2:8080`); chỉ failover khi lỗi kết nối TCP trước khi gửi byte đầu tiên |

### 3.2. Hướng dẫn ánh xạ sang 3 host vật lý / VM LAN (Chịu mất 1 máy vật lý)

Để mở rộng topology `deploy/compose.v2-ha.yml` sang 3 host LAN độc lập (`host-a`, `host-b`, `host-c`, mỗi máy một failure domain):

1. **Phân bổ dịch vụ theo failure domain:**
   - **Host A (`domain-a`):** `etcd-1`, `patroni-1`, `pg-router-1`, `storage-node-1`, `api-1`, `internal-1`, `transfer-1`, `worker-1`, `web-1`, `ingress-1` + `keepalived` (MASTER VIP).
   - **Host B (`domain-b`):** `etcd-2`, `patroni-2`, `pg-router-2`, `storage-node-2`, `api-2`, `internal-2`, `transfer-2`, `worker-2`, `web-2`, `ingress-2` + `keepalived` (BACKUP VIP).
   - **Host C (`domain-c`):** `etcd-3`, `patroni-3`, `storage-node-3` (đảm bảo quorum 2/3 cho cả `etcd`, `Patroni` và đủ 3 domain cho Storage `RF=2` tự repair khi 1 host chết).
2. **Yêu cầu bắt buộc bổ sung trên host Linux thật (không giả lập được trong Docker Desktop 1 máy):**
   - **Kernel Watchdog (STONITH):** nạp module `softdog` hoặc hardware watchdog (`/dev/watchdog`) trên cả 3 host, gắn `--device /dev/watchdog` vào container Patroni và cấu hình `watchdog: mode: required` trong `patroni.yml` để ép reboot/fencing cứng nếu tiến trình Patroni/kernel bị treo.
   - **WAL Archive tách biệt:** đặt thư mục WAL archive trên NFS/storage chia sẻ dự phòng hoặc đẩy sang kho backup ngoài host DB (tránh mất cả WAL archive nếu host đơn lẻ hỏng đĩa).
   - **Ingress VIP:** thay container `edge-lb` đơn bằng cặp `keepalived` VRRP trên Host A/B (hoặc L4 LB phần cứng/mạng ngoài) cùng chia sẻ địa chỉ VIP trỏ về `ingress-1`/`ingress-2`.
   - **Mạng nội bộ:** cô lập các cổng `2379/2380` (etcd), `5432/8008` (PostgreSQL/Patroni), `50061–50063` (gRPC Storage), `8080` (`internal`/`api`/`transfer`/`worker`) trên VLAN/firewall nội bộ, chỉ mở cổng HTTP/HTTPS của Ingress ra LAN khách.

---

## 4. Tiến độ và Evidence

### Evidence H1 (07/12/2026)

- **Native Windows (`.venv`, Python 3.12.14):**
  - `pytest -v tests/test_v2_h1.py`: **8 passed in 4.80s** (parse single/multi-host libpq URL, `env_flag`, nhận diện warning `SyncRepWaitForLSN`, pool invalidation khi gặp `SQLSTATE 25006` + đếm `engine_failover_disconnects`, bỏ qua `is_pre_ping=True`, `pool_recycle=45` mặc định ở HA mode, GC sạch qua `weakref`, `JsonClient` connect-only failover, `Worker.run()` sống sót qua lỗi DB tạm thời).
  - `pytest -v tests/test_v2_h1.py tests/test_v2_h4_backup_recovery.py -k "not h01_a and not h01_b"`: **9 passed in 4.82s** (bổ sung kiểm tra `parse_volume_mappings` và tách `PGPASSWORD` khỏi URL CLI của `_pg_dump_invocation`).
- **Focused Docker Linux + PostgreSQL 16 (`dfs-v2-http-tests:dev`):**
  ```powershell
  docker compose -f deploy/compose.v2-metadata-tests.yml -f deploy/compose.v2-tests.yml -f deploy/compose.v2-http-tests.yml build tests
  docker compose -f deploy/compose.v2-metadata-tests.yml -f deploy/compose.v2-tests.yml -f deploy/compose.v2-http-tests.yml up -d --wait postgres
  docker compose -f deploy/compose.v2-metadata-tests.yml -f deploy/compose.v2-tests.yml -f deploy/compose.v2-http-tests.yml run --rm --no-deps tests python -m pytest -v tests/test_v2_h1.py tests/test_v2_h1_integration.py tests/test_v2_g1_integration.py tests/test_v2_e1_integration.py tests/test_v2_h4_backup_recovery.py tests/test_v2_b4.py
  ```
  Kết quả: **25 passed in 11.07s**, `0` failed, `0` skipped — bao gồm wire-level `psycopg` `NoticeHandler`, `V2_REQUIRE_SYNC_STANDBY` fail-fast `503`, `read_snapshot` primary-only, toàn bộ hồi quy G1/E1/B4 và trọn bộ B/H01 (`H01-A` + `H01-B`).

### Evidence H2 — Gate H02 trên `dfs-v2-ha` (07/12/2026)

- **Topology:** `deploy/compose.v2-ha.yml` (3×`etcd v3.5.17`, 3×`Patroni 4.0.4` + `PostgreSQL 16.16` cấu hình `ttl=20`, `loop_wait=5`, `synchronous_mode=true`, `synchronous_mode_strict=true`, `synchronous_node_count=1`, `maximum_lag_on_failover=0`, `failsafe_mode=false`, `use_pg_rewind=true`, `archive_mode=on`; 2×`HAProxy 3.0` DB router; 3×Storage; 2×API/Internal/Transfer/Worker/Web/Ingress + `edge-lb`).
- **Lệnh kiểm chứng:**
  ```powershell
  docker compose -f deploy/compose.v2-ha.yml up -d --build --wait
  .\backend\.venv\Scripts\python.exe backend\scripts\verify_v2_h2_failover.py
  ```
  Raw report lưu tại `backend/.runtime/v2-h2/report.json` (`all_passed: true`, `cleanup_charged_bytes: 0`):
  1. **`H02-A` (Primary `SIGKILL` Failover):** `patroni-2` bị `SIGKILL` (tắt auto-restart trong cửa sổ crash) → `patroni-3` (Sync Standby) tự động promote lên Leader; **`RPO = 0` file mất** (toàn bộ 3 file đã ACK trước crash đọc lại khớp SHA-256), **`RTO = 24.297s`** (chỉ trả `ReadTimeout`/`503` trong cửa sổ bầu, sau đó `201`, không có `500` hay `200`/`201` giả). Khi `patroni-2` khởi động lại, `pg_rewind` đưa về `Replica` ở timeline `2`.
  2. **`H02-B` (Mất toàn bộ Standby — Strict Sync):** dừng cả `patroni-1` và `patroni-2`; `SHOW synchronous_standby_names` trên Leader `patroni-3` giữ chặt `"patroni-2"` (không xóa về `''` async); `POST /api/v2/uploads` và `DELETE` trả **`503 METADATA_UNAVAILABLE`**, `/api/v2/cluster` read-only vẫn trả `200` và `/metrics` báo `v2_db_sync_standbys 0`. Sau khi bật lại standby, gửi lại đúng `Idempotency-Key` trả `201` mới sạch (chứng minh không rò rỉ local commit).
  3. **`H02-C` (Cô lập mạng Primary cũ — Fencing & Zero Split-Brain):** `docker network disconnect dfs-v2-ha_v2-ha-net dfs-v2-ha-patroni-3-1` → phần đa số bầu `patroni-2` làm Leader mới và nhận upload đầy đủ với **`RTO = 27.563s`**; `patroni-3` cô lập bị Patroni fencing (`postgres` dừng/demote, không thể ghi — 0 split-brain); khi nối lại mạng, `patroni-3` tự `pg_rewind` lên timeline `3`, lag `0 MB`, đồng bộ đầy đủ file mới tạo trong lúc partition.
- **Lỗi thực tế đã phát hiện và sửa ngay trong H2:** lượt đầu cho thấy `Worker.run()` dừng hẳn luồng nền khi gặp `OperationalError` trong lúc failover; đã sửa [worker.py](file:///d:/distributed-file-storage/backend/metadata/v2/worker.py#L749-L779) chịu lỗi DB tạm thời (vẫn fail-closed với `RECOVERY_REQUIRED`) và bổ sung unit test vào `test_v2_h1.py`.

### Evidence H3 — Ingress & Stateless HA trên `dfs-v2-ha` (07/12/2026)

- **Lệnh kiểm chứng:**
  ```powershell
  .\backend\.venv\Scripts\python.exe backend\scripts\verify_v2_h3_ingress_ha.py
  ```
  Raw report lưu tại `backend/.runtime/v2-h3/report.json` (`all_passed: true`, `cleanup_charged_bytes: 0`):
  - Tệp `16.5 MiB` (`17,301,504` bytes, 3 part): Part 0 (`200 VERIFIED`) khi cụm đủ; dừng `ingress-1` → Part 1 (`200 VERIFIED`) qua `ingress-2`; dừng đồng thời **`api-1`, `internal-1`, `transfer-1`, `pg-router-1`, `web-1`** → SPA `/` vẫn `200`, Part 2 trả **`200 VERIFIED` ngay lượt đầu**, `complete` → `COMPLETED`, streaming full `GET` khớp SHA-256 và cross-chunk `Range` trả `206` (`32` bytes khớp từng byte).
  - Các đường dẫn nội bộ `/internal/v2/downloads` và `/metrics` qua public edge giữ chặt `404`; request vượt 1 MiB không phải upload part (`POST /api/v2/uploads`) trả `413 PAYLOAD_TOO_LARGE` ngay tại HAProxy ingress.
- **Cải tiến hạ tầng thực tế phát hiện trong H3:** thay Nginx open-source `upstream` tĩnh bằng **HAProxy 3.0** (`deploy/haproxy/v2-ingress.cfg`) dùng `resolvers docker` + active healthcheck `GET /health/live` + `track` dùng chung upload/download và `retries 0` cho streaming PUT, loại bỏ hoàn toàn lỗi cache IP cũ khi container khởi động lại đổi IP và tránh đụng trần 2 slot `/health/ready`.

### Evidence H4 — Backup/Restore nhất quán, PITR & Recovery Epoch `B/H01` (07/12/2026)

- **Gate `H01-A` + `H01-B` mở rộng + hồi quy `B4` (Docker Linux + PostgreSQL 16 + 3 gRPC Storage + POSIX SQLite WAL):**
  Chạy gộp trong bộ **25 passed in 11.07s** ở trên (`tests/test_v2_h4_backup_recovery.py` + `tests/test_v2_b4.py`, `0` failed, `0` warnings). Xác minh:
  - Backup nhất quán (metadata snapshot + SQLite Online Backup API `sqlite3.Connection.backup()` + copy & verify SHA-256 từng chunk; `v2_backup` validate schema và tách `PGPASSWORD` sang env thay vì argv).
  - Restore DB cũ + `enter_db_recovery_mode()` (`RECOVERING`) chặn mọi thao tác `old_epoch` (`RECOVERY_REQUIRED`), từ chối schema không hợp lệ.
  - `reconcile_restored_cluster` sang `new_epoch`: kích hoạt hai pha (`_reconcile_storage_volumes` kiểm chuẩn/adopt toàn bộ volume trước `activate_epoch`), hỗ trợ retry idempotent sau crash giữa Phase 2/Phase 3; File A `adopt` đọc lại khớp SHA-256; File B (đã xóa bytes sau backup) báo rõ trong `available_files_lost`; File E (hỏng 1 replica sau backup) báo `available_files_degraded` và được Worker tự `REPAIR` lại `RF=2` trên 2 domain dưới `new_epoch`; phiên `OPEN` (`S0`), phiên `FINALIZING` + job `FINALIZE` (theo `file_id`), allocation repair `RESERVED` trên file `AVAILABLE` và các `write_attempts` mở đều đóng sạch sang `CLOSED`/`DELETE_PENDING` và giải phóng `charged_bytes`; download lease cũ được đóng; **File C** (upload sau backup) bị **quarantine nguyên vẹn trên đĩa** và khấu trừ `quarantined_bytes_by_node` vào `node_budgets.allocatable_bytes`; `node_budgets.charged_bytes` và `admission_counters.held_count` khớp tuyệt đối; lệnh tường minh `purge_quarantined_allocations` từ chối active epoch và chỉ dọn đúng orphan `old_epoch`.
- **Gate `H01-B` (Live Patroni `pg_basebackup` + WAL archive PITR trên `dfs-v2-ha`):**
  ```powershell
  .\backend\.venv\Scripts\python.exe backend\scripts\verify_v2_h4_pitr.py
  ```
  Report kiểm chứng (`passed: true`):
  - `leader: patroni-2`, `basebackup_seconds: 1.984s`, `recovery_target_time_utc: 2026-12-07 16:59:02.173702+00`, `pitr_replay_rto_seconds: 2.188s`.
  - DB khôi phục dừng chính xác tại `T1`: `restored_cluster_mode = 'RECOVERING'`, File A (trước `T1`) giữ `AVAILABLE`, File C (sau `T1`) trả `0` dòng.

### Evidence H5 — Vệ sinh, Rà soát & Cách ly (07/12/2026)

- `ruff check` và `ruff format --check` trên 7 file Python đã sửa trong đợt rà soát (cùng kiểm tra cấu hình `compose.v2-ha.yml` và `haproxy -c`): **0 errors**, `7 files already formatted`.
- `docker compose --env-file deploy/.env.v2-ha.example -f deploy/compose.v2-ha.yml config -q` và `haproxy -c -f` (`pg-router.cfg`, `v2-ingress.cfg`): hợp lệ (`exit 0`).
- Kiểm tra PostgreSQL test trước khi dừng: **`0` schema `test_v2_%`** còn sót.
- Đã dọn sạch stack test tạm (`dfs-v2-ha` `down -v`, `dfs-v2-tests` `down`); xác nhận `dfs-v2-local` trên `http://127.0.0.1:18080` hoàn toàn nguyên vẹn (`200 ACTIVE`), không ảnh hưởng V1.

### Evidence H5 Mở rộng — 10 GiB, 16 phiên đồng thời, Browser E2E HA & Full CLI Drill (08/12/2026)

- **Benchmark HA quy mô lớn (`backend/scripts/benchmark_v2.py` trên `dfs-v2-ha` qua `http://127.0.0.1:18090`, `V2_NODE_BUDGET_BYTES=32212254720`):**
  - **16 phiên đồng thời (`--parallel-sessions 16 --session-size-mib 16 --chunk-mib 8 --concurrency 4`, `RF=2`):** `wall_seconds=19.296s`, `aggregate_rw_mib_per_s=26.53 MiB/s`, `session_p50_s=14.984s`, `session_p95_s=19.203s`, dashboard polls `p50=110.0 ms / p95=328.0 ms`, `admission_backpressure_retries=1`, peak RSS `transfer-1` `118,083,584` bytes (~112.6 MiB) / `storage-node-1` `15,396,864` bytes (~14.7 MiB), `cleanup_charged_bytes=0`.
  - **10 GiB (`10240 MiB`, `1280` parts × `8 MiB`, `concurrency=4`, `RF=2`):** upload `313.047s` (`32.71 MiB/s`), finalize SHA-256 `428.813s`, download streaming TTFB `171.0 ms` / tổng `271.75s` (`37.68 MiB/s`, khớp SHA-256), mixed load `2.781s` (dashboard `p50=148.5 ms / p95=532.0 ms`), RSS sau workload ổn định (`transfer-1` `85,557,248` bytes, `worker-2` `92,368,896` bytes, `storage-node-3` `15,368,192` bytes), `cleanup_charged_bytes=0`.
- **Browser E2E trên HA ingress (`http://127.0.0.1:18090`) & sửa lỗi React `/uploads-v2`:**
  - Sửa 2 lỗi truyền `SyntheticBaseEvent` từ `onClick` làm tham số trong `frontend/src/app/pages/storageV2/index.jsx` (`onClick={() => flow.resume()}`, `onClick={() => flow.newUpload()}`) và `frontend/src/app/pages/storageV2/hooks/useV2Upload.js` (guard DOM/React event và callback). `npm run lint` (`0` errors, 2 warnings có sẵn ở `PreviewImg.jsx` & `Table/index.jsx`) và `npm run build` pass; rebuild `web-1`/`web-2`.
  - Xác minh E2E qua `browser` subagent: `/uploads-v2` upload `ha_browser_e2e.bin` (`491,520` bytes / `480 KiB`) → `COMPLETED`/`AVAILABLE`, catalog `/` + chi tiết `/files/:fileId` hiển thị 2 replica `VERIFIED` (`node-1`/`node-2`), `DELETE` trả `202 DELETING` → `0 byte` charged, `"Phiên mới"` reset sạch, `0` alert, `0` console error, `0` HTTP 4xx/5xx.
- **Sửa lỗi `catalog_manifest` hậu repair & Full Operational Recovery Drill (`backend/scripts/verify_v2_h4_full_drill.py`):**
  - Sửa `metadata/v2/repository.py` (`catalog_manifest` phục vụ `GET /api/v2/files/{file}/chunks` và File Detail UI): ưu tiên `is_healthy DESC` trong subquery `LIMIT :rf` rồi giữ `ORDER BY node_id, allocation_id` bên ngoài để replica `VERIFIED` mới được auto-repair trên `node-3` (`new_epoch`) không bị che bởi dòng `CORRUPT` `STORED` cũ trên `node-1`; thêm assertion hồi quy trong `tests/test_v2_h4_backup_recovery.py`.
  - Bộ Docker Linux/PostgreSQL (`test_v2_d3.py`, `test_v2_h4_backup_recovery.py`, `test_v2_g1_integration.py`, `test_v2_h1_integration.py`): **64 passed in 49.54s**.
  - Chạy drill vận hành CLI end-to-end trên `dfs-v2-ha` sống (`v2_backup.py` → Patroni `pg_basebackup` + WAL PITR → `v2_cluster_recovery.py enter-recovery` → `reconcile` (`reconciled_nodes=["node-1","node-2","node-3"]`, `intact_count=1`, `degraded_count=1`, `lost_count=1`, `quarantined_bytes=114688`) → phục vụ dưới `new_epoch` (`verified_a=true`, `repaired_e=true`, `orphan_c_absent=true`) → `purge-quarantine` (`reclaimed_bytes=57344`)): **`passed: true`**. Dọn sạch stack/volume `dfs-v2-ha` và `dfs-v2-tests` (`down -v`).
- *(Giới hạn môi trường giữ nguyên theo [ADR V2-H §6](V2_H_HA_ADR.md#6-giới-hạn-failure-model-trung-thực-về-môi-trường-kiểm-chứng): toàn bộ gate H2–H4 chạy trên Docker Desktop 1 host, không thay thế diễn tập 3 host vật lý với hardware `watchdog` và `keepalived` VRRP.)*
