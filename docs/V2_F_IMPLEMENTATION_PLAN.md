# Mốc F — automatic repair, rejoin và scrub

Cập nhật 06/12/2026. **F1–F5 hoàn tất baseline; mốc F hoàn tất.** F1–F4 đã có
evidence PostgreSQL/gRPC, và F5 đã xác minh gate kết hợp nhiều process (node
failure/rejoin, Worker crash, scrub/repair fairness, read/delete race và
budgets). C5/browser, file 1–10 GiB, mốc G (Web/metrics/multi-host) và mốc H
(HA DB/backup restore) vẫn chưa nghiệm thu. E1–E4 đã xác minh baseline ngày
06/11/2026.

Đọc cùng [thiết kế §6–7](V2_DESIGN.md), [schema](V2_METADATA_SCHEMA.md),
[wire/API](V2_API_CONTRACTS.md) và [correctness](V2_CORRECTNESS.md).

## Hiện trạng và thứ tự triển khai

Schema foundation đã có health/observation generation, incarnation, allocation
ledger và ba kind HEALTH/REPAIR/SCRUB. Storage có HealthCheck, ListAllocations,
InspectAllocation và streaming Get/Store. Đây là nền tảng, chưa phải runtime F.

Worker dispatch bốn kind CLEANUP/RECONCILE/FINALIZE/REPAIR. F1 dùng lịch poll riêng theo
`node_id` để giữ đúng một bản ghi bền vững mỗi node qua nhiều vòng poll. Kind
HEALTH và SCRUB trong schema vẫn để dành; không ánh xạ `node_id` dạng chuỗi sang UUID
của job hoặc tạo lịch sử job theo từng nhịp poll, và chưa bật scheduler SCRUB ở F2.

| Phase | Phạm vi | Gate nhỏ nhất đủ |
|---|---|---|
| F1 | Health polling có deadline/hysteresis, observation fencing và eligibility | Policy thuần; PostgreSQL/gRPC thật cho hai poller, late response, timeout và sai scope |
| F2 | Phát hiện thiếu replica, enqueue repair có dedup, reserve đích mới và copy xác minh | PostgreSQL + ba Storage/failure domain trong fixture; race, mất ACK, capacity và bytes/hash |
| F3 | Rejoin/inventory theo trang, đối soát incarnation/epoch và orphan | Restart cùng volume, volume mới, late inventory và tombstone; không tự release charge |
| F4 | Scrub có ngân sách, observation missing/corrupt và repair handoff | Bytes hỏng thật, bounded reads, stale result và nguồn fallback |
| F5 | Gate kết hợp node failure/rejoin, Worker crash và tải người dùng | Focused nhiều process, đo budget/fairness và cleanup; không suy thành HA nhiều host |

## F1 — lát triển khai đầu tiên

### Contract poll và chuyển trạng thái

| Kết quả | Hành vi |
|---|---|
| Health hợp lệ khi ACTIVE | Giữ ACTIVE và đặt lại số lỗi liên tiếp |
| Timeout/lỗi kết nối | Lỗi đầu đưa ACTIVE sang SUSPECTED. Lỗi liên tiếp thứ ba đưa SUSPECTED sang DOWN |
| Health hợp lệ khi SUSPECTED | Hai lần hợp lệ liên tiếp đưa node về ACTIVE. Một lỗi ngắt chuỗi thành công. Một thành công ngắt chuỗi lỗi |
| Health hợp lệ khi DOWN | Ghi nhận node đã trả lời và giữ DOWN. Đối soát rejoin ở F3 hoặc quy trình activation quản trị hiện có quyết định khi nào node được phục vụ lại |
| Sai scope, failure domain hoặc node yêu cầu recovery | Đưa node vào QUARANTINED khi kết quả thuộc ticket hiện hành. QUARANTINED chỉ mở bằng quy trình đối soát và activation |

Chỉ poll endpoint đã đăng ký của node enabled có incarnation ACTIVE cùng epoch.
Gửi namespace, epoch, node ID và incarnation trong HealthCheck. Xác minh scope
và failure domain trong response. Với `FAILED_PRECONDITION` từ HealthCheck, giữ
node ngoài phục vụ bằng QUARANTINED vì endpoint không chấp nhận scope đang đăng
ký. Cancellation do shutdown hoặc lỗi DB chưa áp dụng kết quả không tính là
node failure. Health thành công chỉ xác nhận node phản hồi, kể cả khi
`writable=false`. Ghi writable/free bytes để quan sát. Placement vẫn dùng
eligibility ACTIVE và ledger hiện có, Storage vẫn kiểm dung lượng khi ghi.
Health không đổi replica health, allocation state, node budget hoặc charge.

Mặc định mỗi node đến hạn sau 10 giây kể từ lần áp dụng kết quả, deadline RPC
2 giây, ticket hết hạn sau 5 giây theo DB clock và mỗi Worker tối đa một RPC
health đang chạy. Các Worker trong cùng namespace dùng cùng interval và
ngưỡng. Tách một slot health khỏi executor job E3 để poll chậm không giữ slot
cleanup/reconcile/finalize. Tính thêm slot health khi cộng budget deployment.
Không xếp hàng RPC trong RAM. Mất Worker giữ ticket đến hạn, Worker khác có thể
claim lại sau expiry. Quá hạn ticket chỉ loại kết quả, không tự suy node DOWN.

### Ownership và lưu trạng thái

1. Lưu một lịch poll theo `node_id` gồm thời điểm đến hạn, hạn ticket và số lần
   thành công/lỗi liên tiếp. Ticket mang incarnation và endpoint đã chọn.
   Chọn node đến hạn theo thứ tự
   ổn định và khóa hàng với `SKIP LOCKED`. Tăng `health_generation` khi cấp
   ticket, commit trước RPC. Node mới active phải được đăng ký vào lịch trong
   cùng transaction activation, còn migration backfill node hiện có.
2. Khi áp dụng kết quả, khóa và đối chiếu ticket còn hạn, generation, scope,
   endpoint, domain, enabled và incarnation ACTIVE. Thay đổi cấu hình hoặc
   activation phải fence ticket cũ kể cả khi cấu hình đổi rồi quay lại giá trị
   cũ. Khóa node trước lịch poll ở cả claim/apply/activation để giữ thứ tự khóa.
   Cập nhật counter, state, `health_observed_at` và hạn poll kế tiếp cùng commit.
3. Thêm migration `0002` cho lịch poll và nâng runner để xác minh checksum
   foundation trước khi nâng cấp. Migration phải kiểm namespace/epoch trước
   khi sửa schema hiện hữu, áp dụng upgrade trong transaction và giữ checksum
   `0001`. Kiểm tra fresh install, upgrade từ schema V2 version 1 có dữ liệu và chạy migrate
   lần hai. Kết nối health poller từ cả Worker CLI và Worker runtime HTTP.

### Thứ tự thay đổi dự kiến

1. Thêm migration và kiểm tra khả năng nâng cấp trên schema fixture sở hữu riêng.
2. Thêm policy thuần và repository transaction claim/apply observation.
3. Thêm HealthCheck client validation và bounded poll scheduling, renew/cancel/
   retry/shutdown; không bật REPAIR/SCRUB khi chưa có handler tương ứng.
4. Chạy targeted policy và focused PostgreSQL/gRPC checks dưới đây; ghi evidence
   thật trước khi bàn giao F2. Chưa mở thêm endpoint UI ở F1.

### Gate F1 và hồi quy trực tiếp

| Case | Kết quả bắt buộc |
|---|---|
| Policy threshold/recovery | Chuyển state đúng ngưỡng; một timeout không được hiểu là mất bytes vĩnh viễn |
| Hai poller, ticket hết hạn và response tới muộn | Chỉ ticket mới còn hạn được ghi, state và counter giữ đúng khi restart |
| Scope/incarnation/config đổi trong RPC | Kết quả cũ bị từ chối; node thay volume vẫn bị chặn cho tới đối soát/activation |
| Health thành công sau observation corrupt | Allocation vẫn CORRUPT; charged bytes và allocatable budget giữ đúng |
| Node không eligible | Placement mới loại node theo policy; không làm hỏng admission/accounting đang có |
| Poll chậm, retry và shutdown | Concurrency/lease/deadline hữu hạn; user progress và ba kind E3 vẫn tiến triển |
| Upgrade từ schema V2 version 1 có dữ liệu | Backfill lịch cho node hiện có, giữ nguyên ledger và checksum foundation, chạy migrate lần hai trả no-op |

Tier **targeted + focused integration**. Gate PostgreSQL/gRPC dùng fixture V2
riêng trên Docker Linux. Preflight read-only theo [local tests](V2_LOCAL_TESTS.md).
Khi PostgreSQL healthy, build lại image rồi chạy từ repo root:

```powershell
docker compose -f deploy/compose.v2-metadata-tests.yml build tests
docker compose -f deploy/compose.v2-metadata-tests.yml run --rm --no-deps tests python -m pytest -q -x tests/test_v2_f1_integration.py tests/test_v2_metadata.py -k 'test_v2_f1_integration or migration or strict_domains'
docker compose -f deploy/compose.v2-metadata-tests.yml run --rm --no-deps tests python -m pytest -q -x tests/test_v2_c2.py::test_bounded_loop_cleanup_progress_and_shutdown tests/test_v2_c2.py::test_worker_entrypoint_sigterm_cancels_real_grpc_and_can_restart tests/test_v2_e3_integration.py::test_each_kind_progresses_while_an_older_flood_holds_its_io_lane
```

Database V2 hiện hữu cần chạy `python scripts/migrate_v2_metadata.py` từ
`backend/` với cấu hình database/namespace/epoch V2 trước khi khởi động Worker
bản F1. Migration runner giữ lại checksum của từng version đã áp dụng.

## Bất biến cho F2–F5

Repair dùng allocation UUID và reservation mới; nguồn phải qua checksum,
confirmation chỉ nhận ACK đúng scope/spec/generation và job token còn hiệu lực.
Manifest version/part bất biến; cập nhật replica projection qua allocations.
Tombstone/read lease và repair/delete phải được serialize để late repair không
hồi sinh file hoặc làm rò charge. Không còn nguồn hợp lệ thì báo thiếu replica,
giữ bằng chứng và retry policy; không công bố dữ liệu chưa kiểm chứng.

Node offline, corrupt hoặc inventory NOT_FOUND không làm charge biến mất.
Chỉ durable Delete ACK hợp lệ hoặc retire volume có quy trình xác nhận mới trả
charge. Online inventory giữ upper sequence và recheck/CAS từng observation vì
không có snapshot state qua các trang; bytes chưa rõ chủ phải quarantine/đối soát.

Repair/scrub thêm vào tổng execution/resident/RPC/buffer/I/O budget; đo lại gate
bị ảnh hưởng khi tăng kind hoặc process count. Muốn phục hồi RF=2/distinct domain
khi mất một node cần domain đích còn hoạt động và đủ dung lượng. Fixture nhiều
process cùng host chỉ chứng minh logic này, chưa chứng minh chịu mất host.

## F2 — discovery và enqueue

Metadata có hai transaction cho bước đầu F2. `repair_scan_page` đọc tối đa
tám manifest part theo cursor `(version_id,part_index)`. Cursor đi qua cả
part đủ replica và file terminal để một trang không có deficit vẫn tiếp tục
được. Chỉ báo deficit của file AVAILABLE theo RF và số failure domain của
session, dùng cùng tiêu chí replica hợp lệ với finalize.

`enqueue_repair` khóa file rồi kiểm lại version, chunk, deficit và ít nhất
một nguồn hợp lệ. Job dùng chunk ID làm dedup key. Hai transaction enqueue
đồng thời nhận cùng job ID. Discovery báo cả chunk không còn nguồn để vận hành
nhận biết tình trạng đó. Enqueue chưa cấp reservation.

Worker chưa chạy discovery định kỳ hay dispatch REPAIR. Chỉ bật scheduler
sau khi có đường copy, reconcile mất ACK và cleanup đích thất bại.

Focused integration trên Docker Linux/Python 3.12/PostgreSQL 16 đạt
**11 passed (2.67s)**, gồm 3 ca discovery/dedup và 8 hồi quy C1 về replica
policy, finalize và manifest. Ruff đạt trên hai file Python thay đổi.

```powershell
docker compose -f deploy/compose.v2-metadata-tests.yml run --rm --no-deps tests python -m pytest -q -x tests/test_v2_f2_discovery.py tests/test_v2_c1.py::test_finalize_rechecks_replica_manifest_and_revision tests/test_v2_c1.py::test_confirm_and_complete_enforce_current_replica_policy
```

## F2 — reservation và write intent

`reserve_repair` khóa file/session/part, kiểm lại đích theo incarnation và
failure domain, rồi ghi allocation, charge và write attempt cùng transaction
trước RPC. Khi cần khôi phục số domain, đích phải thêm một domain còn thiếu.
Hiện chỉ chọn node chưa giữ allocation chưa release của chunk đó.

Payload của job giữ allocation ID và fencing token đã cấp intent. Cùng lease
trả lại cùng intent. Lease mới giữ allocation và charge cũ, tăng generation
để Worker tiếp theo có thể fence writer cũ ở Storage trước khi tiếp tục.
`confirm_repair` kiểm file còn AVAILABLE, job lease, incarnation, generation
và nội dung ACK trước khi xác nhận allocation STORED và đóng job. Nếu file
bị tombstone, cleanup hiện có tiếp quản allocation và chỉ trả charge sau
durable Delete ACK.

Focused integration Docker Linux/Python 3.12/PostgreSQL 16 đạt
**10 passed (2.37s)**, gồm 4 ca intent mới, 3 ca discovery và 3 hồi quy C1.
Gate này dùng ACK fixture để kiểm transaction. Chưa chạy copy qua gRPC hoặc
reconcile mất ACK. Ruff check và format đạt trên hai file Python thay đổi.

```powershell
docker compose -f deploy/compose.v2-metadata-tests.yml run --rm --no-deps tests python -m pytest -q -x tests/test_v2_f2_intent.py tests/test_v2_f2_discovery.py tests/test_v2_c1.py::test_confirm_and_complete_enforce_current_replica_policy
```

## F2 — thực thi copy, recovery và cleanup

`StorageClient.copy` stream trực tiếp `GetChunk` → `StoreChunk` theo từng block
giới hạn `<= 262144` byte dưới giới hạn tốc độ của `ReadBudget`, giữ lại block
cuối trong RAM cho tới khi nhận `footer` khớp size/SHA-256 của manifest và
`StopIteration` sạch (không đóng/commit `StoreChunk` nếu stream nguồn đứt trước
EOF). Lỗi từ nguồn được tách riêng qua `RepairSourceError(store_opened=...)` để
`Worker._copy_chunk` phân biệt lỗi nguồn và lỗi đích.

Trong `Worker.repair`:

1. `reserve_repair` chốt/tái sử dụng một allocation đích (`allocation_id`) và
   tăng generation nếu job đổi lease; khi số replica/domain đạt lại policy thì bỏ
   allocation dư (nếu có) qua `CLEANUP` và đóng job `REPAIR`.
2. `PrepareAllocation` trên node đích cho phép tái sử dụng ngay allocation đã
   `STORED` ở các trường hợp mất ACK sau `StoreChunk` mà không cần copy lại bytes.
3. Khi gặp `RepairSourceError`, Worker chuyển sang nguồn kế tiếp (và gọi lại
   `PrepareAllocation` nếu `StoreChunk` đã mở). Khi đích trả lỗi xác định
   (`ENOSPC`/`RESOURCE_EXHAUSTED`, `FAILED_PRECONDITION`, ACK/stream không hợp lệ)
   hoặc lỗi mạng/timeout có thể tiếp tục sang đích khác (`repair_can_continue`),
   `abandon_repair_destination` chuyển allocation đích lỗi sang `DELETE_PENDING`
   kèm job `CLEANUP` có `dedup_key = allocation:<allocation_id>`. Nếu đích còn
   truy cập được thì `DeleteAllocation` chạy inline giải phóng charge ngay; nếu
   đích đang rớt mạng thì charge vẫn giữ và `Worker.cleanup_allocation` thu hồi
   khi node quay lại.
4. `Worker._scan_repairs` quét định kỳ theo cursor `page_size` (log warning nếu
   `eligible_nodes <= 0`, không tạo job rỗng). Job `DEAD` không cho `enqueue_repair`
   tạo trùng backlog và tự wake `DEAD → RETRY` qua `_requeue_dead_repairs` khi
   `activate_node`, node hồi `ACTIVE` trong `apply_health_poll`, hoặc tăng
   `allocatable_bytes` trong `set_budget`. File `AVAILABLE` không bị chuyển thành
   `FAILED` nếu repair cạn retry; tombstone (`DELETING`) vẫn thu hồi mọi allocation.
5. `KINDS` mở rộng thành `("CLEANUP", "RECONCILE", "FINALIZE", "REPAIR")` và giới
   hạn `jobs_per_kind <= 24 // len(KINDS)` (`6`), giữ nguyên ràng buộc loại trừ
   tối đa 24 job đang giữ của E3.

## F3 — node rejoin và đối soát inventory

1. **Tận dụng schema sẵn có, không thêm bảng mới:**
   - Dùng trực tiếp `storage_nodes.health_generation`, `node_health_polls.ticket_expires_at`
     và `allocations.observation_generation` / `allocations.observed_at` /
     `allocations.replica_health` để vừa fence late inventory vừa sweep
     allocation mất (`observation_generation < ticket.generation`) bằng SQL ở
     trang cuối mà không giữ tập UUID trong RAM.
2. **Storage `HealthCheck` & `StorageClient.list_allocations`:**
   - [service.py](file:///d:/distributed-file-storage/backend/storage/v2/service.py)
     kiểm tra thư mục `quarantine/` để báo `recovery_required=True` khi
     `Ledger.recover()` đã cô lập file vô chủ trên đĩa.
   - [storage_client.py](file:///d:/distributed-file-storage/backend/metadata/v2/storage_client.py)
     cung cấp `list_allocations` gọi `ListAllocations` có phân trang theo
     `upper_sequence`, hỗ trợ tombstone `DELETED` không có `ChunkSpec`.
3. **Reconciliation & Fencing trong `Repository` / `Worker`:**
   - `claim_health_poll(node_id=...)` cấp vé với `health_generation` lớn hơn
     mọi `observation_generation` hiện có trên `(node_id, incarnation)`.
   - `reconcile_rejoin_page` đối soát từng trang: không tự nâng `UNKNOWN` thành
     `STORED`; giữ `STORED` khớp spec/generation; chuyển bản sao mất/hỏng sang
     `replica_health = 'MISSING' | 'CORRUPT'` (giữ nguyên `charged_bytes`) và
     gọi `enqueue_repair`; phát hiện allocation lạ, `epoch` cũ chưa adopt, hoặc
     allocation `RELEASED` nhưng Storage còn `STORED` sẽ chuyển node sang
     `QUARANTINED` (không tự xóa bytes trên đĩa hay công bố vào manifest). Trang
     cuối sweep các allocation `STORED` không có trong inventory sang `MISSING`,
     chuyển node `DOWN → ACTIVE` và gọi `_requeue_dead_repairs`.
   - `Worker.poll_health(node_id=...)` tự động gọi `Worker.rejoin_node` khi node
     `DOWN` phản hồi `reachable`, đồng thời hỗ trợ gọi trực tiếp theo `node_id`.

## F4 — scrub có ngân sách, observation missing/corrupt và repair handoff

1. **Wire contract & Database schema giữ nguyên:**
   - Dùng `GetChunk` hiện hữu của `StorageService` kèm xác thực hash/size/header/footer
     để kiểm tra toàn vẹn chunk; fallback sang `InspectAllocation` và `HealthCheck` khi
     gặp `FAILED_PRECONDITION`.
   - Dùng trực tiếp `allocations.observed_at`, `allocations.observation_generation`,
     `allocations.replica_health` và bảng `jobs(kind='SCRUB')` (với `dedup_key=str(allocation_id)`),
     không thêm migration mới.
2. **Ngân sách 2 tầng & trần 5 KINDS:**
   - `WorkerConfig` bổ sung `scrub_bytes_per_second` (mặc định `16 MiB/s`),
     `scrub_scan_seconds` (`1.0s`), `scrub_interval_seconds` (`3600.0s`).
   - `Work.consume()` áp dụng ngân sách 2 tầng: giữ nhịp theo `secondary_budget`
     (`scrub_budget`) trước khi nạp vào `read_budget` chung, giúp scrub giữ đúng tốc độ
     mà không dồn nợ trước toàn bộ chunk vào `read_budget` làm nghẽn `FINALIZE`/`REPAIR`.
   - `KINDS = ("CLEANUP", "RECONCILE", "FINALIZE", "REPAIR", "SCRUB")`, trần
     `jobs_per_kind <= 24 // 5 = 4`.
3. **Observation Fencing & Repair Handoff:**
   - `record_scrub_observation` fence kết quả scrub cũ bằng cách kiểm tra cả job lease
     (`fencing_token`) và `allocations.(generation, incarnation, observation_generation)`
     cùng trạng thái `AVAILABLE`/`STORED` và node `ACTIVE`/`SUSPECTED`. Tăng
     `observation_generation = GREATEST(observation_generation+1, node.health_generation)`.
   - Khi phát hiện `CORRUPT` hoặc `MISSING`, `Repository` cập nhật `replica_health` tương
     ứng, giữ nguyên trạng thái `STORED` và giữ nguyên `charged_bytes` trên node, sau
     đó kích hoạt `_enqueue_repair_in_tx` nếu còn nguồn hợp lệ.
   - Khi node quay lại `ACTIVE`, `_requeue_dead_jobs` tự động wake cả job `REPAIR` và
     `SCRUB` ở trạng thái `DEAD`.
   - Lỗi mạng tạm thời (`UNAVAILABLE`, `DEADLINE_EXCEEDED`) chỉ đưa `SCRUB` vào retry backoff,
     tuyệt đối không đánh dấu `CORRUPT`/`MISSING` hay làm hỏng file/session.

## Evidence hiện tại

Targeted Windows/Python 3.12 (`.venv`):

- `pytest -q tests/test_v2_e3.py tests/test_v2_f4.py tests/test_v2_f1.py` đạt **57 passed (1.68s)**
  trên F1/E3/F4 unit checks (bao phủ cấu hình scrub, `ReadBudget` 2 tầng, `StorageClient.scrub` error
  mapping và trần 5 KINDS).
- `ruff check` và `ruff format --check` đạt trên toàn bộ file Python thay đổi
  (`repository.py`, `storage_client.py`, `worker.py`, `test_v2_e3.py`, `test_v2_e3_integration.py`,
  `test_v2_f4.py`, `test_v2_f4_integration.py`).

Focused integration trên Docker Linux/Python 3.12/PostgreSQL 16 + StorageService
gRPC/SQLite thật (container `dfs-v2-tests-postgres-1` healthy, image
`dfs-python-tests:dev` build lại từ source hiện tại):

- **Gate F4 (scrub có ngân sách, observation missing/corrupt, repair handoff, stale fencing, crash/drain):**
  ```powershell
  docker compose -f deploy/compose.v2-metadata-tests.yml run --rm --no-deps tests pytest -v tests/test_v2_f4_integration.py
  ```
  Đạt **4 passed (9.13s)**:
  - `test_silent_bit_rot_detected_and_repaired_with_fallback_source`: phát hiện bit-rot thật trên đĩa,
    đặt Storage SQLite và PG `replica_health = 'CORRUPT'`, giữ nguyên `charged_bytes`, repair fallback
    sang replica lành lặn trên node thứ ba, đọc lại bytes hợp lệ; và khi hỏng toàn bộ nguồn thì giữ file
    `AVAILABLE` với 0 job repair rỗng.
  - `test_missing_vs_transient_network_errors`: phân biệt xóa allocation thật (`MISSING` -> repair) vs lỗi
    mạng tạm thời (`UNAVAILABLE` giữ `VERIFIED`, retry -> `DEAD` không fail file/session, node hồi phục thì wake lại).
  - `test_bounded_scrub_budget_observed_at_and_finalize_fairness`: kiểm soát tốc độ đọc chunk lớn (>256 KiB)
    dưới `scrub_bytes_per_second`, lưu `observed_at` qua các lần khởi động worker, và không làm nghẽn `FINALIZE` song song.
  - `test_stale_observation_fencing_and_crash_and_shutdown_drain`: fence lease token bị reclaim, fence
    `observation_generation` khi node rejoin, fence khi file bị xóa giữa chừng, worker SIGKILL tại
    `before_scrub_commit` được worker khác hoàn tất sau expiry, và `worker.close()` drain gRPC GetChunk sạch.
- **Hồi quy tích hợp trực tiếp (F1, F2, F3, E3, C2):**
  - `test_v2_e3_integration.py`: **13 passed (19.78s)** (bao gồm kiểm thử flood round-robin với 5 KINDS kèm `SCRUB`).
  - `test_v2_f1_integration.py`: **6 passed (1.48s)** (health polling, ticket fencing, hysteresis).
  - `test_v2_f2_integration.py`: **13 passed (24.93s)** (repair discovery, multi-block streaming, crash boundaries).
  - `test_v2_f3_integration.py`: **12 passed (8.94s)** (same/new volume rejoin, inventory reconciliation, quarantine).
  - `test_v2_c2.py` (worker loop & SIGTERM): **2 passed (5.61s)**.

F1, F2, F3 và F4 hoàn tất baseline tại thời điểm chốt F4 (xem thêm
[evidence F5](#evidence-f5--06122026) bên dưới để xác nhận mốc F hoàn tất).

## Evidence F5 — 06/12/2026

Thêm [`deploy/compose.v2-f5-tests.yml`](../deploy/compose.v2-f5-tests.yml),
[`backend/tests/v2_f5_service.py`](../backend/tests/v2_f5_service.py) và
[`backend/tests/test_v2_f5_integration.py`](../backend/tests/test_v2_f5_integration.py);
không thay đổi production code (`metadata/`, `storage/`, `transfer/`), schema,
protobuf hay cấu hình ingress.

- **Tier:** focused integration/E2E nhiều process (`mem_limit: 3g`).
- **Topology:** 3 Storage nodes trên 3 failure domains (`domain-0/1/2`, SQLite +
  POSIX chunks dir riêng), 2 API public, 2 Internal API, 2 Transfer, Nginx
  round-robin (`proxy_next_upstream off`), tối đa 2 Workers (`slots=2`,
  `finalize_slots=1`, `jobs_per_kind=2`), PostgreSQL 16 với schema UUID riêng;
  `chunk_size_bytes=1048576` (1 MiB = 4 block 256 KiB), `RF=2`, `min_distinct_domains=2`.
- **Preflight & môi trường:** Docker `29.8.2`; sau khi được người dùng cho phép
  khởi động PostgreSQL test:

```powershell
docker compose -f deploy/compose.v2-metadata-tests.yml up -d --wait postgres
docker compose -f deploy/compose.v2-metadata-tests.yml exec -T postgres psql -U v2_test -d dfs_v2_test -Atc 'SELECT current_database(), current_user, 1'
docker compose -f deploy/compose.v2-metadata-tests.yml -f deploy/compose.v2-http-tests.yml -f deploy/compose.v2-f5-tests.yml build tests
docker compose -f deploy/compose.v2-metadata-tests.yml -f deploy/compose.v2-http-tests.yml -f deploy/compose.v2-f5-tests.yml run --rm --no-deps tests python -m pytest -v -x tests/test_v2_f5_integration.py
```

Image `dfs-v2-http-tests:dev` build manifest-list digest
`sha256:88e600f93c75737d05b0e772a6df61f96ffa8c19663fd0a0b818cf886d8a2a50`.
**3 passed in 180.34s (0:03:00)**, không warning/skipped/failure:

1. `test_f5_node_failure_repair_rejoin_and_offline_delete_under_user_load`:
   `SIGKILL` `node-0` giữa lúc tải đọc 3 luồng chạy song song (fallback ngay qua
   `node-1` trước khi health poll chuyển state); upload mới hoàn tất trên
   `{node-1, node-2}` sau khi `node-0` chuyển `SUSPECTED/DOWN`; health polling
   thật chuyển `node-0 → DOWN` (~30s) và `REPAIR` tự khôi phục toàn bộ 3 chunk
   sang `node-2`; `DELETE` khi `node-0` `DOWN` trả `202`, ẩn catalog/download
   (`404`) và giữ nguyên `charged_bytes` trên `node-0`. Sửa/xóa file chunk trên
   đĩa + SQLite `node-0` rồi restart cho `F3` rejoin (`CORRUPT`/`VERIFIED`/`MISSING`)
   và cleanup hoàn tất (`DELETED`, `accounting(...)` khớp `3 * len(data_keep) + 2 * len(data_new)`).
   `VmHWM` 11 process: `81,860–102,204 KiB` (`< 256 MiB`).
2. `test_f5_worker_crash_scrub_fairness_and_budgets`:
   `SCRUB` định kỳ bị throttle (`512 KiB/s`) phát hiện silent bit-rot trên `node-0`
   và handoff `REPAIR`; `SIGKILL` `worker-0` tại `before_confirm` khi đang giữ
   `allocation_id` `RESERVED` trên `node-2`. Hai Workers (`worker-0` mới + `worker-1`)
   phục vụ đồng thời 2 upload/finalize + download fallback + delete/cleanup trong
   `0.603s` trong khi `SCRUB` chạy nền (`worker-0` 55 scrub, `worker-1` 49 scrub)
   và lease `REPAIR` cũ chờ hết hạn rồi được reclaim (`fencing_token >= 2`,
   `attempts >= 2`), tái sử dụng `allocation_id` ở `generation >= 2` không charge
   đôi. Trần Worker: `max_executing <= 2`, `max_resident_total <= 3 <= 10`,
   `max_resident_by_kind[k] <= 2`. `VmHWM` 11 process: `82,600–103,188 KiB` (`< 256 MiB`).
3. `test_f5_concurrent_delete_read_lease_and_repair_scrub_fencing`:
   Giữ active reader tại chunk 1 (read lease `ACTIVE`) trong lúc `worker-0` pause
   tại `before_confirm` của `REPAIR`; `DELETE` trả `202`, `CLEANUP` ghi nhận
   `READ_LEASE_ACTIVE`, unblock `worker-0` thấy `REPAIR_NOT_AVAILABLE` và đóng
   `REPAIR` `DONE` không hồi sinh file (`DELETING`), reader hoàn tất nhận đủ bytes/
   SHA-256, rồi `CLEANUP` giải phóng toàn bộ 7 allocations (gồm cả đích repair),
   `charged_bytes = 0`, 3 Storage `chunks/` rỗng và SQLite `DELETED/cleanup_complete=1`.
   `VmHWM` 11 process: `79,212–101,464 KiB` (`< 256 MiB`).

- **Kiểm tra phụ trợ & dọn dẹp:**
  - Native Windows Ruff `check` và `format --check` trên `tests/v2_f5_service.py`
    và `tests/test_v2_f5_integration.py` pass trước lần build/run cuối.
  - Kiểm tra PostgreSQL sau khi chạy xong: `0` schema `test_v2_%` còn sót.
  - Raw reports, nginx config và logs lưu tại `backend/.runtime/v2-f5/` (gitignored).
- **Giới hạn & bước tiếp theo:**
  - Fixture dùng nhiều process cùng một host Docker Linux, chưa chứng minh HA/failover
    nhiều host vật lý, chưa chạy full backend suite, C5 browser/1–10 GiB, **Mốc G**
    (Web V2, `/api/v2/nodes`, `/api/v2/cluster`, metrics, benchmark và triển khai
    nhiều host) hoặc **Mốc H** (HA PostgreSQL/backup restore).
  - **Mốc F (F1–F5) hoàn tất baseline.** Tiếp theo: **Mốc G** (hoặc hoàn thiện C5 nếu cần).
