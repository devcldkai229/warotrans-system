# Cơ chế chọn robot (một thuật toán duy nhất)

Ngày: 30/11/2026. Nhánh: `feature/dispatch-single-selection`.

## 1. Tóm tắt

- **Hệ thống** chọn robot cho mọi việc theo **một thuật toán duy nhất**: Job thường, chuyến tiếp theo của một yêu cầu, và robot thứ hai của Payload Recovery.
- Người dùng (admin, staff) **không chọn cách chọn**. Họ chỉ có thể **chỉ định một robot cụ thể**. Robot được chỉ định đang bận thì việc **chờ robot đó** thay vì bị từ chối.
- Khoảng cách được đo theo **đường đi thật trên bản đồ** (A*), không còn đo đường chim bay.
- Bỏ quy tắc "Job đầu tiên phải xuất phát từ nhà". Thay vào đó là **xác nhận định vị ngay tại chỗ robot đứng**: robot tự quét laser khớp bản đồ.
- Mỗi quyết định được lưu kèm **nguồn** (Hệ thống chọn / Người dùng chỉ định), **câu giải thích**, số liệu của từng robot lúc quyết định, và các cách ghép đã xét.

## 2. Thuật toán

`DispatchPlanner` chạy theo hàng đợi, mỗi 2 giây một lượt. Khi người dùng bấm Start thì chạy ngay. Mỗi lượt gồm 5 bước, thứ tự cố định:

| Bước | Làm gì |
|---|---|
| 1. Lọc | Loại robot không thể nhận việc: tắt, offline, bảo trì, đang bận, bị giữ STOP, lái tay, sai map, chưa định vị, **chưa xác nhận định vị**, báo lỗi, pin dưới 30% hoặc pin cũ / chưa đo, quá tải, **không có đường tới điểm lấy hàng**, **đã được chỉ định cho việc khác**. |
| 2. Chuyến kế tiếp của cùng yêu cầu | Robot vừa giao xong một chuyến của yêu cầu R thì nhận chuyến tiếp theo của R trước mọi việc khác, kể cả khi robot khác gần hơn. |
| 3. Việc đã chỉ định | Job hoặc ca ứng cứu mà người dùng đã chỉ định robot X chỉ chạy trên X, và chạy ngay khi X rảnh (sau bước 2). |
| 4. Ghép | Các việc còn lại (Job trong hàng đợi, ca ứng cứu "để hệ thống chọn") được ghép với các robot rảnh sao cho **tổng điểm nhỏ nhất**. Việc đầu hàng luôn có robot nếu có robot nhận được. Chỉ ghép các Job có điểm hàng đợi chênh nhau tối đa 10 phút, tối đa 4 việc và 4 robot mỗi lượt. |
| 5. Robot bị từ chối khi bắt đầu | Robot bị từ chối lúc bắt đầu thì bị loại khỏi việc đó trong lượt này, rồi ghép lại, tối đa 4 vòng. |

Nếu chỉ có một việc thì kết quả chính là robot có điểm thấp nhất. Unit test khẳng định điều này.

## 3. Điểm của robot (thấp hơn là tốt hơn)

```
cost = D × 1.0  +  (100 − pin%) × 0.05  −  min(rảnh, 600 s) / 600 × 0.5
```

- **D** là độ dài đường đi thật từ robot tới điểm lấy hàng. Nó được tính bằng A* trên bundle bản đồ (`Traffic:SemanticMapDirectory`), xét đến:
  - tường (`map.pgm`, nới rộng theo thân robot giống Nav2);
  - vùng cấm (`keepout_planning.pgm`);
  - làn một chiều (`lanes.json`): không được bước ngược hướng làn quá 120°.

  Nếu không có bundle, hoặc bundle thuộc map khác, D = **đường thẳng × 1.4** và quyết định ghi chú `distance_straight_line`. Nếu bundle có nhưng không tìm được đường, robot bị loại với lý do `robot_no_path_to_pickup`.
- **Rảnh** tính từ lúc robot **kết thúc Job cuối**, không tính từ lệnh cuối. Trước đây các lệnh traffic tự động cũng làm mốc này bị đặt lại.
- **Hai robot bằng điểm** thì robot rảnh lâu hơn được chọn. Trước đây luôn là RBT-001 vì xếp theo mã robot.

Các trọng số nằm trong `Fleet:Dispatch` (DistanceWeight, BatteryWeight, IdleBonus, IdleCapSeconds, StraightLineDetourFactor) và `JobQueue` (SwapWindowMinutes, BatchMaxJobs). Web không có chỗ chỉnh các giá trị này.

## 4. Xác nhận định vị (chế độ Semantic)

Traffic Semantic cấp phần sàn cho robot dựa trên vị trí robot tự báo. Vị trí sai thì hai robot có thể được cho vào cùng một chỗ. Vị trí hay sai nhất ngay sau khi khởi động:
- backend chỉ giữ trạng thái traffic trong bộ nhớ, khởi động lại là mất;
- robot bị dời đi trong lúc tắt máy vẫn báo vị trí cũ.

Vì vậy, sau khi **backend khởi động lại** hoặc **robot khởi động lại** (nhận ra qua `bootId` mới), robot chỉ được nhận việc mới khi định vị đã được xác nhận bằng một trong ba cách:

1. Robot đứng tại điểm nhà (`Traffic:RobotHomeEndpoints`), lệch không quá 0.30 m.
2. `AUTO_LOCALIZE` báo SUCCEEDED: robot quét laser và khớp bản đồ. Hệ thống tự gửi lệnh này khi robot rảnh, **không xoay tại chỗ**.
3. Người dùng định vị tay (`LOCALIZE`), kể cả bước `source-carried` của Payload Recovery.

**Trạng thái và cách xử lý:**
- **Đang xác nhận:** robot bị loại với lý do `robot_localization_verifying`. Đây là lý do "bận tạm thời", nên chỉ định robot vẫn được và việc sẽ chờ.
- **Không khớp** (FAILED / TIMEOUT / REJECTED): robot bị loại với lý do `robot_localization_unverified`. Admin và kỹ thuật viên của robot nhận một thông báo (`ROBOT_LOCALIZATION_UNVERIFIED`). Thông báo tự đóng khi robot được xác nhận.
- **Ngoại lệ:** Job RobotCare đưa robot về **chính nhà của nó** vẫn được chạy.

Chỉ chế độ `Traffic:Mode = Semantic` kiểm tra định vị; các chế độ khác coi như không cần (`NOT_REQUIRED`). Trạng thái đọc qua `GET /api/fleet/robots/{id}/localization-check` và hiển thị trong mục Auto-localize ở trang robot.

Kiểm tra cũ `robot_not_at_home` và cảnh báo `robot_home_missing` khi publish map đã bị bỏ.

### Yêu cầu mới tự vào hàng chờ robot

Tạo xong Transport Request là hệ thống tự lập chuyến rồi đưa chuyến đầu vào hàng chờ robot (`POST /jobs/{id}/enqueue`), không cần bấm Start. Các chuyến còn lại tự vào hàng chờ theo sau. Trạng thái yêu cầu đi như sau:

| Bước | Trạng thái Transport Request |
|---|---|
| Tạo yêu cầu: lập chuyến, chuyến đầu vào hàng chờ | `QUEUED` |
| Bộ ghép giao chuyến cho robot rảnh | `IN_PROGRESS` |

Khi mọi robot đều bận, chuyến chờ trong hàng thay vì báo lỗi "không có robot".

Yêu cầu chỉ ở lại `SUBMITTED` trong các trường hợp đặc biệt:
- lập chuyến bị từ chối (thông báo hiện ngay sau khi tạo);
- người tạo không có quyền chạy Job (`job.operate`).

Khi đó nút "Chạy trên robot" (web) hoặc "Bắt đầu" (app) đưa yêu cầu vào hàng chờ bằng tay.

Chỗ áp dụng:
- Web: [TransportRequestComposer.tsx](../../web/src/features/transport-requests/composer/TransportRequestComposer.tsx) gọi [runOnRobot.ts](../../web/src/features/transport-requests/runOnRobot.ts) sau khi tạo.
- App: [TransportComposerScreen.tsx](../../app/src/features/transport/TransportComposerScreen.tsx) (bỏ ô "Chạy trên robot ngay") và [startQueuedJobs.ts](../../app/src/features/transport/startQueuedJobs.ts).

Muốn chỉ định robot thì dùng bảng điều phối của Job (mục 5).

## 5. Chỉ định robot

- `POST /jobs/{id}/start` hoặc `/dispatch` kèm `robotId`:
  - Robot rảnh và đủ điều kiện: chạy ngay. Quyết định ghi nguồn "Người dùng chỉ định".
  - Robot chỉ bận tạm thời (`robot_busy`, `robot_not_available`, `robot_localization_verifying`, `robot_reserved_for_other`): Job vào hàng đợi với `reservedRobotId`. Web hiện "Chờ RBT-xxx". Khi robot rảnh, bộ ghép chạy Job đó với giải thích `OPERATOR_RESERVED`.
  - Lý do an toàn (offline lâu, tắt, bảo trì, báo lỗi, chưa xác nhận được định vị, pin thấp, bị giữ STOP, lái tay): trả lỗi ngay.
- `DELETE /jobs/{id}/reservation` bỏ chỉ định, và hệ thống chọn lại.
- Robot đã được chỉ định trở nên không dùng được (tắt, bảo trì, sai map, offline quá 120 s, báo lỗi, không xác nhận được định vị): chỉ định bị bỏ, Job quay về cho hệ thống chọn, và có thông báo `JOB_RESERVATION_DROPPED`.

### Giao lại Job đang tạm dừng cho robot khác

Áp dụng cho Job **PAUSED** hoặc **REASSIGNING**, không còn thùng nào trên xe và không có ca cứu hộ đang mở. Khung Điều phối có nút **"Giao lại cho robot khác"**, gọi `POST /jobs/{id}/reassign { robotId? }`, hành động `REASSIGN`.

- **Job quay lại hàng đợi:**
  - Các bước đang dở được mở lại, kể cả MOVE của điểm dừng hiện tại.
  - Các xác nhận đã có được giữ nguyên.
  - Robot cũ được gỡ khỏi Job. Nếu Job bị tạm dừng bằng lệnh STOP của chính nó, robot cũ được thả lệnh giữ.
- **"Để hệ thống chọn robot khác":** bộ ghép chọn như mọi Job khác. Robot cũ bị loại với lý do `robot_reassigned_from` cho tới khi Job có robot mới, nhưng chỉ khi có robot khác nhận được. Nếu không còn robot nào khác (ví dụ chỉ một robot online), robot cũ được nhận lại Job để Job không chờ mãi.
- **Chạy tiếp (Resume) trên chính robot của Job:** robot vẫn ở `EXECUTING` khi Job của nó tạm dừng (Fleet giữ robot cho Job). Trạng thái đó không làm Resume bị từ chối, kể cả lần tự chạy lại sau `NAVIGATION_BLOCKED`, miễn là robot không bận Job khác.
- **Chỉ định robot:** robot rảnh thì chạy ngay; robot đang bận thì Job chờ robot đó.
- **Bị từ chối khi:**
  - còn hàng trên xe (`payload_recovery_required`): phải dùng Payload Recovery;
  - có ca cứu hộ đang mở (`recovery_open`);
  - chỉ định đúng robot hiện tại (`reassign_same_robot`): khi đó dùng Resume.

## 6. Robot thứ hai của Payload Recovery

Bước 5 trên web ("Gửi robot tới lấy hàng") có hai cách:

- **"Để hệ thống chọn robot"** (`assign` không có `robotId`):
  - Ca ghi `rescueMode = SYSTEM`. Bộ ghép gửi robot ngay khi có robot phù hợp, ghép chung với hàng đợi và được ưu tiên trước các Job.
  - Điểm chuyển hàng: người dùng chọn, hoặc để trống thì hệ thống lấy điểm QUEUE / PARK trống gần nhất theo đường đi.
- **"Chỉ định robot"**:
  - Robot rảnh thì đi ngay. Robot đang bận thì ca ghi `rescueMode = ROBOT` và chờ robot đó.
  - Thứ tự của robot vừa rảnh là: chuyến còn lại của cùng yêu cầu trước, rồi mới đến việc cứu (đúng kịch bản "RBT-1 làm xong việc của mình, giao nốt chuyến 1 thùng, rồi đi cứu").
- **Danh sách robot** hiện đường đi tới điểm chuyển hàng, pin, điểm, robot gợi ý (★), và robot "chờ được".
- **Trước khi robot tới:**
  - Còn đang chờ: "Đổi" hoặc "Rút lại yêu cầu".
  - Robot đang trên đường: "Gọi robot về". Gọi về thì xoá cách chọn để người dùng chọn lại.
- **Robot cứu không tới được** (lệnh di chuyển FAILED / CANCELLED):
  - Hệ thống chọn: ca quay về chờ và hệ thống chọn lại.
  - Người dùng chỉ định: ca quay về chờ người dùng chọn lại, kèm thông báo `RECOVERY_ROBOT_DROPPED`.

## 7. Hiển thị trên web

**Khung "Điều phối"** trong chi tiết Job:
- **Dòng quyết định:** "Hệ thống chọn RBT-002" hoặc "Người dùng chỉ định RBT-001", kèm câu giải thích:
  - điểm thấp nhất;
  - vừa giao chuyến trước của cùng yêu cầu;
  - robot điểm thấp hơn được giao việc khác (kèm tổng điểm hai cách ghép);
  - robot tốt hơn bị từ chối lúc bắt đầu;
  - người dùng chỉ định.
- **Bảng lúc quyết định:**
  - các cột: đường đi (thật, hoặc "≈ … (đường thẳng)"), pin, rảnh, điểm;
  - rê chuột vào điểm sẽ thấy cách tính `điểm = đường + pin − rảnh`;
  - cột Kết quả: Được chọn / Giao cho Job khác / Chờ cho Job khác / Từ chối lúc bắt đầu / Không được chọn / lý do bị loại.
- **"Các cách ghép đã xét"** nếu có nhiều việc được ghép cùng lúc.
- **"Nếu bắt đầu bây giờ":** chỉ hiện khi Job chưa có robot. Có nút "Chỉ định robot này" hoặc "Chỉ định (chờ robot rảnh)".

**Dòng chuyến trong chi tiết yêu cầu:** lý do chờ được diễn giải, ví dụ "Chờ robot được chỉ định…", "Robot đã được giao việc khác…", "Chưa có robot nào nhận được…".

## 8. Dữ liệu

| Bảng | Cột mới |
|---|---|
| `fleet.dispatch_decisions` | `selection_source`, `explanation` (jsonb), `alternatives` (jsonb) |
| `execution.jobs` | `reserved_robot_id`, `reserved_by`, `reserved_at` |
| `execution.job_recovery_cases` | `rescue_mode`, `rescue_robot_id`, `rescue_endpoint_id`, `rescue_requested_by`, `rescue_requested_at` |

Trạng thái xác nhận định vị **chỉ nằm trong bộ nhớ** (`LocalizationVerificationStore`). Đây là có chủ đích: backend khởi động lại thì phải xác nhận lại.

## 9. File chính

**Backend Fleet:**
- [DispatchContracts.cs](../../backend/src/Modules/Fleet/Contracts/DispatchContracts.cs)
- [DispatchEligibility.cs](../../backend/src/Modules/Fleet/Features/Dispatch/DispatchEligibility.cs)
- [DispatchService.cs](../../backend/src/Modules/Fleet/Features/Dispatch/DispatchService.cs)
- [LocalizationVerification.cs](../../backend/src/Modules/Fleet/Features/Dispatch/LocalizationVerification.cs)

**Backend WorkflowExecution:**
- [DispatchPlanner.cs](../../backend/src/Modules/WorkflowExecution/Services/DispatchPlanner.cs)
- [DispatchPathService.cs](../../backend/src/Modules/WorkflowExecution/Services/DispatchPathService.cs)
- [JobExecutionEngine.Dispatch.cs](../../backend/src/Modules/WorkflowExecution/Execution/JobExecutionEngine.Dispatch.cs)
- `JobExecutionEngine.cs`: Start, chỉ định robot, robot cứu
- [JobQueueProcessor.cs](../../backend/src/Modules/WorkflowExecution/Services/JobQueueProcessor.cs)

**Web:**
- [DispatchPanel.tsx](../../web/src/features/jobs/DispatchPanel.tsx)
- [dispatchText.ts](../../web/src/features/jobs/dispatchText.ts)
- `JobRecoveryPanel.tsx` (bước 5)
- `AutoLocalizeSection.tsx` (xác nhận định vị)

## 10. Kiểm thử

- **Unit test backend:** 1296 test qua, trong đó có 25 test mới:
  - điểm, đường thật, ngược làn, không có đường, không có bundle;
  - xác nhận định vị theo `bootId`;
  - thuật toán ghép;
  - chuyến kế tiếp của cùng yêu cầu;
  - chỉ định robot đang bận, bỏ chỉ định, robot chỉ định vào bảo trì;
  - ứng cứu "hệ thống chọn" và "chỉ định robot đang bận".
- **Web:** typecheck qua, 326 test qua (có 7 test mới cho `dispatchText`).
- **App:** 285 test qua.
- **Chạy thật trên sim MAP-ONE-V030** (backend Semantic, 2 robot): xem mục 11.

## 11. Kết quả chạy trên sim V030

**Xác nhận định vị khi backend khởi động:** hệ thống tự gửi `AUTO_LOCALIZE` cho cả hai robot. Cả hai đều SUCCEEDED (CANDIDATE_MATCH, điểm khớp 0.88 và 0.94) mà không phải đứng ở nhà.

**D2: hai yêu cầu cùng xếp hàng** (INBOUND 2 thùng + OUTBOUND 2 thùng):
- Hệ thống chọn RBT-001 cho INBOUND: đường đi thật 3.60 m, điểm 3.75, so với RBT-002 4.80 m.
- RBT-002 nhận OUTBOUND (3.58 m).
- Cả hai hoàn thành trong khoảng 4 phút, không phải can thiệp tay.

**R-RL (Payload Recovery, chỉ định RBT-001 khi nó đang bận):**
- Mọi bước của luồng cứu hộ đều trả 200 (yêu cầu, nhận ca, đánh giá, dỡ hàng, khiêng robot tới PARKING-A). Chỉ định RBT-001 lúc nó đang EXECUTING thì ca chuyển sang chờ, không còn lỗi 409.
- RBT-001 giao xong chuyến của nó lúc 14:37:13, và 5 giây sau nhận chuyến còn lại của cùng yêu cầu (`SAME_REQUEST`). Xong chuyến đó, RBT-001 được gửi đi cứu. Thứ tự này đúng yêu cầu.
- Chạy thật đã lộ ra 3 lỗi. Cả 3 đã được sửa và có unit test:
  1. **Robot hỏng đã khiêng đi vẫn đứng đầu hàng chờ traffic** của vùng kệ, nên RBT-001 chờ mãi. Đã sửa bằng `WithdrawRequests` (rút yêu cầu, giữ ô đang đứng, không cách ly), gọi khi kỹ thuật viên đánh giá và khi khiêng robot đi.
  2. **E-stop không kết thúc bản gán Job trong Fleet**, nên robot cứu bị trùng khoá `i_x_job_assignments_job_id`. Đã sửa ở hai chỗ: E-stop kết thúc bản gán của các lệnh nó đóng, và khi gửi robot mới thì bản gán cũ không còn lệnh nào đang chạy sẽ được kết thúc.
  3. **Chuyến 1 thùng chạy trước chuyến 3 thùng** vì gần hơn. Đã sửa: thứ tự hàng đợi quyết định việc nào chạy trước, thuật toán ghép chỉ quyết định robot nào nhận việc nào.
- Thêm thời gian chờ 30 giây: một cặp (việc, robot) vừa bị từ chối thì không thử lại ngay ở mỗi lượt 2 giây.
- Sau khi khởi động lại backend, RBT-001 đứng giữa hai dãy kệ nên quét laser không chắc chắn (AMBIGUOUS, 0.94 so với 0.82). Robot không được giao việc cho tới khi xác nhận tay "Robot ở đây". Đây là hành vi đúng của cơ chế xác nhận định vị.
- Lần chạy dừng ở đây theo yêu cầu. Phần test còn lại chuyển sang robot thật: [kich-ban-test-robot-that.md](kich-ban-test-robot-that.md).
