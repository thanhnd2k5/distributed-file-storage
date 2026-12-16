# Log JSONL và bất biến

Mã nguồn: [`fleetcast/eventlog.py`](../fleetcast/eventlog.py) (ghi và đọc) và
[`fleetcast/checker.py`](../fleetcast/checker.py) (kiểm I1–I8).

## 1. Định dạng

Mỗi node ghi một file `<node>.jsonl` trong thư mục log, mỗi dòng là một sự kiện:

```json
{"ts": 1797300000123.456, "node": "A1", "seq": 17, "ri": 14, "ev": "version_switch", "from": 1, "to": 2, "reason": "commit", "raft_index": 14}
```

| Trường | Ý nghĩa |
| --- | --- |
| `ts` | Thời điểm, mili giây kể từ epoch (số thực, 3 chữ số lẻ). Không dùng để xếp thứ tự giữa các máy. Chỉ có hai chỗ dùng: I4 đo khoảng cách tới lần gây lỗi cuối, và I1 xếp các câu trả lời trong một phiên |
| `node` | Id node (`origin-1`, `A1`, `gw-1`, `validator`, …). Bộ dàn cảnh của simulator ghi dưới tên `harness` |
| `seq` | Số thứ tự riêng của node, tăng chặt, **kể cả qua các lần khởi động lại**: số tiếp nối được đọc từ cuối file của chính node |
| `ri` | Chỉ số Raft của trạng thái mà node đang biết lúc ghi sự kiện: `applied_index` ở kho gốc, `view_index` ở máy và cổng. Validator và `harness` không ghi trường này |
| `ev` | Tên sự kiện (bảng dưới) |

Các trường còn lại tuỳ theo sự kiện.

- **Đồng hồ chung là chỉ số Raft.**
  - Thứ tự trong một máy là `seq`.
  - Thứ tự chung của cả đội (duyệt, chốt, thu hồi, chỉ định trưởng nhóm, cách ly) là chỉ số trong
    log Raft, tức trường `index` của `raft_commit`.
  - Mọi sự kiện còn mang `ri`; các yêu cầu mang chỉ số mà cổng đã ghim (`raft_index` ở
    `user_reply`, `request_index` ở `serve`).
- Hệ không dùng đồng hồ vector.
- `read_log_dir` đọc mọi file `*.jsonl` và bỏ qua dòng cuối bị rách khi tiến trình bị giết.
- Mỗi node chỉ ghi vào file của mình, nên trong Docker các container dùng chung một volume
  `logs` mà không đụng nhau.

## 2. Danh sách sự kiện

Bảng này lấy từ mọi lời gọi `.emit(` trong lõi `fleetcast/`, không tính `fleetcast/dashboard/`.
Cột "Kiểm tra" ghi bất biến dùng tới sự kiện đó.

### Kho gốc và Raft (`origin.py`, `raft.py`)

| `ev` | Trường | Kiểm tra |
| --- | --- | --- |
| `node_start` | `role="origin"`, `chunks` | |
| `raft_role` | `role="follower"`, `term` | |
| `raft_election` | `term` | |
| `raft_prevote_denied` | `term` (nhiệm kỳ đã xin thăm dò) | |
| `raft_leader` | `term` | I8 |
| `raft_committed` | `index`, `first`, `term`, `acked` (follower đã ghi). Leader ghi lúc đa số đã có mục, tức lúc mục được chốt | I7 |
| `lease_wait` | `txid`, `seconds`: leader chờ lease đọc của cổng hết hạn trước khi ghi lệnh chốt | |
| `tpc_waiting_quorum` | `version`, `reason`: chưa đủ 2/3 số máy hoặc có phòng không còn máy nào, nên chưa mở rào | |
| `raft_follow` | `term`, `leader` | |
| `raft_commit` | `index`, `term`, `cmd` (kiểu lệnh), `version`, `digest` (16 ký tự hex đầu của SHA-256 của lệnh dạng canonical JSON), `rejected` (`null` hoặc lý do), `result` (dict kết quả của `FleetState.apply` hoặc `null`; lệnh lặp lại có `duplicate: true`) | I1, I3, I4, I5, I6 |
| `publish` | `version`, `chunks` | |
| `verdict_recorded` | `version`, `verdict`, `judge`, `score`, `baseline` | |
| `verdict_refused` | `error`: chữ ký validator sai | |
| `room_assigned` | `group`, `leader`, `live`: leader Raft vừa ghi lệnh `members` | |
| `false_suspicion` | `target`, `extra_s` (phần hạn chờ cộng thêm cho máy đó) | |
| `quarantined` | `target`, `txid` | |
| `quarantine_lifted` | `target`, `version` | |
| `tpc_phase1` | `txid`, `version`, `participants` | |
| `tpc_votes` | `txid`, `yes` (danh sách), `reason` (`""` = đủ phiếu; `stalled` = có máy đứng yên `prepare_window`; `timeout` = chạm `prepare_cap`; hoặc lý do phiếu `no`), `blame`, `seconds` (độ dài pha 1) | |
| `tpc_broadcast` | `txid`, `decision`, `targets` (các máy chưa xác nhận) | |
| `leader_step_rejected` | `error` | |
| `chunk_stored` | `hash`, `bytes`, `source="publisher"`, `ok=true`, `actual` | I2 |
| `chunk_served` | `hash`, `to`, `bytes`. Đây là byte thật sự ra khỏi kho gốc | |
| `blob_gc` | `count` | |
| `chunk_repair` | `copied`, `lost`: chép bù khối có ít hơn 2 bản | |

### Máy trong đội (`peer.py`)

| `ev` | Trường | Kiểm tra |
| --- | --- | --- |
| `node_start` | `role="peer"`, `group`, `incarnation`, `active`, `chunks`, `app` | I5 (lấy phòng), mốc khởi động lại |
| `peer_up` / `heartbeat_lost` | `peer` | |
| `false_suspicion` | `target`, `extra_s` | |
| `leader_unreachable` | `leader`, `assign_index` | |
| `leader_follow` | `leader`, `assign_index`, `via` (`raft` hoặc `heartbeat`), `previous` | I6 |
| `leader_stepped_down` | `successor`, `assign_index`: máy này vừa thôi làm trưởng nhóm | |
| `stale_leader_ignored` | `leader`, `assign_index`, `my_index`, `via` | |
| `stale_notice_ignored` | `sender`, `assign_index` | |
| `quarantine` | `on`: máy thấy mình bị cách ly hoặc được thả | |
| `sync_error` | `error` | |
| `bad_signature` | `what` (`manifest` hoặc `current`), kèm `version` hoặc `txid` | |
| `chunk_stored` | `hash`, `source` (id máy, `@origin` hoặc `@push`), `bytes`, `ok`, `actual` (hash thật của dữ liệu), `ms` (không có với `@push`) | I2 |
| `chunk_rejected` | `hash`, `source`, `actual` | |
| `chunk_fetch` | `hash`, `source` (id máy, `@origin`), `bytes` (cỡ khối theo manifest): máy vừa gửi yêu cầu lấy một khối. Chỉ để quan sát (dashboard vẽ chặng đang chạy); kết thúc bằng `chunk_stored` hoặc `chunk_fetch_dropped` | |
| `chunk_fetch_dropped` | `hash`, `source`: một lần lấy kết thúc mà máy vẫn chưa có khối (lỗi, quá hạn, bị huỷ, sai hash) | |
| `chunk_push` | `hash`, `to`, `bytes`: trưởng nhóm bắt đầu đẩy một khối cho một máy trong phòng (`Push`); máy nhận ghi `chunk_stored` với `source="@push"` | |
| `chunk_push_dropped` | `hash`, `to`, `why` (`lost`, `refused`, `already had`): lần đẩy đó không lưu thêm khối ở máy nhận | |
| `chunk_deadline` | `hash`, `source`, `limit_s` (hạn thích nghi lúc huỷ): yêu cầu quá hạn, có nguồn khác nên bị huỷ | |
| `relay_fetch` | `hash`, `from_room` (phòng nhà của khối), `source` (trưởng nhóm phòng nhà), `reason="home_room"`, `bytes`, `ms`. Chỉ có khi spec bật `relay`: trưởng nhóm vừa lấy xong một khối từ trưởng nhóm của phòng khác | |
| `relay_fallback` | `hash`, `from_room` (phòng nhà của khối), `leader` (trưởng nhóm phòng nhà theo bản tóm tắt trạng thái, `""` nếu chưa có), `reason`: `no_leader` (phòng nhà chưa có trưởng nhóm), `unreachable` (không liên lạc được trưởng nhóm phòng nhà), `timeout` (trưởng nhóm phòng nhà chưa báo có khối sau `relay_fallback`), `failed` (lần lấy từ trưởng nhóm đó quá hạn, sai hash hoặc bị từ chối). Ghi lúc trưởng nhóm bắt đầu lấy khối đó thẳng từ kho gốc | |
| `relay_fetch_failed` | `hash`, `source`, `from_room`, `error`: một `GetChunk` tới trưởng nhóm phòng khác lỗi mạng hoặc quá hạn (`chunk_timeout`, kéo dài theo giới hạn băng thông, `docs/contract.md` mục 7); khối đó đi về kho (`relay_fallback` với `reason="failed"`) và trưởng nhóm hỏi `ListHave` của người kia | |
| `relay_unreachable` | `leader`, `room`, `error`: một `ListHave` tới trưởng nhóm phòng khác lỗi mạng; các yêu cầu khối đang chờ người đó bị huỷ, và khối của phòng đó lấy từ kho gốc cho tới khi người đó trả lời lại | |
| `relay_reachable` | `leader`, `room`: trưởng nhóm phòng khác trả lời lại (`Have` hoặc `ListHave`) | |
| `version_complete` | `versions` | |
| `app_load` | `version`, `role` (`active`, `trial`, `prepare`, hoặc `restart`: máy khởi động lại nạp lại bản hiện hành đã có trên đĩa) | I3, I5 |
| `app_load_failed` | `version`, `role`, `error` | |
| `app_unload` | `version`, `reason` (`revoked` hoặc `retention`) | |
| `version_switch` | `from`, `to`, `reason` (`commit` hoặc `catchup`), `raft_index` (chỉ số của mục chốt bản `to`) | I1, I5 |
| `downgrade_refused` | `active`, `offered`, `offered_index`, `active_index` | |
| `revocation_received` | `version`, `raft_index` | I3 |
| `tpc_vote` | `txid`, `version`, `vote="yes"`. Chỉ phiếu yes được ghi | |
| `tpc_done` | `txid`, `decision` | |
| `tpc_asked_raft` | `txid`, `decision` | |
| `serve` | `request_id`, `version`, `shadow`, `request_index` (chỉ số cổng đã ghim; `0` với câu hỏi chấm của validator), `probe` (`true` với câu thăm dò của bộ giám sát) | I3, I5 |
| `prompt_fault` | `on`, `versions`: lỗi "hỏng lời nhắc một máy" bật/tắt (`SetFault.corrupt_prompt`) trên máy này | |
| `peer_state` | `active`, `loaded`, `progress` (`{version: [đã có, tổng]}`), `leader`, `assign_index`, `dead`, `group`, `quarantined`. Thay đổi chỉ về tiến độ được ghi tối đa 5 lần mỗi giây | |
| `state_snapshot` | `active`, `active_index`, `loaded`, `dead`, `chunks`, `complete`, `bad_chunks` (khối có hash sai tên), `exclusive_held` (`{version: số khối chỉ thuộc bản đó}`), `orphans` (số khối không thuộc bản nào máy biết), `leader`, `assign_index`, `quarantined` | I2, I3, I4 |
| `blob_gc` | `count`, `orphans` (có khi đây là khối mồ côi: không bản nào máy biết dùng tới) | I3 |

### Cổng (`gateway.py`)

| `ev` | Trường | Kiểm tra |
| --- | --- | --- |
| `node_start` | `role="gateway"` | |
| `gateway_view` | `current`, `trial`, `current_index`, `raft_index` | |
| `stale_view_refused` | `offered`, `known`: bản tóm tắt cũ hơn bản đã thấy, bị bỏ | |
| `behind_session` | `request_id`, `min_index`, `known`: trả `BEHIND_SESSION` | |
| `origin_unreachable` | `request_id`: hết lease và không đọc lại được ở leader, trả `ORIGIN_UNREACHABLE` | |
| `user_reply` | `request_id`, `version`, `served_by`, `group`, `raft_index` (chỉ số đã ghim), `session`, `min_index`, `arrived` (giờ máy, ms, lúc yêu cầu tới cổng), `pinned_at` (giờ máy, ms, lúc cổng ghim chỉ số) | I1, I3, I5, I7 |
| `mixed_blocked` | `request_id`, `wanted`, `got`. Câu trả lời sai bản bị chặn, không tới người dùng | |
| `shadow_reply` | `request_id`, `version`, `served_by` | |
| `probe_reply` | `request_id` (bắt đầu bằng `probe-`), `version`, `served_by`, `group`, `raft_index`: câu thăm dò của bộ giám sát. Ghi **thay cho** `user_reply`, nên không tính vào số liệu khách; không gửi bản sao sang phòng thử | |
| `app_timeout` | `request_id`, `version`, `hosts` (máy có bản đó sẵn sàng nhưng quá hạn hoặc lỗi lúc trả lời): trả `APP_TIMEOUT` thay vì `NO_READY_MACHINE` | |

### Validator (`validator.py`)

| `ev` | Trường | Kiểm tra |
| --- | --- | --- |
| `node_start` | `role="validator"`, `judge`, `signs` (có khóa validator hay không) | |
| `judge_blocked` | `blocked` | mốc gây lỗi cho I4 |
| `judge_switched` | `judge` | |
| `pair_collected` | `version`, `count`: một cặp lưu lượng nhân đôi, chỉ đếm | |
| `eval_asked` | `version`, `case`, `n` (số thứ tự câu trong bộ, từ 1), `total`, `host` (máy phòng thử được hỏi), `question`, `expected` (câu trả lời mẫu, giá điền từ `prices.json` của gói). Ghi mỗi lần gửi một câu (hỏi lại máy khác thì ghi lại) | |
| `eval_answered` | `version`, `case`, `n`, `host`, `answer` (tối đa 600 ký tự), `ms`, `hard_ok`, `hard_reason` (kiểm cứng của riêng câu này, vd. `sai giá`) | |
| `eval_judged` | `version`, `case`, `n`, `ok`, `reason`, `judge_kind`: dấu của giám khảo cho một câu. Giám khảo chấm cả bộ trong một lượt, nên các dòng này ghi liền nhau ngay trước `judge_verdict`; câu đã trượt kiểm cứng không có dòng này | |
| `eval_answers` | `version`, `answered`, `total`, `stopped` (bộ câu `fail_fast` ngừng hỏi ở lỗi kiểm cứng đầu tiên) | |
| `eval_set_invalid` | `version`, `error`: gói không có bộ câu hỏi hợp lệ; kết luận là `fail` với `decided_by="eval_set"` | |
| `judge_start` | `version`, `cases`, `judge`, `judge_kind` (`rules`, `claude`, `sim`, …) | |
| `judge_verdict` | `version`, `verdict`, `reason`, `judge`, `score`, `passed`, `total`, `decided_by` (`hard_checks` hoặc `judge`), `judge_kind` | |
| `hold_set` | `on`: bật/tắt "dừng sau giám khảo" | |
| `verdict_held` | `version`, `verdict`, `passed`, `total`: phán quyết đã chấm, đang chờ người vận hành; chưa gửi Raft | |
| `verdict_released` | `version`, `verdict`, `by` (`operator` = bấm Tiếp, `hold_off` = tắt chế độ dừng, `gone` = bản đã rời phòng thử nên không gửi gì) | |
| `judge_unavailable` | `version`, `error`, `judge` | |
| `verdict_submitted` | `version`, `verdict`, `baseline`, `detail` | |
| `verdict_rejected` | `version`, `detail` (ví dụ phiếu chấm so với bản không còn là bản hiện hành) | |
| `validator_error` | `error` | |

### Giám sát sau phát hành, báo sai, Telegram (`monitor.py`, `telebot.py`, dashboard, CLI)

Không sự kiện nào ở đây là lệnh Raft; quyết định của người bấm đi vào Raft qua lệnh `rollback` /
`quarantine` (`raft_commit`, xem contract mục 5). Bộ kiểm tra bất biến bỏ qua các sự kiện này.

| `ev` | Ai ghi | Trường |
| --- | --- | --- |
| `monitor_state` | `monitor` | `on`, `interval`, `window`, `threshold`, `judge` |
| `monitor_paused` | `monitor` | `on`, `reason` ("v7 đang phát hành"; rỗng khi thăm dò lại). Một dòng mỗi lần đổi: bộ giám sát nghỉ khi có bản đang tải lên, thử, duyệt hoặc chốt (v2.11) |
| `monitor_control` | dashboard (live) | `on`, `interval?`: nút bật/tắt giám sát; dịch vụ `monitor` đọc và làm theo |
| `monitor_error` | `monitor` | `error`: mỗi lỗi khác nhau ghi một lần (vd. không đọc được trạng thái) |
| `probe_result` | `monitor` | `version`, `machine`, `room`, `probe` (mã câu), `kind` (`price`, `speed`, `contact`, `office`, `compare`, `switch`), `ok` (`null` = không chấm được, không tính), `why`, `by` (`hard_checks`, tên giám khảo hoặc `none`). Câu sai có thêm `question`, `answer`, `expected`. Lúc khởi động, dịch vụ `monitor` đọc lại các `probe_result` trong file log của chính nó để biết các bản trước hay sai loại câu nào (`bug_alert.weak`) |
| `bug_report` | dashboard, CLI `report` | `source` (`customer`/`staff`), `version`, với khách: `session`, `question`, `answer`, `served_by`; với nhân viên: `note`, `by` |
| `bug_alert` | `monitor`, dashboard, CLI `report` | `alert_id`, `version`, `label`, `source` (`monitor`/`customer`/`staff`), `suggest` (`rollback`/`quarantine`/`none`), `target`, `targets`, `machine` (máy gợi ý cách ly), `room`, `wrong`, `total`, `threshold`, `window`, `machines`, `rooms`, `examples` (tối đa 3: `question`, `answer`, `expected`, `machine`), `note`, `reports`, `created`, `expires` (epoch ms, 10 phút). Với `source="monitor"` (v2.11): `wrong`, `machines`, `rooms`, `examples` chỉ gồm câu sai được tính; `skipped` (số câu sai trong cửa sổ không tính vì thuộc loại vốn yếu), `weak` (mỗi loại vốn yếu: `kind`, `wrong`, `total` của các bản trước, `versions` (các bản đã gộp), `skipped`), `baseline` (các bản có thể quay lui về, so với chúng trước tiên). `reminder: true` (v2.11): cảnh báo trước của cùng bản và nguồn hết hạn mà chưa ai bấm; đây là lần nhắc cuối, sau đó không báo nữa cho tới khi có người quyết định |
| `bug_alert_action` | `telebot`, dashboard | `alert_id`, `action` (`rollback`/`quarantine`/`ignore`), `ok`, `via` (`telegram`/`dashboard`), `by`, `name`, `version`, `to`, `machine`, `raft_index`, `duplicate`, `error` |
| `decision_submitted` | kho gốc (leader) | `kind` (`rollback`/`quarantine`), `request_id`, `by`, `alert_id`, `to`, `machine`: lệnh có chữ ký đã qua kiểm, sắp ghi vào Raft |
| `telegram_on` / `telegram_off` | `telebot` | `chats`, `rollback_key` / `reason="no token"` (bot ngồi yên) |
| `telegram_unreachable` / `telegram_reachable` | `telebot` | `error`: ghi một lần mỗi khi mất / có lại kết nối; bot thử lại lặng lẽ |
| `telegram_alert_sent` | `telebot` | `alert_id`, `version`, `chats` |
| `telegram_unknown_chat` | `telebot` | `chat_id`, `user_id`, `username`: tin từ người không có trong danh sách, bị bỏ qua |
| `telegram_ignored` | `telebot` | `chat_id`, `user_id`, `reason`: nút bấm bởi người không có quyền |
| `telegram_rollback_done` | `telebot` | `alert_id`, `version`, `to`, `machines`, `total`: mọi máy đã chạy bản quay lui |
| `telegram_error` | `telebot` | `method`, `chat_id`, `error` (token đã bị xoá khỏi thông báo) |

### Gây lỗi và bộ dàn cảnh (`net/base.py`, `cluster.py`, node `harness`)

| `ev` | Trường | Kiểm tra |
| --- | --- | --- |
| `fault_set` | `delay_s`, `rate_bps`, `corrupt_next`, `block`, `unblock_all`. Node nào cũng có thể ghi | mốc gây lỗi cho I4 |
| `node_killed` / `node_restarted` | `target` | I2/I3/I4 cuối lượt bỏ qua máy kết thúc ở trạng thái bị giết; mốc gây lỗi cho I4 |
| `partition` | `group`, `side`, `others`. Cắt đường giữa hai phòng (`SimCluster.cut_rooms`) ghi thêm `rooms` = [phòng, phòng], với `group` = `"B-C"` | mốc gây lỗi cho I4 |
| `heal` | | mốc gây lỗi cho I4 |
| `isolate` | `target`, `on` | node bị cắt khỏi mọi node khác (dashboard sim); mốc gây lỗi cho I4. Ở live, mỗi node ghi `fault_set` với `block` / `unblock_all` |
| `pace` | `limit_bps` (`null` = bỏ) | giới hạn băng thông của cả 12 máy và 3 node kho gốc (dashboard sim, node `harness`). Ở live, mỗi máy và mỗi node kho ghi `fault_set` với `rate_bps`. Không phải mốc gây lỗi |

- Hai sự kiện `node_killed` và `node_restarted` chỉ có trong simulator. Trên Docker không ai ghi
  chúng; xem mục 4.
- `checker.FAULT_EVENTS` còn liệt kê `slow`, nhưng lõi không ghi sự kiện này.

## 3. Bất biến I1–I8 và cách bộ kiểm tra kiểm

`check(events, trial_group="A", settle_window=None)` làm hai bước:

1. **Dựng lại các sự thật chung từ `raft_commit`** (`RaftView`). Lệnh bị từ chối (`rejected`) và
   lệnh lặp lại (`duplicate`) không được tính. Các sự thật gồm:
   - chỉ số phiếu duyệt đầu tiên của mỗi bản: `verdict` hoặc `approve` có `pass`;
   - chỉ số chốt (`tpc_decide` commit);
   - chỉ số thu hồi: `revoke`, hoặc `verdict` có `fail`;
   - các lệnh `members`: chỉ số và trưởng nhóm được chỉ định;
   - các `tpc_start`;
   - danh sách máy bị cách ly lúc cuối;
   - bản hiện hành cuối cùng.
2. **Duyệt từng máy theo `seq`, rồi duyệt các phiên và các cổng.**

Mỗi vi phạm giữ lại dòng log gây ra nó để dashboard hiện ra. Ở bảng dưới, "chốt trước chỉ số
i" nghĩa là chỉ số chốt của bản đó nhỏ hơn hoặc bằng i (`RaftView.committed_by`).

| # | Phát biểu | Cách kiểm trong `checker.py` |
| --- | --- | --- |
| I1 | Không lùi phiên bản: không máy, không phiên người dùng, không cổng nào đi lùi. Quay lui là một bản mới, nên không có ngoại lệ | (a) **Máy:** mỗi `version_switch` phải có `to >= from` và `raft_index` lớn hơn chặt `raft_index` của lần đổi trước của máy đó. (b) **Phiên:** các `user_reply` cùng `session` (khác rỗng), xếp theo `ts`, có `version` không giảm. Đây là định nghĩa "lẫn bản". (c) **Cổng:** ở mỗi cổng, `raft_index` của các `user_reply` xếp theo lúc ghim (`pinned_at`; bản ghi cũ dùng `arrived`) không giảm. Không xếp theo `seq`: một câu trả lời chậm (mô hình bận) được ghi sau câu đến sau nó, mang chỉ số ghim cũ hơn mà không lùi |
| I2 | Mọi khối đã lưu có hash đúng bằng tên | (a) Mỗi `chunk_stored` phải có `ok` đúng và `actual == hash`. (b) Ở `state_snapshot` cuối lượt, `bad_chunks` phải rỗng; `bad_chunks` là kết quả quét lại đĩa bằng `BlobStore.corrupted()` |
| I3 | Tôn trọng cờ thu hồi, xét theo **lúc yêu cầu bắt đầu** | (a) Sau `revocation_received` của bản v (so theo `seq`), máy đó không được có `serve` hay `app_load` của v. (b) Một `serve` không phải shadow, hay một `user_reply`, của bản v với chỉ số đã ghim lớn hơn hoặc bằng chỉ số thu hồi của v là vi phạm. Yêu cầu đã ghim *trước* lúc thu hồi thì không tính, vì nó bắt đầu khi bản còn hợp lệ. (c) Ở `state_snapshot` cuối lượt: mọi bản bị thu hồi trong log Raft không được nằm trong `loaded`; `exclusive_held[v]` phải bằng 0; khi log Raft có cờ thu hồi thì `orphans` phải bằng 0 (máy tắt lúc thu hồi, bật lại thì không còn manifest của bản đó, nên khối của nó chỉ hiện ra dưới dạng khối mồ côi) |
| I4 | Máy sống hội tụ về bản hiện hành trong T giây sau lỗi cuối | `state_snapshot` cuối của mỗi máy phải có `active` bằng bản hiện hành dựng lại từ log Raft. Bỏ qua 3 loại máy: máy bị cách ly (theo snapshot hoặc theo Raft), máy bị giết tới cuối, và với `--settle T` thì máy có snapshot ghi chưa tới T giây sau sự kiện gây lỗi cuối cùng (`FAULT_EVENTS`), vì lúc đó chưa quyết được |
| I5 | Chưa duyệt thì không kích hoạt; bản thử không ra khỏi phòng thử | (a) Mỗi `tpc_start` phải có phiếu duyệt của bản đó ở chỉ số Raft nhỏ hơn. (b) Mỗi `version_switch` tới bản v với `raft_index` i: v phải chốt trước i. (c) Mỗi `serve` không phải shadow và mỗi `user_reply`: bản phải chốt trước chỉ số đã ghim. (d) `app_load` với `role="trial"` chỉ được xảy ra ở phòng thử. Tải trước và nạp sẵn (`role="prepare"`) ở mọi phòng là hợp lệ: đó là tầng "tải trước", không phải tầng kích hoạt |
| I6 | (thêm) Trưởng nhóm theo Raft; log Raft thống nhất | (a) Mọi node kho gốc ghi `raft_commit` ở cùng `index` phải có cùng `digest`. (b) Ở mỗi máy, `assign_index` của các `leader_follow` không giảm. (c) Nếu log Raft có lệnh `members` ở đúng chỉ số đó thì `leader` của `leader_follow` phải trùng trưởng nhóm lệnh đó chỉ định |
| I7 | (thêm, bản soát lỗi A4) Đọc mới nhất: yêu cầu tới cổng **sau** lúc lệnh chốt bản v được chốt phải nhận v hoặc mới hơn | Lúc chốt lấy từ `raft_committed` của leader (hoặc `raft_commit` sớm nhất của chỉ số đó). Mỗi `user_reply` có `arrived` được so với các lúc chốt theo giờ máy (`ts`), không theo chỉ số Raft: so theo chỉ số cổng đã ghim thì chính lỗi đọc cũ bị che mất. Yêu cầu tới trước lúc chốt (đang dở khi đổi bản) được phép nhận bản cũ. Mọi tiến trình chạy trên một máy nên dùng chung đồng hồ |
| I8 | (thêm) Mỗi nhiệm kỳ Raft nhiều nhất một leader | Các `raft_leader` cùng `term` phải cùng một node |

**Khi nào kiểm cuối lượt.**

- Phần "cuối lượt" của I2, I3 và I4 dùng `state_snapshot` **cuối cùng** của mỗi máy, ghi sau
  `node_start` cuối cùng.
- Máy mà `harness` ghi là đã bị giết và chưa bật lại thì được bỏ qua.
- Máy không có `state_snapshot` thì không được kiểm phần cuối lượt.
- `state_snapshot` được ghi trong 3 trường hợp:
  - `SimCluster.snapshot_all()`;
  - `python -m fleetcast run` dừng êm (Ctrl+C hoặc SIGINT);
  - các cảnh demo.

**Bản đồ lỗi cài sẵn sang bất biến.** Lấy từ `scenarios.TRIGGERS`, bật bằng `FLEETCAST_BUGS`.
E7 và `tests/test_checker.py` chạy từng tình huống kích lỗi hai lần, có lỗi và không có lỗi:

| Lỗi | Tác động trong code | Tình huống kích lỗi | Bất biến bắt được |
| --- | --- | --- | --- |
| `no_term_check` | máy theo lần chỉ định trưởng nhóm có `assign_index` cũ hơn; `Notify` cũ không bị bỏ | phát lại tới B1 một nhịp tim cũ của B2 với `assign_index` nhỏ hơn | I6 |
| `no_rehash` | khối nhận về không được băm lại | trưởng nhóm và kho gốc gửi khối bị lật bit | I2 |
| `allow_downgrade` | nhận bản tóm tắt cũ hơn và kích hoạt ở chỉ số Raft nhỏ hơn | sau khi v2 chốt, phát lại tới B1 bản tóm tắt thật, có chữ ký, chụp lúc "hiện hành = v1" | I1 |
| `ignore_death_cert` | bỏ qua cờ thu hồi (tên lỗi giữ từ thời "giấy chứng tử") | v3 hỏng bị giám khảo đánh trượt | I3 |
| `skip_approval` | leader và state cho hàng rào chạy khi bản thử chưa có phiếu duyệt | giám khảo không bao giờ trả lời | I5 |
| `stale_gateway` | cổng bỏ qua lease, trả lời bằng bản đã đọc lần cuối dù không hỏi được kho (chế độ suy giảm cũ) | cắt một cổng khỏi cả 3 node kho lúc rào v2 đang mở, rồi hỏi qua cổng đó sau khi v2 chốt | I7 |

## 4. Chạy bộ kiểm tra

```bash
python -m fleetcast check logs/                    # in PASS/FAIL từng bất biến; mã thoát 0 nếu tất cả đạt, 1 nếu không
python -m fleetcast check logs/ --json             # thêm báo cáo JSON: violations kèm dòng log
python -m fleetcast check logs/ --settle 10        # I4 chỉ xét snapshot ghi từ 10 s sau lỗi cuối
python -m fleetcast check logs/ --trial-group B    # phòng thử khác A
python -m fleetcast.checker logs/                  # cùng hàm main
```

- Trong test và simulator: `check(cluster.events(), spec.trial_group)` (xem `scenarios.finish`).
- `--settle` mặc định là 0, nghĩa là kiểm I4 ngay ở cuối lượt. `Timing.settle_window` (10 s ở
  `normal`, 5 s ở `fast`) chỉ là giá trị gợi ý.

**Trên Docker.**

- Log nằm trong volume `logs`:

  ```bash
  docker compose -f deploy/compose.yml --profile tools run --rm cli check /logs
  ```

- `compose.yml` đặt `stop_signal: SIGINT`, nên `docker compose stop` cho máy ghi `state_snapshot`
  trước khi thoát. Dừng cả cụm bằng `stop` ở cuối lượt là cách lấy đủ dữ liệu cho I2, I3, I4.
- `docker compose kill <máy>` (SIGKILL) là "máy chết": không có snapshot, nên máy đó không bị
  kiểm phần cuối lượt.
- Docker không có sự kiện `node_killed`.
  - Một máy bị `stop` giữa lượt rồi được `start` lại thì không sao, vì `node_start` mới xoá
    snapshot cũ.
  - Nhưng nếu máy đó nằm im tới cuối lượt, snapshot của nó vẫn bị I4 so với bản hiện hành mới.
    Muốn một máy chết hẳn tới cuối lượt thì dùng `kill`.
- Chưa kiểm chứng trên Docker thật: khi viết tài liệu này Docker Desktop không chạy.
