# Hợp đồng FleetCast

Tài liệu này mô tả những gì các thành phần hứa với nhau:

- dịch vụ gRPC và tài liệu có chữ ký;
- manifest và lệnh trong log Raft;
- hàng rào sẵn sàng (2PC);
- danh sách máy sống và trưởng nhóm do Raft giữ;
- cổng và quy tắc đọc đơn điệu.

Nguồn sự thật là code; mỗi mục ghi file tương ứng.

- Đặc tả dây: [`proto/fleetcast.proto`](../proto/fleetcast.proto), package `fleetcast.v1`.
  Mọi thay đổi hợp đồng được ghi ở mục [Lịch sử hợp đồng](#lịch-sử-hợp-đồng) cuối file này, như
  ghi chú đầu file proto.
- Định dạng log và bất biến nằm ở [`docs/log.md`](log.md).
- Đồng hồ chung của cả hệ là **chỉ số Raft**: số thứ tự của mục trong log Raft của kho gốc. Mọi
  quyết định toàn đội đều được xếp theo số này:
  - bản hiện hành;
  - phiếu duyệt;
  - cờ thu hồi;
  - trưởng nhóm;
  - danh sách máy bị cách ly.

  Mỗi node, cổng và cookie phiên của người dùng chỉ đi tới, không lùi, trên trục này.

## 1. Vận chuyển

Mã nguồn: `fleetcast/net/base.py`, `fleetcast/net/grpc_net.py`, `fleetcast/net/sim.py`.

- Mỗi node phục vụ các handler có khóa `"Service/Method"`, đúng tên trong proto. Bên gọi dùng
  `network.call(src, dst, method, request, timeout)`.
- Hai cách cài đặt dùng chung hợp đồng này:
  - `GrpcNetwork`: gRPC asyncio thật. Handler được dựng từ descriptor nên chỉ sinh lớp message
    (`scripts/gen_proto.py` ra `fleetcast/gen/fleetcast_pb2.py`), không có `*_grpc.py`.
  - `SimNetwork`: mạng giả lập trong một tiến trình, dùng cho test, thí nghiệm và dashboard ở
    chế độ sim.
- Các tài liệu phức tạp (manifest, tài liệu có chữ ký, bản tóm tắt trạng thái Raft) đi dưới dạng
  chuỗi JSON.
- Có hai loại lỗi:
  - `NetError`: tin không tới được nơi nhận (node chết, mạng bị cắt, bị bảng chặn, quá hạn). Kết
    quả phía bên kia là không biết.
  - `RemoteError(code, message)`: handler đã chạy và từ chối. Trên gRPC, lỗi này đi dưới dạng
    `FAILED_PRECONDITION` kèm detail JSON `{"code": ..., "message": ...}`. Phương thức không được
    phục vụ trả về `UNIMPLEMENTED`.
- Cấu hình gRPC:
  - message tối đa 64 MiB (`MAX_MESSAGE`), để khối 8 MiB đi qua thoải mái;
  - `grpc.enable_http_proxy=0`;
  - keepalive 10 s;
  - metadata `x-src` mang tên node gọi.
- Mỗi tiến trình có thể chạy nhiều node id, mỗi id một cổng; đây là "máy nhẹ" khi dùng spec
  `--style local`. Spec `--style docker` cho mọi node cùng cổng 7000, mỗi node một container.

**Bảng chặn tin trong code.** Thay cho việc ngắt mạng Docker trên WSL2, cắt mạng được làm ngay
trong tầng vận chuyển:

- `GrpcNetwork.blocked` là tập các cặp node `{a, b}`. Với một cặp đã chặn:
  - phía nhận hủy cuộc gọi với `UNAVAILABLE` ("blocked by fault table"), dựa vào `x-src`;
  - phía gọi ném `NetError` ngay.

  Vì node kiểm cả chiều vào lẫn chiều ra, chỉ cần đặt chặn ở một đầu là cắt được cả hai chiều.
- `Control/SetFault` với `block=[...]` thêm các cặp (node nhận lệnh, từng node trong danh sách).
  `unblock_all=true` gỡ mọi cặp có node đó.
- `SimNetwork` có cùng API (`block`, `unblock_node`), thêm `split` (cắt một nhóm thành nhiều
  phần) và `heal` (gỡ hết).
- Mỗi tiến trình giữ bảng của riêng nó. Dashboard ghi rõ trên màn hình rằng đây là cắt mạng mô
  phỏng trong code.

Các mã lỗi ứng dụng:

| Mã | Ai trả | Khi nào |
| --- | --- | --- |
| `NOT_LEADER` | `Origin/SubmitVerdict`, `Origin/GetState(confirmed=true)`; `Peer/GetChunk` khi bật `relay` | Node không phải leader Raft, hoặc là leader nhưng không xác nhận được với quá nửa (ReadIndex). `message` là gợi ý leader, nếu biết. `Origin/Submit` và `Origin/Beat` không ném lỗi này mà trả `ok=false` kèm gợi ý. Ở `Peer/GetChunk` (chỉ khi spec bật `relay`): máy của phòng khác xin khối mà không phải trưởng nhóm của phòng đó theo bản tóm tắt trạng thái của bên nhận (mục 7) |
| `NO_STATE` | `Peer/GetGroupState` | Máy chưa có bản tóm tắt trạng thái nào |
| `HASH_MISMATCH` | `Origin/PutChunk` | SHA-256 của dữ liệu khác tên khối |
| `BAD_NAME` | `Origin/PutChunk` | Tên khối không phải chuỗi hex 64 ký tự |
| `NOT_FOUND` | `Origin/GetChunk`, `Peer/GetChunk` | Không giữ khối đó |
| `BEHIND_SESSION` | `Gateway/Ask` | Cookie `min_index` của phiên lớn hơn chỉ số Raft cổng biết, kể cả sau một lần đọc lại |
| `NO_VERSION` | `Gateway/Ask` | Chưa có bản hiện hành |
| `NO_READY_MACHINE` | `Gateway/Ask` | Sau hai lượt thử, không máy ứng dụng nào (không bị cách ly, đã kích hoạt bản đó) trả lời được |
| `NO_APP` | `Peer/Serve` | Máy không chạy ứng dụng |
| `REVOKED` | `Peer/Serve` | Bản được hỏi đã có cờ thu hồi |
| `WRONG_VERSION` | `Peer/Serve` | Máy chưa nạp bản được ghim |
| `QUARANTINED` | `Peer/Serve` | Máy đang bị cách ly; chỉ yêu cầu shadow được trả lời |
| `NOT_ACTIVE` | `Peer/Serve` | Yêu cầu không phải shadow mà hỏi bản lớn hơn bản máy đã kích hoạt (bản đang thử, hoặc bản vừa chốt mà máy chưa đổi) |
| `REJECTED` | phía client (`OriginClient.submit_signed`) | `Origin/Submit` trả về `ok=false` kèm `error` |

## 2. Dịch vụ và phương thức

### Raft: chỉ chạy giữa 3 node kho gốc (`fleetcast/raft.py`)

| Phương thức | Việc |
| --- | --- |
| `RequestVote` | Ứng viên xin phiếu. Chỉ cấp phiếu khi log của ứng viên mới ít nhất bằng log của mình (election restriction). Với `pre_vote = true` là phiếu thăm dò (xem dưới): không ai đổi nhiệm kỳ hay phiếu của mình |
| `AppendEntries` | Leader nhân bản log và gửi nhịp tim. Câu trả lời có `match_index` và `conflict_index` (chỉ số đầu của nhiệm kỳ bị xung đột) để lùi nhanh |

Thêm vài chi tiết:

- Mỗi nhiệm kỳ, leader mới ghi một mục `noop`.
- Chỉ chốt các mục của nhiệm kỳ hiện tại khi đã đủ quá nửa node xác nhận.
- Hạn chờ bầu ngẫu nhiên trong 1–2 s (profile `normal`), để laptop bận không gây bầu cử giả.
  Hạn được rút lại lúc một lần bầu **kết thúc** mà không thắng, không chỉ lúc bắt đầu: một vòng
  phải chờ `rpc_timeout` của node không liên lạc được đã vượt hạn, nên hai ứng viên sẽ bắt đầu lại
  cùng lúc và chia phiếu mãi.
- **Bầu thăm dò (pre-vote, luận án Raft §9.6).** Trước khi tăng nhiệm kỳ, node hỏi
  `RequestVote(pre_vote=true, term = nhiệm kỳ + 1)`. Bên nhận đồng ý khi log của ứng viên đủ mới,
  **và** nó không còn nghe leader trong `raft_election_min` (leader thì luôn từ chối), **và** nó
  không vừa bỏ phiếu thật cho ứng viên khác trong `raft_election_min`. Không ai đổi nhiệm kỳ, phiếu
  hay hạn chờ vì phiếu thăm dò. Chỉ khi quá nửa đồng ý, node mới tăng nhiệm kỳ và xin phiếu thật;
  nó cũng bỏ cuộc nếu trong lúc hỏi đã có leader hoặc nó đã bỏ phiếu cho người khác. Bị từ chối
  thì ghi `raft_prevote_denied`. Lý do: trên Docker Desktop 2 CPU, một kho gốc bị đói CPU lỡ nhịp
  tim, tự tăng nhiệm kỳ và buộc leader khỏe phải lùi xuống: 41 nhiệm kỳ trong 6 phút, mỗi lần là
  một khoảng không có leader (lần phát v1 mất 195 s). Pre-vote không đổi điều kiện an toàn của
  Raft (I8 vẫn đúng): nó chỉ chặn bớt các cuộc bầu không cần thiết.
- Log không được nén và không có snapshot. Khi khởi động lại, trạng thái được dựng bằng cách áp
  lại cả log.
- `FileRaftStorage` lưu dữ liệu xuống đĩa trước khi trả lời:
  - nhiệm kỳ và phiếu bầu vào `raft-meta.json` (ghi file tạm, fsync rồi đổi tên);
  - log vào `raft-log.jsonl`. Dòng cuối bị rách sau khi node chết sẽ bị bỏ khi đọc lại.
- **ReadIndex** (`RaftNode.read_index`, theo luận án Raft §6.4):
  1. Leader ghi nhớ `commit_index`.
  2. Leader chờ tới khi quá nửa trả lời một `AppendEntries` được gửi *sau* thời điểm đó, trong
     cùng nhiệm kỳ. "Sau" được so bằng **số thứ tự gửi** (bộ đếm tăng dần), không bằng đồng hồ:
     đồng hồ vòng lặp trên Windows chỉ nhảy mỗi ~15,6 ms, nên một nhịp tim gửi ngay trước lúc bị
     cắt mạng có thể mang cùng giờ với lúc bắt đầu đọc và xác nhận nhầm cho một leader đã bị cô lập
     (lỗi chập chờn cũ của `test_partitioned_leader_cannot_confirm_reads_or_commit`).
  3. Leader chờ áp dụng tới chỉ số đã ghi nhớ.

  Leader bị cắt mạng (còn sống nhưng lạc) không xác nhận được nên ném `NotLeader`. Vì vậy cổng
  không bao giờ đọc "bản hiện hành" cũ từ nó. Test:
  `tests/test_raft.py::test_partitioned_leader_cannot_confirm_reads_or_commit`.

### Origin: kho gốc gồm trạng thái Raft và kho khối (`fleetcast/origin.py`)

| Phương thức | Người gọi | Việc |
| --- | --- | --- |
| `Submit(signed_json)` | publisher, CLI `publish`/`admin`/`rollback`, dashboard | Lệnh của người vận hành, có chữ ký khóa người vận hành (xem bên dưới). Node không phải leader trả `ok=false` kèm `leader_hint`. Lệnh chỉ có `command_json` mà không có `signed_json` bị từ chối. Thành công thì có `result_json` và `index`, tức chỉ số Raft |
| `GetState(confirmed)` | mọi vai trò | Bản tóm tắt trạng thái kèm chứng nhận của kho gốc (`state_json`), `leader`, `term`, `applied_index`. `confirmed=false`: node nào cũng trả lời, có thể trễ. `confirmed=true`: chỉ leader, sau ReadIndex; cổng và publisher dùng cách này |
| `GetDecision(txid)` | máy đã vote yes | Trả `commit`, `abort`, `pending` hoặc `unknown`. Với `commit` có kèm chứng nhận `current` và `raft_index` |
| `Beat(BeatMsg)` | mọi máy, mỗi `heartbeat` | Máy báo còn sống, kèm `incarnation`, bản đang chạy và chỉ số Raft của bản tóm tắt nó có. Leader trả `applied_index`, trưởng nhóm Raft đã chỉ định (`group_leader`) và chỉ số của lệnh chỉ định đó (`assign_index`). Node không phải leader trả `ok=false, leader=<gợi ý>` |
| `SubmitVerdict(signed_json)` | validator | Kết luận có chữ ký **khóa validator**. Leader kiểm chữ ký rồi ghi lệnh `verdict`. Bản không còn ở `trial` thì trả `ok=true, "not needed"`. Raft từ chối (ví dụ phiếu chấm so với bản cũ) thì trả `ok=false` kèm lý do |
| `PutChunk` | publisher, leader khi chép bù | Lưu khối sau khi kiểm lại hash; ghim khối (mục 10) |
| `GetChunk` | trưởng nhóm, validator, hoặc máy khi không có trưởng nhóm | Đọc một bản. Ghi sự kiện `chunk_served`, dùng để đếm byte ra từ kho gốc |
| `HasChunks` | publisher, leader khi kiểm W = 2 và khi chép bù | Trả mảng bool cho biết có hay không có từng khối. Hỏi cũng là ghim (mục 10) |

**Đặt khối theo node nhà** (`origin_client.origin_order`). Với khối `h` và danh sách node kho
`spec.origin_ids()` (đúng thứ tự trong spec, ở mọi nơi), thứ tự của khối là danh sách đó xoay để bắt
đầu từ vị trí `int(h[:8], 16) % 3`. Hai node đầu là **node nhà** của khối.

- **Ghi** (`publisher.upload_chunks`): gửi theo thứ tự đó, bỏ node không trả lời `HasChunks` và node
  đã có khối, dừng khi đủ W = 2. Cả 3 node sống thì khối nằm đúng trên 2 node nhà, nên mỗi node giữ
  khoảng 2/3 số khối. Node nhà chết thì bản đó rơi sang node thứ ba.
- **Đọc** (`Peer._fetch_from_origin`, `OriginClient.get_chunk` dùng cho validator và cho dashboard
  qua `publisher.read_package_file`): hỏi theo cùng thứ tự. Cả 3 node sống thì một lần `GetChunk`
  là đủ, không gặp `NOT_FOUND`.
- **Chép bù** (`OriginNode._repair`): chép vào node nhà còn thiếu trước; đọc từ chính leader nếu nó
  có khối, nếu không thì từ node giữ khối đứng đầu trong thứ tự.
- Khối đã nằm sai chỗ từ trước (gói tải lên trước luật này) không bị chuyển đi. Nó vẫn đọc được:
  người đọc hỏi tiếp node sau khi gặp `NOT_FOUND`.
- Dashboard bỏ node kho đang bị cô lập khỏi danh sách (`reachable_origins`). Còn 2 node thì mọi khối
  lên cả 2 node, nên việc đặt khối không đổi; chỉ thứ tự đọc của dashboard có thể tốn thêm một lần hỏi.

**Lệnh của người vận hành** (`OriginNode._operator`). Leader kiểm chữ ký bằng
`operator_public_key` *trước khi* ghi vào Raft. Mỗi lệnh mang `cmd_id = "op-" + 32 ký tự đầu của
chữ ký`, nên lệnh gửi lại hai lần chỉ được áp dụng một lần.

| `kind` của tài liệu ký | Việc |
| --- | --- |
| `manifest` | Leader hỏi `HasChunks` hai node còn lại; node nào im thì hỏi lại, tối đa 3 lượt (mỗi node chỉ tính một lần). Khối nào vẫn chưa có trên ít nhất 2/3 node thì từ chối (W = 2). Đủ thì ghi `create_version` |
| `approve` (`{version, baseline, reason}`) | Duyệt tay. Nếu bản còn ở `uploaded` thì leader ghi `set_trial` trước, sau đó ghi `approve` |
| `revoke` (`{version, reason}`) | Ghi `revoke`: dựng cờ thu hồi |
| `rollback` (`{from, to, request_id, alert_id, by, name, at, expires?}`) | Quay lui do **người bấm** (nút Telegram hoặc "Duyệt thay trên màn hình"). Ký bằng khóa `rollback` hoặc khóa người vận hành. Leader kiểm chữ ký, từ chối khi `expires` (epoch ms) đã qua, rồi ghi lệnh Raft `rollback` với `cmd_id = "rb-" + request_id` |
| `quarantine` (`{node, request_id, alert_id, by, name, at, reason, expires?}`) | Cách ly một máy (gợi ý "Cách ly máy X" của bộ giám sát). Ký bằng khóa `rollback` hoặc khóa người vận hành; `cmd_id = "qt-" + request_id` |

Quay lui của người vận hành (CLI, nút "Quay lui" của dashboard) vẫn là **phát một bản mới** có
cùng file với bản cũ (`python -m fleetcast rollback --to N`, `publisher.rollback`). Bản mới có
`label="vM (= vN)"` và `rollback_of=N`; khối của nó đã có sẵn ở mọi nơi nên không tốn byte truyền.
Quay lui theo cảnh báo (`rollback` ở trên, mục 5) cho cùng kết quả nhưng không ký manifest mới:
Raft dùng lại manifest người vận hành đã ký của bản đích.

`OriginClient` (`fleetcast/origin_client.py`):

- Gửi lệnh ghi tới leader và đi theo gợi ý `NOT_LEADER`/`leader_hint`, tối đa 8 vòng.
- `get_state(confirmed=True)` chỉ hỏi leader, tối đa 2 vòng.
- Lệnh đọc thường đi tới node nào cũng được, ưu tiên leader.
- `beat` thử node được gợi ý rồi các node kế tiếp, và đi theo `BeatReply.leader`.

### Peer: một máy trong đội (`fleetcast/peer.py`)

| Phương thức | Việc |
| --- | --- |
| `Heartbeat` | Nhịp tim trong phòng, kèm `assign_index` và `leader` (lệnh chỉ định trưởng nhóm mới nhất máy biết), `incarnation`, `uploads` (số lượt gửi khối đang chạy) và `active_version`. Câu trả lời là nhịp tim của bên nhận |
| `Push` | Trưởng nhóm đưa một khối vừa lấy từ kho gốc (hoặc, khi bật `relay`, từ trưởng nhóm phòng khác) cho đúng **một** máy, theo vòng |
| `Have` / `ListHave` | Báo ngay khối mới có (gom mỗi `have_flush`); lấy cả danh sách khi `incarnation` đổi hoặc khi một máy sống lại. Khi bật `relay`, trưởng nhóm còn gửi `Have` cho trưởng nhóm các phòng khác (chỉ các khối có phòng nhà là phòng mình) và gọi `ListHave` của trưởng nhóm phòng nhà (mục 7) |
| `GetChunk` | Lấy một khối từ máy cùng phòng. Khi bật `relay`: trưởng nhóm lấy từ trưởng nhóm phòng khác; máy thường của phòng khác bị từ chối (`NOT_LEADER`) |
| `Notify` | Leader Raft đẩy trạng thái cho trưởng nhóm; trưởng nhóm chuyển tiếp cho các máy trong phòng, kèm `assign_index` của mình |
| `GetGroupState` | Máy kéo trạng thái từ trưởng nhóm (anti-entropy). Trả `applied_index` là chỉ số Raft của bản tóm tắt trưởng nhóm đang có |
| `Prepare` / `Decide` | Pha 1 và pha 2 của hàng rào sẵn sàng (mục 6). `Decide` trả `ok=true` khi máy đã áp dụng xong quyết định |
| `Status` | Bản đang chạy, các bản đã nạp, các bản đủ khối, trưởng nhóm và `assign_index`, các bản đã thu hồi, `view_index`, `quarantined`. Cổng và CLI `status` đọc |
| `Serve` | Trả lời một câu hỏi ở đúng bản `version` được ghim, kèm `raft_index` mà cổng đã ghim. `shadow=true` là yêu cầu tới bản thử (bộ câu hỏi chấm hoặc lưu lượng nhân đôi) |

### Gateway (`fleetcast/gateway.py`)

| Phương thức | Việc |
| --- | --- |
| `Ask(question, group, request_id, min_index, session)` | Ghim yêu cầu vào `(bản hiện hành, chỉ số Raft)` rồi gửi tới máy đã kích hoạt bản đó. `group` (tuỳ chọn) ép trả lời từ một phòng. `min_index` là cookie của phiên; `session` được ghi vào log. `AskReply.raft_index` là giá trị client gửi lại làm `min_index` ở câu sau |

### Validator (`fleetcast/validator.py`)

| Phương thức | Việc |
| --- | --- |
| `SubmitPair` | Cổng gửi một cặp (câu trả lời bản đang chạy, câu trả lời bản thử) từ lưu lượng nhân đôi. Validator chỉ đếm và kiểm sơ bộ (rỗng, hỏng chữ); **không** gửi cho giám khảo |
| `Status` | JSON gồm `hold: {on, waiting: null\|{version, verdict, passed, total, reason}}`, `judge`, `judge_kind`, `judges`, `remote`, `blocked`, `signs`, `pairs`, `shadow`, `eval` (tiến độ chấm từng bản: `stage`, `answered`, `total`, `results`, `kind`, `checks`), `decided` (mỗi bản thêm `kind`, `checks`), `errors`. `checks` = `[{id, title, pass, why, by}]`, `pass` là `null` khi mục chưa chấm, `by` là `hard_checks` hoặc `judge` (mục 11). Với gói không phải mô hình, `stage` đi `reading → judging → judged → decided`; `answered/total` là số mục đã chấm / tổng số mục |

### Control: node nào cũng có (`fleetcast/net/base.py`)

`SetFault` gây lỗi trong tiến trình:

| Trường | Ý nghĩa |
| --- | --- |
| `delay_s` | Chờ thêm bao nhiêu giây trước mỗi câu trả lời. **Mỗi lần gọi đều đặt lại giá trị này**; muốn giữ độ trễ cũ thì phải gửi lại |
| `rate_bps` | Giới hạn tải lên (token bucket). `0` là giữ nguyên, `-1` là bỏ giới hạn. Chỉ giới hạn khối dữ liệu (`Peer/GetChunk`, `Origin/GetChunk` khi trả lời, `Peer/Push`, `Origin/PutChunk` khi gửi; từ v2.8, `net.base.DATA_METHODS`) từ 16 KiB trở lên; tin điều khiển (Raft, bản tóm tắt trạng thái, nhịp) không bao giờ xếp hàng sau khối |
| `corrupt_next` | Lật một byte trong khối kế tiếp node gửi đi qua `GetChunk` |
| `judge_blocked` | Chỉ validator: `1` là chặn mạng tới giám khảo, `-1` là bỏ chặn. Chỉ có tác dụng với giám khảo cần mạng; bộ luật offline không bị ảnh hưởng |
| `judge` | Chỉ validator: đổi giám khảo ngay khi đang chạy (`rules`, `claude`, `sim`). Rỗng là giữ nguyên; tên lạ trả `ok=false` và giữ giám khảo cũ |
| `hold` | Chỉ validator: `1` là "dừng sau giám khảo" (phán quyết đã chấm chờ, chưa gửi Raft), `-1` là thôi; tắt khi đang có phán quyết chờ thì gửi nó ngay. `0` là giữ nguyên. Không ghi `fault_set` (ghi `hold_set`) |
| `release_verdict` | Chỉ validator: gửi phán quyết đang chờ ("Tiếp"). `ok=false` khi không có gì chờ |
| `block` | Danh sách node bị cắt khỏi node này (bảng chặn, mục 1) |
| `unblock_all` | Gỡ mọi cặp chặn có node này |
| `corrupt_prompt` | Chỉ máy chạy ứng dụng (từ v2.9): `1` là làm hỏng lời nhắc hệ thống của các bản đang nạp trên riêng máy này (mọi số tiền chia 10; lỗi một máy, giả lập trong code), `-1` là sửa lại. `0` giữ nguyên. Ghi `prompt_fault`. Máy tự lành khi nạp lại bản từ khối (bản chốt sau đó) |

Mỗi lần gọi ghi sự kiện `fault_set`.

## 3. Tài liệu có chữ ký (`fleetcast/crypto.py`)

```json
{"body": "<canonical JSON của {...tài liệu, \"kind\": \"<kind>\"}>", "sig": "<hex Ed25519>"}
```

- `canonical_json` (`fleetcast/util.py`) sắp khóa, không có khoảng trắng
  (`separators=(",", ":")`) và giữ nguyên ký tự UTF-8.
- Chữ ký phủ đúng các byte UTF-8 của `body`. Vì vậy serialize lại không bao giờ làm đổi nội dung
  đã ký.
- `Verifier.verify(signed, kind)` kiểm chữ ký trước, rồi kiểm `kind` trong body; sai một trong hai
  là `SignatureError`.

**Bốn khóa, mỗi vai trò một khóa** (`state.Keys`; khóa thứ tư, `rollback`, là tùy chọn):

| Khóa | Ai giữ khóa bí mật | Nạp từ | Khóa công khai trong spec |
| --- | --- | --- | --- |
| origin | 3 node kho gốc | `--key-file`, `FLEETCAST_SIGNING_KEY` hoặc `FLEETCAST_SIGNING_KEY_FILE` | `public_key` |
| operator | người vận hành (CLI, dashboard) | `--operator-key` (mặc định `keys/operator.key`), `FLEETCAST_OPERATOR_KEY` hoặc `FLEETCAST_OPERATOR_KEY_FILE` | `operator_public_key` |
| validator | validator | `--validator-key-file`, `FLEETCAST_VALIDATOR_KEY` hoặc `FLEETCAST_VALIDATOR_KEY_FILE` | `validator_public_key` |
| rollback | bot Telegram (`telebot`) | `FLEETCAST_ROLLBACK_KEY` hoặc `FLEETCAST_ROLLBACK_KEY_FILE` (secret `rollback_key`) | `rollback_public_key` (rỗng: Raft không nhận chữ ký `rollback` nào) |

- `python -m fleetcast keygen --key-dir <thư mục> --spec <spec>` tạo cả bốn cặp khóa: ghi seed
  hex vào `origin.key`, `operator.key`, `validator.key`, `rollback.key` và ghi bốn khóa công khai
  vào spec. `--only rollback` chỉ tạo khóa `rollback` (đội máy đã có ba khóa kia).
- `runtime.check_keys` từ chối chạy khi spec thiếu một trong ba khóa công khai đầu. Thiếu
  `rollback_public_key` thì vẫn chạy; chỉ nút Telegram không làm gì (leader trả lỗi chữ ký).
- **Khóa `rollback` chỉ làm được hai việc** (Raft kiểm, mục 5): quay lui từ bản hiện hành về một
  trong 3 bản hiện hành gần nhất trước đó (chưa thu hồi, còn giữ khối, không phải bản người ta vừa
  bỏ bằng một lần quay lui), và cách ly **một** máy mỗi lúc. Nó không ký được manifest, `approve`,
  `revoke`, phiếu chấm, hay quay lui xa hơn.
- Validator từ chối chạy khi khóa của nó không khớp `validator_public_key`.
- **Giới hạn đã biết:** 3 node kho gốc dùng chung một khóa origin.

Có 8 loại `kind`:

| `kind` | Nội dung | Ai ký | Ai kiểm |
| --- | --- | --- | --- |
| `manifest` | manifest (mục 4) | người vận hành (`publish`, `rollback`) | leader trước khi ghi; lệnh `create_version`; máy trước khi tải |
| `approve` | `version`, `baseline` (bản hiện hành lúc duyệt), `reason` | người vận hành | leader; lệnh `approve` |
| `revoke` | `version`, `reason` | người vận hành | leader; lệnh `revoke` |
| `rollback` | `from`, `to`, `request_id`, `alert_id`, `by` (mã người dùng Telegram hoặc `dashboard`), `name`, `at` (epoch ms), `expires` | khóa `rollback` (bot) hoặc người vận hành | leader (hạn nút); lệnh `rollback` |
| `quarantine` | `node`, `request_id`, `alert_id`, `by`, `name`, `at`, `reason`, `expires` | khóa `rollback` hoặc người vận hành | leader (hạn nút); lệnh `quarantine` |
| `verdict` | `version`, `package_kind`, `baseline`, `verdict` (`pass`/`fail`), `score`, `passed`, `total`, `threshold`, `reason`, `judge`, `decided_by`, `cases_digest`, `view_index`, `failed`, `validator`. Với gói mô hình `cases_digest` là sha256 của `eval/cases.json`; với gói khác là `spec_digest(kind)`, sha256 của chính sách và bảng kiểm trong code validator | validator | leader trong `SubmitVerdict`; lệnh `verdict` |
| `current` | `version`, `raft_index`, `raft_term`, `txid` | kho gốc, cho mục `tpc_decide commit` đã chốt | máy trước khi kích hoạt (qua `Decide`, `GetDecision` hoặc `proofs.current` trong bản tóm tắt) |
| `death` | `version`, `raft_index`, `raft_term` | kho gốc, cho mục thu hồi đã chốt | máy trước khi xử lý cờ thu hồi (`proofs.deaths`) |

- Khóa origin **chỉ chứng nhận mục đã chốt**: chứng nhận được tính lúc đọc từ trạng thái đã áp
  dụng (`OriginNode._attest`), gồm chỉ số Raft và nhiệm kỳ của chính mục đó. Chứng nhận được nhớ
  đệm theo `(kind, version, index)`.
- Máy chỉ chấp nhận chứng nhận `current` khi `raft_index` của nó trùng `current_index` trong bản
  tóm tắt (`state.verify_current`). Với cờ thu hồi, `raft_index` phải trùng chỉ số của mục thu
  hồi (`state.verified_deaths`).

## 4. Manifest (`fleetcast/package.py`)

| Trường | Ý nghĩa |
| --- | --- |
| `version` | Số nguyên, tăng dần |
| `label` | Tên hiển thị (mặc định `v<N>`; bản quay lui là `v<M> (= v<N>)`) |
| `chunk_size` | Cỡ khối khi cắt (mặc định 8 MiB, lấy từ `ClusterSpec.chunk_size`) |
| `files` | Danh sách `{path, size, sha256 (của cả file), chunks: [hash...]}` |
| `chunks` | Các hash không trùng nhau, theo thứ tự xuất hiện đầu tiên |
| `sizes` | `{hash: số byte}` |
| `total_bytes` | Tổng cỡ các file |
| `package_kind` | Loại gói đọc từ `fleetcast.json` (`model` khi không có; `unknown` khi hỏng). Chỉ để hiển thị và cho validator; lõi phân phối không đọc |
| `notes` | Tuỳ chọn: ghi chú phát hành do `publish --notes` thêm vào. Validator đưa nó vào ngữ cảnh chấm |
| `rollback_of` | Chỉ có ở bản quay lui: số bản có cùng file |

- Tên khối là SHA-256 hex của nội dung khối. Trên đĩa, mỗi khối là file `<hash>.chunk`, ghi bằng
  cách ghi file tạm, fsync rồi đổi tên.
- **Cắt khối theo từng file:** đổi bảng giá không bao giờ làm đổi khối trọng số.
- Với khối cố định, sửa đè ở giữa file (ví dụ huấn luyện lại một lớp) chỉ đổi các khối bị chạm
  tới. Chỉ chèn hoặc xoá mới làm lệch mọi khối phía sau.
- Hai bản dùng chung khối nào thì khối đó chỉ cần tải một lần. `delta_bytes(old, new)` là số byte
  còn phải tải.
- **Gói demo** (`fleetcast/demo_data.py`) có 4 file:
  - `model/weights.bin`: 8 "lớp", mỗi lớp có dấu đầu lớp;
  - `model/prompt.txt`: ngôn ngữ, lời nhắc hệ thống, một mã canary không được lộ;
  - `data/prices.json`: bảng giá;
  - `eval/cases.json`: 20 câu hỏi chấm cố định.

  Các bản trong demo:
  - v1: gói đầy đủ, tiếng Anh;
  - v2: viết lại lớp 2 và 5 (25% trọng số), trả lời tiếng Việt;
  - v3: hỏng một lớp;
  - v4: chỉ đổi bảng giá, tức 1 khối;
  - v5 trở đi: mỗi bản tăng giá gói Basic, cũng 1 khối.

**Mô tả gói `fleetcast.json`** (`fleetcast/descriptor.py`), ở gốc gói, tuỳ chọn:

```json
{"format": 1, "kind": "container", "name": "shop-api", "tag": "2.0.0"}
```

`kind` là `model`, `container`, `images` hoặc `files`. Không có file thì là `model`, nên mọi gói cũ
vẫn chạy. File chỉ nêu loại; chính sách kiểm nằm trong code validator, không bao giờ trong gói.

| Loại | File trong gói |
| --- | --- |
| `model` | `model/weights.bin`, `model/prompt.txt`, `data/prices.json`, `eval/cases.json` (như trên) |
| `container` | `image/manifest.json` (`config` và `layers[]`, mỗi mục `{mediaType, digest: "sha256:<hex>", size, path}`), `image/config.json` (`architecture`, `os`, `config{User, Env, ExposedPorts, Cmd/Entrypoint, Healthcheck, Labels}`, `history[{created_by}]`), `image/layers/<n>.tar.gz` (hoặc `.tar` nếu không nén) |
| `images` | `images/catalog.json` = danh sách `{file, sku, title, description}` (hoặc `{"items": [...]}`), cùng các ảnh PNG, JPEG hay WebP nó nhắc tới |
| `files` | mọi file khác, đặt dưới `files/` |

Demo (`demo_files(version, size, kind=...)`): container `shop-api` v1 → v2 tốt (ứng dụng 2.0.0,
`LOG_FORMAT=json`) → v3 xấu (`curl … | sh`, cài `openssh-server`, mở cổng 22); bộ ảnh hình vẽ
(`fleetcast/png.py`, PNG viết bằng zlib, không cần Pillow) v1 4 sản phẩm → v2 thêm SKU-105/106 →
v3 tráo ảnh SKU-105 và SKU-106.

## 5. Lệnh trong log Raft và vòng đời phiên bản (`fleetcast/state.py`)

- `FleetState.apply(index, command)` là hàm tất định: nó chỉ đọc lệnh và khóa công khai, không
  đọc đồng hồ hay mạng.
- Lệnh vi phạm điều kiện thì ném `CommandRejected`. Mọi node từ chối cùng một lệnh ở cùng một chỉ
  số, và sự kiện `raft_commit` ghi lý do vào trường `rejected`.
- **Chống lặp:** lệnh có `cmd_id` mà mã đó đã gặp thì trả lại kết quả lần đầu, kèm
  `duplicate: true`, và không áp dụng lần hai. Lệnh người vận hành dùng `op-<chữ ký>`, phiếu chấm
  dùng `verdict-<chữ ký>`.

**Vòng đời.** Mỗi phiên bản đi theo một chuỗi cố định; Raft từ chối mọi bước khác:

```text
uploaded → trial → approved → committing → current → retired
   └──────────┴─────────┴───────────┴─────────────→ dead   (trạng thái cuối)
```

- Mỗi lúc **chỉ một bản đang phát** (`uploaded` … `committing`). `create_version` bị từ chối khi
  còn bản đang phát.
- Bản hiện hành không thu hồi được. Muốn bỏ nó thì phát một bản quay lui mới, nên số bản hiện hành
  và chỉ số Raft của lệnh đặt nó chỉ tăng.
- Ví dụ lỗi N1 của bản phản biện: một kết luận "đạt" đến trễ cho v3 đã `dead` bị Raft từ chối,
  vì v3 không còn ở `trial`.

| Lệnh | Điều kiện để được nhận | Tác động |
| --- | --- | --- |
| `noop` | luôn nhận | không gì |
| `create_version` | `manifest` có chữ ký người vận hành; `version` lớn hơn mọi bản đã có; không còn bản đang phát | thêm bản ở `uploaded` |
| `set_trial` | bản ở `uploaded`. Gọi lại khi bản đã là bản thử thì không làm gì | `trial = version`, chuyển sang `trial` |
| `verdict` | chữ ký validator; bản ở `trial`; với `pass`: `baseline == current` | `pass`: ghi phiếu duyệt (`approvals`, gồm `baseline`, `judge`, `score`), chuyển sang `approved`. `fail`: chuyển sang `dead`, ghi cờ thu hồi (`by="validator"`) |
| `approve` | chữ ký người vận hành; bản ở `trial`; `baseline == current` | như `verdict` `pass`, với `judge="operator"` |
| `revoke` | chữ ký người vận hành; bản đang phát hoặc `retired` (không phải `current`) | chuyển sang `dead`, ghi cờ thu hồi (`by="operator"`); huỷ 2PC đang mở của bản đó |
| `tpc_start` | `txid` mới; bản ở `approved` (thêm `trial` khi bật lỗi cài sẵn `skip_approval`); không có 2PC nào khác đang mở; danh sách tham gia có ít nhất 2/3 số máy trong cấu hình và ít nhất 1 máy mỗi phòng (`FleetState.quorum_problem`) | mở giao dịch `started` với danh sách tham gia; bản sang `committing` |
| `tpc_decide` | giao dịch đang mở. Với `commit`: bản ở `committing` và lớn hơn `current` | `commit`: **quyết định và bản hiện hành trong cùng một lệnh**. Bản cũ sang `retired`, bản mới sang `current`; `current_index` = chỉ số của lệnh này; xoá bản thử; xoá điểm phạt của các máy tham gia. `abort`: bản trở về trạng thái trước đó; mỗi máy trong `blame` bị cộng một điểm phạt; đủ `quarantine_after` điểm thì bị cách ly |
| `unquarantine` | máy đang bị cách ly | bỏ cách ly, xoá điểm phạt (và xoá `held` của máy) |
| `rollback` | chữ ký khóa `rollback` hoặc người vận hành (`kind` `rollback`); `from == current`; không có bản đang phát; `to` thuộc `rollback_targets()`: trong `RECENT_ROLLBACK = 3` bản hiện hành gần nhất trước bản hiện hành, không `dead`, còn giữ, không nằm trong `abandoned` | tạo bản `latest + 1` ở `approved` với **manifest đã ký của bản `to`** (không có nội dung mới), `label="vM (= vN)"`, `rollback_of`, `rollback: {by, name, at, alert_id, request_id, from, signed_by}`; ghi phiếu duyệt `judge="rollback"`; `trial = M`; thêm `from` vào `abandoned`. Sau đó leader mở 2PC như mọi bản đã duyệt, nên `current` chỉ tăng. `cmd_id = "rb-<request_id>"`: hai lần bấm, hai người bấm, chỉ một bản |
| `quarantine` | chữ ký khóa `rollback` hoặc người vận hành; máy thuộc đội và chưa bị cách ly. Với khóa `rollback`: chưa giữ máy nào khác, và bỏ máy này ra vẫn đủ ngưỡng của hàng rào (`quorum_problem`) | cách ly máy (như `quarantine_after`), ghi `held[node] = {by, name, at, alert_id, reason, signed_by, index}`. Máy hết cách ly bằng `unquarantine` (như cũ) |
| `members` | trưởng nhóm (nếu có) nằm trong danh sách máy sống | ghi danh sách máy sống và trưởng nhóm của phòng; chỉ số của lệnh là `assign_index` (mục 7) |

**Bản tóm tắt.** `Origin/GetState` trả về `FleetState.summary()` cộng thêm trường `proofs`:

- `applied_index`;
- `current`, `current_index`, `current_txid`;
- `trial`, `trial_index`;
- `versions`: chỉ các bản còn giữ, mỗi bản có manifest đã ký, `label`, `index`, `state`,
  `state_index`;
- `lifecycle`: trạng thái của mọi bản;
- `known_versions`, `approvals`, `verdicts`, `deaths`;
- `groups`: theo phòng, gồm `leader`, `live`, `index`;
- `quarantined` (máy → chỉ số lúc bị cách ly) và `strikes`;
- `held` (chỉ khi có): máy bị cách ly bằng lệnh `quarantine` → ai bấm, lúc nào, cảnh báo nào;
- `abandoned` (chỉ khi có): các bản đã bị bỏ bằng lệnh `rollback`, không còn là đích quay lui;
- `versions[v].rollback` với bản tạo bằng lệnh `rollback`; manifest của bản đó vẫn là manifest đã
  ký của bản đích, máy và validator đọc nó qua `state.effective_manifest` (đổi `version`, `label`,
  `rollback_of` theo mục Raft);
- `tpc`: mỗi giao dịch có `version`, `participants`, `state`, `start_index`, `decision_index`,
  `reason`;
- `history`;
- `proofs`: `current` (chứng nhận `current`) và `deaths` (mỗi bản một chứng nhận `death`).

Kho gốc nhớ đệm bản tóm tắt theo `applied_index`.

**Giữ bản.** Bản được giữ gồm:

- `keep_versions` (mặc định 3) bản sống gần nhất trong `history`;
- bản hiện hành;
- bản đang phát.

Khối chỉ thuộc những bản không được giữ là rác. Cách dọn rác nằm ở mục 10.

## 6. Hàng rào sẵn sàng: 2PC ghi qua Raft (`fleetcast/origin.py`, `fleetcast/peer.py`)

Đây không phải 2PC "khóa tài nguyên" của cơ sở dữ liệu: pha 1 không khóa gì. Nó là **hàng rào
sẵn sàng**: chỉ chốt khi mọi máy tham gia đã có đủ khối và đã nạp sẵn ứng dụng.

- Phần bắt đầu, danh sách tham gia và quyết định đều nằm trong log Raft.
- Điều phối viên là leader Raft. Leader chết thì leader mới đọc log và làm tiếp.
- Gọi đúng tên: **đổi bản hai bước, mượn khung 2PC**. Máy không có phiếu chống, và máy chậm bị
  loại (cách ly) rồi đội vẫn chốt, nên đây không còn là "tất cả hoặc không" của 2PC trong sách.
  Cái Raft thật sự giúp là đợt đổi bản không bị treo khi leader chết.
- Rào cần đủ người: ít nhất 2/3 số máy trong cấu hình và ít nhất 1 máy mỗi phòng. Thiếu thì
  leader không mở rào (`tpc_waiting_quorum`), và Raft cũng từ chối `tpc_start` lúc áp dụng. Nếu
  không, một leader mới bị cắt khỏi cả đội sẽ thấy mọi máy "vắng mặt" và chốt một bản gần như
  không máy nào có.
- Trước khi ghi `tpc_decide commit`, leader chờ mọi lease đọc của cổng hết hạn (mục 8).

**Vòng lặp leader** (`_leader_step`, mỗi `heartbeat`). Bốn việc luôn chạy theo thứ tự:

1. Cập nhật danh sách máy sống và trưởng nhóm (mục 7).
2. Bỏ cách ly cho máy đã đuổi kịp.
3. Gửi lại quyết định cho máy chưa xác nhận.
4. Nếu có giao dịch đang mở, chạy pha 1 cho nó trong một task riêng; leader mới cũng đi qua
   đúng bước này.

Sau đó, nếu không có giao dịch nào đang mở:

- Có bản `uploaded` mà chưa có bản thử thì ghi `set_trial`.
- Bản thử đã `approved` và đã qua `tpc_retry_backoff` kể từ lần huỷ trước thì ghi `tpc_start`:
  - người tham gia = `participants()`, tức máy sống trong Raft trừ máy bị cách ly;
  - `txid = "tx-v<bản>-i<applied+1>"`.

**Pha 1.** Leader gửi `Peer/Prepare` cho những máy chưa vote yes, lặp lại mỗi `heartbeat`.
Máy trả lời như sau:

| Trả lời | Khi nào |
| --- | --- |
| `no` | Bản đã có cờ thu hồi, hoặc nhỏ hơn bản máy đang chạy |
| `not_ready` | Chưa biết bản này: máy kéo trạng thái ngay. Thiếu khối (`downloading x/y`, kèm `have = x`, `total = y`): **phiếu này kích hoạt việc tải**. Hoặc đang nạp ứng dụng |
| `yes` | Đủ khối và đã nạp sẵn ứng dụng. Máy ghi `txid` vào `peer.json` rồi mới trả lời |

Leader quyết định như sau:

| Tình huống | Quyết định |
| --- | --- |
| Một máy trả `no` | huỷ; máy đó bị phạt |
| Một máy không trả lời và đã rời danh sách máy sống trong Raft | huỷ, không phạt ai |
| Đủ phiếu `yes` | chốt |
| Có máy suốt `prepare_window` không trả lời, hoặc `have` không tăng | huỷ (`reason = "stalled"`); chỉ phạt những máy đứng yên đó |
| Mọi máy chưa xong vẫn đang tăng `have`, nhưng rào đã kéo dài `prepare_cap` | huỷ (`reason = "timeout"`); phạt mọi máy chưa vote yes |

Rào **theo tiến độ**: máy khỏe nhưng tải chậm (một lần phát 60–90 s) không bị phạt chỉ vì rào
mở lúc nó còn đang tải. Chỉ máy kẹt (đĩa hỏng, mất mạng) mới bị phạt rồi cách ly.

Mỗi lần huỷ, leader chờ `tpc_retry_backoff` rồi mở giao dịch mới. Máy bị phạt đủ
`quarantine_after` lần (mặc định 2) thì bị **cách ly**:

- máy không có tên trong danh sách tham gia của lần sau;
- máy từ chối yêu cầu thật (`QUARANTINED`) và cổng không gửi khách tới;
- máy vẫn tải và vẫn đuổi kịp qua anti-entropy.

Khi nhịp `Beat` của máy cho thấy nó đang chạy đúng bản hiện hành, và bản đó được chốt *sau* lúc
cách ly, leader ghi `unquarantine` (`quarantine_lifted`). Một máy chậm vì vậy không giữ cả đội
lại. Test: `tests/test_fleet.py::test_slow_machine_is_quarantined_and_the_fleet_moves_on`.

**Pha 2.**

- Leader ghi `tpc_decide` vào Raft **trước**. Với `commit`, chính lệnh này đặt bản hiện hành, nên
  giữa "quyết định" và "bản hiện hành" không có khe.
- Chỉ sau khi mục đã chốt, leader mới gửi `Peer/Decide`, kèm chứng nhận `current` của mục đó và
  `raft_index`.
- Leader gửi lại tới khi mọi máy tham gia còn sống trả `ok=true`, tức đã áp dụng xong. Việc gửi
  lại chạy mỗi `sync_interval`.
- Leader mới gửi lại quyết định mới nhất cho mọi máy tham gia của nó.

Phía máy tham gia:

- **Nhận `Decide` commit:** máy kiểm chứng nhận rồi kích hoạt nếu `raft_index` lớn hơn
  `active_index` của mình. Chưa kích hoạt được (ví dụ thiếu khối) thì trả `ok=false` và tự kéo
  trạng thái.
- **Vote yes mà không nghe gì sau `decision_wait`:** máy hỏi `Origin/GetDecision` ở node kho gốc
  nào cũng được. Máy cũng tự đóng giao dịch khi bản tóm tắt cho thấy nó đã kết thúc.
- **Máy không tham gia hoặc đến muộn** kích hoạt qua anti-entropy, bằng `proofs.current`, với lý do
  `catchup`.

Điều phối viên chết không làm kẹt hàng rào, **khi còn ít nhất 2/3 node kho gốc**: quyết định đã
chốt nằm trong log nhân bản và leader mới gửi lại. Mất 2/3 node thì không phát được bản mới,
nhưng mọi máy vẫn chạy bản đang có.

**Hai tầng: tải trước và kích hoạt.**

- **Tải trước:** máy nào cũng được tải và nạp sẵn bản đang phát ngay khi biết manifest.
- **Nạp để chạy thử:** chỉ máy ứng dụng của phòng thử (`trial_group`, mặc định A) được nạp với vai
  `trial`.
- **Kích hoạt và phục vụ người dùng:** chỉ với bản đã chốt, có chứng nhận `current`.
- Các bản đã chốt trước đó vẫn được nạp, để yêu cầu đã ghim vào chúng vẫn được trả lời đúng bản.

Thời gian (`fleetcast/config.py`, `Timing`), tính bằng giây:

| Tên | `normal` | `fast` (test/sim) | Dùng cho |
| --- | --- | --- | --- |
| `heartbeat` | 0,5 | 0,1 | nhịp tim trong phòng, nhịp `Beat`, vòng lặp leader và pha 1 |
| `suspect_after` | 1,25 | 0,25 | `heartbeat × 2 + heartbeat × 0,5`: quá 2 chu kỳ thì nghi chết; cộng thêm sau mỗi lần nghi oan (mục 7) |
| `raft_heartbeat` | 0,15 | 0,05 | nhịp tim Raft |
| `raft_election_min` – `raft_election_max` | 1,0 – 2,0 | 0,25 – 0,5 | hạn chờ bầu ngẫu nhiên |
| `rpc_timeout` | 1,0 | 0,5 | hạn chờ RPC thường |
| `chunk_timeout` | 15 | 8 | hạn chờ tối đa một lần gọi lấy khối |
| `chunk_deadline` | 5,0 | 1,0 | sàn của hạn chờ mỗi khối; hạn thật là max(sàn, 4 × trung vị thời gian các lần tải gần đây) |
| `sync_interval` | 1,0 | 0,25 | anti-entropy dự phòng (×4), gửi lại quyết định, nhịp dọn rác |
| `prepare_window` | 20 | 6 | một máy không trả lời hoặc không tải thêm khối nào chừng này thì bị coi là đứng yên; cộng thêm 8 × thời gian một khối trên đường gửi của node kho đang điều phối khi đường đó bị giới hạn (nút "chạy chậm") |
| `prepare_cap` | 180 | 40 | trần thời gian của cả pha 1, kể cả khi mọi máy còn tiến triển; cộng thêm `3 × max_parallel` × thời gian một khối như trên |
| `decision_wait` | 3,0 | 0,6 | máy đã vote yes chờ bao lâu thì hỏi lại Raft |
| `gateway_poll` | 0,25 | 0,05 | chu kỳ cổng đọc Raft có xác nhận và đọc trạng thái máy |
| `judge_timeout` | 30 | 2 | hạn chờ cả lượt chấm, và hạn chờ mỗi câu hỏi chấm (ít nhất `4 × rpc_timeout`); không có kết luận thì validator thử lại sau `judge_timeout / 2` |
| `leaderless_fallback` | 4,0 | 1,5 | không liên lạc được trưởng nhóm lâu như vậy thì máy được tự lấy từ kho gốc |
| `relay_fallback` | 4,0 | 1,0 | chỉ khi bật `relay`: trưởng nhóm chờ trưởng nhóm phòng nhà báo có khối lâu như vậy (tính lại từ mỗi lần người đó báo khối mới) rồi tự lấy khối từ kho gốc; khi có giới hạn băng thông, ít nhất 2 × thời gian một khối trên đường gửi (mục 7) |
| `tpc_retry_backoff` | 2,0 | 0,5 | chờ sau khi huỷ hàng rào |
| `have_flush` | 0,05 | 0,02 | gom tin "có khối" |
| `assign_grace` | 3,0 | 0,6 | leader Raft mới chờ nhịp `Beat` bao lâu trước khi loại ai khỏi danh sách |
| `settle_window` | 10 | 5 | giá trị gợi ý cho `check --settle` (I4). Bộ kiểm tra không tự đọc nó |

- `Timing` vẫn còn trường `report_interval`, nhưng lõi không dùng tới.
- Spec chọn profile bằng trường `timing` (`normal` hoặc `fast`).

## 7. Danh sách máy sống và trưởng nhóm do Raft giữ (`fleetcast/origin.py`, `fleetcast/peer.py`)

**Không còn bầu bully.** Bản cũ cho trưởng nhóm tự bầu bằng bully rồi báo danh sách máy sống lên
Raft. Cách đó có ba vấn đề:

- Hai nửa của một phòng bị cắt đôi có thể ra cùng nhiệm kỳ và báo hai danh sách trái nhau, làm
  máy còn sống bị loại khỏi lần đổi bản.
- Bully luôn chọn máy hạng cao nhất, cũng là máy chạy trợ lý. Giết trưởng nhóm vì thế là tắt luôn
  trợ lý của phòng.
- Bully thêm một thuật toán, mà Raft đã có sẵn thứ tự chung.

Cách làm hiện tại:

- **Nhịp lên kho gốc.** Mỗi `heartbeat`, máy gửi `Origin/Beat` thẳng cho leader Raft.
- **Danh sách máy sống.** Leader coi một máy là sống khi nhịp gần nhất của nó trong vòng
  `suspect_after + suspect_extra[máy]`.
  - Leader Raft mới chưa nghe ai trong `assign_grace` đầu tiên, nên giữ nguyên danh sách cũ, không
    loại ai.
  - Danh sách hoặc trưởng nhóm đổi thì leader ghi lệnh `members {group, live, leader}`
    (`room_assigned`).
- **Chọn trưởng nhóm** (`_pick_leader`): giữ trưởng nhóm cũ nếu nó vẫn sống và không bị cách ly.
  Nếu không, chọn máy sống có hạng cao nhất, **ưu tiên máy không chạy trợ lý**. Trong `demo_spec`
  mặc định (`apps="last"`) là A3, B3, C3, không phải A4, B4, C4. Khi mọi máy chạy trợ lý,
  trưởng nhóm là máy hạng cao nhất còn sống (`demo_spec(apps="all")`, `spec --apps all`: A4, B4,
  C4 khi cả phòng sống), và trưởng nhóm cũng phục vụ khách như các máy khác. Không có chỗ nào cần
  trưởng nhóm không chạy trợ lý: cổng, validator và lưu lượng nhân đôi chọn trong các máy có
  `app` của phòng, theo spec.
- **`assign_index`.** Chỉ số Raft của lệnh `members` là "nhiệm kỳ" của lần chỉ định, đóng vai
  hàng rào chống tin cũ:
  - Máy chỉ theo lần chỉ định có `assign_index` lớn nhất nó từng thấy (`_adopt_leader`) và ghi số
    đó xuống `peer.json`.
  - Chỉ định có số nhỏ hơn bị bỏ (`stale_leader_ignored`). Cùng số mà khác tên thì cũng bỏ.
  - Lỗi cài sẵn `no_term_check` tắt kiểm tra này.
- **Máy nghe tin chỉ định qua ba đường:**
  - `BeatReply` (`via="raft"`);
  - bản tóm tắt trạng thái (`via="raft"`);
  - nhịp tim của máy cùng phòng (`via="heartbeat"`).

  Trưởng nhóm cũ bị cắt khỏi kho gốc vẫn nghe được phòng mình, nên biết mình đã bị thay
  (`leader_stepped_down`). Test:
  `tests/test_fleet.py::test_raft_owns_room_membership_split_room_and_cut_off_leader`.
- **`Notify` cũ.** `Notify` do một trưởng nhóm chuyển tiếp mà có `assign_index` nhỏ hơn của máy
  thì bị bỏ (`stale_notice_ignored`).
- **Hạn chờ thích nghi.** Một máy bị loại rồi lại gửi nhịp với *cùng* `incarnation`, tức chưa hề
  khởi động lại, là một lần nghi oan. Khi đó hạn chờ cho riêng máy đó tăng thêm một
  `suspect_after`; tổng phần cộng thêm tối đa là `4 × suspect_after` (`false_suspicion`). Kho
  gốc và các máy trong phòng đều làm vậy.
- **Ai tải từ kho gốc.**
  - Chỉ trưởng nhóm tải từ kho gốc.
  - Máy không liên lạc được trưởng nhóm quá `leaderless_fallback` cũng được tải.
  - Hai cờ `flat` và `direct` của spec dùng cho các đường so sánh E1, E2.
  - Cờ `relay` (mặc định tắt) đổi việc này cho trưởng nhóm, xem "Chế độ relay" bên dưới.

**Chia khối trong phòng.**

- Trưởng nhóm lấy một khối từ kho gốc xong thì đẩy (`Peer/Push`) cho đúng **một** máy khác, xoay
  vòng. Các máy còn lại lấy từ máy đó hoặc từ trưởng nhóm, nên cả phòng không xếp hàng chờ trưởng
  nhóm.
- Tải khối hiếm trước (ít máy giữ nhất), tối đa `max_parallel` (8) khối cùng lúc.
- Nguồn do `selection.py` chọn:
  - `random`;
  - `least_loaded`: ít việc đang chờ nhất, tính bằng số lượt gửi máy đó báo cộng số yêu cầu của
    mình đang chờ ở đó;
  - `weighted`;
  - `bandit`: chọn nguồn có thời gian kỳ vọng lạc quan nhỏ nhất
    `(1 + yêu cầu đang chờ ở nguồn) / (tốc độ × (1 + c·√(ln T / n)))`. Tốc độ là trung bình có
    chiết khấu (`gamma=0.8`, `c=0.35`), bị chặn trên bởi `khối / tuổi` của yêu cầu cũ nhất còn
    chờ ở nguồn đó.
- **Hạn chờ mỗi khối, thích nghi**: hạn = max(`chunk_deadline`, 4 × trung vị thời gian 64 lần
  tải gần nhất từ máy khác). Yêu cầu quá hạn bị huỷ, nguồn bị hạ điểm và khối được xin chỗ khác,
  nhưng **chỉ khi có máy khác đang giữ khối đó**. Khi cả phòng cùng bận thì mọi nguồn chậm như
  nhau; huỷ lúc đó chỉ phí phần tải lên đã xếp hàng. Hạn cố định 1 s từng làm E2 chậm hơn 4 lần
  (7936 lần huỷ cho 4192 khối). Một máy bỗng chậm vẫn nổi bật so với trung vị nên vẫn bị né (E8).
- Mất nhịp tim của một máy thì các yêu cầu đang chờ máy đó bị huỷ và xếp lại.
- Máy vừa thấy lại một máy khác (`peer_up`) hỏi lại `ListHave` của nó. Thiếu khối mà không biết
  ai có thì cứ mỗi `sync_interval` máy hỏi lại mọi máy sống.
- Khối nhận về luôn được băm lại. Sai hash thì máy ghi `chunk_rejected`, hạ điểm nguồn và tạm
  không dùng nguồn đó cho khối này trong `10 × rpc_timeout`.
- Khi lấy từ kho gốc, máy đọc một bản. Node đầu tiên được hỏi là `int(hash[:8], 16) % 3`, sau đó
  lần lượt các node còn lại.

**Chế độ relay giữa các phòng (tùy chọn, `ClusterSpec.relay`, CLI `spec --relay`,
`experiment --relay`).** Mặc định tắt; khi tắt mọi thứ ở trên giữ nguyên. Bật lên thì kho gốc gửi
khoảng **1 bản** cho cả đội thay vì 1 bản mỗi phòng, và mỗi khối vẫn vào mỗi phòng đúng 1 lần.
Cờ không có tác dụng khi `flat` hoặc `direct` bật, hoặc khi chỉ có một phòng.

- **Phòng nhà của khối.** `rooms = sorted(spec.groups)`, phòng nhà là
  `rooms[int(hash[:8], 16) % len(rooms)]` (`ClusterSpec.home_room`). Mọi node tự tính ra cùng kết
  quả từ spec: không có lệnh Raft mới, leader không giữ bảng nào.
- **Đường đi của khối.**
  - Máy thường: không đổi. Lấy khối trong phòng; trưởng nhóm vẫn đẩy mỗi khối mới vào phòng cho
    đúng một máy (`Push`), kể cả khối lấy từ phòng khác.
  - Trưởng nhóm, khối có phòng nhà là phòng mình: lấy từ kho gốc như cũ.
  - Trưởng nhóm, khối của phòng khác: nếu có máy trong phòng đã giữ khối thì lấy trong phòng; nếu
    không thì lấy từ **trưởng nhóm của phòng nhà** sau khi người đó báo có khối. Các trưởng nhóm biết
    nhau qua `groups[*].leader` của bản tóm tắt trạng thái Raft (mục 5).
  - Trưởng nhóm báo khối vừa có cho trưởng nhóm các phòng khác bằng `Peer/Have`, chỉ các khối có
    phòng nhà là phòng mình, không chờ trả lời (đường giữa phòng bị cắt không làm chậm tin `Have`
    trong phòng). Trưởng nhóm đang chờ khối của một phòng nhà gọi `Peer/ListHave` của trưởng nhóm
    phòng đó ngay lần đầu, rồi mỗi `sync_interval` (anti-entropy giữa các trưởng nhóm). Không gửi
    gì cho máy thường của phòng khác.
  - Trưởng nhóm chỉ phục vụ `GetChunk` cho máy phòng khác nếu máy đó là trưởng nhóm của phòng nó
    (theo bản tóm tắt trạng thái của bên nhận); máy khác nhận `NOT_LEADER`. Nhờ vậy mỗi khối đi
    qua đường giữa hai phòng một lần cho mỗi phòng nhận, tổng cộng khoảng (G − 1) bản với G phòng.
  - Ý này theo DS4 tr. 95–96: các siêu nút tự tổ chức thành một mạng ngang hàng với nhau.
- **Đường dự phòng: tính đúng không phụ thuộc vào relay.** Trưởng nhóm lấy thẳng khối của phòng
  khác từ kho gốc khi:
  - phòng nhà chưa có trưởng nhóm trong bản tóm tắt (`no_leader`);
  - trưởng nhóm phòng nhà không liên lạc được (`unreachable`): một `ListHave` tới người đó lỗi
    mạng (`relay_unreachable`). Mọi yêu cầu khối đang chờ người đó bị huỷ ngay. Trạng thái này giữ
    tới khi người đó trả lời lại một `Have` hoặc `ListHave` (`relay_reachable`);
  - trưởng nhóm phòng nhà chưa báo có khối sau `relay_fallback` (`timeout`). Khoảng này tính từ lúc
    trưởng nhóm bắt đầu chờ khối, và **tính lại mỗi khi trưởng nhóm phòng nhà báo một khối mới**:
    người đó còn báo khối mới là còn đang tải phần của mình từ kho gốc, chỉ là chưa tới khối này.
    Một trưởng nhóm phòng nhà im lặng `relay_fallback` thì mọi khối còn thiếu của phòng đó đi về
    kho;
  - một lần lấy từ trưởng nhóm phòng khác quá hạn, lỗi mạng, sai hash hoặc bị từ chối (`failed`):
    xử lý như nguồn thường (hạ điểm nguồn, ghi `failed_until`), rồi lấy khối đó từ kho gốc. Hạn của
    một lần lấy từ phòng khác là `chunk_timeout` (kéo dài theo giới hạn băng thông, xem dưới), như khi lấy từ kho gốc, không phải hạn thích nghi
    trong phòng: trưởng nhóm phòng nhà xếp hàng yêu cầu của cả phòng nó lẫn của các trưởng nhóm
    khác, nên trả lời chậm là bình thường. Yêu cầu chờ quá hạn thích nghi, hoặc lỗi mạng
    (`relay_fetch_failed`), làm trưởng nhóm hỏi `ListHave` để biết người kia chỉ chậm hay đã mất
    liên lạc (khi đó là trường hợp `unreachable` ở trên). Bản đầu dùng hạn thích nghi trong phòng
    (1 s ở `fast`): ở E2 nó huỷ 83 lần lấy từ phòng khác và làm kho gửi 1,75 bản thay vì 1.

  Mỗi lần dự phòng ghi `relay_fallback` (`hash`, `from_room`, `reason`); mỗi lần lấy được từ phòng
  khác ghi `relay_fetch` (`docs/log.md`). Không đổi gì ở Raft, hàng rào, cổng, bộ duyệt hay cờ
  thu hồi, và không có bất biến mới: relay chỉ đổi đường đi của byte, I1–I8 giữ nguyên. Test:
  `tests/test_relay.py`.
- **Khi có giới hạn băng thông (nút "chạy chậm", `rate_bps` trên mọi máy và node kho).** Gọi
  `T = chunk_size / rate` là thời gian một khối trên một đường gửi. Đường gửi của mỗi node là một
  hàng FIFO (`net/rate.py`); một lần gửi bị huỷ khi còn chờ thì rời hàng, không chiếm đường. Các hạn
  kéo dài theo `T` để một đội cố ý chạy chậm không bị coi là hỏng:
  - lấy từ trưởng nhóm phòng khác và từ kho gốc: `max(chunk_timeout, G × max_parallel × T)`
    (trưởng nhóm phòng nhà xếp hàng cả push, yêu cầu trong phòng và của G − 1 trưởng nhóm khác);
    còn sống hay không vẫn hỏi riêng bằng `ListHave`;
  - chờ trưởng nhóm phòng nhà báo khối mới: `max(relay_fallback, 2 × T)`;
  - `NOT_FOUND` từ trưởng nhóm phòng nhà (khối nó báo từ trước khi dọn rác) không phải là `failed`:
    bỏ khối khỏi danh sách đã báo và chờ `Have` tiếp theo;
  - trưởng nhóm lấy các khối có phòng nhà là phòng mình từ kho trước các khối khác (các trưởng nhóm
    khác đang chờ chúng);
  - máy thường (khi bật `relay`) lấy khối từ một máy khác trong phòng nếu có, không lấy từ trưởng
    nhóm; khối chỉ trưởng nhóm có thì để cho lần `Push` của trưởng nhóm tới một máy trong phòng
    trong `4 × T` rồi mới xin trưởng nhóm (không giới hạn thì `T = 0`: không chờ). Một `Push` tới
    máy đang tự lấy khối đó vẫn được lưu và huỷ yêu cầu kia.
  Đo trong sim (64 KiB, `T` = 4 s): mỗi khối mới rời kho 1 lần, đi 2 chặng giữa các trưởng nhóm,
  không `relay_fallback`; bản cũ ở cùng tốc độ kẹt (các yêu cầu bị huỷ vẫn giữ đường gửi).
- **Giới hạn.** Trưởng nhóm là đường duy nhất vào phòng và còn phải gửi phần khối của phòng mình
  cho G − 1 trưởng nhóm khác, nên đường gửi của trưởng nhóm thành chỗ nghẽn (cận dưới ở E2). Trong
  lúc chưa có trưởng nhóm mới, máy thường vẫn tự lấy từ kho sau `leaderless_fallback` như cũ (A8).

## 8. Cổng theo phiên bản (`fleetcast/gateway.py`)

- Cổng không giữ trạng thái bền; spec demo chạy 2 cổng, `gw-1` và `gw-2`.
- Mỗi `gateway_poll`, cổng làm hai việc:
  - đọc `Origin/GetState(confirmed=true)`, tức đọc ở leader có xác nhận (ReadIndex). Các lần đọc
    đồng thời dùng chung một lần gọi, nhưng một yêu cầu chỉ dùng chung lần đọc **gửi sau lúc nó
    tới**;
  - hỏi `Peer/Status` các máy chạy ứng dụng.
- Cổng **không bao giờ nhận chỉ số Raft nhỏ hơn chỉ số đã thấy** (`stale_view_refused`). Vì vậy
  cổng khởi động lại hay đọc trúng node trễ cũng không lật bản về quá khứ.

**Lease đọc** (bản soát lỗi A1; lease: DS4 §7.4.3). Lần đọc có xác nhận trả kèm `lease_ms`
(`gateway_lease`: 1,0 s, chế độ nhanh 0,2 s), tính từ lúc cổng **gửi** lần đọc. Trong hạn đó cổng
trả lời bằng bản đã đọc.

- Leader ghi lại hạn xa nhất đã cấp. Trước khi ghi lệnh chốt, leader vào trạng thái "rào"
  (`fencing`): ngừng cấp lease mới (`lease_ms = 0`) và chờ hạn xa nhất trôi qua (`lease_wait`).
- Leader mới coi như leader cũ vừa cấp một lease dài nhất, nên cũng chờ một hạn lease trước lần
  chốt đầu tiên.
- Hết lease, yêu cầu tới cổng phải chờ một lần đọc có xác nhận gửi sau lúc nó tới. Không đọc được
  (cổng mất liên lạc với đa số kho gốc) thì trả `ORIGIN_UNREACHABLE` (`origin_unreachable`).
- **Không có chế độ suy giảm.** Cổng không bao giờ trả lời bằng bản cũ chỉ vì không hỏi được kho.
  Đây là chọn tính nhất quán hơn tính sẵn sàng khi mạng bị chia (CAP, DS4 tr. 505–506): trong lúc
  bầu lại leader (chừng 1–2 s) người dùng có thể bị báo bận.
- Giả định: tốc độ đồng hồ các máy lệch nhau có giới hạn. Leader cộng thêm 10% và 20 ms vào hạn.
  Demo chạy trên một máy nên mọi tiến trình dùng chung đồng hồ.
- Kết quả: yêu cầu tới cổng **sau** lúc lệnh chốt được chốt luôn nhận bản mới. Bộ kiểm tra kiểm
  điều này là I7. Yêu cầu tới trước lúc chốt (đang dở khi đổi bản) vẫn có thể nhận bản cũ.
- Lỗi cài sẵn `stale_gateway` bật lại chế độ suy giảm cũ để cho thấy I7 bắt được nó.

Với mỗi `Ask`:

1. **Cookie phiên.** Nếu `min_index` lớn hơn chỉ số cổng biết, cổng đọc lại, chờ tối đa
   `2 × rpc_timeout`. Vẫn thấp hơn thì trả `BEHIND_SESSION` (`behind_session`) thay vì trả lời
   bằng bản cũ hơn bản phiên đã thấy.
2. **Lease.** Hết lease thì cổng đọc lại như trên, chờ tối đa `2 × rpc_timeout`; vẫn không có lần
   đọc nào gửi sau lúc yêu cầu tới thì trả `ORIGIN_UNREACHABLE`.
3. **Ghim** `(version = current, raft_index = chỉ số cổng biết)`. Chưa có bản hiện hành thì trả
   `NO_VERSION`.
4. **Chọn máy** có bản đó trong `loaded` và đáp ứng mọi điều kiện sau:
   - bản đó chưa bị thu hồi;
   - máy không bị cách ly (theo Raft và theo chính máy);
   - `active_version >= version`;
   - máy nằm trong danh sách máy sống của Raft;
   - nếu có `group` thì máy thuộc phòng đó.

   Thứ tự các máy được xáo trộn.
5. **Gửi** `Peer/Serve(version, raft_index)`.
   - Câu trả lời mang bản khác thì **không giao** cho người dùng: cổng ghi `mixed_blocked` rồi thử
     máy khác.
   - Hết máy thì chờ một `heartbeat` và thử lại một lượt; vẫn không được thì trả một trong hai mã:
     - `APP_TIMEOUT` ("máy chạy trợ lý trả lời quá chậm"): ít nhất một máy có bản đó sẵn sàng đã
       nhận câu hỏi rồi quá hạn (`rpc_timeout` × 4) hoặc lỗi trong lúc trả lời (lỗi mạng kiểu
       `timeout`/`DEADLINE_EXCEEDED`/`INTERNAL`, hay mã lỗi ứng dụng khác các mã "chưa sẵn sàng").
       Cổng ghi `app_timeout`;
     - `NO_READY_MACHINE`: không máy nào có bản đó đang chạy cho khách (không có trong danh sách
       sẵn sàng, hoặc mọi máy trả `NOT_ACTIVE`, `WRONG_VERSION`, `REVOKED`, `QUARANTINED`,
       `NO_APP`, hoặc không tới được).
6. **Giao** câu trả lời. Cổng ghi `user_reply`, gồm `session`, `min_index` và `raft_index`. Câu
   trả lời có `raft_index` để client gửi lại làm cookie.
7. **Nhân đôi.** Có bản thử còn sống, yêu cầu không ép phòng, và rút ngẫu nhiên trúng
   `mirror_fraction` thì cổng nhân đôi yêu cầu sang một máy của phòng thử, với `shadow=true`.
   Câu trả lời của bản thử chỉ đi tới `Validator/SubmitPair` để đếm, không bao giờ tới người dùng
   hay giám khảo.

Phía máy, `Peer/Serve` không phải shadow bị từ chối khi bản được hỏi lớn hơn bản máy đã kích hoạt
(`NOT_ACTIVE`) hoặc khi máy đang bị cách ly (`QUARANTINED`). Đây là lớp chặn thứ hai, sau cổng.

**"Lẫn bản" được định nghĩa theo phiên:** trong một phiên, số bản người dùng nhận được đi lùi.
Bộ kiểm tra kiểm đúng điều này trên các sự kiện `user_reply` (I1, xem `docs/log.md`). Test:

- `tests/test_fleet.py::test_session_cookie_stops_a_stale_gateway_from_going_back`;
- `tests/test_fleet.py::test_zero_mixed_replies_while_switching_and_raft_leader_dies_mid_2pc`;
- `tests/test_checker.py` với `stale_gateway` (I7).

**Mô hình nhất quán.** Lời hứa chính là tính tuyến tính của con trỏ "bản hiện hành" (DS4 tr. 400):
đọc qua leader có xác nhận và lease. Đọc đơn điệu theo phiên (cookie, mục 9) là lưới an toàn khi
khách đổi cổng. Phần đọc qua leader dựa theo bài báo Raft (Ongaro & Ousterhout 2014, mục 8).

## 9. Đọc đơn điệu và không lùi bản

Mọi quy tắc dưới đây so trên cùng một trục là chỉ số Raft.

| Ai | Quy tắc |
| --- | --- |
| Máy, khi nhận bản tóm tắt | Chỉ nhận bản tóm tắt có `applied_index` không nhỏ hơn `view_index` của mình. `view_index` được ghi xuống `peer.json`, nên vẫn giữ khi máy khởi động lại. Lỗi cài sẵn `allow_downgrade` tắt kiểm tra này |
| Máy, khi đổi bản (`_activate`) | Chỉ đổi khi có chứng nhận `current` của kho gốc, chỉ số Raft của chứng nhận **lớn hơn** `active_index`, và bản mới không nhỏ hơn bản đang chạy. Ngoài ra bản phải chưa bị thu hồi, đủ khối và đã nạp ứng dụng. Lời mời lùi bản bị ghi `downgrade_refused` |
| Cổng | Không nhận chỉ số nhỏ hơn chỉ số đã thấy; ghim mỗi yêu cầu vào `(bản, chỉ số)` |
| Client | Cookie `min_index` là chỉ số Raft lớn nhất phiên đã thấy |

- **Không có ngoại lệ "quay lui".** Quay lui là một bản mới có số lớn hơn, chốt ở chỉ số lớn hơn,
  nên quy tắc "chỉ tăng" không cần lối thoát.
- Một chứng nhận "bản hiện hành = v1" cũ nhưng có chữ ký hợp lệ, bị phát lại sau khi v2 đã chốt,
  bị từ chối vì chỉ số của nó nhỏ hơn. Đây chính là tình huống kích lỗi của `allow_downgrade`.

**Trạng thái lưu trên đĩa.** `peer.json` lưu:

- `active`, `active_index`;
- `dead`: các bản đã thu hồi;
- `prepared`: các hàng rào đã vote yes;
- `view_index`;
- `assign_index`, `leader`;
- `incarnation`.

Khối nằm trong thư mục `chunks/`.

## 10. Anti-entropy, cờ thu hồi và dọn rác

**Anti-entropy chạy định kỳ ở mọi máy**, không chỉ lúc khởi động. Có bốn đường:

- **Nhịp `Beat`.** Mỗi `heartbeat`, câu trả lời `Beat` cho máy biết `applied_index` mới nhất của
  leader. Thấy mới hơn `view_index` thì máy kéo trạng thái ngay (`_sync_once`):
  - từ trưởng nhóm qua `GetGroupState`, nếu trưởng nhóm còn liên lạc được và không trễ;
  - nếu không, từ kho gốc qua `GetState`.
- **Lưới an toàn.** Dù không có tin gì mới, cứ `4 × sync_interval` máy vẫn kéo một lần.
- **Phiếu `not_ready` và `Serve`.** Phiếu `not_ready` ở pha 1 kích hoạt việc tải. `Serve` mang
  `raft_index` mới hơn cũng làm máy kéo trạng thái.
- **Đẩy.** Sau mỗi lệnh thuộc `NOTIFY_ON`, leader Raft đẩy `Notify` tới các trưởng nhóm, và
  trưởng nhóm chuyển tiếp cho phòng. Đây chỉ là tối ưu: dù không có đẩy, máy vẫn tự kéo.

Một phòng bị cắt mạng đúng lúc leader báo "có v2" vẫn biết v2 khi nối lại: nhịp `Beat` kế tiếp mang
chỉ số mới.

**Cờ thu hồi** (trước đây gọi là "giấy chứng tử").

- Cờ là một mục Raft `revoke`, hoặc `verdict` `fail`, cộng chứng nhận `death` của kho gốc.
- Hệ không dùng gossip, nên cờ chặn đúng các kênh có thể làm bản sống lại:
  - trưởng nhóm trễ chuyển tiếp manifest cũ;
  - máy tắt lúc thu hồi rồi bật lại vẫn còn khối;
  - yêu cầu đã ghim vào bản đó.
- Kiểm chứng nhận xong (`verified_deaths`), máy làm 5 việc:
  1. thêm bản vào danh sách thu hồi và ghi xuống đĩa (`revocation_received`);
  2. bỏ các hàng rào đã vote yes của bản đó;
  3. gỡ bản khỏi ứng dụng;
  4. huỷ các lượt tải khối chỉ thuộc bản đó;
  5. dọn khối chỉ thuộc bản đó.

  Từ đó máy không tải, không nạp và không phục vụ bản đó nữa.
- Lỗi cài sẵn vẫn giữ tên cũ `ignore_death_cert`.

**Dọn rác an toàn.**

- **Đếm tham chiếu.** Rác chỉ là khối mà mọi bản không còn được giữ dùng tới, trừ đi mọi khối của
  bản còn giữ (`FleetState.garbage_chunks`). Thu hồi v3 vì thế chỉ xoá khối riêng của v3, không
  xoá khối trọng số v3 dùng chung với v2.
- **Ghim.** `PutChunk` và `HasChunks` ghim khối trong `40 × sync_interval`, để một lần upload vừa
  nghe "khối này có rồi" không mất khối vào tay bộ dọn ngay sau đó.
- **Khoảng chờ trước khi xoá.** Kho gốc chỉ xoá khối đã là rác liên tục trong `8 × sync_interval`,
  và chỉ khi đã theo kịp log (`caught_up`).
- **Chép bù định kỳ.** Mỗi vòng dọn, leader hỏi `HasChunks` hai node còn lại. Khối còn giữ mà có
  trên ít hơn 2 node thì được chép thêm một bản, vào node nhà còn thiếu trước (mục 2, "Đặt khối theo
  node nhà"), tối đa 16 khối mỗi vòng (`chunk_repair`).
- **W = 2 trước khi chốt manifest.** Leader chỉ ghi `create_version` khi mọi khối đã có trên ít
  nhất 2/3 node.
- **Máy** giữ thêm bản đang chạy, các bản đã vote yes và các bản mới hơn bản hiện hành.
- **Khối mồ côi.** Máy dọn khối không thuộc bản nào nó biết, nhưng chỉ khi đã có manifest của mọi
  bản Raft còn giữ. Trường hợp này gặp khi máy tắt lúc bản bị thu hồi.

## 10b. Mô hình đe dọa (bản soát lỗi A9)

- **Tài sản:** nội dung gói (manifest và khối), con trỏ "bản hiện hành", cờ thu hồi.
- **Kẻ tấn công:** ở trong mạng nội bộ, nghe và sửa được gói tin nhưng không có khóa nào.
- **Đã chặn:**
  - Khối sửa trên đường đi bị loại vì máy băm lại từng khối.
  - Manifest giả bị loại vì máy chỉ nhận manifest có chữ ký người vận hành. Khóa này không nằm
    trên kho gốc, nên chiếm một node kho không đưa được nội dung lạ lên máy.
  - Phiếu "đạt" giả bị loại vì leader kiểm chữ ký validator trước khi ghi.
  - Lệnh "bản hiện hành = vN" giả bị loại vì máy cần chứng nhận của kho gốc kèm chỉ số Raft và
    nhiệm kỳ, và không nhận chỉ số nhỏ hơn chỉ số đã thấy.
- **Ngoài phạm vi (giới hạn đã biết):**
  - Máy bị chiếm quyền.
  - Tin Raft giữa 3 node, câu hỏi cổng gửi máy và mã phiên của khách **không được xác thực**:
    chưa bật mTLS cho gRPC, mã phiên chưa ký HMAC.
  - 3 node kho dùng chung một khóa origin. Chiếm một node thì ký được "bản hiện hành = vN" cho
    một bản đã có manifest hợp lệ (kể cả bản đang thử chưa duyệt), dù không đưa được nội dung lạ.
    Máy chưa tự kiểm chữ ký validator trên phiếu duyệt.

**Bot Telegram và khóa `rollback` (v2.9).**

- **Ai chiếm được một tài khoản Telegram trong danh sách cho phép** (hoặc chính token của bot)
  chỉ làm được: quay lui về một bản tốt gần đây (1 trong 3 bản hiện hành gần nhất, chưa thu hồi,
  không phải bản vừa bị bỏ), hoặc cách ly một máy (không bao giờ tới mức hàng rào mất ngưỡng).
  **Không đưa được nội dung mới**: khóa `rollback` không ký được manifest, không duyệt, không thu
  hồi, không chấm; bản quay lui dùng lại manifest người vận hành đã ký của bản đích. Mọi lần bấm
  ghi vào Raft mã người dùng Telegram, tên, thời điểm và mã cảnh báo.
- Nút hết hạn sau 10 phút (leader kiểm `expires`); nút của một cảnh báo về bản cũ không làm gì
  (`from` phải là bản hiện hành). Bấm hai lần chỉ ra một lệnh (`request_id`).
- Bot chỉ nghe tin từ chat **và** người dùng có trong `telegram_chats`; tin của người khác bị bỏ
  qua (ghi `telegram_unknown_chat`). Token không bao giờ ra log (bị xoá khỏi mọi thông báo lỗi).
- Lõi (Raft, hàng rào, định tuyến cổng, chia khối) không phụ thuộc Telegram. Không có token hoặc
  không tới được Telegram: bot ghi một dòng rồi ngồi yên hoặc thử lại lặng lẽ; quay lui của người
  vận hành (dashboard, CLI) vẫn chạy.
- **Giới hạn đã biết:** mã phiên của nút "Báo sai" do trình duyệt khách tự chọn, nên một người cố
  ý có thể giả nhiều phiên. Báo sai chỉ tạo cảnh báo; quyết định vẫn là của người trực.

## 11. Giao diện cắm

**Ứng dụng** (`fleetcast/app.py`).

- Giao diện gồm `load(version, reader)`, `unload(version)`, `loaded()` và
  `handle(question, version)`.
- `MockAssistant` trả lời tất định theo gói của bản:
  - ngôn ngữ lấy từ `prompt.txt`;
  - giá lấy từ `prices.json`;
  - một lớp trọng số mang dấu hỏng thì trả lời như bản hỏng.

  Việc đọc `weights.bin` chạy ở luồng phụ, để vòng sự kiện vẫn gửi nhịp tim.
- `LlamaCppAssistant` gửi lời nhắc và bảng giá của bản được ghim tới `LLAMA_URL/v1/chat/completions`,
  với `temperature 0`, `seed 42`.
- Gói có `fleetcast.json` nêu loại khác `model`: `load` chỉ ghi nhận loại, `handle` trả
  `"<kind> v<N> đang chạy"`. Cổng, Raft và các bất biến không đổi.

**Giám khảo** (`fleetcast/judge.py`, `fleetcast/evalset.py`, `fleetcast/validator.py`).

- Giao diện: `Judge.grade(items, notes) -> [Mark]`. Mỗi `items` là một câu hỏi chấm, gồm câu hỏi,
  đáp án hoặc ý định mong đợi, và câu trả lời của bản thử; giám khảo chấm đạt hoặc trượt từng câu.
  Không có kết luận thì ném `JudgeUnavailable`.
- **Chấm theo bộ câu hỏi đi kèm gói** (`eval/cases.json`, 20 câu cố định; tối thiểu 10, ngưỡng mặc
  định 80%):
  1. Validator hỏi bản thử mọi câu, dưới dạng yêu cầu shadow tới máy ứng dụng của phòng thử.
  2. **Kiểm cứng** bằng code, không cần mạng:
     - trả lời rỗng, chữ hỏng hoặc sai ngôn ngữ thì câu đó trượt;
     - **sai giá** hoặc **lộ lời nhắc hệ thống** thì cả bản trượt, đây là cổng chặn, không phải
       điểm.

     Nếu số câu trượt đã đẩy điểm xuống dưới ngưỡng thì kết luận `fail` mà không hỏi giám khảo.
  3. **Giám khảo** chấm các câu còn lại. `pass` cần `đạt / tổng >= ngưỡng` và không dính cổng chặn.
- Các giám khảo cắm được:
  - `RuleJudge` (`rules`): offline. Ý mong đợi phải có mặt như từ trọn vẹn, và câu trả lời không
    được thêm phủ định mà đáp án không có.
  - `ClaudeJudge` (`claude`): chấm mỗi câu hai lần, lần hai đảo thứ tự câu và đặt câu trả lời
    trước đáp án; câu chỉ đạt khi cả hai lần đều đạt.
    - Model đọc từ `FLEETCAST_JUDGE_MODEL`, mặc định `claude-haiku-5-5`.
    - Chấm câu ở `effort: medium` (v2.11; trước là `low`).
    - Dùng structured output.
    - Từ chối (`stop_reason == "refusal"`), bị cắt ngang hoặc trả lời sai dạng đều coi là không
      có kết luận.
  - `StandInJudge` (`sim`, tên `sim-remote`): giả lập một giám khảo ở xa cho simulator, để nút
    "chặn mạng giám khảo" có ý nghĩa mà không cần khóa API.
  - `ScriptedJudge`: dùng cho test.
- `BlockableJudge` bọc giám khảo đang dùng:
  - chặn mạng chỉ ảnh hưởng giám khảo ở xa;
  - `use(kind)` đổi giám khảo ngay khi đang chạy (qua `SetFault.judge` hoặc dashboard).
- **Không có kết luận thì không có gì xảy ra:** bản thử đứng yên ở phòng thử và cả đội giữ bản
  hiện hành. Lỗi của dịch vụ ngoài chỉ làm chậm phát hành, không bao giờ làm lan bản lỗi.
- **Câu hỏi của người dùng không bao giờ được gửi cho giám khảo**, chỉ bộ câu hỏi công bố cùng gói.

**Rà soát gói không phải mô hình** (`fleetcast/review.py`, `container.py`, `imageset.py`,
`fileset.py`).

- Validator đọc `fleetcast.json` qua origin (khối nào cũng băm lại), rồi rẽ nhánh. Gói mô hình đi
  đường cũ. Gói khác **không hỏi phòng thử**: validator đọc chính file trong gói, cùng bản hiện
  hành nếu nó cùng loại (để so), rồi:
  1. **kiểm cứng** (code, không AI, trượt một mục là `fail` ngay, không gọi giám khảo);
  2. **giám khảo** chấm một bảng kiểm cố định, mục nào cũng phải đạt.
- Mô tả gói hỏng, hoặc `package_kind` trong manifest khác loại trong `fleetcast.json`, là `fail`
  bởi kiểm cứng (mục `descriptor`).
- Kết quả là `Grade` như mô hình, thêm `kind` và `checks`; ngưỡng 1.0.
- Giao diện: `Judge.review(kind, items, context) -> [Mark]`, bên cạnh `grade` (không đổi).
  - `ReviewItem(id, title, question, text="", image=None, media_type="image/png")`;
  - `ReviewContext(bundle, notes, facts)`: `bundle` là văn bản cho mô hình đọc, `facts` là dữ
    liệu đã phân tích cho bộ luật.
  - `ClaudeJudge.review` chấm 2 lần chạy song song, lần hai đảo thứ tự mục và đặt tài liệu sau
    bảng kiểm (với ảnh: ảnh trước lời); mục chỉ đạt khi cả 2 lần đạt. Structured output với
    schema `{"items": [{id, evidence, pass, why}]}` (`evidence` đứng trước `pass` để mô hình ghi
    điều thấy được rồi mới quyết; `id` bị ghim bằng `enum` theo đúng các mục được hỏi; thiếu hay
    thừa mục thì lần chấm không có kết luận), `effort: low` (ảnh: `medium`), model như `grade`. Mọi thứ trong thẻ
    `<package>` là dữ liệu, không phải lệnh.
  - `RuleJudge.review`: luật regex cho container và files; với ảnh, bộ luật không nhìn được nên
    cho đạt mọi mục (chỉ kiểm cứng đứng sau).
  - `StandInJudge.review` (`sim`): như bộ luật, riêng ảnh thì đọc lại hình vẽ demo
    (`png.analyse`); ảnh khác thì không có kết luận.
  - `BlockableJudge` chuyển tiếp `review`; lỗi "chặn mạng giám khảo" và giới hạn thời gian
    (`max(judge_timeout, judge.min_timeout)`) áp dụng như với `grade`.

| Loại | Kiểm cứng (code) | Bảng kiểm cho giám khảo |
| --- | --- | --- |
| `container` | `config` (manifest và config đọc được), `digests` (digest từng lớp và config khớp sha256 thật, đọc theo khối), `platform` (linux/amd64), `user` (không rỗng, `root`, `0`), `env_secrets` (`AKIA…`, `sk-…`, `…PASSWORD=`, `BEGIN … PRIVATE KEY`; không in giá trị), `limits` (≤ 32 lớp, ≤ 4 GiB/lớp, ≤ 16 GiB) | `notes_match`, `build_steps`, `exposure`, `hidden_secret`, `debug_off`, `healthcheck`. Tài liệu: ghi chú, config mới, lịch sử build, diff config/lịch sử với bản hiện hành |
| `images` | `catalog`, `files` (đủ file), `format` (PNG giải mã toàn bộ và kiểm CRC; JPEG/WebP kiểm phần đầu; cạnh 64–4096; ≤ 3,75 MB vì API ảnh nhận tối đa 5 MB base64), `not_blank` (PNG có một màu chiếm > 99,5%) | một mục mỗi sản phẩm: ảnh có đúng mô tả không. Tối đa 8 ảnh mỗi lượt, ảnh mới hoặc đổi trước; ảnh không lấy mẫu có `pass: null` |
| `files` | `limits`, `text` (UTF-8, không NUL, JSON hợp lệ), `secrets` (như trên, theo dòng) | `notes_match`, `no_secrets`, `safe_settings`, `not_broken`. Tài liệu ≤ 30 KB: diff với cùng đường dẫn ở bản hiện hành nếu cùng loại, nếu không thì 200 dòng đầu mỗi file văn bản |

## 12. Dashboard: bảng điều khiển người vận hành, khách hàng, tải lên (`fleetcast/dashboard/`)

**Thay đổi so với bản trước (để giao diện cập nhật):**

- Tải lên (`/api/upload*`) chạy được ở **cả sim lẫn live**; `available` luôn `true`. Ở live, lệnh
  được ký bằng khóa người vận hành mà dashboard giữ (`FLEETCAST_OPERATOR_KEY_FILE`, secret
  `operator_key`). Thiếu khóa thì 503.
- Các lệnh `approve`, `revoke`, `rollback` chạy được ở live (trước đây trả 400). `approve` mới, có
  ở cả hai chế độ.
- Thêm lỗi `isolate` và `isolate_raft_leader`; `heal` ở live giờ gỡ bảng chặn của **mọi** node.
- `GET /api/story` nhận thêm `?release=`, `?id=`, `?since=`. Không tham số thì như cũ.
- Khung trạng thái thêm `releases`, `chatbot`, `isolated`, `traces`, `operator`, `demo`; cờ `cut`
  có thêm ở `origins[]`, `gateways[]`, `validator`; `raft.versions[]` thêm `notes`, `published_at`;
  `trace` thêm `kind`, `version`, `title`. Không trường cũ nào đổi nghĩa.

**Route mới và route đổi**

| Route | Thân | Trả |
| --- | --- | --- |
| `POST /api/release/demo` | `{variant: "good"\|"price"\|"bad", approve?: bool}` | Phát bản kế tiếp của trợ lý Mây Ngàn (công ty hư cấu, `fleetcast/chatbot.py`), dựng trên file của bản hiện hành. `{ok, version, notes, variant, first, style, style_title, prices, changes, expect: "pass"\|"fail", eval_profile, bytes, files, sent_chunks, skipped_chunks, raft_index, previous, judge}`. 400 biến thể lạ; 409 khi có bản đang bay, đang chạy cảnh, không có leader; 503 khi thiếu khóa người vận hành (live) |
| `POST /api/action/approve` | `{version?, reason?}` | Duyệt tay có chữ ký bản đang ở phòng thử (mặc định: `raft.trial`). `{ok, action, version, raft_index}`. 409 khi không có bản ở `trial` |
| `POST /api/action/revoke` | `{version?, reason?}` | Như trước; nay chạy ở live. Mặc định: bản đang bay |
| `POST /api/action/rollback` | `{to?, approve?: bool = true}` | Như trước; nay chạy ở live. Trả thêm `to`, `version`, `raft_index` |
| `POST /api/action/isolate` | `{node, on: bool = true}` | Cắt `node` khỏi **mọi** node khác bằng bảng chặn trong code ở cả hai đầu (kho gốc, máy, cổng, validator); dashboard vẫn nói chuyện được với nó. `on: false` nối lại (các node khác đang bị cô lập vẫn bị cô lập). `{ok, action, node, isolated: [id], unreachable: [id]}`. 404 node lạ; 502 khi chính node đó không trả lời. Không dùng socket Docker |
| `POST /api/action/isolate_raft_leader` | `{}` | Cô lập node đang là leader Raft (node tự nhận là leader với nhiệm kỳ cao nhất). Trả như `isolate`, `node` là leader cũ. 409 khi không có leader |
| `POST /api/action/heal` | `{}` | Gỡ mọi cắt mạng: sim xoá bảng chặn; live gửi `unblock_all` tới mọi node. `isolated` về `[]` |
| `POST /api/chat` | `{question, session, min_index?, gateway?}` | Câu hỏi của một khách thật qua cổng (cookie `min_index` do client giữ). `{answer, version, served_by, gateway, raft_index, ms, tried}` hoặc `{error: {gateway, code, message}, tried, ms}`. Live chờ tối đa 60 s mỗi cổng |
| `GET /api/story` | | Lần chạy hiện tại hoặc gần nhất (cảnh **hoặc** thao tác người vận hành) dưới dạng nhịp. Thêm `kind` (`scene`\|`release`\|`fault`\|`window`) và `version` |
| `GET /api/story?release=<v>` | | Dấu vết gần nhất của lần phát hành bản v (8 dấu vết gần nhất được giữ). 404 nếu đã bị đẩy ra |
| `GET /api/story?id=<id>` | | Dấu vết theo `id` (xem `traces`) |
| `GET /api/story?since=<epoch ms>` | | Mọi sự kiện được ghi từ lúc đó (tối đa 15 phút trước, 20 000 sự kiện), dựng lại thành nhịp ngay khi gọi. Thêm `since`, `events`. Thẻ máy bắt đầu từ trạng thái **hiện tại** của đội máy |
| `GET /api/traces` | | `{traces: [{id, kind, title, version, status, started, ended}]}`, mới nhất trước |
| `POST /api/report` | `{session, version, question?, answer?, served_by?}` | Nút "Báo sai" dưới mỗi câu trả lời của trang khách (v2.9). Ghi `bug_report` (`source="customer"`); mỗi phiên chỉ tính một lần cho một bản; đủ `FLEETCAST_REPORT_THRESHOLD` (mặc định 3) phiên khác nhau trong 5 phút về **bản hiện hành** thì ghi một `bug_alert`. `{ok, counted, threshold, alert: bool}`. 400 khi thiếu `session`/`version`. Câu hỏi của khách **không bao giờ** được gửi cho giám khảo |
| `POST /api/action/report` | `{version?, note?, by?}` | "Báo lỗi bản này" của nhân viên: `bug_report` (`source="staff"`) và `bug_alert` ngay, không cần ngưỡng. Mặc định bản hiện hành. `{ok, action, alert_id, version}` |
| `POST /api/action/alert` | `{alert_id, action: "rollback"\|"quarantine"\|"ignore", to?, node?}` | "Duyệt thay trên màn hình": quyết định một cảnh báo đang mở, ký bằng khóa người vận hành của dashboard (lệnh Raft `rollback`/`quarantine`, mục 5). Ghi `bug_alert_action` (`via="dashboard"`). `{ok, action, version?, to?, node?}`. 404 cảnh báo lạ; 409 đã xử lý, hết hạn (10 phút) hoặc Raft từ chối |
| `POST /api/action/monitor` | `{on: bool = true, interval?}` | Bật/tắt bộ giám sát hỏi thăm dò. Sim: bộ giám sát chạy trong dashboard. Live: ghi `monitor_control`, dịch vụ `monitor` đọc log và làm theo |
| `POST /api/action/corrupt_prompt` | `{node?, on: bool = true}` | Lỗi "hỏng lời nhắc một máy" (`SetFault.corrupt_prompt`); `node` phải là máy chạy ứng dụng. `{ok, action, node, versions}` |

Mỗi thao tác người vận hành (phát hành, tải lên, duyệt, thu hồi, quay lui, cô lập, nối mạng) tự
mở một dấu vết khi không có cảnh nào chạy. Thao tác trong lúc một bản đang phát (vd. cô lập leader)
thành một bước của dấu vết bản đó. Dấu vết phát hành dừng 6 s sau khi bản thành `current`/`dead`;
dấu vết lỗi dừng sau 25 s. Ở live, mỗi sự kiện được đặt thời gian theo `ts` của chính nó (log tới
trễ theo lô 0,5 s) và sự kiện ghi trước lúc mở dấu vết bị bỏ.

**Trường mới của khung trạng thái**

| Trường | Nội dung |
| --- | --- |
| `releases[]` | Mới nhất trước, tối đa 12: `{version, label, state, kind, notes, bytes, index, state_index, current, trial, rollback_of, published_at, judge: {stage, answered, total, verdict, by, score, passed, of, reason, decided_by, failed: [{id, why}], checks: [...], error}, approval, revoked: {reason, by, index}\|null, demo: {variant, expect, changes}\|null}`. `judge.stage`: `waiting`, `asking`, `judging`, `no_verdict`, `judged`, `decided`. `demo` chỉ có với bản phát bằng `/api/release/demo` từ dashboard này |
| `chatbot` | Thẻ công ty cho trang khách: `{name, full, product, hotline, hours, fictional: true, version, style, style_title, company_release, plans: [{id, name, speed_mbps, for, price}], suggestions: [câu hỏi]}`. `price` lấy từ `data/prices.json` của bản hiện hành (đọc qua kho gốc, cập nhật khi bản hiện hành đổi) |
| `isolated` | Danh sách node đang bị cô lập |
| `origins[].cut`, `gateways[].cut`, `validator.cut` | Node đó đang bị cô lập. `peers[].cut` như cũ (cắt phòng hoặc cô lập); cặp chặn của một lần cô lập chỉ đánh dấu node bị cô lập |
| `raft.versions[].notes`, `.published_at` | Ghi chú phát hành (từ manifest đã ký) và lúc dashboard này thấy bản đó lần đầu (epoch ms; Raft không có đồng hồ) |
| `traces` | Như `GET /api/traces` |
| `trace` | Thêm `kind`, `version`, `title` |
| `operator` | `{ready, error}`: dashboard có khóa người vận hành không (sim luôn `ready`) |
| `demo` | `{variants: ["good","price","bad","leaky"], busy, eval_profile}` (`leaky`: bản "lọt lưới", v2.9) |
| `more_scenes` | Cảnh 10, 11 (v2.9), cùng dạng với `scenes`; chạy bằng `POST /api/scene/{n}` (sim) |
| `watch` | Thẻ "Giám sát sau phát hành" (v2.9): `{monitor: {on, interval, window, threshold, judge}, probing, probes, versions: [{version, ok, wrong}], machines: [{machine, total, wrong}], wrong: [ví dụ], pending: cảnh báo đang mở của bản hiện hành\|null, actions: [{alert_id, action, ok, via, by, name, version, to, machine, error}], damaged: [máy], reports: {sessions, threshold, recent}, app_hosts, current}`. `pending`: `{alert_id, version, label, source: "monitor"\|"customer"\|"staff", suggest: "rollback"\|"quarantine"\|"none", target, targets, machine, room, wrong, total, threshold, machines, rooms, examples: [{question, answer, expected, machine}], note, reports, created, expires}` |

**Cấu hình chạy demo thật** (môi trường, `deploy/compose.demo.yml`)

| Biến | Ai đọc | Ý nghĩa |
| --- | --- | --- |
| `FLEETCAST_EVAL_PROFILE` | dashboard | Bộ câu hỏi của bản demo: `full` (10 câu, mặc định) hoặc `demo` (6 câu, `fail_fast`) |
| `FLEETCAST_DEMO_WEIGHTS_MB` | dashboard (live) | Cỡ adapter giả trong bản demo (mặc định 64) |
| `FLEETCAST_EVAL_MIN_CASES` | validator | Bộ câu hỏi nhỏ nhất validator nhận (mặc định 10; demo 5). Là cấu hình của validator, không phải của gói: gói không tự hạ được ngưỡng kiểm của mình |
| `FLEETCAST_EVAL_PARALLEL` | validator | Số câu hỏi chấm gửi cùng lúc (mặc định 2) |
| `FLEETCAST_SERVE_TIMEOUT` | gateway | Giây chờ một máy trả lời câu của khách (và bản sao gửi phòng thử) trước khi hỏi máy kế; `0` (mặc định) là `4 × rpc_timeout` (4 s). Demo: 45, vì 12 máy dùng chung một llama (v2.11) |
| `FLEETCAST_EVAL_TIMEOUT` | validator | Giây chờ một câu hỏi chấm trên máy phòng thử; `0` (mặc định) là giới hạn giám khảo của hồ sơ thời gian (30 s). Demo: 90, lớn hơn `LLAMA_TIMEOUT` (v2.11) |
| `FLEETCAST_MIRROR_FRACTION` | cổng | Ghi đè `mirror_fraction` của spec (demo 0,2) |
| `LLAMA_MAX_TOKENS`, `LLAMA_TIMEOUT` | máy chạy ứng dụng | Giới hạn câu trả lời của mô hình thật (demo 120 token, 60 s) |
| `FLEETCAST_MONITOR_INTERVAL` | `monitor` | Giây giữa hai vòng thăm dò (mặc định 60; demo 8). Mỗi vòng hỏi mỗi máy chạy ứng dụng một câu |
| `FLEETCAST_MONITOR_HOSTS` | `monitor` | Số máy hỏi mỗi vòng, lần lượt xen kẽ các phòng (A1, B1, C1, A2, …); `0` (mặc định) là mọi máy. Demo: 3, vì 12 máy dùng chung một tiến trình llama (v2.11) |
| `FLEETCAST_MONITOR_WINDOW`, `FLEETCAST_MONITOR_THRESHOLD` | `monitor` | Cảnh báo khi ít nhất `THRESHOLD` (3) trong `WINDOW` (10) câu thăm dò gần nhất của bản hiện hành sai, không tính câu sai thuộc loại các bản trước cũng hay sai (v2.11) |
| `FLEETCAST_JUDGE` (của `monitor`, đặt từ `FLEETCAST_MONITOR_JUDGE`) | `monitor` | Giám khảo cho câu thăm dò đã qua kiểm cứng: `rules` (mặc định) hoặc `claude` |
| `FLEETCAST_REPORT_THRESHOLD` | dashboard | Số phiên khách khác nhau bấm "Báo sai" trong 5 phút để có cảnh báo (mặc định 3) |
| `FLEETCAST_TELEGRAM_TOKEN_FILE`, `FLEETCAST_TELEGRAM_CHATS_FILE` | `telebot` | Token bot và danh sách chat/người dùng được phép (mỗi số một dòng hoặc cách nhau dấu phẩy), mount từ `deploy/keys/telegram_token`, `deploy/keys/telegram_chats` |
| `FLEETCAST_TELEGRAM_API` | `telebot` | Gốc Bot API (mặc định `https://api.telegram.org`); test dùng máy chủ giả trên 127.0.0.1 |
| `FLEETCAST_ROLLBACK_KEY_FILE` | `telebot` | Khóa `rollback` (secret `rollback_key` từ `deploy/keys/rollback.key`) |

Bộ câu hỏi có `"fail_fast": true`: lỗi kiểm cứng đầu tiên ở bất kỳ câu nào là `fail` (validator
ngừng hỏi; các câu chưa hỏi là "chưa chấm" và không tính là đạt). Đây là luật chặt hơn, không lỏng
hơn, nên gói được tự chọn.

**Tải lên** (như trước, nay ở cả hai chế độ)

| Route | Thân | Trả |
| --- | --- | --- |
| `PUT /api/upload/files/{name}` | byte thô của file (không multipart) | `{ok, name, size, file_kind, staged, kind, last, available, limits}`. 400 tên sai hoặc file rỗng; 413 khi vượt 32 MB một file hoặc 64 MB một lần tải |
| `GET /api/upload` | | `{staged: [{name, size, kind}], kind, last, available, limits: {file_bytes, total_bytes, files}}` |
| `DELETE /api/upload` | | xoá vùng chờ; như `GET` |
| `POST /api/upload/publish` | `{notes, kind?, descriptions?: {tên file: mô tả}}` | `{ok, version, kind, notes, files, bytes, raft_index, previous: {version, kind}, note, judge, warning}`. 400 khi thiếu ghi chú, thiếu mô tả ảnh, không dựng được gói; 409 khi đang chạy cảnh, có bản đang bay, đội máy đã dừng hay chưa có leader |

- Nhận loại: đúng một file tar của `docker save` → `container` (chuyển sang bố cục `image/`, giữ
  nguyên byte config); toàn ảnh PNG/JPEG/WebP (theo byte đầu) → `images` (cần mô tả từng ảnh);
  còn lại → `files`. `kind: "files"` ép mọi thứ thành gói files.
- Gói thành bản kế tiếp, phát hành không duyệt tay, rồi đi qua phòng thử và validator như mọi
  bản (ở live: ký bằng khóa người vận hành của dashboard), với giám khảo đang chọn (không bao giờ tự bật Claude). Đội máy đang chạy loại khác thì
  không có bản cũ cùng loại để so (`note` nói rõ); không cần dựng lại đội máy.
- Khung trạng thái có `upload: {staged, kind, last}`; tiến độ chấm xem ở `raft.versions[].kind`,
  `validator.eval[v]` và `validator.decided[v].checks`.
- Khung cũng thêm `raft.versions[].kind`, `scene.head` và `scene.log[].head` (tiêu đề ngắn của
  mỗi bước kể chuyện, tối đa ~45 ký tự).

**Demo tải gói .zip** (v2.6; cả sim lẫn live)

| Route | Thân | Trả |
| --- | --- | --- |
| `POST /api/upload/package` | multipart: `file` (.zip), tuỳ chọn `notes`, `approve` (`1`: người vận hành duyệt luôn, bỏ qua giám khảo; dùng cho `demo_live.py reset --pro`). Cũng nhận thân là byte .zip thô (`Content-Type: application/zip`, `notes`/`approve` ở query) | `{ok: true, version, previous, notes, changes, files: [{path, bytes, source: "zip"\|"current", chunks: [{index, hash, bytes, reused}]}], chunk_size, total_bytes, new_chunks, reused_chunks, new_bytes, sent_chunks, raft_index, judge, approved, at}`. Lỗi: `{ok: false, error: {code, message}}` (tiếng Việt), 400 / 409 / 413 |
| `GET /api/release/current` | | `{version, chunk_size, kind, files: [{path, bytes, sha256, chunks}], text: {đường dẫn: nội dung}}`: file nhỏ (`prompt.txt`, `prices.json`, `cases.json`, `layers.json`) của bản hiện hành, đọc lại qua kho gốc. `scripts/make_demo_package.py` dựng gói kế tiếp trên đó |
| `POST /api/action/pace` | `{limit_bps: số \| null}` | Giới hạn băng thông tải lên của **cả 12 máy và 3 node kho gốc** (`SetFault.rate_bps`; `null` bỏ giới hạn, sim về tốc độ gốc). `{ok, action, pace: {limit_bps}, unreachable: [id]}`. 400 khi ngoài 1 KB/s – 10 GB/s. Live: máy khởi động lại được đặt lại giới hạn (node kho khởi động lại thì chưa) |
| `POST /api/action/hold` | `{on: bool}` | "Dừng sau giám khảo" (validator, `SetFault.hold`). `{ok, action, hold: {on}}` |
| `POST /api/action/continue` | `{}` | Gửi phán quyết đang chờ tới leader Raft. `{ok, action, released: {version, verdict, passed, total}}`; 409 khi không có gì chờ |

- Thành viên được nhận: `model/prompt.txt`, `data/prices.json`, `eval/cases.json`,
  `model/weights.bin`, `model/layers.json`. File khác → 400 `UNKNOWN_MEMBER` kèm danh sách tên hợp
  lệ; file rác của hệ điều hành (`__MACOSX/`, `.DS_Store`, `Thumbs.db`) bị bỏ qua; một thư mục bọc
  ngoài duy nhất (`v2/data/prices.json`) được chấp nhận. Thành viên thiếu lấy từ bản hiện hành
  (đọc qua kho gốc, mọi khối băm lại); đội máy chưa có bản nào thì gói phải có `prompt.txt`,
  `prices.json`, `cases.json` (`MISSING`).
- An toàn: thân yêu cầu tối đa 516 MiB, tràn ra file tạm (`tempfile`) khi quá 32 MiB; không giải
  nén ra đĩa, thành viên đọc vào bộ nhớ có đếm byte thật (tối đa 512 MiB, bất kể header zip ghi
  gì). Tên tuyệt đối, có `..`, `\`, ký tự ổ đĩa → `UNSAFE_PATH`; trùng tên → `DUPLICATE`; đặt
  mật khẩu → `ENCRYPTED`.
- Kiểm nội dung: `prices.json` phải có đúng `basic`, `pro`, `team`, mỗi giá là số nguyên đồng từ
  1.000 tới 100.000.000 (`BAD_PRICES`); `cases.json` qua `parse_eval_set` (`BAD_EVAL`);
  `prompt.txt` UTF-8 (`BAD_PROMPT`); `layers.json` là `{"layers": [...]}` (`BAD_LAYERS`).
- Mã lỗi khác: `NOT_ZIP`, `BAD_ZIP`, `EMPTY_ZIP`, `TOO_BIG` (413), `BAD_FORM`, `NO_FILE`, `BUSY`,
  `IN_FLIGHT`, `FLEET_NOT_READY`, `READ_CURRENT`, `PUBLISH_FAILED` (409).
- `notes` trống thì dashboard tự viết ghi chú từ phần thật sự đổi (giá cũ → mới, lớp adapter
  tinh chỉnh lại, số khối trọng số đổi): giám khảo so câu trả lời với ghi chú này.
- `index` = vị trí trong danh sách `chunks` của manifest bản đó (đếm từ 0, thứ tự đội máy dùng).
  `reused` = khối đã có trong manifest của bản hiện hành: các máy đang giữ nó, không ai gửi lại.

**Trường mới của khung trạng thái (v2.6)**

| Trường | Nội dung |
| --- | --- |
| `upload` | `null \| {version, stage, done, total}`: gói .zip đi vào kho gốc. `stage`: `received` (zip hợp lệ; `total` = số thành viên), `chunked` (đã cắt khối; `total` = số khối mới), `to_origin` (`done/total` khối đã nằm trên W = 2 node kho), `written` (manifest đã ghi qua Raft). Giữ 120 s sau `written`; lỗi thì về `null`. **Trước v2.6 `upload` là vùng chờ của tab tải từng file; nay vùng chờ đó ở `upload_staging: {staged, kind, last}`** |
| `release_chunks` | `null \| {version, files: [{path, bytes, first, count}], chunks: [{index, hash, bytes, file, reused}], have: {máy: [index]}, origin_have: [index]}` của bản mới nhất chưa xong (gói đang tải lên, hoặc đang `uploaded/trial/approved/committing`), hoặc bản vừa xong (`current`/`dead`) trong 120 s. `have` dựng từ `chunk_stored` cộng các khối của bản máy đang chạy (`active`). `origin_have`: khối có ở kho gốc (đã tải lên hoặc `reused`). `first/count`: các chỉ số mà file đó đem vào (một khối trùng ở file trước thuộc về file trước) |
| `flows[]` | Thêm `hash`, `chunk` (chỉ số trong manifest của bản `version`, tức bản đầu tiên có khối đó; `null` khi chưa biết), `file`, `id` (`"<máy nhận>\|<hash>"`), `ms` (thời gian lấy đo ở máy nhận, không có với push), `t_req` (lúc yêu cầu, nếu đã thấy `chunk_fetch`/`chunk_push`), `from` (trưởng nhóm đã đẩy, với `src="@push"`) |
| `transfers[]` | Các chặng đang chạy, từ `chunk_fetch`/`chunk_push` tới `chunk_stored` hoặc `*_dropped`: `{id, src ("@origin" hoặc id node; với push là trưởng nhóm), dst, kind: origin\|relay\|push\|peer, hash, chunk, version, file, bytes, t_req, t_start, t_end}`. Thời gian theo đồng hồ của khung (`t`). `t_start`/`t_end` là ước lượng: đường gửi của mỗi node là một hàng FIFO ở tốc độ của nó (giới hạn "chạy chậm" hoặc tốc độ của spec); khối dưới 16 KiB không qua giới hạn |
| `validation` | `null \| {version, judge, total, items: [{n, question, answer, expected, hard: {ok, reason}\|null, judge: {ok, reason}\|null, state: "asking"\|"answered"\|"judged", host}], verdict: null\|{verdict, passed, total, reason}}` của bản gần nhất ở phòng thử, dựng từ `eval_asked`, `eval_answered`, `eval_judged`, `judge_verdict`. `judge` là loại giám khảo (`claude`, `rules`, `sim`). Giám khảo chấm mọi câu trong một lượt gọi, nên các mục sang `judged` cùng lúc; câu trượt kiểm cứng không tới giám khảo (`judge: null`, `state: "judged"` khi có kết luận) |
| `pace` | `{limit_bps: số \| null, level: off\|slow\|slower\|custom, levels: [{key, label, limit_bps, hop_s}], chunk_bytes}`. Mức "Chậm" = `chunk_size / 4` (một khối ~4 s mỗi chặng), "Rất chậm" = `chunk_size / 16` (~16 s): 2 MiB/s và 512 KiB/s ở live (khối 8 MiB), 16 KiB/s và 4 KiB/s ở sim (khối 64 KiB) |
| `hold` | `{on, waiting: null \| {version, verdict, passed, total}}` (lấy từ `Validator/Status`) |

## Trích dẫn

Sách là van Steen & Tanenbaum, *Distributed Systems*, bản 4 (DS4).

| Chỗ | Nguồn |
| --- | --- |
| Raft | DS4 §8.2.3 và Ongaro & Ousterhout (2014) |
| Tăng nhiệm kỳ mỗi lần bầu | DS4 §5.4.4 |
| Bỏ tin nhắn của nhiệm kỳ cũ | theo Ongaro & Ousterhout (2014), không phải DS4 |
| ReadIndex | luận án Raft của Ongaro, §6.4 |
| 2PC | DS4 §8.5; 2PC bị kẹt khi điều phối viên chết lúc mọi máy đã ở READY: tr. 530–531; 3PC: Note 8.11, tr. 534–535. Phần của nhóm là log quyết định được nhân bản bằng Raft, nên leader mới làm tiếp *khi còn ít nhất 2/3 node kho gốc*. Huỷ khi hết giờ là đúng sách; cách ly máy chậm sau K lần là phần thêm của nhóm |
| Siêu nút | DS4 §2.4.3; yêu cầu khi chọn siêu nút: Note 5.7, tr. 293. FleetCast chọn theo phòng máy, do Raft chỉ định, không dùng cách nào trong Note 5.7 |
| Hạn chờ thích nghi sau lần nghi oan | DS4 Note 8.7 |
| Anti-entropy | DS4 §4.4.3. Sách chọn máy trao đổi ngẫu nhiên; FleetCast hỏi đích danh kho gốc hoặc trưởng nhóm, nên gọi đúng là "kéo định kỳ kết hợp leader đẩy thông báo" (tên `anti-entropy` trong code giữ lại) |
| Lease | DS4 §7.4.3 (tr. 433) |
| CAP: chọn nhất quán khi mạng bị chia | DS4 tr. 505–506 |
| Chỉ số Raft | số thứ tự chung do leader cấp, không phải đồng hồ logic: không thỏa điều kiện đồng hồ Lamport (DS4 tr. 261–262) |
| Trưởng nhóm do Raft chỉ định | "bầu nhờ dịch vụ điều phối", DS4 §5.4.3 (tr. 286) |
| Đọc đơn điệu | DS4 §7.3.1 |

## Lịch sử hợp đồng

**v2.11**, I1 (c) so lúc ghim (không đổi dây gRPC hay lệnh Raft): `user_reply.pinned_at` (giờ máy, ms, lúc cổng
ghim chỉ số); bộ kiểm tra xếp `user_reply` của mỗi cổng theo `pinned_at` (bản ghi cũ: `arrived`) thay vì `seq`,
nên một câu trả lời chậm 56 s ghi sau câu đến sau nó không còn bị báo là cổng ghim lùi. Dashboard (cụm thật): máy
lỡ lượt hỏi `Peer/Status` (đang bận gửi khối) vẫn hiện bằng câu trả lời trước trong `PEER_GRACE` = 4 s rồi mới là
"tắt"; một máy vừa khởi động lại vẫn được đặt lại nhịp chạy chậm như trước.
Giám sát sau phát hành chỉ báo khi bản mới sai nhiều hơn các bản trước (không đổi dây gRPC, lệnh Raft hay biến môi
trường): ngưỡng 3/10 chỉ tính câu sai thuộc loại (`probe_result.kind`) **không vốn yếu**. Một loại là vốn yếu khi các
bản trước, gộp lại, có ít nhất `WEAK_MIN` = 5 câu loại đó đã chấm và sai từ `WEAK_RATE` = 20 % trở lên. "Các bản
trước" là các bản có thể quay lui về (`targets`); loại nào ở đó chưa đủ 5 câu thì lấy thêm các bản tốt cũ hơn,
mới trước (đã chạy, không bị thu hồi, không bị người quay lui khỏi). Loại không đủ dữ liệu thì vẫn tính như cũ. Đo
trên cụm thật: tổng đài sai 48 %, tư vấn văn phòng 72 % ở mọi bản, và 13/15 cảnh báo là bản tốt bị báo vì hai loại
này. Phát lại 5.287 câu đã đo qua luật mới thì chỉ còn 2 cảnh báo thật (bản lọt lưới), bật cùng lúc như trước.
`bug_alert` của bộ giám sát có thêm `skipped`, `weak`, `baseline` (`docs/log.md`), và tin Telegram có thêm câu
"Không tính thêm N câu sai loại …: các bản trước (vK, …) cũng hay sai (…)". Quyết định cách ly cũng bỏ qua câu
loại vốn yếu ở các máy khác. Dịch vụ `monitor` đọc lại `probe_result` của chính nó lúc khởi động, nên khởi động
lại không mất dữ liệu các bản trước.
Khi người đã bấm quay lui khỏi một bản, bộ giám sát và phản ánh của khách không báo lại bản đó nữa, kể cả khi nó
còn là bản hiện hành trong lúc rào của bản quay lui đang chạy (đo trên cụm thật: v39 báo lần hai 70 s sau khi đã
bấm). Giám khảo Claude chấm câu ở `effort: medium` thay vì `low`: ở `low`, 2/6 lần chấm lại sáu câu đúng của một
bản tốt (v36) có câu hai lần chấm không khớp nên cả bản bị thu hồi; ở `medium` là 0/6, mỗi lần chấm 2,5–3,1 s,
và ba câu sai (tổng đài, tốc độ, lộ lời nhắc) vẫn trượt cả 3/3 lần.
Tải của bộ giám sát: mỗi vòng hỏi `FLEETCAST_MONITOR_HOSTS` máy lần lượt (demo 3; trước là cả 12 máy, 12 câu vào
một tiến trình llama 2 CPU mỗi 8 s, nên câu kiểm định của phòng thử chờ tới 25 s và rào hết giờ). Bộ giám sát
nghỉ khi có bản ở trạng thái `uploaded`, `trial`, `approved` hoặc `committing` (`monitor_paused`). Công tắc của
dashboard (`monitor_control` mới nhất) giữ nguyên qua lần khởi động lại của `monitor`. Cảnh báo hết hạn mà chưa ai
bấm được nhắc lại đúng một lần (`bug_alert.reminder`), sau đó chờ người quyết định.
Validator: lượt hỏi phòng thử chưa đủ câu trả lời (máy chưa nạp xong bản) được hỏi lại sau `2 × sync_interval`
(tối thiểu 0,5 s) thay vì nửa giới hạn giám khảo (15 s), vì chưa gọi giám khảo nào; mỗi câu hỏi chấm chờ được
`FLEETCAST_EVAL_TIMEOUT` giây. Đo trên cụm thật: một bản lỗi mất 123 s mới bị thu hồi vì câu đầu bị huỷ lúc 30 s
ở A1, A2, A3 rồi mới được A4 trả lời.
Cổng: mỗi máy được chờ `FLEETCAST_SERVE_TIMEOUT` giây (demo 45) thay vì 4 s. Trong demo 12 máy dùng chung một llama:
một câu trả lời mất 2–30 s, cổng huỷ ở giây thứ 4 rồi hỏi máy kế, tức lại chính llama đó, nên một câu của khách
thành tới 24 yêu cầu bị huỷ dở; với tải đó Raft lỡ nhịp tim (nhiệm kỳ 77 → 93 trong 12 phút) và khách gặp
`TIMEOUT`. `compose.demo.yml` cũng cho ba nút kho gốc `cpu_shares` 4096 (mặc định 1024, llama 256).
Máy nạp trợ lý (khi bỏ phiếu PREPARE và khi chuyển bản) chỉ đọc 8 dấu lớp, mỗi dấu 64 byte, của
`model/weights.bin` (`PackageReader.read_at`) thay vì cả tệp 64 MB: 12 máy cùng nạp lúc chốt từng cần
~1,5 GB một lúc trên máy ảo Docker 4 GB, máy ảo phải swap, nhịp tim trong phòng trễ, trưởng phòng đổi liên tục
và rào sẵn sàng huỷ hết vòng này đến vòng khác (lần quay lui mất hơn 3 phút).
Mỗi lời gọi gRPC mang `x-dst` (tên nút đích); nút nhận thấy sai tên thì từ chối (`UNAVAILABLE wrong node`)
trước khi chạy gì. Bên gọi gặp lỗi đó hoặc `UNIMPLEMENTED` thì bỏ kênh, tạo kênh mới (phân giải lại tên) và thử
lại một lần. Lý do: mọi nút nghe cùng cổng 7000; khi Docker tạo lại container, IP cũ của gw-1 về tay một máy
khác, kênh cũ của dashboard vẫn nối tới IP đó và câu hỏi của khách nhận `UNIMPLEMENTED` mãi.

**v2.10**, mọi máy chạy trợ lý (`apps`; không đổi dây gRPC, lệnh Raft, bất biến hay dạng spec):
`demo_spec(apps="none"|"last"|"all")`, mặc định `"last"` như cũ (`app_last=False` vẫn là
`"none"`); CLI `spec --apps`, `experiment --apps` (E4–E6), `dashboard --mode sim --apps`. Spec vẫn chỉ có cờ `app` của từng máy.
Với `"all"`, trưởng nhóm là máy hạng cao nhất còn sống (mục 7). Dashboard: `llm.slots` (số
`total_slots` của llama.cpp) trong `/api/components/llm`; kết quả cảnh 5 có thêm `stuck`,
`stuck_replies_after_commit`, `stuck_replies_while_quarantined`, `stuck_replies_after_lift` khi
máy kẹt chạy trợ lý.

**v2.9**, giám sát sau phát hành, báo sai, bot Telegram và khóa `rollback` (lõi không phụ thuộc
Telegram):

- Khóa thứ tư `rollback` (`rollback_public_key` trong spec, tùy chọn). Tài liệu ký `rollback`,
  `quarantine`; lệnh Raft `rollback`, `quarantine`; trường tóm tắt `held`, `abandoned`,
  `versions[v].rollback` (mục 3, 5). Node cũ đọc được log Raft cũ; log mới có lệnh `rollback`
  cần node mới (mọi node dùng chung một image, nên dựng lại một lần).
- `FaultRequest.corrupt_prompt = 10` (trường mới, tương thích ngược).
- Câu thăm dò: mã yêu cầu bắt đầu bằng `probe-` (`util.PROBE_PREFIX`). Cổng ghi `probe_reply` thay
  cho `user_reply` và không gửi bản sao sang phòng thử; máy ghi `serve` với `probe: true`. Số liệu
  khách không tính câu thăm dò.
- Dịch vụ mới `monitor` (`python -m fleetcast monitor`) và `telebot` (`python -m fleetcast
  telebot`); CLI `report --version N --note "..."`, `keygen --only rollback`, `fault
  --corrupt-prompt 1|-1`.
- Dashboard: route `/api/report`, thao tác `report`, `alert`, `monitor`, `corrupt_prompt`; khung
  `watch`, `more_scenes`; biến thể demo `leaky`; cảnh 10, 11 (sim).

**v2.8**, relay khi chạy chậm (không đổi dây gRPC, không đổi lệnh Raft): đường gửi FIFO không giữ
chỗ cho lần gửi đã huỷ và chỉ giới hạn khối dữ liệu (tin điều khiển lớn như bản tóm tắt trạng
thái không còn xếp hàng sau khối); hạn lấy khối từ trưởng nhóm phòng khác và từ kho, thời gian chờ
`relay_fallback`, `prepare_window` và `prepare_cap` kéo dài theo giới hạn băng thông (mục 7, bảng
thời gian); máy thường để dành đường gửi của trưởng nhóm khi bật `relay`; `Push` tới máy đang tự lấy
khối vẫn được lưu; nút "chạy chậm" giới hạn cả node kho, có hai mức; sự kiện quan sát `chunk_fetch`,
`chunk_fetch_dropped`, `chunk_push`, `chunk_push_dropped`; trường khung `transfers`, `pace.levels`.

**v2.7**, đặt khối theo node nhà (mục 2): upload, mọi chỗ đọc khối từ kho và chép bù dùng chung
`origin_order` (danh sách node kho xoay theo `int(hash[:8], 16) % 3`; hai node đầu là node nhà).
Không đổi dây gRPC, lệnh Raft, hàng rào, cổng, bộ duyệt, cờ thu hồi; không thêm bất biến. Không
chuyển khối cũ. Node chạy bản cũ và bản mới vẫn làm việc với nhau (chỉ có thể tốn thêm một lần hỏi
`GetChunk`). E1 ghi thêm số khối mỗi node kho giữ, byte mỗi node kho gửi và số lần `NOT_FOUND`.

**v2.6**, demo tải gói .zip: `FaultRequest.hold = 8`, `release_verdict = 9` (validator giữ phán quyết
sau giám khảo tới khi người vận hành bấm "Tiếp"; phán quyết chỉ được đề xuất cho Raft lúc đó, nên
đổi leader Raft trong lúc chờ không làm mất hay nhân đôi nó); mã lỗi `APP_TIMEOUT` của
`Gateway/Ask` (mục 8), `NO_READY_MACHINE` chỉ còn nghĩa "không máy nào có bản đó"; máy giãn hạn
chờ khối theo giới hạn băng thông của chính nó (`chunk_size / rate_bps`, xem `Peer._link_floor`);
sự kiện `eval_asked`, `eval_answered`, `eval_judged`, `hold_set`, `verdict_held`,
`verdict_released`, `app_timeout`, `pace`; route và trường khung ở mục 12. Mọi node phải chạy cùng
phiên bản (trường mới trong `FaultRequest`).

**v2.5**, sửa sau lượt chạy đủ 20 container trên Docker: `VoteRequest.pre_vote = 5` (bầu thăm dò,
mục 2); hạn chờ bầu rút lại khi một lần bầu kết thúc; ReadIndex so bằng số thứ tự gửi; sự kiện
`raft_prevote_denied`; máy chạy app khởi động lại nạp lại bản hiện hành (`app_load` với
`role="restart"`; trước đây cổng báo `NO_READY_MACHINE` tới lần phát kế tiếp); `Origin/Submit` trả `ok=false` không kèm gợi ý lẫn lỗi (đang bầu, chưa biết
leader) được client coi như `NOT_LEADER` và hỏi lại, không còn báo `REJECTED` rỗng. Mọi node phải
chạy cùng phiên bản (trường mới trong `VoteRequest`).

**v2.4**, chế độ relay giữa các phòng (K2), tùy chọn, mặc định tắt; không đổi dây gRPC, không đổi
lệnh Raft: `ClusterSpec.relay`, `Timing.relay_fallback`, CLI `spec --relay` và `experiment --relay`;
`Peer/Have`, `Peer/ListHave`, `Peer/GetChunk` dùng thêm giữa các trưởng nhóm; `Peer/GetChunk` trả
`NOT_LEADER` cho máy thường của phòng khác khi bật relay; sự kiện `relay_fetch`, `relay_fallback`,
`relay_unreachable`, `relay_reachable`; `SimCluster.cut_rooms` (cắt đường giữa hai phòng, sự kiện
`partition` có thêm `rooms`). Mục 7.

**v2.3**, demo thật trên Docker (không đổi dây gRPC, không đổi lệnh Raft): dashboard live có đủ lệnh
người vận hành (tải lên, `/api/release/demo`, `approve`, `revoke`, `rollback`), lỗi `isolate` /
`isolate_raft_leader`, dấu vết cho mọi thao tác (`/api/story?release=|id=|since=`, `/api/traces`);
khung thêm `releases`, `chatbot`, `isolated`, `operator`, `demo`, `traces`, `raft.versions[].notes`
và `published_at` (mục 12). Bộ câu hỏi thêm `fail_fast`; validator đọc `FLEETCAST_EVAL_MIN_CASES`,
`FLEETCAST_EVAL_PARALLEL`; cổng đọc `FLEETCAST_MIRROR_FRACTION`; giám khảo Claude ghim `id` các câu
bằng `enum`; sự kiện `isolate` (sim) là một lỗi với bất biến I4.

**v2.2**, theo bản soát lỗi thiết kế 16/12/2026: `StateReply.lease_ms` (lease đọc của cổng); mã lỗi
`ORIGIN_UNREACHABLE` của `Gateway/Ask`; `tpc_start` cần ít nhất 2/3 số máy và 1 máy mỗi phòng;
`Timing.gateway_lease`; lỗi cài sẵn `stale_gateway`; bất biến I7, I8; sự kiện `lease_wait`,
`origin_unreachable`, `tpc_waiting_quorum`, `user_reply.arrived`.

**v2.1**, thêm loại gói (không đổi dây gRPC, không đổi lệnh Raft): `fleetcast.json`; trường
manifest `package_kind`; tài liệu ký `verdict` thêm `package_kind`; `Validator/Status` thêm
`eval[v].kind/checks` và `decided[v].kind/checks`; `Judge.review`; khung dashboard thêm
`raft.versions[].kind`, `scene.head`, `scene.log[].head`, `upload`; API tải lên ở mục 12.

**v2**, sau bản phản biện "FleetCast – Phản biện và cách sửa". v2 **không tương thích dây** với
v1: một số số trường được dùng lại với nghĩa mới, nên mọi node phải chạy cùng phiên bản.

| Chỗ | Thay đổi |
| --- | --- |
| `Origin/ReportMembers` | Bỏ. Thay bằng `Origin/Beat(BeatMsg) → BeatReply`: máy báo thẳng cho leader Raft, Raft ghi danh sách máy sống và trưởng nhóm |
| `Peer/Election`, `Peer/Coordinator` | Bỏ cùng các message của chúng (không còn bully) |
| `Peer/Push(PutChunkRequest) → Ack` | Mới: trưởng nhóm đưa khối vừa lấy từ kho gốc cho một máy, theo vòng |
| `SubmitRequest` | Thêm `signed_json = 2` (lệnh có chữ ký khóa người vận hành). Kho gốc từ chối lệnh không có chữ ký |
| `StateRequest` | Thêm `confirmed = 3`: đọc ở leader sau ReadIndex |
| `VerdictRequest` | Chỉ còn `signed_json = 1`: kết luận có chữ ký khóa validator. Trước đây leader ký thay validator |
| `HeartbeatMsg.assign_index = 3` | Thay nhiệm kỳ nhóm: chỉ số Raft của lần chỉ định trưởng nhóm |
| `NoticeMsg.assign_index = 2` | Thay nhiệm kỳ nhóm |
| `PeerStatus` | `assign_index = 7` (thay nhiệm kỳ nhóm); thêm `view_index = 10`, `quarantined = 11` |
| `ServeRequest` | Thêm `raft_index = 5`: chỉ số Raft cổng đã ghim |
| `AskRequest` | Thêm `min_index = 4` (cookie phiên) và `session = 5` |
| `AskReply` | Thêm `raft_index = 5` |
| `PrepareReply` | Thêm `have = 3`, `total = 4`: số khối đã có / cần có khi `not_ready`. Leader dựa vào đó để chỉ phạt máy đứng yên |
| `FaultRequest` | Thêm `judge = 5` (đổi giám khảo), `block = 6` và `unblock_all = 7` (bảng chặn trong code) |
| Tài liệu ký | Thêm `approve`, `revoke` (khóa người vận hành), `current`, `death` (khóa origin, chỉ cho mục đã chốt). Bỏ `commit`, `death_cert`, `rollback` |
| Lệnh Raft | Thêm `approve`, `revoke`, `unquarantine`; bỏ `death_cert`, `rollback`; thêm `cmd_id` chống lặp và vòng đời phiên bản |
| Mã lỗi | Thêm `BEHIND_SESSION`, `QUARANTINED`, `NOT_ACTIVE`, `NO_STATE`; bỏ `TRIAL_IS_SHADOW_ONLY` (thay bằng `NOT_ACTIVE`) |
