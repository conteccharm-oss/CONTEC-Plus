# 퀴즈 자동 출제 — 서버 구현 사양

> **서버 담당자용 문서입니다.**
> `supabase/functions/generate-quiz/index.ts` 는 참고용 원본이며 배포되지 않습니다
> (이유는 `supabase/functions/README.md`). 아래 사양대로 **자체 API 서버에 구현**해야
> 실제로 동작합니다. 프론트(`index.html`) 쪽은 이미 붙어 있습니다.

## 전체 그림

```
매주 월요일 09:00 (KST) cron
        ↓
POST /api/generate-quiz  {"source":"cron"}
        ↓
Claude API (claude-opus-5) 로 문제 6개 생성
        ↓
quiz_relay 에 is_active=false (초안) 로 INSERT
        ↓
관리자 화면 [퀴즈 → ✨ AI 자동 출제] 에서 ✅확정 / ✕제외
        ↓
확정하면 is_active=true → 그때부터 직원에게 출제
```

**초안은 직원에게 절대 노출되지 않습니다.** 사용자 쪽 문제 풀 조회는 전부
`is_active=eq.true` 로 필터되어 있어서, `is_active=false` 행은 관리자 검토 화면에만 뜹니다.
DDL 변경(새 컬럼 추가) 없이 기존 `quiz_relay.is_active` 만으로 초안을 구분합니다.

## 1. 엔드포인트

`POST /api/generate-quiz`

프론트가 이 경로로 호출합니다 (Cloudflare 프록시의 `/api/*` → 자체 API 서버 규칙을 그대로 탑니다).
경로를 바꾸려면 `index.html` 의 `QUIZ_GEN_ENDPOINT` 상수도 같이 바꿔야 합니다.

### 요청 body

| 필드 | 타입 | 기본값 | 설명 |
|---|---|---|---|
| `source` | string | `"admin"` | `"cron"` 이면 미검토 초안이 30건 이상일 때 생성을 건너뜀 |
| `topic` | string | `"mixed"` | `mixed` \| `contec` \| `space_basics` \| `trending` |
| `quizType` | string | `"mixed"` | `mixed` \| `subjective` \| `multiple` |
| `yearMonth` | string | 이번 달(KST) | `"2026-09"` — 어느 달 문제 풀에 넣을지 |
| `count` | number | `6` | 1~20 |

### 응답

```jsonc
// 성공
{ "inserted": 6, "rejected": [], "yearMonth": "2026-09", "usage": { ... } }
// cron 이 건너뜀
{ "skipped": true, "reason": "미검토 초안 31건 — 생성 건너뜀", "inserted": 0 }
// 실패
{ "error": "사람이 읽을 수 있는 실패 사유" }
```

프론트는 `error` 가 있으면 그대로 관리자에게 보여줍니다. `404` 는 "아직 서버에 배포되지 않음"
안내로 처리하니, 구현 전까지는 404 로 두면 됩니다.

## 2. 필요한 환경변수

| 이름 | 용도 |
|---|---|
| `ANTHROPIC_API_KEY` | Claude API 키. https://console.anthropic.com 에서 발급 |
| `SUPABASE_URL` | PostgREST 베이스 URL (기존 서버 로직이 쓰는 값과 동일) |
| `SUPABASE_SERVICE_ROLE_KEY` | `quiz_relay` INSERT 권한이 있는 키 |

## 3. 접근 제어 ⚠️

**이 엔드포인트는 반드시 보호해야 합니다.** 호출 1회가 Claude API 과금으로 직결되므로,
공개 상태로 두면 누구나 비용을 태울 수 있습니다. 최소한 다음 중 하나를 적용하세요.

- 관리자 세션/토큰 검증
- 서버 내부에서만 접근 가능한 경로로 두고, 관리자 호출은 별도 인증 경유
- IP 제한 + 호출 rate limit

## 4. cron 등록

```cron
# 매주 월요일 09:00 KST
0 9 * * 1  curl -sS -X POST https://<내부주소>/api/generate-quiz \
             -H 'Content-Type: application/json' \
             -d '{"source":"cron"}'
```

주기는 자유롭게 조정해도 됩니다. `source: "cron"` 만 넣어주면 미검토 초안이
30건 이상 쌓였을 때 알아서 건너뜁니다 (관리자가 검토를 안 해도 무한정 쌓이지 않도록).

## 5. Claude API 호출 규격

`supabase/functions/generate-quiz/index.ts` 에 Deno + 공식 SDK(`@anthropic-ai/sdk`)로
전체 구현이 들어 있습니다. Node/Python 등으로 포팅할 때 지켜야 할 부분만 정리하면:

- **모델**: `claude-opus-5`
- **structured output**: `output_config.format` 으로 JSON 스키마를 강제합니다.
  자유 텍스트를 정규식으로 파싱하지 마세요 (기존 Groq 구현이 그래서 자주 깨졌습니다).
- **thinking**: `{ type: "adaptive" }`, `output_config.effort: "medium"`
- **중복 방지**: 호출 전에 `quiz_relay` 의 최근 문제 300건을 읽어 프롬프트에 "이미 출제된 문제"로
  넘깁니다. 응답도 정규화 비교로 한 번 더 걸러냅니다.
- **검증**: 객관식은 `answer` 가 `option_a~d` 중 하나와 (공백/대소문자 무시) 일치해야 저장합니다.
  불일치 문항은 버리고 `rejected` 배열에 사유만 남깁니다.

### 비용 감각

한 번 호출에 입력 5~7K 토큰(중복 방지용 기존 문제 200건 포함) + 출력 1~3K 토큰
(adaptive thinking 포함) 수준입니다.

| 모델 | 단가 (입력/출력 per 1M) | 1회 | 주 1회 = 월 |
|---|---|---|---|
| `claude-opus-5` (현재 설정) | $5 / $25 | 약 $0.10 | **약 $0.45** |
| `claude-sonnet-5` | $2 / $10 | 약 $0.04 | **약 $0.19** |

넉넉히 잡아도 **월 $1 미만**입니다. 이 용도(사내 퀴즈 6문제)에는 `claude-sonnet-5`
로 낮춰도 품질이 충분하니, 비용을 아끼려면 `index.ts` 의 `model` 만 바꾸면 됩니다.

과금은 Claude 구독(Pro/Max)과 **별개**입니다. console.anthropic.com 에서
결제수단 등록 + 크레딧 충전이 필요하고, 조직 단위로 월 사용 한도(spend limit)를
걸어둘 수 있으니 등록 시 함께 설정하는 것을 권합니다.

## 6. 프론트 쪽 (이미 반영됨, 참고용)

| 위치 | 내용 |
|---|---|
| `index.html` `QUIZ_GEN_ENDPOINT` | 호출 경로 상수 |
| 관리자 → 퀴즈 → `✨ AI 자동 출제` | 초안 목록, ✅확정 / ✕제외 / 전체 확정, `🤖 지금 생성` |
| 관리자 → 퀴즈 → `📋 퀴즈 이력` | `is_active=eq.true` 로 필터 — 초안은 여기 안 보임 |
| 확정 동작 | `PATCH quiz_relay?id=eq.<id>` 로 `is_active=true` |
| 제외 동작 | `DELETE quiz_relay?id=eq.<id>` |
