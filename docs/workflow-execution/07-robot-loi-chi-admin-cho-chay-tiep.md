# Robot lỗi: chỉ Admin cho công việc chạy tiếp, Staff báo lỗi

Ngày: 30/11/2026.

## Quy tắc

Khi một Job dừng vì **robot lỗi**, chỉ Admin được cho Job chạy tiếp (Resume) hoặc giao cho robot khác (Reassign). Staff không bấm tiếp tục được. Thay vào đó, Staff báo lỗi cho Admin.

Lệnh tự chạy lại của hệ thống sau khi kẹt đường (`NAVIGATION_BLOCKED`, tối đa 3 lần, mỗi lần sau 15 giây) vẫn giữ nguyên, vì nó chạy với quyền hệ thống.

## Thế nào là "robot lỗi"

Hàm `JobActionPolicy.StoppedByRobotFault` quyết định:
- Job **REASSIGNING**: robot mất kết nối hoặc khởi động lại giữa chừng.
- Job **PAUSED** có lý do dừng **không** thuộc nhóm "do người làm".

| Lý do dừng | Robot lỗi? | Ai cho chạy tiếp |
|---|---|---|
| `operator_paused`: người dùng bấm tạm dừng | Không | Người đã tạm dừng hoặc Admin (như cũ) |
| `request_cancelled_cargo_onboard`: huỷ yêu cầu khi hàng còn trên xe | Không | Như cũ |
| `payload_transferred`, `payload_resolved_manually`: sau khi cứu hàng | Không | Như cũ |
| `container_reported_failed`: Staff báo thùng có vấn đề | Không | Như cũ |
| Các lý do còn lại: điều hướng thất bại, kẹt đường, lệnh quá thời gian, robot báo lỗi, `robot_offline`… | **Có** | **Chỉ Admin** |

## Chặn ở đâu

- **Backend** ([JobActionPolicy.cs](../../backend/src/Modules/WorkflowExecution/Execution/JobActionPolicy.cs)):
  - `ResumeAsync` và `ReassignAsync` từ chối tài khoản không phải Admin với mã `resume_robot_fault_admin_only` (HTTP 403).
  - Danh sách hành động của Job (`availableActions`) trả về cùng lý do, nên app và web biết mà ẩn nút.
- **App Staff** ([JobDetailScreen.tsx](../../app/src/features/jobs/JobDetailScreen.tsx)):
  - Nút "Resume Job" được thay bằng nút **"Báo lỗi cho Admin"**.
  - Kèm dòng chữ "Robot dừng vì lỗi (mã lỗi). Chỉ Admin được cho công việc chạy tiếp".
  - Nút mở form báo sự cố với loại **"Robot gặp lỗi"** chọn sẵn. Gửi đi sẽ tạo một Issue loại `ROBOT`, mức `HIGH`, gắn với Job và robot. Admin và Technician phụ trách robot đó nhận thông báo.
  - Nếu Job không còn robot, Issue được tạo với loại `JOB`, khi đó chỉ Admin nhận thông báo.
- **Web Admin:** không đổi. Admin vẫn thấy nút Resume và nút giao lại.

## Cứu hàng (RECOVERY_REQUIRED)

Khi robot lỗi mà còn hàng trên xe, luồng cứu hàng của Staff **giữ nguyên** theo quyết định ngày 30/11. Luồng này không đi qua `ResumeAsync`, nên quy tắc mới không ảnh hưởng.

## Test

- `A_job_its_robot_fault_stopped_is_resumed_by_an_administrator_not_by_staff`
- `A_job_paused_by_a_person_is_not_a_robot_fault`
- Các test cũ cho chạy tiếp sau lỗi robot nay chạy với quyền Admin.
- App: `api-contracts.test.cjs` kiểm tra Issue `ROBOT_FAULT`.
