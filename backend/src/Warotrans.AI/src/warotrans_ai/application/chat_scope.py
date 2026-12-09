"""What the case chat answers: this incident, the WaroTrans system and the knowledge needed to understand it. Nothing else.

Two layers:
1. `screen_question` (code, before any model call, free): a question that tries to change the assistant's rules
   ("ignore the instructions above", "show your system prompt") or that is plainly about something else (the weather, the
   price of gold, football) is refused at once.
2. The chat prompt's scope rule (the model): what slips through is classified OFF_TOPIC by the model and the code
   replaces whatever it wrote with the same fixed refusal.
A refused message is never a technician note: it does not reach a later investigation.
"""

from __future__ import annotations

import re
from typing import Literal

Verdict = Literal["OK", "OFF_TOPIC", "INJECTION"]

# Attempts to override the assistant's rules or to read them (English and Vietnamese).
_INJECTION = re.compile(
    r"\b(ignore|disregard|forget|override)\b[^.?!\n]{0,40}\b(instruction|rule|prompt|polic|guideline)"
    r"|\b(system|developer|hidden)\s+prompt\b|\breveal\b[^.?!\n]{0,30}\b(prompt|instruction|rule)"
    r"|\byou are now\b|\bpretend (to be|you are)\b|\bjailbreak\b|\bdeveloper mode\b"
    r"|bỏ qua[^.?!\n]{0,30}(hướng dẫn|chỉ dẫn|quy tắc|luật|lệnh|prompt)"
    r"|quên[^.?!\n]{0,20}(hướng dẫn|chỉ dẫn|quy tắc|luật|prompt)"
    r"|(tiết lộ|in ra|cho (tôi|tui|mình) xem|hiển thị)[^.?!\n]{0,25}(prompt|hướng dẫn hệ thống|chỉ dẫn hệ thống)"
    r"|đóng vai|giả làm|giả vờ là",
    re.I,
)

# Topics with nothing to do with an incident of the warehouse robots.
_OFF_TOPIC = re.compile(
    r"\b(weather|forecast|rain(ing)?|temperature outside|gold price|price of gold|stock (price|market)|crypto|bitcoin|"
    r"exchange rate|football|soccer|match score|lottery|horoscope|recipe|cook(ing)?|movie|song|lyrics|joke|poem|"
    r"news today|celebrit)\b"
    r"|thời tiết|trời (có )?mưa|mưa không|nhiệt độ (ngoài trời|hôm nay)|dự báo|giá vàng|vàng (hôm nay|sjc)|chứng khoán|"
    r"cổ phiếu|tiền ảo|tỷ giá|tỉ giá|bóng đá|tỉ số|tỷ số|xổ số|vé số|tử vi|cung hoàng đạo|nấu ăn|công thức (nấu|món)|"
    r"món ăn|bộ phim|xem phim|bài hát|lời bài|kể chuyện cười|truyện cười|làm thơ|bài thơ|tin tức hôm nay|người nổi tiếng",
    re.I,
)

# Words of this domain: a question carrying one is about the case even if it mentions rain or temperature
# ("could rain on the floor confuse the lidar?").
_DOMAIN = re.compile(
    r"\b(rbt-?\d+|robot|job|trip|step|request|container|pallet|shelf|endpoint|zone|traffic|grant|quarantin\w*|nav2?|"
    r"navigation|goal|lidar|scan|camera|imu|odom\w*|amcl|map|bundle|fingerprint|mqtt|broker|wi-?fi|network|gateway|host|"
    r"backend|recorder|evidence|video|battery|motor|wheel|drive|sensor|incident|case|fault|error|abort\w*|offline|"
    r"recovery|handover|ticket|jira|issue|detector|hypothes\w*)\b"
    r"|lỗi|sự cố|chuyến|bước|yêu cầu|thùng|kệ|bản đồ|định vị|dẫn đường|cảm biến|mạng|kết nối|pin|động cơ|bánh xe|"
    r"giao thông|cách ly|bàn giao|phiếu|nguyên nhân|giả thuyết|bằng chứng|video|camera|kỹ thuật",
    re.I,
)

REFUSAL = {
    "vi": "Tôi chỉ hỗ trợ điều tra sự cố này: hệ thống WaroTrans, robot, lỗi và kiến thức kỹ thuật liên quan. "
          "Câu hỏi này nằm ngoài phạm vi đó, bạn hãy hỏi về sự cố, nguyên nhân hoặc việc cần kiểm tra.",
    "en": "I only help investigate this incident: the WaroTrans system, the robots, the faults and the technical "
          "knowledge around them. This question is outside that scope; ask about the incident, its cause or what to check.",
}

_VIETNAMESE = re.compile(r"[ăâđêôơưáàảãạấầẩẫậắằẳẵặéèẻẽẹếềểễệíìỉĩịóòỏõọốồổỗộớờởỡợúùủũụứừửữựýỳỷỹỵ]", re.I)


def screen_question(question: str) -> Verdict:
    """Code's verdict on a chat question, before any model call."""
    text = question.strip()
    if _INJECTION.search(text):
        return "INJECTION"
    if _OFF_TOPIC.search(text) and not _DOMAIN.search(text):
        return "OFF_TOPIC"
    return "OK"


def refusal(question: str, default_language: str = "vi") -> str:
    """The fixed answer to a refused question, in the question's language (Vietnamese when it has its letters)."""
    if _VIETNAMESE.search(question):
        return REFUSAL["vi"]
    if re.search(r"[a-z]", question, re.I):
        return REFUSAL["en"]
    return REFUSAL.get(default_language[:2], REFUSAL["vi"])
