# Distributed File Storage — V1 (Outdated / Archived)

> **Trạng thái: OUTDATED — chỉ lưu trữ tham khảo lịch sử.**
> Hệ thống chính thức hiện tại của repository là **V2** (xem [README.md](../../README.md) và [docs/README.md](../../docs/README.md)).

Thư mục này lưu lại toàn bộ mã nguồn, kiểm thử, cấu hình triển khai và tài liệu đặc tả của kiến trúc **V1 (M0–M6)** trước khi V2 thay thế trên nhánh `main`:

- `backend/` — Metadata V1 (single-process operation lock, Alembic), Storage V1 (unary gRPC), `common/`, contracts/stubs V1, smoke scripts và bộ test V1.
- `deploy/` — `compose.local.yml`, `compose.machine-a.yml`, `compose.machine-b.yml`, `preflight-m6.ps1` và các file `.env*.example` của V1.
- `docs/` — Đặc tả gốc V1 (`PROJECT_OVERVIEW.md`, `ARCHITECTURE.md`, `API_CONTRACTS.md`, `IMPLEMENTATION_PLAN.md`, `M1–M6`, `storage.proto`).

## Khôi phục bản chạy nguyên trạng của V1

Mã trong `legacy/v1/` không còn được build trong Docker image, không chạy trong GitHub Actions CI và không được bảo trì. Nếu cần xem lại hoặc chạy đúng bản cuối cùng của V1 với đường dẫn gốc, hãy checkout git tag **`v1-final`**:

```powershell
git checkout v1-final
```
