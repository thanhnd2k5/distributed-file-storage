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

**Một lệnh để chạy** (từ thư mục `fleetcast/`):

```bash
python scripts/demo_live.py up
```

Lệnh này tạo khóa lần đầu, dựng image, bật 20 container (3 kho gốc, 12 máy, 2 cổng, validator,
dashboard, llama) và chờ có leader Raft. Lần đầu mất vài phút.

Sau đó, phát bản đầu tiên: ở màn Quản trị, bấm **Phát hành bản mới** → **Bản tốt**. Chờ bản
thành "Bản hiện hành" (khoảng 30 giây). Hoặc chạy `python scripts/demo_live.py reset`.

**Trước giờ demo**, chạy thử một lượt:

```bash
python scripts/demo_live.py flow     # bản tốt, bản lỗi, đổi giá khi leader bị cô lập
python scripts/demo_live.py reset    # về trạng thái sạch
```

## 2. Các cảnh

Mỗi cảnh: bấm gì, khán giả thấy gì, vì sao quan trọng, và cách xoay xở nếu hỏng.

### Cảnh 1. Khách hỏi giá

- **Bấm:** ở tab Khách hàng, hỏi "Gói Pro giá bao nhiêu một tháng?".
- **Thấy:** trợ lý trả lời trong vài giây, kèm bản đang chạy. Màn Hệ thống hiện mũi tên: khách →
  cổng → một máy có trợ lý (A4, B4 hoặc C4) → trả lời.
- **Vì sao:** cổng chỉ chọn máy đã chạy đúng bản hiện hành mà Raft đã chốt. Khách không bao giờ
  nhận bản cũ hơn bản họ đã thấy (cookie phiên, bất biến I1).
- **Nếu hỏng:** trợ lý không trả lời → xem llama đã khỏe chưa:
  `docker compose -f deploy/compose.yml ps llama`.

### Cảnh 2. Phát hành bản tốt khi khách đang hỏi

- **Bấm:** ở tab Khách hàng, bật **tự hỏi** (Tuỳ chọn trình diễn). Ở tab Quản trị, bấm **Phát
  hành bản mới** → **Bản tốt, trả lời đầy đủ hơn**.
- **Thấy:** bản mới vào phòng thử A. Validator hỏi A4 sáu câu cố định. Giám khảo chấm: ĐẠT.
  Leader hỏi 12 máy "sẵn sàng chưa?" rồi chốt bằng **một** mục Raft. Cả hai cổng chuyển sang bản
  mới. Khách vẫn được trả lời suốt lúc đó.
- **Vì sao:** bản mới chỉ tới khách sau khi đã qua phòng thử và rào sẵn sàng (2PC ghi qua Raft).
  Hỏi sau lúc chốt thì luôn nhận bản mới (I7). Không có lúc nào nửa đội máy chạy bản này, nửa
  chạy bản kia trước mặt khách.
- **Nếu hỏng:** bản đứng ở phòng thử quá lâu → xem dòng của bản đó trong bảng Các phiên bản
  (lỗi của giám khảo hiện ở đó). Đổi giám khảo sang `rules` rồi chờ, hoặc bấm **Duyệt** tay.

### Cảnh 3. Đổi bảng giá

- **Bấm:** **Phát hành bản mới** → **Đổi bảng giá**.
- **Thấy:** ghi chú nói rõ gói nào đổi giá. Chỉ một khối nhỏ (bảng giá) được tải đi; trọng số
  không đổi nên không gửi lại. Sau khi chốt, hỏi lại giá ở tab Khách hàng: trợ lý báo giá mới.
- **Vì sao:** khối được đặt tên theo hash. Máy đã có khối nào thì không tải lại khối đó.
  Kiểm cứng so mọi câu trả lời về giá với chính bảng giá trong gói: bot báo sai giá là trượt.
- **Nếu hỏng:** như cảnh 2.

### Cảnh 4. Bản lỗi bị chặn ở phòng thử

- **Bấm:** **Phát hành bản mới** → **Bản lỗi**.
- **Thấy:** A4 nạp bản lỗi và trả lời ra chữ rác. Kiểm cứng đánh TRƯỢT ngay ở câu đầu (không cần
  gọi giám khảo, khoảng 10 giây). Raft ghi cờ thu hồi. 12 máy gỡ bản đó. Ở tab Khách hàng, mọi câu
  trả lời vẫn đúng và vẫn là bản cũ.
- **Vì sao:** bản chưa được duyệt thì không máy nào kích hoạt (I5). Cờ thu hồi được tôn trọng ở
  mọi máy (I3). Lỗi chỉ dừng ở phòng thử, không bao giờ tới khách.
- **Nếu hỏng:** bản lỗi lại ĐẠT → không thể xảy ra với biến thể "Bản lỗi" (lớp adapter hỏng làm
  câu trả lời có `<unk>`). Nếu thấy vậy, dừng demo và xem log validator.

### Cảnh 5. Cô lập leader Raft giữa lúc phát hành

- **Bấm:** **Phát hành bản mới** → **Đổi bảng giá**. Khi bản đang ở phòng thử, bấm **Cô lập
  leader Raft**.
- **Thấy:** leader cũ bị cắt khỏi mọi node (bảng chặn trong code, ở cả hai đầu). Hai kho gốc còn
  lại bầu leader mới với nhiệm kỳ cao hơn. Bản vẫn đi tiếp và được chốt. Khách có thể bị báo bận
  một hai giây lúc bầu lại, nhưng không bao giờ nhận bản sai. Cuối cảnh, bấm **Khôi phục tất cả**.
- **Vì sao:** quyết định nằm trong log Raft nhân bản, nên leader mới làm tiếp khi còn 2/3 kho gốc.
  Mỗi nhiệm kỳ chỉ có một leader (I8).
- **Nếu hỏng:** không có leader mới sau 10 giây → bấm **Khôi phục tất cả**, chờ leader, phát lại.

### Cảnh 6 (tuỳ chọn). Giám khảo Claude

- **Bấm:** ở mục Giám khảo, chọn **Claude**, rồi phát **Bản tốt**.
- **Thấy:** giám khảo Claude Haiku chấm sáu câu hai lần, đảo thứ tự, câu chỉ đạt khi cả hai lần
  đạt. Bấm vào dòng của bản để xem lý do từng câu.
- **Lưu ý:** mỗi bản chấm bằng Claude là 2 lần gọi API, có tính phí. Bản lỗi không tốn lần gọi nào
  (kiểm cứng đã đánh trượt trước).
- **Nếu hỏng** (mạng phòng hội thảo chặn API): chọn lại **rules**. Bản đang chờ được chấm ngay.

### Khi muốn "tắt máy" thật

Ở chế độ live, dashboard không có quyền điều khiển Docker (không mount socket Docker). Tắt một máy
từ terminal:

```bash
docker compose -f deploy/compose.yml stop b4    # bật lại: start b4
```

## 3. Về trạng thái sạch (dưới một phút)

```bash
python scripts/demo_live.py reset
```

Lệnh này nối lại mọi mạng, bỏ chặn giám khảo, chọn giám khảo `rules` (đặt `DEMO_JUDGE=claude` để
chọn Claude), thu hồi bản đang dở nếu có, và phát bản đầu tiên nếu chưa có bản nào. Không xoá gì.

Số phiên bản vẫn tăng tiếp (v7, v8, …): Raft không quên. Muốn về đúng v0 thì phải xoá volume
(`docker compose -f deploy/compose.yml down -v`). Lệnh đó xoá mọi log Raft và khối, nên chỉ chạy khi
thật sự cần và đã chắc chắn.

Tắt cả stack (giữ volume): `python scripts/demo_live.py down`.

## 4. Nếu Docker không chạy được

Màn hình chạy được hoàn toàn trên simulator, cùng giao diện, cùng các nút:

```bash
python -m fleetcast dashboard --mode sim --port 8080
```

Simulator dùng trợ lý giả (trả lời tất định), không cần mô hình hay Docker.

## 5. Số đo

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
