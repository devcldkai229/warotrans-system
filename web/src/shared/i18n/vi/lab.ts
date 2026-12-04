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
  'Test benches only, no sign-in. Every fault can be undone: stop it, or it ends by itself after its time.':
    'Chỉ dùng trên máy thử, không cần đăng nhập. Mọi lỗi đều gỡ được: bấm dừng, hoặc tự hết khi hết thời gian.',
  'The Fault Injection Lab is off on this backend (Lab:Enabled). The home simulation stack turns it on.':
    'Backend này đang tắt Fault Injection Lab (Lab:Enabled). Bộ giả lập ở nhà tự bật nó.',
  'Robot breakdown': 'Robot hỏng',
  'Break all robots': 'Làm hỏng tất cả robot',
  'Repair all robots': 'Sửa tất cả robot',
  'The robot stops dead, reports ROBOT_DRIVE_FAULT and its running move fails; its cargo stays on it. Then follow the payload recovery (or report it works again). Repair: it drives again. Real robots react too (their gateway runs with LAB_ENABLED=true): the motors are held, the robot can still be pushed by hand. It lasts an hour at most.':
    'Robot đứng im, báo lỗi ROBOT_DRIVE_FAULT và lệnh di chuyển đang chạy bị hỏng; hàng vẫn nằm trên robot. Sau đó làm theo luồng payload recovery (hoặc báo robot đã hoạt động lại). Sửa: robot chạy lại được. Robot thật cũng phản ứng (gateway chạy với LAB_ENABLED=true): động cơ bị giữ, vẫn đẩy tay được. Kéo dài tối đa 1 giờ.',
  'Broken since': 'Hỏng từ lúc',
  'Repair': 'Sửa',
  'Break down': 'Làm hỏng',
  'No robot yet.': 'Chưa có robot nào.',
  'Any fault': 'Lỗi bất kỳ',
  'Every robot (one fault each)': 'Tất cả robot (mỗi robot một lỗi)',
  'Stop every active fault': 'Dừng mọi lỗi đang chạy',
}
