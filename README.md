# dsh-self-evolve — Tự tiến hóa cho DeepSeek Harness

Plugin tự tiến hóa kiểu Hermes/OpenMinis cho dsh: **agent tự nhận ra kỹ thuật
mới/khó/workaround và tự lưu thành skill, ghi nhớ lỗi/bài học qua các phiên**
— không chờ ai nhắc. Mặc định **bật + tự ghi thẳng** (không staging chờ duyệt,
không ngưỡng tích lũy im lặng).

*English summary: Hermes/OpenMinis-style self-learning for DeepSeek Harness.
The agent proactively saves new techniques/hard-won fixes as ordinary
SKILL.md skills and lessons in the same turn; a background subagent review
(Hermes loop) periodically re-reads recent conversation and decides itself
what to save/patch; a deterministic candidate queue (Vietnamese + English,
zero extra model calls) is the safety net. Ledger + undo, curator,
/evolve study. Defaults ON and auto-apply.*

## Vì sao không dùng plugin có sẵn?

| | lmzhen/dsh-evolution | veritaswiki/dsh-evolution | xiex16070/dsh-learn | **dsh-self-evolve** |
|---|---|---|---|---|
| Mặc định | review nền, ngưỡng cadence 10, model có thể im lặng bỏ qua | `enabled: false`, draft chờ duyệt | bật, ghi thẳng | **bật, ghi thẳng** |
| Tín hiệu tiếng Việt | không rõ | briefing tiếng Trung | regex Trung/Anh | **có, cả không dấu** |
| Model call thêm | có (review nền) | có (subagent review) | 0 | **chỉ review nền (tắt được)** |
| Nhìn thấy nó làm việc | khó | workbench/PWA | biên nhận cuối lượt | **candidate hiện trong runtime context + leo thang nhắc + `/evolve status` + log** |
| Undo | có | ledger SHA-256 | ledger | **ledger JSONL + backup, `/evolve undo <id>`** |
| dsh hỗ trợ | bản mới chỉ 0.3.0-rc.2 | <0.3.0 | >=0.2.0-rc.1 | **>=0.2.0-rc.1, feature-detect API** |

## Cách hoạt động

**0. Agent tự học chủ động (chính, kiểu Hermes/OpenMinis).** Guide tĩnh trong
system prompt dạy agent: thấy **kỹ thuật mới**, **bài khó gỡ được sau ngõ cụt**,
**workaround**, **quy trình nhiều bước dùng lại được**, bị **anh sửa**, hay
**workflow sắp lặp lại** thì tự gọi `evolve_skill_manage`/`evolve_lesson`
**ngay trong lượt đó, trước câu trả lời cuối**, không hỏi phép, không chờ
candidate; lưu xong báo một dòng ngắn. Skill viết bằng ngôn ngữ của anh,
patch skill cũ trước khi tạo mới, không lưu secret/fact dùng một lần.

**0b. Agent tự quyết định lúc review (0.3.1).** Ngoài nhịp cố định, agent
tự gọi tool **`evolve_reflect`** bất cứ lúc nào *nó* thấy đáng: xong việc
khó/nhiều bước, vừa sửa sai rồi gỡ được, thấy pattern lặp qua các lượt, sắp
bị nén context, cuối phiên dài. Bắt buộc kèm `reason` (lý do của chính
agent, ghi vào ledger với `trigger=agent`), chọn `scope`
memory/skill/combined + `focus` tùy chọn. Có kênh nền thì review chạy ngay;
không có thì tool trả checklist tự rà soát để agent làm foreground trong
lượt. Cooldown 60s (`review.reflectCooldownSeconds`) chống gọi máy móc mỗi
lượt, review con không tự kích hoạt review nữa (chống vòng lặp), tắt hẳn
bằng `review.agentInitiated: false`. Thêm **checkpoint tự đánh giá**: lượt
nặng (≥8 tool call, `review.checkpointToolCalls`, 0 = tắt) hoặc tool fail
rồi gỡ được thì digest hiện một dòng hỏi *save / reflect / skip* đúng một
lần — plugin chỉ đưa khoảnh khắc ra, quyết định là của agent, bỏ qua là
dismiss. `/evolve status` hiện lần agent tự reflect gần nhất + lý do.

**0c. Review nền theo nhịp (vòng Hermes) — lưới an toàn, không phải cổng.**
Nhịp tách đôi như Hermes (`agent/review_signals.py`): review *memory* đếm
lượt user (`review.memoryEveryTurns`, mặc định 5; Hermes 10), review
*skill* đếm lượt gọi tool (`review.skillEveryToolCalls`, mặc định 10 như
Hermes); hai bộ đếm reset độc lập, agent tự lưu foreground hay tự reflect
cũng reset bộ đếm tương ứng. Nhịp này chỉ là **sàn** bắt những gì agent bỏ
sót — guide dặn rõ không bao giờ chờ bộ đếm khi đã thấy thứ đáng giữ. Đến
hạn, plugin fork một subagent review qua `ctx.subagents.startActivation`
(provider `spawn`, API thật trong source host): nó đọc digest hội thoại gần
đây + danh sách skill/lesson/candidate rồi **tự quyết**
lưu/patch/dismiss/không lưu, kết quả vào ledger + `/evolve status`. Đây là
phần duy nhất tốn thêm model call — tắt bằng `review.mode: foreground`
(agent tự reflect lúc đó nhận checklist foreground, 0 call thêm). Host
không có subagents service/provider hoặc chưa bắt được parent agent thì tự
hạ xuống foreground-only và `/evolve status` nói rõ lý do. Ép chạy ngay:
`/evolve review bg`.

Ba lớp quyết định, theo thứ tự: **(1) agent tự quyết bất cứ lúc nào**
(lưu ngay / `evolve_reflect` / bỏ qua kèm lý do) → **(2) nhịp review nền
5/10** làm lưới an toàn → **(3) hàng candidate** bắt tín hiệu deterministic.

1. **Bắt tín hiệu (lưới an toàn)** từ `session/event` (regex + hình dạng lượt, 0 model call):
   - anh sửa nó ("sai rồi", "đừng…", "không phải", "that's wrong", "don't…")
   - yêu cầu ghi nhớ ("nhớ là", "từ nay", "remember that", "from now on")
   - sở thích ("anh thích", "luôn dùng", "I prefer", "always use")
   - tool fail rồi gỡ được trong cùng lượt
   - lượt phức tạp thành công (≥5 tool call, chỉnh được)
   - cùng một chuỗi tool lặp lại ≥3 lần
2. Tín hiệu thành **candidate** lưu ở `$DSH_HOME/self-evolve/candidates.json`,
   hiện trong runtime context của phiên. Candidate để quá 3 lượt chưa xử lý
   sẽ bị nhắc mạnh hơn (⚠) — không im lặng biến mất.
3. **Model chính** xử lý bằng tool:
   - `evolve_skill_manage` — create/patch/view/list/archive skill.
     Skill là `SKILL.md` thường ở `$DSH_HOME/skills/<name>/` (đúng chỗ host
     quét, một cấp), dạng When to Use / Procedure / Pitfalls / Verification.
     Gần trùng thì gộp vào skill cũ. Chỉ sửa được skill do plugin tạo
     (provenance `metadata.createdBy`); skill viết tay không bao giờ bị đụng.
   - `evolve_lesson` — ghi error/lesson/rule/preference. Trùng thì củng cố
     (đếm lần) thay vì nhân bản. Ngân sách ký tự tách hai kho như Hermes
     (preference = kho user, còn lại = kho memory; Hermes 1375/2200, ở đây
     mặc định 3000/8000 vì digest chỉ inject phần xếp hạng cao): đầy ngân
     sách thì từ chối **kèm danh sách hiện tại** để model tự
     `consolidate`/`replace` thay vì âm thầm đuổi lesson cũ. Có thêm
     `search`/`usage`.
   - `evolve_candidates` — xem/bỏ qua candidate kèm lý do.
   - `evolve_reflect` — agent tự quyết định review ngay (kèm lý do của nó),
     không chờ nhịp 5/10; xem mục 0b.
4. **Lesson được inject lại** vào các phiên sau qua runtime context (có trần
   ký tự), nên lỗi cũ không lặp lại.
5. **Support file kiểu Hermes**: skill có thể kèm `references/` (chiều sâu
   theo chủ đề), `templates/`, `scripts/`, `assets/` qua
   `evolve_skill_manage write_file/remove_file` (host discovery chỉ đọc
   `SKILL.md` một cấp nên file phụ không phá discovery — đã verify
   `skill-filesystem/discover.ts`). **Read-before-write bị ép bằng code**:
   patch skill/ghi đè support file phải `view` đúng mục đó trước, khóa
   theo hash nội dung. Tên skill kiểu artifact phiên (`fix-pr-123-today`)
   bị từ chối; lint cảnh báo description dài/marketing/thiếu section.
   `pin/unpin` miễn curator, `search` tìm skill theo từ khóa.
6. Mọi ghi đều vào **ledger** (`ledger.jsonl`) kèm backup nội dung;
   `/evolve undo <ledgerId>` hoàn tác từng mục. Archive là di chuyển thư mục,
   không bao giờ xóa. **Curator** đánh dấu stale/archive skill cũ không dùng
   (skill dùng ≥3 lần chỉ stale, skill ghim `pinned` được miễn, stale mà
   dùng lại thì hồi active). `/evolve curator consolidate` chạy vòng LLM
   gộp skill hẹp thành umbrella như curator của Hermes (opt-in bằng
   `curatorConsolidate: true`, mặc định tắt như Hermes).
7. Vệ sinh nội dung: từ chối ghi thứ trông giống credential (API key, token,
   private key…), trần kích thước skill/lesson, evidence được scrub secret.

## Cài đặt

Từ thư mục local (chưa publish):

```sh
dsh plugin --profile web add ~/workspace/dsh-self-evolve
```

Sau khi publish GitHub/npm (chưa làm): `dsh plugin --profile web add github:6zev/dsh-self-evolve`.

Restart dsh, mở phiên mới, gõ `/evolve status` để kiểm tra. Test nhanh:
sửa nó một câu tiếng Việt rõ ràng ("Sai rồi, đừng làm vậy nữa, nhớ là…"),
kết thúc lượt, rồi `/evolve pending` — phải thấy candidate.

## Lệnh

```
/evolve status            trạng thái, số skill/lesson/candidate
/evolve pending           candidate đang chờ
/evolve list              danh sách skill (🧬 = tự tiến hóa, ✋ = viết tay)
/evolve review            ép quét lượt hiện tại thành candidate
/evolve review bg         ép chạy background review ngay
/evolve study <chủ đề>    bảo agent nghiên cứu chủ đề/link rồi lưu thành skill
/evolve approve <name>    duyệt skill staged (khi mode=draft)
/evolve undo [ledgerId]   hoàn tác (không tham số = xem ledger gần nhất)
/evolve curator [consolidate]  curator ngay (+ vòng gộp umbrella LLM)
/evolve on|off            bật/tắt (lưu bền qua restart)
```

## Cấu hình

Trong `cordis.patch.yml` của profile (mọi trường đều tùy chọn):

| Key | Mặc định | Ý nghĩa |
|---|---|---|
| `enabled` | `true` | Bật/tắt tổng |
| `mode` | `apply` | `apply` ghi thẳng · `draft` staging chờ `/evolve approve` · `off` tắt |
| `minToolCalls` | `5` | Ngưỡng lượt phức tạp |
| `repeatThreshold` | `3` | Số lần lặp workflow mới thành candidate |
| `maxCandidates` | `50` | Trần hàng chờ candidate |
| `maxLessons` | `200` | Trần lesson active |
| `digestMaxChars` | `2400` | Trần ký tự digest inject mỗi lượt |
| `escalateAfterTurns` | `3` | Candidate chờ quá số lượt này thì nhắc mạnh |
| `staleDays` / `archiveDays` | `30` / `90` | Mốc curator |
| `curatorIntervalMinutes` | `60` | Chu kỳ curator nền |
| `review.mode` | `both` | `foreground` chỉ agent tự lưu trong lượt (0 call thêm) · `background` chỉ review nền · `both` cả hai |
| `review.memoryEveryTurns` | `5` | Lượt user giữa hai lần review memory (Hermes: 10) |
| `review.skillEveryToolCalls` | `10` | Lượt gọi tool giữa hai lần review skill (Hermes: 10) |
| `review.everyTurns` / `review.minToolCalls` | `5` / `3` | Key cũ 0.2.0, vẫn đọc được (`everyTurns` → `memoryEveryTurns`) |
| `review.agentInitiated` | `true` | Cho agent tự gọi `evolve_reflect` bất cứ lúc nào nó quyết định |
| `review.reflectCooldownSeconds` | `60` | Cooldown giữa hai lần agent tự reflect (chống gọi máy móc) |
| `review.checkpointToolCalls` | `8` | Lượt ≥ số tool call này (hoặc fail rồi gỡ được) thì hiện checkpoint save/reflect/skip một lần; `0` = tắt |
| `memoryCharLimit` / `userCharLimit` | `8000` / `3000` | Ngân sách ký tự kho lesson (Hermes: 2200/1375) |
| `curatorConsolidate` | `false` | Bật vòng LLM gộp umbrella mỗi lần curator chạy |
| `review.timeoutMinutes` | `10` | Timeout một lần review nền |
| `review.provider` | `spawn` | Provider của `ctx.subagents` |

Dữ liệu ở `$DSH_HOME/self-evolve/` (candidates, lessons, ledger, backups,
archive, staging, state). Skill ở `$DSH_HOME/skills/<name>/SKILL.md`.

## Lấy gì từ Hermes Agent (0.3.0)

Đọc source [NousResearch/hermes-agent](https://github.com/NousResearch/hermes-agent)
(commit `6640608`, 24/12/2026, MIT — xem `LICENSE` của Hermes; phần ở đây
là diễn đạt lại cơ chế, không chép nguyên văn prompt dài):

- `agent/background_review.py` — prompt review tách memory/skill/combined,
  routing một-fact-một-kho, grounding, danh sách *do-not-capture*,
  thứ tự ưu tiên patch skill đang dùng → umbrella → support file → tạo mới,
  "Nothing to save" không phải mặc định.
- `agent/review_signals.py` — nhịp review tách đôi + reset khi tự lưu.
- `tools/skill_manager_tool.py` — support file
  `references/templates/scripts/assets`, read-before-write ép bằng code,
  trần tên/description, kỷ luật tên class-level.
- `tools/memory_tool.py` + `memory_tool_store.py` — kho bounded hai target,
  đầy thì từ chối kèm inventory để model consolidate.
- `agent/curator.py` — pinned miễn trừ, stale hồi active, vòng gộp
  umbrella là opt-in.
- `agent/learn_prompt.py` — chuẩn authoring cho `/evolve study`
  (description ~60 ký tự đầu phải route được, nguồn lớn thì SKILL.md mỏng
  + `references/`).

Không lấy: ngưỡng stale/archive 14/30 ngày của Hermes (giữ 30/90, đỡ mất
skill khi anh ít dùng dsh), ngân sách memory 2200/1375 mặc định (digest
của mình chỉ inject subset nên để rộng hơn, chỉnh được về đúng số Hermes),
và việc Hermes cho review sửa cả skill viết tay — ở đây vẫn cấm đụng skill
viết tay. Migration từ 0.2.0: không cần làm gì, config cũ vẫn đọc được,
dữ liệu giữ nguyên; chỉ lưu ý patch skill giờ cần `view` trước.

## Giới hạn thật lòng

- Không có vòng eval/benchmark: chất lượng skill phụ thuộc model có chịu
  tự lưu và viết tốt hay không. Guide + mô tả tool + review nền ép *nhìn
  thấy* và nhắc, nhưng không ép được model.
- Review nền tốn thêm model call (một subagent mỗi khi đến hạn memory/skill) và child không bị giới hạn tool bằng code (host spec không có
  allowlist) — chỉ giới hạn bằng prompt + cổng provenance/vệ sinh của tool.
- Regex bắt tín hiệu có thể hụt cách diễn đạt lạ; bù lại `/evolve review`
  ép quét tay được, và model tự ghi lesson/skill bất cứ lúc nào qua tool.
- Chưa có UI Settings/client — trạng thái xem qua `/evolve status` và log.
- Chưa verify trên dsh thật của anh (mới smoke-test bằng mock ctx);
  host API đều feature-detect nên thiếu API nào thì tính năng đó tắt êm,
  không crash host.

## Phát triển

```sh
npm test   # node --test, 46 test: signals VN/EN, dedup, provenance,
           # ledger undo, curator, guide chủ động, background review
           # scheduling/throttle/timeout/degrade, study, mock-ctx smoke,
           # agent-initiated reflect (cooldown/loop/fallback), checkpoint
```

MIT © 6zev
