# Nâng cấp, sửa theo phản biện, và chỗ làm khác đề

Tài liệu này đối chiếu ba nguồn với code:

- bản "FleetCast – Dự án chốt" (đề);
- bản "FleetCast – Phản biện và cách sửa" (phản biện: 6 tử huyệt, N1–N10, lỗi vừa và nhỏ);
- bản "Soát lỗi thiết kế FleetCast" ngày 16/12/2026 (A1–A10, B, C, D; xem mục 4).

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
| 2 | Chia nhóm thua P2P phẳng ngay trên số đo của mình | Thêm số đo **byte qua đường giữa các phòng** (`SimNetwork.cross_room_data_bytes`) và giới hạn băng thông chung giữa phòng (`inter_room_rate`). E1 vẽ thêm biểu đồ byte giữa phòng; E2 chạy có và không giới hạn đường giữa phòng, vẽ **cận dưới của chính FleetCast** (`3 × cỡ file / tốc độ kho`). Con số đầu bài sửa thành "số nhóm × cỡ file" | `net/sim.py`, `config.py`, `experiments.py` (E1, E2); test `tests/test_sim_net.py`; `README.md` | Đã đo ([kết quả](results/summary.md)): FleetCast 0 byte khối giữa phòng, P2P phẳng 4,8–18,9 bản; E2 p50 FleetCast 9,5 s, P2P phẳng 11,2 s. Chế độ relay (K2, mục 2 dòng 18) gửi 1 bản từ kho nhưng chậm hơn (E2 18,3 s) |
| 3 | Không có "một chỗ chốt", vẫn lẫn v1 và v2 | Mỗi yêu cầu được ghim vào `(bản, chỉ số Raft)`. Cổng chỉ đọc ở leader có xác nhận (ReadIndex) và không nhận chỉ số nhỏ hơn chỉ số đã thấy. Client mang cookie `min_index`; cổng trễ hơn cookie trả `BEHIND_SESSION`. "Lẫn bản" = số bản đi lùi trong một phiên, và I1 kiểm đúng định nghĩa đó. Vẫn giữ 2 cổng, nhờ cookie | `gateway.py`, `raft.py` (`read_index`), `origin.py` (`rpc_get_state`), `checker.py`; test `test_session_cookie_stops_a_stale_gateway_from_going_back`, `test_zero_mixed_replies_while_switching_and_raft_leader_dies_mid_2pc`, `test_partitioned_leader_cannot_confirm_reads_or_commit` | Xong |
| 4 | 2PC không đứng được | Gọi đúng tên: **hàng rào sẵn sàng, quyết định ghi qua Raft**. `tpc_start` (bản, danh sách tham gia) nằm trong Raft. `tpc_decide commit` vừa là quyết định vừa đặt bản hiện hành: một lệnh, không có khe. Máy chỉ được báo sau khi mục đã chốt. Rào theo tiến độ: máy trả `not_ready` kèm số khối đã có; chỉ máy không trả lời hoặc không tải thêm khối nào suốt `prepare_window` mới bị phạt (`prepare_cap` là trần cả pha), nên một lần phát dài không làm cách ly máy khỏe. Huỷ thì thử lại; máy bị phạt `quarantine_after` lần (mặc định 2) thì bị cách ly tới khi đuổi kịp. Leader mới đọc log và chạy tiếp pha 1 | `state.py`, `origin.py` (`_run_phase1`, `_lift_quarantine`), `peer.py`; test `test_slow_machine_is_quarantined_and_the_fleet_moves_on`, `tests/test_units.py::test_commands_with_the_same_id_apply_once_and_quarantine_after_k_aborts` | Xong |
| 5 | Máy còn sống mà lỡ tin thì không đuổi kịp | Mỗi nhịp `Beat` trả về chỉ số Raft mới nhất; thấy mới hơn thì máy kéo ngay. Thêm lưới an toàn kéo định kỳ. Phiếu `not_ready` kích hoạt việc tải. Leader gửi lại quyết định tới khi máy xác nhận đã áp dụng | `peer.py` (`_beat_loop`, `_sync_loop`, `rpc_prepare`), `origin.py` (`_resend_decisions`) | Xong |
| 6 | Giám khảo Claude chưa có tiêu chí "đạt" | Mỗi gói kèm `eval/cases.json`: 20 câu cố định, mỗi câu có đáp án hoặc ý định. Chấm theo thứ tự: kiểm cứng (ngôn ngữ, chữ hỏng; sai giá và lộ lời nhắc trượt cả bản), rồi giám khảo chấm đạt hoặc trượt từng câu, ngưỡng 80%. Claude chấm mỗi câu 2 lần, đổi thứ tự. llama.cpp chạy `temperature 0`, `seed 42`. Đo độ đúng trên 20 bản có nhãn (10 tốt, 10 hỏng) | `evalset.py`, `judge.py`, `validator.py`, `judge_eval.py`, `app.py`; test `tests/test_judge.py` | Một phần. Bộ luật offline đúng 19/20, nhưng đây là cận trên lạc quan vì bộ nhãn và bộ luật cùng một nhóm viết. Claude (Haiku 5.5) đo thật: đúng 20/20, 0 lọt, 0 trượt oan. Claude không đặt được temperature hay seed vì model từ chối giá trị lấy mẫu khác mặc định; thay vào đó chấm 2 lần và chỉ đạt khi cả hai lần đạt |

### Lỗi nặng N1–N10

| # | Phản biện | Đã làm | Ở đâu | Trạng thái |
| --- | --- | --- | --- | --- |
| N1 | Vòng đời bản chen nhau | Vòng đời `uploaded → trial → approved → committing → current → retired`, hoặc `→ dead` (trạng thái cuối). Raft từ chối mọi bước khác. Phiếu duyệt ghi `baseline` (so với bản nào) và bị từ chối nếu bản đó không còn là bản hiện hành. Mỗi lúc chỉ một bản đang phát | `state.py`; test `tests/test_units.py::test_state_machine_enforces_the_lifecycle`, `tests/test_judge.py::test_rejected_verdict_is_resigned_with_the_new_baseline` | Xong |
| N2 | Cắt đôi nhóm; bully thành đồ trưng bày | **Bỏ bully.** Máy gửi `Origin/Beat` thẳng cho leader Raft; danh sách máy sống và trưởng nhóm nằm trong Raft (lệnh `members`); `assign_index` chống tin cũ. Trưởng nhóm ưu tiên máy không chạy trợ lý (A3, B3, C3) | `origin.py` (`_membership`, `_pick_leader`, `rpc_beat`), `peer.py` (`_adopt_leader`), `proto` (`Beat`); test `test_raft_owns_room_membership_split_room_and_cut_off_leader`, `test_origin_sends_about_one_copy_per_room_and_survives_room_leader_loss` | Xong |
| N3 | Quay lui đá luật "chỉ tăng" | Quay lui = phát bản mới có cùng file (`rollback --to N`). "Chỉ tăng" tính theo chỉ số Raft của lệnh chốt. I1 không còn ngoại lệ | `publisher.rollback`, `cli.py`, `peer._activate`, `checker.py`; test `test_rollback_publishes_a_new_version_with_old_files`, `tests/test_units.py::test_rollback_is_a_new_version_and_current_only_increases` | Xong |
| N4 | Ai cũng gửi được "đạt" cho leader | Ba khóa Ed25519: origin, operator, validator. Leader kiểm chữ ký người vận hành và validator trước khi ghi. Khóa origin chỉ chứng nhận mục đã chốt, kèm chỉ số Raft và nhiệm kỳ | `state.Keys`, `origin.py` (`_operator`, `rpc_submit_verdict`, `_attest`), `cli.py keygen`, `runtime.py` | Xong. Giới hạn ghi rõ: 3 node kho gốc dùng chung khóa origin |
| N5 | Bandit chưa chắc thắng | Bandit dùng trung bình có chiết khấu cộng phạt theo số yêu cầu đang chờ (đã có từ trước). Thêm hạn chờ mỗi khối **thích nghi** (max(`chunk_deadline`, 4 × trung vị), chỉ huỷ khi có nguồn khác; hạn cố định 1 s từng gây nghẽn dây chuyền ở E2) và đường so sánh `least_loaded`. E8 chạy 4 cách chọn trên một phòng 12 máy | `selection.py`, `peer.py` (`_expire_slow`), `experiments.py` (E8); test `tests/test_sim_net.py::test_least_loaded_picks_the_source_with_least_queued_work` | Đã đo (E8, 3 lần chạy mỗi cách, [kết quả](results/summary.md)): cả nhóm xong sau 19,0 s với chọn ngẫu nhiên, 13,9–14,4 s với ít tải nhất, trọng số cố định và bandit (lần chạy lại sau I7, I8, lease; lần trước 20 s và 13,1–13,5 s). Bandit ngang hai cách tốt kia chứ không hơn rõ. E2 sau khi đổi hạn chờ: FleetCast p50 9,5 s, trước đó 42 s |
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

- **Độ đúng của giám khảo Claude** đã đo thật (`python -m fleetcast.judge_eval --judge claude`):
  20/20 bản có nhãn. Bộ nhãn nhỏ, do cùng nhóm viết.
- **Docker chưa chạy lại** sau các thay đổi: Docker Desktop đang tắt. Chỉ
  `docker compose -f deploy/compose.yml config` đã được kiểm, với file khóa giả.
- **Thí nghiệm E1–E9 đã chạy lại** sau I7, I8, lease và chế độ relay
  (`experiment all --out runs`, E9 chỉ với giám khảo `rules`; số Claude của E9 là lần đo trước).
  Kết quả ở [`results/summary.md`](results/summary.md) và README.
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
| 18 | **K2: chuyền khối giữa các phòng (relay), chế độ tùy chọn.** Bật bằng `relay` trong spec (`spec --relay`, `experiment --relay`); mặc định tắt và hành vi cũ giữ nguyên. Phòng nhà của khối tính tất định từ hash; chỉ trưởng nhóm phòng nhà lấy khối từ kho, các trưởng nhóm khác lấy từ người đó (`Have`/`ListHave`/`GetChunk` chỉ giữa các trưởng nhóm); dự phòng về kho khi phòng nhà không có trưởng nhóm, mất liên lạc, hoặc chưa có khối sau `relay_fallback` (4 s, `fast` 1 s). Không đổi Raft, rào, cổng, bộ duyệt, cờ thu hồi; không thêm bất biến | `config.py` (`relay`, `home_room`, `Timing.relay_fallback`), `peer.py` (`_relay_choice`, `_relay_announce`, `_relay_list`), `cluster.cut_rooms`, `experiments.py` (E1, E2, E4); test `tests/test_relay.py`; `docs/contract.md` mục 7 | Kho gửi G bản (một bản mỗi phòng) là điểm yếu đã ghi trong README; relay đưa về khoảng 1 bản, đổi lại khoảng G − 1 bản đi giữa các phòng. Đo được (E1, E2, E4): kho gửi 1,00 bản, 2,00 bản giữa phòng, nhưng cả đội xong **chậm hơn** chế độ mặc định (E2: 18,3 s so với 9,5 s) vì hàng đợi gửi FIFO của trưởng nhóm phòng nhà; lý do và số đo ở README |
| 19 | **Raft bầu thăm dò (pre-vote) và ba lỗi bầu cử/đọc tìm ra khi chạy đủ 20 container** trên Docker 2 CPU | `raft.py`, `origin_client.py`, `proto/fleetcast.proto` | (a) Kho gốc bị đói CPU lỡ nhịp tim, tự tăng nhiệm kỳ, buộc leader khỏe lùi xuống: 41 nhiệm kỳ trong 6 phút, lần phát đầu mất 195 s. Pre-vote (luận án Raft §9.6) chặn việc đó. (b) Hạn bầu rút lúc bắt đầu nên hai ứng viên bị đồng bộ và chia phiếu mãi: nay rút lại lúc một lần bầu kết thúc. (c) ReadIndex so giờ gửi, đồng hồ Windows 15,6 ms làm leader bị cô lập xác nhận nhầm (test chập chờn 2/10): nay so số thứ tự gửi. (d) Gửi lệnh đúng lúc đang bầu bị báo `REJECTED` rỗng: nay hỏi lại. (e) Máy chạy app khởi động lại không nạp lại bản hiện hành, cổng báo `NO_READY_MACHINE` tới lần phát sau: nay nạp lại (`peer.py`, `role="restart"`). Contract v2.5 |
| 20 | **Chia khối đều cho 3 node kho gốc**: mỗi khối có 2 node nhà, tính từ hash (`origin_order`: danh sách node xoay theo `int(hash[:8], 16) % 3`). Upload gửi vào node nhà (node nhà chết thì sang node còn lại); máy, validator, dashboard đọc theo cùng thứ tự; chép bù ưu tiên node nhà còn thiếu. Không chuyển khối cũ, không đổi Raft, rào, cổng, bộ duyệt, cờ thu hồi | `origin_client.py` (`origin_order`, `OriginClient.get_chunk`), `publisher.py`, `peer.py`, `validator.py`, `origin.py` (`_repair`), `experiments.py` (E1); test `tests/test_placement.py`; `docs/contract.md` mục 2 | Trước đây upload luôn gửi vào origin-1 và origin-2 (origin-3 giữ 0/35 khối trong E1), còn người đọc hỏi node `hash % 3` trước nên 1/3 lần đọc gặp `NOT_FOUND`. E1 (cùng seed, [kết quả](results/summary.md)): số khối giữ 35/35/0 → 22/24/24 trên 35; `NOT_FOUND` 33 → 0 (FleetCast); byte FleetCast gửi từ origin-1/2/3: 3,75/2,56/0 MB → 1,78/2,56/1,97 MB. Tải thẳng n = 48 xong 15,0 s → 10,4 s vì cả 3 node cùng gửi. Contract v2.7 |
| 21 | **Mọi máy trong phòng chạy trợ lý (`apps`), chế độ tùy chọn.** `demo_spec(apps="none"\|"last"\|"all")`, `spec --apps`, `experiment --apps` (E4–E6), `dashboard --mode sim --apps`, `scripts/demo_live.py up` (mặc định `all`, `--apps last` để quay lại cách cũ). Mặc định `"last"`: chỉ A4, B4, C4 như trước; `app_last=False` vẫn là `"none"`. Không đổi `_pick_leader`: khi mọi máy chạy trợ lý, trưởng nhóm là máy hạng cao nhất còn sống và cũng phục vụ khách. Cổng, validator, lưu lượng nhân đôi và bộ giám sát vẫn chọn trong các máy có `app` của spec (không ghi cứng A4). Demo live: cả 12 máy có `LLAMA_URL` và chờ llama khỏe, vẫn **một** tiến trình llama dùng chung (`--parallel 2` trên Docker 2 CPU), dashboard ghi "12 máy dùng chung 1 tiến trình llama (giả lập)". Không đổi Raft, rào, chia khối, relay, cờ thu hồi, cookie phiên; không thêm bất biến | `config.py` (`demo_spec(apps=...)`, `APPS_MODES`), `cli.py`, `experiments.py` (`APPS`), `deploy/compose.demo.yml`, `scripts/demo_live.py` (`set_apps`), `dashboard/scenes.py` (cảnh 5 "chỉ vào" máy kẹt; cảnh 10, 11 đọc máy từ spec), dashboard JS (chú thích sơ đồ, validator hỏi máy nào, trang Thành phần: số slot llama); test `tests/test_apps_all.py`; `docs/contract.md` mục 7 | Ngoài đời mọi máy nhận mô hình đều phục vụ khách. Chế độ này cũng cho thấy cảnh "1 máy kẹt ở bản cũ": cổng bỏ qua máy đó (bị cách ly, chưa có bản mới), các máy khác trả lời thay; gỡ kẹt thì máy lên bản mới, được gỡ cách ly rồi mới nhận khách lại |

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

## 4. Soát lỗi thiết kế (16/12/2026)

Bản soát lỗi đọc **báo cáo thiết kế** (bản chatbot báo giá, 30 máy, llama.cpp). Code trong repo đã
khác bản đó ở nhiều chỗ (sau bản phản biện ở mục 1), nên mỗi mục dưới đây ghi: code hiện tại đã có
chưa, lần này sửa gì, và chỗ nào còn thiếu. Các mục về **câu chữ và con số trong báo cáo** (phần B,
phần lớn phần C) nằm ngoài repo; nhóm sửa trong báo cáo.

### A. Lỗi làm hệ chạy sai

| # | Bản soát lỗi | Trạng thái trong code | Ở đâu |
| --- | --- | --- | --- |
| A1 | Cổng mất liên lạc với kho vẫn trả bản cũ ("chế độ suy giảm") | **Sửa lần này.** Code cũ có lỗi này thật: cổng trả lời bằng bản đọc lần cuối, kể cả khi không còn hỏi được kho, và cả trong khoảng giữa hai lần đọc sau khi bản mới đã chốt. Nay mỗi lần đọc có xác nhận kèm **lease**; leader chờ mọi lease hết hạn rồi mới ghi lệnh chốt; leader mới chờ một hạn lease trước lần chốt đầu. Hết lease mà không đọc lại được thì cổng trả `ORIGIN_UNREACHABLE`. Bỏ chế độ suy giảm, ghi rõ là chọn nhất quán (CAP). Cả hai cổng luôn "nóng" (đều đọc định kỳ) từ trước. Chưa làm: lưới an toàn phía máy (máy từ chối câu gắn bản cũ hơn lệnh chốt nó đã nhận) | `gateway.py` (`usable`, `refresh(after=)`), `origin.py` (`rpc_get_state`, `_commit_after_leases`), `proto` (`StateReply.lease_ms`), `config.Timing.gateway_lease`; test `test_session_cookie_stops_a_stale_gateway_from_going_back` (sửa: cổng bị cắt nay từ chối cả phiên mới), `tests/test_checker.py` với lỗi cài sẵn `stale_gateway` |
| A2 | Leader mới chưa biết lệnh nào đã chốt | **Đã có từ trước.** Không bầu cho ứng viên có log cũ hơn; lệnh rỗng đầu nhiệm kỳ và chờ nó chốt (`leader_ready`) trước khi đọc hay làm tiếp rào; ReadIndex chờ áp dụng tới `commit_index`; nhiệm kỳ, phiếu bầu và log được fsync trước khi trả lời; máy chỉ kéo trạng thái đã áp dụng | `raft.py` (`rpc_request_vote`, `_become_leader`, `read_index`, `FileRaftStorage`); `tests/test_raft.py` |
| A3 | Điều kiện của lệnh chỉ kiểm lúc ghi | **Đã có từ trước.** Mọi node kiểm lại điều kiện lúc áp dụng (`FleetState.apply`); lệnh không thỏa thành `rejected` giống nhau trên mọi node; leader trả kết quả sau khi áp dụng | `state.py`, `raft.py` (`CommandRejected`); `tests/test_units.py::test_state_machine_enforces_the_lifecycle` |
| A4 | Bộ kiểm tra không thấy lỗi đọc cũ; thiếu bất biến cho Raft | **Sửa lần này.** Thêm **I7 "đọc mới nhất"** (so theo giờ máy lúc yêu cầu tới cổng, không theo chỉ số Raft cổng đã ghim) và **I8 "mỗi nhiệm kỳ một leader"**. Câu đang dở lúc chốt được phép. "Log Raft thống nhất" (I8 của bản soát lỗi) đã có trong I6. Câu của validator không đi qua cổng nên không vào I1/I3/I5. Chỉ số Raft được gọi lại là "số thứ tự chung", không phải đồng hồ logic. E7(c) của báo cáo không áp dụng: lỗi `ignore_death_cert` trong code có hậu quả thấy được (máy phòng thử đã nạp v3) | `checker.py` (`_check_read_latest`, `_check_one_leader_per_term`), `gateway.py` (`user_reply.arrived`), dashboard tab Bất biến |
| A5 | Bản lỗi đã lên hiện hành không quay về nhanh được | **Một phần, cách khác.** Quay về = phát bản mới cùng file với bản tốt (`rollback --to N`), người vận hành ký duyệt luôn nên không chấm lại; khối trùng hash nên không tải lại; kho và máy giữ khối của `keep_versions` (3) bản gần nhất. Vẫn đi qua rào sẵn sàng, nên là vài lệnh Raft chứ không phải một. Không thêm lệnh "Quay về" một bước: rào bảo đảm mọi máy đã nạp lại bản tốt trước khi chốt | `publisher.rollback`, `state.retained_versions`; test `test_rollback_publishes_a_new_version_with_old_files` |
| A6 | Bộ duyệt: câu rơi vào máy giả, nhiệt độ, bảng giá | **Phần lớn đã có hoặc không áp dụng.** Validator chỉ hỏi máy chạy ứng dụng của phòng thử. Claude không gửi tham số lấy mẫu; trả lời theo JSON schema; kiểm cứng là căn cứ chính; Claude lỗi hay quá hạn thì không có phán quyết và bản đứng chờ. Phiếu ghi `baseline` và chỉ nhận khi bản còn ở `trial`, nên phiếu trễ không đổi được kết quả. Còn mở: đổi sang giám khảo `rules` là thao tác của người vận hành và `rules` *có* quyền cho đạt; bộ đề nằm trong gói do chính người phát hành ký (chưa có người ký thứ hai) | `validator.py`, `judge.py`, `state._apply_verdict` |
| A7 | Rào: chốt khi không máy nào sẵn sàng; phiếu không gắn lần chốt | **Sửa lần này:** rào cần ít nhất 2/3 số máy trong cấu hình và ít nhất 1 máy mỗi phòng, kiểm cả lúc leader định mở rào và lúc Raft áp dụng `tpc_start`. **Đã có:** phiếu chỉ đếm trong lượt pha 1 của đúng `txid` (leader mới hỏi lại từ đầu); máy trượt hạn bị cách ly bằng lệnh Raft và được bỏ cách ly khi đuổi kịp; không chốt bản cũ hơn bản hiện hành; thu hồi được bản ở `uploaded`. Chưa làm: phiếu chưa mang số lần khởi động của máy; đổi theo nửa đội (K5) | `state.quorum_problem`, `origin._leader_step`; test `tests/test_units.py::test_a_barrier_needs_two_thirds_of_the_fleet_and_every_room` |
| A8 | Trưởng nhóm chết thì cả phòng đổ về kho; bully | **Đã có phần chính:** không có bully; leader Raft chỉ định trưởng nhóm mới khi trưởng nhóm cũ vắng mặt. Còn mở: trong lúc chưa có trưởng nhóm mới, sau `leaderless_fallback` (4 s) mọi máy của phòng được lấy thẳng từ kho; chưa giới hạn "mỗi khối mỗi phòng một máy". **Chuyền khối giữa các phòng (K2) đã làm, dạng chế độ tùy chọn** (`ClusterSpec.relay`, mặc định tắt): kho gửi khoảng 1 bản cho cả đội; trưởng nhóm của phòng khác lấy khối từ trưởng nhóm phòng nhà và về kho khi phòng nhà không có trưởng nhóm, không liên lạc được hoặc chưa có khối sau `relay_fallback`. Khi trưởng nhóm phòng nhà chết, các trưởng nhóm khác lấy phần của phòng đó từ kho tới khi Raft chỉ định người mới (đo ở E4) | `origin._membership`, `peer._may_use_origin`, `peer._relay_choice`; test `tests/test_relay.py` |
| A9 | Chưa có mô hình đe dọa | **Sửa lần này (tài liệu):** thêm mục mô hình đe dọa. Đã có: người vận hành ký manifest bằng khóa không nằm trên kho, máy kiểm chữ ký đó; validator ký phiếu. Giới hạn ghi rõ: chưa có mTLS, mã phiên chưa ký HMAC, 3 node kho dùng chung khóa origin, máy chưa tự kiểm chữ ký validator | `docs/contract.md` mục 10b |
| A10 | Khối ghi dở được tính là bản sao; dọn khối đua với tải lên | **Đã có từ trước:** ghi tệp tạm, fsync, đổi tên nguyên tử, xoá tệp tạm khi khởi động; kho băm lại khối khi nhận; khối được ghim khi tải lên và có khoảng chờ trước khi xoá. Còn thiếu test riêng cho cuộc đua tải lên với dọn rác (như N6) | `blobstore.py`, `origin.py` (`_pin`, `_gc_loop`) |

### B. Con số trong báo cáo

B1–B9 là con số và giả định trong báo cáo, không nằm trong repo; nhóm sửa trong báo cáo. Trong repo:

- B9 (bảng tham số thời gian): đã có ở `docs/contract.md`, bảng `Timing`; thêm `gateway_lease`.
- B10 (E9 quá ít bản): README ghi thêm khoảng tin cậy 95 % cho mọi kết quả E9.
- Số liệu README (kho gửi khoảng một bản mỗi phòng, 1,3–2,6 TB ở quy mô thật) đã theo bản phản biện.

### C. Gọi tên lệch giáo trình

| # | Sửa trong repo |
| --- | --- |
| C1 "2PC" | README và `docs/contract.md` mục 6 gọi là "đổi bản hai bước, mượn khung 2PC"; bỏ so sánh với Spanner và Paxos Commit |
| C2 "Bully" | Code đã bỏ bully từ trước; README ghi "bầu nhờ dịch vụ điều phối" (DS4 §5.4.3) |
| C3 "Anti-entropy" | README gọi là "kéo định kỳ kết hợp leader đẩy thông báo"; tên trong code giữ nguyên |
| C4 "Siêu nút thỏa Note 5.7" | `docs/contract.md` đã ghi không dùng cách nào trong Note 5.7 |
| C5 "Đồng hồ logic" | README, `checker.py` và bảng trích dẫn gọi là "số thứ tự chung" |
| C6 "Quorum ghi" | Repo chỉ ghi "W = 2" |
| C7 Mô hình nhất quán | `docs/contract.md` mục 8: tính tuyến tính của con trỏ "bản hiện hành"; đọc đơn điệu là lưới an toàn |
| C8 Giấy chứng tử | Đã đổi thành "cờ thu hồi" từ trước |
| C9 và "tập trung có nhân bản" | Thuộc báo cáo |

### D. Demo và phạm vi

- Cảnh có lỗi theo sự kiện, đưa cụm về đầu, trình chiếu từng bước: có trong dashboard (cảnh 1–9,
  `POST /api/reset`, chế độ Giải thích).
- Cảnh 3 cho thấy cờ thu hồi có tác dụng: máy phòng thử A4 đã nạp v3 rồi gỡ v3 khi nhận cờ (bước
  "nạp v3 bên cạnh bản đang chạy" và "nhận cờ thu hồi" trong chế độ Giải thích); I3 kiểm máy đã
  biết cờ thì không nạp hay phục vụ bản đó.
- Thu nhỏ theo tỉ lệ: demo và thí nghiệm chạy trên simulator, phụ đề biểu đồ ghi "Dữ liệu mô phỏng".
- Docker, laptop thứ hai, llama.cpp: chưa chạy lại (mục 1, "Chưa làm hoặc chưa kiểm").

### E. Quyết định của nhóm (code chưa đổi)

| Việc | Bản soát lỗi đề xuất | Hiện tại |
| --- | --- | --- |
| Bandit | Bỏ khỏi lõi | Giữ làm một lựa chọn; E8 đo bandit ngang "ít tải nhất" (13,9 s so với 14,4 s, trung bình 3 lần), không hơn rõ |
| Chạy bóng | Bỏ | Giữ, chỉ đếm, không gửi câu hỏi người dùng tới giám khảo |
| Chế độ suy giảm của cổng | Lease, hoặc bỏ hẳn | Đã làm lease và bỏ chế độ suy giảm |
| Trưởng nhóm | Leader chỉ định | Đã làm từ trước |
| Bảo mật | Mô hình đe dọa, người vận hành ký | Đã có; mTLS chưa làm |
