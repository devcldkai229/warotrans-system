# Kịch bản test cơ chế chọn robot trên robot thật

Áp dụng cho: nhánh `feature/dispatch-single-selection`, map **MAP-ONE-V030**, 2 robot **RBT-001** và **RBT-002**.
Đọc kèm: [co-che-chon-robot.md](co-che-chon-robot.md).

## 0. Chuẩn bị

### 0.1 Backend
1. Chạy backend ở chế độ Semantic, trỏ bundle V030 trên máy lab:
   ```powershell
   $env:Traffic__Mode = "Semantic"
   $env:Traffic__SemanticMapDirectory = "<repo robot>/ros2_ws/src/warotrans_navigation/maps/map_one_v030"
   ```
   Có thể dùng profile `RealRobotZones`, nhưng phải sửa lại đường dẫn bundle cho đúng máy.
2. Khi khởi động, kiểm tra log có đủ các dòng sau:
   - `Applying migration '…_DispatchReservations'` và `'…_DispatchDecisionExplanation'`, chỉ xuất hiện ở lần chạy đầu;
   - `SemanticPolicyBootstrap bound fingerprint=a1b4710f82a1…`;
   - `GET /api/fleet/traffic/semantic-layers` trả **200**.
3. Đăng nhập web bằng tài khoản admin, staff và technician.

### 0.2 Robot
- **RBT-001:** chạy `warotrans_fleet/fleet.launch.py` với `params_file:=…/robot_gateway_semantic.yaml` (`traffic_mode: semantic_active`). Lưu ý: file mặc định `robot_gateway.yaml` đang là `legacy`.
- **RBT-002:** chạy `warotrans_rbt002_bringup/fleet.launch.py` (đã ở `semantic_active`).
- Hai robot đều phải báo `mapVersion = MAP-ONE-V030` và có fingerprint trùng với backend.
- Pin của mỗi robot phải trên 30%.

### 0.3 Dữ liệu
- Kệ A-1, A-2, B-1, B-2 có đủ thùng STORED: tổng ít nhất 7 thùng ở B-1 và B-2 cho OUTBOUND / RELOCATION.
- Không có Job nào đang mở.

### 0.4 Ghi lại cho mỗi bài
- Giờ bắt đầu và kết thúc, mã yêu cầu, mã chuyến.
- Ảnh chụp khung **Điều phối** của từng chuyến: dòng "Hệ thống chọn / Người dùng chỉ định", câu giải thích, và bảng robot.
- Số lần phải can thiệp tay, và lý do.

## 1. Danh sách bài test

| # | Bài | Mục tiêu |
|---|---|---|
| T1 | Khởi động: xác nhận định vị | Robot không phải đứng ở nhà; robot đứng ở vị trí khó định vị thì được xác nhận tay |
| T2 | Một yêu cầu, hệ thống chọn | Khoảng cách đo theo đường đi thật; câu giải thích "điểm thấp nhất" |
| T3 | Hai yêu cầu cùng lúc | Ghép theo nhóm; thứ tự hàng đợi được giữ |
| T4 | Chỉ định robot đang bận | Job chờ robot đó; bỏ chỉ định thì hệ thống chọn lại |
| T5 | Chuyến kế tiếp của cùng yêu cầu | Robot vừa giao xong nhận tiếp chuyến của cùng yêu cầu |
| T6 | **Payload Recovery: chỉ định RBT-001 đang bận** (kịch bản chính) | RBT-001 làm xong việc của mình, nhận chuyến còn lại, rồi mới đi cứu |
| T7 | Payload Recovery: để hệ thống chọn | Hệ thống tự gửi robot cứu ngay khi có robot rảnh |
| T8 | Robot được chỉ định không dùng được | Bỏ chỉ định kèm thông báo |
| T9 | Khởi động lại robot hoặc backend giữa ca | Robot xác nhận định vị lại trước khi nhận việc mới |

## 2. Chi tiết

### T1. Khởi động: xác nhận định vị
1. Đặt **RBT-001 ở PARKING-A** và **RBT-002 ở giữa sàn**, cách xa mọi điểm nhà. Bật cả hai robot, sau đó bật backend.
2. Mở trang robot, mục **Auto-localize**.

**Kỳ vọng:**
- Trong vài giây, backend tự gửi `AUTO_LOCALIZE` không xoay (log: `pose check … sent`).
- RBT-001 hiện "Đã xác nhận định vị · robot đứng ở điểm nhà" (nếu có cấu hình nhà), hoặc "· quét laser khớp bản đồ".
- RBT-002 được xác nhận nhờ quét laser khớp bản đồ, **không cần đưa về nhà**.
- Robot bị báo "Chưa xác nhận được định vị" (ví dụ đứng giữa hai dãy kệ giống nhau):
  - Admin và kỹ thuật viên nhận thông báo "Robot … needs to be localized".
  - Trên trang robot, bấm "Robot ở đây" ở gợi ý đúng: robot chuyển sang "Đã xác nhận", và thông báo tự đóng.
- Robot chưa được xác nhận thì không bao giờ được hệ thống chọn. Bảng Điều phối ghi lý do "Đang xác nhận định vị…" hoặc "Chưa xác nhận được định vị".

**Lỗi nếu:**
- Job báo `robot_not_at_home` (mã lỗi này đã bị bỏ).
- Robot chưa xác nhận mà vẫn nhận việc.

### T2. Một yêu cầu, hệ thống chọn
1. Tạo INBOUND 2 thùng tới A-1, bấm **"Bắt đầu: hệ thống chọn robot"**.

**Kỳ vọng:**
- Khung Điều phối hiện "Hệ thống chọn RBT-xxx" và "ⓘ Điểm thấp nhất…".
- Cột "Đường tới điểm lấy hàng" ghi số mét **không có "≈ … (đường thẳng)"**, tức là đo bằng A*. Số này phải lớn hơn hoặc bằng khoảng cách đường thẳng.
- Rê chuột vào điểm thấy `điểm = đường + pin − rảnh`.

### T3. Hai yêu cầu cùng lúc
1. Tạo INBOUND 2 thùng (A-1, A-2) và OUTBOUND 2 thùng (B-2), bấm "Xếp hàng khi có robot rảnh" cho cả hai, cách nhau không quá 2 giây.

**Kỳ vọng:**
- Mỗi yêu cầu được một robot.
- Nếu robot có điểm thấp hơn bị giao cho yêu cầu kia, câu giải thích ghi rõ "… có điểm thấp hơn ở đây … nhưng được giao cho …, tổng điểm … thay vì …", và có mục "Các cách ghép đã xét".
- **Yêu cầu tạo trước được chạy trước** khi chỉ có một robot rảnh.

### T4. Chỉ định robot đang bận
1. Cho RBT-001 chạy một yêu cầu bất kỳ.
2. Tạo yêu cầu khác. Trong bảng "Nếu bắt đầu bây giờ", bấm **"Chỉ định (chờ robot rảnh)"** ở dòng RBT-001.
3. Trong lúc RBT-001 còn bận, bấm **"Để hệ thống chọn"** trên dải "Chờ RBT-001".

**Kỳ vọng:**
- Bước 2: không có lỗi 409. Job ở trạng thái QUEUED với dải "Chờ RBT-001".
- RBT-002 rảnh cũng **không** lấy Job này.
- Bước 3: dải "Chờ" biến mất, và RBT-002 nhận Job trong khoảng 2 giây. Quyết định ghi "Hệ thống chọn".
- Làm lại bước 2 nhưng **không** bấm "Để hệ thống chọn": RBT-001 xong việc thì nhận ngay Job này, quyết định ghi "Người dùng chỉ định" và "…chỉ định robot này khi nó đang bận…".

### T5. Chuyến kế tiếp của cùng yêu cầu
1. Tạo RELOCATION 7 thùng: B-2 → A-1 ×4 và B-1 → A-2 ×3. Hệ thống chia thành 3 chuyến (3 + 3 + 1).
2. Bấm "Xếp hàng".

**Kỳ vọng:**
- Hai chuyến đầu chạy song song trên hai robot. **Chuyến 3 (1 thùng) chờ**, không chạy trước chuyến 2.
- Robot nào giao xong trước thì nhận chuyến còn lại, với giải thích "…vừa giao xong … của cùng yêu cầu nên nhận tiếp chuyến này", **kể cả khi robot kia gần hơn**.

### T6. Payload Recovery: chỉ định RBT-001 khi đang bận (kịch bản chính)
1. Tạo RELOCATION 7 thùng như T5 và xếp hàng.
2. Khi **RBT-002 đã lấy hàng và đang chạy**, giả lập hỏng: bấm **E-stop** cho RBT-002 trên web. Nếu muốn mô phỏng hỏng hẳn thì rút nguồn motor, nhưng giữ máy tính robot chạy.
3. Làm theo khung Payload Recovery của chuyến đó:
   1. Yêu cầu cứu hộ hàng, rồi nhận ca.
   2. Kỹ thuật viên đánh giá: MANUAL_RECOVERY_REQUIRED.
   3. Nhân viên quét dỡ toàn bộ thùng.
   4. Hai người khiêng RBT-002 tới bãi đỗ trống (ví dụ PARKING-A hoặc PARKING-B), rồi bấm xác nhận "đã khiêng tới …".
4. Bước 5, trong lúc **RBT-001 còn đang chạy chuyến của nó**: bấm **"Chỉ định (chờ robot rảnh)"** ở dòng RBT-001.

**Kỳ vọng:**
- Bước 3:
  - Sau bước đánh giá, robot hỏng **rút mọi yêu cầu traffic** (log `withdraw:<id>:recovery_assessed`).
  - Sau khi khiêng: robot định vị ở chỗ mới (`LOCALIZE`), traffic thấy thân robot ở bãi đỗ.
  - RBT-001 **không bị robot hỏng chặn đường**: không có `waitingReason=Capacity blocker=<RBT-002>` kéo dài, và không có Job nào báo `RESULT_TIMEOUT`.
- Bước 4:
  - Không có lỗi. Ca hiện "Đang chờ RBT-001: robot sẽ tới sau khi xong việc của mình".
  - Thứ tự diễn ra **đúng như sau**:
    1. RBT-001 giao xong chuyến của nó.
    2. RBT-001 **nhận chuyến còn lại của cùng yêu cầu** (giải thích "vừa giao xong … của cùng yêu cầu").
    3. RBT-001 giao xong chuyến đó.
    4. Ca ứng cứu chuyển sang "RBT-001 đang tới …", quyết định có Trigger RECOVERY, nguồn "Người dùng chỉ định", giải thích "…khi nó đang bận…".
  - Robot cứu được gửi **không** gặp lỗi `recovery_move_failed` hay "duplicate key … job_assignments".
- Khi RBT-001 tới điểm chuyển hàng: quét thùng lên RBT-001, xác nhận chuyển hàng, rồi bấm Resume. Chuyến đó giao xong.
- Kết thúc: yêu cầu COMPLETED. RBT-002 vẫn bị giữ STOP (hỏng hẳn); kỹ thuật viên đưa vào bảo trì hoặc vận hành lại sau.

**Đo:**
- Thời gian từ lúc chỉ định RBT-001 tới lúc RBT-001 bắt đầu đi cứu.
- Số lần phải can thiệp tay. Mục tiêu là 0, ngoài các thao tác của người trong luồng cứu hộ.

### T7. Payload Recovery: để hệ thống chọn
Làm như T6, nhưng ở bước 5 bấm **"Để hệ thống chọn robot"** và để trống điểm chuyển hàng.

**Kỳ vọng:**
- Ca hiện "Đang chờ hệ thống gửi robot".
- Robot rảnh đầu tiên (sau chuyến còn lại của cùng yêu cầu, nếu có) được gửi tới **điểm QUEUE/PARK trống gần nhất theo đường đi**.
- Quyết định ghi "Hệ thống chọn".
- **Gọi robot về** giữa đường: ca quay về "chưa yêu cầu", người dùng chọn lại được.

### T8. Robot được chỉ định không dùng được
1. Làm bước 1–2 của T4 (chỉ định RBT-001 đang bận).
2. Đưa RBT-001 vào **bảo trì**, hoặc tắt robot quá 2 phút.

**Kỳ vọng:**
- Trong vài giây, chỉ định bị bỏ và Job quay về cho hệ thống chọn.
- Admin nhận thông báo "Job … no longer waits for RBT-001".
- Với ca ứng cứu (làm như T6 rồi đưa RBT-001 vào bảo trì): ca quay về chờ người chọn lại, và có thông báo "robot … cannot fetch the cargo".

### T9. Khởi động lại giữa ca
1. Khi hai robot đang rảnh ở **giữa sàn**, khởi động lại backend.
   - **Kỳ vọng:** cả hai tự xác nhận định vị lại (T1) rồi mới nhận việc mới. Không có lỗi `robot_not_at_home`.
2. Khởi động lại riêng gateway hoặc máy tính của RBT-002 (bootId mới).
   - **Kỳ vọng:** chỉ RBT-002 chuyển sang "Đang xác nhận định vị…" rồi "Đã xác nhận"; RBT-001 không bị ảnh hưởng.

## 3. Các lỗi đã sửa cần để ý trên robot thật

Ba lỗi này lộ ra khi chạy sim ngày 30/11 và đã được sửa. Trên robot thật cần xác nhận chúng **không còn**:

| Lỗi | Dấu hiệu nếu còn |
|---|---|
| Robot hỏng (đã khiêng đi) vẫn đứng đầu hàng chờ traffic của vùng kệ | Robot kia đứng chờ mãi, log `traffic_plan … Capacity:blocker=<robot hỏng>`, sau 600 s Job PAUSED `RESULT_TIMEOUT` |
| E-stop không kết thúc bản gán Job trong Fleet | Gửi robot cứu bị `recovery_move_failed`, log `duplicate key … i_x_job_assignments_job_id` |
| Chuyến 1 thùng chạy trước chuyến 3 thùng của cùng yêu cầu | Ở T5 chuyến 3 chạy khi chuyến 2 còn chờ |

## 4. Sau khi test
- Ghi kết quả từng bài (Đạt / Không đạt, kèm ảnh khung Điều phối) vào `docs/reports/<ngày>-test-chon-robot-robot-that.md`.
- Đưa RBT-002 khỏi trạng thái giữ STOP hoặc bảo trì.
- Đóng các ca ứng cứu còn mở.
