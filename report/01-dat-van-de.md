# PHẦN I. ĐẶT VẤN ĐỀ BÀI TOÁN GIẢI QUYẾT

## 1.1. Bối cảnh và bài toán lưu trữ tệp lớn phân tán

Trong các hệ thống lưu trữ dùng chung phục vụ tệp nhị phân dung lượng từ vài trăm MiB đến hàng chục GiB, mô hình lưu toàn bộ dữ liệu tại một máy chủ đơn lẻ sớm gặp giới hạn về dung lượng đĩa, băng thông mạng và khả năng chịu lỗi phần cứng. Khi mở rộng sang mô hình lưu trữ phân tán gồm nhiều nút độc lập, hệ thống vẫn phải cung cấp cho người dùng một kho tệp hợp nhất qua điểm truy cập duy nhất, trong khi dữ liệu bên dưới được chia nhỏ thành từng phần (*chunk*) và nhân bản qua nhiều miền lỗi khác nhau.

Quá trình chuyển từ mô hình đơn lẻ sang hệ thống phân tán làm phát sinh bốn nhóm điểm nghẽn kỹ thuật cốt lõi cần giải quyết đồng thời, như minh họa trên Hình 1.1.

![Hình 1.1. Bài toán lưu trữ tệp lớn và bốn nhóm điểm nghẽn phân tán](images/hinh-1-1-bai-toan-phan-tan.png)

Điểm nghẽn thứ nhất nằm ở đường truyền tệp dung lượng lớn và gián đoạn kết nối. Nếu dịch vụ trung gian đọc trọn phần thân HTTP hoặc tệp tin vào RAM trước khi chuyển tiếp hoặc tải xuống, mức tiêu thụ bộ nhớ sẽ tăng tỷ lệ thuận với kích thước tệp và số luồng đồng thời, dẫn tới tràn bộ nhớ khi phục vụ nhiều yêu cầu tải lên hoặc tải xuống tệp cỡ GiB. Ngoài ra, đường truyền mạng có thể đứt giữa chừng hoặc dịch vụ truyền tải khởi động lại giữa quá trình gửi, đòi hỏi client tiếp tục ở ranh giới từng phần thay vì gửi lại từ đầu và không bị nhầm lẫn khi chọn nhầm tệp khác cùng tên để nối tiếp.

Điểm nghẽn thứ hai xuất phát từ tranh chấp tài nguyên và mất đồng bộ dung lượng giữa nhiều tiến trình cùng ghi và xóa. Khi tách nhiều thực thể xử lý API và truyền tải chạy song song không giữ phiên trên RAM, hai tiến trình có thể cùng gửi lại một phần dữ liệu do mất phản hồi, hoặc một tiến trình chậm gửi ghi đè lên phần đã bị hủy hay đã xóa. Nếu hệ thống giải phóng dung lượng đặt trước ngay khi hết hạn giữ chỗ mà chưa xác minh nút lưu trữ đã xóa tệp vật lý hay chưa, sổ cái dung lượng sẽ sai lệch và gây tràn đĩa thực tế hoặc mất dữ liệu đang có người đọc.

Điểm nghẽn thứ ba nằm ở độ tin cậy dữ liệu trên từng nút lưu trữ. Đĩa cứng hoặc nút mạng có thể dừng đột ngột, đầy đĩa hay hỏng bit âm thầm (*silent corruption*). Nếu các bản sao đặt cùng một miền lỗi, hoặc thiếu cơ chế thăm dò định kỳ và tự tái tạo sang nút khỏe mạnh thuộc miền khác, hệ thống sẽ mất dữ liệu khi một vùng hạ tầng gặp sự cố.

Điểm nghẽn thứ tư là điểm lỗi đơn ở tầng điều phối và tính nhất quán sau thảm họa. Một cụm lưu trữ chỉ chịu được lỗi nút dữ liệu sẽ vẫn ngừng hoạt động toàn bộ nếu máy chủ cơ sở dữ liệu metadata hoặc bộ định tuyến cổng vào bị treo. Hơn nữa, khi phải khôi phục cơ sở dữ liệu từ bản sao lưu cũ hơn thời điểm hiện tại, các nút lưu trữ vẫn có thể đang giữ các phần dữ liệu được tải lên hoặc đã xóa sau mốc sao lưu, dẫn đến rủi ro hồi sinh tệp đã xóa hoặc rò rỉ dữ liệu vô chủ nếu mở phục vụ lại ngay mà không qua bước đối soát cách ly.

## 1.2. Định vị lựa chọn kiến trúc và phạm vi sản phẩm

Từ bốn điểm nghẽn trên, bài toán ưu tiên tính nhất quán (`CP` theo định lý CAP) cho trạng thái tệp, danh mục mảnh ghép và sổ cái dung lượng thay vì nhất quán sau (*eventual consistency*) vốn dễ gây rò rỉ dữ liệu hoặc ghi đè sai phiên bản. Đồng thời, luồng truyền byte nhị phân cần tách khỏi nút metadata nhằm tránh nghẽn kết nối cơ sở dữ liệu khi truyền tệp lớn, như đối chiếu trong Bảng 1.1.

*Bảng 1.1. Đối chiếu phương án kiến trúc phổ biến và định hướng thiết kế của hệ thống*

| Khía cạnh thiết kế | Cách tiếp cận truyền thống | Lựa chọn thiết kế của hệ thống | Lý do kỹ thuật |
|---|---|---|---|
| Luồng truyền dữ liệu lớn | Một máy chủ nhận trọn gói rồi đẩy lại, giữ buffer toàn bộ yêu cầu | Tách Control Plane (`API`) khỏi Data Plane (`Transfer`), truyền dòng từng block `<= 256 KiB` kèm backpressure | Giữ RAM $O(\text{buffer})$ ổn định bất kể kích thước tệp; mở rộng độc lập số lượng `API` và `Transfer` |
| Phân xử ghi đè và xóa | Chỉ dùng khóa tạm trên RAM hoặc xóa ngay theo timeout | Cơ chế chặn phiên cũ ba tầng (*fencing*), sổ cái cấp phát bền vững và khóa đọc có thời hạn | Chặn tiến trình chậm ghi đè hay xóa nhầm bản đang đọc; chỉ hoàn trả hạn mức đặt trước sau khi đĩa xác nhận xóa xong |
| Sẵn sàng cao metadata | Một thực thể PostgreSQL đơn lẻ hoặc nhân bản bất đồng bộ | Cụm 3 nút `Patroni + etcd + PostgreSQL 16` ở chế độ đồng bộ chặt | Bảo đảm `RPO = 0` với giao dịch đã xác nhận; chặn ghi `503` khi mất hết standby thay vì mất dữ liệu |
| Kho lưu trữ vật lý | Thuê dịch vụ object storage đóng gói sẵn bên ngoài | Tự xây dựng nút lưu trữ giao tiếp qua gRPC streaming, kèm sổ cái cục bộ SQLite và tệp chunk bất biến | Tự chủ quy trình chuẩn bị, ghi, đọc, kiểm tra và xóa mảnh dữ liệu, kiểm soát ghi bền ra đĩa và đối soát cục bộ |

Từ phân tích trên, đề tài xác lập ba mục tiêu trọng tâm:

1. Tải lên tiếp tục (*resumable*) và tải xuống streaming qua `HTTP Range` cho tệp `1–10 GiB+`, kiểm tra SHA-256 tại client với RAM hằng số.
2. Bảo đảm tính đúng phân tán dưới lỗi mạng và tranh chấp bằng *fencing*, khóa theo thứ tự, nhân bản khác miền lỗi (`RF = 2`) và tiến trình nền tự sửa chữa bản sao.
3. Vận hành đồng bộ sẵn sàng cao từ `Ingress`, dịch vụ phi trạng thái đến cụm metadata, kèm API quan sát không khóa, Prometheus và khôi phục *PITR* an toàn.

Về phạm vi, sản phẩm cung cấp kho tệp dùng chung với danh mục thống nhất qua một điểm truy cập duy nhất. Quản lý tài khoản, phân quyền, hạn mức, thư mục phân cấp và đa phiên bản đặt ngoài phạm vi để tập trung vào giao thức phân tán, toàn vẹn dữ liệu và chịu lỗi.
