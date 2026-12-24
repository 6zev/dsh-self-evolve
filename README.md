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

**0b. Review nền (vòng Hermes).** Mỗi `review.everyTurns` lượt thực chất
(mặc định 5 lượt, tổng ≥3 tool call), plugin fork một subagent review qua
`ctx.subagents.startActivation` (provider `spawn`, API thật trong source host):
nó đọc digest hội thoại gần đây + danh sách skill/lesson/candidate rồi **tự
quyết** lưu/patch/dismiss/không lưu, kết quả vào ledger + `/evolve status`.
Đây là phần duy nhất tốn thêm model call — tắt bằng `review.mode: foreground`.
Host không có subagents service/provider hoặc chưa bắt được parent agent thì
tự hạ xuống foreground-only và `/evolve status` nói rõ lý do. Ép chạy ngay:
`/evolve review bg`.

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
     (đếm lần) thay vì nhân bản. Có trần số lượng, đầy thì archive cái
     ít được củng cố nhất (không xóa).
   - `evolve_candidates` — xem/bỏ qua candidate kèm lý do.
4. **Lesson được inject lại** vào các phiên sau qua runtime context (có trần
   ký tự), nên lỗi cũ không lặp lại.
5. Mọi ghi đều vào **ledger** (`ledger.jsonl`) kèm backup nội dung;
   `/evolve undo <ledgerId>` hoàn tác từng mục. Archive là di chuyển thư mục,
   không bao giờ xóa. **Curator** đánh dấu stale/archive skill cũ không dùng
   (skill dùng ≥3 lần chỉ stale, skill ghim `pinned` được miễn).
6. Vệ sinh nội dung: từ chối ghi thứ trông giống credential (API key, token,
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
/evolve curator           chạy curator ngay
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
| `review.everyTurns` | `5` | Số lượt thực chất giữa hai lần review nền |
| `review.minToolCalls` | `3` | Tổng tool call tối thiểu trong cửa sổ đó |
| `review.timeoutMinutes` | `10` | Timeout một lần review nền |
| `review.provider` | `spawn` | Provider của `ctx.subagents` |

Dữ liệu ở `$DSH_HOME/self-evolve/` (candidates, lessons, ledger, backups,
archive, staging, state). Skill ở `$DSH_HOME/skills/<name>/SKILL.md`.

## Giới hạn thật lòng

- Không có vòng eval/benchmark: chất lượng skill phụ thuộc model có chịu
  tự lưu và viết tốt hay không. Guide + mô tả tool + review nền ép *nhìn
  thấy* và nhắc, nhưng không ép được model.
- Review nền tốn thêm model call (một subagent mỗi `everyTurns` lượt thực
  chất) và child không bị giới hạn tool bằng code (host spec không có
  allowlist) — chỉ giới hạn bằng prompt + cổng provenance/vệ sinh của tool.
- Regex bắt tín hiệu có thể hụt cách diễn đạt lạ; bù lại `/evolve review`
  ép quét tay được, và model tự ghi lesson/skill bất cứ lúc nào qua tool.
- Chưa có UI Settings/client — trạng thái xem qua `/evolve status` và log.
- Chưa verify trên dsh thật của anh (mới smoke-test bằng mock ctx);
  host API đều feature-detect nên thiếu API nào thì tính năng đó tắt êm,
  không crash host.

## Phát triển

```sh
npm test   # node --test, 26 test: signals VN/EN, dedup, provenance,
           # ledger undo, curator, guide chủ động, background review
           # scheduling/throttle/timeout/degrade, study, mock-ctx smoke
```

MIT © 6zev
