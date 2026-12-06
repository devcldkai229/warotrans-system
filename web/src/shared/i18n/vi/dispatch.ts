/** Vietnamese for robot dispatch (điều phối): who chose the robot and why, robots named while busy, the pose check. */
export const vi_dispatch: Record<string, string> = {
  // Dispatch panel of a Job
  'Let the system choose': 'Để hệ thống chọn',
  'Start: the system chooses the robot': 'Bắt đầu: hệ thống chọn robot',
  'Not started yet: {reason}': 'Chưa bắt đầu: {reason}',
  'If it started now': 'Nếu bắt đầu bây giờ',
  'Name this robot': 'Chỉ định robot này',
  'Name it (wait for it)': 'Chỉ định (chờ robot rảnh)',
  '(second robot of a payload recovery)': '(robot thứ hai của ca cứu hộ hàng)',
  'Way to the pickup': 'Đường tới điểm lấy hàng',
  Outcome: 'Kết quả',
  'Pairings weighed ({count})': 'Các cách ghép đã xét ({count})',
  'total {total}': 'tổng {total}',
  chosen: 'đã chọn',
  'Waits for {robot}': 'Chờ {robot}',
  'the named robot': 'robot được chỉ định',
  'Named by a person at {time}. It starts on that robot as soon as the robot is free.':
    'Được chỉ định lúc {time}. Công việc sẽ chạy trên robot đó ngay khi robot rảnh.',

  // Recovery: the second robot
  'chosen by the system': 'hệ thống chọn',
  'named by a person': 'do người chỉ định',
  'Waiting for the system to send a robot (as soon as one is free).': 'Đang chờ hệ thống gửi robot (ngay khi có robot rảnh).',
  'Waiting for {robot}: it comes once it has finished its own work.': 'Đang chờ {robot}: robot sẽ tới sau khi xong việc của mình.',
  'Transfer point: {place}': 'Điểm chuyển hàng: {place}',
  'the best free point, chosen when the robot is sent': 'điểm trống tốt nhất, chọn lúc gửi robot',
  'Withdraw the request': 'Rút lại yêu cầu',
  'The system chooses the best free point': 'Hệ thống chọn điểm trống tốt nhất',
  'Let the system choose the robot': 'Để hệ thống chọn robot',
  'Or name a robot (a busy one is waited for):': 'Hoặc chỉ định một robot (robot đang bận sẽ được chờ):',
  'Way to the transfer point': 'Đường tới điểm chuyển hàng',
  State: 'Trạng thái',
  suggested: 'gợi ý',
  'Send {robot}': 'Gửi {robot}',
  'Keep the current request': 'Giữ yêu cầu hiện tại',

  // Distances, scores, explanations
  '≈ {meters} (straight line)': '≈ {meters} (đường thẳng)',
  '{score} = {way} (way) + {battery} (battery) − {idle} (idle)': '{score} = {way} (đường đi) + {battery} (pin) − {idle} (rảnh)',
  'Waits for the named robot {robot}': 'Chờ robot được chỉ định {robot}',
  'The robots went to other work: {list}': 'Robot đã được giao việc khác: {list}',
  'earlier work': 'việc đứng trước',
  'No robot can take it now: {details}': 'Chưa có robot nào nhận được: {details}',
  'The named robot cannot take it any more ({details}); the system chooses':
    'Robot được chỉ định không nhận được nữa ({details}); hệ thống sẽ chọn',
  'Load too heavy for it': 'Hàng quá nặng với robot',
  'Too many containers for it': 'Quá nhiều thùng với robot',
  'Larger than the traffic footprint': 'Lớn hơn kích thước traffic cho phép',
  'No way to the pickup on the map': 'Không có đường tới điểm lấy hàng trên bản đồ',
  'Confirming its pose after a restart': 'Đang xác nhận định vị sau khi khởi động lại',
  'Pose not confirmed: localize it': 'Chưa xác nhận được định vị: cần định vị lại',
  'Named for other work': 'Đã được chỉ định cho việc khác',
  'No recent telemetry': 'Không có dữ liệu gần đây',
  'Chosen by the system': 'Hệ thống chọn',
  'Named by a person': 'Người dùng chỉ định',
  'Lowest score among the robots that could take it.': 'Điểm thấp nhất trong các robot nhận được việc này.',
  '{robot} had just delivered {job} of the same request, so it takes the next trip.':
    '{robot} vừa giao xong {job} của cùng yêu cầu nên nhận tiếp chuyến này.',
  '{lowerRobot} scores lower here ({lowerScore} against {chosenScore}) but went to {otherJob}, where it scores {otherScore}. All the work together scores {total} instead of {alternativeTotal}.':
    '{lowerRobot} có điểm thấp hơn ở đây ({lowerScore} so với {chosenScore}) nhưng được giao cho {otherJob}, nơi nó đạt {otherScore}. Tổng điểm của mọi việc là {total} thay vì {alternativeTotal}.',
  '{lowerRobot} scores lower here ({lowerScore} against {chosenScore}) but went to {otherJob}.':
    '{lowerRobot} có điểm thấp hơn ở đây ({lowerScore} so với {chosenScore}) nhưng được giao cho {otherJob}.',
  '{lowerRobot} scores lower here ({lowerScore} against {chosenScore}) but was given other work.':
    '{lowerRobot} có điểm thấp hơn ở đây ({lowerScore} so với {chosenScore}) nhưng được giao việc khác.',
  '{robot} scored lower but was refused when the Job started ({code}); the next robot took over.':
    '{robot} có điểm thấp hơn nhưng bị từ chối lúc bắt đầu ({code}); robot kế tiếp được chọn.',
  'A person named this robot.': 'Robot này do người dùng chỉ định.',
  'A person named this robot while it was busy; the work waited for it.': 'Người dùng chỉ định robot này khi nó đang bận; công việc đã chờ robot rảnh.',
  'The named robot was refused: {code}.': 'Robot được chỉ định bị từ chối: {code}.',
  Chosen: 'Được chọn',
  'Went to {job}': 'Giao cho {job}',
  'Named for {job}': 'Chờ cho {job}',
  'Refused at the start: {code}': 'Từ chối lúc bắt đầu: {code}',
  'Not chosen (higher score)': 'Không được chọn (điểm cao hơn)',

  // Pose check of the robot page
  'Not checked (traffic mode)': 'Không kiểm tra (chế độ traffic)',
  'Pose confirmed': 'Đã xác nhận định vị',
  'Confirming its pose…': 'Đang xác nhận định vị…',
  'Pose not confirmed': 'Chưa xác nhận được định vị',
  'it stands at its home': 'robot đứng ở điểm nhà',
  'its scan matched the map': 'quét laser khớp bản đồ',
  'a person localized it': 'người dùng đã định vị',
  'After a restart the robot checks its pose before it takes new work (a few seconds).':
    'Sau khi khởi động lại, robot kiểm tra định vị trước khi nhận việc mới (vài giây).',
  'Its scan matched nothing for sure ({failure}). It takes no new work until you confirm where it stands: pick a suggestion below or set its pose on the map.':
    'Quét laser không khớp chắc chắn chỗ nào ({failure}). Robot sẽ không nhận việc mới cho tới khi bạn xác nhận vị trí: chọn một gợi ý bên dưới hoặc đặt vị trí trên bản đồ.',

  // Request composer: places are storage locations of the chosen map (as in the staff app)
  'Choose a storage location on this map as the destination.': 'Hãy chọn một vị trí lưu trữ trên bản đồ này làm điểm đến.',
  'The container is not at a storage location on this map.': 'Thùng không nằm ở vị trí lưu trữ nào trên bản đồ này.',
  'Click a shelf on the map to set {mapPickTarget}': 'Bấm vào một kệ trên bản đồ để chọn {mapPickTarget}',

  // Reassign a paused Job
  'The Job is paused with nothing on board: it can go to another robot.': 'Công việc đang tạm dừng và không có hàng trên xe: có thể giao cho robot khác.',
  'Reassign to another robot': 'Giao lại cho robot khác',
  Close: 'Đóng',
  'Let the system choose another robot': 'Để hệ thống chọn robot khác',
  'Its robot now': 'Robot hiện tại',
  'Give it to {robot}': 'Giao cho {robot}',
  'Not reassignable now: {reason}': 'Chưa giao lại được: {reason}',
  'cargo is on its robot (use a payload recovery)': 'robot còn chở hàng (dùng cứu hộ hàng)',
  'a payload recovery is open': 'đang có ca cứu hộ hàng',
  'The Job was just taken from it': 'Công việc vừa được giao lại từ robot này',
}
