# Kịch bản demo 7 cảnh

Demo chạy trên màn hình điều khiển (`fleetcast/dashboard/`). Có hai chế độ:

| Chế độ | Lệnh | Cảnh tự động | Nút gây lỗi |
| --- | --- | --- | --- |
| **sim** (khuyên dùng khi trình bày) | `python -m fleetcast dashboard --mode sim` rồi mở `http://127.0.0.1:8080` | Có: 7 nút cảnh, hoặc `POST /api/scene/{n}` | Đủ cả: tắt và bật máy, làm chậm, làm kẹt tải, chia đôi phòng, nối lại mạng, làm hỏng khối, tắt leader Raft, đổi và chặn giám khảo, quay lại bản trước, thu hồi, kiểm bất biến |
| **live** (cụm Docker) | service `dashboard` trong `deploy/compose.yml` (`--mode live`) | Không: cảnh chỉ chạy ở chế độ sim | Có: làm chậm, làm hỏng khối, chia đôi phòng, nối lại mạng, đổi giám khảo (`rules` hoặc `claude`), chặn giám khảo, kiểm bất biến. Các nút này đi qua `Control/SetFault`; chia đôi phòng dùng bảng chặn trong code. Tắt hay bật máy thì dùng `docker compose stop/kill/start <service>`. Lệnh của người vận hành (`admin`, `rollback`) chạy ở CLI, ký bằng khóa operator |

> **Đường Docker/live chưa được chạy thử sau lần thiết kế lại** (Docker Desktop đang tắt). Mới chỉ
> kiểm `docker compose config` với khóa giả. Các lệnh Docker dưới đây khớp với `fleetcast/cli.py`
> và `deploy/compose.yml` nhưng chưa được chạy trên cụm thật.

API của dashboard (`fleetcast/dashboard/server.py`):

| Endpoint | Việc |
| --- | --- |
| `GET /api/state`, WebSocket `/ws` | Khung trạng thái, đẩy khoảng 5 lần mỗi giây |
| `POST /api/scene/{n}` | Chạy cảnh n (1–7). Body tuỳ chọn `{"bug": "<tên lỗi>"}`, chỉ dùng cho cảnh 6 |
| `POST /api/action/{name}` | `name` là một trong `kill`, `restart`, `slow`, `stall`, `split`, `heal`, `corrupt`, `kill_raft_leader`, `block_judge`, `judge`, `rollback`, `revoke`, `check`. Body ví dụ: `{"node": "C1"}`, `{"node": "C1", "on": false}`, `{"room": "A"}`, `{"blocked": true}`, `{"kind": "rules"}`, `{"to": 1}`, `{"version": 3}` |
| `POST /api/ask` | `{"question": "..."}`: hỏi cùng một câu ở cả 3 phòng |
| `POST /api/reset` | Chỉ chế độ sim: dựng lại đội máy mới; body tuỳ chọn `{"bugs": [...]}` |

Ví dụ gọi bằng tay:

```bash
curl -X POST http://127.0.0.1:8080/api/scene/1
curl -X POST http://127.0.0.1:8080/api/scene/6 -H "Content-Type: application/json" -d '{"bug":"allow_downgrade"}'
```

```powershell
Invoke-RestMethod -Method Post -Uri http://127.0.0.1:8080/api/scene/6 -ContentType application/json -Body '{"bug":"allow_downgrade"}'
```

**Chế độ sim là bản thu nhỏ.** Nó dùng đúng các lớp node của bản gRPC, nhưng chạy trên mạng giả
lập. Đội máy có 12 máy trong 3 phòng (A, B, C, mỗi phòng 4 máy) và 3 nút origin. Gói khoảng
4 MB chia khối 64 KB; mỗi máy gửi tối đa 2 MB/s. Chậm, mất mạng và chia đôi phòng đều làm trong code
(giới hạn tốc độ, độ trễ, bảng chặn). Màn hình có ghi chú này ngay dưới tiêu đề. **Mọi số đo trong
trang này là dữ liệu mô phỏng ở cỡ đó**, lấy từ lần chạy cảnh gần nhất. Chỉ số Raft cụ thể (`#n`)
đổi theo từng lần chạy.

**Giám khảo ở chế độ sim** mặc định là `sim-remote`, một giám khảo từ xa giả lập ngay trong tiến trình
nên nút "Chặn mạng giám khảo" có tác dụng. Có thể đổi sang `rules`, giám khảo offline. Chế độ sim
**không bao giờ** chuyển sang Claude, để không phát sinh phí ngoài ý muốn. Claude chỉ chạy trên cụm
Docker, với `FLEETCAST_JUDGE=claude` và file khóa API. Giám khảo chỉ chấm bộ đề cố định trong gói
(`eval/cases.json`); câu hỏi thật của người dùng không bao giờ được gửi cho giám khảo.

Mỗi cảnh tự kiểm điểm xuất phát của mình. Nếu đội máy chưa ở đúng chỗ, cảnh tự dựng lại và tua
nhanh, nên chạy riêng từng cảnh được.

Lệnh dùng chung cho phần "Trên Docker", chạy từ thư mục `fleetcast/`:

```bash
C="docker compose -f deploy/compose.yml --profile tools run --rm cli"
S="--spec /app/deploy/cluster.json"
```

Service `cli` nhận khóa operator qua Docker secret (`FLEETCAST_OPERATOR_KEY_FILE`), nên `publish`,
`admin` và `rollback` trong container không cần `--operator-key`.

Đối chiếu với đề:

- Cảnh "cuộc đua" và "né máy chậm" của đề là số liệu E1, E2 và E8
  (`python -m fleetcast experiment ...`), cộng với nút "Làm chậm".
- Các cảnh còn lại của đề ứng với các cảnh 1–6 dưới đây. Cảnh 7 (tải lên đứt rồi chạy tiếp) là phần
  thêm.

---

## Cảnh 1: Phát hành đầu v1

**Bấm** "1 · Phát hành đầu v1" (`POST /api/scene/1`). Cảnh:

1. dựng đội máy mới; Raft bầu leader trong 3 nút origin;
2. leader Raft nghe nhịp tim (`Beat`) của từng máy, rồi ghi danh sách máy sống và **trưởng phòng**
   vào log (lệnh `members`). Không có bầu cử trong phòng. Máy chạy trợ lý (A4, B4, C4) không làm
   trưởng phòng, nên trưởng phòng là A3, B3, C3;
3. phát hành v1: mỗi khối lên 2/3 nút origin (W=2), manifest ký bằng khóa operator; bản đầu được
   duyệt tay có chữ ký (chưa có gì để so);
4. trưởng phòng kéo mỗi khối từ origin một lần rồi đẩy lần lượt cho từng máy trong phòng. Các máy
   đổi khối cho nhau, hiếm nhất trước, tối đa 8 khối song song;
5. rào sẵn sàng mở ngay khi duyệt, lúc nhiều máy còn đang tải. Máy báo `not_ready` kèm số khối đã
   có; số đó còn tăng thì leader chờ tiếp, không phạt ai.

**Chỉ vào:**

- Bảng "Trưởng phòng do Raft giao": A → A3, B → B3, C → C3, mỗi dòng có chỉ số Raft của lần giao.
- Bảng "Vòng đời phiên bản (log Raft)": v1 đi qua đã tải lên → đang thử → đã duyệt → đang chốt →
  hiện hành, **chốt một lần, không bị hủy rào**.
- Đồng hồ băng thông: kho gốc gửi **3,00× cỡ gói**, tức khoảng 1 bản cho mỗi phòng (số nhóm × cỡ
  file, không phải 1×). Giữa các phòng 0×; phần còn lại đi giữa các máy trong cùng phòng.
- Các đèn I1–I6 xanh.

Số đo (dữ liệu mô phỏng): 10,2 s; origin 3,00×; giữa các phòng 0×; chốt ở Raft #9, không lần hủy
nào.

**Khái niệm:** Raft cho kho gốc (DS4 §8.2.3; Ongaro & Ousterhout 2014). Trưởng phòng là siêu nút
(DS4 §2.4.3; yêu cầu khi chọn siêu nút: Note 5.7, tr. 293), nhưng do Raft chỉ định theo phòng máy chứ
không bầu.

**Trên Docker:**

```bash
$C demo-package --version 1 --out /packages/v1 --weights-mb 64
$C publish $S --dir /packages/v1 --version 1 --approve --notes "first release"
$C status $S     # vòng đời từng bản, máy bị cách ly, trưởng phòng của từng máy và chỉ số Raft
$C ask $S "What is the capital of Vietnam?" --group B
```

## Cảnh 2: v2: thử → giám khảo → rào 2PC

**Bấm** "2 · v2: thử → giám khảo → rào 2PC". Cảnh:

1. phát hành v2: lớp 2 và 5 của trọng số được tinh chỉnh, trợ lý trả lời tiếng Việt. Raft chỉ cho
   một phiên bản đang bay mỗi lúc;
2. v2 vào phòng thử A: A4 nạp v2 cạnh v1. Gateway sao chép câu hỏi thật sang đó (shadow), nhưng chỉ để
   đếm và kiểm khói;
3. validator hỏi bản thử 20 câu của bộ đề cố định trong gói. Kiểm cứng chạy trước, rồi giám khảo chấm
   2 lần với thứ tự đảo; ngưỡng 80%. Validator ký phán quyết bằng khóa riêng;
4. leader Raft mở rào sẵn sàng (`tpc_start` trong Raft). Khi đủ phiếu `yes`, một lệnh
   `tpc_decide` vừa ghi quyết định vừa đặt v2 làm hiện hành. Đó là **điểm chốt duy nhất**. Leader gửi
   lại quyết định tới khi mọi máy xác nhận;
5. suốt lúc chuyển, 3 phiên người dùng hỏi liên tục, mỗi phiên đi qua cả 2 gateway.

**Chỉ vào:**

- Khung "Giám khảo": điểm từng câu và kết luận.
- Ô "Hỏi cùng một câu ở cả 3 phòng": cả 3 phòng chuyển sang tiếng Việt sau cùng một chỉ số Raft.
- Kết quả cảnh: `mixed` (số lần một phiên thấy bản cũ sau bản mới) phải bằng 0; `blocked` là số câu
  trả lời sai bản mà gateway đã chặn.
- Bảng "Số bản origin đã gửi cho phần mới của mỗi phiên bản".

Số đo (dữ liệu mô phỏng): 4,7 s; 18/67 khối mới (1 MB); origin gửi thêm 3,00× phần đổi; giám khảo
20/20; một điểm chốt; 212 câu trả lời, 0 lẫn bản theo phiên.

**Khái niệm:** hàng rào sẵn sàng là 2PC có quyết định ghi qua Raft (DS4 §8.5). Đọc đơn điệu theo
phiên (DS4 §7.3.1): cookie phiên `min_index`; gateway đọc trạng thái đã xác nhận bằng ReadIndex
(luận án Raft của Ongaro, §6.4).

**Đổi giám khảo ngay lúc chạy:** chọn trong ô của khung "Giám khảo" rồi bấm "Đổi giám khảo"
(`{"kind": "rules"}`), ví dụ khi phòng trình bày mất Internet. Bấm "Chặn mạng giám khảo" trước khi
phát hành thì bản mới đứng yên ở phòng thử, cả đội vẫn chạy bản hiện hành. Giám khảo `rules` vẫn chấm
được vì nó không cần mạng.

**Trên Docker** (giám khảo Claude nếu đã có file khóa API):

```bash
$C demo-package --version 2 --out /packages/v2 --weights-mb 64
$C publish $S --dir /packages/v2 --version 2 --notes "v2: answers in Vietnamese"
# Validator tự hỏi bộ đề trong gói, không cần người dùng gửi câu hỏi.
$C ask $S "What is 12 times 12?" --gateway gw-1    # in ra "raft index N"
$C ask $S "What is 12 times 12?" --gateway gw-2 --min-index N   # cookie phiên: không lùi bản
$C status $S
# đổi giám khảo / chặn giám khảo:
$C fault $S --target validator --judge rules
$C fault $S --target validator --judge-blocked 1    # -1 để bỏ chặn
```

## Cảnh 3: v3 hỏng: cờ thu hồi

**Bấm** "3 · v3 hỏng: cờ thu hồi". Cảnh:

1. tắt C2: nó sẽ lỡ toàn bộ v3;
2. phát hành v3, có lớp 7 hỏng có chủ đích; v3 vào phòng thử A;
3. kiểm cứng đánh trượt v3 trước khi cần tới giám khảo: văn bản hỏng, sai giá ở cả 3 câu hỏi giá,
   vốn là điều kiện bắt buộc;
4. Raft ghi **cờ thu hồi** v3. Yêu cầu nào bắt đầu từ chỉ số này trở đi không được phục vụ v3. Máy nhận
   cờ thì gỡ v3 và xoá các khối chỉ v3 dùng;
5. bật C2 lại: C2 hỏi leader Raft (anti-entropy), thấy cờ thu hồi v3, ở lại v2 và không tải khối nào
   của v3.

**Chỉ vào:**

- Kết luận của validator: kiểm cứng trượt, 0/20, kèm câu trượt.
- Bảng vòng đời: v3 ở trạng thái "đã thu hồi", kèm chỉ số Raft của cờ.
- Không câu trả lời v3 nào tới người dùng; đèn I3 và I5 xanh.
- C2 bật lại vẫn chạy v2; kết quả cảnh `v3_chunks_fetched` bằng 0.

Số đo (dữ liệu mô phỏng): 8,3 s; v3 trượt 0/20 (sai giá) mà không cần gọi giám khảo. Cờ thu hồi ghi
ở Raft #20 trong lần chạy đo. 0 câu trả lời v3 tới người dùng; C2 bật lại tải 0 khối của v3.

**Khái niệm:** anti-entropy (DS4 §4.4.3). Sách chọn máy trao đổi ngẫu nhiên; FleetCast hỏi đích danh
kho gốc hoặc trưởng phòng. Cờ thu hồi là một mục trong log Raft, có chữ ký origin khi đã chốt.

**Quay lại bản trước** (nút "Quay lại bản trước", hoặc `rollback --to`): không lùi số phiên bản. Lệnh
phát hành một bản **mới, số lớn hơn**, mang tệp của bản cũ. Bản hiện hành chỉ tăng nên I1 không cần
ngoại lệ. Muốn bỏ bản đang bay thì dùng nút "Thu hồi bản đang bay"; bản hiện hành không thu hồi
được, phải phát hành bản quay lại.

**Trên Docker:**

```bash
docker compose -f deploy/compose.yml stop c2
$C demo-package --version 3 --out /packages/v3 --weights-mb 64
$C publish $S --dir /packages/v3 --version 3 --notes "v3 build"
docker compose -f deploy/compose.yml start c2
$C status $S                      # vòng đời: v3 dead; dòng C2: active v2
$C rollback $S --to 1             # (tuỳ chọn) phát hành bản mới mang tệp của v1
$C admin $S revoke N --reason "demo"   # (tuỳ chọn) N = bản đang bay; bản hiện hành không thu hồi được
```

## Cảnh 4: Trưởng phòng chết giữa chừng

**Bấm** "4 · Trưởng phòng chết giữa chừng". Cảnh:

1. dựng đội máy mới và phát hành v1;
2. khi B3, trưởng phòng B do Raft giao, có khoảng 25% của v1 thì tắt B3;
3. leader Raft không còn nghe nhịp tim của B3, nên ghi lệnh `members` mới: trưởng phòng B = B2. Máy
   chỉ theo phân công có chỉ số Raft cao hơn cái đã biết; không có bầu cử trong phòng;
4. phòng B tải xong v1 mà không cần B3;
5. bật B3 lại với ổ đĩa cũ (nhớ phân công cũ và 25% của v1). B3 thấy phân công mới hơn nên theo B2
   thay vì giành lại, rồi tải bù phần thiếu trong phòng.

**Chỉ vào:**

- Bảng "Trưởng phòng do Raft giao": dòng B đổi từ B3 sang B2 với chỉ số Raft lớn hơn.
- Dòng trạng thái của từng máy, dạng "theo B2 · #…".
- Đồng hồ băng thông: origin chỉ gửi nhỉnh hơn 3×, vì phần B3 chưa kịp chia phải kéo lại.
- Đèn I6 (trưởng phòng theo Raft, chỉ số giao không lùi) xanh.

Số đo (dữ liệu mô phỏng): 15,8 s. B3 tắt khi có 25% → Raft giao B2 ở #9. B3 bật lại theo B2 (#15 >
#3). Origin 3,05×.

**Khái niệm:** siêu nút hỏng thì nhóm cần siêu nút mới (DS4 §2.4.3). Ở đây Raft giữ danh sách máy
sống và giao vị trí; chỉ số Raft của lần giao đóng vai nhiệm kỳ, và tin mang chỉ số cũ bị bỏ (theo
Ongaro & Ousterhout 2014). Sau một lần nghi oan, hạn chờ tăng lên (DS4 Note 8.7).

**Chia đôi phòng** (nút "Chia đôi phòng", bảng chặn trong code): Raft vẫn giữ **một** danh sách máy
sống và **một** trưởng phòng cho cả phòng, nên không có hai trưởng phòng song song.

**Trên Docker:**

- Muốn việc tải kéo dài đủ để canh tay, làm chậm kho gốc, ví dụ
  `$C fault $S --target origin-1 --rate 5000000`; lặp lại cho `origin-2` và `origin-3`. Hoặc phát hành
  gói lớn hơn (`demo-package --weights-mb 512`); số phiên bản phải lớn hơn mọi bản đã có.
- `$C status $S` cho biết trưởng phòng B (cột `leader … (Raft index …)`). Khi nó đang tải, chạy
  `docker compose -f deploy/compose.yml kill b3`.
- Chạy `status` vài lần: phòng B theo B2 với chỉ số Raft lớn hơn.
- Bật lại bằng `docker compose -f deploy/compose.yml start b3`: B3 theo B2.
- Chia đôi phòng: dùng nút trên dashboard live, hoặc
  `$C fault $S --target A1 --block A3,A4` và `$C fault $S --target A2 --block A3,A4`. Nối lại bằng
  `$C fault $S --target A1 --unblock` (và A2).

## Cảnh 5: Rào 2PC: leader chết, máy kẹt bị cách ly

**Bấm** "5 · Rào 2PC: leader chết, máy kẹt bị cách ly". Cảnh:

1. làm kẹt C1 ("Làm kẹt tải"): máy vẫn sống, vẫn gửi nhịp tim, nhưng không tải được khối nào. Đây là
   lỗi đĩa giả lập trong code;
2. phát hành v2 và chờ giám khảo duyệt; leader Raft mở rào sẵn sàng;
3. tắt leader Raft ngay giữa rào. Lệnh mở rào nằm trong log đã nhân bản, nên leader mới hỏi lại
   "sẵn sàng?" cho **cùng giao dịch** thay vì để nó treo;
4. C1 không tải thêm khối nào trong `prepare_window` (6 s ở profile nhanh): rào bị **huỷ** với lý do
   `stalled` và chỉ C1 bị phạt. Các máy khác vẫn đang tăng số khối nên không bị phạt;
5. phạt đủ 2 lần (`quarantine_after`) thì Raft **cách ly** C1. Rào sau không chờ nó nữa và chốt v2
   với 11 máy;
6. gỡ kẹt C1: nó tải bù v2 trong phòng C. Khi C1 chạy bản đã chốt sau lúc bị cách ly, leader Raft gỡ
   cách ly. Node origin cũ bật lại làm follower và bắt kịp log.

**Chỉ vào:**

- Khung "Rào sẵn sàng (2PC) và cách ly": `txid`, các lần huỷ kèm lý do, số lần phạt của C1, rồi C1 bị
  cách ly và được gỡ.
- Leader Raft mới với nhiệm kỳ lớn hơn.
- Bộ đếm lẫn bản vẫn bằng 0 suốt cảnh.

Số đo (dữ liệu mô phỏng): khoảng 23 s. Leader mới làm tiếp đúng giao dịch đó; C1 bị phạt vì 6 s không
tiến triển; 2 lần huỷ; C1 bị cách ly; chốt với 11 máy; C1 đuổi kịp và được gỡ cách ly; 0 lẫn bản.

**Khái niệm:** 2PC bị kẹt khi điều phối viên chết lúc mọi máy đã ở READY (DS4 §8.5, tr. 530–531); 3PC
là một cách sách nêu (Note 8.11, tr. 534–535). Cách của nhóm: log quyết định được nhân bản bằng Raft,
nên leader mới làm tiếp *khi còn ít nhất 2/3 node kho gốc*. Rào theo tiến độ và cách ly sau K lần là
phần thêm của nhóm:

- `stalled`: một máy suốt `prepare_window` không trả lời hoặc không tăng số khối. Chỉ máy đó bị phạt.
- `timeout`: mọi máy còn tiến triển nhưng rào đã kéo dài `prepare_cap` (40 s ở profile nhanh, 180 s
  ở profile thường). Phạt mọi máy chưa vote yes.

**Trên Docker:**

- "Làm kẹt tải" chỉ có ở chế độ sim. Phần cách ly máy kẹt được chứng minh bằng test
  `test_slow_machine_is_quarantined_and_the_fleet_moves_on`.
- Tắt leader Raft giữa rào thì làm được: làm chậm kho gốc như cảnh 4 để rào kéo dài, phát hành một bản
  mới, xem `status` để biết `raft leader`, rồi chạy `docker compose -f deploy/compose.yml kill
  origin-N`. Sau đó xem `status` và `check`. Bằng chứng tự động cho đúng tình huống này là test
  `test_zero_mixed_replies_while_switching_and_raft_leader_dies_mid_2pc`.

## Cảnh 6: Cài lỗi: bộ kiểm tra bắt

**Bấm** "6 · Cài lỗi: bộ kiểm tra bắt", có thể kèm body `{"bug": "<tên>"}` (mặc định
`ignore_death_cert`). Cảnh:

1. dựng lại đội máy với một lỗi cài sẵn;
2. chạy kịch bản kích hoạt lỗi đó (`scenarios.TRIGGERS`);
3. báo bất biến nào FAIL, kèm dòng log vi phạm đầu tiên. Nếu lỗi làm đội máy kẹt và kịch bản không
   xong trong giới hạn thời gian, cảnh vẫn chấm trên những gì đã xảy ra.

| Lỗi | Nghĩa | Bất biến phải đỏ |
| --- | --- | --- |
| `allow_downgrade` | cho phép lùi phiên bản | I1 (đề chọn lỗi này cho cảnh 6) |
| `no_rehash` | không băm lại khối nhận được | I2 |
| `ignore_death_cert` | bỏ qua cờ thu hồi | I3 |
| `skip_approval` | chốt khi chưa được duyệt | I5 |
| `no_term_check` | nhận phân công trưởng phòng cũ hơn | I6 |

Tên lỗi `ignore_death_cert` giữ như trong code; trên màn hình nó được gọi là "bỏ qua cờ thu hồi".

**Chỉ vào:** đèn đỏ. Bấm vào đèn để thấy dòng log gây đỏ. Sau đó bấm "Làm lại từ đầu"
(`POST /api/reset`, không kèm lỗi) thì các đèn xanh lại.

Số đo (dữ liệu mô phỏng): mỗi lỗi trong 5 lỗi đều bị đúng bất biến của nó bắt, mất 2–22 s mỗi lỗi.
`no_rehash` lâu nhất, vì kịch bản chờ hết một lần phát bị kẹt.

**Khái niệm:** I1 là đọc đơn điệu, không lùi bản (DS4 §7.3.1). I6 là bỏ tin nhắn mang chỉ số cũ (theo
Ongaro & Ousterhout 2014). Bộ kiểm tra chỉ đọc log JSONL. Sự kiện của origin, máy và gateway mang chỉ số
Raft (`ri`) làm đồng hồ chung.

**Trên Docker:**

Cần một cụm mới, vì volume dữ liệu và log giữ lại các bản cũ: xem cảnh báo về `down -v` ở cuối trang.

```bash
FLEETCAST_BUGS=ignore_death_cert docker compose -f deploy/compose.yml up -d
# chạy lại cảnh 1 -> 3, rồi dừng êm để mọi máy ghi state_snapshot:
docker compose -f deploy/compose.yml stop
$C check /logs --settle 10
```

Hai lỗi cần dựng tình huống đặc biệt, nên chỉ có kịch bản tự động trong simulator:

- `no_term_check`: cần một nhịp tim cũ, mang chỉ số giao trưởng phòng thấp hơn, đến muộn;
- `allow_downgrade`: cần một bản trạng thái cũ, có chữ ký thật "current = v1", đến muộn.

## Cảnh 7: Tải lên đứt giữa chừng, chạy tiếp

**Bấm** "7 · Tải lên đứt giữa chừng, chạy tiếp". Cảnh:

1. đưa nhanh đội máy lên v1;
2. bắt đầu tải gói v2 lên kho gốc. Mỗi khối mới cần 2 bản (W=2); các khối dùng chung với v1 đã có sẵn;
3. cắt kết nối của người phát hành giữa chừng. Raft chưa ghi gì về v2, vì manifest chỉ được ghi khi
   mọi khối đã đủ W=2;
4. chạy lại lệnh phát hành. Trước hết nó hỏi từng nút origin "đã có khối nào?" (`HasChunks`), rồi chỉ
   gửi các bản khối còn thiếu. Khối vừa được hỏi thì được ghim, nên dọn rác không xoá mất nó;
5. gói đầy đủ đi tiếp như mọi bản: phòng thử → giám khảo → rào sẵn sàng → chốt.

**Chỉ vào:** lời thuyết minh của cảnh: số khối đủ 2 bản trước khi đứt, số khối lần 2 bỏ qua và số
bản khối lần 2 gửi. Cộng hai lần đúng bằng số bản cần có.

Số đo (dữ liệu mô phỏng): 9,4 s. Gói 67 khối, 18 khối mới. 9/18 khối đủ 2 bản trước khi đứt. Lần 2
bỏ qua 58 khối, chỉ gửi 9. Tổng 36/36 bản khối, không khối nào gửi hai lần.

**Trên Docker:**

```bash
$C demo-package --version 5 --out /packages/v5 --weights-mb 512
$C publish $S --dir /packages/v5 --version 5 --notes "resume demo"   # bấm Ctrl+C giữa chừng
$C publish $S --dir /packages/v5 --version 5 --notes "resume demo"   # in ra sent_chunks, skipped_chunks
```

Số phiên bản phải lớn hơn mọi bản đã có trong cụm.

---

## Trước buổi demo

- Chạy `python -m pytest -q`, rồi bấm lần lượt 7 cảnh ở chế độ sim một lượt để đo thời gian.
- Docker:
  - Bật Docker Desktop.
  - Tạo 3 khóa:
    `python -m fleetcast keygen --key-dir deploy/keys --spec deploy/cluster.json`. Lệnh ghi
    `origin.key`, `operator.key`, `validator.key` vào `deploy/keys/` và khóa công khai vào spec; git
    và Docker build đều bỏ qua thư mục này.
  - Giám khảo:
    - Dùng Claude: đặt khóa API, một dòng, vào `deploy/keys/anthropic_api_key`. Compose đưa file này
      vào validator dưới dạng Docker secret.
    - Không có mạng hoặc không muốn tốn phí: tạo file rỗng đó và đặt `FLEETCAST_JUDGE=rules` trong
      `deploy/.env`, hoặc chuyển sang `rules` ngay lúc chạy bằng nút "Đổi giám khảo".
  - Đăng nhập Claude trên máy mình (ví dụ để đo độ chính xác giám khảo):

    ```bash
    ant auth login   # or set ANTHROPIC_API_KEY
    ```

    Nếu Claude Code báo phiên `/login` của chính nó sắp hết hạn hoặc đã hết, hãy chạy `/login` trước.
    Nếu không, Claude Code có thể tự chuyển sang phiên đăng nhập này mà không hỏi.
  - Dựng cụm sẵn (`docker compose -f deploy/compose.yml up -d --build`) và phát hành v1 trước.
  - Thời gian: cụm Docker dùng profile thường (`"timing": "normal"` trong `deploy/cluster.json`).
    Mục tiêu là một lần phát hành kéo dài khoảng **60–90 s** để khán giả kịp nhìn. Con số này chưa
    được đo. Spec Docker không giới hạn tốc độ gửi (`peer_rate` 0), nên hãy chỉnh cỡ gói
    (`--weights-mb`) hoặc làm chậm kho gốc (`fault --rate`) cho tới khi đạt.
  - Bộ kiểm tra đọc **mọi** file trong `/logs`. Muốn một lượt sạch thì phải xoá volume log cũ. Lệnh
    `docker compose -f deploy/compose.yml down -v` **xoá toàn bộ dữ liệu và log** của cụm; chỉ chạy
    khi chắc chắn.
- **Dự phòng:** Docker hỏng hay mạng phòng trình bày có vấn đề thì chuyển sang
  `python -m fleetcast dashboard --mode sim`. Cả 7 cảnh chạy được, không cần Docker hay Internet.
- Quay video từng cảnh phòng khi mất mạng hoặc Claude API chậm. Đây là đề xuất của đề, không phải phần
  của code.
