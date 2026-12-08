# ADR V2-H — Kiến trúc PostgreSQL HA đồng bộ, Ingress HA và Phục hồi Backup

**Ngày:** 07/12/2026  
**Trạng thái:** Chốt làm chuẩn triển khai Mốc H  
**Tham chiếu:** [V2_DESIGN.md §9–§11](V2_DESIGN.md), [V2_CORRECTNESS.md §4–§5](V2_CORRECTNESS.md), [V2_METADATA_SCHEMA.md](V2_METADATA_SCHEMA.md).

---

## 1. Bối cảnh và vấn đề cần giải quyết

Đến hết Mốc G, kiến trúc V2 đã tách biệt hoàn toàn với V1 và vận hành được nhiều instance stateless (`api`, `internal`, `transfer`, `worker`) cùng 3 Storage nodes trên nhiều failure domain. Tuy nhiên cụm vẫn còn hai điểm lỗi đơn (SPOF) và một quy trình thảm họa chưa nghiệm thu toàn trình:

1. **PostgreSQL đơn lẻ:** mất host/container DB làm gián đoạn toàn bộ control plane và có nguy cơ mất metadata chưa sao lưu.
2. **Ingress đơn lẻ:** một tiến trình Nginx duy nhất đứng trước API và Transfer.
3. **Phục hồi backup toàn cụm (`B/H01`):** Mốc B mới xây dựng các hook cục bộ trên từng Storage volume (`v2_storage_maintenance.py` + `cluster_control.mode='RECOVERING'`), chưa có công cụ backup nhất quán (PostgreSQL + WAL + SQLite ledger + chunk bytes) và quy trình đối soát/recovery epoch toàn cụm có bằng chứng thực thi.

---

## 2. Quyết định 1 — Chọn công cụ PostgreSQL HA và Topology

### Phương án xem xét

| Phương án | Đánh giá | Quyết định |
|---|---|---|
| Tự viết leader election / failover script | Vi phạm yêu cầu [V2_DESIGN.md §9](V2_DESIGN.md) ("không tự xây consensus protocol cho database"); rủi ro cao về split-brain | Loại |
| `repmgr` | Cơ chế witness truyền thống yếu hơn Raft DCS khi network partition bất đối xứng; cấu hình strict synchronous failover phức tạp | Loại |
| Kubernetes + CloudNativePG | Quá nặng so với hạ tầng Docker Compose của dự án | Loại |
| **Patroni + 3-node etcd (Raft) + PostgreSQL 16 (3 node) + 2×HAProxy** | Chuẩn công nghiệp cho PostgreSQL HA, hỗ trợ sẵn `synchronous_mode_strict`, `maximum_lag_on_failover: 0`, `use_pg_rewind`, chạy tái lập được bằng Docker Compose và tách sang 3 host vật lý LAN | **Chọn** |

### Topology chốt cho Mốc H

- **DCS (Distributed Configuration Store):** `3×etcd` (`etcd-1`, `etcd-2`, `etcd-3`, quorum = 2/3).
- **PostgreSQL 16 + Patroni:** `3` node gán 3 failure domain (`patroni-1`/`domain-a`, `patroni-2`/`domain-b`, `patroni-3`/`domain-c`):
  - Bình thường: `1 Primary + 1 Sync Standby + 1 Standby dự phòng`.
  - Mất `1` node DB bất kỳ (Primary hoặc Standby): 2 node còn lại vẫn giữ được `1 Primary + 1 Sync Standby` và duy trì `RPO = 0`.
  - Mất `2` node Standby (còn 1 Primary cô độc — kịch bản **H02**): `synchronous_mode_strict: true` giữ `synchronous_standby_names = '*'`, chặn mọi ghi mới để không hạ xuống async.
- **DB Routing HA:** `2×HAProxy` (`pg-router-1`, `pg-router-2`) kiểm tra Patroni REST API `GET /primary` (`HTTP 200`, `on-marked-down shutdown-sessions`), kết hợp **libpq multi-host** (`pg-router-1:5432,pg-router-2:5432` với `target_session_attrs=read-write`) từ phía ứng dụng Python (`psycopg 3`).

---

## 3. Quyết định 2 — Chính sách Durability, Sync-Commit Safety và Fencing

### Cấu hình Patroni & PostgreSQL bắt buộc

- `synchronous_mode: true`
- `synchronous_mode_strict: true`
- `synchronous_node_count: 1`
- `synchronous_commit: on` (đảm bảo standby đã nhận và flush WAL bền vững trước khi ACK)
- `maximum_lag_on_failover: 0` (chỉ promote standby đồng bộ giữ đủ WAL đã ACK)
- `failsafe_mode: false` (ưu tiên fencing chặt khi Primary mất liên lạc với etcd quorum)
- `use_pg_rewind: true`, `use_slots: true`, `wal_level: replica`, `wal_log_hints: on`, `data-checksums`
- `archive_mode: on` (ghi WAL archive ra vùng lưu trữ riêng để hỗ trợ PITR)
- Role ứng dụng `dfs_v2` **không** là superuser; chỉ được cấp thêm quyền đọc tối thiểu `pg_read_all_stats` để kiểm tra `pg_stat_replication`.

### Khắc phục bẫy `SyncRepWaitForLSN` + `statement_timeout` của PostgreSQL

Trong PostgreSQL, lệnh `COMMIT` thực hiện ghi WAL cục bộ **trước** khi vào `SyncRepWaitForLSN` để chờ standby xác nhận. Nếu `statement_timeout` hoặc query cancel ngắt đúng pha này, PostgreSQL phát `WARNING: canceling wait for synchronous replication due to user request` và **trả về `COMMIT` thành công cục bộ** thay vì lỗi. Nếu ứng dụng không phòng vệ, API có thể trả HTTP `200`/`201` cho một mutation chưa hề được nhân bản sang standby.

Mốc H áp dụng phòng vệ **3 lớp** trong `backend/metadata/v2/db.py` và `repository.py`:

1. **Fail-fast pre-check (`V2_REQUIRE_SYNC_STANDBY=1`):** Trước khi commit giao dịch ghi, kiểm tra `pg_stat_replication` có ít nhất 1 standby ở trạng thái `state = 'streaming'` và `sync_state IN ('sync', 'quorum')`. Nếu bằng `0`, chủ động `ROLLBACK` ngay trước khi sinh commit WAL và trả `503 METADATA_UNAVAILABLE`.
2. **Tách `statement_timeout` khỏi pha `COMMIT`:** Giữ `SET LOCAL statement_timeout='10s'` cho toàn bộ câu lệnh trong thân transaction, sau đó đặt `SET LOCAL statement_timeout='0'` ngay trước `trans.commit()` khi bật `V2_REQUIRE_SYNC_STANDBY=1`. Nếu standby chết đúng khoảnh khắc `COMMIT` (TOCTOU), kết nối sẽ bị ngắt bởi HAProxy `timeout server` / `tcp_user_timeout` → trả `503 METADATA_UNAVAILABLE` (outcome chưa biết, client đối soát bằng `Idempotency-Key`), không bị query cancel thành local commit.
3. **Bắt `psycopg` `NoticeHandler`:** Đăng ký `add_notice_handler` trên mọi kết nối DB. Nếu PostgreSQL phát bất kỳ `WARNING` nào chứa chuỗi hủy chờ synchronous replication, tầng DB vô hiệu hóa kết nối (`invalidate()`) và ép raise `DomainError("METADATA_UNAVAILABLE")` (`503`), tuyệt đối không trả thành công giả.

### Xử lý pool sau Failover

- Bật `pool_pre_ping=True`, `pool_recycle=45` ở chế độ HA / multi-host (`300` mặc định cho single-host) kết hợp `timeout client/server 60s` trên `pg-router` để pool chủ động thay kết nối nhàn rỗi trước khi HAProxy cắt idle socket.
- Bỏ qua các sự kiện ngắt kết nối phát sinh từ `is_pre_ping=True` trong `handle_error` (SQLAlchemy chỉ thay đúng kết nối nhàn rỗi chết đó, không xóa toàn bộ pool khỏe mạnh hay tăng giả chỉ số failover). Với lỗi truy vấn thật mang SQLSTATE chuyển vai trò / mất primary (`25006` `ReadOnlySqlTransaction`, `57P01`, `57P02`, `57P03`, `08xxx`), đánh dấu `is_disconnect=True` để loại bỏ ngay kết nối cũ tới primary bị demote và dùng `weakref` tránh giữ tham chiếu vòng.
- `read_snapshot` (`observability.py`) khi bật `V2_REQUIRE_PRIMARY_READS=1` xác minh `NOT pg_is_in_recovery()` để không đọc nhầm snapshot tụt WAL từ standby.

---

## 4. Quyết định 3 — HA lớp Ingress và dịch vụ Stateless

- Chạy tối thiểu `2×Ingress (HAProxy 3.0)`, `2×Web SPA (Nginx static)`, `2×API`, `2×Internal`, `2×Transfer`, `2×Worker`.
- Chọn **HAProxy 3.0** cho tầng `ingress-1`/`ingress-2` (thay vì Nginx open-source `upstream` cố định IP) vì HAProxy hỗ trợ `resolvers docker` (tự làm mới DNS khi container dừng/khởi động lại đổi IP), active healthcheck `GET /health/live` (`inter 1s`, `fall 2`, dùng `track` chung giữa upload/download để không đụng trần 2 slot của `/health/ready`) và streaming body không đệm đĩa.
- Giữ chặt **`retries 0`** trên backend `v2_transfer_upload` (`PUT /api/v2/uploads/*/parts/*`) để không bao giờ tự replay streaming upload không idempotent; các route `/internal/` và `/metrics` trả `404` ngay tại ingress.
- `JsonClient` (`backend/metadata/v2/http.py`) hỗ trợ danh sách nhiều origin phân cách dấu phẩy (`V2_API_URL`, `V2_INTERNAL_URL`) với chính sách chặt: **chỉ chuyển origin kế tiếp khi lỗi kết nối TCP xảy ra trước khi gửi byte đầu tiên**; một khi đã gửi dữ liệu, mọi lỗi đều là outcome chưa biết (`METADATA_UNAVAILABLE`), tuyệt đối không tự replay.
- `Worker.run()` bắt lỗi kết nối DB tạm thời (`SQLAlchemyError` và `DomainError("METADATA_UNAVAILABLE")`) để giữ vòng lặp sống qua cửa sổ failover và tự động tiếp tục nhận việc khi Primary mới lên, đồng thời **vẫn fail-closed** (dừng luồng ngay) khi gặp `DomainError("RECOVERY_REQUIRED")`.
- Trước 2 Ingress đặt lớp L4 entry (`edge-lb` HAProxy trong Docker rehearsal; trên hạ tầng nhiều máy vật lý thay bằng `keepalived` VRRP VIP hoặc external L4 LB).

---

## 5. Quyết định 4 — Backup/Restore nhất quán và Recovery Epoch (`B/H01`)

- **Gói backup độc lập trên filesystem** (không thêm MinIO/S3 ngoài, giữ đúng phạm vi `V2_DESIGN.md` §1):
  - Metadata DB: hỗ trợ cả logical dump (`pg_dump --format=custom`) và physical `pg_basebackup` + WAL archive (`v2-ha-wal-archive`) cho Point-in-Time Recovery (PITR).
  - Storage ledger: dùng **SQLite Online Backup API** (`sqlite3.Connection.backup()`), tuyệt đối không copy thô file `ledger.sqlite3` đang mở ở chế độ WAL.
  - Chunk bytes: copy các chunk tham chiếu bởi manifest `AVAILABLE` sang bundle độc lập kèm xác minh SHA-256; trong quá trình copy có thể giữ `download_lease` tạm để chống physical GC xóa mất chunk trước khi copy xong.
- **Quy trình Recovery 5 bước (`v2_cluster_recovery.py`):**
  1. Đóng ingress, dừng & cô lập toàn bộ `api`/`internal`/`transfer`/`worker`/`storage` và DB writer cũ.
  2. Restore DB (hoặc PITR) và **ép `cluster_control.mode = 'RECOVERING'`** trước khi mở kết nối DB.
  3. Cấp `new_epoch` (UUID mới lưu ngoài DB), khóa volume bằng `Ledger(..., maintenance=True)` (`flock`), chạy `begin_recovery(new_epoch)`.
  4. Đối chiếu từng allocation:
     - `AVAILABLE` + `STORED` khớp SHA-256 trên đĩa → `adopt(alloc_id, close=False)` và nâng `recovery_epoch = new_epoch`.
     - `AVAILABLE` + thiếu/sai bytes → đánh dấu `MISSING`/`CORRUPT` trong báo cáo mất mát/thiếu replica.
     - Tombstone (`DELETING`/`DELETED`) hoặc phiên terminal (`FAILED`/`ABORTED`/`EXPIRED`) → `adopt(alloc_id, close=True)` (giữ fence `DELETED`, không hồi sinh).
     - Phiên đang mở (`OPEN`/`FINALIZING`) và `download_leases` cũ → đóng về terminal (`FAILED`/`RELEASED`), reset job lease treo.
     - **Bytes có trên Storage nhưng không có trong DB restore (tạo sau điểm backup):** giữ nguyên ở `old_epoch` (**quarantine**), không tự xóa và không tự công bố.
  5. Chạy `activate_epoch(new_epoch)` trên các Storage đã đối soát, cách ly node chưa đối soát về `QUARANTINED`, tái lập `node_budgets.charged_bytes` và `admission_counters.held_count`, mở `cluster_control` về `(new_epoch, 'ACTIVE')` và xuất `recovery_report.json`.

---

## 6. Giới hạn Failure Model (Trung thực về môi trường kiểm chứng)

| Yếu tố | Môi trường Docker Compose 1 host (Gate H2–H4) | Triển khai 3 host vật lý / VM LAN |
|---|---|---|
| Consensus & Failover logic | Kiểm chứng thật với 3×etcd + 3×Patroni + `SIGKILL` + `docker network disconnect` | Đặt mỗi bộ `(etcd, patroni, storage, stateless)` trên 1 máy/domain riêng |
| Fencing Primary cũ | Patroni self-demotion theo etcd TTL + HAProxy `shutdown-sessions` + `target_session_attrs=read-write` | **Bắt buộc** bật thêm Linux kernel `softdog` hoặc hardware `/dev/watchdog` trong Patroni để STONITH cứng nếu kernel/process bị treo cứng |
| Điểm vào L4 Edge | `edge-lb` 1 container + mở trực tiếp `ingress-1`/`ingress-2` để kiểm chứng mất 1 ingress | Dùng `keepalived` (VRRP VIP) hoặc L4 LB dự phòng cặp trên 2 máy khác nhau |
| Chịu mất máy vật lý / nguồn điện | Không chứng minh được trên 1 máy duy nhất | Đạt chuẩn chịu mất 1 host vật lý cho DB (3 node), Storage (`RF=2`/3 domain) và Ingress |
