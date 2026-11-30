# Báo cáo chạy kịch bản 2 robot (Happy Case + Payload Recovery)

Ngày chạy: 28/11/2026, 23:35 → 29/11/2026, 04:26.

**Môi trường:**
- Backend: nhánh `develop` (commit `8b33587a`, đã có Payload Recovery #114, #115), Traffic `Semantic`, map **MAP-ONE-V019**.
- Gazebo: 2 robot mô phỏng; RBT-001 đặt ở Parking A, RBT-002 ở Parking B.

**Cách chạy:**
- Mọi thao tác đều qua API thật, không sửa dữ liệu thẳng trong DB. Script đóng vai:
  - nhân viên kho: nhận/giao hàng theo điểm dừng (claim → begin → confirm có quét mã), kiểm tra chất lượng từng thùng;
  - kỹ thuật viên: các bước của Payload Recovery.
- Khi robot kẹt vật lý trong Gazebo, mình "đẩy tay" robot ra (dời model trong Gazebo), rồi gọi `POST /robots/{id}/commands/localize` và resume Job, giống việc một người ra đẩy robot.

**Sao lưu trước khi chạy:** `infrastructure/snapshots/warotrans_postgres_before_scenarios_20261128.dump`.

---

## 1. Kết quả từng kịch bản

| # | Kịch bản | Yêu cầu | Kết quả | Thời gian | Can thiệp tay |
|---|---|---|---|---|---|
| H1 | INBOUND 6 thùng, có QC, 2 robot | R281126001 | **PARTIALLY_COMPLETED**: 5/6 lên kệ, 1 thùng phải lấy xuống bằng tay | 62 phút | 6 lần (deadlock ở kệ A-2) |
| H2 | RELOCATION 6 thùng, mỗi kệ 2 thùng, 2 robot | R281126003 | **COMPLETED** 6/6 | 5,5 phút | 0 (lần chạy lại, sau khi sửa mô phỏng) |
| H3 | OUTBOUND 6 thùng, có QC, 2 robot | R281126004 | **COMPLETED** 6/6; phiếu xuất tự COMPLETED, thùng ISSUED | 48 phút | 4 lần |
| H4 | 2 yêu cầu độc lập gửi cùng lúc: INBOUND 2 (RBT-002) + OUTBOUND 2 (RBT-001) | R281126005, R281126006 | **COMPLETED** cả 2 | 11 / 18 phút | 2 lần |
| H5a | INBOUND (RBT-001) + RELOCATION (RBT-002) cùng lúc | R281126007, R281126008 | **COMPLETED** cả 2 | 2,5 / 4 phút | 0 |
| H5b | INBOUND + INBOUND cùng lúc (chung cổng Inbound) | R281126009, R281126010 | **COMPLETED** cả 2 | 25 / 28 phút | 2 lần |
| H5c | RELOCATION (RBT-001) + OUTBOUND (RBT-002) cùng lúc | R281126011, R281126012 | **COMPLETED** cả 2 | 2 / 4 phút | 0 |
| R-RL | Payload Recovery, RELOCATION 7 thùng (3 + 3 + 1) | R281126013 | **Không hoàn thành được bằng chức năng hiện có**; kết thúc bằng xử lý tay | 56 phút | xem mục 3 |
| R-IN | Payload Recovery, INBOUND 7 thùng | — | **Chưa chạy** (lý do ở mục 5) | — | — |
| R-OUT | Payload Recovery, OUTBOUND 7 thùng | — | **Chưa chạy** (lý do ở mục 5) | — | — |

**Những gì đã chạy đúng:**
- 1 yêu cầu 6 thùng tự chia thành 2 chuyến × 3 thùng, và **2 robot chạy song song** (H1, H2, H3).
- Gán Job cho từng robot cụ thể (`start {robotId}`) hoạt động (H4, H5).
- Kiểm tra chất lượng **từng thùng một**, cả ở INBOUND lẫn OUTBOUND.
- Phiếu xuất tự COMPLETED khi giao hết; thùng chuyển sang ISSUED.
- Huỷ yêu cầu khi hàng đang trên xe: quét mã và cất về kệ nguồn (`cancellation/.../handover`).
- Tự chạy lại sau `NAVIGATION_BLOCKED` (tối đa 3 lần).
- Robot rảnh tự nhường đường (`IDLE_YIELD`).
- Robot làm xong chuyến của mình thì **tự nhận chuyến còn lại** (1 thùng) của cùng yêu cầu ngay lập tức (R-RL, 03:34:46).
- Các bước kỹ thuật của Payload Recovery đều trả 200: request → claim → verify-location → assessment → source-secure → unload-confirm (điểm QUEUE).

---

## 2. Chức năng còn thiếu (theo mức ưu tiên)

### 2.1. Payload Recovery: không đáp ứng được kịch bản "RBT-1 xong việc rồi mới đến cứu"

| # | Thiếu | Quan sát thực tế | Đề xuất |
|---|---|---|---|
| R1 | **Không xếp lịch ứng cứu cho robot đang bận.** Chỉ gán được robot đang rảnh. | `assign` RBT-001 → `409 robot_not_available` / `robot_busy` / `robot_assigned_to_other_job`, suốt thời gian RBT-001 làm chuyến của mình. Người vận hành phải ngồi bấm lại liên tục. | Thêm "đặt trước robot ứng cứu": chọn RBT-001, hệ thống tự giao nhiệm vụ ứng cứu ngay khi RBT-001 xong Job hiện tại (và xong chuyến còn lại của cùng yêu cầu, nếu muốn thứ tự đó). |
| R2 | **Không có thứ tự ưu tiên** giữa "chuyến còn lại của cùng yêu cầu" và "ứng cứu". | Chuyến 1 thùng được hàng đợi tự giao cho RBT-001 (đúng yêu cầu của bạn), nhưng đó là do may: ứng cứu không nằm trong hàng đợi nên không có gì để so sánh. | Cho ứng cứu vào hàng đợi Job với độ ưu tiên cấu hình được (sau chuyến còn lại của cùng yêu cầu, trước các yêu cầu khác). |
| R3 | **Robot hỏng không bao giờ trả lại các ô đường nó đang giữ.** | RBT-002 hỏng ở (0.53, 0.15), giữ 247 ô. RBT-001 không đi qua được nên không xong được chuyến của mình. `verify-location` sang Parking B **không** giải phóng; `POST /robots/{id}/disable` cũng **không**. Chỉ hết khi robot online lại và gửi vị trí mới. | Khi kỹ thuật viên xác nhận vị trí mới (hoặc robot bị disable / out of service), xoá dấu chiếm chỗ cũ trong bộ điều phối. |
| R4 | **Robot hỏng giữ luôn quyền vào endpoint đích.** | RBT-001 chờ: "goal EP-SHELF-C-1 is taken (**RBT-002 is pulling out of it**)", trong khi RBT-002 đã chết ở Parking B. Thành **vòng chờ khép kín**: ứng cứu cần RBT-001 rảnh → RBT-001 cần C-1 → C-1 bị robot hỏng giữ đến khi được ứng cứu. | Huỷ quyền giữ endpoint của robot ở trạng thái RECOVERY_REQUIRED, hoặc khi đã `source-secure`. |
| R5 | **Hỏng robot không tự mở ca ứng cứu.** | E-stop / robot offline chỉ làm Job PAUSED; phải có người gọi `recovery/request`. | Tự mở ca (hoặc gửi thông báo có nút) khi Job PAUSED vì robot mà trên xe còn hàng. |
| R6 | **Chọn chỗ tự rời đi chưa tốt.** | `source-evacuate` đưa RBT-002 về **Parking A, là nhà của RBT-001** và nằm trên đường A-2 → C-1, nên lại chặn RBT-001. | Khi chọn chỗ đỗ cho robot hỏng, loại nhà của robot khác và các ô đỗ nằm trên lối đi chính. |
| R7 | **Kết quả "xử lý tay" không nhất quán.** | H1: `resolve-manually RETURN_TO_STORAGE` 1 thùng → Job **COMPLETED**. R-RL: 3 thùng → Job **FAILED** `container_reported_failed`. Cả 2 lần, **mọi thùng đều kẹt IN_TRANSIT** (hold OTHER): không về kệ, cũng không HOLD (4 thùng). Robot vẫn `motionHeld = true` sau khi Job kết thúc. | Thống nhất trạng thái Job; RETURN_TO_STORAGE phải đưa thùng về kệ (hoặc HOLD chờ cất); tự bỏ giữ robot khi Job kết thúc. |
| R8 | **Không gỡ được robot đang PAUSED ra khỏi đường.** | Robot thuộc Job PAUSED: `commands/resume` 409, `commands/navigate` 409 `robot_motion_held`, `manual/lease` 409 `job_paused_robot_held`. Cách duy nhất là kết thúc Job. | Thêm thao tác "dời robot sang chỗ tránh" cho Job đang tạm dừng, mà không huỷ Job. |

### 2.2. Điều phối 2 robot (traffic)

| # | Thiếu | Quan sát thực tế | Đề xuất |
|---|---|---|---|
| T1 | **Deadlock khi chờ đích "tại chỗ".** | RBT-002 chờ A-2 tại chỗ ở Parking A (`goal-wait ... waits=in-place`), trong khi RBT-001 ở A-2 chờ chính ô của RBT-002. Kẹt 17 phút, không bên nào tự gỡ. | Khi chờ đích, đi tới điểm chờ (wait point / QUEUE) không nằm trên đường của robot đang ở đích. |
| T2 | **Livelock khi lùi tránh deadlock.** | 2 robot gặp nhau trong cột bên phải và hành lang dưới: bộ điều phối luân phiên bắt robot này lùi rồi robot kia lùi, khoảng 60 giây một lần, kéo dài 7–9 phút (3 lần). | Phân xử cố định (ví dụ robot có hàng hoặc có Job được ưu tiên đi trước, bên kia lùi hẳn ra điểm tránh), và có giới hạn số lần lùi. |
| T3 | **Robot rảnh đứng chắn cổng.** | RBT-001 giao xong ở EP-OUTBOUND rồi **đứng luôn trên cổng**. RBT-002 tới sau thì bị `deadlock-retreat` và Job PAUSED `traffic_robot_unavailable`, không tự chạy lại. | Robot rảnh đang đứng trên cổng / điểm giao nhận phải tự rời đi khi có robot khác cần chỗ đó (hoặc bật `FleetIdle:AutoReturnToPark`). |
| T4 | **Job chờ traffic không có giới hạn thời gian và không cảnh báo.** | RBT-001 ở trạng thái RUNNING 15–17 phút sau lưng robot khác. Lệnh NAVIGATE chưa được gửi xuống Nav2, nên bộ đếm 600 giây của nó không chạy. | Cảnh báo cho Admin/Technician khi một Job chờ traffic quá N phút, kèm tên robot đang chặn. |
| T5 | **Gán robot cụ thể bị trượt khi robot đang tự nhường đường.** | H4: `start {robotId: RBT-001}` → 409 suốt 90 giây vì RBT-001 đang `IDLE_YIELD` (EXECUTING). 2 yêu cầu "gửi cùng lúc" thực tế bắt đầu lệch nhau 90 giây. | Cho phép "giao cho robot X ngay khi rảnh" (xếp hàng theo robot), thay vì trả 409. |
| T6 | Gửi lệnh thừa cho robot đang bị giữ hoặc offline. | `RENEW_AUTHORITY` khoảng 1,5 giây một lần, tất cả REJECTED / ABORTED (183 lệnh trong 17 phút). | Ngừng gia hạn quyền khi robot bị giữ STOP hoặc offline. |

### 2.3. Trạng thái và giao diện

| # | Thiếu / sai | Quan sát |
|---|---|---|
| U1 | Robot hiện **AVAILABLE** khi đang làm Job (đứng chờ ở điểm giao nhận), và cả khi Job **PAUSED / RECOVERY_REQUIRED còn hàng trên xe**. | Lặp lại trong mọi kịch bản. Dễ khiến người vận hành tưởng robot rảnh. |
| U2 | RBT-002 kết nối lại (online, đã định vị) nhưng vẫn **OFFLINE** cho đến khi gọi `put-in-service`. | Lúc khởi động. |
| U3 | Yêu cầu có dòng FAILED thì nằm **PARTIALLY_COMPLETED mãi**, kể cả sau khi bấm huỷ (R-RL bấm cancel xong vẫn PARTIALLY_COMPLETED). | Không có trạng thái kết thúc rõ ràng ("hoàn thành một phần, đã đóng"). |
| U4 | Không có cách **đổi điểm đích** của Job đang chạy. | Kệ A-2 không tới được: muốn giao sang kệ khác thì chỉ còn cách xử lý tay. |
| U5 | Lái tay: `teleop` có `seq` bị 409 `manual_sequence_unavailable`. Không có `seq` thì được chấp nhận nhưng robot (mô phỏng) không nhúc nhích. | Không lùi robot ra khỏi vật cản được bằng web. |
| U6 | Robot record giữ **vị trí cũ** (0.45, 0.11, localization LOST) dù lệnh LOCALIZE đã thành công trên robot; snapshot traffic thì đã đúng. | Sau khi RBT-002 online lại. |

### 2.4. Dữ liệu / cấu hình

- Workflow INBOUND: biến admin `inspectionEndpointId` vẫn trỏ vào **id endpoint của map cũ** (`63bf21ec…`). Bước vẫn tới đúng chỗ nhờ ánh xạ theo mã, nhưng nên cập nhật khi xuất bản map mới.
- Lập chuyến cắt theo thứ tự dòng, nên một chuyến có thể trộn nhiều kệ (H2: A-1 ×2 + C-1 ×1). Đúng với thiết kế, nhưng nên ghi rõ cho người dùng biết.

---

## 3. Payload Recovery (R-RL) diễn ra thế nào

| Giờ | Diễn biến |
|---|---|
| 03:29:47 | R281126013, 7 thùng → 3 chuyến: J281126027 (3 thùng, RBT-001), J281126028 (3 thùng, RBT-002), J281126029 (1 thùng, chờ `robot_busy`). |
| 03:34:46 | RBT-001 xong chuyến 1 và **tự nhận chuyến 1 thùng** (J281126029). ✅ |
| 03:35:23 | RBT-002 "hỏng" khi đang chở 3 thùng ở (0.53, 0.15): E-stop (Job tự PAUSED) và mất kết nối. |
| 03:35:30–31 | request → claim → verify-location → assessment `MANUAL_RECOVERY_REQUIRED` → source-secure → unload-confirm (3 thùng ra điểm QUEUE-A). ✅ |
| 03:35:31 → | `assign` RBT-001 → 409 (đang bận). Thử lại mỗi 20 giây, **không có lần nào được nhận**. ❌ (R1) |
| 03:35 → 03:52 | RBT-001 không đi tiếp chuyến 1 thùng được: bị chặn bởi 247 ô của robot hỏng. Xác nhận vị trí mới và disable đều không giúp gì. ❌ (R3) |
| 03:52 | Cho RBT-002 online lại (mô phỏng "khởi động lại") thì traffic mới cập nhật vị trí, RBT-001 đi tiếp. |
| 04:05 → 04:15 | RBT-001 chờ C-1, vì "RBT-002 is pulling out of it" (robot hỏng vẫn giữ quyền vào C-1). **Vòng chờ khép kín**. ❌ (R4) |
| 04:13 | Kết thúc bằng `resolve-manually RETURN_TO_STORAGE`, rồi huỷ yêu cầu và lấy thùng cuối xuống bằng tay. Kết quả: 3 thùng COMPLETED, 3 FAILED, 1 trả về kệ. |

**Kết luận:** kịch bản bạn yêu cầu (RBT-1 làm xong việc của mình, nhận nốt chuyến 1 thùng, rồi tới cứu RBT-2) **mới đúng ở nửa đầu**: hệ thống tự giao chuyến 1 thùng cho RBT-1. **Phần "tới cứu" chưa làm được** vì thiếu R1, R3 và R4. Thiếu R1 thì không đặt trước được robot ứng cứu. Thiếu R3, R4 thì robot hỏng chặn luôn robot đến cứu.

---

## 4. Vấn đề của bản đồ V019 và bộ mô phỏng (không phải lỗi app)

| # | Vấn đề | Bằng chứng |
|---|---|---|
| M1 | **Kệ A-2 khó vào từ làn bên trái** (làn một chiều đi xuống, sát tường cấm "Keep Out Zone A" ở x ≈ −0.89). | RBT-002 dao động cách đích 0,1–0,2 m suốt 600 giây; mọi đường đi bị `semantic-reject-keepout`. Giống lỗi hôm 25/11. RBT-001 vào từ phía phải thì được (mất 2,5 phút). |
| M2 | **Khe hẹp cạnh khối vật cản quanh (1.0, 0.1)** trên đường từ khu kệ B / giữa map xuống C-1, Inspection, Outbound. | 5 lần `NAVIGATION_BLOCKED` ở cùng điểm (0.97–1.06, −0.02–0.12), cả 2 robot; `collision_monitor` báo liên tục. |
| M3 | **Chỗ rẽ từ giữa map vào làn đi lên A-1** (−0.3, 0). | 2 lần kẹt (H2 lần đầu, H4). |
| M4 | **Không có chỗ tránh nhau** ở hành lang dưới và cột bên phải (x ≈ 1.9). | Các lần livelock / deadlock ở T2. |
| S1 | Gazebo: với `nav_start_delay = 15`, tầng filter (vùng cấm, giới hạn tốc độ) của **sim01 không bao giờ được kích hoạt**: treo ở bước cấu hình `speed_filter_mask_server` (bị lặp lại 2 lần). RBT-001 chạy mà không có vùng cấm. | 3341 cảnh báo "KeepoutFilter: Filter mask was not received" cho sim01, 0 cho sim02. Đặt `nav_start_delay = 30` thì cả 2 robot đều ổn. **Kết quả H1 và H2 lần đầu của RBT-001 không đáng tin**, nên H2 đã chạy lại. |

Đề xuất: mở rộng khe M2 hoặc thêm làn cho đường xuống từ khu kệ B; xem lại tư thế và hướng vào của EP-SHELF-A-2; thêm điểm tránh (wait point) ở hành lang dưới và cột phải; đổi mặc định `nav_start_delay` của `multi_sim_map_one.launch.py` lên 30.

---

## 5. Kịch bản chưa chạy và lý do

- **R-IN (INBOUND 7 thùng)** và **R-OUT (OUTBOUND 7 thùng)** chưa chạy.
- **Lý do:** sau gần 5 giờ chạy, R-RL đã cho thấy các điểm chặn (R1, R3, R4) nằm trong phần chung của Payload Recovery, không phụ thuộc loại workflow. Code ứng cứu (`JobExecutionEngine.PayloadRecovery`, `RecoveryAccess`) không tách nhánh theo INBOUND / RELOCATION / OUTBOUND. Chạy 2 kịch bản này bây giờ gần như chắc chắn gặp lại đúng vòng chờ đó, cộng thêm các điểm kẹt của map (M1–M4).
- **Nên chạy lại sau khi có R1 + R3 + R4.** Kịch bản và script đã sẵn sàng; chỉ cần chạy `python sc.py r-inbound` / `r-outbound` rồi `python rscen.py R-IN` / `R-OUT`.

---

## 6. Dữ liệu đã thay đổi trong DB dev

- **SHELF-B-2** được gắn sang `EP-SHELF-B-01-02` của V019, qua API sửa vị trí (`PUT /storage-locations/{id}`). Đây là việc bạn để lại từ 24/11.
- **Tạo mới:**
  - 14 container `C2811260xx`;
  - 5 phiếu nhập (PN-20261128-000001…5) và 3 phiếu xuất (PX-20261128-000001…3);
  - 13 yêu cầu R281126001…013.
- **Trạng thái thùng:**
  - 10 thùng ISSUED (đã xuất);
  - **4 thùng kẹt IN_TRANSIT** sau `RETURN_TO_STORAGE`: C281126003 (H1), C281126005, C281126006, CTN-20261106-000001 (R-RL). Không về kệ, cũng không HOLD; chính là lỗi R7. Cần xử lý tay.
- **Robot:**
  - RBT-002 đã được bật lại (`enable`) sau khi bị disable trong lúc thử;
  - cả 2 robot đã được bỏ giữ STOP.
- **Khôi phục:** nếu muốn về trạng thái trước khi chạy, dùng `infrastructure/snapshots/warotrans_postgres_before_scenarios_20261128.dump`.

## 7. Công cụ đã dùng (trong scratchpad, không commit)

- `sc.py`: tạo container, phiếu, yêu cầu cho từng kịch bản.
- `ops.py`: "nhân viên" xử lý điểm dừng giao nhận và kiểm tra chất lượng.
- `stall.py`: phát hiện robot đứng yên quá 5 phút.
- `rscen.py`: điều phối kịch bản Payload Recovery.
- `cancel_tr.py`: huỷ yêu cầu và lấy hàng xuống bằng tay.
- `gz_move.sh`: "đẩy tay" robot trong Gazebo.
- `sim02_gateway.sh`: đóng băng / rã đông gateway của RBT-002 để giả lập robot hỏng.
