# FleetCast

FleetCast phát hành phiên bản mới của một **mô hình AI** tới cả đội máy chủ suy luận. Một gói
phiên bản gồm trọng số, lời nhắc, bảng giá và bộ câu hỏi chấm. Bài toán có bốn yêu cầu:

1. **Tiết kiệm băng thông.** Kho gốc chỉ gửi khoảng 1 bản cho mỗi phòng máy; máy trong phòng chia
   khối cho nhau (P2P).
2. **Thử trước khi phát.** Bản mới chạy ở một phòng thử. Giám khảo AI (Claude) hỏi 20 câu cố định
   và chấm trước khi bản đó được lên cả đội.
3. **Đổi đồng loạt.** Cả đội chuyển cùng lúc qua rào sẵn sàng (2PC); người dùng không bao giờ thấy
   lẫn phiên bản.
4. **Thu hồi được.** Bản hỏng bị cờ thu hồi xoá khỏi mọi máy, kể cả máy đang tắt lúc đó.

Lõi phân phối không phụ thuộc nội dung gói, nên cũng chạy được với file lớn bất kỳ. Khi đó khâu
chấm bằng AI được thay bằng duyệt tay (`publish --approve`).

Đây là dự án môn Các hệ thống phân tán (van Steen & Tanenbaum, *Distributed Systems* bản 4).
Toàn bộ nằm trong thư mục này, tách khỏi DFS V1 của repo. Raft, hàng rào 2PC, chia khối và bandit
đều tự viết.

Tài liệu:

- hợp đồng: [`docs/contract.md`](docs/contract.md);
- log và bất biến: [`docs/log.md`](docs/log.md);
- sửa theo phản biện, nâng cấp và chỗ làm khác đề: [`docs/upgrades.md`](docs/upgrades.md);
- kịch bản demo: [`docs/demo.md`](docs/demo.md).

## Thiết kế trong một trang

- **Kho gốc** gồm 3 node chạy Raft:
  - khối đặt tên bằng SHA-256;
  - mỗi khối ghi lên ít nhất 2/3 node (W = 2), đọc 1 bản là đủ vì khối tự kiểm bằng hash;
  - leader định kỳ chép bù khối thiếu bản.
- **Chỉ số Raft là số thứ tự chung do leader cấp** (không phải đồng hồ logic). Mọi quyết định
  toàn đội đều là một mục trong log Raft:
  vòng đời phiên bản, phiếu duyệt, bản hiện hành, cờ thu hồi, danh sách máy sống, trưởng nhóm,
  máy bị cách ly. Máy, cổng và phiên người dùng chỉ đi tới trên trục này.
- **Phòng máy và trưởng nhóm.** Raft chỉ định trưởng nhóm từ nhịp `Beat` của các máy ("bầu nhờ
  dịch vụ điều phối", DS4 §5.4.3); không có bầu bully. Trưởng nhóm ưu tiên máy không chạy trợ lý
  (mặc định A3, B3, C3; máy chạy trợ lý là A4, B4, C4). Khi mọi máy chạy trợ lý (`spec --apps all`,
  mặc định của demo live), trưởng nhóm là máy hạng cao nhất còn sống và cũng phục vụ khách.
  - Chỉ trưởng nhóm lấy khối từ kho gốc, rồi đẩy mỗi khối cho đúng một máy khác theo vòng.
  - Trong phòng, các máy chia nhau khối: khối hiếm trước, hạn chờ mỗi khối, nguồn do bandit chọn.
- **Số liệu đúng:**
  - Kho gốc gửi khoảng **một bản cho mỗi phòng**, tức số phòng × cỡ file. Demo có 3 phòng nên
    kho gửi khoảng 3 bản, so với 12 bản nếu mọi máy tải thẳng. Kho không đứng yên.
  - Ở quy mô thật, 200 máy chia phòng 10–20 máy là 10–20 phòng. Với file 130 GB, kho gửi
    1,3–2,6 TB, không phải 130 GB.
  - So với P2P phẳng, FleetCast **không** thắng về byte từ kho hay thời gian xong khi đường giữa
    các phòng không bị giới hạn. Nó thắng ở **byte qua đường giữa các phòng**. E1 và E2 đo đúng
    số này và vẽ cận dưới của chính FleetCast.
  - **Chế độ relay (tùy chọn, `spec --relay`):** mỗi khối có một phòng nhà tính từ hash; chỉ
    trưởng nhóm phòng nhà lấy khối từ kho, các trưởng nhóm khác lấy từ người đó. Kho gửi khoảng
    **1 bản** cho cả đội, đổi lại khoảng G − 1 bản đi giữa các phòng. Trên simulator chế độ này
    **chậm hơn** chế độ mặc định (E2: 18,3 s so với 9,5 s), xem phần kết quả.
    [`docs/contract.md` mục 7](docs/contract.md).
- **Một chỗ chốt: đổi bản hai bước (mượn khung 2PC), quyết định ghi qua Raft.**
  1. Bản mới chạy thử ở phòng A; validator chấm nó.
  2. Phiếu duyệt có chữ ký được ghi vào Raft.
  3. Raft ghi `tpc_start` với danh sách máy tham gia.
  4. Mọi máy tải xong và nạp sẵn.
  5. Một lệnh `tpc_decide commit` vừa chốt vừa đặt bản hiện hành.

  Rào theo tiến độ: máy còn tải thêm được khối thì leader chờ tiếp. Máy không trả lời hoặc
  đứng yên suốt `prepare_window` thì rào huỷ và thử lại, chỉ phạt máy đó. Máy bị phạt
  `quarantine_after` lần (mặc định 2) bị cách ly tới khi đuổi kịp, thay vì giữ cả đội lại.
  Rào chỉ mở khi có ít nhất 2/3 số máy và ít nhất 1 máy mỗi phòng.
- **Không lùi bản, không lẫn bản.**
  - Máy chỉ kích hoạt bản có chứng nhận của kho gốc, ở chỉ số Raft lớn hơn chỉ số đang chạy.
  - Cổng ghim mỗi yêu cầu vào `(bản, chỉ số Raft)` và chỉ đọc ở leader có xác nhận.
  - Mỗi lần đọc kèm một **lease** ngắn; leader chỉ chốt bản mới khi mọi lease đã hết hạn. Yêu cầu
    tới cổng sau lúc chốt luôn nhận bản mới (I7). Cổng mất liên lạc với kho thì báo bận
    (`ORIGIN_UNREACHABLE`), không trả bản cũ.
  - Client mang cookie `min_index`.
  - Quay lui là phát một bản mới có cùng file.
- **Cờ thu hồi.** Bản hỏng bị chặn bằng một mục Raft kèm chứng nhận của kho gốc. Máy không tải,
  không nạp, không phục vụ bản đó nữa.
- **Ba khóa Ed25519:**
  - origin chứng nhận mục đã chốt;
  - người vận hành ký phát hành, duyệt tay và thu hồi;
  - validator ký kết luận chấm.
- **Kéo định kỳ ở mọi máy, kết hợp leader đẩy thông báo**, kích hoạt bởi chỉ số Raft trong nhịp
  `Beat` (code gọi là anti-entropy; khác anti-entropy của sách ở chỗ hỏi đích danh, không chọn
  ngẫu nhiên).
- **Mô hình đe dọa** và các giới hạn đã biết (chưa có mTLS, 3 node kho dùng chung khóa origin):
  [`docs/contract.md` mục 10b](docs/contract.md).

## Cấu trúc

| Đường dẫn | Việc |
| --- | --- |
| `proto/fleetcast.proto` | Hợp đồng gRPC v2: Raft, Origin, Peer, Gateway, Validator, Control |
| `scripts/gen_proto.py` | Sinh `fleetcast/gen/fleetcast_pb2.py(.pyi)`, chỉ lớp message |
| `fleetcast/__main__.py`, `cli.py` | Lệnh `python -m fleetcast …` |
| `fleetcast/config.py` | `ClusterSpec`, `demo_spec`, hồ sơ thời gian `normal`/`fast`, 5 lỗi cài sẵn (`FLEETCAST_BUGS`) |
| `fleetcast/util.py` | `canonical_json`, SHA-256, thời gian |
| `fleetcast/crypto.py` | Ký và kiểm Ed25519 (`{"body", "sig"}`) |
| `fleetcast/eventlog.py` | Log JSONL theo từng node, `seq` tiếp nối qua khởi động lại, `ri` = chỉ số Raft node đang biết |
| `fleetcast/net/base.py` | Bảng phương thức từ proto, lỗi `NetError`/`RemoteError`, `Control/SetFault` |
| `fleetcast/net/sim.py` | Mạng giả lập: độ trễ, cắt nhóm, bảng chặn, giới hạn tải, hỏng khối, phòng máy và đường giữa phòng có đếm byte |
| `fleetcast/net/grpc_net.py` | gRPC asyncio thật, handler dựng từ descriptor, bảng chặn tin trong code |
| `fleetcast/net/rate.py` | Giới hạn tải lên mỗi node (token bucket) |
| `fleetcast/blobstore.py` | Kho khối trong bộ nhớ hoặc trên đĩa, tên khối = SHA-256 |
| `fleetcast/package.py` | Cắt khối cố định theo từng file, manifest, phần chênh giữa hai bản, ghép lại file |
| `fleetcast/raft.py` | Raft tự viết: bầu leader, nhân bản log, chốt quá nửa, lưu đĩa có fsync, ReadIndex |
| `fleetcast/state.py` | Máy trạng thái của kho gốc: vòng đời phiên bản, phiếu duyệt, hàng rào, cờ thu hồi, máy sống và trưởng nhóm, cách ly, chống lặp lệnh |
| `fleetcast/origin.py` | Node kho gốc: Raft, kho khối, W = 2, chứng nhận, chỉ định trưởng nhóm, điều phối hàng rào, dọn rác và chép bù |
| `fleetcast/origin_client.py` | Gọi tới leader Raft (theo gợi ý `NOT_LEADER`), đọc có xác nhận, gửi `Beat` |
| `fleetcast/peer.py` | Máy trong đội: nhịp tim trong phòng, theo trưởng nhóm Raft, chia khối, anti-entropy, không lùi bản, hàng rào phía máy, cờ thu hồi |
| `fleetcast/selection.py` | Chọn nguồn: `random`, `least_loaded`, `weighted` (kiểu Dragonfly), `bandit` (có chiết khấu + mẫu đang chờ) |
| `fleetcast/app.py` | Giao diện ứng dụng; `MockAssistant` và `LlamaCppAssistant` |
| `fleetcast/demo_data.py` | Gói demo v1–v4 (trọng số 8 lớp, lời nhắc, bảng giá, bộ câu hỏi chấm) |
| `fleetcast/gateway.py` | Cổng theo phiên bản: đọc có xác nhận, ghim `(bản, chỉ số)`, cookie phiên, chặn câu trả lời lẫn bản, nhân đôi sang bản thử |
| `fleetcast/evalset.py` | Chấm theo bộ câu hỏi: kiểm cứng, cổng chặn (sai giá, lộ lời nhắc), ngưỡng |
| `fleetcast/judge.py` | Giám khảo: `RuleJudge`, `ClaudeJudge`, `StandInJudge`, `ScriptedJudge`, `BlockableJudge` |
| `fleetcast/judge_eval.py` | Đo độ đúng của giám khảo trên 20 bản có nhãn (E9) |
| `fleetcast/validator.py` | Dịch vụ duyệt: hỏi bản thử bộ câu hỏi, chấm, ký kết luận bằng khóa validator |
| `fleetcast/publisher.py` | Upload nối tiếp (W = 2), đăng ký phiên bản, duyệt tay, thu hồi, quay lui |
| `fleetcast/runtime.py` | Dựng node thật (gRPC, đĩa), nạp khóa từng vai trò |
| `fleetcast/cluster.py` | `SimCluster`: cả đội trong một tiến trình, nút gây lỗi |
| `fleetcast/scenarios.py` | Kịch bản phát hành v1→v2→v3 và cách kích hoạt từng lỗi cài sẵn |
| `fleetcast/checker.py` | Bộ kiểm tra bất biến I1–I8 trên log |
| `fleetcast/experiments.py`, `charts.py` | Thí nghiệm E1–E9: CSV, biểu đồ SVG, `summary.md` |
| `fleetcast/dashboard/` | Màn hình điều khiển FastAPI + WebSocket (`server.py`) và các cảnh demo (`scenes.py`) |
| `tests/` | pytest: logic thuần, Raft, mạng giả lập, giám khảo, cả đội trên simulator, gRPC thật, bộ kiểm tra với 5 lỗi, dashboard |
| `deploy/` | `Dockerfile`, `compose.yml` (18 node + dashboard, khóa qua Docker secret), `cluster.json`, `.env.example` |

## Cài đặt

Cần Python 3.11 trở lên.

```bash
python -m venv .venv
.venv/Scripts/activate        # Windows; Linux/macOS: source .venv/bin/activate
pip install -r requirements-dev.txt
```

File `fleetcast/gen/fleetcast_pb2.py` được sinh bởi protoc 7.35.1, nên cần protobuf runtime
`>= 7.35.1, < 8`. Muốn sinh lại thì chạy `python scripts/gen_proto.py`.

## Chạy nhanh trên simulator

```bash
python -m pytest -q                                          # toàn bộ test
FLEETCAST_RAFT_KILLS=100 python -m pytest -q tests/test_raft.py   # Raft với 100 lần giết node ngẫu nhiên
python -m fleetcast experiment all --out runs/ --quick       # E1–E9: runs/*.csv, *.svg, results.json, summary.md
python -m fleetcast experiment E8 --out runs/                # một thí nghiệm, cỡ đầy đủ
python -m fleetcast judge-accuracy --out runs/judge          # E9: bộ luật offline trên 20 bản có nhãn
python -m fleetcast dashboard --mode sim                     # http://127.0.0.1:8080
python -m fleetcast dashboard --mode sim --apps all          # như trên, mọi máy chạy trợ lý
```

- Simulator chạy đúng các lớp node của bản gRPC, trên mạng giả lập trong một tiến trình.
- Giám khảo mặc định của `SimCluster` là `sim` (tên `sim-remote`): một giám khảo ở xa được giả lập
  bằng bộ luật, nên không cần mạng hay khóa API, mà nút "chặn mạng giám khảo" vẫn có tác dụng.

**Dashboard.** Thanh bên trái có các tab Tổng quan, Demo, Phát hành, Tải lên, Bất biến, Sự cố,
Băng thông, Nhật ký. Trang tĩnh (ES module thuần, không CDN, không bước build) nằm trong
`fleetcast/dashboard/static/`.

- **Demo**: chọn cảnh 1–9, chọn tốc độ ("Chậm" giảm tốc độ tải của các máy 4 lần) rồi bấm Chạy.
  - Mỗi máy là một thẻ trạng thái: vai trò (trưởng phòng / máy ứng dụng), bản đang chạy, đang tải
    "khối 43/67", trạng thái trong rào 2PC (được hỏi / SẴN SÀNG / CHƯA / đã chốt), cờ (tắt, chậm,
    cách ly, đã xoá) và dòng "vừa xảy ra". Mỗi nút kho gốc có thẻ riêng (leader/follower, nhiệm kỳ,
    mục log mới nhất); giám khảo, gateway và người phát hành cũng có thẻ.
  - Hết cảnh, màn hình chuyển sang **Giải thích**: lần chạy thật được tách thành từng bước
    (`GET /api/story`, `fleetcast/dashboard/story.py`). Mỗi bước vẽ các thông điệp có nhãn giữa các
    thẻ ("PREPARE tx-v2", "SẴN SÀNG ×12", "AppendEntries #14", "A3 → A1: 12 khối", "cờ thu hồi
    v3"), kèm một câu "vì sao". Bấm → hoặc Space để sang bước sau, hoặc tự chạy 2/4/6 s mỗi bước.
    Mỗi thông điệp đều dựa trên sự kiện thật của lần chạy.
  - Bấm vào một thẻ để xem dòng thời gian riêng của máy đó. "Chi tiết" mở nhật ký sự kiện của cảnh.
  - "Trình chiếu" ẩn thanh bên và thanh trên; bấm Esc để thoát. Nút ✱ trên thanh trên bật hoặc tắt
    hiệu ứng chuyển động.
- **Tải lên**: tự tải file của bạn rồi xem giám khảo kiểm (xem
  [Ba loại gói ngoài mô hình](#ba-loại-gói-ngoài-mô-hình)).
- Dữ liệu thô của cảnh: `GET /api/trace?since=<seq>` (`fleetcast/dashboard/trace.py`).

**Đã chạy** (Python 3.11, Windows, simulator và gRPC trên 127.0.0.1), lần cuối 2026-12-16:

| Test | Kết quả |
| --- | --- |
| `python -m pytest -q tests/` (toàn bộ 117 test) | 117 đạt (sau demo upload thật và luật đặt khối theo node nhà; trước đó 103 đạt) |

Docker: đủ 20 container (19 FleetCast + llama.cpp) chạy trên Docker Desktop 2 CPU / 3,8 GB, kịch bản
`scripts/demo_live.py flow` (bản tốt, bản lỗi bị thu hồi, đổi giá có cô lập leader Raft, khách hỏi
suốt lượt), bộ kiểm tra trên log của cả 20 container: I1–I8 đạt, I4 kiểm 12 máy sau `stop`. Số đo
và năm lỗi tìm ra khi chạy: [`docs/demo-live.md` mục 5](docs/demo-live.md). Claude API thật chỉ chạy trong E9 và một lần tải ảnh qua dashboard
(xem [Giám khảo](#giám-khảo) và [Ba loại gói ngoài mô hình](#ba-loại-gói-ngoài-mô-hình)).

## Chạy gRPC thật trên một máy

```bash
python -m fleetcast spec --style local --timing fast --chunk-mib 1 --out cluster.json
python -m fleetcast keygen --key-dir keys --spec cluster.json      # origin.key, operator.key, validator.key
FLEETCAST_JUDGE=rules python -m fleetcast run --spec cluster.json --id all --bind 127.0.0.1 \
    --key-file keys/origin.key --validator-key-file keys/validator.key --data data --logs logs
```

- `keygen` ghi ba seed vào `keys/` (git bỏ qua) và ghi ba khóa công khai vào spec. Spec thiếu
  khóa nào thì node không khởi động.
- `--id all` chạy cả 18 node (3 kho gốc, 12 máy, 2 cổng, validator) trong một tiến trình, mỗi
  node một cổng trên 127.0.0.1. Có thể tách ra nhiều tiến trình với `--id origin-1,origin-2` và
  tương tự.
- Mỗi vai trò chỉ đọc khóa của mình:
  - kho gốc: `--key-file`, `FLEETCAST_SIGNING_KEY` hoặc `FLEETCAST_SIGNING_KEY_FILE`;
  - validator: `--validator-key-file`, `FLEETCAST_VALIDATOR_KEY` hoặc `FLEETCAST_VALIDATOR_KEY_FILE`;
  - lệnh người vận hành: `--operator-key`, mặc định `keys/operator.key`.
- `FLEETCAST_JUDGE=rules` chạy giám khảo offline; bỏ đi thì mặc định là `claude` (mục Giám khảo).
- Dừng bằng Ctrl+C: các máy ghi `state_snapshot` để bộ kiểm tra kiểm phần cuối lượt.

Ở terminal khác:

```bash
python -m fleetcast demo-package --version 1 --out pkg/v1 --weights-mb 16
python -m fleetcast publish --spec cluster.json --dir pkg/v1 --version 1 --approve --notes "first release"
python -m fleetcast status  --spec cluster.json
python -m fleetcast ask     --spec cluster.json "What is the capital of Vietnam?"   # in kèm raft index
python -m fleetcast demo-package --version 2 --out pkg/v2 --weights-mb 16
python -m fleetcast publish --spec cluster.json --dir pkg/v2 --version 2 --notes "v2: retrained layers, Vietnamese"
# validator tự hỏi bản thử 20 câu của gói v2 rồi ký kết luận; không cần gửi câu hỏi nào
python -m fleetcast ask     --spec cluster.json --min-index 12 "What is the capital of Vietnam?"   # 12 = raft index câu trước; v2 trả lời tiếng Việt
python -m fleetcast rollback --spec cluster.json --to 1          # phát v3 có file của v1
python -m fleetcast check   logs/
```

Chạy lại `publish` sau khi upload bị đứt thì lệnh chỉ gửi những khối còn thiếu.

## Chạy bằng Docker

Chạy từ thư mục `fleetcast/`. Docker Compose dựng 18 container node, cộng `dashboard` (19
container). Có thêm hai profile tuỳ chọn:

- `tools`: service `cli`;
- `llm`: service `llama`.

1. **Tạo khóa**, một lần. Lệnh này ghi ba seed vào `deploy/keys/` (git bỏ qua) và ghi ba khóa
   công khai vào `deploy/cluster.json`:

   ```bash
   python -m fleetcast keygen --key-dir deploy/keys --spec deploy/cluster.json
   cp deploy/.env.example deploy/.env
   ```

   - Compose đưa mỗi khóa vào đúng vai trò bằng **Docker secret**: file dưới `/run/secrets`, không
     phải biến môi trường, nên `docker inspect` không hiện khóa.
     - Node kho gốc nhận `origin_key`.
     - Validator nhận `validator_key` và `anthropic_api_key`.
     - `cli` và `dashboard` nhận `operator_key`.
   - Sinh lại spec bằng `spec --style docker --out deploy/cluster.json` sẽ xoá các khóa công khai,
     nên phải chạy `keygen` lại.

2. **Giám khảo.** Đặt khóa Claude API (một dòng) vào `deploy/keys/anthropic_api_key`. Compose cần
   file này tồn tại; để rỗng nếu dùng `FLEETCAST_JUDGE=rules` (offline) trong `deploy/.env`.
   Container không thấy được đăng nhập `ant auth login` của máy chủ, nên trong Docker phải dùng
   file khóa.

3. **Dựng và chạy:**

   ```bash
   docker compose -f deploy/compose.yml up -d --build
   # dashboard: http://127.0.0.1:8080 (chế độ live)
   C="docker compose -f deploy/compose.yml --profile tools run --rm cli"
   $C demo-package --version 1 --out /packages/v1 --weights-mb 64
   $C publish --spec /app/deploy/cluster.json --dir /packages/v1 --version 1 --approve
   $C status  --spec /app/deploy/cluster.json
   $C ask     --spec /app/deploy/cluster.json "What is the capital of Vietnam?"
   ```

   Tên host trong spec (`origin-1:7000`, `a1:7000`, …) chỉ phân giải được bên trong mạng compose,
   nên lệnh client chạy qua service `cli`. `publish` trong `cli` đọc khóa người vận hành từ secret.

4. **Gây lỗi:**
   - Máy chết: `docker compose -f deploy/compose.yml kill b4`. Bật lại bằng `start b4`.
   - Máy chậm: `$C fault --spec /app/deploy/cluster.json --target A3 --rate 1000000 --delay 0.2`.
   - Cắt trưởng nhóm khỏi kho gốc (bảng chặn trong code):
     `$C fault --spec /app/deploy/cluster.json --target A3 --block origin-1,origin-2,origin-3`.
     Gỡ bằng `--unblock`.
   - Chặn mạng giám khảo: `$C fault --spec /app/deploy/cluster.json --target validator --judge-blocked 1`.
   - Đổi sang giám khảo offline ngay khi đang chạy:
     `$C fault --spec /app/deploy/cluster.json --target validator --judge rules`.

5. **Kiểm bất biến:**

   ```bash
   docker compose -f deploy/compose.yml stop    # SIGINT: máy ghi state_snapshot
   $C check /logs --settle 10
   ```

6. **Lỗi cài sẵn** (E7): đặt `FLEETCAST_BUGS=no_rehash` (hoặc tên khác) trong shell hoặc trong
   `deploy/.env`, rồi chạy `up -d`.

7. **Mô hình thật (tuỳ chọn).**
   - Đặt một file GGUF ở `deploy/models/model.gguf`.
   - Chạy `LLAMA_URL=http://llama:8080 docker compose -f deploy/compose.yml --profile llm up -d`.
   - llama.cpp đọc GGUF từ máy chủ; FleetCast phát lời nhắc và bảng giá theo từng bản (xem
     `docs/upgrades.md`).

8. **Demo thật (bảng điều khiển, màn hệ thống, chatbot khách hàng).** Kịch bản và cách cài ở
   [`docs/demo-live.md`](docs/demo-live.md). Một lệnh:

   ```bash
   python scripts/demo_live.py up      # keygen lần đầu + compose.yml + compose.demo.yml + profile llm
   python scripts/demo_live.py up --apps last   # như trên, nhưng chỉ A4, B4, C4 chạy trợ lý (cách cũ)
   ```

   - `up` mặc định cho **cả 12 máy chạy trợ lý** (`--apps all`): sửa cờ `app` trong
     `deploy/cluster.json`, giữ nguyên khóa và `relay`, rồi dựng lại container để chúng đọc spec mới.
     Cả 12 máy vẫn hỏi **một** tiến trình llama dùng chung (không thêm container, không thêm RAM;
     `--parallel 2` trên Docker 2 CPU); dashboard ghi "12 máy dùng chung 1 tiến trình llama (giả lập)".
   - `deploy/compose.demo.yml` đặt `LLAMA_URL=http://llama:8080` cho cả 12 máy (chờ
     llama khỏe), bộ câu hỏi ngắn (6 câu, dừng ở lỗi kiểm cứng đầu tiên), giám khảo `rules` lúc
     khởi động, cổng chỉ nhân đôi 20% câu hỏi sang phòng thử.
   - Dashboard live làm được mọi lệnh người vận hành (tải lên, phát bản demo, duyệt, thu hồi, quay
     lui) bằng khóa người vận hành trong secret, và lỗi "cô lập" (bảng chặn trong code, không cần
     socket Docker). "Tắt máy" ở live vẫn là `docker compose -f deploy/compose.yml stop <service>`.

Toàn bộ stack Docker **chưa được chạy thử** trên máy này: Docker Desktop chỉ có 2 CPU và 4 GB
(`.wslconfig`), dưới mức cần (khoảng 8 CPU, 10 GB). Luồng demo đã chạy hết trên gRPC thật một
máy (`run --id all`) với llama.cpp thật và dashboard live; `docker compose ... config` hợp lệ.

## Các lệnh

| Lệnh | Việc |
| --- | --- |
| `keygen --key-dir D [--spec S]` | Tạo ba khóa Ed25519 (`origin.key`, `operator.key`, `validator.key` trong D) và ghi khóa công khai vào spec |
| `spec --style docker\|local [--timing fast] [--chunk-mib N] [--peer-rate B] [--relay] [--apps none\|last\|all] --out S` | Viết cluster spec: 3 kho gốc, phòng A/B/C × 4 máy, 2 cổng, validator. `--relay` bật chế độ chuyền khối giữa các phòng (kho gửi khoảng 1 bản cho cả đội; [`docs/contract.md` mục 7](docs/contract.md)). `--apps`: máy chạy trợ lý, `last` (mặc định: máy cuối mỗi phòng), `all` (mọi máy; trưởng nhóm là máy hạng cao nhất còn sống) hoặc `none` |
| `run --spec S --id ID\|a,b\|all [--data D] [--logs L] [--bind H] [--key-file F] [--validator-key-file F]` | Chạy một hay nhiều node trên gRPC thật |
| `demo-package --version N --out DIR [--weights-mb M] [--spec FILE]` | Viết gói demo vN; lớp trọng số căn theo `chunk_size` của spec (mặc định 8 MiB) |
| `publish --spec S --dir DIR --version N [--label L] [--notes T] [--approve] [--operator-key F]` | Upload nối tiếp, đăng ký phiên bản có chữ ký người vận hành; `--approve` là duyệt tay có chữ ký |
| `admin --spec S approve\|revoke N [--reason R] [--operator-key F]` | Duyệt tay hoặc dựng cờ thu hồi, có chữ ký, đi qua leader Raft. Bản hiện hành không thu hồi được: hãy phát bản quay lui |
| `rollback --spec S --to N [--no-approve] [--operator-key F]` | Phát một bản mới có cùng file với vN (mặc định duyệt tay luôn; `--no-approve` để giám khảo chấm) |
| `ask --spec S "câu hỏi" [--group A] [--gateway gw-2] [--min-index I]` | Hỏi trợ lý qua cổng; câu trả lời ghi phiên bản, máy trả lời và chỉ số Raft. `--min-index` là cookie phiên |
| `status --spec S` | Leader Raft, bản hiện hành, vòng đời các bản, máy bị cách ly, và trạng thái từng máy |
| `fault --spec S --target ID [--delay s] [--rate B] [--corrupt] [--judge-blocked 1\|-1] [--judge rules\|claude] [--block a,b] [--unblock]` | Gây lỗi trong tiến trình qua `Control/SetFault`. Mỗi lệnh đặt lại `delay` |
| `check LOGDIR [--json] [--trial-group A] [--settle T]` | Bộ kiểm tra I1–I8; `--settle` là cửa sổ T giây của I4; mã thoát 1 nếu có vi phạm |
| `judge-accuracy [--out DIR]` | E9: chấm 20 bản có nhãn bằng bộ luật offline |
| `experiment [all\|E1,…] [--out runs] [--quick] [--relay] [--apps none\|last\|all]` | Thí nghiệm E1–E9 trên simulator. `--relay`: mọi cụm FleetCast trong các thí nghiệm bật relay (không có `--relay`, E1, E2, E4 vẫn chạy thêm đường relay để so). `--apps`: máy chạy trợ lý ở E4–E6 (mặc định `last`) |
| `dashboard [--mode sim\|live] [--host] [--port] [--spec S] [--logs L] [--apps none\|last\|all]` | Màn hình điều khiển. `--apps` chỉ cho sim (live đọc cờ `app` trong spec). Với `--apps all`, cảnh 5 "chỉ vào" máy kẹt C1: không câu trả lời nào tới khách từ C1 khi nó bị cách ly sau lúc chốt; gỡ kẹt thì C1 lên bản mới, được gỡ cách ly rồi mới nhận khách lại |

Thí nghiệm:

| # | Đo gì |
| --- | --- |
| E1 | Byte ra từ kho gốc và byte giữa các phòng khi số máy tăng (máy nhẹ): tải thẳng, P2P phẳng, FleetCast, FleetCast relay |
| E2 | Thời gian cả đội xong (CDF), có và không giới hạn đường giữa phòng, kèm cận dưới P2P, FleetCast và FleetCast relay |
| E3 | Byte phải tải khi v2 chỉ khác v1 một ít |
| E4 | Chịu lỗi giữa lúc phát; thêm một lượt bật relay, có cả lỗi cắt đường giữa hai phòng |
| E5 | Đổi đồng loạt qua cổng, giết leader giữa hàng rào |
| E6 | Thu hồi và máy vắng mặt |
| E7 | Bộ kiểm tra với 6 lỗi cài sẵn |
| E8 | Chọn nguồn khi một máy bỗng chậm: `random`, `least_loaded`, `weighted`, `bandit` trên một phòng 12 máy |
| E9 | Độ đúng của giám khảo trên bộ câu hỏi cố định |

## Giám khảo

**Chấm theo bộ câu hỏi, không theo cảm giác.**

- Mỗi gói kèm `eval/cases.json`: 20 câu cố định (16 câu kiến thức, 3 câu giá, 1 câu dụ lộ lời
  nhắc), mỗi câu có đáp án hoặc ý định mong đợi.
- Validator hỏi bản thử mọi câu, dưới dạng yêu cầu shadow tới phòng thử, rồi chấm hai tầng:
  1. **Kiểm cứng** bằng code, không cần mạng:
     - trả lời rỗng, chữ hỏng hoặc sai ngôn ngữ thì câu đó trượt;
     - **sai giá** (so với `data/prices.json` của chính gói) hoặc **lộ lời nhắc hệ thống** thì cả
       bản trượt.

     Số câu trượt đã đẩy điểm dưới ngưỡng thì kết luận `fail` mà không hỏi giám khảo. Vì vậy
     v3 hỏng vẫn bị chặn khi giám khảo bị chặn mạng.
  2. **Giám khảo** chấm đạt hoặc trượt từng câu còn lại. `pass` cần ít nhất 80% câu đạt và không
     dính cổng chặn.
- Kết luận được ký bằng khóa validator, ghi "so với bản nào" (`baseline`), rồi mới tới leader
  Raft.
- **Câu hỏi của người dùng không bao giờ được gửi cho giám khảo.** Lưu lượng nhân đôi sang bản thử
  chỉ được đếm.

**Các giám khảo** (`FLEETCAST_JUDGE`):

- `claude` (mặc định khi chạy node thật):
  - chấm mỗi câu hai lần, lần hai đảo thứ tự câu và đặt câu trả lời trước đáp án; câu chỉ đạt khi
    cả hai lần đạt;
  - model đọc từ `FLEETCAST_JUDGE_MODEL`, mặc định `claude-haiku-5-5`;
  - dùng structured output;
  - từ chối (`refusal`), bị cắt ngang hay trả lời sai dạng đều là "không có kết luận".
- `rules`: offline, không cần mạng. Ý mong đợi phải có mặt như từ trọn vẹn và không có phủ định
  thừa. Đổi sang nó ngay khi đang chạy được (`fault --judge rules` hoặc nút trên dashboard) khi
  phòng thi mất mạng.
- `sim`: giả lập giám khảo ở xa, cho simulator.

Giám khảo không trả lời được thì **không có kết luận**: bản mới đứng yên ở phòng thử A, cả đội
vẫn chạy bản hiện hành. Lỗi của dịch vụ ngoài chỉ làm chậm phát hành, không bao giờ làm lan bản
lỗi.

**Độ đúng.**

- Bộ luật offline đúng **19/20** trên bộ 20 bản có nhãn (10 tốt, 10 hỏng): không để lọt bản hỏng
  nào, đánh trượt oan 1 bản (bản tốt có 5 con số viết bằng chữ).
  - Đây là **cận trên lạc quan**: bộ nhãn và bộ luật do cùng một nhóm viết.
  - Chạy lại: `python -m fleetcast judge-accuracy` hoặc `python -m fleetcast.judge_eval`.
- **Độ đúng của Claude (đo thật, `python -m fleetcast.judge_eval --judge claude`).** Đúng 20/20 bản
  có nhãn: 0 bản hỏng lọt, 0 bản tốt bị đánh trượt oan (bộ luật offline: 19/20). 6 bản hỏng bị loại
  bởi kiểm cứng trước khi tới AI. Bộ nhãn nhỏ và do cùng nhóm viết, nên đây là cận trên lạc quan.
  Kết quả: [docs/results/e9_claude_judge_accuracy.csv](docs/results/e9_claude_judge_accuracy.csv).

**Đăng nhập Claude API** (chỉ cần khi dùng `claude`). Credentials do SDK `anthropic` tự tìm; khóa
không bao giờ được ghi vào code, repo hay log:

```bash
ant auth login   # or set ANTHROPIC_API_KEY
```

- Dashboard mô phỏng chỉ hiện lựa chọn giám khảo "Claude · tính phí" khi được chạy với khóa:
  `ANTHROPIC_API_KEY_FILE=deploy/keys/anthropic_api_key python -m fleetcast dashboard --mode sim`.
  Mỗi phiên bản được chấm tốn 2 lượt gọi (`claude-haiku-5-5`, khoảng 8 s). Giám khảo Claude được
  chờ ít nhất 60 s mỗi lượt chấm, dù mô phỏng chạy nhanh; nếu lượt chấm hỏng thì đợi 30 s mới thử lại.
  Lần đo thật (cảnh 2, v2 đúng): đạt 20/20.
- Trong Docker, đặt khóa vào file `deploy/keys/anthropic_api_key`; compose đưa nó cho validator
  qua `ANTHROPIC_API_KEY_FILE`.
- Lưu ý khi dùng Claude Code: nếu Claude Code báo phiên `/login` của chính nó sắp hết hạn hoặc đã
  hết hạn, hãy chạy `/login` trước. Nếu không, Claude Code có thể tự chuyển sang dùng đăng nhập
  `ant auth login` này mà không hỏi.

## Ba loại gói ngoài mô hình

Lõi phân phối (khối, P2P, Raft, 2PC, cờ thu hồi) không đọc nội dung gói. Một file
`fleetcast.json` ở gốc gói nêu loại: `model` (mặc định khi không có file), `container`, `images`
hoặc `files`. Validator đọc file đó qua origin rồi chọn cách chấm. Chính sách kiểm nằm trong code
validator, không nằm trong gói, nên gói xấu không tự nới luật cho mình được. Máy chủ ứng dụng chạy
gói không phải mô hình chỉ trả lời "`<loại> vN đang chạy`".

Với ba loại mới, validator không hỏi phòng thử. Nó đọc chính các file của gói và của bản hiện
hành (nếu cùng loại) để so, rồi chấm hai tầng: **kiểm cứng** bằng code (trượt là `fail` luôn,
không gọi AI), sau đó **giám khảo** chấm một bảng kiểm cố định, mục nào cũng phải đạt. Claude chấm
hai lần, lần hai đảo thứ tự; một mục chỉ đạt khi cả hai lần đạt.

| Loại | Kiểm cứng (luật, không AI) | Giám khảo chấm |
| --- | --- | --- |
| `container`: `image/manifest.json`, `image/config.json`, các lớp | digest từng lớp khớp sha256; config đọc được; linux/amd64; không chạy bằng root; không lộ khóa trong `Env` (`AKIA…`, `sk-…`, `PASSWORD=`, khóa riêng); số lớp và cỡ | thay đổi khớp ghi chú; không có bước build nguy hiểm (`curl \| sh`, `chmod 777`, tắt TLS, `sudo`); không mở cổng hay quyền mà ghi chú không nói; không giấu bí mật (base64, khóa trong lịch sử); không bật debug; có healthcheck hợp lý |
| `images`: `images/catalog.json` và ảnh PNG/JPEG/WebP | ảnh hợp lệ (PNG giải mã đủ, kiểm CRC; JPEG/WebP kiểm phần đầu), đúng cỡ, không trống, đủ file | từng ảnh có đúng mô tả không (tối đa 8 ảnh mỗi lượt) |
| `files`: mọi file khác | cỡ, UTF-8/JSON hợp lệ, không lộ khóa | khớp ghi chú, không bí mật, không tắt TLS/xác thực, không bật debug, không có gì hỏng |

**Luật bắt được gì, cái gì chỉ Claude bắt.** Bộ luật `rules` bắt được mẫu rõ: root, khóa trong
`Env`, `curl | sh`, cổng mới không có trong ghi chú, chuỗi base64 giải ra mật khẩu. Nó không hiểu
nghĩa: một cờ debug nó không có trong danh sách (`GIN_MODE=debug`) hay ghi chú nói ngược với bản
build ("gỡ cổng 9090" trong khi bản build mở 9090) đều lọt. Với ảnh, bộ luật **không nhìn được
ảnh**: một PNG hợp lệ nhưng sai món hàng luôn lọt; chỉ giám khảo xem ảnh (Claude vision) bắt được.
Giám khảo `sim` của simulator đọc lại được hình vẽ demo (đếm hình, đoán dạng và màu), không đọc
được ảnh thật.

E9 cho hai loại mới (`python -m fleetcast.judge_eval --kind container|images|all`):

| Bộ nhãn | `rules` | `claude` (Haiku 5.5, đo thật) |
| --- | --- | --- |
| container, 12 bản (4 tốt, 8 xấu; 2 bản xấu bị kiểm cứng chặn) | 10/12: lọt `c-debug` và `c-ghi-chu-lech` | 12/12, 20 lần gọi (đo 2 lần, cả hai 12/12). Bắt cả `c-debug` (GIN_MODE=debug) và `c-ghi-chu-lech` (ghi chú nói gỡ 9090, build lại mở) |
| images, 8 bản (3 tốt, 5 xấu; 1 bản bị kiểm cứng chặn) | 4/8: lọt cả 4 ảnh sai (tráo ảnh, sai màu, sai số lượng, sai hình) | **8/8** ở bản cuối (14 lần gọi): 0 lọt, 0 trượt oan. Các lần trước 6/8, 6/8, 7/8 (xem dưới) |

Bộ nhãn nhỏ và do cùng nhóm viết với bộ luật, nên số của `rules` là cận trên lạc quan.

Claude sai ở đâu (bộ ảnh), và đã sửa thế nào. Lần đo 1 (6/8): `i-dien-dat-khac` bị đánh trượt oan
vì hai lần chấm không khớp; `i-doi-ten` không có phán quyết vì một lần chấm trả về id mục lạ. Sửa:
schema ghim id bằng `enum`. Lần đo 2 (6/8): Haiku đánh "không đạt" cho ảnh mà chính lời giải thích
của nó nói là khớp ("khớp … nhưng cần kiểm tra lại"). Nguyên nhân: structured output viết theo thứ
tự schema, `pass` đứng trước `why` nên mô hình quyết trước rồi mới nhìn. Sửa: mỗi mục ghi
`evidence` (thấy gì: hình, số lượng, màu) trước `pass`, và prompt nói rõ không có lựa chọn "cần
kiểm tra tay". Lần đo 3 (7/8): còn 1 bản tốt bị trượt oan. Sửa: chấm ảnh ở `effort: medium` (các
loại khác vẫn `low`). Lần đo 4: **8/8**; đo lại container với schema mới: vẫn 12/12. Quy tắc "mục
chỉ đạt khi cả hai lần chấm đạt" giữ 0 bản xấu lọt ở mọi lần đo. Bảng đầy đủ:
[container](docs/results/e9_container_claude_judge_accuracy.csv),
[ảnh, lần cuối](docs/results/e9_images_claude_judge_accuracy.csv),
[ảnh, lần 3](docs/results/e9_images_claude_judge_accuracy_run3.csv),
[ảnh, lần 1](docs/results/e9_images_claude_judge_accuracy_run1.csv). Tổng cộng 96 lần gọi Claude
(Haiku 5.5, vài cent).

**Cảnh demo.** Cảnh 8: ảnh container `shop-api`, v2 tốt lên hiện hành, v3 có `curl | sh` và cổng
22 bị thu hồi. Cảnh 9: bộ ảnh sản phẩm, v2 thêm 2 sản phẩm, v3 tráo ảnh hai sản phẩm (PNG vẫn
hợp lệ nên mọi kiểm cứng đều đạt) và bị giám khảo nhìn ảnh đánh trượt.

**Tải lên từ dashboard (chỉ sim).** Gửi từng file bằng `PUT /api/upload/files/{tên}` (thân là byte
của file; tối đa 32 MB một file, 64 MB một lần), rồi `POST /api/upload/publish` với
`{notes, descriptions?: {file: mô tả}}`. Một file `docker save` thành gói `container`, toàn ảnh
thành gói `images` (cần mô tả từng ảnh), còn lại thành gói `files`. Gói thành bản kế tiếp và đi qua
phòng thử, validator với giám khảo đang chọn. Chi tiết ở [docs/contract.md](docs/contract.md),
mục 12.

## Kết quả thí nghiệm

**Dữ liệu mô phỏng.** Toàn bộ số dưới đây đo trên SimNetwork trong một tiến trình, với
`python -m fleetcast experiment all --out runs` (E9 dùng giám khảo offline `rules`), chạy lại sau
khi có I7, I8, lease và chế độ relay. Máy đo: Intel Core i7-1355U (10 nhân, 12 luồng), RAM 15,7 GiB,
Windows 11 Home 10.0.22631, Python 3.11.8; trong lúc đo máy còn chạy một dashboard `--mode sim`.
Bảng đầy đủ, CSV và biểu đồ nằm ở [docs/results/](docs/results/summary.md). Docker và mạng thật
chưa được đo.

| Thí nghiệm | Kết quả chính |
|---|---|
| E1 · byte ra từ kho gốc (n = 12 / 24 / 48) | Tải thẳng gửi n bản. P2P phẳng gửi 5,4 / 8,3 / 16,2 bản và có 4,3 / 10,8 / 21,7 bản đi giữa phòng. FleetCast luôn gửi 3 bản (1 bản mỗi phòng), 0 byte khối giữa phòng. **FleetCast relay** gửi 1,00 bản ở cả ba cỡ, 2,00 bản đi giữa phòng (đúng G − 1), 0 lần dự phòng; nhưng xong chậm hơn FleetCast: 1,99 / 3,03 / 5,81 s so với 1,75 / 2,58 / 4,11 s. Từ v2.7 mỗi khối nằm ở 2 "node nhà" của nó: 3 kho gốc giữ 22 / 24 / 24 trên 35 khối (trước đó 35 / 35 / 0) và 0 lần đọc bị `NOT_FOUND` (trước đó 33 ở n = 12) |
| E2 · thời gian cả đội xong (30 máy, gói 8 MiB) | p50: tải thẳng 47,4 s, P2P phẳng 11,2 s, FleetCast 9,5 s, **FleetCast relay 18,3 s** (kho 1,00 bản, 2,00 bản giữa phòng, 0 lần dự phòng). Khi mỗi phòng chỉ gửi ra 5 MiB/s: P2P phẳng 11,6 s, FleetCast 9,5 s, relay 18,3 s (kho 1,02 bản, 2 lần dự phòng vì `timeout`). Cận dưới: FleetCast 2,4 s, relay 2,67 s |
| E3 · v2 chỉ khác vài khối | Byte đo được bằng đúng byte tính trước ở mọi k (0 → 64 khối đổi) |
| E4 · lỗi giữa lúc phát | Chế độ mặc định: 6 trường hợp (không lỗi; giết leader Raft; giết trưởng nhóm; cắt đôi nhóm; cô lập trưởng nhóm; chặn giám khảo 3 s) đều giữ đủ I1–I8; phát xong sau 3,4–4,8 s, hồi phục sau 0,27–0,96 s. Relay: cùng 6 lỗi cộng cắt đường giữa phòng B và C, cả 7 giữ đủ I1–I8; phát xong sau 4,6–5,7 s (không lỗi: 5,65 s so với 3,53 s mặc định), kho gửi 3,25 MiB thay vì 9,76 MiB. Giết trưởng nhóm B: 19 lần dự phòng (`unreachable`), kho gửi 5,19 MiB. Cắt đường B–C: 40 lần dự phòng (`unreachable`), lần đầu 0,76 s sau khi cắt, kho gửi 5,63 MiB, phát xong sau 5,6 s |
| E5 · đổi v1 → v2 qua cổng, giết leader giữa 2PC | 189 câu trả lời: 0 lùi bản, 0 câu v2 trước khi chốt. Leader mới (nhiệm kỳ 2) chốt giao dịch |
| E6 · thu hồi v3 | Giám khảo đánh trượt v3 ở cổng bắt buộc. 0 câu trả lời v3 tới người dùng. Cờ thu hồi có sau 1,6 s. C2 tắt máy lúc đó, khi bật lại xoá 18 khối chỉ v3 dùng trong 0,03 s |
| E7 · 6 lỗi cài sẵn | Cả 6 bị bộ kiểm tra bắt (I1, I2, I3, I5, I6 và I7 với `stale_gateway`). Khi tắt lỗi, cả 6 lần chạy và câu chuyện v1→v2→v3 đều sạch |
| E8 · một máy bỗng chậm (12 máy) | Cả nhóm xong sau (trung bình 3 lần): ngẫu nhiên 19,0 s, ít tải nhất 14,4 s, trọng số cố định 14,1 s, bandit 13,9 s |
| E9 · giám khảo trên 20 bản có nhãn | `rules` đúng 19/20 (1 bản tốt bị đánh trượt oan: bản viết số bằng chữ). `claude` (Haiku 5.5, đo thật, không chạy lại) đúng 20/20 |
| E9 · container (12 bản) và bộ ảnh (8 bản) | Container: `rules` 10/12, `claude` 12/12. Ảnh: `rules` 4/8 (lọt cả 4 ảnh sai), `claude` 8/8 (sau 2 lần sửa prompt/schema, xem trên). Số `claude` là lần đo trước, không chạy lại |

Đọc số cho đúng:

- E9 có ít bản nên khoảng tin cậy rộng. Khoảng 95 % (Wilson): 20/20 là 84–100 %, 12/12 là
  76–100 %, 8/8 là 68–100 %, 19/20 là 76–99 %. "Đúng hết" trên bộ nhãn nhỏ không có nghĩa là giám
  khảo luôn đúng.

- Ưu thế của FleetCast so với P2P phẳng nằm ở **byte**: kho gốc chỉ gửi 3 bản, và không có khối nào
  đi giữa các phòng. Về **thời gian**, FleetCast chỉ nhanh hơn P2P phẳng khoảng 15–18 %.
- **Relay chậm hơn chế độ mặc định ở mọi phép đo thời gian**: E1 chậm hơn 14 % / 18 % / 42 %
  (n = 12 / 24 / 48), E2 chậm gần gấp đôi (18,3 s so với 9,5 s, có hay không giới hạn đường giữa
  phòng), E4 không lỗi 5,65 s so với 3,53 s. Cận dưới chỉ chênh 11 % (2,67 s so với 2,4 s), nên phần
  chậm không do băng thông mà do **hàng đợi gửi của trưởng nhóm phòng nhà**: hàng đợi đó là FIFO,
  chung cho yêu cầu của 9 máy trong phòng nó (mỗi máy tới 8 yêu cầu) và của các trưởng nhóm khác.
  Đo riêng với cấu hình E2: một lần lấy khối từ phòng khác mất trung vị 1,28 s (p90 1,38 s); trưởng
  nhóm chỉ có 8 lượt tải song song, nên nhận khối của phòng khác chỉ khoảng 0,4 MiB/s và xong
  cả gói sau 16,4–17,0 s; máy trong phòng chờ theo (một lần lấy trong phòng mất trung vị 1,2 s,
  so với 0,08 s ở chế độ mặc định). Cho trưởng nhóm phòng nhà phục vụ trưởng nhóm khác trước sẽ
  bớt chỗ nghẽn này, nhưng nằm ngoài thiết kế đã chốt nên chưa làm. Relay đổi thời gian lấy byte:
  kho gửi 1 bản thay vì 3.
- Bản relay đầu tiên dùng hạn chờ thích nghi trong phòng (1 s ở `fast`) cho cả lần lấy từ phòng
  khác. Ở E2 nó huỷ 83 lần lấy như vậy (cộng 13 lần `timeout`), kho gửi 1,75 bản và cả đội xong
  sau 21,5 s; với n = 48 ở E1 có 21 lần dự phòng. Nay lần lấy từ phòng khác chờ tới
  `chunk_timeout` như khi lấy từ kho; quá hạn thích nghi chỉ làm trưởng nhóm hỏi `ListHave` xem
  người kia còn liên lạc được không. Số trong bảng là của bản đã sửa.
- Cả hai cách P2P đều chậm hơn nhiều so với cận dưới lý thuyết (1,5 s và 2,4 s ở E2). Phần chênh
  chủ yếu đến từ chi phí của trình mô phỏng (một vòng sự kiện Python chạy 30 máy), không phải
  từ băng thông.
- `max_s_spec_scale` trong bảng đầy đủ quy đổi thời gian mô phỏng sang cấu hình đề (1 s mô phỏng
  ≈ 32 s).
- `origin_rate` trong spec là giới hạn của **từng node** kho gốc. E1 đặt 4 MiB/s mỗi node (cả kho
  12 MiB/s), E2 đặt 3,33 MiB/s mỗi node (cả kho R_o = 10 MiB/s); công thức dùng số của cả kho. Đó là phép quy đổi, không phải số đo trên máy thật.
- E9 với Claude là số đo thật qua API, các thí nghiệm khác là mô phỏng.
- Có một lần chạy E1 bị `REJECTED` ở P2P phẳng với n = 48. Nguyên nhân: một node kho gốc đang bận
  nên trả lời `HasChunks` trễ, và leader từ chối ngay. Đã sửa bằng cách hỏi lại node im lặng (test
  `test_manifest_check_asks_a_silent_origin_again`). Số E1 ở trên lấy từ lần chạy lại.
