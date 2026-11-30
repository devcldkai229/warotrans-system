# Phiên bản workflow: mỗi mã chỉ một bản đang dùng

Ngày: 30/11/2026.

## Vấn đề

Trước đây workflow chỉ có hai trạng thái là `DRAFT` và `PUBLISHED`. Khi tạo phiên bản mới từ một bản đã publish rồi publish nó, bản cũ vẫn giữ `PUBLISHED`. Trong dữ liệu lab, INBOUND, INTERNAL_RELOCATION và OUTBOUND_RETRIEVAL mỗi mã có ba bản (v2, v3, v4) cùng PUBLISHED.

Hệ quả:
- Ô chọn workflow khi tạo yêu cầu vận chuyển (web và app) hiện cả ba bản, nên người dùng dễ chọn nhầm bản cũ.
- Khi publish map, hệ thống vẫn kiểm tra điểm đến của các bản cũ, nên có thể sinh cảnh báo không cần thiết.

## Cách giải quyết

Thêm trạng thái thứ ba là `ARCHIVED`.

| Trạng thái | Ý nghĩa | Yêu cầu mới chọn được? |
|---|---|---|
| `DRAFT` | Bản nháp, còn sửa được. Mỗi mã có tối đa một bản nháp. | Không |
| `PUBLISHED` | Bản đang dùng. Mỗi mã có đúng một bản. | Có |
| `ARCHIVED` | Bản cũ, đã bị thay thế khi một bản mới hơn được publish. | Không |

### Publish một phiên bản

Khi publish vX, mọi bản `PUBLISHED` khác cùng mã chuyển sang `ARCHIVED` và được ghi thời điểm `archivedAt`. Nhật ký thao tác (`workflow.published`) có thêm danh sách các phiên bản vừa bị lưu trữ.

### Yêu cầu đã tạo trên bản cũ

Một yêu cầu được tạo khi bản cũ còn `PUBLISHED` thì vẫn lập chuyến và chạy được sau khi bản đó chuyển `ARCHIVED`. Bước lập chuyến (`JobRuntimeProvisioner`) chấp nhận cả `PUBLISHED` lẫn `ARCHIVED`, nên công việc đang dở không bị chặn giữa chừng. Bước tạo yêu cầu mới (`WorkflowRequestValidator`) vẫn chỉ nhận `PUBLISHED`.

### Dùng lại một bản cũ

Từ một bản `ARCHIVED` có thể bấm "Tạo phiên bản mới từ bản này". Hệ thống tạo một bản nháp mới chép từ bản cũ đó, và số phiên bản bằng số lớn nhất của mã cộng 1. Ví dụ: tạo từ v2 khi đã có v4 thì ra v5. Bản nháp này publish như mọi bản nháp khác, và bản đang dùng (v4) sẽ chuyển `ARCHIVED`.

Mỗi mã chỉ có một bản nháp. Nếu đã có bản nháp mà tạo thêm thì bị từ chối với mã lỗi `workflow_draft_exists`.

### Workflow của robot

ROBOT_CHARGING và ROBOT_RETURN_TO_PARK vẫn lấy bản `PUBLISHED` mới nhất như trước. Với quy tắc mới, đó cũng là bản duy nhất đang dùng.

## Dọn dữ liệu cũ

Migration `20261130135829_WorkflowArchivedVersions` làm hai việc:
- thêm cột `archived_at` vào bảng `execution.workflows`;
- với mỗi mã, giữ bản `PUBLISHED` có số phiên bản lớn nhất và chuyển các bản `PUBLISHED` còn lại sang `ARCHIVED`.

Kết quả trên DB lab:

| Mã | v2 | v3 | v4 |
|---|---|---|---|
| INBOUND | ARCHIVED | ARCHIVED | PUBLISHED |
| INTERNAL_RELOCATION | ARCHIVED | ARCHIVED | PUBLISHED |
| OUTBOUND_RETRIEVAL | ARCHIVED | ARCHIVED | PUBLISHED |

Các Job đã chạy vẫn trỏ tới bản cũ, nên lịch sử không bị mất.

## Giao diện

**Web, trang Workflow:**
- Mỗi mã chỉ hiện bản đang dùng, kèm bản nháp nếu có.
- Các bản cũ gom vào mục "Phiên bản cũ (n)", bấm để mở ra. Mỗi thẻ có ngày bị thay thế và nút "Tạo phiên bản mới từ bản này".
- Ô "Tổng" đếm số mã workflow, không đếm số phiên bản.

**Web, trang chi tiết workflow:** bản `ARCHIVED` chỉ đọc. Phần giải thích ghi rõ vì sao bản đó không sửa được và cách dùng lại nó.

**Web, trình sửa map:** danh sách workflow không hiện bản `ARCHIVED`.

**Tạo yêu cầu (web và app):** chỉ lấy bản `PUBLISHED`. Với quy tắc mới, mỗi mã chỉ còn một lựa chọn.

## File chính

- Backend:
  - [WorkflowStatus.cs](../../backend/src/Modules/WorkflowExecution/Enums/WorkflowStatus.cs)
  - [PublishWorkflow/Handler.cs](../../backend/src/Modules/WorkflowExecution/Features/PublishWorkflow/Handler.cs)
  - [CreateWorkflowVersion/Handler.cs](../../backend/src/Modules/WorkflowExecution/Features/CreateWorkflowVersion/Handler.cs)
  - [JobRuntimeProvisioner.cs](../../backend/src/Modules/WorkflowExecution/Services/JobRuntimeProvisioner.cs)
  - migration `WorkflowArchivedVersions`
- Web:
  - [workflowVersions.ts](../../web/src/features/workflows/workflowVersions.ts)
  - [workflows-list-page.tsx](../../web/src/features/workflows/workflows-list-page.tsx)
  - [workflow-editor-page.tsx](../../web/src/features/workflows/workflow-editor-page.tsx)
- Test:
  - `WorkflowArchivedVersionsTests`
  - `Provision_runs_a_request_made_on_a_version_archived_since`
  - `workflowVersions.test.ts`
