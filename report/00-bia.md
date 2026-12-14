<!--PTIT_COVER_PAGE-->

<!--PTIT_TOC_PLACEHOLDER-->

<!--PAGEBREAK-->

# DANH MỤC TỪ VIẾT TẮT VÀ QUY ƯỚC TRẠNG THÁI

Hệ thống sử dụng các thuật ngữ kỹ thuật viết tắt và bộ mã trạng thái chuẩn hóa thống nhất giữa tầng điều phối dữ liệu, tầng truyền tải, nút lưu trữ và giao diện quan sát như tổng hợp trong Bảng 0.1 và Bảng 0.2.

*Bảng 0.1. Danh mục từ viết tắt và thuật ngữ kỹ thuật*

| Ký hiệu | Tên đầy đủ | Ý nghĩa trong báo cáo |
|---|---|---|
| API | *Application Programming Interface* | Giao diện lập trình ứng dụng phục vụ trao đổi qua HTTP/REST |
| CAS | *Compare-And-Swap* | Cơ chế cập nhật có điều kiện dựa trên phiên bản hoặc trạng thái hiện tại |
| CSDL | Cơ sở dữ liệu | Hệ thống lưu trữ dữ liệu có cấu trúc (PostgreSQL 16 và SQLite cục bộ) |
| ERD | *Entity-Relationship Diagram* | Sơ đồ thực thể liên kết mô tả cấu trúc bảng và khóa ngoại |
| ETag | *Entity Tag* | Định danh phiên bản tài nguyên hỗ trợ kiểm tra điều kiện tải `Range` |
| gRPC | *Google Remote Procedure Call* | Giao thức RPC hiệu năng cao trên HTTP/2 và Protobuf cho luồng chunk |
| HA | *High Availability* | Kiến trúc sẵn sàng cao duy trì dịch vụ khi có nút hoặc tiến trình gặp sự cố |
| HLD | *High-Level Design* | Mô hình thiết kế kiến trúc tổng quan của hệ thống phân tán |
| PITR | *Point-in-Time Recovery* | Khôi phục cơ sở dữ liệu về một mốc thời gian xác định từ bản sao lưu và WAL |
| POSIX | *Portable Operating System Interface* | Chuẩn hệ thống tệp cục bộ lưu các chunk nhị phân bất biến tại nút lưu trữ |
| RF | *Replication Factor* | Hệ số nhân bản bản sao của mỗi chunk trên các miền lỗi độc lập (mặc định `RF = 2`) |
| RPO | *Recovery Point Objective* | Lượng dữ liệu tối đa có thể mất khi xảy ra sự cố (mục tiêu `RPO = 0`) |
| RTO | *Recovery Time Objective* | Thời gian cụm phục hồi khả năng phục vụ sau sự cố nút chính hoặc mạng |
| RSS | *Resident Set Size* | Dung lượng bộ nhớ vật lý thực tế mỗi tiến trình chiếm giữ trong RAM |
| TTFB | *Time to First Byte* | Độ trễ từ lúc gửi yêu cầu tải xuống đến khi nhận được byte dữ liệu đầu tiên |
| WAL | *Write-Ahead Logging* | Nhật ký ghi trước phục vụ sao chép đồng bộ và khôi phục theo mốc thời gian |

*Bảng 0.2. Quy ước trạng thái cốt lõi giữa các thành phần*

| Thành phần | Mã trạng thái | Ý nghĩa và quy tắc chuyển tiếp |
|---|---|---|
| `files` | `UPLOADING` | Tệp vừa khởi tạo phiên tải lên, chưa đủ phần dữ liệu hoặc chưa hoàn tất kiểm tra |
|  | `VERIFYING` | Đã đóng phiên nhận phần, tiến trình nền đang băm lại toàn tệp và đối chiếu bản sao |
|  | `AVAILABLE` | Toàn bộ chunk đạt đủ `RF` và khác miền lỗi, khớp SHA-256 toàn tệp, sẵn sàng tải |
|  | `FAILED` | Phiên tải lên bị hủy, quá hạn hoặc lỗi kiểm tra không thể khắc phục |
|  | `DELETING` / `DELETED` | Đã đánh dấu xóa logic, ẩn khỏi danh sách và đang hoặc đã giải phóng bản sao |
| `upload_sessions` | `OPEN` | Phiên đang mở cho phép cấp phát và xác nhận các part theo `Idempotency-Key` |
|  | `FINALIZING` | Client đã gửi lệnh hoàn tất, chờ Worker xác minh toàn tệp trước khi công bố |
|  | `COMPLETED` / `ABORTED` / `EXPIRED` / `FAILED` | Các trạng thái kết thúc bất biến, không cho phép mở lại phiên |
| `allocations` (DB) | `RESERVED` / `WRITING` / `UNKNOWN` | Bản sao đã giữ chỗ dung lượng, đang truyền hoặc chưa rõ kết quả sau lỗi RPC |
|  | `STORED` | Nút lưu trữ đã xác nhận lưu bền vững kèm kích thước và SHA-256 khớp đặc tả |
|  | `DELETE_PENDING` / `RELEASED` | Chờ thu hồi vật lý trên nút lưu trữ và chỉ hoàn trả hạn mức dung lượng đặt trước sau khi nhận xác nhận xóa |
| `allocations` (`replica_health`) | `UNKNOWN` / `VERIFIED` / `MISSING` / `CORRUPT` | Tình trạng kiểm tra toàn vẹn thực tế của bản sao trên đĩa tại nút lưu trữ |
| `storage_nodes` | `ACTIVE` / `SUSPECTED` / `DOWN` / `QUARANTINED` | Trạng thái sức khỏe nút theo chu kỳ thăm dò có trễ chuyển tiếp và cách ly khi lệch sổ |
| `cluster_control` | `ACTIVE` / `RECOVERING` | Chế độ vận hành toàn cụm; `RECOVERING` chặn mọi thao tác ghi tới khi đối soát xong |

# LỜI MỞ ĐẦU

Bài toán lưu trữ và chia sẻ tệp dung lượng lớn đặt ra nhiều thách thức đặc thù khi triển khai trên kiến trúc phân tán. Nếu hệ thống xử lý truyền tải theo mô hình một máy chủ tập trung và đọc toàn bộ nội dung vào bộ nhớ, lưu lượng đồng thời lớn sẽ làm tăng tuyến tính mức tiêu thụ RAM, dễ sập tiến trình và mất toàn bộ dữ liệu đang gửi khi kết nối gián đoạn. Ngược lại, khi tách rời các nút lưu trữ để nhân bản dữ liệu, hệ thống phải đồng thời giải quyết tranh chấp cấp phát dung lượng, sai lệch trạng thái do bản tin trễ, hỏng dữ liệu âm thầm trên đĩa và rủi ro mất nhất quán khi nút điều phối gặp sự cố.

Trong khuôn khổ học phần Các hệ thống phân tán (`INT1405-20261-01`), nhóm thực hiện xây dựng Hệ thống lưu trữ tệp phân tán theo hướng tách biệt hoàn toàn luồng điều phối (*Control Plane*) và luồng truyền dữ liệu (*Data Plane*). Hệ thống hỗ trợ tải lên và tải xuống dạng dòng (*streaming*) cho tệp từ hàng trăm MiB đến nhiều GiB với bộ đệm hữu hạn, băm SHA-256 trước tại trình duyệt qua Web Worker, nhân bản theo miền lỗi độc lập (`RF = 2`), kiểm soát đồng thời bằng cơ chế *fencing* ba tầng và sổ cái dung lượng bền vững, tự động phát hiện và sửa chữa bản sao hỏng, đồng thời vận hành trên cụm cơ sở dữ liệu sẵn sàng cao đồng bộ (`Patroni + etcd + PostgreSQL 16`) có sao lưu và khôi phục theo mốc thời gian (*PITR*).

Báo cáo trình bày nội dung theo ba phần chính: Phần I đặt vấn đề bài toán cần giải quyết, đối chiếu lựa chọn kiến trúc và khoanh vùng phạm vi sản phẩm; Phần II mô tả bản thiết kế tổng thể (HLD), lược đồ cơ sở dữ liệu phân tán, giải thích các cơ chế xử lý cốt lõi cùng giao diện vận hành; Phần III tổng hợp kết quả kiểm chứng thực nghiệm bám sát các tiêu chí của một hệ phân tán và định hướng phát triển tiếp theo.
