# PHẦN III. KẾT QUẢ ĐẠT ĐƯỢC VÀ ĐÁNH GIÁ THEO TIÊU CHÍ HỆ PHÂN TÁN

## 3.1. Công cụ và môi trường kiểm chứng

Mọi số liệu đánh giá trong báo cáo đều được xuất trực tiếp từ các bộ kiểm thử tự động, kịch bản đo hiệu năng, chỉ số giám sát Prometheus và nhật ký vận hành thực tế theo danh mục công cụ ở Bảng 3.1 cùng cấu hình cụm thực nghiệm tại Bảng 3.2.

*Bảng 3.1. Danh mục công cụ kiểm thử và đo đạc sử dụng trong quá trình nghiệm thu*

| Hạng mục kiểm chứng | Công cụ / Kịch bản sử dụng | Phiên bản | Phạm vi và đối tượng đo |
|---|---|---|---|
| Kiểm thử đơn vị và tích hợp phân tán | `Pytest` (`Python 3.12`) | `9.1.1` | Kiểm tra hợp đồng sổ cái, gRPC streaming, admission, lease đọc, auto-repair, scrub và phục hồi |
| Kiểm tra hợp đồng và chất lượng mã | Kiểm tra đặc tả Protobuf, `Ruff`, `ESLint`, `Vite` | Ruff `0.16.10`, ESLint `9.27.0`, Vite `6.3.5` | Kiểm tra tương thích giao diện 7 RPC, định dạng mã nguồn Python và đóng gói production frontend |
| Đo hiệu năng và tiêu thụ bộ nhớ | Bộ đo hiệu năng tích hợp kết hợp Prometheus `/metrics` và `/proc/<pid>/statm` | Tích hợp trong hệ thống | Đo thông lượng upload/download, thời gian finalize, TTFB, độ trễ dashboard (`p50`/`p95`) và `RSS` từng role |
| Diễn tập sẵn sàng cao và phục hồi | Bộ kịch bản tiêm lỗi HA và phục hồi tự động | Tích hợp trong hệ thống | Tiêm lỗi `SIGKILL` Primary, dừng standby, cô lập mạng, tắt nửa cụm Ingress/stateless, PITR và Recovery Epoch |
| Kiểm thử giao diện E2E và CI tự động | Trình duyệt `Google Chrome` (headless CDP) và `GitHub Actions` | Chrome CDP / CI Workflow | Xác nhận luồng tải lên Web Worker, xem phân mảnh, xóa tệp trên UI và chạy tự động `3` bước kiểm thử CI |

*Bảng 3.2. Cấu hình cụm triển khai và phần mềm nền tảng trong thực nghiệm*

| Thành phần môi trường | Cấu hình thực tế | Phần mềm nền tảng |
|---|---|---|
| Nền tảng thực thi | Môi trường Linux 64-bit cách ly theo từng dịch vụ | `Python 3.12.14`, `FastAPI 0.142.2`, `grpcio 1.84.0`, `psycopg 3.3.6`, `React 19.1.0` |
| Cụm chuẩn (cổng mẫu `:18080`) | `1×PostgreSQL 16`, `3×Storage Node` (3 miền lỗi), `1×API`, `1×Internal`, `1×Transfer`, `1×Worker`, `1×Ingress` | `PostgreSQL 16`, `SQLite (WAL)`, `Nginx` / `HAProxy 3.0` |
| Cụm sẵn sàng cao (cổng mẫu `:18090`) | `3×etcd`, `3×Patroni/PostgreSQL 16`, `2×DB Router`, `2×Ingress`, bộ cân bằng `edge-lb`, `2×` (`Web`, `API`, `Internal`, `Transfer`, `Worker`), `3×Storage Node` | `Patroni 4.0.4`, `PostgreSQL 16.16`, `etcd v3.5.17`, `HAProxy 3.0`, `SQLAlchemy 2.1.3` |

Trong các bài đo thực nghiệm bên dưới, hệ thống triển khai trên cấu hình mẫu ba miền lỗi (`domain-a`, `domain-b`, `domain-c`) ứng với ba nút lưu trữ (`node-1`, `node-2`, `node-3`) và cụm cơ sở dữ liệu ba nút (`patroni-1`, `patroni-2`, `patroni-3`).

## 3.2. Đánh giá kết quả theo các tiêu chí của một Hệ phân tán

### 3.2.1. Tính trong suốt truy cập và sẵn sàng cao tầng dịch vụ

Ở góc độ người dùng và ứng dụng gọi API, toàn bộ cụm nhiều thực thể và ba nút lưu trữ được che sau một điểm truy cập thống nhất tại `edge-lb` (`:18090`). Kết quả diễn tập sẵn sàng cao tầng cổng vào tóm tắt trong Bảng 3.3 xác nhận quá trình truyền tệp kích thước `16,5 MiB` (`17.301.504` bytes, chia 3 phần) diễn ra thông suốt ngay cả khi mất một tầng `Ingress` và mất đồng thời một nửa toàn bộ các dịch vụ phi trạng thái.

*Bảng 3.3. Kết quả kiểm chứng sẵn sàng cao tầng Ingress và dịch vụ phi trạng thái*

| Pha kiểm thử / Đường dẫn | Tác nhân sự cố mô phỏng | Kết quả quan sát được |
|---|---|---|
| Gửi phần 0 (`PUT /parts/0`) | Cụm vận hành đủ toàn bộ thành phần | Trả về mã `200`, trạng thái phần đạt `VERIFIED` |
| Gửi phần 1 (`PUT /parts/1`) | Dừng đột ngột `ingress-1` trước khi gửi phần 1 | Lưu lượng chuyển qua `ingress-2`, trả mã `200 VERIFIED` |
| Gửi phần 2, `complete`, `GET` toàn tệp và `Range` | Dừng đồng thời 5 tiến trình `api-1`, `internal-1`, `transfer-1`, `pg-router-1` và `web-1` | Trang chủ `/` giữ mã `200`, phần 2 đạt `200 VERIFIED` ngay lượt gửi đầu, hoàn tất `COMPLETED`, tải đủ `17.301.504` bytes khớp SHA-256 và `HTTP Range` xuyên ranh giới chunk trả `206` đúng `32` bytes |
| Kiểm soát biên công khai và dọn dẹp | Truy vấn `/internal/v2/downloads`, `/metrics` qua `edge-lb` và xóa tệp thử nghiệm | Cả hai tuyến nội bộ trả về `404`; sau lệnh `DELETE`, toàn bộ dung lượng tính tải (`charged_bytes`) trên sổ cái thu hồi về `0` |

### 3.2.2. Tính chịu lỗi, chống split-brain và phục hồi thảm họa

Khả năng duy trì dữ liệu không mất mát và tự động bầu lại nút điều phối của tầng cơ sở dữ liệu cùng quy trình phục hồi toàn cụm được kiểm chứng qua các kịch bản chuyển đổi dự phòng đồng bộ và phục hồi dữ liệu theo mốc thời gian. Các thông số đo thực tế trình bày ở Bảng 3.4 cho thấy cụm giữ vững cam kết `RPO = 0`, tự cô lập nút chính cũ khi chia cắt mạng để triệt tiêu *split-brain* và khôi phục chính xác về mốc thời gian $T_1$ mà không làm rò rỉ hoặc xóa nhầm dữ liệu phát sinh sau $T_1$.

*Bảng 3.4. Kết quả diễn tập chuyển đổi dự phòng đồng bộ, fencing và phục hồi dữ liệu*

| Kịch bản / Diễn tập | Tác nhân lỗi thực thi | Chỉ số và hành vi kiểm chứng đạt được | Trạng thái |
|---|---|---|---|
| Chuyển đổi dự phòng đột ngột nút chính | Ngắt đột ngột tiến trình Primary hiện hành (`patroni-3`, timeline `1`) | Nút dự phòng đồng bộ (`patroni-2`) tự động thăng cấp nút chính; **`RPO = 0` tệp mất**; **`RTO = 24,265 s`**; nút lỗi cũ tái gia nhập thành bản sao qua `pg_rewind` lên timeline `2` | Đạt |
| Mất toàn bộ nút Standby | Dừng cả hai nút dự phòng (`patroni-1` và `patroni-3`) | Giữ chặt chế độ đồng bộ bắt buộc (không tự hạ về bất đồng bộ); mọi thao tác `POST`/`DELETE` trả `503` còn `GET /cluster` trả `200`; gửi lại cùng `Idempotency-Key` sau hồi phục trả `201` | Đạt |
| Cô lập mạng Primary cũ | Ngắt kết nối mạng của nút chính hiện hành (`patroni-2`) khỏi phần còn lại của cụm | Nhóm đa số (quorum `etcd`) bầu nút dự phòng còn lại (`patroni-1`) làm nút chính với **`RTO = 26,360 s`**; `patroni-2` bị cô lập và tự tắt PostgreSQL (zero split-brain); khi nối mạng lại, cụm hội tụ timeline `3`, lag `0 MB` | Đạt |
| Sao lưu trực tuyến và WAL PITR | Sao lưu trực tiếp trên nút chính đang chạy và phát lại WAL tới mốc $T_1$ | Sao lưu nền mất **`2,375 s`**; WAL PITR đạt **`RTO = 2,563 s`**; DB mở ở chế độ khóa bảo trì (`RECOVERING`), tệp trước $T_1$ giữ `AVAILABLE` và tệp tạo sau $T_1$ có `0` bản ghi | Đạt |
| Phục hồi PITR kết hợp đối soát và sửa chữa cụm | Sao lưu nền → phát sinh thêm tệp mới, xóa tệp và hỏng 1 bản sao sau $T_1$ → khôi phục DB về $T_1$ → kích hoạt kỷ nguyên mới hai pha | Đối soát đủ `3` nút lưu trữ: nhận lại nguyên vẹn tệp trước $T_1$, Worker tự sửa tệp hỏng 1 bản sao về đủ `RF = 2`, giữ tệp phát sinh sau $T_1$ ngoài danh mục (cách ly `114.688` bytes của 2 bản sao) và lệnh dọn cách ly thu hồi được `57.344` bytes trên nút mục tiêu | Đạt |

Song song với các bài diễn tập cụm HA sống, toàn bộ bộ kiểm thử tự động tích hợp phân tán chạy trên nền Linux cùng PostgreSQL 16 thật xác nhận từng bất biến ở mức giao dịch và luồng xử lý đa tiến trình. Bảng 3.5 thống kê kết quả chạy lại bộ kiểm thử lõi cùng các lượt kiểm chứng tĩnh và giao diện trên phiên bản hoàn chỉnh.

*Bảng 3.5. Tổng hợp kết quả kiểm thử tự động tích hợp, kiểm tra tĩnh và giao diện*

| Nhóm kiểm thử / Kiểm tra | Phạm vi kịch bản | Kết quả ghi nhận |
|---|---|---|
| Bộ kiểm thử tích hợp lõi (`PostgreSQL 16`) | `12` nhóm kịch bản tích hợp: sổ cái, streaming, admission, lease đọc, auto-repair, scrub, failover, PITR | **`184/184` ca đạt** trong `60,97 s` (`0` lỗi, `0` bỏ qua) |
| Kiểm thử đa tiến trình tải hỗn hợp & chịu lỗi | Tải đồng thời `1`/`4`/`16` phiên (`16` luồng song song) và tiêm lỗi chéo (mất nút, ngắt `Worker`, xung đột xóa khi đang `SCRUB`/`REPAIR`) | Đạt toàn bộ; đỉnh tiêu thụ RAM vật lý (`RSS peak`) mọi tiến trình giữ mức `55,0–153,2 MiB` |
| Kiểm tra hợp đồng và chất lượng mã (`Backend` & `Frontend`) | Kiểm tra đặc tả Protobuf `7` RPC, chuẩn mã nguồn Python (`Ruff`), kiểm tra tĩnh giao diện (`ESLint`) và đóng gói production (`Vite`) | `0` lỗi hợp đồng, `0` lỗi lint/format, đóng gói giao diện thành công trong `21,44 s` |
| Kiểm thử trình duyệt E2E (`Google Chrome`) | Tải tệp mẫu qua Web Worker → mở ngăn xem nhanh thông tin tệp → chi tiết `/files/:id` → quan sát `/cluster` → xóa tệp trên giao diện | Đạt `5/5` bước, `0` lỗi console, `0` phản hồi `4xx`/`5xx` |
| Quy trình CI tự động (`GitHub Actions`) | `3` bước tự động: kiểm tra mã nguồn backend (`17 s`), kiểm tra và build frontend (`27 s`), chạy bộ kiểm thử tích hợp (`1m 28 s`) | Trạng thái **`Success`** toàn bộ quy trình trong `2m 3s` |

### 3.2.3. Tính nhất quán, kiểm soát đồng thời và khả năng quan sát

Tính nhất quán dữ liệu và sổ cái dung lượng được xác minh xuyên suốt trong mọi kịch bản tải nặng và diễn tập lỗi. Trên toàn bộ các bài đo `1 GiB`, `16` phiên đồng thời, `10 GiB` cũng như các lượt chuyển đổi dự phòng và khôi phục theo mốc thời gian, hệ thống đối chiếu mã SHA-256 ở cả cấp từng phần (`8 MiB`) và cấp toàn tệp sau giải mã mà không ghi nhận sai lệch byte nào. Khi phát lệnh xóa kết thúc mỗi bài đo, sổ cái dung lượng (`node_budgets` và `allocations`) đều thu hồi tổng dung lượng đang giữ chỗ về `0`, chứng minh không rò rỉ tài nguyên ngay cả khi chạy kèm hàng nghìn mảnh ghép hoặc ngắt tiến trình đột ngột; riêng dưới kịch bản quá tải `16` phiên đồng thời trên cụm HA, cơ chế kiểm soát đầu vào hai chiều chủ động điều tiết `3` lượt thử lại theo áp lực ngược thay vì mở luồng không giới hạn gây sập dịch vụ.

Về khả năng quan sát, ba API công khai `/api/v2/cluster`, `/api/v2/nodes` và `/api/v2/jobs` thực thi ở chế độ giao dịch chỉ đọc (`READ ONLY`) nên giữ được độ trễ truy vấn bảng điều khiển ổn định (`p50 = 62,5–93,0 ms`) ngay cả trong lúc đang ghi tải lớn. Cả bốn vai trò dịch vụ (`api`, `internal`, `transfer`, `worker`) đều xuất chỉ số Prometheus tại `/metrics` kèm bộ giới hạn đồng thời riêng để hoạt động thu thập số liệu không cạnh tranh tài nguyên với lưu lượng người dùng.

### 3.2.4. Hiệu năng streaming và khả năng ổn định bộ nhớ

Để chứng minh kiến trúc truyền tải dòng giữ mức tiêu thụ bộ nhớ ổn định khi mở rộng kích thước tệp, hệ thống được đo đạc trên ba cấp độ tải: tải tệp đơn `1 GiB` (`1.024 MiB`) trên cụm chuẩn để lấy mẫu `RSS` chi tiết qua `/metrics` và `/proc/<pid>/statm`; tải `16` phiên song song (`16 × 16 MiB`) trên cụm HA; và tải tệp cực lớn `10 GiB` (`10.240 MiB`, `1.280` phần × `8 MiB`, `RF = 2` tương đương `20 GiB` ghi vật lý) qua `edge-lb` trên cụm HA. Tổng hợp số đo chi tiết được trình bày trong Bảng 3.6.

*Bảng 3.6. Kết quả đo thông lượng, độ trễ và dọn dẹp theo kịch bản tải và kích thước tệp*

| Kịch bản đo kiểm | Thông số tải | Kết quả thông lượng và thời gian | Độ trễ hỗn hợp / Phản hồi đầu | Hậu xử lý dung lượng |
|---|---|---|---|---|
| Cụm chuẩn (`:18080`) `1 GiB` | `1.024 MiB` (`128 × 8 MiB`, `concurrency = 4`, `RF = 2`) | Upload `23,484 s` (**`43,60 MiB/s`**); Finalize `36,562 s`; Download `30,719 s` (**`33,33 MiB/s`**) | Download TTFB **`94,0 ms`**; tải hỗn hợp (`Range` + upload + dashboard) **`1,719 s`** (`p50 = 62,5 ms`, `p95 = 140,0 ms`) | Dung lượng giữ chỗ về `0` sau xóa |
| Cụm HA (`:18090`) `16` phiên song song | `16` phiên × `16 MiB` (`concurrency = 4`, `RF = 2`) | Tổng thời gian tường `18,500 s`; thông lượng gộp **`27,68 MiB/s`**; phiên `p50 = 14,250 s`, `p95 = 18,391 s` | Dashboard `p50 = 93,0 ms`, `p95 = 391,0 ms`; `3` lần điều tiết admission | Dung lượng giữ chỗ về `0` sau xóa |
| Cụm HA (`:18090`) `10 GiB` | `10.240 MiB` (`1.280 × 8 MiB`, `concurrency = 4`, `RF = 2`) | Upload `317,500 s` (**`32,25 MiB/s`**); Finalize `422,422 s`; Download `331,391 s` (**`30,90 MiB/s`**) | Download TTFB **`157,0 ms`**; tải hỗn hợp (`Range` + upload + dashboard) **`2,172 s`** (`p50 = 78,0 ms`, `p95 = 250,0 ms`) | Dung lượng giữ chỗ về `0` sau xóa |

Diễn biến mức tiêu thụ RAM vật lý (`RSS`) đo trên từng tiến trình trong kịch bản truyền tệp `1 GiB` được minh họa trên Hình 3.1. Dù tổng lượng dữ liệu truyền và nhân bản đạt `2 GiB` vật lý (`RF = 2`), các dịch vụ `API` và `Internal` giữ nguyên quanh `88,4–89,2 MiB`, `Transfer` tăng nhẹ từ `76,2 MiB` lên tối đa `97,1 MiB`, `Worker` giữ ở mức `91,8–99,6 MiB`, còn ba `Storage Node` chỉ chiếm `14,5–14,7 MiB`. Xu hướng đi ngang dưới ngưỡng `100 MiB` trên toàn bộ tiến trình xác nhận thiết kế bộ đệm hữu hạn `<= 256 KiB/block` loại bỏ hoàn toàn tình trạng phình RAM theo kích thước tệp.

![Hình 3.1. Mức tiêu thụ bộ nhớ vật lý (RSS) theo tiến trình khi truyền tệp 1 GiB (RF = 2)](images/hinh-3-1-bieu-do-rss.png)

## 3.3. Kết luận đối chiếu mục tiêu và hướng phát triển

Đối chiếu trực tiếp ba mục tiêu và các tiêu chí của một hệ phân tán đặt ra ở Phần I với kết quả thiết kế (Phần II) và thực nghiệm (Phần III), hệ thống đã giải quyết khép kín toàn bộ yêu cầu trọng tâm như tổng kết trong Bảng 3.7.

*Bảng 3.7. Đối chiếu mục tiêu hệ phân tán, cơ chế kiến trúc và bằng chứng thực nghiệm*

| Tiêu chí hệ phân tán / Mục tiêu | Cơ chế kiến trúc và cài đặt đã áp dụng | Bằng chứng kiểm chứng thực tế |
|---|---|---|
| Truyền tải tệp lớn, resumable và RAM $O(1)$ | Tách Control/Data Plane, Web Worker SHA-256, `Idempotency-Key`, khối `<= 256 KiB` và hàng đợi `2 block/replica` | Thông lượng `1 GiB` (`43,60 MiB/s`) và `10 GiB` (`32,25 MiB/s`); toàn bộ RSS dưới `100 MiB` (Hình 3.1); Browser E2E đạt `5/5` |
| Tính trong suốt và sẵn sàng cao (`HA`) | `edge-lb` + `2×HAProxy Ingress` (phân giải DNS động, `retries 0`) + nhân đôi dịch vụ + `Patroni/etcd` đồng bộ chặt | Vượt qua sự cố dừng `ingress-1` và nửa cụm cùng lúc; diễn tập failover DB đạt `RPO = 0`, `RTO 24,265–26,360 s`, zero split-brain |
| Tính nhất quán và chịu lỗi lưu trữ | Fencing 3 tầng (thế hệ, định danh ổ đĩa, kỷ nguyên phục hồi), khóa thứ tự cố định, `RF = 2` khác domain, sửa chữa/rà soát tự động và khóa đọc | `184/184` ca kiểm thử tích hợp đạt; tải hỗn hợp đa luồng không rò dung lượng giữ chỗ; tổng giữ chỗ trở về `0` sau xóa trên mọi phép đo |
| Phục hồi thảm họa và khả năng quan sát | Sao lưu CSDL trực tuyến + WAL PITR + phục hồi hai pha (khóa bảo trì và cách ly); API chỉ đọc + `/metrics` | WAL PITR đạt `RTO = 2,563 s`; phục hồi trọn vòng sau PITR và thu hồi dữ liệu cách ly đạt; dashboard `p50 = 62,5–93,0 ms` dưới tải hỗn hợp |

Trên nền tảng giao thức và hạ tầng đã chuẩn hóa, hệ thống có thể tiếp tục phát triển mở rộng theo ba hướng thực tiễn:

1. Tách kho lưu trữ nhật ký WAL sang hệ thống lưu trữ đối tượng chuyên dụng độc lập và tích hợp phần cứng giám sát (*watchdog*) cấp máy chủ cho cơ chế cô lập nút lỗi tự động của Patroni ở quy mô vận hành lớn.
2. Tích hợp hệ thống thu thập tập trung Prometheus kết hợp bảng điều khiển Grafana phục vụ lưu trữ lịch sử chỉ số hiệu năng dài hạn và thiết lập cảnh báo tự động theo ngưỡng độ trễ hay tỷ lệ `CORRUPT`/`MISSING`.
3. Bổ sung tầng định danh người dùng, không gian tên (*namespace*) đa đối tượng thuê và mã hóa dữ liệu phía client khi mở rộng từ mô hình kho dùng chung nội bộ sang dịch vụ lưu trữ nhiều người dùng.
