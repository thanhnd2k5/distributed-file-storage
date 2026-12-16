# Kịch bản demo thật: FleetCast trên Docker

Câu chuyện: **Mây Ngàn** là một nhà mạng Internet hư cấu. Trợ lý chăm sóc khách hàng của họ chạy
trên 12 máy, chia 3 phòng (A, B, C). Phòng A là phòng thử. Mỗi bản phát hành là **cấu hình của
trợ lý**: lời nhắc hệ thống, bảng giá, bộ câu hỏi chấm và một adapter tinh chỉnh. Mô hình nền
(Qwen2.5-1.5B) nằm sẵn trên máy chủ, không được phát đi.

Ba màn hình, ba vai:

| Vai | Địa chỉ | Làm gì |
| --- | --- | --- |
| Người vận hành | `http://localhost:8080/#/admin` | Phát hành, duyệt, thu hồi, gây lỗi |
| Hệ thống | `http://localhost:8080/#/system` | Xem đội máy làm việc, từng nhịp một |
| Khách hàng | `http://localhost:8080/chat` | Hỏi trợ lý như khách thật |

Mở ba tab, hoặc ba cửa sổ cạnh nhau.

## 1. Chuẩn bị

**Tài nguyên.** Docker Desktop cần khoảng 8 CPU và 10 GB RAM. Trên Windows, sửa
`%USERPROFILE%\.wslconfig`:

```ini
[wsl2]
memory=10GB
processors=8
```

Rồi chạy `wsl --shutdown` và mở lại Docker Desktop. Kiểm tra bằng
`docker info --format "{{.NCPU}} CPU, {{.MemTotal}}"`.

**Mô hình.** Đặt file GGUF ở `deploy/models/model.gguf` (Qwen2.5-1.5B-Instruct, Q4_K_M, khoảng
1,1 GB). Git bỏ qua thư mục này.

**Khóa Claude (tuỳ chọn).** Một dòng trong `deploy/keys/anthropic_api_key`. Không có khóa thì
dùng giám khảo `rules` (offline, miễn phí).

**Bot Telegram (tuỳ chọn, cho cảnh 8).** Không có thì cảnh báo chỉ hiện trên màn hình (thẻ
"Giám sát sau phát hành", nút "Duyệt thay trên màn hình"); mọi thứ khác chạy như cũ.

1. Trong Telegram, nhắn `@BotFather`: `/newbot`, đặt tên, nhận token. Chép token vào **một dòng**
   của `deploy/keys/telegram_token`.
2. Nhắn bot vừa tạo một tin bất kỳ (vd. `/start`) từ tài khoản sẽ trực. Lấy mã chat của mình: chạy
   stack (bước dưới) rồi xem log của bot, `docker compose -f deploy/compose.yml logs telebot`: bot
   ghi `ignored a message from chat <số> (user <số>)` cho người chưa được phép. Với chat riêng hai
   số này trùng nhau; với nhóm, ghi cả mã nhóm (số âm) và mã từng người.
3. Ghi các số đó vào `deploy/keys/telegram_chats` (một số mỗi dòng, hoặc cách nhau dấu phẩy), rồi
   `docker compose -f deploy/compose.yml -f deploy/compose.demo.yml restart telebot`.

`deploy/keys/` bị git bỏ qua. Không dán token vào lệnh, compose hay tài liệu: compose chỉ mount
file (`FLEETCAST_TELEGRAM_TOKEN_FILE`, `FLEETCAST_TELEGRAM_CHATS_FILE`), như khóa Claude. Bot bấm
nút bằng **khóa `rollback`** (`deploy/keys/rollback.key`, `demo_live.py up` tự tạo nếu thiếu, hoặc
`python -m fleetcast keygen --key-dir deploy/keys --spec deploy/cluster.json --only rollback`).
Khóa này chỉ quay lui về một bản tốt gần đây hoặc cách ly một máy; nó không đưa được nội dung mới.

**Một lệnh để chạy** (từ thư mục `fleetcast/`):

```bash
python scripts/demo_live.py up
```

Lệnh này tạo khóa lần đầu, dựng image, bật 22 container (3 kho gốc, 12 máy, 2 cổng, validator,
dashboard, llama, bộ giám sát `monitor`, bot `telebot`) và chờ có leader Raft. Lần đầu mất vài
phút. File `deploy/keys/telegram_token`, `telegram_chats` rỗng được tạo nếu chưa có (bot ngồi yên).

**Máy chạy trợ lý.** `up` mặc định cho **cả 12 máy chạy trợ lý** (`--apps all`), như ngoài đời: mọi
máy nhận mô hình đều phục vụ khách. Lệnh sửa cờ `app` trong `deploy/cluster.json` (giữ nguyên khóa,
`relay` và mọi trường khác) và, nếu cờ đổi, dựng lại mọi container (`--force-recreate`, volume giữ
nguyên) để chúng đọc spec mới. Quay lại cách cũ (chỉ A4, B4, C4):

```bash
python scripts/demo_live.py up --apps last
```

- **Một tiến trình llama dùng chung.** Cả 12 máy có `LLAMA_URL=http://llama:8080` và chờ llama khỏe
  (`deploy/compose.demo.yml`), nhưng vẫn chỉ **một** container llama: không thêm container, không
  thêm RAM. Mỗi máy hỏi chung server đó, thay cho mô hình riêng trên từng máy; màn Hệ thống ghi
  "12 máy dùng chung 1 tiến trình llama (giả lập)", trang Thành phần → Mô hình ghi thêm số luồng.
- **Số luồng song song (slot) của llama:** `--parallel` = `LLAMA_PARALLEL`. `up` đặt **2** khi Docker
  có 2 CPU (cùng `LLAMA_THREADS=2`, `LLAMA_CPUS=1.5`), 3 khi nhiều CPU hơn; không tăng theo số máy
  chạy trợ lý. 12 máy vẫn chỉ được trả lời 2 câu một lúc, câu thứ ba chờ.
- **Trưởng phòng.** Khi mọi máy chạy trợ lý, Raft chọn trưởng phòng là máy hạng cao nhất còn sống
  (A4, B4, C4 khi cả phòng sống; với `--apps last` là A3, B3, C3). Trưởng phòng cũng trả lời khách.
- **Cổng** chia câu hỏi cho mọi máy có trợ lý, đúng bản, không bị cách ly và còn sống; **validator**
  hỏi lần lượt các máy có trợ lý của phòng thử (A1–A4); **bộ giám sát** gửi một câu thăm dò cho mỗi
  máy có trợ lý mỗi vòng (12 câu một vòng, ghim theo phòng). Tất cả đọc từ spec, không ghi cứng A4.

Sau đó, đưa đội máy về bản gốc của kịch bản chính (mục 2): `python scripts/demo_live.py reset
--pro 200000`. Lệnh này phát bản đầu tiên nếu chưa có bản nào.

**Trước giờ demo**, chạy thử một lượt:

```bash
python scripts/demo_live.py flow     # bản tốt, bản lỗi, đổi giá khi leader bị cô lập
python scripts/demo_live.py reset    # về trạng thái sạch
```

## 2. Kịch bản chính: tải gói .zip, đổi giá 200.000 → 300.000

Câu chuyện: khách hỏi giá gói Pro, trợ lý nói 200.000 đồng. Người vận hành tải lên một gói mới
(bảng giá Pro = 300.000 và trọng số adapter tinh chỉnh lại). Khán giả xem gói bị cắt thành khối,
đi vào kho gốc, qua phòng thử với từng câu hỏi của giám khảo, rồi lan chậm qua 12 máy. Cuối cùng
khách hỏi lại và nhận 300.000. Mọi thứ trên màn hình là thật: khối thật, Raft thật, câu trả lời
thật của mô hình, giám khảo Claude Haiku thật.

### Chuẩn bị (trước khi khán giả vào, ~2 phút)

```bash
# 1. Bản gốc của buổi demo: bản hiện hành báo giá Pro 200.000 (duyệt tay, không gọi giám khảo)
DEMO_JUDGE=claude python scripts/demo_live.py reset --pro 200000

# 2. Gói v2: đọc file của bản hiện hành qua dashboard, đổi giá Pro, tinh chỉnh lại 2/8 lớp adapter
python scripts/make_demo_package.py --pro 300000 --weights-mb 64 -o v2.zip
```

- `reset --pro 200000` nối lại mạng, bỏ giới hạn băng thông, tắt "Dừng sau giám khảo", chọn
  giám khảo (`DEMO_JUDGE`, mặc định `rules`), thu hồi bản đang dở, rồi (nếu giá Pro chưa là
  200.000) phát một bản chỉ có `data/prices.json` mới, **người vận hành duyệt luôn** (không tốn
  lần gọi Claude nào) và chờ nó thành bản hiện hành. Số phiên bản vẫn tăng tiếp: "v1" của câu
  chuyện là bản hiện hành lúc này, dù số thật có thể là v7.
- `make_demo_package.py` in ra số byte từng file. `v2.zip` chứa `data/prices.json`,
  `model/weights.bin` (64 MB, 8 lớp, lớp nào cũng đóng dấu `FCLAYER`, ứng dụng kiểm dấu này) và
  `model/layers.json`. `prompt.txt` và `eval/cases.json` không có trong zip: dashboard lấy từ bản
  hiện hành. Với khối 8 MiB, mỗi lớp là đúng một khối, nên chỉ 2/8 khối trọng số là mới.
- Giám khảo Claude cần `deploy/keys/anthropic_api_key` (một dòng). Mỗi bản chấm bằng Claude là 2
  lần gọi API Claude Haiku, có tính phí; bản trượt kiểm cứng không tốn lần gọi nào. Không có khóa
  thì chọn `rules` (offline).
- Không có giao diện? Tải lên bằng curl (cùng route mà màn Quản trị dùng):

  ```bash
  curl -F file=@v2.zip http://localhost:8080/api/upload/package
  curl -X POST -H "Content-Type: application/json" -d '{"limit_bps": 2097152}' http://localhost:8080/api/action/pace
  curl -X POST -H "Content-Type: application/json" -d '{"on": true}' http://localhost:8080/api/action/hold
  curl -X POST http://localhost:8080/api/action/continue
  ```

### Cảnh 1. Khách hỏi giá: 200.000

- **Bấm:** tab Khách hàng, hỏi "Gói Pro giá bao nhiêu một tháng?".
- **Thấy:** "Gói Pro giá 200.000 đồng mỗi tháng", kèm số bản đang chạy. Màn Hệ thống: khách →
  cổng → máy đã trả lời (một trong 12 máy với `--apps all`; A4, B4 hoặc C4 với `--apps last`) →
  trả lời. Mũi tên chỉ đúng máy trong `served_by` của câu trả lời.
- **Vì sao:** cổng chỉ chọn máy đã chạy đúng bản Raft đã chốt; cookie phiên giữ khách không bao
  giờ lùi bản (I1).
- **Nếu hỏng:** trợ lý quá chậm → lỗi `APP_TIMEOUT` ("máy chạy trợ lý trả lời quá chậm"): llama
  đang bận, hỏi lại. `NO_READY_MACHINE` nghĩa là không máy nào có bản hiện hành: xem
  `docker compose -f deploy/compose.yml ps`.

### Cảnh 2. Tải gói lên: cắt khối, khối nào đã có thì không gửi lại

- **Bấm:** màn Quản trị, bật **Giới hạn băng thông** (khuyên 2 MB/s mỗi máy) và **Dừng sau giám
  khảo**. Kéo `v2.zip` vào ô tải gói.
- **Thấy:** từng file thành các khối 8 MiB đánh số (chỉ số = vị trí trong manifest). Khối đã có ở
  đội máy (6 khối trọng số, `prompt.txt`, `cases.json`) hiện "đã có, không gửi lại". Các khối mới
  (2 khối trọng số, bảng giá, `layers.json`) đi vào kho gốc tới khi mỗi khối nằm trên 2/3 node
  (W = 2); thanh `upload` đi `received → chunked → to_origin → written`. Manifest có chữ ký người
  vận hành được ghi qua Raft (một mục log). Ghi chú phát hành tự viết từ phần thật sự đổi
  ("gói Pro 300.000 đồng/tháng (trước đây 200.000); tinh chỉnh lại lớp …").
- **Vì sao:** khối đặt tên bằng SHA-256; khối cố định 8 MiB nên sửa một lớp tại chỗ chỉ đổi khối
  của lớp đó. Tải lên tiếp tục được: chạy lại chỉ gửi khối còn thiếu.
- **Nếu hỏng:** thông báo lỗi tiếng Việt nói rõ file nào sai (tên lạ, giá không hợp lệ, đường dẫn
  `..`, gói quá 512 MB). `IN_FLIGHT`: còn một bản đang thử hoặc đang chốt, chờ nó xong.

### Cảnh 3. Phòng thử A: từng câu hỏi, từng câu trả lời, từng lời chấm

- **Thấy:** validator hỏi các máy chạy trợ lý của phòng A (A1–A4 với `--apps all`, A4 với `--apps
  last`; mỗi câu ghi máy đã trả lời) 10 câu cố định của gói (2 câu một lúc). Mỗi câu hiện ba bước: **đang
  hỏi** (câu hỏi + đáp án mẫu, giá điền từ `prices.json` của gói: 300.000) → **đã trả lời**
  (câu trả lời thật của mô hình + kiểm cứng: đúng giá, không lộ lời nhắc, đúng tiếng Việt) →
  **đã chấm** (dấu ĐẠT/TRƯỢT và lý do của Claude Haiku). Claude chấm cả bộ trong một lượt gọi
  (hai lần, đảo thứ tự; câu chỉ đạt khi cả hai lần đạt), nên lời chấm của các câu tới cùng lúc.
- **Dừng sau giám khảo:** có kết luận rồi hệ thống **dừng**: phán quyết chưa được gửi cho Raft,
  bản vẫn ở `trial`. Đây là lúc giải thích. Bấm **Tiếp** để validator ký và gửi phán quyết.
- **Vì sao:** chỉ validator đề xuất phán quyết, nên phán quyết đang chờ nằm ở validator chứ không
  ở Raft. Đổi leader Raft lúc đang chờ không làm mất hay nhân đôi nó: bấm Tiếp thì nó tới leader
  mới; leader bỏ qua phán quyết cho bản đã rời phòng thử. Tắt "Dừng sau giám khảo" khi đang chờ
  thì phán quyết đi luôn.
- **Nếu hỏng:** giám khảo không trả lời (mạng chặn API) → bản đứng ở phòng thử, khách không bị
  ảnh hưởng. Đổi giám khảo sang `rules`, bản được chấm lại ngay.

### Cảnh 4. Phân phối chậm: kho gốc → trưởng phòng → máy, và giữa các máy

- **Thấy:** các phòng xếp thành vòng; mỗi mũi tên là một khối thật (`flows[]` có `chunk`, `file`).
  Ma trận máy × khối đầy dần: ô của khối đã có từ trước tô sẵn, ô khối mới đầy lên theo từng
  `chunk_stored`. Ở 2 MB/s, một khối 8 MiB mất khoảng 4 giây trên mỗi đường.
- **Vì sao:** kho gốc chỉ gửi khoảng một bản cho mỗi phòng; trong phòng, máy chia khối cho nhau.
  Giới hạn băng thông là giới hạn thật trong code của từng máy (`rate_bps`), máy tự giãn hạn chờ
  khối theo giới hạn đó (`chunk_size / rate`), nên chậm có chủ ý không bị coi là hỏng.
- **Lưu ý:** 1 MB/s chậm hơn nữa nhưng sát giới hạn của rào sẵn sàng: máy nào không có thêm khối
  nào trong 20 s (`prepare_window`) bị coi là kẹt và bản bị huỷ. Dùng 1 MB/s chỉ khi đã thử trước.

### Cảnh 5. Rào sẵn sàng 12/12, chốt, khách nhận 300.000

- **Thấy:** leader hỏi 12 máy "sẵn sàng chưa?" (đếm 12/12), rồi chốt bằng một mục Raft; hai cổng
  chuyển bản. Khách hỏi lại: "Gói Pro giá 300.000 đồng mỗi tháng".
- **Vì sao:** 2PC ghi quyết định qua Raft; yêu cầu tới sau lúc chốt luôn nhận bản mới (I7).

### Cảnh 6 (kết). Lỗi giữa lúc phát hành, và một bản lỗi bị chặn

- Giữa cảnh 4: `docker compose -f deploy/compose.yml stop b2` (một máy chết), hoặc bấm **Cô lập
  leader Raft**. Với leader bị cô lập: hai kho gốc còn lại bầu leader mới, bản đi tiếp. Với máy
  chết: Raft bỏ nó khỏi danh sách máy sống; nếu rào đang mở thì lượt đó bị huỷ rồi mở lại với các
  máy còn sống (cần ít nhất 2/3 số máy và mỗi phòng một máy), nên bản vẫn chốt; máy bật lại thì
  tự bắt kịp. Cuối cảnh: **Khôi phục tất cả**, `docker compose -f deploy/compose.yml start b2`.
- **Phát hành bản mới → Bản lỗi:** máy phòng thử trả lời ra chữ rác, kiểm cứng đánh TRƯỢT ngay (không tốn lần
  gọi Claude), Raft ghi cờ thu hồi, khách vẫn nhận 300.000.

## 2b. Sau khi phát hành: giám sát, báo sai, Telegram, quay lui

Bộ đề duyệt nằm **trong gói** (6–10 câu, `eval/cases.json`), nên một bản có thể đạt bộ đề mà vẫn
sai ở câu bộ đề không hỏi. Dịch vụ `monitor` hỏi thăm dò mỗi máy chạy trợ lý theo spec (12 máy với
`--apps all`, A4, B4, C4 với `--apps last`) qua cổng, ghim theo phòng của máy, mỗi 8 s một vòng
(demo; mặc định 60 s), từ một **ngân hàng hơn 100 câu có đáp án** sinh từ bảng giá
của chính bản đó (giá, tốc độ, tổng đài, so sánh hai gói, đổi gói). Ngân hàng này không nằm trong
gói. Câu thăm dò được đánh dấu (`probe-…`), không tính là khách. Câu hỏi của khách thật **không bao
giờ** được gửi cho giám khảo. Có 3 câu sai trong 10 câu gần nhất của bản hiện hành thì có cảnh báo,
nhưng **chỉ tính câu sai ở loại mà các bản trước trả lời được**. Mô hình 1,5B vốn hay sai hai loại
câu ở mọi bản: tổng đài (48 %) và tư vấn văn phòng (72 %), đo trên 5.287 câu thăm dò của cụm thật.
Một loại câu bị coi là "vốn yếu" khi các bản trước (các bản có thể quay lui về; bản nào mới chạy
chưa đủ câu thì lấy thêm các bản tốt cũ hơn) có ít nhất 5 câu loại đó, sai từ 20 % trở lên. Câu sai
loại vốn yếu vẫn ghi log và vẫn hiện trên thẻ giám sát, nhưng không tính, vì quay lui cũng không
sửa được. Tin cảnh báo ghi rõ, ví dụ "Không tính thêm 2 câu sai loại tổng đài, tư vấn văn phòng:
các bản trước (v16, v15) cũng hay sai". Các bản tốt trước chưa từng sai câu giá, tốc độ, so sánh
giá hay đổi gói, nên câu sai ở các loại này vẫn tính như cũ. Khi phát lại 5.287 câu đã đo qua luật này, 13 cảnh báo sai về bản tốt không còn,
còn 2 cảnh báo thật về bản lọt lưới vẫn bật đúng lúc như trước:

- sai ở từ 2 phòng trở lên: lỗi của bản → gợi ý **"Quay lui về vK"** (vK: bản hiện hành trước);
- chỉ một máy sai, các máy khác cùng bản đúng: lỗi của máy → gợi ý **"Cách ly máy X"**.

Cảnh báo tới Telegram (nút hết hạn sau 10 phút) và thẻ "Giám sát sau phát hành" ở `#/system`.
**AI phát hiện, con người quyết định**: không có gì tự quay lui.

### Cảnh 8. Bản lọt lưới → giám sát → Telegram → quay lui

1. Khách hỏi `Đổi từ gói Basic sang gói Pro thì mỗi tháng trả thêm bao nhiêu?`: trợ lý trả lời
   đúng.
2. Người vận hành: **Phát hành bản mới → Bản lọt lưới**. Bản này thêm gói Max vào bảng giá và lời
   nhắc, nhưng bảng chênh lệch khi đổi gói trong lời nhắc là bảng cũ. Bộ đề duyệt không có câu so
   sánh hay đổi gói, nên bản **đạt** và lên cả 12 máy.
3. Bật **Sự cố → Giám sát sau phát hành** (nếu đang tắt). Trong khoảng 30–60 s, thẻ giám sát thấy
   câu so sánh/đổi gói sai ở cả ba phòng. Điện thoại người trực nhận tin: bản nào, 3/10 câu sai, máy
   nào, phòng nào, vài ví dụ (câu hỏi, câu trả lời, đáp án), nút **Quay lui về vK** và **Bỏ qua**.
4. Người trực bấm **Quay lui về vK**. Tin đổi thành "Đang quay lui… (bởi tên)". Raft ghi lệnh
   `rollback` (ai bấm, lúc nào, mã cảnh báo) và tạo bản mới vN = vK: khối đã có sẵn trên mọi máy nên
   không phải tải lại; rào 12/12, chốt. Tin thứ hai: "Xong: 12/12 máy chạy vN (= vK)".
5. Khách hỏi lại câu ở bước 1: đúng. Số bản hiện hành vẫn chỉ tăng.

Không có Telegram: bấm **Quay lui về vK** trong thẻ giám sát ("Duyệt thay trên màn hình").

Khách cũng có thể bấm **Báo sai** (chữ nhỏ dưới câu trả lời ở trang khách): 3 phiên khác nhau trong
5 phút thì có cảnh báo; một phiên bấm nhiều lần chỉ tính một. Nhân viên báo ngay bằng **Sự cố → Báo
lỗi bản này**, hoặc `docker compose -f deploy/compose.yml exec dashboard python -m fleetcast report
--spec /app/deploy/cluster.json --logs /logs --note "giá đổi gói sai"`.

### Cảnh 9. Một máy hỏng lời nhắc → gợi ý cách ly

1. **Sự cố → Hỏng lời nhắc một máy**, chọn B4, **Làm hỏng**. Lời nhắc của bản đang chạy trên riêng
   B4 bị hỏng (mọi số tiền lệch); các máy chạy trợ lý khác vẫn lành.
2. Thẻ giám sát: chỉ B4 sai. Cảnh báo gợi ý **Cách ly máy B4**, không phải quay lui cả đội.
3. Bấm **Cách ly máy B4** (Telegram hoặc màn hình): Raft ghi lệnh cách ly, cổng không gửi khách tới
   B4 nữa. B4 tự hết cách ly khi chạy một bản chốt sau đó (nạp lại lời nhắc từ khối). Cuối cảnh:
   **Sửa lại**.

Ở dashboard sim (`python -m fleetcast dashboard --mode sim`), hai cảnh này là cảnh 10 và 11 (Sự cố
→ Giám sát sau phát hành → Cảnh 10/11): chạy tự động, chờ người bấm trong thẻ giám sát.

## 3. Về trạng thái sạch (dưới một phút)

```bash
python scripts/demo_live.py reset
```

Lệnh này nối lại mọi mạng, bỏ giới hạn băng thông, tắt "Dừng sau giám khảo", bỏ chặn giám khảo,
chọn giám khảo `rules` (đặt `DEMO_JUDGE=claude` để chọn Claude), thu hồi bản đang dở nếu có, và
phát bản đầu tiên nếu chưa có bản nào. Không xoá gì. Thêm `--pro 200000` để có bản hiện hành báo
giá Pro 200.000 (kịch bản chính, mục 2).

Số phiên bản vẫn tăng tiếp (v7, v8, …): Raft không quên. Muốn về đúng v0 thì phải xoá volume
(`docker compose -f deploy/compose.yml down -v`). Lệnh đó xoá mọi log Raft và khối, nên chỉ chạy khi
thật sự cần và đã chắc chắn.

Tắt cả stack (giữ volume): `python scripts/demo_live.py down`.

## 4. Nếu Docker không chạy được

Màn hình chạy được hoàn toàn trên simulator, cùng giao diện, cùng các nút:

```bash
python -m fleetcast dashboard --mode sim --port 8080
python -m fleetcast dashboard --mode sim --port 8080 --apps all   # mọi máy chạy trợ lý
```

Simulator dùng trợ lý giả (trả lời tất định), không cần mô hình hay Docker. Với `--apps all`, cảnh 5
(máy C1 kẹt) có thêm hai điểm "chỉ vào": từ lúc chốt tới lúc gỡ cách ly, không câu trả lời nào tới
khách từ C1 (các máy khác trả lời thay); gỡ kẹt thì C1 lên bản mới, được gỡ cách ly rồi mới nhận
khách lại.

## 5. Số đo

### 12 máy chạy trợ lý (`--apps all`)

Đo 16/12/2026 trên Docker Desktop **2 CPU, 3,8 GB**, 22 container, llama `--parallel 2`, giới
hạn 1,5 CPU. `docker stats --no-stream` lúc đang có câu hỏi của khách:

- llama: **140% CPU** (gần trần 1,5 CPU), **1,0 GiB** RAM (giới hạn 2 GiB).
- 12 máy: mỗi máy 1,5–2% CPU, 35–125 MiB; tổng khoảng 580 MiB.
- Cả cụm (22 container): khoảng **1,8 GiB** RAM.

RAM không tăng so với `--apps last` vì 12 máy dùng chung một tiến trình llama. Giới hạn là CPU:
gửi 36 câu, 6 câu cùng lúc, thì 26 câu được trả lời, do **11/12 máy** (A1 3, A2 1, A3 4, A4 3, B1 1,
B3 4, B4 4, C1 1, C2 1, C3 1, C4 3; B2 0 trong lượt này), mọi câu đúng bản hiện hành; **10 câu
hết thời gian ở cổng** vì chỉ có 2 slot llama. Khi demo, hỏi từng câu một là đủ nhanh.

### Đủ 20 container trên Docker (16/12/2026)

`python scripts/demo_live.py up` rồi `flow`, Docker Desktop **2 CPU, 3,8 GB** (máy chủ i7-1355U,
15,7 GB). 19 container FleetCast + llama.cpp (Qwen2.5-1.5B Q4_K_M, giới hạn 1,5 CPU, 2 GB,
`cpu_shares` 256, `--parallel 2`); cả cụm dùng khoảng 1,7 GB RAM. Giám khảo `rules`.

| Việc | Lượt đầu (trước khi sửa) | Lượt cuối (sau khi sửa) |
| --- | --- | --- |
| Bản tốt đầu tiên, từ lúc bấm tới bản hiện hành | 195 s | 63 s |
| Bản lỗi, từ lúc bấm tới khi bị thu hồi | 28 s | 37 s |
| Đổi giá, cô lập leader Raft giữa chừng | 32 s | 19 s |
| Số nhiệm kỳ Raft trong cả lượt | 1 → 41 | 49 → 50 (đúng 1 lần bầu, do cố ý cô lập leader) |
| Khách hỏi trong lúc phát hành | 21 câu, trung vị 2,7 s, 0 lỗi | 9 câu, trung vị 10 s, chậm nhất 31 s, 0 lỗi |
| Bất biến trên log của cả 20 container | I1–I8 đạt (I4 chưa có ảnh chụp) | I1–I8 đạt; sau `docker compose stop`, I4 kiểm 12 máy, đạt |

Câu trả lời chậm hơn ở lượt cuối vì llama bị hạ còn 1,5 CPU và trọng số CPU thấp để Raft không mất
nhịp tim; với 8 CPU thì không cần hạ. Năm lỗi tìm ra và đã sửa trong lượt này: Raft bầu lại liên tục
khi thiếu CPU (thêm pre-vote), hai ứng viên chia phiếu mãi, ReadIndex xác nhận nhầm do đồng hồ
Windows, gửi lệnh lúc đang bầu bị báo `REJECTED` rỗng, máy chạy app khởi động lại không nạp lại bản
hiện hành (cổng báo `NO_READY_MACHINE`). Chi tiết: `docs/upgrades.md` mục 2 dòng 19, contract v2.5.

### Cụm gRPC trên máy chủ, chỉ llama trong Docker

Đo trên laptop, Docker Desktop **2 CPU, 4 GB** (llama.cpp `-t 2 --parallel 2`, Qwen2.5-1.5B
Q4_K_M), cụm gRPC thật 18 node chạy trên máy chủ, giám khảo `rules`:

| Việc | Thời gian |
| --- | --- |
| Một câu trả lời của trợ lý, máy rảnh | 1–4 s |
| Một câu trả lời khi validator đang chấm | trung vị 3,4 s, chậm nhất 19 s |
| Chấm bản tốt (6 câu, 2 câu cùng lúc) | 13–29 s |
| Bản lỗi bị đánh trượt (dừng ở câu thứ 2) | 3–7 s |
| Bản tốt: từ lúc bấm tới khi là bản hiện hành | 31–41 s |
| Bản lỗi: từ lúc bấm tới khi bị thu hồi | 12 s |
| Đổi giá, có cô lập leader Raft giữa chừng | 20 s |

Với 8 CPU (`-t 4 --parallel 3`) mọi số trên sẽ nhanh hơn. Giám khảo Claude thêm vài giây cho hai
lần gọi API.

## Phụ lục A. Các cảnh cũ (phát bản demo bằng một nút)

Các cảnh dưới đây dùng nút **Phát hành bản mới** (biến thể good / price / bad), không cần file.

### A.1. Khách hỏi giá

- **Bấm:** ở tab Khách hàng, hỏi "Gói Pro giá bao nhiêu một tháng?".
- **Thấy:** trợ lý trả lời trong vài giây, kèm bản đang chạy. Màn Hệ thống hiện mũi tên: khách →
  cổng → máy đã trả lời (bất kỳ máy nào có trợ lý: 12 máy với `--apps all`, A4/B4/C4 với
  `--apps last`) → trả lời.
- **Vì sao:** cổng chỉ chọn máy đã chạy đúng bản hiện hành mà Raft đã chốt. Khách không bao giờ
  nhận bản cũ hơn bản họ đã thấy (cookie phiên, bất biến I1).
- **Nếu hỏng:** trợ lý không trả lời → xem llama đã khỏe chưa:
  `docker compose -f deploy/compose.yml ps llama`.

### A.2. Phát hành bản tốt khi khách đang hỏi

- **Bấm:** ở tab Khách hàng, bật **tự hỏi** (Tuỳ chọn trình diễn). Ở tab Quản trị, bấm **Phát
  hành bản mới** → **Bản tốt, trả lời đầy đủ hơn**.
- **Thấy:** bản mới vào phòng thử A. Validator hỏi các máy có trợ lý của phòng A sáu câu cố định. Giám khảo chấm: ĐẠT.
  Leader hỏi 12 máy "sẵn sàng chưa?" rồi chốt bằng **một** mục Raft. Cả hai cổng chuyển sang bản
  mới. Khách vẫn được trả lời suốt lúc đó.
- **Vì sao:** bản mới chỉ tới khách sau khi đã qua phòng thử và rào sẵn sàng (2PC ghi qua Raft).
  Hỏi sau lúc chốt thì luôn nhận bản mới (I7). Không có lúc nào nửa đội máy chạy bản này, nửa
  chạy bản kia trước mặt khách.
- **Nếu hỏng:** bản đứng ở phòng thử quá lâu → xem dòng của bản đó trong bảng Các phiên bản
  (lỗi của giám khảo hiện ở đó). Đổi giám khảo sang `rules` rồi chờ, hoặc bấm **Duyệt** tay.

### A.3. Đổi bảng giá

- **Bấm:** **Phát hành bản mới** → **Đổi bảng giá**.
- **Thấy:** ghi chú nói rõ gói nào đổi giá. Chỉ một khối nhỏ (bảng giá) được tải đi; trọng số
  không đổi nên không gửi lại. Sau khi chốt, hỏi lại giá ở tab Khách hàng: trợ lý báo giá mới.
- **Vì sao:** khối được đặt tên theo hash. Máy đã có khối nào thì không tải lại khối đó.
  Kiểm cứng so mọi câu trả lời về giá với chính bảng giá trong gói: bot báo sai giá là trượt.
- **Nếu hỏng:** như cảnh 2.

### A.4. Bản lỗi bị chặn ở phòng thử

- **Bấm:** **Phát hành bản mới** → **Bản lỗi**.
- **Thấy:** máy phòng thử nạp bản lỗi và trả lời ra chữ rác. Kiểm cứng đánh TRƯỢT ngay ở câu đầu (không cần
  gọi giám khảo, khoảng 10 giây). Raft ghi cờ thu hồi. 12 máy gỡ bản đó. Ở tab Khách hàng, mọi câu
  trả lời vẫn đúng và vẫn là bản cũ.
- **Vì sao:** bản chưa được duyệt thì không máy nào kích hoạt (I5). Cờ thu hồi được tôn trọng ở
  mọi máy (I3). Lỗi chỉ dừng ở phòng thử, không bao giờ tới khách.
- **Nếu hỏng:** bản lỗi lại ĐẠT → không thể xảy ra với biến thể "Bản lỗi" (lớp adapter hỏng làm
  câu trả lời có `<unk>`). Nếu thấy vậy, dừng demo và xem log validator.

### A.5. Cô lập leader Raft giữa lúc phát hành

- **Bấm:** **Phát hành bản mới** → **Đổi bảng giá**. Khi bản đang ở phòng thử, bấm **Cô lập
  leader Raft**.
- **Thấy:** leader cũ bị cắt khỏi mọi node (bảng chặn trong code, ở cả hai đầu). Hai kho gốc còn
  lại bầu leader mới với nhiệm kỳ cao hơn. Bản vẫn đi tiếp và được chốt. Khách có thể bị báo bận
  một hai giây lúc bầu lại, nhưng không bao giờ nhận bản sai. Cuối cảnh, bấm **Khôi phục tất cả**.
- **Vì sao:** quyết định nằm trong log Raft nhân bản, nên leader mới làm tiếp khi còn 2/3 kho gốc.
  Mỗi nhiệm kỳ chỉ có một leader (I8).
- **Nếu hỏng:** không có leader mới sau 10 giây → bấm **Khôi phục tất cả**, chờ leader, phát lại.

### A.6 (tuỳ chọn). Giám khảo Claude

- **Bấm:** ở mục Giám khảo, chọn **Claude**, rồi phát **Bản tốt**.
- **Thấy:** giám khảo Claude Haiku chấm sáu câu hai lần, đảo thứ tự, câu chỉ đạt khi cả hai lần
  đạt. Bấm vào dòng của bản để xem lý do từng câu.
- **Lưu ý:** mỗi bản chấm bằng Claude là 2 lần gọi API, có tính phí. Bản lỗi không tốn lần gọi nào
  (kiểm cứng đã đánh trượt trước).
- **Nếu hỏng** (mạng phòng hội thảo chặn API): chọn lại **rules**. Bản đang chờ được chấm ngay.

### A.7. Khi muốn "tắt máy" thật

Ở chế độ live, dashboard không có quyền điều khiển Docker (không mount socket Docker). Tắt một máy
từ terminal:

```bash
docker compose -f deploy/compose.yml stop b4    # bật lại: start b4
```
