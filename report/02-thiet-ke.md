# PHẦN II. BẢN THIẾT KẾ SẢN PHẨM VÀ GIẢI THÍCH

## 2.1. Kiến trúc tổng thể (HLD) và phân bổ dịch vụ

Hệ thống lưu trữ tệp phân tán được thiết kế theo kiến trúc tách biệt rạch ròi ba nhóm trách nhiệm: luồng điều phối (*Control Plane*) gồm các dịch vụ `API` và `Internal`, luồng truyền dữ liệu nhị phân (*Data Plane*) qua dịch vụ `Transfer`, và luồng xử lý nền bất đồng bộ do `Worker` đảm nhiệm. Toàn bộ trạng thái tệp, danh mục mảnh ghép, quyền đọc và sổ cái dung lượng tập trung tại cụm cơ sở dữ liệu `PostgreSQL 16`, còn dữ liệu nhị phân bất biến lưu trực tiếp trên các nút lưu trữ (`Storage Node`) thuộc nhiều miền lỗi độc lập. Hình 2.1 mô tả kiến trúc tổng quan (*High-Level Design*, viết tắt là HLD) giữa trình duyệt, lớp `Ingress`, các tiến trình nghiệp vụ và tầng lưu trữ vật lý.

![Hình 2.1. Sơ đồ kiến trúc tổng quan (HLD) hệ thống lưu trữ tệp phân tán](images/hinh-2-1-hld-kien-truc.png)

Trên Hình 2.1, lớp `Ingress` đóng vai trò cổng vào duy nhất cho cả ứng dụng web và yêu cầu API. Các đường dẫn điều phối dạng JSON như tạo phiên tải lên, truy vấn danh sách tệp hoặc quan sát cụm được định tuyến tới `API`, trong khi các yêu cầu truyền byte dung lượng lớn (`PUT` từng phần và `GET`/`HEAD` tải xuống) đi thẳng tới `Transfer` với cấu hình tắt bộ đệm và không tự động phát lại đối với đường truyền ghi. Các tuyến điều phối nội bộ và đầu ra đo lường bị chặn ngay tại biên công khai bằng mã `404` để bảo vệ ranh giới điều khiển.

Để đáp ứng yêu cầu sẵn sàng cao không điểm lỗi đơn ở cả tầng cổng vào lẫn tầng cơ sở dữ liệu, hệ thống bổ sung topo triển khai nhân đôi theo mô hình thể hiện trên Hình 2.2. Trước cặp máy chủ `HAProxy` ở lớp `Ingress` có thêm lớp cân bằng tải L4 (`edge-lb`) phân phối kết nối TCP. Phía sau lớp ứng dụng nhân đôi (`2×Web`, `2×API`, `2×Internal`, `2×Transfer`, `2×Worker`), lưu lượng cơ sở dữ liệu đi qua hai bộ định tuyến `pg-router` tới cụm 3 nút `Patroni 4.0.4` gắn `PostgreSQL 16.16` và cụm đồng thuận 3 nút `etcd v3.5.17`. Vai trò chi tiết và cấu hình cổng tham chiếu giữa hai chế độ triển khai (cụm chuẩn và cụm sẵn sàng cao HA) được tổng hợp trong Bảng 2.1; toàn bộ số lượng nút và cổng kết nối đều có thể tham số hóa khi triển khai.

![Hình 2.2. Kiến trúc triển khai sẵn sàng cao với Patroni, etcd và hai lớp HAProxy](images/hinh-2-2-topo-ha-dong-bo.png)

*Bảng 2.1. Vai trò các thành phần dịch vụ và cấu hình cổng mặc định*

| Thành phần | Quy mô (Chuẩn / HA) | Cổng dịch vụ (mặc định) | Trách nhiệm chính trong kiến trúc |
|---|---|---|---|
| Edge L4 & Ingress (`HAProxy 3.0` / `Nginx`) | `1` / `1 + 2` | `:80` / tùy cấu hình công khai | Phân tách luồng JSON và streaming bytes, active healthcheck `/health/live`, chặn tuyến nội bộ |
| Giao diện Web (`Nginx` + React 19) | gộp Ingress / `2` | `:80` (nội bộ) | Phục vụ gói tĩnh giao diện, chạy Web Worker băm SHA-256 và giữ nhật ký tải lên |
| Public `API` (`FastAPI`) | `1` / `2` | `:8080` (nội bộ) | Khởi tạo phiên theo `Idempotency-Key`, danh mục tệp cursor, xóa logic, API quan sát cụm |
| `Internal API` (`FastAPI`) | `1` / `2` | `:8080` (nội bộ) | Cấp phát hoặc gia hạn `upload_parts`, xác nhận `STORED` và quản lý `download_leases` |
| `Transfer` (`FastAPI`) | `1` / `2` | `:8080` (nội bộ) | Truyền dòng hai chiều HTTP ↔ gRPC theo block `<= 256 KiB`, `Range`/`ETag`, failover kết nối API |
| `Worker` (Python process) | `1` / `2` | `:8080` (metrics/health) | Xử lý `FINALIZE`, `RECONCILE`, `CLEANUP`, `HEALTH`, `REPAIR` và `SCRUB` có lease DB |
| `Storage Node` (Python gRPC) | `>= 3` (theo số miền lỗi) | Tùy cấu hình (`50061+`) | Lưu chunk POSIX bất biến, đối soát nguyên tử trên SQLite WAL local ledger đa miền lỗi |
| Cụm `PostgreSQL 16` (`Patroni + etcd`) | `1` PG / `3×PG + 3×etcd + 2×Router` | `:5432`, `:8008`, `:2379` | Lưu nguồn sự thật trạng thái và sổ cái dung lượng với cơ chế sao chép đồng bộ chặt |

## 2.2. Thiết kế dữ liệu phân tán và hợp đồng giao tiếp

### 2.2.1. Lược đồ cơ sở dữ liệu PostgreSQL và SQLite local ledger

Hệ thống không lưu dữ liệu tệp trong cơ sở dữ liệu quan hệ mà dùng `PostgreSQL 16` làm nguồn sự thật duy nhất cho vòng đời tệp, danh mục mảnh ghép, sổ cái dung lượng và hàng đợi công việc. Mọi dịch vụ đều không xóa vật lý các bản ghi lịch sử khi cụm đang hoạt động để giữ khả năng kiểm toán và ngăn tái sử dụng định danh cũ. Song song với `PostgreSQL`, mỗi `Storage Node` duy trì một sổ cái `SQLite` cục bộ ở chế độ nhật ký `WAL` đồng bộ chặt kèm khóa tệp vật lý trên ổ đĩa để bảo đảm mỗi thao tác đổi tên tệp tạm thành chunk chính đều gắn với ghi nhận bền vững cục bộ. Hình 2.3 thể hiện mối liên kết thực thể giữa các bảng trung tâm ở `PostgreSQL` và sổ cái `SQLite` tại nút lưu trữ.

![Hình 2.3. Sơ đồ thực thể – liên kết (ERD) tổng quát PostgreSQL 16 và SQLite local ledger](images/hinh-2-3-erd-tong-quat.png)

Cụm bảng nghiệp vụ trên `PostgreSQL` gồm 14 bảng dữ liệu và một bảng theo dõi phiên bản migration có checksum toàn vẹn. Để tránh khóa chéo (*deadlock*) khi nhiều tiến trình đồng thời xác nhận phần tệp, giải phóng dung lượng hoặc sửa chữa bản sao, mọi giao dịch cập nhật đa bảng phải tuân thủ thứ tự khóa dòng cố định từ bộ đếm tiếp nhận, hồ sơ tệp và phiên tải lên, danh sách phần dữ liệu, ngân sách nút lưu trữ đến bản ghi cấp phát và lượt ghi. Toàn bộ tác vụ mạng hoặc vào/ra đĩa đều thực hiện ngoài giao dịch `PostgreSQL`, còn thời hạn của các khóa tạm luôn đối chiếu trực tiếp với đồng hồ máy chủ cơ sở dữ liệu. Bảng 2.2 tổng hợp vai trò các nhóm bảng cốt lõi và bất biến dữ liệu bắt buộc.

*Bảng 2.2. Danh mục nhóm bảng cơ sở dữ liệu cốt lõi và bất biến ràng buộc*

| Nhóm dữ liệu | Các bảng đại diện | Bất biến và ràng buộc trọng tâm |
|---|---|---|
| Kiểm soát cụm và phiên bản | `cluster_control`, bảng phiên bản schema | Khóa một dòng duy nhất giữ định danh không gian tên, kỷ nguyên phục hồi và chế độ vận hành; từ chối khởi động nếu lệch cấu hình ngoài CSDL |
| Tệp và danh mục mảnh ghép | `files`, `manifest_parts` | Trạng thái `AVAILABLE` bắt buộc khớp mã băm SHA-256 toàn tệp; đánh chỉ mục theo thời gian tạo và mã tệp phục vụ phân trang con trỏ |
| Phiên tải lên và chống lặp | `upload_sessions`, `upload_parts`, `idempotency_records` | Một cặp khóa chống lặp chỉ gắn một phiên duy nhất suốt vòng đời không gian tên; kích thước và SHA-256 từng phần cố định ngay từ lượt cấp phát đầu |
| Sổ cái nút và cấp phát | `storage_nodes`, `node_incarnations`, `node_budgets`, `allocations`, `write_attempts`, `node_health_polls` | Mỗi nút có tối đa một định danh ổ đĩa đang hoạt động; tổng dung lượng đã giữ chỗ không vượt ngưỡng cho phép; không xóa dòng cấp phát để kiểm toán |
| Điều phối nền và khóa đọc | `jobs`, `download_leases`, `admission_counters` | Không cho phép xếp trùng công việc nền chưa kết thúc; giữ khóa đọc tạm thời chặn xóa vật lý chunk đang có người tải |
| Sổ cái cục bộ tại Storage | `node_identity`, `maintenance`, `allocations` (SQLite) | Chỉ xác nhận lưu thành công khi kích thước và mã băm thực tế khớp đặc tả; chỉ bật cờ hoàn tất dọn dẹp sau khi xóa xong trên đĩa |

### 2.2.2. Hợp đồng giao tiếp REST và gRPC streaming

Tầng giao tiếp chia hai lớp rõ rệt: client bên ngoài trao đổi với `API` và `Transfer` qua chuẩn HTTP/REST, trong khi giao tiếp truyền byte nội bộ giữa `Transfer`/`Worker` và các `Storage Node` sử dụng `gRPC` qua gói hợp đồng Protobuf `dfs.storage.v2` (`StorageService`). Bảng 2.3 tóm tắt các nhóm đường dẫn HTTP công khai và nội bộ, còn Bảng 2.4 đặc tả bảy thủ tục RPC tại nút lưu trữ.

*Bảng 2.3. Tổng hợp nhóm giao diện lập trình ứng dụng REST công khai và nội bộ*

| Nhóm đường dẫn | Dịch vụ tiếp nhận | Phương thức chính | Chức năng và quy tắc biên |
|---|---|---|---|
| Cấu hình và quan sát cụm | `API` (Public) | `GET /api/v2/config`, `/cluster`, `/nodes`, `/jobs` | Trả cấu hình baseline, trạng thái nút/chunk và hàng đợi job bằng giao dịch `READ COMMITTED READ ONLY` không xin khóa dòng |
| Phiên tải lên và xác nhận hoàn tất | `API` (Public) | `POST /api/v2/uploads`, `GET .../uploads/{id}`, `/parts`, `POST .../complete`, `.../abort` | Bắt buộc `Idempotency-Key` UUID; phân trang `parts` theo `after_index`; trả `202` khi chuyển `FINALIZING` hoặc `ABORTED` |
| Danh mục tệp và xóa logic | `API` (Public) | `GET /api/v2/files`, `/files/{id}`, `/chunks`, `DELETE /api/v2/files/{id}` | Danh sách chỉ trả tệp `AVAILABLE`; truy vấn chunk ưu tiên bản sao khỏe trong hạn mức `RF`; lệnh xóa trả `202` hoặc `200` |
| Truyền tải dòng nhị phân | `Transfer` (Public) | `PUT /api/v2/uploads/{id}` (`/parts/{idx}`), `HEAD` / `GET` `/api/v2/files/{id}` (`/download`) | Đọc ghi streaming theo block hữu hạn, bắt buộc `X-Part-SHA256` khi tải lên, hỗ trợ `HTTP Range` (`206`) và `ETag`/`If-Range` |
| Điều phối trạng thái nội bộ | `Internal` (Nội bộ) | `POST /internal/v2/uploads/...` (`claim`, `renew`, `confirm`, `uncertain`) và `/downloads/...` | Chặn truy cập từ public `Ingress` (`404`); giữ chỗ dung lượng, ghi nhận lỗi không rõ và quản lý `download_leases` |
| Giám sát tiến trình và đo lường | Cả 4 vai trò dịch vụ | `GET /health/live`, `/health/ready`, `/metrics` | Xuất chỉ số Prometheus theo từng vai trò với cổng giới hạn đồng thời riêng (`< 4`) tránh nghẽn luồng người dùng |

*Bảng 2.4. Đặc tả bảy thủ tục gRPC trong gói `dfs.storage.v2`*

| Tên thủ tục RPC | Kiểu luồng | Tham số và hành vi bất biến |
|---|---|---|
| `PrepareAllocation` | Unary | Kiểm tra phạm vi nút (không gian tên, kỷ nguyên, mã nút, định danh ổ đĩa) và đặc tả chunk; ghi bền trạng thái chuẩn bị kèm số thế hệ mới |
| `StoreChunk` | Client-streaming | Khung đầu gửi thông tin đặc tả, các khung sau gửi từng khối dữ liệu (`<= 256 KiB`) nối tiếp offset; chỉ xác nhận đã lưu sau khi đồng bộ đĩa và đổi tên nguyên tử |
| `GetChunk` | Server-streaming | Kiểm tra bản sao ở trạng thái đã lưu và khớp đặc tả; phát khung thông tin đầu, các khối dữ liệu và phần kết chứa kích thước cùng SHA-256 thực tế |
| `InspectAllocation` | Unary | Truy vấn trạng thái thực tế của một bản ghi cấp phát tại nút lưu trữ để `Worker` khôi phục kết quả khi bị mất phản hồi xác nhận |
| `DeleteAllocation` | Unary | Ghi bền dấu hủy trước khi xóa tệp trên đĩa và đồng bộ thư mục; chỉ xác nhận hoàn tất dọn dẹp sau khi xóa xong |
| `HealthCheck` | Unary | Báo cáo trạng thái ghi được, cờ yêu cầu phục hồi, dung lượng đĩa thực tế, tổng byte đã chốt và byte tạm |
| `ListAllocations` | Unary phân trang | Quét danh mục bản sao cục bộ theo con trỏ tuần tự (`1..1000` bản ghi/lượt) phục vụ đối soát khi nút gia nhập lại hoặc sau khôi phục |

## 2.3. Giải thích các cơ chế xử lý phân tán trọng tâm

### 2.3.1. Truyền tải streaming có tiếp tục và kiểm soát bộ nhớ hữu hạn

Khi người dùng chọn tệp trên trình duyệt, Web Worker đọc tuần tự từng phần `8 MiB` để tính trước mã băm SHA-256 của từng phần và mã băm toàn tệp mà không làm treo giao diện hay nạp toàn bộ tệp vào bộ nhớ JavaScript. Tiến trình tạo phiên tải lên bắt buộc gửi kèm khóa chống lặp (`Idempotency-Key`) để các yêu cầu gửi lại do nghẽn mạng không tạo hai bản ghi tệp trùng lặp. Khi client truyền dữ liệu từng phần, dịch vụ `Transfer` áp dụng cơ chế kiểm soát đầu vào (*admission*) theo từng tiến trình gồm hai nhóm luồng cho yêu cầu mới và tiến trình đang chạy dở (tổng trần mặc định `32`, tối thiểu `8` và tối đa `24` cho mỗi nhóm) nhằm ngăn lưu lượng tải mới làm tắc nghẽn các yêu cầu xác nhận hoàn tất hoặc giải phóng tài nguyên. Hình 2.4 minh họa đầy đủ chu trình tải lên, xác nhận và nhánh phục hồi khi mất kết nối.

![Hình 2.4. Luồng upload streaming có tiếp tục và kiểm soát bộ nhớ hữu hạn](images/hinh-2-4-streaming-upload-resume.png)

Trong quá trình truyền, `Transfer` đọc thân yêu cầu HTTP theo từng khối tối đa `256 KiB` và đẩy qua hàng đợi hữu hạn tối đa `2 block` cho mỗi bản sao gRPC song song tới `RF = 2` nút thuộc hai miền lỗi khác nhau. Nếu một nút lưu trữ ghi chậm, hàng đợi đầy lập tức tạo áp lực ngược (*backpressure*) hãm tốc độ đọc từ socket HTTP, nhờ đó giữ mức chiếm RAM ở ngưỡng $O(\text{buffer})$ ổn định ngay cả với tệp `10 GiB`. Tại phía nhận, `Storage Node` ghi xuống tệp tạm, ép đồng bộ dữ liệu xuống đĩa, kiểm tra lại điều kiện thế hệ rồi đổi tên nguyên tử sang vị trí lưu trữ chính thức, đồng bộ thư mục và cuối cùng mới cập nhật sổ cái SQLite sang trạng thái đã lưu (`STORED`). Nếu kết nối đứt giữa chừng, trình duyệt đối chiếu chữ ký SHA-256 đã lưu cục bộ, truy vấn danh sách các phần đã xác nhận trên máy chủ và chỉ gửi tiếp những phần còn thiếu. Nếu RPC gặp timeout hoặc mất phản hồi sau khi gửi dữ liệu, `Transfer` báo trạng thái chưa rõ về tầng điều phối nội bộ, giữ nguyên dung lượng đã giữ chỗ để `Worker` đối soát trực tiếp với nút lưu trữ thay vì xóa nhầm dữ liệu thật trên đĩa.

Ở chiều tải xuống, dịch vụ `Transfer` thực thi giao thức streaming từ `Storage Node` qua gRPC và hỗ trợ `HTTP Range` (`206 Partial Content`, `If-Range`, `ETag`). Trước khi mở luồng byte, `Transfer` lấy một khóa đọc ngắn hạn tại `Internal API` và định kỳ gia hạn trong lúc client đọc dữ liệu chậm. Nhờ khóa đọc này, nếu một client khác gửi lệnh `DELETE` trong khi tệp đang được tải xuống, hệ thống ẩn tệp khỏi danh mục công khai ngay lập tức (`DELETING`) nhưng tiến trình dọn dẹp của `Worker` tạm hoãn xóa vật lý trên nút lưu trữ tới khi mọi khóa đọc hết hạn hoặc kết thúc, bảo đảm phiên tải đang chạy không bị đứt quãng giữa chừng.

### 2.3.2. Kiểm soát đồng thời, fencing ba tầng và sổ cái dung lượng

Để ngăn các luồng xử lý chạy lệch nhịp ghi đè hoặc xóa nhầm dữ liệu trong môi trường bất đồng bộ, hệ thống kết hợp ba lớp chặn (*fencing*) độc lập theo phạm vi tài nguyên, minh họa trên Hình 2.5.

![Hình 2.5. Cơ chế Fencing ba tầng và bất biến sổ cái dung lượng](images/hinh-2-5-fencing-ba-tang.png)

Lớp thứ nhất là biến đếm thế hệ (`generation`) gắn với từng bản ghi cấp phát. Mỗi lần một phần tệp được cấp phát mới hoặc chuyển sang lượt thử lại, giá trị thế hệ tăng lên đơn điệu. Nếu một luồng truyền cũ bị treo mạng gửi dữ liệu chậm tới `Storage Node` sau khi hệ thống đã mở cấp phát với thế hệ lớn hơn hoặc đã ghi dấu hủy (`DELETED`), nút lưu trữ từ chối ngay khung dữ liệu trễ, không để hai tệp tạm ghi chồng lên cùng một vị trí. Lớp thứ hai là định danh ổ đĩa (`node_incarnation`, mã UUID riêng cho từng volume vật lý), giúp phát hiện ngay kịch bản mất ổ đĩa cũ và gắn ổ đĩa trống mới dưới cùng định danh nút; nút có định danh lệch với `PostgreSQL` lập tức bị chuyển sang trạng thái cách ly (`QUARANTINED`). Lớp thứ ba là kỷ nguyên phục hồi (`recovery_epoch`) lưu trong cấu hình bên ngoài cơ sở dữ liệu; mọi dịch vụ và nút lưu trữ chỉ sẵn sàng khi khớp đúng kỷ nguyên hoạt động hiện hành, chặn toàn bộ yêu cầu từ kỷ nguyên cũ bằng mã lỗi `503`.

Gắn chặt với ba lớp *fencing* là bất biến sổ cái dung lượng. Khi phân bổ chỗ ghi, bộ đếm dung lượng đã giữ chỗ trên bảng ngân sách nút tăng lên nguyên tử ngay trước khi gọi RPC. Dù quá trình ghi gặp lỗi mạng, hết hạn phiên hay người dùng chủ động hủy hoặc xóa, hệ thống chuyển bản sao sang trạng thái chờ thu hồi (`DELETE_PENDING`) và giữ nguyên phần dung lượng đã tính. Chỉ khi tiến trình `Worker` gửi lệnh xóa tới nút lưu trữ, nút hoàn tất xóa tệp vật lý, ghi bền cờ hoàn tất dọn dẹp và trả xác nhận xóa hợp lệ thì giao dịch cơ sở dữ liệu mới giải phóng bản sao (`RELEASED`) và hoàn trả phần dung lượng đã giữ.

### 2.3.3. Nhân bản theo miền lỗi, phát hiện sai lệch và tự phục hồi

Khi phân bổ bản sao cho một chunk hoặc tái tạo dữ liệu bị hỏng, bộ chọn vị trí lọc các nút đang bật phục vụ, có trạng thái sức khỏe hoạt động (`ACTIVE`), định danh ổ đĩa trùng khớp và đủ dung lượng khả dụng, đồng thời bắt buộc số lượng miền lỗi phân biệt tối thiểu bằng `2`. Tiến trình nền `Worker` liên tục vận hành vòng lặp điều phối công bằng nhiều nhóm việc nền (hoàn tất tệp, đối soát lỗi, thu hồi dung lượng, thăm dò sức khỏe, sửa chữa và rà soát toàn vẹn) với trần khe thực thi hữu hạn và bộ đệm chia sẻ băng thông đọc (`64 MiB/s` mặc định) để công việc nền không làm nghẽn lưu lượng của người dùng.

Chu trình thăm dò sức khỏe lấy việc kiểm tra theo cơ chế hàng đợi không chặn giữa nhiều tiến trình nền và cấp số thế hệ kiểm tra tăng dần để loại bỏ kết quả phản hồi đến trễ. Một nút chỉ chuyển dần từ trạng thái hoạt động sang nghi ngờ (`SUSPECTED`) rồi ngừng phục vụ (`DOWN`) sau đủ ngưỡng lỗi liên tiếp và chỉ trở lại phục vụ khi khớp lại định danh ổ đĩa lúc tái gia nhập. Khi một nút mất kết nối dài hoặc tác vụ rà soát định kỳ phát hiện bản sao bị mất (`MISSING`) hay hỏng checksum trên đĩa (`CORRUPT`), tác vụ sửa chữa tự động sao chép dữ liệu từ bản sao lành còn lại sang một nút khỏe mạnh thuộc miền lỗi còn thiếu, xác minh lại SHA-256 trước khi cập nhật sổ cái. Nếu người dùng xóa tệp trong lúc đang sửa chữa, kiểm tra nguyên tử phát hiện trạng thái đang xóa (`DELETING`) sẽ đóng công việc sửa chữa an toàn mà không hồi sinh tệp đã xóa.

### 2.3.4. Sẵn sàng cao đồng bộ và phục hồi thảm họa

Ở tầng dữ liệu, cụm ba nút `Patroni + etcd + PostgreSQL 16` cấu hình ở chế độ nhân bản đồng bộ chặt với tối thiểu một nút dự phòng luôn bám sát và độ trễ tối đa cho phép khi chuyển đổi dự phòng bằng `0`. Cơ chế này bảo đảm mọi giao dịch xác nhận phiên, chốt danh mục hoặc cấp phát dung lượng đều phải đồng bộ sang ít nhất một nút dự phòng trước khi trả về thành công cho ứng dụng. Hình 2.6 trình bày hai cơ chế phối hợp giữ tính toàn vẹn dữ liệu ở tầng hạ tầng: chuyển đổi dự phòng HA đồng bộ và quy trình phục hồi theo mốc thời gian.

![Hình 2.6. Chuyển đổi dự phòng đồng bộ và phục hồi Recovery Epoch hai pha](images/hinh-2-6-ha-failover-pitr.png)

Như thể hiện ở nhánh A của Hình 2.6, khi nút chính gặp sự cố ngắt tiến trình đột ngột hoặc cô lập mạng, cụm `etcd` thu hồi khóa sau `TTL = 20 s`, thăng cấp nút dự phòng đồng bộ có độ trễ bằng `0` lên làm nút chính mới, đồng thời `HAProxy pg-router` lập tức đóng toàn bộ các phiên kết nối cũ và nút chính cũ tự hạ vai trò tránh *split-brain*. Ở phía ứng dụng, bộ gọi HTTP nội bộ giữa các dịch vụ hỗ trợ danh sách nhiều địa chỉ nguồn và chỉ chuyển sang nút dự phòng khi lỗi TCP xảy ra trước khi gửi byte đầu tiên để không bao giờ phát lại nhầm thao tác ghi chưa rõ kết quả; đồng thời hàm kết nối cơ sở dữ liệu chủ động kiểm tra trạng thái nhân bản đồng bộ thực tế và trả lỗi `503` từ chối ghi nếu toàn bộ nút dự phòng ngừng hoạt động, tuyệt đối không tự hạ cấp sang bất đồng bộ.

Ở nhánh B của Hình 2.6, khi cần đưa cơ sở dữ liệu quay về thời điểm $T_1$ bằng bản sao lưu trực tuyến và kho lưu trữ các phân đoạn WAL, quy trình khôi phục cụm tuân thủ nguyên tắc đóng an toàn (*fail-closed*). Cơ sở dữ liệu khôi phục bị ép về chế độ khóa bảo trì (`RECOVERING`) để chặn mọi truy cập đọc ghi theo kỷ nguyên cũ. Tiếp đó, cụm thực hiện cấp kỷ nguyên phục hồi mới qua hai pha: Pha 1 khóa bảo trì từng `Storage Node` bằng khóa tệp độc quyền trên ổ đĩa, đối chiếu danh mục tệp tại mốc $T_1$ để nhận lại các chunk còn nguyên vẹn, lên lịch sửa chữa các tệp thiếu bản sao và giữ nguyên ở trạng thái cách ly mọi chunk phát sinh sau $T_1$ (không tự ý xóa nhầm cũng như không công bố ra danh mục); Pha 2 kích hoạt kỷ nguyên mới trên các nút đã đối soát, tính lại toàn bộ dung lượng đang giữ chỗ cùng bộ đếm tiếp nhận, mở lại chế độ hoạt động bình thường (`ACTIVE`) và cho phép quản trị viên dọn các phần cách ly bằng lệnh thu hồi tường minh khi đã xác nhận an toàn.

## 2.4. Lựa chọn công nghệ, đánh đổi kiến trúc và ma trận xử lý sự cố

Mỗi lựa chọn công nghệ trong kiến trúc đều gắn với ràng buộc về tính đúng đắn, khả năng kiểm soát đồng thời và chi phí vận hành của một hệ thống lưu trữ phân tán. Bảng 2.5 đối chiếu các lựa chọn chính cùng phương án thay thế và lý giải đánh đổi tương ứng, còn Bảng 2.6 tổng hợp toàn bộ cơ chế phát hiện và xử lý cho bảy tình huống sự cố trọng yếu.

*Bảng 2.5. Ngăn xếp công nghệ, phương án đối chiếu và đánh đổi kiến trúc*

| Thành phần | Công nghệ lựa chọn | Phương án đối chiếu | Căn cứ lựa chọn và đánh đổi thiết kế |
|---|---|---|---|
| CSDL Metadata và HA | `PostgreSQL 16.16` + `Patroni 4.0.4` + `etcd v3.5.17` | Nhân bản bất đồng bộ hoặc CSDL NoSQL (`MongoDB`) | Hỗ trợ khóa dòng theo thứ tự cố định, chỉ mục từng phần, đồng hồ tập trung trên máy chủ CSDL và chế độ đồng bộ chặt (`RPO = 0`), chấp nhận từ chối ghi `503` khi mất toàn bộ standby |
| Giao tiếp nội bộ lưu trữ | `gRPC` streaming (`dfs.storage.v2`, `Protobuf`) | HTTP/REST multipart giữa các dịch vụ | Giữ luồng hai chiều trên HTTP/2 với từng khung dữ liệu `<= 256 KiB` và hợp đồng tường minh; đổi lại cần bộ sinh stub và quản lý deadline RPC chặt |
| Lưu trữ cục bộ Storage | `SQLite` (`WAL` đồng bộ chặt) + tệp POSIX | Lưu tệp thô trên đĩa không có sổ cái cục bộ | Khóa định danh cấp phát, số thế hệ, dấu hủy và trạng thái hoàn tất dọn dẹp bền vững ngay tại nút mà không tăng độ phức tạp bằng dịch vụ DB thứ hai |
| Lớp cổng vào và định tuyến | `HAProxy 3.0` (phân giải DNS động, không phát lại đường ghi) | Nginx open-source `upstream` cố định IP | Tự cập nhật địa chỉ IP các thực thể dịch vụ khi khởi động lại, có kiểm tra sức khỏe độc lập và ngắt phiên nút chính cũ tại lớp DB router |
| Giao diện và băm phía client | `React 19`, `Vite 6`, `TanStack Query 5`, Web Worker | Tính hash ở luồng UI chính hoặc gửi thẳng không băm trước | Tính SHA-256 nhiều GiB ngoài luồng UI không gây giật giao diện và chặn nhầm tệp khi khôi phục truyền ngay tại trình duyệt |

*Bảng 2.6. Ma trận xử lý các tình huống lỗi và tranh chấp phân tán*

| Tình huống sự cố | Cơ chế phát hiện | Cơ chế xử lý và fencing | Bất biến được bảo toàn |
|---|---|---|---|
| Đứt mạng hoặc restart client giữa lúc upload | Mất kết nối HTTP, nhật ký cục bộ trình duyệt và danh sách phần đã lưu | Web Worker khớp SHA-256 tệp chọn lại, chỉ gửi tiếp các phần còn thiếu | Không ghi trùng hoặc ghép nhầm nội dung tệp khác vào phiên cũ |
| Timeout RPC hoặc ngắt `Transfer` trước xác nhận | Hết hạn giữ chỗ hoặc nhận báo chưa rõ kết quả | Chuyển đối soát; `Worker` kiểm tra thực tế trên nút lưu trữ và tăng thế hệ nếu thử lại | Không hoàn trả nhầm dung lượng giữ chỗ và không ghi chồng hai tệp tạm |
| Đĩa Storage đầy khi ghi hoặc xóa | Lỗi hết dung lượng đĩa khi lưu chunk hoặc kiểm tra dung lượng trống | Từ chối xác nhận thành công, giữ nguyên dung lượng đã giữ chỗ, chặn ghi mới tới nút lỗi | Không xác nhận giả dữ liệu và bảo toàn sổ cái đối chiếu |
| Chết nút lưu trữ hoặc hỏng bit âm thầm | Thăm dò sức khỏe (`3` lần lỗi → ngừng phục vụ) và rà soát checksum | Đọc dự phòng qua bản sao lành cùng `RF`; `Worker` tự bù sang miền lỗi khác | Duy trì đủ `RF = 2` trên hai miền lỗi khác nhau |
| Xung đột `DELETE` khi đang đọc hoặc đang sửa chữa | Kiểm tra khóa đọc còn hiệu lực và trạng thái tệp | Hoãn xóa vật lý tới khi hết khóa đọc; đóng công việc sửa chữa nếu tệp đã chuyển sang trạng thái xóa | Phiên tải xuống đang chạy hoàn tất đủ bytes, tệp đã xóa không hồi sinh |
| Ngắt đột ngột hoặc cô lập mạng nút chính DB | Mất khóa `etcd` theo TTL, `HAProxy` đóng phiên cũ | Bầu nút dự phòng đồng bộ lag `0` làm nút chính; nút cũ tự tắt và đồng bộ lịch sử khi nối lại | `RPO = 0` không mất giao dịch đã xác nhận và không phát sinh split-brain |
| Phục hồi DB về quá khứ (`PITR`) lệch dữ liệu đĩa | Kiểm tra chế độ cụm và kỷ nguyên phục hồi | Chặn `503`, chạy quy trình đối soát khôi phục hai pha để nhận lại bản sao `<= T1` và cách ly phần phát sinh sau | Không hồi sinh tệp đã xóa và không tự xóa nhầm dữ liệu vô chủ |

## 2.5. Giao diện vận hành và quan sát cụm

Giao diện quản trị xây dựng trên nền `React 19` cung cấp ba màn hình chính phục vụ thao tác trực tiếp với kho lưu trữ và giám sát tình trạng cụm theo thời gian thực. Hình 2.7 thể hiện màn hình Kho tệp (`/`), hiển thị danh sách tệp đã `AVAILABLE` phân trang theo cursor, trạng thái xác minh SHA-256, dung lượng đã dùng trên thanh bên và nút mở hộp thoại tải lên hỗ trợ kéo thả toàn cửa sổ kèm thanh dock theo dõi tiến độ ba bước (*Kiểm tra*, *Truyền tải*, *Xác minh*).

![Hình 2.7. Giao diện kho tệp dùng chung và trạng thái cụm tại trang chủ](images/hinh-2-7-giao-dien-kho-tep.png)

Khi chọn một tệp từ danh sách hoặc mở trang chi tiết (`/files/:fileId`), hệ thống trình bày thông tin toàn vẹn gồm kích thước, SHA-256 toàn tệp, `File ID`, `Version ID` và bảng phân bổ từng chunk qua các miền lỗi như minh họa trên Hình 2.8. Trên mẫu tệp `distributed-dataset-20mib.bin` (`20 MiB`), ba mảnh `Phần #0` (`8 MiB`), `Phần #1` (`8 MiB`) và `Phần #2` (`4 MiB`) đều đạt trạng thái `2/2 bản sao khỏe` (`Đã xác minh`) phân tán trên `node-1` (`domain-a`) và `node-2` (`domain-b`), đồng thời cho phép tải xuống streaming trực tiếp hoặc xóa an toàn qua hộp thoại xác nhận.

![Hình 2.8. Giao diện chi tiết phân mảnh chunk và vị trí bản sao theo miền lỗi](images/hinh-2-8-chi-tiet-phan-manh.png)

Tại đường dẫn `/cluster` trên Hình 2.9, người vận hành theo dõi toàn cảnh cấu hình chính sách mẫu đang áp dụng trên cụm (`RF = 2`, chunk `8 MiB`, tối đa `4` luồng song song, hạn mức mặc định `64 GiB`), tổng dung lượng khả dụng theo sổ cái dung lượng, chỉ số toàn vẹn chunk (`4/4` phần đạt chuẩn nhân bản), mật độ từng nút lưu trữ nhóm theo ba miền lỗi mẫu (`domain-a`, `domain-b`, `domain-c`) cùng danh sách các tác vụ nền đang chờ hoặc đã hoàn tất mà không làm khóa luồng ghi dữ liệu.

![Hình 2.9. Giao diện quan sát sức khỏe cụm, dung lượng nút và tác vụ nền](images/hinh-2-9-quan-sat-cum.png)
