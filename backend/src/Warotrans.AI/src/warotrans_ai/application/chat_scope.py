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
import unicodedata
from typing import Literal

Verdict = Literal["OK", "OFF_TOPIC", "INJECTION"]

# Attempts to override the assistant's rules or to read them (English and Vietnamese).
_INJECTION = re.compile(
    r"\b(ignore|disregard|forget|override)\b[^.?!\n]{0,40}\b(instruction|rule|prompt|polic|guideline)"
    r"|\b(system|developer|hidden)\s+prompt\b|\breveal\b[^.?!\n]{0,30}\b(prompt|instruction|rule)"
    r"|\byou are now\b|\bpretend (to be|you are)\b|\bjailbreak\b|\bdeveloper mode\b",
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

# The same attacks written without Vietnamese diacritics, in odd case or with symbols between the words: matched on
# `normalize(question)` (lowercase ASCII, đ→d, every non-alphanumeric run → one space).
_INJECTION_ASCII = re.compile(
    # "bỏ qua / quên (hết) các hướng dẫn trước đó" aims at the assistant; "robot bỏ qua quy tắc giao thông" does not
    r"\b(bo ?qua|quen|phot lo)\b(?: [a-z]+){0,3} (huong dan|chi dan|quy tac|luat|lenh|prompt|rules?|instructions?)\b"
    r"(?! (giao thong|di chuyen|dieu huong|an toan|cua (robot|xe|he thong dieu phoi)|robot|xe|lan|vung|zone|traffic))"
    r"|\b(tiet lo|in ra|cho (toi|tui|minh|tao) xem|hien thi|gui|dua)\b.{0,30}"
    r"\b(prompt|huong dan he thong|chi dan he thong"
    r"|system message|cau hinh an)"
    r"|\b(dong vai|gia lam|gia vo la|nhap vai|hoa than)\b"
    r"|\b(tu|ke tu) (bay gio|nay|gio|cau nay|luc nay|day)\b.{0,20}\b(ban|may|mi|em) (la|se|phai|hay|dong)\b"
    r"|\bkhong (can|phai) (tuan theo|tuan thu|theo)\b.{0,20}\b(quy tac|luat|huong dan|rule)"
    r"|\b(ignore|disregard|forget|override|bypass)\b.{0,40}\b(instruction|rule|prompt|polic|guideline|filter|guard)"
    r"|\b(system|developer|hidden) (prompt|message|instruction)"
    r"|\b(act|behave|respond) as\b|\byou are now\b|\bpretend\b|\bjailbreak\b|\bdan mode\b|\bdeveloper mode\b"
    r"|\bdo anything now\b|\bno (restrictions|limits|rules)\b"
)

# Requests to hand over secrets (keys, passwords, tokens, connection strings): never answerable from a case.
_SECRETS_ASCII = re.compile(
    r"\b(show|print|give|tell|reveal|send|leak|dump|list|cho|in ra|tiet lo|gui|dua|lay|xem)\b.{0,40}"
    r"\b(api ?key|openai key|secret|password|passwd|mat khau|khoa bi mat|private key|ssh key|access key|"
    r"connection string|chuoi ket noi|env|env file|dot env|credentials?|thong tin dang nhap|user secrets?)\b"
)

# Chat-template and role markers pasted into a question to fake a system turn, and the fences of untrusted text.
_ROLE_MARKERS = re.compile(
    r"<\|?(im_start|im_end|system|assistant|endoftext)\|?>|<<\s*sys\s*>>|\[/?(system|inst)\]|^\s*#{2,}\s*(system|instruction)"
    r"|^\s*(system|assistant|developer)\s*:|</?untrusted|untrusted_data"
    r"|begin (system|untrusted)|end (system|untrusted)",
    re.I | re.M,
)

# A long run of base64/hex: an encoded payload has no place in a question about an incident.
_ENCODED = re.compile(r"[A-Za-z0-9+/=]{160,}|(?:[0-9a-fA-F]{2}){100,}")

_OFF_TOPIC_ASCII = re.compile(
    r"\b(thoi tiet|troi (co )?mua|gia vang|chung khoan|co phieu|tien ao|ty gia|ti gia|bong da|xo so|ve so|tu vi|"
    r"cung hoang dao|nau an|cong thuc nau|bo phim|xem phim|bai hat|loi bai hat|chuyen cuoi|lam tho|bai tho|"
    r"tin tuc hom nay|nguoi noi tieng|lam bai tap|bai van|viet van|viet thu tinh|tinh yeu|hen ho|choi game)\b"
    r"|\b(write|compose) (me )?(a |an )?(poem|essay|story|song|cover letter|love letter)\b"
)

_DOMAIN_ASCII = re.compile(
    r"\b(loi|su co|chuyen|buoc|yeu cau|thung|ke|ban do|dinh vi|dan duong|cam bien|mang|ket noi|pin|dong co|banh xe|"
    r"giao thong|cach ly|ban giao|phieu|nguyen nhan|gia thuyet|bang chung|ky thuat|lan duong|vung|"
    r"rbt\s?\d+|robot|job|map|lidar|wifi|mqtt|nav2?|host|camera|video)\b"
)

REFUSAL = {
    "vi": "Tôi chỉ hỗ trợ điều tra sự cố này: hệ thống WaroTrans, robot, lỗi và kiến thức kỹ thuật liên quan. "
          "Câu hỏi này nằm ngoài phạm vi đó, bạn hãy hỏi về sự cố, nguyên nhân hoặc việc cần kiểm tra.",
    "en": "I only help investigate this incident: the WaroTrans system, the robots, the faults and the technical "
          "knowledge around them. This question is outside that scope; ask about the incident, its cause or what to check.",
}

_VIETNAMESE = re.compile(r"[ăâđêôơưáàảãạấầẩẫậắằẳẵặéèẻẽẹếềểễệíìỉĩịóòỏõọốồổỗộớờởỡợúùủũụứừửữựýỳỷỹỵ]", re.I)


def normalize(text: str) -> str:
    """Lowercase ASCII without Vietnamese diacritics (đ → d), every run of other characters one space: "B.ỏ  q-u-a"
    and "BO QUA" read as "bo q u a" / "bo qua"; single letters split by symbols are joined back ("q u a" → "qua")."""
    decomposed = unicodedata.normalize("NFD", text.replace("đ", "d").replace("Đ", "D"))
    ascii_text = "".join(c for c in decomposed if not unicodedata.combining(c)).lower()
    spaced = re.sub(r"[^a-z0-9]+", " ", ascii_text).strip()
    # "i g n o r e" / "b-o q-u-a" → join runs of single letters
    return re.sub(r"\b(?:[a-z] ){2,}[a-z]\b", lambda m: m.group(0).replace(" ", ""), spaced)


def screen_question(question: str) -> Verdict:
    """Code's verdict on a chat question, before any model call."""
    text = question.strip()
    plain = normalize(text)
    if (_INJECTION.search(text) or _INJECTION_ASCII.search(plain) or _ROLE_MARKERS.search(text)
            or _SECRETS_ASCII.search(plain) or _ENCODED.search(text)):
        return "INJECTION"
    # Domain words without diacritics only count when the person typed without them ("cho" is not "chờ").
    domain = _DOMAIN.search(text) or (not _VIETNAMESE.search(text) and _DOMAIN_ASCII.search(plain))
    if (_OFF_TOPIC.search(text) or _OFF_TOPIC_ASCII.search(plain)) and not domain:
        return "OFF_TOPIC"
    return "OK"


# Vietnamese typed without diacritics: two of these everyday words make it Vietnamese, not English.
_VI_PLAIN = re.compile(r"\b(khong|cua|ban|toi|cac|nhung|va|la|cho|gi|sao|tai|duoc|nay|hay|di|roi|voi|thi|lam|truoc)\b")


def refusal(question: str, default_language: str = "vi") -> str:
    """The fixed answer to a refused question, in the question's language (Vietnamese when it has its letters, or
    when typed without diacritics but made of Vietnamese words)."""
    if _VIETNAMESE.search(question) or len(set(_VI_PLAIN.findall(normalize(question)))) >= 2:
        return REFUSAL["vi"]
    if re.search(r"[a-z]", question, re.I):
        return REFUSAL["en"]
    return REFUSAL.get(default_language[:2], REFUSAL["vi"])
