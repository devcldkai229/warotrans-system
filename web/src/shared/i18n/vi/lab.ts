/** Vietnamese for the Fault Injection Lab and the Jira / AI-from-journal actions; keys are the English sentences. */
export const vi_lab: Record<string, string> = {
  'Fault Injection Lab': 'Phòng thử lỗi (Fault Injection Lab)',
  'Test benches only. One fault per transport request; the AI investigates it from the evidence alone.':
    'Chỉ dùng trên bàn thử. Mỗi yêu cầu vận chuyển một lỗi; AI chỉ dựa vào bằng chứng để điều tra.',
  'Fault': 'Lỗi',
  'Choose a fault…': 'Chọn lỗi…',
  'Transport request (running)': 'Yêu cầu vận chuyển (đang chạy)',
  'None (file under the robot’s open trip)': 'Không (ghi vào chuyến đang mở của robot)',
  'Ends after (s)': 'Tự kết thúc sau (giây)',
  'Injecting…': 'Đang tạo lỗi…',
  'Inject': 'Tạo lỗi',
  'Injections': 'Các lỗi đã tạo',
  'Injected': 'Lúc tạo',
  'Ends': 'Kết thúc',
  'Nothing injected yet.': 'Chưa tạo lỗi nào.',
  'The robot does it (its gateway must run with LAB_ENABLED); it ends by itself after the TTL.':
    'Robot thực hiện (gateway phải chạy với LAB_ENABLED); tự kết thúc khi hết thời gian.',
  'The backend does it.': 'Backend thực hiện.',
  'You do it (scan the wrong label, do not confirm, restart the backend); the Lab only records when.':
    'Bạn tự thực hiện (quét sai nhãn, không xác nhận, khởi động lại backend); Lab chỉ ghi lại thời điểm.',
  'Jira ticket': 'Phiếu Jira',
  'Review & push to Jira…': 'Xem lại và đẩy lên Jira…',
  'Push to Jira': 'Đẩy lên Jira',
  'Investigating…': 'Đang điều tra…',
  'Test benches only (Admin or Technician). Break a robot down to run the payload recovery; Repair makes it drive again.':
    'Chỉ dùng trên máy thử (Admin hoặc Kỹ thuật viên). Làm hỏng robot để chạy luồng payload recovery; bấm Sửa để robot chạy lại.',
  'The Fault Injection Lab is off on this backend (Lab:Enabled). The home simulation stack turns it on.':
    'Backend này đang tắt Fault Injection Lab (Lab:Enabled). Bộ giả lập ở nhà tự bật nó.',
  'Robot breakdown': 'Robot hỏng',
  'Break all robots': 'Làm hỏng tất cả robot',
  'Repair all robots': 'Sửa tất cả robot',
  'Break down gives the robot one of these faults at random; its cargo stays on it. Then follow the payload recovery (or report it works again). Repair undoes the fault and the robot works again. Real robots react too (their gateway runs with LAB_ENABLED=true).':
    'Làm hỏng sẽ gây ngẫu nhiên một trong các lỗi dưới đây; hàng vẫn nằm trên robot. Sau đó làm theo luồng payload recovery (hoặc báo robot đã hoạt động lại). Bấm Sửa để gỡ lỗi, robot hoạt động lại. Robot thật cũng bị (gateway chạy với LAB_ENABLED=true).',
  'Break down stops the robot at once: its move fails with ROBOT_DRIVE_FAULT, every new move is refused, and its cargo stays on it. Then follow the payload recovery (or report it works again). Repair undoes the fault and the robot works again. Real robots react too (their gateway runs with LAB_ENABLED=true).':
    'Bấm Làm hỏng thì robot dừng ngay: lệnh đang chạy hỏng với ROBOT_DRIVE_FAULT, mọi lệnh di chuyển mới bị từ chối, hàng vẫn nằm trên robot. Sau đó làm theo luồng payload recovery (hoặc báo robot chạy lại được). Bấm Sửa để gỡ lỗi, robot hoạt động lại. Robot thật cũng phản ứng (gateway chạy với LAB_ENABLED=true).',
  'Drive broken: it stops dead, its move fails with ROBOT_DRIVE_FAULT, every new move is refused.':
    'Hỏng truyền động: robot đứng khựng, lệnh đang chạy hỏng với ROBOT_DRIVE_FAULT, mọi lệnh di chuyển mới bị từ chối.',
  'Software faults (developer, Jira)': 'Lỗi phần mềm (developer, Jira)',
  'Inject one, then run a trip on that robot. Open the incident in AI investigation: the AI should name a DEVELOPER owner; create the IssueReport, then send it to Jira. Repair ends the fault.':
    'Gây một lỗi, rồi cho robot đó chạy một chuyến. Mở sự cố trong AI investigation: AI phải chỉ ra người chịu trách nhiệm là DEVELOPER; tạo IssueReport rồi gửi sang Jira. Bấm Sửa để gỡ lỗi.',
  'Navigation keeps aborting: its next 4 moves are sent to an unreachable goal and fail. The AI should find NAV_ABORT_LOOP with no hardware, obstacle or link cause: a navigation software fault.':
    'Dẫn đường liên tục bị hủy: 4 lệnh di chuyển kế tiếp bị đổi sang đích không tới được và thất bại. AI phải tìm ra NAV_ABORT_LOOP mà không có nguyên nhân phần cứng, vật cản hay mất kết nối: lỗi phần mềm dẫn đường.',
  'Stale command result: 2 s after its next command result, the robot reports the same command again with the opposite outcome. The AI should find STALE_COMMAND_RESULT: a gateway software fault.':
    'Kết quả lệnh cũ: 2 giây sau khi báo kết quả lệnh kế tiếp, robot báo lại chính lệnh đó với kết quả ngược lại. AI phải tìm ra STALE_COMMAND_RESULT: lỗi phần mềm gateway.',
  'Move frozen: it accepts the next move but never drives (MOVE_STUCK); Repair fails that move.':
    'Lệnh di chuyển bị treo: robot nhận lệnh kế tiếp nhưng không chạy (MOVE_STUCK); bấm Sửa thì lệnh đó báo thất bại.',
  'Wrong map: it proposes its plans with another map fingerprint, traffic refuses them (MAP_FINGERPRINT_MISMATCH).':
    'Sai bản đồ: robot gửi kế hoạch với fingerprint bản đồ khác, traffic từ chối (MAP_FINGERPRINT_MISMATCH).',
  'Broken since': 'Hỏng từ lúc',
  'Robot loses its network': 'Robot mất mạng',
  'Press it while the robot is driving a trip. The robot stops, shows Offline, and the trip waits. Repair gives the network back; after 15 minutes it comes back by itself.':
    'Bấm khi robot đang chạy một chuyến. Robot dừng lại, hiện Offline, chuyến đứng chờ. Bấm Sửa để trả mạng lại; sau 15 phút mạng tự có lại.',
  'Repaired within 2 minutes, containers on the robot: the same robot carries on with the trip.':
    'Sửa trong vòng 2 phút, robot đang chở thùng: chính robot đó chạy tiếp chuyến.',
  'Nothing on the robot yet: the trip goes back to the queue at once and the next free robot takes it (the same one if no other is free).':
    'Robot chưa chở gì: chuyến quay lại hàng đợi ngay, robot rảnh kế tiếp sẽ nhận (vẫn là robot cũ nếu không có robot nào khác rảnh).',
  'Longer than 2 minutes with containers on the robot: a payload recovery opens and a person decides.':
    'Quá 2 phút mà robot đang chở thùng: hệ thống mở payload recovery để người xử lý.',
  'No network since': 'Mất mạng từ lúc',
  'Cut the network': 'Ngắt mạng',
  'Repair': 'Sửa',
  'Break down': 'Làm hỏng',
  'No robot yet.': 'Chưa có robot nào.',
  'Any fault': 'Lỗi bất kỳ',
  'Every robot (one fault each)': 'Tất cả robot (mỗi robot một lỗi)',
  'Stop every active fault': 'Dừng mọi lỗi đang chạy',
  'MQTT link lost': 'Mất kết nối MQTT',
  'Lidar stopped': 'Lidar ngừng hoạt động',
  'Robot clock jump': 'Đồng hồ robot nhảy giờ',
  'Navigation keeps aborting': 'Dẫn đường liên tục bị hủy',
  'MOVE frozen': 'Lệnh di chuyển bị treo',
  'Wrong map bundle': 'Sai bản đồ',
  'Phantom reservation': 'Robot ma chiếm đường',
  'Head-on pair': 'Hai robot đối đầu',
  'Host restart mid-trip': 'Khởi động lại backend giữa chuyến',
  'Wrong container scanned': 'Quét nhầm thùng hàng',
  'Nobody confirms': 'Không ai xác nhận',
  'Robot breaks down': 'Robot hỏng',
  'Stale command result': 'Kết quả lệnh đến muộn',
  'No robot chosen': 'Không chọn robot',
  'Default {default} s, from 1 to {max} s.': 'Mặc định {default} giây, cho phép từ 1 đến {max} giây.',
  'What happens': 'Chuyện gì xảy ra',
  'Who does it': 'Ai thực hiện',
  'How to run it': 'Cách chạy',
  'When the time is up': 'Khi hết giờ',
  'The AI should find': 'AI cần phát hiện',
  'How long the fault lasts, from the moment you press Inject. When the time is up the Lab removes it by itself: the robot undoes its own fault, the backend removes what it added; for faults you do yourself it only closes the recorded window. Press Stop in the list below to end it earlier.':
    'Lỗi kéo dài bao lâu, tính từ lúc bấm Tạo lỗi. Hết giờ, Lab tự gỡ lỗi: robot tự bỏ lỗi của nó, backend bỏ thứ nó đã thêm; còn lỗi do bạn tự làm thì Lab chỉ đóng khoảng thời gian đã ghi. Muốn dừng sớm, bấm Dừng ở danh sách bên dưới.',
  'The robot loses its network: the backend hears nothing from it (no telemetry, no command results) and it hears no command. It stops where it is, shows Offline, and its trip waits.':
    'Robot mất mạng: backend không nghe được gì từ robot (không telemetry, không kết quả lệnh) và robot không nhận được lệnh. Robot dừng tại chỗ, hiện Ngoại tuyến, chuyến đứng chờ.',
  'Choose a robot that is running a trip, then inject.': 'Chọn một robot đang chạy chuyến rồi bấm Tạo lỗi.',
  'On Repair, or when the time is up, the robot reconnects by itself. Back within 2 minutes, the trip carries on.':
    'Bấm Sửa hoặc hết giờ, robot tự kết nối lại. Có mạng lại trong vòng 2 phút thì chuyến chạy tiếp.',
  'The lidar driver on the robot is paused: /scan goes silent, Nav2 no longer sees obstacles and the robot usually stops.':
    'Driver lidar trên robot bị tạm dừng: /scan không còn dữ liệu, Nav2 không thấy vật cản nữa và robot thường sẽ dừng lại.',
  'Best on a robot that is driving a trip.': 'Nên chọn robot đang chạy chuyến.',
  'When the time is up the lidar driver resumes and /scan comes back.':
    'Hết giờ, driver lidar chạy lại và /scan có dữ liệu trở lại.',
  'The robot reports its clock offset_s seconds ahead of the real time (only the reported time: the robot’s real clock is not changed).':
    'Robot báo giờ nhanh hơn giờ thật offset_s giây (chỉ giờ báo lên bị lệch, đồng hồ thật của robot không bị đổi).',
  'Choose a robot (running a trip is best), then inject.':
    'Chọn một robot (tốt nhất là robot đang chạy chuyến) rồi bấm Tạo lỗi.',
  'When the time is up the robot reports its real time again.': 'Hết giờ, robot báo lại giờ thật.',
  'How many seconds the reported clock jumps ahead (45 = 45 s ahead).':
    'Số giây giờ báo lên bị nhảy tới (45 = nhanh hơn 45 giây).',
  'The robot’s next navigation goals are swapped for an unreachable point: Nav2 really aborts and the robot retries, several times in a row, as if it could not find a way.':
    'Các đích dẫn đường tiếp theo của robot bị thay bằng một điểm không tới được: Nav2 thật sự hủy, robot thử lại, nhiều lần liên tiếp, như thể không tìm được đường.',
  'Choose a robot that will receive a move soon (a running trip), then inject.':
    'Chọn robot sắp nhận lệnh di chuyển (đang chạy chuyến) rồi bấm Tạo lỗi.',
  'When the time is up the goals not yet broken are dropped and navigation is normal again.':
    'Hết giờ, số lần hỏng còn lại bị bỏ và dẫn đường trở lại bình thường.',
  'How many navigation goals in a row are broken (4 = the next 4).':
    'Số đích dẫn đường liên tiếp bị làm hỏng (4 = 4 đích tiếp theo).',
  'The robot accepts its next move but never drives: it stands still as if stuck, while the backend thinks it is moving.':
    'Robot nhận lệnh di chuyển tiếp theo nhưng không chạy: đứng im như bị kẹt, trong khi backend tưởng robot đang di chuyển.',
  'Inject before the robot gets its next move (a running trip); only that one move is frozen.':
    'Tạo lỗi trước khi robot nhận lệnh di chuyển kế tiếp (đang chạy chuyến); chỉ đúng một lệnh đó bị treo.',
  'When the time is up the frozen move is reported FAILED; the backend handles it like a real failed move and later moves run normally.':
    'Hết giờ, lệnh bị treo được báo FAILED; backend xử lý như một lần di chuyển hỏng thật, các lệnh sau chạy bình thường.',
  'The robot asks traffic for its plans with another map’s fingerprint, as if it ran a different map than the published one.':
    'Robot xin đường (traffic) với fingerprint của một bản đồ khác, như thể robot đang chạy bản đồ khác với bản đã publish.',
  'When the time is up the robot sends its real map fingerprint again.':
    'Hết giờ, robot gửi lại đúng fingerprint bản đồ thật.',
  'The backend reserves a disc of the map as if an invisible robot stood there. A robot whose route goes through it waits in front of it.':
    'Backend giữ chỗ một vùng tròn trên bản đồ, như thể có một robot vô hình đứng đó. Robot nào có đường đi qua vùng này sẽ phải đứng chờ trước nó.',
  'Fill x and y with a point on a robot’s route (map metres), no robot needed. Start a trip that passes there.':
    'Nhập x, y là một điểm nằm trên đường robot sẽ đi (mét, theo toạ độ bản đồ), không cần chọn robot. Sau đó chạy một chuyến đi qua điểm đó.',
  'When the time is up the invisible robot is removed and the waiting robot drives on.':
    'Hết giờ, robot vô hình bị gỡ và robot đang chờ chạy tiếp.',
  'X of the disc centre, in map metres (required).':
    'Toạ độ X của tâm vùng tròn, đơn vị mét trên bản đồ (bắt buộc).',
  'Y of the disc centre, in map metres (required).':
    'Toạ độ Y của tâm vùng tròn, đơn vị mét trên bản đồ (bắt buộc).',
  'Radius of the disc in metres (0–1.5; 0.30 by default).':
    'Bán kính vùng tròn, đơn vị mét (0–1.5; mặc định 0.30).',
  'Two robots meet head-on in the same corridor. The Lab does not do it: you create two transport requests whose routes cross in opposite directions.':
    'Hai robot đi ngược chiều gặp nhau trong cùng một hành lang. Lab không tự làm việc này: bạn tạo hai yêu cầu vận chuyển có đường đi ngược chiều nhau.',
  'Inject first (it marks the start), then create the two requests at once.':
    'Bấm Tạo lỗi trước (để đánh dấu lúc bắt đầu), rồi tạo ngay hai yêu cầu.',
  'When the time is up only the recorded window closes; nothing changes on the robots.':
    'Hết giờ, Lab chỉ đóng khoảng thời gian đã ghi; robot không bị thay đổi gì.',
  'The backend is stopped and started again while a trip runs. You do it yourself.':
    'Backend bị tắt rồi bật lại trong lúc chuyến đang chạy. Bạn tự làm việc này.',
  'Inject, then stop and start the backend while a robot is driving. The list on this page is kept in memory: it is empty after the restart.':
    'Bấm Tạo lỗi, rồi tắt và bật lại backend trong lúc robot đang chạy. Danh sách lỗi trên trang này nằm trong bộ nhớ nên sẽ trống sau khi khởi động lại.',
  'When the time is up only the recorded window closes.': 'Hết giờ, Lab chỉ đóng khoảng thời gian đã ghi.',
  'At a handover, staff scans another container’s label instead of the expected one. You do it yourself on the phone.':
    'Tại điểm giao nhận, nhân viên quét nhãn của một thùng khác thay vì thùng đúng. Bạn tự làm trên điện thoại.',
  'Inject, then at the next pick-up or unload scan a wrong container label.':
    'Bấm Tạo lỗi, rồi ở lần lấy hàng hoặc dỡ hàng kế tiếp hãy quét nhãn của thùng khác.',
  'At a handover, nobody confirms for several minutes. You do it yourself: just do not press confirm.':
    'Tại điểm giao nhận, không ai xác nhận trong vài phút. Bạn tự làm: chỉ cần không bấm xác nhận.',
  'Inject when a robot arrives at a handover, then wait without confirming.':
    'Bấm Tạo lỗi khi robot tới điểm giao nhận, rồi chờ mà không xác nhận.',
  'When the time is up only the recorded window closes: confirm the step yourself afterwards.':
    'Hết giờ, Lab chỉ đóng khoảng thời gian đã ghi: sau đó bạn tự xác nhận bước đó.',
  'The robot breaks down: it stops dead, reports ROBOT_DRIVE_FAULT and its running move fails; the cargo stays on it.':
    'Robot hỏng: đứng im, báo ROBOT_DRIVE_FAULT và lệnh di chuyển đang chạy bị hỏng; hàng vẫn nằm trên robot.',
  'Use the Robot breakdown panel above, or choose a robot here. Then follow the payload recovery.':
    'Dùng khung Robot hỏng ở trên, hoặc chọn robot ở đây. Sau đó làm theo luồng payload recovery.',
  'It lasts until you repair it (Stop), an hour at most; then the robot drives again.':
    'Kéo dài tới khi bạn sửa (Dừng), tối đa 1 giờ; sau đó robot chạy lại được.',
  'After the robot’s next command result, it sends the same command again 2 s later with the opposite result (for example SUCCEEDED after it was cancelled). The backend must ignore the late result.':
    'Sau khi robot báo kết quả lệnh kế tiếp, 2 giây sau nó gửi lại đúng lệnh đó với kết quả ngược lại (ví dụ SUCCEEDED sau khi lệnh đã bị hủy). Backend phải bỏ qua kết quả đến muộn này.',
  'Choose a robot that is running a trip, then inject; the next command it finishes triggers it, once.':
    'Chọn robot đang chạy chuyến rồi bấm Tạo lỗi; lệnh đầu tiên robot làm xong sẽ kích hoạt lỗi, chỉ một lần.',
  'When the time is up nothing more is sent (if no command finished in time, nothing happened).':
    'Hết giờ, robot không gửi gì thêm (nếu trong thời gian đó không có lệnh nào xong thì lỗi không xảy ra).',
}
