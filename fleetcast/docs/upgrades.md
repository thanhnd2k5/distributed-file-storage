# Nâng cấp, sửa theo phản biện, và chỗ làm khác đề

Tài liệu này đối chiếu hai nguồn với code:

- bản "FleetCast – Dự án chốt" (đề);
- bản "FleetCast – Phản biện và cách sửa" (phản biện: 6 tử huyệt, N1–N10, lỗi vừa và nhỏ).

Mỗi mục ghi file đã làm việc đó và test kiểm nó, nếu có.

## 1. Sửa theo bản phản biện

Cột "Trạng thái":

- **Xong**: có trong code và có test chạy qua.
- **Một phần**: chỉ làm được một phần; cột "Ở đâu" ghi phần còn thiếu.
- **Chưa đo**: code đã có nhưng chưa chạy thí nghiệm để lấy số.
- **Chưa làm**.

### 6 tử huyệt

| # | Phản biện | Đã làm | Ở đâu | Trạng thái |
| --- | --- | --- | --- | --- |
| 1 | Gói demo không cần đến P2P | Gói 4 file, **cắt khối theo từng file**. v1 phát đủ trọng số; v2 viết lại 2/8 lớp (25% trọng số) nên P2P làm việc thật; v3 hỏng một lớp; v4 chỉ đổi bảng giá (1 khối). Sửa câu giải thích sai trong `package.py`: sửa đè chỉ đổi khối bị chạm; chỉ chèn hoặc xoá mới làm lệch khối sau. Máy nhẹ (không ứng dụng) chỉ dùng trong E1, E2, E3, E8 | `demo_data.py`, `package.py`, `cluster.demo_package`; test `tests/test_judge.py::test_release_train_changes_the_right_chunks`, `tests/test_units.py` | Xong. Cảnh demo dùng gói này nằm ở phần dashboard (`docs/demo.md`), làm riêng |
| 2 | Chia nhóm thua P2P phẳng ngay trên số đo của mình | Thêm số đo **byte qua đường giữa các phòng** (`SimNetwork.cross_room_data_bytes`) và giới hạn băng thông chung giữa phòng (`inter_room_rate`). E1 vẽ thêm biểu đồ byte giữa phòng; E2 chạy có và không giới hạn đường giữa phòng, vẽ **cận dưới của chính FleetCast** (`3 × cỡ file / tốc độ kho`). Con số đầu bài sửa thành "số nhóm × cỡ file" | `net/sim.py`, `config.py`, `experiments.py` (E1, E2); test `tests/test_sim_net.py`; `README.md` | Chưa đo: chưa chạy `experiment all` |
| 3 | Không có "một chỗ chốt", vẫn lẫn v1 và v2 | Mỗi yêu cầu được ghim vào `(bản, chỉ số Raft)`. Cổng chỉ đọc ở leader có xác nhận (ReadIndex) và không nhận chỉ số nhỏ hơn chỉ số đã thấy. Client mang cookie `min_index`; cổng trễ hơn cookie trả `BEHIND_SESSION`. "Lẫn bản" = số bản đi lùi trong một phiên, và I1 kiểm đúng định nghĩa đó. Vẫn giữ 2 cổng, nhờ cookie | `gateway.py`, `raft.py` (`read_index`), `origin.py` (`rpc_get_state`), `checker.py`; test `test_session_cookie_stops_a_stale_gateway_from_going_back`, `test_zero_mixed_replies_while_switching_and_raft_leader_dies_mid_2pc`, `test_partitioned_leader_cannot_confirm_reads_or_commit` | Xong |
| 4 | 2PC không đứng được | Gọi đúng tên: **hàng rào sẵn sàng, quyết định ghi qua Raft**. `tpc_start` (bản, danh sách tham gia) nằm trong Raft. `tpc_decide commit` vừa là quyết định vừa đặt bản hiện hành: một lệnh, không có khe. Máy chỉ được báo sau khi mục đã chốt. Rào theo tiến độ: máy trả `not_ready` kèm số khối đã có; chỉ máy không trả lời hoặc không tải thêm khối nào suốt `prepare_window` mới bị phạt (`prepare_cap` là trần cả pha), nên một lần phát dài không làm cách ly máy khỏe. Huỷ thì thử lại; máy bị phạt `quarantine_after` lần (mặc định 2) thì bị cách ly tới khi đuổi kịp. Leader mới đọc log và chạy tiếp pha 1 | `state.py`, `origin.py` (`_run_phase1`, `_lift_quarantine`), `peer.py`; test `test_slow_machine_is_quarantined_and_the_fleet_moves_on`, `tests/test_units.py::test_commands_with_the_same_id_apply_once_and_quarantine_after_k_aborts` | Xong |
| 5 | Máy còn sống mà lỡ tin thì không đuổi kịp | Mỗi nhịp `Beat` trả về chỉ số Raft mới nhất; thấy mới hơn thì máy kéo ngay. Thêm lưới an toàn kéo định kỳ. Phiếu `not_ready` kích hoạt việc tải. Leader gửi lại quyết định tới khi máy xác nhận đã áp dụng | `peer.py` (`_beat_loop`, `_sync_loop`, `rpc_prepare`), `origin.py` (`_resend_decisions`) | Xong |
| 6 | Giám khảo Claude chưa có tiêu chí "đạt" | Mỗi gói kèm `eval/cases.json`: 20 câu cố định, mỗi câu có đáp án hoặc ý định. Chấm theo thứ tự: kiểm cứng (ngôn ngữ, chữ hỏng; sai giá và lộ lời nhắc trượt cả bản), rồi giám khảo chấm đạt hoặc trượt từng câu, ngưỡng 80%. Claude chấm mỗi câu 2 lần, đổi thứ tự. llama.cpp chạy `temperature 0`, `seed 42`. Đo độ đúng trên 20 bản có nhãn (10 tốt, 10 hỏng) | `evalset.py`, `judge.py`, `validator.py`, `judge_eval.py`, `app.py`; test `tests/test_judge.py` | Một phần. Bộ luật offline đúng 19/20, nhưng đây là cận trên lạc quan vì bộ nhãn và bộ luật cùng một nhóm viết. **Độ đúng của Claude chưa đo** (cần chạy có tính phí). Claude không đặt được temperature hay seed vì model từ chối giá trị lấy mẫu khác mặc định; thay vào đó chấm 2 lần và chỉ đạt khi cả hai lần đạt |

### Lỗi nặng N1–N10

| # | Phản biện | Đã làm | Ở đâu | Trạng thái |
| --- | --- | --- | --- | --- |
| N1 | Vòng đời bản chen nhau | Vòng đời `uploaded → trial → approved → committing → current → retired`, hoặc `→ dead` (trạng thái cuối). Raft từ chối mọi bước khác. Phiếu duyệt ghi `baseline` (so với bản nào) và bị từ chối nếu bản đó không còn là bản hiện hành. Mỗi lúc chỉ một bản đang phát | `state.py`; test `tests/test_units.py::test_state_machine_enforces_the_lifecycle`, `tests/test_judge.py::test_rejected_verdict_is_resigned_with_the_new_baseline` | Xong |
| N2 | Cắt đôi nhóm; bully thành đồ trưng bày | **Bỏ bully.** Máy gửi `Origin/Beat` thẳng cho leader Raft; danh sách máy sống và trưởng nhóm nằm trong Raft (lệnh `members`); `assign_index` chống tin cũ. Trưởng nhóm ưu tiên máy không chạy trợ lý (A3, B3, C3) | `origin.py` (`_membership`, `_pick_leader`, `rpc_beat`), `peer.py` (`_adopt_leader`), `proto` (`Beat`); test `test_raft_owns_room_membership_split_room_and_cut_off_leader`, `test_origin_sends_about_one_copy_per_room_and_survives_room_leader_loss` | Xong |
| N3 | Quay lui đá luật "chỉ tăng" | Quay lui = phát bản mới có cùng file (`rollback --to N`). "Chỉ tăng" tính theo chỉ số Raft của lệnh chốt. I1 không còn ngoại lệ | `publisher.rollback`, `cli.py`, `peer._activate`, `checker.py`; test `test_rollback_publishes_a_new_version_with_old_files`, `tests/test_units.py::test_rollback_is_a_new_version_and_current_only_increases` | Xong |
| N4 | Ai cũng gửi được "đạt" cho leader | Ba khóa Ed25519: origin, operator, validator. Leader kiểm chữ ký người vận hành và validator trước khi ghi. Khóa origin chỉ chứng nhận mục đã chốt, kèm chỉ số Raft và nhiệm kỳ | `state.Keys`, `origin.py` (`_operator`, `rpc_submit_verdict`, `_attest`), `cli.py keygen`, `runtime.py` | Xong. Giới hạn ghi rõ: 3 node kho gốc dùng chung khóa origin |
| N5 | Bandit chưa chắc thắng | Bandit dùng trung bình có chiết khấu cộng phạt theo số yêu cầu đang chờ (đã có từ trước). Thêm hạn chờ mỗi khối **thích nghi** (max(`chunk_deadline`, 4 × trung vị), chỉ huỷ khi có nguồn khác; hạn cố định 1 s từng gây nghẽn dây chuyền ở E2) và đường so sánh `least_loaded`. E8 chạy 4 cách chọn trên một phòng 12 máy | `selection.py`, `peer.py` (`_expire_slow`), `experiments.py` (E8); test `tests/test_sim_net.py::test_least_loaded_picks_the_source_with_least_queued_work` | Đã đo (E8, 3 lần chạy mỗi cách, [kết quả](results/summary.md)): cả nhóm xong sau 20 s với chọn ngẫu nhiên, 13,1–13,5 s với ít tải nhất, trọng số cố định và bandit. Bandit ngang hai cách tốt kia chứ không hơn rõ. E2 sau khi đổi hạn chờ: FleetCast p50 10 s, trước đó 42 s |
| N6 | Mất khối do tải lên, dọn rác và thu hồi chạy cùng lúc | W = 2 trước khi ghi manifest; `PutChunk` và `HasChunks` ghim khối; đếm tham chiếu và có khoảng chờ trước khi xoá; thu hồi chỉ xoá khối không bản nào còn giữ dùng tới; leader chép bù định kỳ | `origin.py` (`_check_replicas`, `_pin`, `_gc_loop`, `_repair`), `state.garbage_chunks`, `peer._gc` | Một phần: có code; chưa có test riêng cho tình huống chạy đua upload với dọn rác |
| N7 | Bộ kiểm tra không kiểm được I5 và "lẫn bản" | Sự kiện của kho gốc, máy và cổng mang `ri`. Yêu cầu mang chỉ số đã ghim. I3 xét theo lúc yêu cầu bắt đầu. I4 có cửa sổ `--settle T` sau lỗi cuối | `eventlog.py`, `gateway.py`, `peer.py`, `checker.py`; test `tests/test_checker.py` | Xong. Validator và `harness` không ghi `ri` |
| N8 | Laptop tự gây lỗi giả | Hạn bầu Raft 1–2 s; gRPC nhận tin tới 64 MiB; hạn chờ tăng sau mỗi lần nghi oan (Note 8.7); đọc trọng số khi nạp ứng dụng ở luồng phụ | `config.py`, `net/grpc_net.py`, `origin.rpc_beat`, `peer._saw`, `app.py` | Một phần: **băm khối vẫn chạy trên vòng sự kiện**; compose chưa giới hạn luồng của llama.cpp hay CPU của container |
| N9 | Cảnh 3 và 5 cần Internet | Giám khảo offline `rules`. Đổi giám khảo ngay khi đang chạy qua `fault --judge rules` (`FaultRequest.judge`). Nút "chặn mạng giám khảo" chỉ ảnh hưởng giám khảo ở xa | `judge.py` (`RuleJudge`, `BlockableJudge.use`), `validator.py`; test `test_blocked_judge_gives_no_verdict_until_switched_to_rules`, `test_blocking_cuts_remote_judges_only_and_the_switch_is_live` | Xong |
| N10 | Raft tự viết chỉ test bằng "giết node" | Nhiệm kỳ, phiếu bầu và log được fsync trước khi trả lời. Test leader bị cắt mạng (không đọc có xác nhận được, không chốt được) và test tin trễ, đảo thứ tự. Lệnh mang `cmd_id` chống lặp. Trạng thái dựng lại từ log nên không cần lưu "đã áp dụng tới đâu" | `raft.py` (`FileRaftStorage`, `read_index`), `state.apply`; test `tests/test_raft.py` | Xong |

### Lỗi vừa và nhỏ

| Phản biện | Đã làm | Trạng thái |
| --- | --- | --- |
| Bản mới tới mọi nhóm trước khi duyệt | Tách 2 tầng: tải trước và nạp sẵn được phép ở mọi máy; kích hoạt và phục vụ người dùng chỉ với bản đã chốt (`NOT_ACTIVE`). I5 viết lại theo tầng kích hoạt | Xong |
| Không có cảnh upload file lớn | Upload nối tiếp: chạy lại chỉ gửi khối còn thiếu (`publisher.upload_chunks`); test `test_resumable_upload_sends_only_missing_chunks`. Cảnh demo thuộc phần dashboard | Xong ở lõi |
| Kịch bản 10 phút không khớp | v4 có sẵn trong `demo_data.py`. Tình huống kích lỗi cảnh 6 là phát lại tin "hiện hành = v1" cũ (`scenarios.trigger_allow_downgrade`). Cỡ file để một lần phát mất 60–90 s thuộc phần dashboard và Docker | Một phần: chưa đo thời gian phát trên Docker |
| Demo nằm dưới ngưỡng của chính nhóm | Ghi rõ demo là bản thu nhỏ: phụ đề biểu đồ ghi "Dữ liệu mô phỏng" và cỡ thu nhỏ. Dòng chữ trên màn hình dashboard do phần dashboard làm | Một phần |
| Trưởng nhóm bị dồn việc | Trưởng nhóm đẩy mỗi khối mới cho đúng 1 máy theo vòng (`Peer/Push`) | Xong |
| Ôm quá nhiều thứ | Bỏ Toxiproxy (dùng token bucket), bỏ bully. Raft cố định 3 node, không đổi thành viên, không snapshot. Vẫn giữ 2 cổng (có cookie phiên). E4–E6 vẫn là 3 thí nghiệm riêng | Một phần |
| Cắt mạng Docker trên WSL2 rắc rối | Bảng chặn tin trong code (`block`/`unblock_all`, CLI `fault --block/--unblock`) | Xong ở code; chưa thử trên Docker |
| Giấy chứng tử mất lý do của sách | Đổi tên thành **cờ thu hồi** và chỉ ra các kênh có thể làm bản sống lại (`docs/contract.md` mục 10). Tên lỗi cài sẵn giữ là `ignore_death_cert` | Xong |
| Gửi câu hỏi người dùng ra Claude | Giám khảo chỉ chấm bộ câu hỏi công bố cùng gói. Lưu lượng nhân đôi chỉ được đếm | Xong |
| "Byte của kho gần như đứng yên" | README ghi số đúng: kho gửi khoảng một bản mỗi phòng, tức số phòng × cỡ file | Xong ở README |
| Khóa chung, khóa API trong biến môi trường | Compose truyền khóa bằng Docker secret (file dưới `/run/secrets`); `ANTHROPIC_API_KEY_FILE`. Khóa origin dùng chung được ghi là giới hạn | Xong ở cấu hình; **chưa chạy Docker** |
| Tự chấm 8,6/10 | Tài liệu trong repo không có điểm tự chấm | Xong |
| Trích dẫn DS4 | Sửa theo bảng của bản phản biện (`docs/contract.md`, mục Trích dẫn) | Xong |

### Chưa làm hoặc chưa kiểm

- **Độ đúng của giám khảo Claude** chưa đo. Lệnh đo là
  `python -m fleetcast.judge_eval --judge claude`: 40 lượt gọi nhỏ, **có tính phí**, nên người
  dùng cần quyết định trước khi chạy. Claude API chưa từng được gọi thật.
- **Docker chưa chạy lại** sau các thay đổi: Docker Desktop đang tắt. Chỉ
  `docker compose -f deploy/compose.yml config` đã được kiểm, với file khóa giả.
- **Thí nghiệm E1–E9 chưa chạy lại**, nên chưa có số mới cho byte giữa phòng, cận dưới, E8 và
  E9.
- **Log Raft không có snapshot.** Lệnh `members` ghi mỗi khi danh sách máy sống đổi, nên log dài
  dần trong một buổi chạy dài.
- **Băm khối trên vòng sự kiện** (N8), và chưa giới hạn CPU hay luồng trong compose.
- **Mô hình thật:** llama.cpp vẫn đọc GGUF từ máy chủ, không đọc từ các khối FleetCast phát.

## 2. Nâng cấp so với đề (đề không yêu cầu, hoặc yêu cầu ít hơn)

| # | Nâng cấp | Ở đâu | Vì sao |
| --- | --- | --- | --- |
| 1 | **Ghim phiên bản theo từng yêu cầu**: `ServeRequest.version` và `raft_index`. Máy chỉ trả lời đúng bản được ghim (`WRONG_VERSION`); cổng không giao câu trả lời mang bản khác (`mixed_blocked`) | `gateway.py`, `peer.py` (`rpc_serve`) | "0 câu trả lời lẫn bản" thành điều kiện mỗi yêu cầu phải thoả |
| 2 | **Hai lớp chặn bản chưa chốt**: ngoài cổng, máy từ chối yêu cầu thật hỏi bản lớn hơn bản đã kích hoạt (`NOT_ACTIVE`) hoặc khi máy bị cách ly (`QUARANTINED`) | `peer.py` | I5 vẫn giữ nếu cổng có lỗi |
| 3 | **Bất biến I6**: trưởng nhóm theo Raft (`assign_index` không lùi, khớp lệnh `members`), và mọi node Raft áp dụng cùng một lệnh ở cùng chỉ số (so `digest`) | `checker.py` | Bắt được lỗi cài sẵn `no_term_check` |
| 4 | **Đọc đơn điệu theo chỉ số Raft**, lưu xuống đĩa nên vẫn giữ qua khởi động lại | `peer.py` (`_reconcile`, `_activate`), `gateway.py` (`refresh`) | Tin cũ đến muộn không kéo được máy hay cổng về quá khứ |
| 5 | **Giám khảo cắm được**: `rules` (offline), `claude`, `sim` (giả lập giám khảo ở xa), `ScriptedJudge` cho test; đổi ngay khi đang chạy | `judge.py`, `validator.py` | Lõi không phụ thuộc Claude; demo chạy được khi mất mạng |
| 6 | **Claude judge có kiểm soát**: structured output; `refusal`, `max_tokens`, lỗi API hay trả lời sai dạng đều coi là không có kết luận; model lấy từ `FLEETCAST_JUDGE_MODEL`; khóa đọc từ môi trường, profile `ant auth login`, hoặc `ANTHROPIC_API_KEY_FILE` | `judge.py` | Gọi không được thì coi là chưa duyệt; khóa không lên repo hay log |
| 7 | **Duyệt tay có chữ ký** cho bản đầu tiên: `publish --approve`, `admin approve` | `publisher.py`, `origin.py` | Bản đầu không có gì để so; vẫn đi qua luật "hàng rào chỉ chạy khi có phiếu duyệt" |
| 8 | **Upload nối tiếp**: hỏi `HasChunks` trước, chỉ gửi khối còn thiếu tới khi đủ 2/3 node; leader kiểm lại W = 2 | `publisher.py`, `origin.py` | Đề lấy phần này từ DFS V2; ở đây viết mới |
| 9 | **Gây lỗi bằng `Control/SetFault`**: độ trễ, giới hạn tải lên, làm hỏng khối, chặn hoặc đổi giám khảo, bảng chặn tin. Node nào cũng có | `net/base.py`, `net/grpc_net.py`, `validator.py`, CLI `fault` | Một API chung cho simulator và gRPC thật |
| 10 | **Simulator cùng code**: `SimNetwork` và `SimCluster` chạy đúng các lớp node của bản gRPC; mạng giả lập có độ trễ, cắt nhóm, chặn link, giới hạn tải, phòng máy với đường giữa phòng có giới hạn | `net/sim.py`, `cluster.py` | Test, thí nghiệm và dashboard chạy trên laptop không cần Docker |
| 11 | **Bandit chọn nguồn** có chiết khấu và mẫu bị chặn (yêu cầu đã chờ `age` giây chứng tỏ nguồn không nhanh hơn `khối/age`) | `selection.py`, `peer.py` | UCB1 thuần chậm ngang chọn ngẫu nhiên khi máy bỗng chậm |
| 12 | **Log bền**: `seq` tiếp nối qua khởi động lại; dòng rách cuối file bị bỏ; Raft fsync meta và log; khối ghi bằng file tạm rồi đổi tên | `eventlog.py`, `raft.py`, `blobstore.py` | Bộ kiểm tra đọc được log của máy bị giết |
| 13 | **Bỏ nhanh nguồn bị nghi chết** và **hỏi lại danh sách khối** khi một máy sống lại | `peer.py` | Tin `Have` gửi lúc bị cắt mạng bị mất; tìm ra nhờ E4 |
| 14 | **Dọn khối mồ côi** cho máy tắt lúc bản bị thu hồi; `state_snapshot.orphans` và I3 kiểm nó | `peer.py` (`_gc_orphans`), `checker.py` | Tìm ra nhờ E6; test `test_checker_sees_revoked_chunks_kept_by_a_restarted_machine` |
| 15 | **Huỷ task an toàn**: dọn chỗ của yêu cầu khối bằng done-callback; vòng chờ kiểm lại việc bị huỷ (`asyncio.wait_for` của Python 3.11 có thể nuốt lệnh huỷ) | `peer.py`, `util.py` | Tìm ra khi E8 thỉnh thoảng treo |
| 16 | **Giới hạn tải lên theo spec**: `peer_rate`, `origin_rate` áp vào lúc node khởi động | `net/base.py` (`apply_upload_limit`), `config.py` | Trước đây hai trường này không có tác dụng |
| 17 | **Gói hỏng không làm sập máy**: nạp ứng dụng lỗi ghi `app_load_failed`; lỗi trong anti-entropy ghi `sync_error` rồi chạy tiếp | `peer.py` | Một gói hỏng chỉ làm bản đó không nạp được |

## 3. Chỗ làm khác đề

| Đề nói | Thực tế trong repo | Ghi chú |
| --- | --- | --- |
| Tái dùng DFS V2: `backend/storage/v2`, `backend/transfer/v2`, khung React trang `/cluster` | Repo này là DFS V1 (`backend/storage/` không có `v2`, không có `backend/transfer/`) | FleetCast nằm riêng trong `fleetcast/`, không sửa DFS V1. Kho khối, upload nối tiếp và gRPC được viết mới |
| Màn hình điều khiển dựng trên khung React của DFS V2 | Trang web riêng FastAPI + WebSocket + SVG trong `fleetcast/dashboard/` | Mục "Công nghệ" của đề cũng ghi FastAPI + WebSocket + SVG |
| Siêu dữ liệu: SQLite trên mỗi node | Không dùng SQLite. Log Raft là `raft-log.jsonl` kèm `raft-meta.json`; trạng thái dựng lại bằng cách áp lại log; máy lưu `peer.json`; khối là file `<hash>.chunk` | Trạng thái chỉ đổi khi Raft đã chốt |
| Trưởng nhóm bầu bằng bully | Raft chỉ định trưởng nhóm từ nhịp `Beat` của máy | Theo bản phản biện (N2) |
| Độ trễ và máy chậm qua Toxiproxy; cắt mạng bằng ngắt mạng Docker | `Control/SetFault` gây độ trễ và giới hạn tốc độ trong tiến trình; cắt mạng bằng bảng chặn tin trong code | Ghi rõ là mô phỏng |
| Quay lui bằng lệnh có chữ ký | Quay lui là phát bản mới có cùng file | Theo bản phản biện (N3) |
| Một khóa ký cho kho gốc | Ba khóa: origin, operator, validator | Theo bản phản biện (N4) |
| Giám khảo so "tốt hơn, ngang, tệ hơn" trên câu hỏi người dùng | Chấm theo bộ câu hỏi cố định đi kèm gói, có kiểm cứng và ngưỡng | Theo bản phản biện (tử huyệt 6) |
| Bất biến I1–I5 | I1–I6 | I6 là phần thêm |
| Mô hình 0,5–1 tỷ tham số chạy bằng llama.cpp ở máy 4 mỗi nhóm, file trọng số là file được phát | Gói demo có `model/weights.bin` là dữ liệu giả tất định (8 lớp có dấu). `LlamaCppAssistant` gửi lời nhắc và bảng giá của bản được ghim tới **một** server llama.cpp dùng chung (profile `llm`), server này đọc GGUF từ `deploy/models/` | Trọng số mà llama.cpp dùng **không** phải các khối FleetCast đã phát. Mặc định là `MockAssistant` |
| Chế độ máy nhẹ: nhiều máy trong một container | `run --id A1,A2,...` chạy nhiều node id trong một tiến trình (spec `--style local`); E1, E2, E3, E8 dùng máy nhẹ trên simulator | Spec `--style docker` cho mỗi node cổng 7000 |
| mTLS | Không có, đề cũng ghi là giới hạn | gRPC không mã hoá |
| VPS tham gia nhóm C (tuỳ chọn) | Chưa làm | |
