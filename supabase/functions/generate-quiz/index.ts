// 우주 퀴즈 자동 출제 — Claude API (Anthropic)
//
// ⚠️ 이 파일은 배포되지 않습니다. 자체 API 서버에 대응 구현이 필요합니다.
//    사양은 supabase/QUIZ_AUTOGEN.md 참고.
//
// 호출 방식 2가지
//   1) cron  — 매주 월요일 09:00, {"source":"cron"} 으로 호출 → 이번 달 대상 기본값 생성
//   2) 관리자 — CONTEC+ 관리자 화면의 [지금 생성] 버튼 → body 로 옵션 전달
//
// 생성된 문제는 quiz_relay 에 is_active=false(초안) 로 저장된다.
// 사용자에게 보이는 문제 풀은 is_active=true 만 조회하므로 초안은 노출되지 않고,
// 관리자가 [확정] 을 눌러야 is_active=true 가 되어 실제 출제된다.

import Anthropic from "npm:@anthropic-ai/sdk";
import { zodOutputFormat } from "npm:@anthropic-ai/sdk/helpers/zod";
import { z } from "npm:zod";

const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, content-type" };
const JSON_HEADERS = { "Content-Type": "application/json", ...CORS };

const REST_URL = Deno.env.get("SUPABASE_URL") ?? "";              // PostgREST 베이스 URL
const REST_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? ""; // 쓰기 권한 키

// 미검토 초안이 이만큼 쌓여 있으면 cron 은 건너뛴다 (관리자가 안 비우면 무한 적재 방지)
const MAX_PENDING_DRAFTS = 30;

const QuizSchema = z.object({
  quizzes: z.array(
    z.object({
      quiz_type: z.enum(["subjective", "multiple"]),
      question: z.string(),
      answer: z.string(),
      hint: z.string().nullable(),
      // 주관식이면 빈 문자열로 채운다 (nullable 조합보다 모델이 덜 헷갈린다)
      option_a: z.string(),
      option_b: z.string(),
      option_c: z.string(),
      option_d: z.string(),
    }),
  ),
});

const TOPIC_CONTEXT: Record<string, string> = {
  mixed: [
    "컨텍(CONTEC)은 대한민국의 우주항공 스타트업으로 초소형 위성(큐브샛) 제조, 위성 버스 플랫폼, 우주 부품, 지구관측 데이터 서비스를 개발합니다.",
    "일반 우주 지식: 위성 궤도, 발사체, 우주정거장, 행성 탐사, 큐브샛 등 기초~중급 수준의 우주 상식도 포함하세요.",
  ].join("\n"),
  contec:
    "컨텍(CONTEC)은 대한민국의 우주항공 스타트업으로 초소형 위성(큐브샛) 제조, 위성 버스 플랫폼, 우주 부품, 지구관측 데이터 서비스를 개발합니다. 회사 사업 영역과 우주산업 밸류체인 위주로 출제하세요.",
  space_basics:
    "우주 기초 지식 전반: 태양계, 위성 궤도(LEO/MEO/GEO), 발사체, 우주정거장(ISS), 로켓 원리, 인공위성 종류, 우주복, 블랙홀, 빅뱅 등 누구나 알면 좋은 우주 상식",
  trending:
    "최근 주목받는 우주 이슈: SpaceX 스타십, 아르테미스 달 탐사 프로그램, 한국 누리호 발사, 민간 우주여행, 화성 탐사, 제임스웹 우주망원경, 위성 인터넷(스타링크), 소형위성 시장 성장 트렌드 등",
};

function typeInstruction(quizType: string, count: number): string {
  if (quizType === "subjective") return `주관식 ${count}개 (객관식 없음)`;
  if (quizType === "multiple") return `객관식 ${count}개 (주관식 없음)`;
  const multi = Math.max(1, Math.round(count * 0.3));
  return `주관식 ${count - multi}개, 객관식 ${multi}개`;
}

function currentYM(): string {
  // 서버 TZ 와 무관하게 KST 기준 연-월
  const kst = new Date(Date.now() + 9 * 60 * 60 * 1000);
  return kst.toISOString().slice(0, 7);
}

function rest(path: string, init?: RequestInit): Promise<Response> {
  return fetch(REST_URL + "/rest/v1/" + path, {
    ...init,
    headers: {
      "apikey": REST_KEY,
      "Authorization": "Bearer " + REST_KEY,
      "Content-Type": "application/json",
      ...(init?.headers ?? {}),
    },
  });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });

  if (!Deno.env.get("ANTHROPIC_API_KEY")) {
    return new Response(JSON.stringify({ error: "ANTHROPIC_API_KEY가 설정되지 않았습니다." }), { status: 500, headers: JSON_HEADERS });
  }
  if (!REST_URL || !REST_KEY) {
    return new Response(JSON.stringify({ error: "DB 접속 환경변수(SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY)가 없습니다." }), { status: 500, headers: JSON_HEADERS });
  }

  const body = await req.json().catch(() => ({}));
  const topic: string = body.topic ?? "mixed";
  const quizType: string = body.quizType ?? "mixed";
  const yearMonth: string = body.yearMonth ?? currentYM();
  const count: number = Math.min(20, Math.max(1, Number(body.count) || 6));
  const isCron: boolean = body.source === "cron";

  try {
    // ── 1. 기존 문제 수집 — 중복 출제 방지용. 초안(is_active=false)도 포함해서 본다
    const existingRes = await rest("quiz_relay?select=question,is_active&order=created_at.desc&limit=300");
    if (!existingRes.ok) {
      return new Response(JSON.stringify({ error: `기존 문제 조회 실패 (${existingRes.status})` }), { status: 500, headers: JSON_HEADERS });
    }
    const existing: Array<{ question: string; is_active: boolean }> = await existingRes.json();
    const pendingDrafts = existing.filter((q) => q.is_active === false).length;

    // cron 은 미검토 초안이 쌓여 있으면 그냥 넘어간다 (검토 안 된 채 계속 불리는 것 방지)
    if (isCron && pendingDrafts >= MAX_PENDING_DRAFTS) {
      return new Response(
        JSON.stringify({ skipped: true, reason: `미검토 초안 ${pendingDrafts}건 — 생성 건너뜀`, inserted: 0 }),
        { headers: JSON_HEADERS },
      );
    }

    const avoidList = existing.map((q) => q.question).slice(0, 200);

    // ── 2. Claude 로 문제 생성
    const client = new Anthropic();
    const response = await client.messages.parse({
      model: "claude-opus-5",
      max_tokens: 16000,
      thinking: { type: "adaptive" },
      output_config: { effort: "medium", format: zodOutputFormat(QuizSchema) },
      system:
        "당신은 우주항공 기업 CONTEC의 사내 복지 프로그램 '릴레이 퀴즈' 출제자입니다. " +
        "직원 누구나 재미있게 도전할 수 있으면서 우주산업 상식이 자연스럽게 늘어나는 문제를 만듭니다. " +
        "정답은 기계적으로 채점되므로 표기가 흔들리지 않는 짧은 단어·고유명사로 냅니다.",
      messages: [{
        role: "user",
        content: `사내 퀴즈 릴레이용 문제 ${count}개를 만들어주세요.

[주제 정보]
${TOPIC_CONTEXT[topic] ?? TOPIC_CONTEXT.mixed}

[요구사항]
- 문제 유형: ${typeInstruction(quizType, count)}
- 난이도: 쉬움~보통. 일반 직원 누구나 도전할 수 있는 수준으로, 너무 전문적이지 않게.
- 정답은 짧게(가능하면 10자 이내). 띄어쓰기·표기가 갈리는 답(예: "국제우주정거장 ISS")은 피하세요.
- 힌트는 어려운 문제에만 넣고, 필요 없으면 null.
- 객관식(quiz_type="multiple")은 option_a~d 를 모두 채우고, answer 가 그중 하나와 문자열까지 정확히 일치해야 합니다.
- 주관식(quiz_type="subjective")은 option_a~d 를 모두 빈 문자열("")로 두세요.

[이미 출제된 문제 — 주제·정답이 겹치지 않게 하세요]
${avoidList.length ? avoidList.map((q) => "- " + q).join("\n") : "(아직 없음)"}`,
      }],
    });

    if (response.stop_reason === "refusal") {
      return new Response(JSON.stringify({ error: "모델이 생성을 거부했습니다.", detail: response.stop_details }), { status: 500, headers: JSON_HEADERS });
    }
    if (!response.parsed_output) {
      return new Response(JSON.stringify({ error: "응답 파싱 실패" }), { status: 500, headers: JSON_HEADERS });
    }

    // ── 3. 검증 — 객관식 정답이 보기와 일치하는지 등. 불량 문항은 버리고 사유만 남긴다
    const norm = (s: string) => s.replace(/\s/g, "").toLowerCase();
    const seen = new Set(existing.map((q) => norm(q.question)));
    const rows = [];
    const rejected: string[] = [];

    for (const q of response.parsed_output.quizzes) {
      if (!q.question?.trim() || !q.answer?.trim()) { rejected.push("문제/정답 누락"); continue; }
      if (seen.has(norm(q.question))) { rejected.push(`중복: ${q.question}`); continue; }
      const isMultiple = q.quiz_type === "multiple";
      const opts = [q.option_a, q.option_b, q.option_c, q.option_d];
      if (isMultiple) {
        if (opts.some((o) => !o?.trim())) { rejected.push(`보기 누락: ${q.question}`); continue; }
        if (!opts.some((o) => norm(o) === norm(q.answer))) { rejected.push(`정답이 보기에 없음: ${q.question}`); continue; }
      }
      seen.add(norm(q.question));
      rows.push({
        year_month: yearMonth,
        week_key: null,
        scheduled_week: null,
        question: q.question.trim(),
        answer: q.answer.trim(),
        hint: q.hint?.trim() || null,
        quiz_type: isMultiple ? "multiple" : "subjective",
        option_a: isMultiple ? q.option_a.trim() : null,
        option_b: isMultiple ? q.option_b.trim() : null,
        option_c: isMultiple ? q.option_c.trim() : null,
        option_d: isMultiple ? q.option_d.trim() : null,
        created_by: "AI 자동출제",
        is_active: false, // ← 초안. 관리자가 확정해야 true 가 된다
      });
    }

    if (!rows.length) {
      return new Response(JSON.stringify({ error: "쓸 만한 문제가 없습니다.", rejected }), { status: 500, headers: JSON_HEADERS });
    }

    // ── 4. 초안 저장
    const insertRes = await rest("quiz_relay", { method: "POST", body: JSON.stringify(rows) });
    if (!insertRes.ok) {
      const detail = await insertRes.text().catch(() => "");
      return new Response(JSON.stringify({ error: `초안 저장 실패 (${insertRes.status})`, detail: detail.slice(0, 300) }), { status: 500, headers: JSON_HEADERS });
    }

    return new Response(
      JSON.stringify({ inserted: rows.length, rejected, yearMonth, usage: response.usage }),
      { headers: JSON_HEADERS },
    );
  } catch (e) {
    const err = e as { status?: number; message?: string };
    return new Response(
      JSON.stringify({ error: err.message ?? String(e), status: err.status }),
      { status: 500, headers: JSON_HEADERS },
    );
  }
});
