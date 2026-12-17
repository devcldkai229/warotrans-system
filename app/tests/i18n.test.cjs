const { test } = require('node:test');
const assert = require('node:assert/strict');
const createLoader = require('./load-module.cjs');

test('i18n translates exact strings, parameterized templates, and mixed JSX primitive arrays in Vietnamese mode', () => {
  const load = createLoader();
  const {
    getLanguage,
    getLocale,
    setLanguage,
    setLanguageForTests,
    onLanguageChange,
    t,
    translateText,
    translateNode,
    localizeServerMessage,
    localizedNotificationText,
  } = load('src/shared/i18n.ts');

  // Default in non-Vietnamese environment is English
  assert.equal(getLanguage(), 'en');
  assert.equal(getLocale(), 'en-US');
  assert.equal(t('Sign In'), 'Sign In');
  assert.equal(translateText('Autonomous Fleet Operator Console'), 'Autonomous Fleet Operator Console');

  const events = [];
  const unsubscribe = onLanguageChange((lang) => events.push(lang));

  setLanguage('vi');
  assert.equal(getLanguage(), 'vi');
  assert.equal(getLocale(), 'vi-VN');
  assert.deepEqual(events, ['vi']);

  // Exact lookup
  assert.equal(t('Sign In'), 'Đăng nhập');
  assert.equal(t('Appearance'), 'Giao diện');
  assert.equal(t('Assigned'), 'Đã gán');
  assert.equal(t('Delivered'), 'Đã giao');
  assert.equal(t('Language'), 'Ngôn ngữ');
  assert.equal(t('Change Password'), 'Đổi mật khẩu');
  assert.equal(t('Current Password'), 'Mật khẩu hiện tại');
  assert.equal(t('The current password is incorrect.'), 'Mật khẩu hiện tại không đúng.');
  assert.equal(translateText('Autonomous Fleet Operator Console'), 'Bảng điều khiển vận hành đội robot tự hành');

  // Leading/trailing whitespace preserved
  assert.equal(translateText('  Sign Out  '), '  Đăng xuất  ');

  // Parameterized t() lookup
  assert.equal(
    t('Signed in as {name} ({zone})', { name: 'Alex Tran', zone: t('Inbound Dock 01') }),
    'Đã đăng nhập: Alex Tran (Cửa nhập 01)',
  );

  // Automatic template pattern matching via translateText()
  assert.equal(
    translateText('Showing 5 of 20 matching containers. Narrow the search to find other containers.'),
    'Hiển thị 5 / 20 container khớp. Hãy thu hẹp tìm kiếm để tìm các container khác.',
  );
  assert.equal(
    translateText('Container 2 Of 8'),
    'Container 2 / 8',
  );
  assert.equal(
    translateText('3 selected · 12 matching containers'),
    'Đã chọn 3 · 12 container khớp',
  );
  assert.equal(translateText('1 container'), '1 container');
  assert.equal(translateText('Reference (Optional)'), 'Số tham chiếu (Tùy chọn)');
  assert.equal(translateText('Note (Optional)'), 'Ghi chú (Tùy chọn)');
  assert.equal(translateText('Back To Vouchers'), 'Quay lại danh sách phiếu');
  assert.equal(translateText('No Published Warehouse'), 'Chưa có kho phát hành bản đồ');
  assert.equal(
    translateText('The published warehouse has changed. Return to Stock Vouchers before creating a new draft.'),
    'Kho có bản đồ phát hành đã thay đổi. Quay lại danh sách phiếu kho trước khi tạo phiếu nháp mới.',
  );
  assert.equal(t('Increase Container Count'), 'Tăng số lượng thùng');
  assert.equal(t('Decrease Container Count'), 'Giảm số lượng thùng');
  assert.equal(t('Allocate Container Barcodes'), 'Cấp mã vạch Container');
  assert.equal(t('Stock posted {date}', { date: '17 Nov 2026' }), 'Đã ghi sổ tồn kho: 17 Nov 2026');
  assert.equal(t('Signed in as {name}', { name: 'Alex Tran' }), 'Đã đăng nhập: Alex Tran');
  assert.equal(t('Save Selected Containers'), 'Lưu container đã chọn');
  assert.equal(t('Create And Confirm'), 'Tạo và xác nhận');
  assert.equal(translateText('By Product (FIFO)'), 'Theo sản phẩm (FIFO)');
  assert.equal(t('{count} FIFO Selected', { count: 4 }), 'Đã chọn 4 thùng FIFO');
  assert.equal(t('Containers currently stored on a shelf.'), 'Container hiện đang lưu trên kệ.');
  assert.equal(t('Total Stock'), 'Tổng tồn kho');
  assert.equal(t('Awaiting Putaway'), 'Chờ đưa lên kệ');
  assert.equal(t('Choose an outbound gate'), 'Hãy chọn cổng xuất kho');
  assert.equal(t('Shelved / Staged'), 'Trên kệ / Chờ xuất');
  assert.equal(t('{count} staged at Outbound gate', { count: 2 }), '2 container đang tập kết tại cổng xuất');
  assert.equal(t('Allocated'), 'Đã phân bổ vị trí');
  assert.equal(t('Unallocated'), 'Chưa phân bổ vị trí');
  assert.equal(t('No online robots on this map'), 'Chưa có robot trực tuyến trên bản đồ này');
  assert.equal(t('{count} robots online', { count: 2 }), '2 robot trực tuyến');
  assert.equal(t('My Tasks'), 'Của tôi');
  assert.equal(t('Fleet Queue'), 'Hàng chờ');
  assert.equal(t('Browse Fleet Queue ({count})', { count: 4 }), 'Xem hàng chờ (4)');
  assert.equal(t('All Jobs Clear'), 'Toàn kho đang trống');
  assert.equal(t('Browse All Jobs ({count})', { count: 4 }), 'Xem toàn kho (4)');
  assert.equal(t('At Stop'), 'Đã tới');
  assert.equal(t('Claim Pickup'), 'Nhận lấy hàng');
  assert.equal(t('Waiting for Handover ({count})', { count: 2 }), 'Chờ bàn giao (2)');
  assert.equal(t('Recalling'), 'Đang thu hồi');
  assert.equal(t('At Recovery'), 'Tại điểm thu hồi');
  assert.equal(t('WES connected · Standing by'), 'Đã kết nối WES · Đang trực');
  assert.equal(t('Reconnecting to WES…'), 'Đang kết nối lại WES…');
  assert.equal(t('Report an Issue'), 'Báo cáo sự cố');
  assert.equal(t('Confirm Handover ({done}/{total})', { done: 1, total: 1 }), 'Xác nhận bàn giao (1/1)');
  assert.equal(t('Blocks Handover'), 'Chặn bàn giao');
  assert.equal(t('Enter a short reason…'), 'Nhập lý do ngắn gọn…');
  assert.equal(t('Container code…'), 'Mã container…');
  assert.equal(t('Started {time} · Locked to you', { time: '13:14' }), 'Bắt đầu 13:14 · Đang giữ bởi bạn');
  assert.equal(t('Workflow Tasks'), 'Tác vụ quy trình');
  assert.equal(t('{done} of {total} tasks done', { done: 3, total: 3 }), 'Đã xong 3/3 tác vụ');
  assert.equal(t('Select issues'), 'Chọn vấn đề');
  assert.equal(t('Describe the issue…'), 'Mô tả vấn đề…');
  assert.equal(t('Pause job on submit'), 'Tạm dừng công việc khi gửi');
  assert.equal(t('Add Photo'), 'Thêm ảnh');
  assert.equal(t('Robot Motion'), 'Trạng thái dừng robot');
  assert.equal(t('Loading recovery…'), 'Đang tải khôi phục…');
  assert.equal(t('Transfer to Robot'), 'Chuyển sang robot khác');
  assert.equal(t('Mark Failed'), 'Báo hỏng / Không đi tiếp');

  // Mixed JSX primitive array children via translateNode()
  assert.equal(
    translateNode(['Showing ', 5, ' of ', 20, ' matching containers. Narrow the search to find other containers.']),
    'Hiển thị 5 / 20 container khớp. Hãy thu hẹp tìm kiếm để tìm các container khác.',
  );
  assert.equal(
    translateNode([4, ' codes allocated · ', 10, ' requested']),
    'Đã cấp 4 mã · yêu cầu 10',
  );

  // Server error code localization
  assert.equal(
    localizeServerMessage('current_password_incorrect', 'Current password is incorrect.'),
    'Mật khẩu tạm không đúng.',
  );
  assert.equal(
    localizeServerMessage('container_not_eligible', "Container 'CNT-104' is not eligible for transport."),
    "Container 'CNT-104' không đủ điều kiện để vận chuyển.",
  );
  assert.equal(
    localizeServerMessage('inbound_location_not_configured', 'An inbound storage location has not been configured for this warehouse.'),
    'Kho này chưa được cấu hình vị trí Nhập kho (Inbound).',
  );
  assert.equal(
    localizeServerMessage('outbound_stock_posting_not_supported', 'Outbound stock posting is not available yet.'),
    'Chức năng xác nhận ghi tồn kho phiếu xuất hiện chưa được hỗ trợ.',
  );
  assert.equal(
    localizeServerMessage('voucher_container_not_at_inbound', "Container 'CTN-001' must be at the configured Inbound."),
    "Container 'CTN-001' phải đang nằm tại vị trí Nhập kho (Inbound) đã cấu hình.",
  );
  assert.equal(
    localizeServerMessage('voucher_container_not_at_outbound', "Container 'CTN-002' must be staged at an enabled Outbound gate of this warehouse."),
    "Container 'CTN-002' phải đang tập kết tại một cổng Xuất kho (Outbound) đang bật của kho này.",
  );
  assert.equal(
    localizeServerMessage('inbound_source_not_gate', 'Putaway source must be an enabled Inbound gate.'),
    'Điểm lấy hàng cất kệ (Putaway) phải là một cổng Nhập kho (Inbound) đang bật trên bản đồ.',
  );
  assert.equal(
    localizeServerMessage('batch_initial_location_not_supported', 'Omit initialStorageLocationId for new batches.'),
    'Không hỗ trợ chọn sẵn vị trí khi tạo lô container mới.',
  );
  assert.equal(
    localizeServerMessage('outbound_fifo_selection_changed', 'The FIFO selection has changed.'),
    'Danh sách FIFO đã thay đổi. Hãy xem trước lại các container khả dụng trước khi gửi.',
  );
  assert.equal(
    localizeServerMessage('outbound_pick_invalid_map', "Select the warehouse's published map."),
    'Hãy chọn bản đồ đã xuất bản của kho.',
  );
  assert.equal(
    localizeServerMessage('outbound_pick_invalid_destination', 'Select an enabled Outbound gate.'),
    'Hãy chọn một cổng Xuất kho (Outbound) đang bật trên bản đồ đã xuất bản.',
  );

  // Notification localization
  const n1 = localizedNotificationText({
    title: 'Job JOB-1042 is waiting for a person',
    content: 'The step "Confirm Load" needs someone to confirm it and has waited 12 min.',
  });
  assert.equal(n1.title, 'Công việc JOB-1042 đang chờ người thao tác');
  assert.equal(n1.content, 'Bước "Confirm Load" cần có người xác nhận và đã chờ 12 phút.');

  const n2 = localizedNotificationText({
    title: 'Issue ISS-204 was assigned to you',
    content: 'Robot AMR-01 reported an error',
  });
  assert.equal(n2.title, 'Sự cố ISS-204 đã được giao cho bạn');
  assert.equal(n2.content, 'Robot AMR-01 báo lỗi');

  unsubscribe();
  setLanguageForTests('en');
});

test('saveStoredLanguage and getStoredLanguage persist and validate language preferences', async () => {
  const memoryStore = new Map();
  const load = createLoader({
    'react-native': { Platform: { OS: 'ios' } },
    'expo-secure-store': {
      getItemAsync: async (key) => memoryStore.get(key) ?? null,
      setItemAsync: async (key, val) => { memoryStore.set(key, val); },
      deleteItemAsync: async (key) => { memoryStore.delete(key); },
    },
  });
  const { getStoredLanguage, saveStoredLanguage, LANGUAGE_KEY } = load('src/shared/api/secureStore.ts');

  assert.equal(await getStoredLanguage(), null);

  await saveStoredLanguage('vi');
  assert.equal(await getStoredLanguage(), 'vi');

  await saveStoredLanguage('en');
  assert.equal(await getStoredLanguage(), 'en');

  memoryStore.set(LANGUAGE_KEY, 'invalid-lang');
  assert.equal(await getStoredLanguage(), null);
});
