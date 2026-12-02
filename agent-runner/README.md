# Agent Runner

최초 공개키 생성과 서버 CLI 승인은 [Runner GitHub 등록 안내](../docs/runner-github-setup.md)에 있다.

시도 실행과 M7-06의 연결 계약은 [시도 흐름 결합(M5-05)](src/jobs/README.md)에 있다.

개발 PC에서 Agent WBS에 연결하는 상주 프로그램이다. 앱 시작 뒤 서버 동기화·보유 대조·준비 점검을 마치면 아래 job을 받는다. Claude·Codex CLI 실행 인자·출력 해석·환경 변수 allowlist는 [src/cli/README.md](src/cli/README.md)에 있다.

## 운영 서버 연결

기본 실행(`pnpm start`, `node src/main.ts`)은 항상 엄격하게 검사한다. `NODE_ENV`를 지우거나 다른 값으로 바꿔도 `AWBS_URL=https://127.0.0.1:8443`과 절대 경로 `AWBS_CA_FILE`이 필요하다. CA 파일은 PEM 형식의 CA 인증서 한 장이다. 서버 연결만 그 CA를 믿고 이름과 만료를 확인한다. GitHub·npm·CLI의 공인 인증서 검증은 그대로다. redirect는 따라가지 않는다.

토큰은 절대 경로 `AWBS_RUNNER_TOKEN_FILE`에서 읽는다. 이 설정이 없으면 systemd의 `CREDENTIALS_DIRECTORY/runner-token`을 읽는다. 실행 사용자 소유의 일반 파일이어야 하며, 권한은 `0600` 또는 읽기 전용 `0400`, 크기는 4 KiB 이하여야 한다. 시스템 systemd가 주는 **root:root 소유 `0440`과 서비스 사용자 읽기 ACL**도 허용한다. 이 예외는 `/run/credentials/` 아래에 있는 `CREDENTIALS_DIRECTORY` 바로 밑의 파일이며 디렉토리·파일 경로에 심볼릭 링크가 없고 실행 사용자가 실제로 읽을 수 있을 때만 적용한다. 임의 폴더에 둔 root 파일은 받지 않는다. 그 밖의 다른 사용자 소유·그룹/기타 권한·디렉토리·심볼릭 링크·FIFO는 거부한다. 그룹·기타 쓰기나 ACL 쓰기 권한도 허용하지 않는다. 파일 읽기나 토큰 검사가 실패하면 다른 토큰으로 넘어가지 않는다. 엄격 모드에서 `AWBS_RUNNER_TOKEN` 환경 변수는 빈 값이어도 시작을 거부하므로 그 줄을 지운다.

운영 환경에 `NODE_EXTRA_CA_CERTS` 또는 `NODE_TLS_REJECT_UNAUTHORIZED`가 있으면 값이 비어 있어도 요청 전에 종료한다. 실행 중에 지워서 계속하지 않는다. 서비스 설치기의 환경 정리와 preflight는 별도 W3 작업이다.

개발 HTTP·환경 토큰은 Git 저장소 안에서 `pnpm dev` 또는 `node src/main.ts --development`로 명시적으로 요청할 때만 쓴다. `CREDENTIALS_DIRECTORY`나 `INVOCATION_ID`가 있으면 값이 비어 있어도 서비스로 보고 이 예외를 끈다. `.git`이 없는 설치 사본과 `NODE_ENV=production`·알 수 없는 `NODE_ENV`에서도 예외를 끈다. 개발을 켜는 환경 변수는 없다. 서비스의 고정된 실행 명령에는 `--development`를 넣지 않는다.

W3 preflight도 `src/config.ts`의 `loadConfig(env)`를 그대로 부르면 같은 엄격 검사를 쓴다. 판정은 `src/security/mode.ts`의 `requiresSecureRunner(env, development = false)` 한곳에 있다. 두 번째 인자는 실행 인자에서만 얻으며 `runner.env`에서 읽지 않는다.

CA 파일은 시작할 때 한 번 읽으므로 **CA를 교체하면 Runner도 재시작해야 한다.** 같은 CA로 서버 인증서만 갱신할 때는 새 연결부터 새 인증서를 확인한다. 기존 keep-alive 연결은 닫힐 때까지 유지될 수 있다.

**W4 병합 뒤 옛 Runner가 사용하는 원래 저장소에서 `git pull`하지 않는다.** 옛 사용자 서비스가 그 파일을 직접 실행하므로 다음 재시작이 HTTPS·파일 토큰 검사에서 막힌다. W3의 옛 Runner 복구본을 먼저 만들고 새 판은 별도 작업 영역에 설치한다. 새 서비스 전환·되돌리기 확인이 끝난 뒤 원래 저장소 갱신 순서를 정한다([이행 설계](../docs/ops/install-and-tls-design.md)).

`pnpm -C agent-runner test -- test/api/https.test.ts`는 임시 CA와 서버로 TLS·파일 토큰·모든 API 계약·증거 업로드·중단·redirect·GitHub 신뢰 분리를 검사한다. W1 서버와 연결할 때는 고정된 W1 소스 사본을 `AWBS_W1_ROOT`, 전용 시험 DB를 `TEST_DATABASE_URL`에 지정하고 `AWBS_CALL_LIMIT=0 node --conditions=awbs-source agent-runner/scripts/verify-server-tls.ts`를 실행한다. W1 사본의 `agent-wbs` 의존성이 설치되어 있어야 한다. 이 시험은 실제 운영 진입점의 세션·heartbeat·정상 종료를 확인하고 임시 인증서와 Runner 홈을 지운다.

## 작업 수신과 켜짐 조건

계약의 14종을 서버 발급 코드와 대조했다. `QueuedJobs`와 기존 `Execution`·`CiJobs`가 앱의 예약 반복에서 claim한다.

| job | 서버 발급 위치 | claim·실행·보고 | 켜짐 조건 |
|---|---|---|---|
| `repo_check` | `project/service.ts` 저장소 확인 | QueuedJobs → GitHub `checkRepository` → repo 결과·finish | GitHub 저장소 설정 시 기본 켜짐 |
| `github_check` | `settings/routes.ts` 연결 확인 | QueuedJobs → 연결 확인 → jobId·fence 포함 GitHub 보고(서버가 job 종료) | 위와 같음 |
| `bootstrap` | `project/service.ts`, `project/jobs.ts` 등록·확정·재시도 | QueuedJobs → runPlanningJob → progress·기술 제안·초안·finish | Planning 자동 |
| `input_diff` | `project/service.ts`, `project/jobs.ts` 입력 분석·재시도 | QueuedJobs → runPlanningJob → progress·CP·finish | Planning 자동 |
| `planning` | `planning/jobs.ts`, `planning/sessions.ts` 재판단·세션·CP 판단 | QueuedJobs → runPlanningJob → planning API·finish | Planning 자동 |
| `estimate` | `planning/estimate.ts` 추정·등급 재판단 | QueuedJobs → runPlanningJob → 추정·등급·finish | Planning 자동 |
| `split` | `planning/split.ts` 분할 요청 | QueuedJobs → runPlanningJob → 분할 CP·finish | Planning 자동 |
| `attempt` | `runner/service.ts` 수동·자동 시도 | AttemptFlow → Execution.claim·run → status·결과·해제 | `AWBS_ATTEMPT_AUTO=1` |
| `stop_attempt` | `runner/routes.ts` 중단 요청 | AttemptFlow → Execution.claim·stop → interrupt·해제 | 위와 같음 |
| `integrate` | `execution/gate.ts` 통합 조건 통과 | CiJobs → IntegrationQueue → CI·병합 대기열 보고 | `AWBS_CI_AUTO=1` |
| `ci_retry` | `ci/routes.ts` CI 다시 실행 | CiJobs → task/int 검사 → CI·finish | 위와 같음 |
| `deploy_check` | `ci/routes.ts` 배포 확인 | QueuedJobs → runDeployCheck → CI·finish | 위와 같음 |
| `design_apply` | `design/service.ts` 계약에 반영 | QueuedJobs → 대상 조회·격리 CLI·파일 대조·시스템 push → snapshot·finish | Planning 자동 + 시스템 배포 키 |
| `merge_followup` | 계약에 예약됨, 현재 발급 코드 없음 | QueuedJobs → PR 병합·main 이력 확인 → snapshot·finish | CI 자동 |

무료 확인은 GitHub 조회만 하므로 기본 켜짐이다. `AWBS_GITHUB_REPO=https://github.com/<owner>/<repo>`는 인증과 작업 저장소의 기준이다. 저장소 확인은 버튼이 넘긴 URL을 따로 확인하되, 설정과 다른 저장소이면 등록을 막는 이유도 보고한다. 연결 확인은 요청의 인증 방식(gh/token)을 반영한다. GitHub 설정이 없으면 위 수신은 시작하지 않는다.

`repo_check`·`github_check`와 조회·스냅샷 보고만 하는 `merge_followup`은 AI 실행 슬롯을 쓰지 않으며, swap·메모리·슬롯·heavy·capacity 제한 없이 처리한다(capacity 0 포함). 기존 epoch·정리·임대/fence·host/boot 관문은 그대로다. AI 호출이 없어도 빌드·시험을 실행하는 CI(`integrate`·`ci_retry`·`deploy_check`)는 자원 검사를 받는다. AI·CI는 메모리 여유 부족 또는 최근 swap 증가·관측 부족일 때 보류한다. 고정 swap은 창이 채워지면 해제한다([owner A 운영 기준](../docs/ops/swap-growth.md)).

Planning 자동은 `AWBS_PLANNING_AUTO=1`, `AWBS_PLANNING_CODEX_MODEL`, `AWBS_PLANNING_CLAUDE_MODEL`, 확인된 Agent 격리, 남은 호출 예산이 모두 있어야 켜진다. 기본은 꺼짐이다. `AWBS_ATTEMPT_AUTO=1`은 시도 수신을 요청하지만 남은 예산이 있어야 받으며, 하위 Agent는 항상 끈다. CI 자동에는 배포 확인 수신도 포함한다. 두 기존 플래그로 Planning이 켜지지는 않는다.

## 유료 호출 상한

- `AWBS_CALL_LIMIT`: 모든 유료 호출을 합친 누적 한도다. 세 가지 값만 받는다.
  - 줄이 없으면 **0회**(AI 실행 꺼짐)다. `0`도 꺼짐이다.
  - **0 이상 정수**(예: `30`, `200`)는 그 횟수까지 쓰고 멈춘다. 예전 최댓값 30은 M8 실검증 예산(Q-12-잔여)이라 2026-12-01부터 숫자 한도의 최댓값으로 두지 않는다.
  - **`unlimited`**(정확히 이 소문자 글자만)는 「한도 없음」이다. 횟수 때문에 멈추지 않는다. 2026-12-01 owner가 실사용에서 고른 값이다.
  - 빈 값(`AWBS_CALL_LIMIT=`)·음수·소수·`Unlimited` 같은 그 밖의 글은 설정 오류로 시작을 거부한다. 왜: 잘못 쓴 값을 조용히 「한도 없음」이나 「꺼짐」으로 읽으면 owner 뜻과 다르게 돈을 쓰거나 멈추기 때문이다.
- 한도 없음이어도 바뀌지 않는 것: 장부(`paid-calls.json`)는 모든 호출을 기록하고 번호를 매긴다. `AWBS_AGENT_MAX_EFFORT` 상한, 하위 Agent 차단, 서버의 사용량 정책(남은 사용량이 0%면 대기 등)도 그대로다.
- `AWBS_AGENT_MAX_EFFORT`: 기본 **high**, low·medium·high만 허용한다. 상한을 넘는 등급은 실행하지 않는다.

## 구독 사용량 소진 대기(owner 2026-12-01)

「한도 없음」은 무조건 계속 부른다는 뜻이 아니다. Claude·Codex 구독 사용량을 다 쓰면 다음 갱신까지 그 Agent는 일을 못 한다. 그래서 Runner와 서버는 실패 대신 「갱신 대기」로 다룬다.

- **알아내는 법**(`src/cli/usage-limit.ts`)
  - Claude: `rate_limit_event`의 남은 사용량이 0%(`status: rejected`)이거나, 실패 결과 글이 한도 문구(예: 「Claude AI usage limit reached|<초>」, 「You've hit your limit」)다. 갱신 시각은 `resetsAt`(또는 옛 글의 `|<초>`)이다.
  - Codex: `exec --json`은 남은 사용량을 주지 않는다. `error`·`turn.failed`의 「You've hit your usage limit」로만 안다(공식 저장소 codex-rs `UsageLimitReachedError`). 갱신 시각은 모름이다.
  - 성공한 호출은 소진으로 바꾸지 않는다. 「429 Too Many Requests」 같은 잠깐의 속도 제한도 소진이 아니다(CLI가 스스로 다시 시도한다).
- **한 일**
  - 남은 사용량 0%(아는 경우 갱신 시각)를 곧바로 서버에 보낸다(`POST /runner/usage`). 보내지 못하면 소진으로 끝내지 않고 지금처럼 실패로 둔다. 왜: 서버가 모르면 다시 넣은 일이 곧바로 배정되어 헛돈다.
  - 시도(개발·검증): 실패 대신 중단 `usage_limit`으로 보고한다. 서버가 같은 시도를 이어 할 재개 job을 넣는다. 중단은 자동 재시도·재작업 횟수에 들어가지 않는다.
  - Planning 계열: 단계 실패를 보고하지 않고 job을 `USAGE_EXHAUSTED`로 끝낸다. 형식 수정 요청도 하지 않는다. 서버가 같은 단계부터 이어 할 job을 넣는다. 이미 받은 Agent 답은 진행 기록(저장점)에서 다시 쓰므로 다시 사지 않는다.
  - 한 job 안에서 다음 Agent를 부를 때(예: Codex 다음 Claude) 그 Agent가 소진 대기 중이면 부르지 않는다(유료 호출 0).
- **다시 시작하는 때**(서버 `apps/api/src/runner/usage.ts`와 같은 규칙)
  - 갱신 시각을 알면 그 시각 + 5초(시계 흔들림 여유) 뒤.
  - 모르면 0% 보고 뒤 60분. Runner가 쓰는 `codex exec --json`에는 남은 사용량 조회가 없어(공식 App Server의 `account/rateLimits/read`는 있으나 운영 고정 CLI·전용 계정에서 검증 전이라 쓰지 않는다) 실제 일을 다시 시작해 보는 것이 확인이다. 아직 소진이면 CLI가 곧바로 한도 오류로 끝나 토큰은 거의 쓰지 않지만 유료 호출 장부에는 1회로 남는다. 5시간 창 기준 많아야 5번이다.
- 소진 대기는 그 일이 실제로 부르는 Agent만 본다(Codex 리뷰 PR #50 P2).
  - 시도: 담당 Agent만 본다. 다른 Agent의 시도는 계속한다.
  - 설계 반영(design_apply): Claude만 부르므로 Claude만 본다. Codex가 소진이어도 진행한다.
  - 초기 분석·입력 분석·Planning(CP 판단·세션·Task 재판단)·추정·분할: 두 Agent가 각자 판단하므로 한쪽만 소진이어도 기다린다.
- 이어 할 때 끝난 답을 다시 사지 않는 방법(Codex 리뷰 PR #50 P1): Planning 계열의 모든 Agent 호출은 성공하는 즉시 진행 기록에 저장한다.
  - 저장 키는 job 내용 + Agent + 질문 이름 + **Agent에게 실제로 보내는 요청 본문**(대상 Task·질문 입력 포함)이다. 재개 때만 달라지는 job ID·`jobId`·`resumeStep`·`usageResumeOf`는 키에서 뺀다.
  - 호출 순번은 키에 쓰지 않는다. 왜: 같은 job을 복구할 때 이미 보고한 앞 Task를 건너뛰면 순번이 밀려 앞 Task의 답을 다음 Task에 쓴다(Codex 재리뷰 P1-2).
  - 예: 추정에서 Codex 답 뒤 Claude가 소진이면, 이어 할 때 Codex는 다시 부르지 않고 Claude만 부른다.
- 화면: 초기 분석 진행 표시의 노란 대기 배너, 설정 → Runner · 실행 환경의 「Agent별 사용량」, 실행 화면의 실행할 수 없는 이유가 「사용량 소진 — <Agent> 갱신 대기(예상 <시각>)」를 보인다.
- Planning·계약 반영·시도·형식 수정 요청이 같은 `PaidCalls`를 쓴다. 해당 작업의 슬롯 확보와 프로세스 등록을 마친 뒤, 실제 CLI 실행 허가 직전에 `AWBS_HOME/paid-calls.json`에 순번을 동기화한다. 그 전의 슬롯 대기·준비 실패·취소는 차감하지 않는다. 허가 직전 차감 뒤의 실패·중단은 소비하며, 재시작·프로젝트 초기화로 횟수가 돌아오지 않는다. 이 파일을 지우거나 새 홈으로 한도를 우회하지 않는다.
- 이전 이름 `AWBS_AGENT_CALL_LIMIT`도 읽는다. 두 이름을 함께 쓸 때 값이 다르면 시작을 거부한다. M8 검증 동안 owner 결정은 `AWBS_CALL_LIMIT=30`, `AWBS_AGENT_MAX_EFFORT=high`였다. 실사용(2026-12-01)에서 owner는 `AWBS_CALL_LIMIT=unlimited`(한도 없음)를 골랐다. 이 개발 시험은 가짜 CLI만 쓴다.
- 하위 Agent는 끈다. 시도에 하위 Agent 정의가 켜져 있으면 실행을 거부한다. 별도 유료 세션을 장부 밖에서 만들지 않기 위해서다. 횟수는 Runner가 직접 허가한 CLI의 수이며 돈의 총액 제한이 아니다. Agent나 CI가 셸 안에서 다른 유료 CLI를 직접 실행하는 것까지 가로채지는 않는다. 검증 지시·pipeline에서 그런 실행을 허용하지 않는다.
- 한도가 소진되면 새 유료 job을 받지 않는다. 처리 중 소진되면 해당 단계 실패를 보고한다. 무료 저장소·연결 확인은 계속한다.

시작 로그와 설정 → Runner · 실행 환경의 「유료 AI 호출 한도」는 기본값에서 **「유료 호출 한도 0: AI 실행 꺼짐」**, 소진하면 **「유료 호출 한도 도달: AI 실행 꺼짐」**을 표시한다. 한도 없음이면 첫 줄이 **「AI 실행 예산 있음 · 한도 없음 · 48회 사용 · 최대 high · …」**이고 상태는 정상이다. 설정 글자 `unlimited`는 화면에 보이지 않는다. `AWBS_ATTEMPT_AUTO=1`이어도 한도 0이면 시도 수신과 하위 Agent 실행은 꺼진다. 남은 횟수·최대 Effort와 호출별 순번·시각·job·Agent·모델·Effort·결과를 같은 상태 보고로 5초마다 갱신한다. 호출 시작·종료 로그에도 남는다. 프롬프트·토큰·업무 결과 원문은 기록하지 않는다. `succeeded`·`failed`는 CLI 종료 결과이며 후속 업무 검증 성공을 뜻하지 않는다. 종료를 확인하지 못하면 `unknown`, 실행 뒤 취소는 `cancelled`로 남기고 자동 환불하지 않는다. 재부팅 전의 `unknown`을 성공이나 실패로 꾸미지 않는다.

작업 기록은 `state/queued-jobs/job.json`, Planning의 단계·전송 기록은 `state/planning/`에 둔다. 보고는 먼저 기록하고 같은 멱등 키로 보낸다. 임대를 15초마다 연장하며 만료 5초 전에 멈춘다. 같은 부팅의 재시작은 저장된 보고를 재생한다. bootId가 달라지면 옛 프로세스 종료만 `boot_changed`로 보고하고 임대 갱신·재실행을 멈춘다. 서버 만료 뒤 외부 효과가 가능한 job은 기존 `reconcile` 경로에서 실제 원격 결과를 대조한다. 부팅 변경으로 원격 쓰기 성공 여부를 추측하지 않는다. 모든 push는 서버의 외부 쓰기 권한과 현재 fence를 확인하는 기존 관문을 거친다. Agent 작업 폴더 안 git은 래퍼가 실행한다.

초기 작업 구역에 파일이 없으면 bare 저장소에서 `src/`·`contracts/`의 `.gitkeep`과, 없을 때만 `.agentwbs/pipeline.yaml` 「기본 틀」을 만드는 커밋을 만들고 시스템 배포 키로 보낸다(G L228). 기본 틀은 단계만 있고 명령은 「아직 정하지 않음」 표식(`agentwbs:undefined`)이다. 명령을 추측해 넣지 않는다. 표식이 남은 단계는 실행하지 않고 「검사 정의가 아직 없음 — 「빌드·검사 정의」 Task를 먼저 완료하세요」로 실패한다. 명령은 WBS 맨 앞 「빌드·검사 정의」 Task가 채우고 팀장이 승인한다. 이미 있는 정의는 건드리지 않는다. 계약 반영은 요청 때 확인한 코드 명세와 현재 main이 같은 경우에만 수행하며, 지정 계약 파일 외 변경이나 검증 실패는 push하지 않는다. push 응답을 잃으면 저장한 결과와 원격 main을 먼저 대조한다. 코드 추출기가 없는 병합 후 snapshot은 「대조 안 함」으로 보고한다.

「빌드·검사 정의」 Task의 개발·재작업 지시문과 기본 틀 상태의 Planning 초안 입력에는 기본 틀 원문과 같은 형식 규칙을 자동으로 넣는다. 왜: 기술 결정에 다른 파일 구조가 적혀 있어도 실행기가 실제로 읽는 형식을 알아야 한다. 최상위 키는 `version`·`stages`이고, `stages`는 `task`·`int`·`night`·`deploy`를 가진 객체다. 각 단계는 `name`·`argv`를 쓰며, `task`의 여섯 이름·순서는 고정한다. 형식이 틀리면 줄 번호·키 또는 단계·수정 이유를 알린다. 예: `14행 · definitionRef: 허용하지 않는 키입니다. 허용 키: version, stages.` 이 실패 문장은 다음 시도의 지시문에도 그대로 넣는다. 왜: Agent가 같은 오류를 반복하지 않고 원인을 고칠 수 있어야 한다.

`pnpm -C agent-runner test -- queued-app`은 가짜 HTTP·CLI로 앱 시작부터 새 10종의 수신·보고를 검사한다. `TEST_DATABASE_URL=<전용 시험 DB> pnpm -C agent-wbs test:db -- runner-app`은 실제 API·PostgreSQL·Runner 앱·브라우저와 가짜 CLI로 저장소 확인 → 연결 확인 → 등록 → 기술 확정 → WBS 초안까지 검증한다. 산출물 위치는 `AWBS_RUNNER_JOBS_EVIDENCE`(기본 `/tmp/awbs-runner-jobs-evidence`)다. 실제 유료 CLI·GitHub·운영 DB는 부르지 않는다.

```sh
pnpm -C agent-runner install --frozen-lockfile
pnpm -C agent-runner check     # typecheck + lint + test + 배포 빌드(tsconfig.build.json). 실제 Claude/Codex/GitHub를 호출하지 않는다
pnpm -C agent-runner dev       # 저장소 안 개발 HTTP·환경 토큰(.env.example 참고)
pnpm -C agent-runner start     # 엄격 검사: HTTPS·CA·파일 토큰 필요
```

실제 npm 설치는 `pnpm -C agent-runner test:cli-update:real`로 따로 검사한다. 네트워크 연결과 PATH에 있는 npm·Codex·Claude, 두 CLI의 기존 로그인이 필요하다. 공식 최신 버전을 전용 임시 prefix(패키지 설치 위치)에 설치하고, 버전·로그인 상태·도움말을 확인한 뒤 링크를 교체한다. 예를 들어 Claude의 설치 후 처리 스크립트가 막혀 실행 파일이 만들어지지 않으면 이 검사가 실패한다. 모델을 호출하지 않으며, 사용 중인 전역 실행 파일의 내용·수정 시각이 같은지도 검사한다. 임시 설치는 `~/.orca/bots/agentwbs/archive/2026-11-26/M4-05/` 아래에 만들고 끝나면 지운다.

보고는 `Outbox.enqueue()`로 먼저 `AWBS_HOME/state/runner.json`에 저장한 뒤 전송한다. Outbox(보고 대기함)는 같은 요청을 여러 번 보내도 한 번만 처리하도록 멱등 키를 유지한다. 예를 들어 서버가 보고를 처리한 직후 Runner가 강제 종료돼도, 재시작하면 같은 키로 다시 보내 서버의 중복 처리를 막는다. 네트워크·408·429·5xx 오류는 간격을 늘려 재시도한다. 서버의 대기 지시까지 포함해 최대 60초이며, 실행 중에는 뒤로 가지 않는 단조 시계로 기다린다.

전송 거부는 `state/rejected/<보고 ID>.json`에 요청·오류 코드·원인·조치 방법을 별도 보관한다. 같은 프로젝트 번호·보고 종류·오류 코드·대상이면 파일 하나에 횟수, 첫/마지막 시각, 마지막 요청의 해시를 기록한다. 이전 버전의 중복 파일도 묶음별 한 번만 원문을 써서 합친 뒤 사본을 지운다. 메모리에는 작은 색인만 두며 `outbox.rejected`는 이 목록을 돌려준다. 보관 중인 원문이 필요하면 `state.readRejection(id)`를 비동기로 호출한다. 거부된 세션·수신 확인 보고는 이후 보고를 막지 않는다. 같은 시도의 앞 보고가 거부되면 그 시도의 뒤 보고만 막는다. 실행 계층은 `onRejected(entry)`로 즉시 통지받고, 재시작 때 `rejectedFor(attemptId)`를 조회해 `LEASE_LOST`(다른 실행자가 작업을 가져간 상태)인 작업을 멈춰야 한다.

정리 결과가 거부되면 다음 명령 조회를 바탕으로 다시 정리하되, 명령마다 1분·2분·4분 순으로 최대 30분까지 기다린다. 대기는 재시작 뒤에도 유지하고, 연속 5회 거부되면 내부 위험 알림을 남긴다. 다른 명령은 자기 대기 시간에 따라 독립적으로 처리한다.

원문은 **500건·합계 20 MiB·30일**을 넘기지 않는다. 1건은 64 KiB까지이며, 큰 필드는 앞 4 KiB와 해시·원래 길이로 남긴다. 한도를 넘으면 오래된 기록부터 `summary.json`에 건수·원인·프로젝트 번호·바이트·마지막 10건의 대조 키를 합친다. 요약을 디스크에 먼저 동기화한 뒤 원문을 지운다. 현재 시도를 막는 기록과 최근 24시간 기록을 우선 남기지만, 원문 한도를 넘으면 이들도 요약하고 시도 차단 근거는 작은 메타데이터로 유지한다. 고정 보관 시도가 200건을 넘으면 위험으로 알리며 차단 근거를 임의로 버리지 않는다. 지난 프로젝트 번호의 원문은 새 번호 확정 7일 뒤 요약한다. 종류별 요약 키는 최대 1,000개이고 넘으면 「기타」로 합친다.

깨진 거부 기록은 `state/rejected/corrupt/`로 격리하고 시작을 계속한다. 격리 원문도 같은 개수·크기·기간 한도에 포함하며, 넘으면 읽지 못한 건수와 바이트만 남긴다. 핵심 상태인 `runner.json` 손상은 계속 시작을 거부한다. `state.rejectionStatus`와 `state.rejectionAlerts`에서 원문·요약·고정 보관·격리·위험 상태를 조회한다. `readinessWarnings`와 Runner 로그에도 설명을 제공하지만 서버로 보내는 새 readiness 키는 추가하지 않는다. 보관 한도는 `State.open(home, {rejectionLimits: {...}})`에서 지정할 수 있다.

시도 이벤트 키는 `att:<attemptId>:<event>:<at>`, 일반 보고는 `<kind>:<runnerId>:<uuid>` 형식이다. 시각과 이벤트가 같은 요청을 중복해서 쌓으면 기존 항목을 돌려주고, 같은 키의 본문이 다르면 거부한다. 호출자는 요청의 선택 항목 `idempotencyKey`로 야간 점검의 `night:2026-11-26` 같은 계약 키를 지정할 수 있다. 증거 파일은 종류·내용 해시를 이벤트 이름에 포함해 같은 시각의 서로 다른 파일을 구분한다.

증거 바이트는 `state/evidence/`의 별도 파일에 저장한다. 파일 하나는 50 MiB(약 52 MB)까지 허용하고, 실제 크기와 보고 크기를 비교한다. 전송 성공·거부·초기화로 더 이상 필요 없는 바이트는 지우고, 거부된 파일의 해시·크기·원인은 남긴다. 이전 버전의 인라인 증거와 거부 기록도 시작할 때 옮긴다.

epoch(프로젝트 초기화 번호)가 바뀌면 이전 보고와 수신함을 비우고 새 일을 멈춘다. `Runner`의 `cleanup` 함수에 실제 정리 구현을 연결해야 하며, 연결되지 않았으면 정리 대기 상태를 유지한다. 정리 결과를 서버가 확인한 뒤에만 새 번호를 저장한다. 메시지는 디스크 수신함에 보관하며, 실행 계층이 지시를 실제로 전달한 다음 `ackMessage()`를 호출한다. 예를 들어 다음 실행에 넣어야 하는 지시는 조회만 했다는 이유로 수신 확인을 보내지 않는다.

`AWBS_HOME` 폴더 하나는 Runner 프로세스 하나만 사용한다. Linux·WSL의 `flock`(운영체제 파일 잠금 도구)이 두 번째 실행을 거부하고, 강제 종료 시 잠금을 자동으로 해제한다. 별도로 `State.open()`을 쓰는 호출자는 `finally`에서 `await state.close()`로 잠금을 해제해야 한다. 잠금을 얻은 뒤 남은 임시 파일을 정리하고, 기존 상태 폴더도 권한 0700으로 제한한다. 상태가 변하지 않았으면 파일을 다시 쓰지 않는다. 파일 저장은 임시 파일 기록·디스크 동기화·이름 교체·디렉토리 동기화 순서이고, 동기화가 끝난 뒤에만 메모리를 갱신한다. 토큰은 상태 파일에 저장하지 않는다.

테스트 임시 경로는 `AWBS_TEST_TMP`로 정할 수 있으며, 지정하지 않으면 운영체제의 임시 폴더를 쓴다. 특정 사용자 계정의 폴더가 없어도 테스트를 실행할 수 있다.
