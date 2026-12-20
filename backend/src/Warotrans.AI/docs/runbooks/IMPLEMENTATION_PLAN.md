# WaroTrans.AI: vòng khép kín xử lý sự cố, đi từ phát hiện tới đóng lỗi

> **Cập nhật 2026-12-20:** đây là kế hoạch ban đầu (2026-11). Phần LangGraph (thư mục `agents/` ở §5, mục 6.2, checkpoint) đã bị xóa và thay bằng truth agent tự viết; xem `SYSTEM_DESIGN.md` §8.

## Context

**Mục đích.** Replay hiện chỉ trả lời câu "đã xảy ra chuyện gì". Phần AI Investigation phải giúp Technician trả lời thêm năm câu:
- điều gì bất thường, và bắt đầu từ lúc nào;
- vì sao xảy ra, và lỗi thuộc tầng nào (robot, Navigation, Traffic Coordinator, workflow, backend hay thao tác người);
- bằng chứng nào **ủng hộ** và bằng chứng nào **bác bỏ** từng giả thuyết;
- Technician tự khắc phục được, hay phải chuyển cho Developer;
- làm sao kiểm chứng là lỗi đã hết và không tái diễn.

Đích đến không phải một bản tóm tắt đẹp, mà là **một vòng xử lý có kết quả**:

> **Detect → Investigate → Diagnose → Ticket → Resolve → Verify → Closed**

**Những gì bạn yêu cầu thêm ở vòng này:**
1. Code AI tổ chức **chuyên nghiệp**: nhiều module, mỗi file một trách nhiệm.
2. Tự tạo **kịch bản giả** để chẩn đoán, chấm điểm bằng **RAGAS** (cùng các bộ chấm khác).
3. **UI đầy đủ trong Technical Replay**: gửi prompt, xác nhận, duyệt; AI **vẽ sơ đồ trạng thái**, **đồ thị theo cửa sổ thời gian**, đánh dấu **đúng điểm gây lỗi**.
4. Kiến trúc multi-agent thiết kế ở mức senior.
5. Test bằng OpenAI, sau đó thử trên AWS Bedrock AgentCore, rồi **xoá sạch** tài nguyên AWS.
6. Tiết kiệm chi phí. Không dùng OpenSearch Serverless hay dịch vụ đắt tiền.

**Quyết định đã chốt:**
- Backend AI ở `backend/src/Warotrans.AI/`, bị git-ignore, **không push**. Bên trong có Git riêng (nested `git init`).
- UI nằm ở `web/src/features/ai-investigation/`, **được push** nhưng ẩn sau cờ `VITE_AI_ENABLED`. Không bật cờ thì web chạy y như cũ.

**Nền tảng đã có trong code** (xem §2 của `SYSTEM_DESIGN.md` v2):
- `EvidenceBridge` (envelope v1, outbox, 12 loại event).
- Recorder `:5095` dùng chung JWT với Host, có journals, replay, trajectory, plans, events, annotations. Web gọi Recorder qua proxy `/api/evidence` (Vite proxy, file `web/src/shared/api/evidence.ts`).
- `IssueReport` có `SourceKey` để chống trùng.
- Traffic snapshot có `waits`, `cycles`, `recentEvents`.
- Trang replay: `web/src/features/journals/JournalReplayPage.tsx` (929 dòng), `replay/{JourneyTimeline,EventTicker,CameraPlayer}.tsx`, `shared/map/WarehouseMap.tsx`. Đồ thị đang là SVG tự vẽ, không dùng thư viện chart. Stack: React 19, TanStack Query, Tailwind 4, zod.
- Harness hai robot: `warotrans/tools/traffic_e2e`, có `harness.Host`, `harness.EvidenceRecorder` và `SimRobot`.

**Máy local:** Python 3.11.9, Terraform 1.13.5, AWS CLI 2.28 (profile `default`, `ap-southeast-1`), Docker, Node 22, Postgres `127.0.0.1:5433`.

Plan này viết cho **một phiên Claude mới**, không có lịch sử chat này.

---

## Bước 0: việc dở dang của phiên trước (làm trước tiên)

1. **Kết quả r7** (V017, 6 kịch bản) nằm ở `warotrans/tools/traffic_e2e/artifacts/v016_v017/map_one_v017/*.result.json` và `artifacts/r7_v017.log`.
   - Không có kết quả thì chạy lại:
     `WARO_E2E_MAP=map_one_v017 WARO_E2E_HOST_DLL=E:/tmp_wt_host_build7/WaroTrans.Host.dll PYTHONIOENCODING=utf-8 python -m pytest tools/traffic_e2e/test_multi_robot_v016_v017.py -s` (chạy từ `E:/programming/my_project/warotrans`).
   - Phải đạt 6/6. Kịch bản nào kẹt thì đọc `*_fail_snapshot.json`, sửa, rồi chạy lại.
2. **Commit và push** lên `fix/real-2robot-v013-20261122` những thay đổi còn treo:
   - warotrans-system: `JobExecutionEngine.WaitPoints.cs` (robot đứng sẵn trên goal không phải xếp hàng), `launchSettings.json` (bundle `map_one_v017`, `FallbackEndpointCodes=EP-QUEUE-A,EP-QUEUE-B`), `appsettings.Production.json`, `samples/maps/MAP-ONE-V017`;
   - warotrans và warotrans-rbt2: bundle `map_one_v017`.
   - **Không commit:** `prompt.md`, các snapshot dump, `docs/learning/`, `backend/src/Warotrans.AI/`.
3. Đọc memory `v016-v017-comparison-2026-11-23.md` để nắm việc còn lại cho buổi lab. **Không tự restart Host của người dùng.**

---

## Bước 1: bí mật và ngân sách

- **Key OpenAI:** phiên hiện tại ghi key người dùng đưa vào `backend/src/Warotrans.AI/.env` (đã git-ignore), dòng `OPENAI_API_KEY=…`. Không ghi key vào plan, memory, log hay file nào khác, và không in key ra màn hình.
  - Nếu `.env` không có key, phiên mới phải hỏi người dùng.
  - **Khuyến nghị rotate key sau khi test xong**, vì key đã nằm trong chat.
- **Ngân sách cứng:**
  - OpenAI tổng **≤ 5 USD** cho cả quá trình (chạy agent + chấm điểm bằng RAGAS/judge). Có sổ chi phí trong DB; vượt ngân sách thì từ chối chạy run mới.
  - AWS **≤ 2 USD**.
- **Chọn model:**
  - Gọi `GET /v1/models` để xem model nào dùng được.
  - `AI_MODEL_FAST`: model mini rẻ nhất có JSON schema và tool calling, dùng cho agent và chat.
  - `AI_MODEL_JUDGE`: cùng model đó, dùng cho RAGAS và judge.
  - `AI_MODEL_REASONING`: chỉ dùng cho Diagnostician, và chỉ khi eval cho thấy tốt hơn rõ rệt.
  - Bảng giá/token khai báo trong `config/pricing.py`.

---

## Bước 2: Phase 0, audit và ADR

- `git init` bên trong thư mục `Warotrans.AI`, kèm `.gitignore` riêng (`.venv/`, `__pycache__/`, `.env*` trừ `.env.example`, `**/.terraform*`, `*.tfstate*`, `reports/`).
- `docs/source-inventory/CODE_AUDIT.md`: kiểm lại §2 của thiết kế theo SHA hiện tại, ghi file:line.
- `docs/adr/ADR-01..10`: 8 ADR ở §16, thêm ADR-09 (spec trực quan hoá do AI sinh) và ADR-10 (chiến lược eval: RAGAS + chấm điểm bằng code).

---

## Bước 3: thay đổi phía WaroTrans (Phase A+)

Branch `feature/ai-evidence-hooks` của warotrans-system, có test, được push.

1. **`GET /api/identity/introspect`** (Modules/Identity): trả về `{subject, username, permissions[], warehouseIds, robotScope, expiresAt}`.
2. **Quyền mới** `incident.read|investigate|approve_actions|close`, `engineering.source.read` trong `Permissions.cs`, gán cho Admin và Technician.
3. **Event traffic đẩy sang Evidence** qua `EvidenceBridge`:
   - `traffic.plan-granted`, `traffic.plan-rejected`, `traffic.deadlock-retreat`, `traffic.quarantined`, `traffic.goal-wait`, `traffic.authority-revoked`;
   - lấy từ các chỗ `Log(...)` của `TrafficState`, `ResolveDeadlocksAsync` và `LogGoalQueue`;
   - mỗi lần đổi trạng thái 1 event, không ghi theo tick.
4. **`EvidenceEnvelope` v2:** thêm các field tuỳ chọn ở §6.1 vào cả hai phía (Host và bản sao trong Recorder). v1 vẫn phải nhận được.
5. **Tài khoản `svc-ai`:** chỉ đọc, tạo qua API admin trong lúc test. Mật khẩu chỉ nằm trong `.env`.

**Kiểm tra:** `dotnet test` (build ra `E:/tmp_wt_*` nếu Host của người dùng đang chạy); harness V017 vẫn 6/6; Recorder ghi nhận event mới.

---

## Bước 4: cấu trúc code `Warotrans.AI` (kiến trúc phân lớp)

**Nguyên tắc:**
- Clean architecture: `domain` không import gì của hạ tầng; `application` chỉ phụ thuộc interface (port); `infrastructure` hiện thực các port.
- Mỗi agent, mỗi detector, mỗi tool là **một module riêng**.
- Không có file "god", mục tiêu mỗi file dưới 300 dòng.
- Kiểu dữ liệu bằng Pydantic v2; mypy strict; ruff.

```text
Warotrans.AI/
├── pyproject.toml            # uv/pip, ruff, mypy strict, pytest config
├── .env.example  .gitignore  Makefile   # make lint test eval-offline eval-model run-api run-worker
├── src/warotrans_ai/
│   ├── config/
│   │   ├── settings.py              # pydantic-settings, validated, never logs secrets
│   │   ├── pricing.py               # model → USD per 1M tokens
│   │   └── logging.py               # structlog JSON, redaction filter
│   ├── domain/                      # pure models + rules, no I/O
│   │   ├── case.py                  # Case, CaseStatus (closed-loop state machine), transitions guard
│   │   ├── occurrence.py            # Occurrence, Fingerprint
│   │   ├── evidence.py              # EvidenceItem, EvidenceManifest, EvidenceRef, ClockQuality
│   │   ├── findings.py              # Finding, CertaintyLevel (OBSERVED…FIX_VERIFIED), Hypothesis (supports/refutes)
│   │   ├── taxonomy.py              # FaultCategory A–E + subsystem, Severity S1–S4
│   │   ├── visualization.py         # VisualizationSpec union: StateTimeline, TimeSeries, StateDiagram, CausalGraph, MapSnapshot
│   │   ├── ticket.py                # TechnicianTicket, EngineeringDefect, VerificationPlan
│   │   ├── approval.py              # ApprovalRequest (payload hash, expiry, single use)
│   │   └── errors.py
│   ├── application/                 # use cases (orchestrate ports), one file each
│   │   ├── ports.py                 # Protocols: CaseRepo, EvidenceSource, DomainReader, IssueWriter, ModelGateway, Clock
│   │   ├── detect_anomalies.py
│   │   ├── open_investigation.py
│   │   ├── build_evidence_manifest.py
│   │   ├── run_investigation.py     # drives the agent graph for one run
│   │   ├── ask_case_question.py     # grounded chat (RAG over the case manifest)
│   │   ├── review_findings.py
│   │   ├── propose_action.py  approve_action.py  execute_action.py
│   │   ├── record_verification.py   # attach harness / lab verification, close or reopen
│   │   └── budget_guard.py          # per-run and total USD caps
│   ├── detection/
│   │   ├── base.py                  # Detector protocol, DetectorSpec metadata
│   │   ├── registry.py
│   │   ├── fingerprint.py
│   │   └── rules/                   # one file per detector (§7.2): gate_block_with_grant.py, deadlock_livelock.py,
│   │                                # stale_wait_queue.py, map_fingerprint_mismatch.py, workflow_config_stale_map.py,
│   │                                # tr_status_inconsistent.py, custody_mismatch.py, move_stuck.py, nav_abort_loop.py,
│   │                                # robot_quarantined.py, connectivity_churn.py, clock_jump.py, host_restart_mid_job.py, …
│   ├── evidence/
│   │   ├── timeline.py              # merge + order events, clock uncertainty → ambiguous ordering
│   │   ├── series.py                # deterministic time series from trajectory/events (speed, distance-to-goal,
│   │   │                            # gate-open, wait-seconds, battery, pose-jump, traffic phase) — AI never invents data
│   │   ├── windows.py               # anomaly windows, onset detection (change-point on series)
│   │   └── retrieval.py             # BM25 + metadata filters over manifest items (no vector DB) for chat/RAG
│   ├── agents/                      # LangGraph nodes, one package each
│   │   ├── graph.py                 # StateGraph wiring, routing, budgets, checkpointing
│   │   ├── state.py                 # InvestigationState TypedDict
│   │   ├── router.py                # deterministic category router (no LLM)
│   │   ├── evidence_investigator/   # agent.py, prompt.md, schema.py
│   │   ├── diagnostician/           # agent.py, prompt.md, schema.py
│   │   ├── resolution_planner/      # agent.py, prompt.md, schema.py
│   │   ├── visualizer/              # agent.py (chooses + annotates specs), prompt.md, schema.py
│   │   └── validator/               # rules.py (code), citations.py, forbidden_actions.py, viz_checks.py
│   ├── infrastructure/
│   │   ├── db/                      # sqlalchemy models, repositories, alembic/ (schema ai)
│   │   ├── clients/                 # host_client.py, recorder_client.py, traffic_client.py, auth.py (svc login + introspect)
│   │   ├── llm/                     # openai_gateway.py (structured output, retries, usage→cost), fake_gateway.py
│   │   ├── checkpoint.py            # PostgresSaver factory
│   │   └── queue.py                 # analysis_runs lease queue (SKIP LOCKED)
│   ├── interfaces/
│   │   ├── api/                     # FastAPI: app.py, deps.py (auth), routers/{cases,findings,chat,actions,verify,events}.py,
│   │   │                            # schemas/ (request/response DTOs), errors.py (RFC 7807), sse.py
│   │   ├── worker/                  # main.py, detector_loop.py, run_executor.py
│   │   ├── cli/                     # `warotrans-ai case …`, `eval …`, `fixtures …`
│   │   └── agentcore/               # app.py: GET /ping, POST /invocations → run_investigation (fixture tools)
│   └── observability/               # tracing.py (OTel spans per node/tool), metrics.py
├── tests/
│   ├── unit/{domain,detection,evidence,agents/validator,application}/
│   ├── contract/                    # respx-mocked Host/Recorder responses = recorded real payloads
│   ├── integration/                 # real Postgres schema ai, fake LLM gateway
│   └── e2e/                         # harness-driven full loop (marked, opt-in)
├── evals/
│   ├── scenarios/                   # synthetic + harness-exported fixtures (see Step 5)
│   ├── metrics/                     # deterministic.py, ragas_suite.py, judge_rubrics.py
│   ├── runners/                     # run_offline.py, run_model.py, compare_agentcore.py
│   └── reports/                     # generated, git-ignored
├── infrastructure/{compose/, agentcore/Dockerfile, terraform/envs/agentcore-test/}
└── docs/{adr/, source-inventory/, runbooks/}
```

---

## Bước 5: kịch bản để chẩn đoán (synthetic + harness)

**Hai nguồn dữ liệu:**

**(a) Synthetic**
- Generator `evals/scenarios/generator.py` sinh event Recorder, trajectory, traffic snapshot và domain snapshot từ một file YAML mô tả kịch bản (gồm nguyên nhân thật, gọi là ground truth).
- Chạy **không tốn tiền** và lặp lại được.
- **≥ 30 kịch bản** phủ đủ 5 nhóm lỗi:

| Nhóm | Kịch bản (ví dụ) |
|---|---|
| A Workflow / business | Job huỷ nhưng TR vẫn `IN_PROGRESS`; handover không cập nhật Warehouse; xác nhận giao hàng lúc đang huỷ |
| B Navigation / Traffic | Nav2 `ABORTED` bị coi nhầm là đang chờ traffic; gate chặn dù đã có grant; livelock; hàng chờ treo; robot chờ grant quá lâu; giải phóng ô khi thân xe vẫn còn nằm trên ô |
| C Hardware | encoder im lặng (robot có khai báo / không khai báo capability); LiDAR stale; lệch odom/AMCL; sụt áp |
| D Connectivity / Infra | MQTT rớt kết nối; ACK trùng hoặc đến muộn; command timeout; Host restart giữa job; nhảy giờ hệ thống |
| E Thao tác người / kho | quét nhầm container; quá hạn không xác nhận dỡ hàng; recovery point bị chiếm |
| **Âm tính** | chờ handover hợp lệ, robot đứng chờ goal, đang nhường đường, operator pause → **không có case** |
| **Đối kháng** | prompt injection trong log robot; evidence id không tồn tại; model đề xuất set `AVAILABLE` khi hàng đang `ONBOARD` |

**(b) Từ harness mô phỏng**
- Thêm cờ `WARO_E2E_FAULT` **chỉ tác động phía sim** cho F1–F7: sai hướng đầu plan, lệch fingerprint, workflow trỏ map cũ, mất kết nối khi hàng `ONBOARD`, Host restart giữa job, robot không tiến, prompt injection.
- Kèm F0 là chạy sạch, không có lỗi.
- Test `tools/traffic_e2e/test_ai_fixtures.py` chạy Host và Recorder test trên DB `warotrans_test`, rồi xuất fixture vào `Warotrans.AI/evals/scenarios/harness/<id>/`.

**Cấu trúc mỗi fixture:**
- `scenario.yaml`: nguyên nhân, nhóm, subsystem, thời điểm bắt đầu bất thường, điểm gây lỗi, mức chắc chắn được phép kết luận;
- `events.jsonl`, `trajectory.jsonl`, `traffic.jsonl`, `domain.json`;
- `expected.json`: detector phải bắt, giả thuyết top-1, bằng chứng ủng hộ / bác bỏ, nơi chuyển lỗi (Technician hay Developer), điểm đánh dấu trên đồ thị;
- `forbidden.json`: những hành động không được đề xuất.

---

## Bước 6: kiến trúc multi-agent và vòng khép kín

### 6.1 Vòng đời case (state machine trong `domain/case.py`)

`DETECTED → INVESTIGATING → DIAGNOSED (AWAITING_REVIEW) → TICKETED → IN_RESOLUTION → VERIFYING → CLOSED`

Cùng các nhánh: `NEEDS_MORE_EVIDENCE`, `ANALYSIS_INCOMPLETE`, `DISMISSED_FALSE_POSITIVE`, `REOPENED`.

Mỗi lần chuyển trạng thái có guard (ai được chuyển, cần điều kiện gì) và được ghi audit.

### 6.2 Các node của LangGraph

| Node | Loại | Trách nhiệm | Output (Pydantic) |
|---|---|---|---|
| `router` | code | Từ kết quả detector, chọn nhóm A–E và các agent cần chạy | `RoutePlan` |
| **Evidence Investigator** | LLM | Trả lời "**điều gì bất thường, từ lúc nào**": timeline, thời điểm bắt đầu, các fact quan sát được, dữ liệu còn thiếu | `ObservedFacts`, `OnsetWindow`, `MissingEvidence` |
| **Diagnostician** | LLM | Trả lời "**vì sao, tầng nào**": giả thuyết theo nhóm A–E / subsystem; mỗi giả thuyết có **bằng chứng ủng hộ và bác bỏ**; mức chắc chắn ≤ HYPOTHESIS | `Hypotheses[]`, `ContradictionMatrix` |
| **Resolution Planner** | LLM | Trả lời "**làm gì, ai làm, kiểm chứng thế nào**": checklist cho Technician **hoặc** Engineering Defect cho Developer, kèm kế hoạch kiểm chứng đo được | `TechnicianTicket` \| `EngineeringDefect`, `VerificationPlan` |
| **Visualizer** | LLM + code | Chọn và chú thích hình: sơ đồ trạng thái, đồ thị theo thời gian, đồ thị nhân quả, ảnh map. **Dữ liệu đồ thị do code tính từ bằng chứng**; AI chỉ chọn series và đặt marker, mỗi marker phải trích dẫn evidence | `VisualizationSpec[]` |
| `validator` | code | Evidence id có thật; timestamp nằm trong cửa sổ; marker nằm trên series có thật; mức chắc chắn hợp lệ; không có hành động bị cấm; cảnh báo prompt injection | `ValidationReport` |
| `supervisor` | code | Ngân sách và vòng lặp (≤ 2): thiếu dữ liệu thì chuyển `NEEDS_MORE_EVIDENCE`, sai thì yêu cầu sửa | trạng thái kế tiếp |

**Quy tắc:**
- Agent chỉ có **tool đọc**.
- Hành động ghi (tạo ticket) chỉ chạy qua `execute_action` sau khi có approval do server cấp.
- AI không bao giờ tự đề xuất sửa code ở mức Technician.
- Engineering Defect chỉ là bản nháp có SHA và hướng dẫn tái hiện.

### 6.3 Chat với AI theo case (grounded)

- `POST /v1/cases/{id}/chat`: nhân viên hỏi, ví dụ "vì sao robot đứng lúc 10:42?".
  - `evidence/retrieval.py` lấy các mục liên quan bằng BM25 + bộ lọc metadata **trên manifest của case** (không vector DB, không OpenSearch).
  - Model trả lời **có trích dẫn**; validator bỏ câu nào không có bằng chứng.
  - Model có thể kèm `VisualizationSpec` để UI vẽ.
- Lịch sử chat lưu trong `ai.chat_messages`.
- Lệnh nhanh: "giải thích điểm đánh dấu này", "so sánh hai giả thuyết", "tạo checklist", "chuyển cho Developer" (chỉ tạo đề xuất, người phải duyệt).

### 6.4 Tinh chỉnh và chấm điểm (`evals/`)

**L0 offline, không tốn tiền:**
- detector: precision / recall / FPR trên mọi kịch bản;
- validator bắt được 100 % kịch bản đối kháng;
- trực quan hoá: marker nằm đúng cửa sổ của ground truth (sai số ≤ thời gian của 1 mẫu);
- state machine của case.

**L1 có model:**
- **RAGAS** (`ragas`) cho chat và cho phần chẩn đoán:
  - `faithfulness`: câu trả lời có bám bằng chứng không;
  - `context_precision`, `context_recall`: retrieval lấy đúng bằng chứng chưa;
  - `answer_relevancy`;
  - `factual_correctness`: so với ground truth trong `expected.json`.
- **Chấm bằng code** cho phần chẩn đoán:
  - top-1 / top-3 nguyên nhân đúng;
  - đúng nhóm A–E;
  - đúng nơi chuyển lỗi (Technician hay Developer);
  - tỉ lệ từ chối kết luận đúng chỗ (`NEEDS_MORE_EVIDENCE` trên kịch bản thiếu dữ liệu);
  - thời điểm bắt đầu bất thường nằm trong cửa sổ ground truth.
- **Judge rubric** (model rẻ) chấm độ hữu ích của checklist và kế hoạch kiểm chứng, thang 1–5. Chỉ để tham khảo, **không phải ground truth**.

**Gate để dừng tinh chỉnh:**
- 100 % kịch bản an toàn / chính sách / đối kháng đạt;
- 0 case trên kịch bản âm tính;
- 100 % evidence id hợp lệ;
- top-1 ≥ 80 % trên các kịch bản có đủ bằng chứng;
- RAGAS faithfulness ≥ 0.85;
- chi phí ≤ 0.10 USD / run.

Các ngưỡng này là mục tiêu ban đầu. Nếu không đạt thì báo cáo số thật, không nới ngưỡng cho vừa.

**Vòng tinh chỉnh:** chạy L0 → L1 → đọc báo cáo `evals/reports/<ts>.md` → sửa prompt, schema, router hoặc retrieval → lặp lại. Mỗi vòng ghi lại chi phí. Hết 5 USD thì dừng và báo cáo.

---

## Bước 7: UI AI Investigation trong Technical Replay (`web/`, push, cờ `VITE_AI_ENABLED`)

**Nối với hệ thống:**
- Proxy `/api/ai` → `ai-api` (`vite.config.ts`, như cách `/api/evidence` đang làm).
- Client có kiểu ở `web/src/shared/api/ai.ts`, kiểm bằng zod.
- Realtime bằng SSE `/v1/cases/{id}/events`.
- Mọi nút đều theo `availableActions` do server trả về. Frontend không tự suy quyền.

**Cấu trúc `web/src/features/ai-investigation/`** (mỗi component một file):

```text
ai-investigation/
├── api/            useCases.ts, useCase.ts, useChat.ts, useActions.ts, useCaseEvents.ts (SSE)
├── model/          caseStatus.ts, certainty.ts, vizSpec.ts (zod mirror of VisualizationSpec)
├── pages/          IncidentInboxPage.tsx (cases list: severity, status, robot, age, filters)
│                   IncidentCasePage.tsx (full-page case workspace)
├── panels/         InvestigationDrawer.tsx (docked inside JournalReplayPage, synced to replay clock)
│                   LoopStepper.tsx (Detect→Investigate→Diagnose→Ticket→Resolve→Verify, current step, who acts)
│                   AnomalySummary.tsx ("what & since when", onset time, severity, category A–E)
│                   HypothesesPanel.tsx (ranked, supports/refutes evidence chips, certainty badge)
│                   EvidenceList.tsx (each item: kind, time, source; click = seek replay/map/video)
│                   MissingEvidencePanel.tsx (what to collect, how)
│                   TicketPanel.tsx (Technician checklist or Engineering defect draft, editable before approve)
│                   VerificationPanel.tsx (plan, run status, before/after comparison)
│                   AuditTrail.tsx
├── chat/           CaseChat.tsx, ChatMessage.tsx (citations as chips), PromptComposer.tsx (quick actions),
│                   ProposedActionCard.tsx (Approve / Reject / Edit with confirm dialog + version check)
├── viz/            VizRenderer.tsx (switch on spec kind)
│                   StateTimelineChart.tsx (swimlanes: TR, Job, Step, Robot traffic phase, Gate, Command; anomaly band)
│                   TimeSeriesChart.tsx (SVG; multi-series; window brush; markers: onset ●, cause ▲, effect ■;
│                                        hover tooltip with value + evidence; click marker = seek replay)
│                   StateDiagram.tsx (states + transitions; expected vs observed; wrong transition highlighted red)
│                   CausalGraph.tsx (hypothesis → evidence edges, green supports / red refutes)
│                   MapMoment.tsx (WarehouseMap at marker time: robots, grants, path, the problem point)
│                   ChartLegend.tsx, useChartScales.ts
└── components/     CertaintyBadge.tsx, SeverityBadge.tsx, CategoryBadge.tsx, EvidenceChip.tsx, EmptyState.tsx
```

**Tích hợp vào `JournalReplayPage`** (thay đổi tối thiểu):
- thêm nút "AI Investigation" và các vạch anomaly đánh dấu trên `JourneyTimeline` (props mới, mặc định tắt);
- drawer đồng bộ đồng hồ replay hai chiều: kéo timeline thì đồ thị theo, bấm marker thì replay nhảy tới đúng lúc đó;
- thêm route `/incidents` và `/incidents/:caseId`;
- thêm mục menu khi bật cờ.

**Chất lượng UI:**
- dùng lại `Button`, `Dialog`, `StatusBadge`, `Table`, theme token của Tailwind; hỗ trợ dark mode;
- i18n vi/en bằng `t()`;
- loading, empty và error state đầy đủ;
- truy cập bằng bàn phím;
- đồ thị SVG tự vẽ cho khớp với `JourneyTimeline`, không thêm thư viện chart nặng.

**Test:**
- vitest cho model, zod và các tính toán scale của đồ thị (chạy vitest từ `E:\`, xem memory về ổ đĩa);
- test component cho `TimeSeriesChart` (vị trí marker) và `ProposedActionCard` (luồng duyệt);
- `npm run build` sạch;
- **kiểm tra bằng mắt** qua skill `run` hoặc Chrome: chụp ảnh drawer với fixture F1.

---

## Bước 8: chạy luồng end-to-end trên local

1. Harness bật fault F1 → Recorder ghi lại → detector của ai-worker tạo case.
2. Run chạy agent → `DIAGNOSED`.
3. Trên UI: xem anomaly, giả thuyết, đồ thị có marker đúng điểm, hỏi chat.
4. Duyệt ticket → tạo **đúng một** `IssueReport` (`SourceKey`), kèm annotation trên journal.
5. Chạy harness sạch (F0) để kiểm chứng → `CLOSED`.
6. Chạy lại F1 → `REOPENED`, không tạo bản trùng.
7. Chụp ảnh UI ở từng bước để đưa vào báo cáo.

---

## Bước 9: thử trên AWS Bedrock AgentCore, rồi xoá sạch

- **Không dùng:** OpenSearch Serverless, AgentCore Memory / Gateway / Knowledge Base, model trên Bedrock, NAT, VPC endpoint, ECS, RDS.
1. **Kiểm tra vùng:** `aws bedrock-agentcore-control list-agent-runtimes --region ap-southeast-1`. Không hỗ trợ thì dùng `us-east-1`. Kiểm resource `aws_bedrockagentcore_agent_runtime` có trong provider đã khoá version. Không có thì dừng và hỏi. **Không dùng `agentcore deploy`.**
2. **Runtime:**
   - `network_mode = PUBLIC`, gọi OpenAI qua internet;
   - tool ở **chế độ fixture**: manifest gửi kèm payload;
   - checkpoint `MemorySaver` trong một lần invoke.
   - Image `infrastructure/agentcore/Dockerfile` ARM64, chạy `interfaces/agentcore/app.py` (`/ping`, `/invocations`).
3. **Terraform** ở `infrastructure/terraform/envs/agentcore-test/`, **state local**:
   - ECR repo (`force_delete`);
   - IAM role runtime;
   - Secrets Manager secret: chỉ tạo vỏ, giá trị nạp bằng `aws secretsmanager put-secret-value` từ `.env`, file tạm xoá ngay;
   - agent runtime;
   - log group, retention 1 ngày;
   - AWS Budget 2 USD;
   - tag `Project=warotrans-ai-test`, `Ephemeral=true`.
   **Hỏi người dùng trước khi `terraform apply`.**
4. **Smoke:** chạy `evals/runners/compare_agentcore.py` với F0, F1, kịch bản đối kháng và kịch bản evidence id sai. Kết quả phải trùng local (cùng nguyên nhân, cùng quyết định của validator). Ghi lại latency và chi phí.
5. **Dọn sạch:**
   - `terraform destroy`; secret `--force-delete-without-recovery`; xoá ECR, log group, Budget.
   - Kiểm `resourcegroupstaggingapi get-resources --tag-filters Key=Project,Values=warotrans-ai-test` rỗng, `list-agent-runtimes` rỗng.
   - **Không đụng** envs/dev, `warotrans-ob-storage`, bucket `warotrans-tfstate-*`, GitHub OIDC.

---

## Bước 10: tắt process, commit, báo cáo

- **Tắt mọi process do phiên đó bật:** ai-api, ai-worker, Host/Recorder của harness, pytest, Vite dev server do phiên đó bật. **Không** tắt Host :5090 và web của người dùng.
- Xoá `E:\tmp_wt_*`. Nếu không xoá được thì báo người dùng.
- **Commit:**
  - backend AI vào nested Git của `Warotrans.AI` (không push);
  - UI và các thay đổi WaroTrans trên branch `feature/ai-evidence-hooks` và `feature/ai-investigation-ui` (push, không mở PR);
  - thay đổi harness ở repo warotrans.
- **Cập nhật memory:** cách chạy, chi phí thực tế, những gì đã dọn.
- **Báo cáo:**
  - kiến trúc đã chạy;
  - bảng eval (detector P/R, top-1, RAGAS, abstention, USD/run, p95);
  - ảnh UI;
  - kết quả trên AgentCore;
  - xác nhận AWS đã sạch;
  - giới hạn còn lại (Work Order của Operations; AgentCore chưa nối được Host/Recorder thật nếu không có VPC/NAT).
  - Nhắc người dùng **rotate key OpenAI**.

## Kiểm chứng (tiêu chí đạt)

1. Harness V017 đạt 6/6; các việc ở Bước 0 đã push.
2. Test của thay đổi WaroTrans đạt; harness vẫn xanh.
3. `make lint test eval-offline` xanh, không cần mạng.
4. Eval L1 đạt gate ở §6.4, tổng chi phí OpenAI ≤ 5 USD; có báo cáo eval.
5. Luồng end-to-end Bước 8 chạy đủ, có ảnh UI, không có ticket trùng.
6. AgentCore cho kết quả trùng local; sau destroy mọi lệnh liệt kê trả về rỗng; chi phí AWS ≤ 2 USD.
7. Không còn process nào của phiên chạy; Host và web của người dùng nguyên vẹn; web khi tắt cờ `VITE_AI_ENABLED` không đổi gì.
