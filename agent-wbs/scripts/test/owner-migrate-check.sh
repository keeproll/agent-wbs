#!/usr/bin/env bash
# owner 이행 명령서(T-21, 설계 6.1) 미리 실행 시험. sudo 없이 돈다. 명령서의 칸을 같은 순서로, 이름·폴더만 시험용으로 바꿔 실행한다.
#   IMAGE_TAG=<지금 판으로 만든 시험 이미지 꼬리표> bash agent-wbs/scripts/test/owner-migrate-check.sh
#   선택: OLD_REF=827b06c(옛 http 판 커밋) OLD_IMAGE_TAG=827b06c RT_NAME=awbs-int PORT=25471 OLD_PORT=25470 WORK=<작업 폴더>
#
# 흐름(명령서 칸 번호): 옛 http 판 기동·표식(0) → 옛 compose 사본(1) → 이행 전 백업(2) → 옛 판 down, 볼륨 남김(3) → install.sh --only=server(4)
#   → systemctl start(5) → https /health/db·표식 그대로·PIN 로그인(6) → install.sh --only=runner, 토큰 자동 등록(7) → Runner 시작(8) → heartbeat-check(9)
#   → 되돌리기 리허설(R): 새 서비스 멈춤 → 새 상태 백업 → 볼륨 지움 → 이행 전 백업을 옛 판으로 복원 → 옛 http 판 기동·표식
#
# 시험이라 바꾼 것(명령서와 다른 점):
#   - root 소유 파일을 만들 수 없어 시험 모드(AWBS_TEST_OWNER 등)로 설치하고, postgres 키는 시험 compose 사본에서만 999 소유 사본으로 읽는다
#     (fixtures/patch-compose-nonroot.py). systemctl은 가짜(fixtures/fake-bin/systemctl, agent-wbs.service 동작은 실제 bin/agent-wbs).
#   - Runner 시스템 서비스 대신, 설치된 서비스 파일의 [Service] 줄(User·Group 제외)을 그대로 사용자 transient 유닛으로 띄운다(진짜 systemd·LoadCredential).
#   - 이미지는 미리 만든 것(--image-tag)을 쓰고, node·pnpm은 미리 받아 둔 공식 파일(--node-tarball 등)을 쓴다. PIN은 입력 대신 파일(--login-pin-file).
#   - Agent 계정 전체 점검은 가짜(실제 점검은 sudo 비밀번호를 묻는다). 실제 sudo는 한 번도 부르지 않는다:
#     · 설치기의 래퍼 check는 PATH의 sudo를 부르므로 가짜 sudo($S/bin/sudo)가 「ok」만 답한다(다른 호출은 거부·기록).
#     · Runner는 Agent 격리에 절대 경로 /usr/bin/sudo를 쓴다(src/cli/dedicated-user.ts). 그래서 시험 Runner 유닛에서만
#       AWBS_AGENT_USER 줄을 빼 격리 계층을 끈다(sudo 호출 0). heartbeat·토큰 파일·CA 고정은 그대로 시험한다.
#       운영 코드에 sudo 경로를 바꾸는 설정은 두지 않는다(바꿀 수 있으면 그 자체가 우회로가 된다).
#     · 끝에 이 실행 동안의 실제 sudo 기록(journalctl _COMM=sudo, awbs-agent-exec)이 0건인지 본다.
#       같은 PC의 다른 작업이 그 사이 같은 래퍼를 sudo로 부르면 이 칸이 실패할 수 있다(그때는 시각을 대조한다).
# 쓰지 않는 것: awbs-prod 이름, ~/.agentwbs, /home/keeproll/awbs-tls, 실제 /opt·/etc·시스템 유닛, sudo, docker volume prune, 유료 CLI.
# 끝나면 그 구성만 compose down -v 로 지우고 transient 유닛을 멈춘다. 작업 폴더(기록)는 남긴다(비밀 값은 기록에 넣지 않는다).
set -euo pipefail
umask 077
export LC_ALL=C AWBS_CALL_LIMIT=0

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
src_repo="$(cd "$here/../../.." && pwd)"
: "${IMAGE_TAG:?IMAGE_TAG=<시험 이미지 꼬리표>}"
OLD_REF="${OLD_REF:-827b06c}" OLD_IMAGE_TAG="${OLD_IMAGE_TAG:-827b06c}"
RT_NAME="${RT_NAME:-awbs-int}"
stack="$RT_NAME-mig" unit="$RT_NAME-mig-runner"
PORT="${PORT:-25471}" OLD_PORT="${OLD_PORT:-25470}"
S="${WORK:-$(mktemp -d "${TMPDIR:-/tmp}/$RT_NAME-mig-XXXXXX")}"
prefix="$S/prefix" P="$S/prefix/agent-wbs" R="$S/prefix/agent-runner"
cache="${AWBS_TEST_NODE_CACHE:-${TMPDIR:-/tmp}/awbs-w3-node-cache}"
result="$S/result.txt"
mkdir -p "$S" && : > "$result"
passes=0 fails=0
log() { printf '[mig %s] %s\n' "$(date -u +%H:%M:%SZ)" "$*" | tee -a "$result" >&2; }
pass() { passes=$((passes + 1)); log "PASS $*"; }
bad() { fails=$((fails + 1)); log "FAIL $*"; }
check() { local what="$1"; shift; if "$@"; then pass "$what"; else bad "$what"; fi; }
step() { log "== $*"; }

for i in "awbs-app:$IMAGE_TAG" "awbs-web:$IMAGE_TAG" "awbs-app:$OLD_IMAGE_TAG" "awbs-web:$OLD_IMAGE_TAG"; do
  docker image inspect "$i" >/dev/null 2>&1 || { echo "이미지 없음: $i" >&2; exit 2; }
done
for f in SHASUMS256.txt node-v26.13.0-linux-x64.tar.xz pnpm-12.16.1.tgz; do [[ -s "$cache/$f" ]] || { echo "node·pnpm 공식 파일 없음: $cache/$f (runner-installer.test.ts가 받아 둔다)" >&2; exit 2; }; done
for v in "$stack-pgdata" "$stack-data"; do docker volume inspect "$v" >/dev/null 2>&1 && { echo "이전 시험 볼륨이 남아 있습니다: $v" >&2; exit 2; }; done
/usr/bin/systemctl --user is-active --quiet "$unit" && { echo "이전 시험 유닛이 켜져 있습니다: $unit" >&2; exit 2; }

# ---------- 준비: 시험 저장소(지금 커밋), 가짜 systemctl, 시험 인증서, 옛 운영 폴더 ----------
repo="$S/repo"; mkdir -p "$repo"
git -C "$src_repo" archive HEAD | tar -x -C "$repo"
python3 "$src_repo/agent-wbs/scripts/test/fixtures/patch-compose-nonroot.py" "$repo/agent-wbs/deploy/compose.prod.yaml" >&2
gitc() { git -C "$repo" -c user.name=mig -c user.email=mig@test "$@"; }
gitc init -q && gitc add -A && gitc commit -qm "release $(git -C "$src_repo" rev-parse --short HEAD) (test copy)"
mkdir -p "$S/bin" "$S/state/systemd" "$S/home"
cp "$src_repo/agent-wbs/scripts/test/fixtures/fake-bin/systemctl" "$S/bin/systemctl"
certs="$S/awbs-tls"; OUT="$certs" bash "$src_repo/agent-wbs/scripts/test/fixtures/make-test-certs.sh" >/dev/null
# 가짜 sudo: 설치기 래퍼 check(-n -u awbs-agent -- <래퍼> check)만 ok. 나머지는 실행하지 않고 거부한다. 모든 호출을 기록한다.
cat > "$S/bin/sudo" <<'SUDO'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "${FAKE_STATE:?}/sudo-calls"
if [[ "$1 $2 $3 $4" == "-n -u awbs-agent --" && "${*: -1}" == check ]]; then echo ok; exit 0; fi
echo "가짜 sudo: 시험에서는 실제 sudo를 쓰지 않습니다($1 …)" >&2; exit 1
SUDO
chmod 0755 "$S/bin/sudo"
sudo_since="$(date '+%Y-%m-%d %H:%M:%S')"
cat > "$S/fake-agent-check.sh" <<'EOF'
#!/usr/bin/env bash
echo "PASS  Agent 계정 awbs-agent 있음(시험용 가짜 전체 점검)"; echo; echo "결과: FAIL 0개"
EOF
chmod 0755 "$S/fake-agent-check.sh"
export PATH="$S/bin:$PATH" FAKE_STATE="$S/state" FAKE_SYSTEMCTL_EXEC=1 FAKE_AWBS_BIN="$P/bin/agent-wbs"
export AWBS_TEST_OWNER="$(id -un)" AWBS_TEST_SECRET_GROUP="$(id -gn)" AWBS_TEST_SYSTEMD_DIR="$S/state/systemd"
export AWBS_TEST_RUNNER_HOME="$S/home" AWBS_TEST_BIN="$S/bin" AWBS_TEST_AGENT_CHECK="$S/fake-agent-check.sh"

oldprod="$S/oldprod"; oldcompose="$S/old/compose.prod.yaml"; mkdir -p "$S/old"
git -C "$src_repo" show "$OLD_REF:agent-wbs/deploy/compose.prod.yaml" > "$oldcompose"
git -C "$src_repo" show "$OLD_REF:agent-wbs/deploy/prod-init.sh" > "$S/old/prod-init.sh"
git -C "$src_repo" show "$OLD_REF:agent-wbs/deploy/set-image.sh" > "$S/old/set-image.sh"
AWBS_PROD_HOME="$oldprod" bash "$S/old/prod-init.sh" >/dev/null
AWBS_PROD_HOME="$oldprod" bash "$S/old/set-image.sh" "$OLD_IMAGE_TAG" >/dev/null
old_dc() { AWBS_STACK="$stack" AWBS_WEB_PORT="$OLD_PORT" AWBS_PROD_HOME="$oldprod" docker compose -p "$stack" -f "$oldcompose" --env-file "$oldprod/deploy.env" "$@"; }
# 명령서 1칸: 옛 compose·deploy.env 사본(awbs-migrate/old). 2칸 이후는 운영이 띄울 때 쓴 파일이 아니라 이 사본으로 백업·down·복원·다시 켜기를 한다.
mig="$S/awbs-migrate"; migold="$mig/old/compose.prod.yaml"
mig_dc() { AWBS_STACK="$stack" AWBS_WEB_PORT="$OLD_PORT" AWBS_PROD_HOME="$oldprod" docker compose -p "$stack" -f "$migold" --env-file "$oldprod/deploy.env" "$@"; }
project_count() { docker ps -aq --filter "label=com.docker.compose.project=$stack" | wc -l; }
psql_owner() { docker exec "$stack-postgres" psql -X -tA -U awbs_owner -d awbs -c "$1" 2>/dev/null; }

cleanup() {
  set +e
  /usr/bin/systemctl --user stop "$unit" >/dev/null 2>&1; /usr/bin/systemctl --user reset-failed "$unit" >/dev/null 2>&1
  if [[ -r "$P/current/deploy/compose.prod.yaml" && -r "$P/etc/agent-wbs.env" ]]; then
    docker compose -p "$stack" -f "$P/current/deploy/compose.prod.yaml" --env-file "$P/etc/agent-wbs.env" down -v --remove-orphans >/dev/null 2>&1
  fi
  old_dc down -v --remove-orphans >/dev/null 2>&1
  docker ps -aq --filter "label=com.docker.compose.project=$stack" | xargs -r docker rm -f -v >/dev/null 2>&1
  docker volume rm "$stack-pgdata" "$stack-data" >/dev/null 2>&1
  log "정리: $stack 구성·볼륨, 유닛 $unit 지움. 남은 컨테이너 $(project_count)개, 남은 볼륨 $(docker volume ls -q --filter "name=^$stack-" | wc -l)개"
  log "합계: PASS $passes, FAIL $fails (기록 $result)"
}
trap cleanup EXIT

# ---------- 0. 지금 운영의 모습: 옛 http 판(옛 compose + 옛 이미지 + ~/.agentwbs/prod 같은 폴더) ----------
step "0. 옛 http 판 기동($stack, http://127.0.0.1:$OLD_PORT, 이미지 $OLD_IMAGE_TAG)"
old_dc up -d --wait >&2
marker="mig-$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')"
psql_owner "create table public.mig_marker(v text); insert into public.mig_marker values ('$marker')" >/dev/null
data_marker="$(old_dc exec -T worker sh -c 'umask 077; d=/home/node/.agentwbs/wbs/mig; mkdir -p "$d"; head -c 4096 /dev/urandom > "$d/m.bin"; sha256sum "$d/m.bin" | cut -d" " -f1')"
check "옛 판 http health" curl -fsS -o /dev/null "http://127.0.0.1:$OLD_PORT/health/db"
mkdir -p "$mig/old" && cp "$oldcompose" "$migold" && cp "$oldprod/deploy.env" "$mig/old/deploy.env"

# ---------- 2. 이행 전 백업(새 backup.sh + 옛 compose + 옛 폴더) ----------
step "2. 이행 전 백업"
premig="$S/premig-backups"
if AWBS_STACK="$stack" AWBS_COMPOSE_FILE="$migold" AWBS_PROD_HOME="$oldprod" AWBS_BACKUP_DIR="$premig" \
    bash "$repo/agent-wbs/deploy/backup.sh" > "$S/2-backup.log" 2>&1; then pass "이행 전 백업 성공"; else bad "이행 전 백업 실패($S/2-backup.log)"; fi
bdir="$(find "$premig" -mindepth 1 -maxdepth 1 -type d | sort | tail -n1)"
check "백업 manifest에 옛 이미지 꼬리표" grep -q "^image_tag=$OLD_IMAGE_TAG$" "$bdir/manifest.txt"
check "백업 뒤 옛 판 api·worker 다시 켜짐" bash -c '[[ $(docker ps -q --filter "name=^$1-(api|worker)$" | wc -l) == 2 ]]' _ "$stack"

# ---------- 3. 옛 판 down(-v 없음) ----------
step "3. 옛 판 down(볼륨 남김)"
mig_dc down >&2
check "down 뒤 컨테이너 0" test "$(project_count)" == 0
check "down 뒤 볼륨 남음" docker volume inspect "$stack-pgdata" "$stack-data" >/dev/null
check "옛 http 포트 닫힘" bash -c '! curl -fsS -o /dev/null --max-time 3 "http://127.0.0.1:$1/health/db"' _ "$OLD_PORT"

# ---------- 4. install.sh(서버 + Runner) ----------
step "4. install.sh --prefix(시험 prefix)"
pinfile="$S/login-pin.input"
python3 - "$pinfile" <<'EOF'
import secrets, sys
def strong(p):
    if len(set(p)) == 1 or p == p[:2] * 3 or p == p[:3] * 2: return False
    if p in "012345678901234" or p in "987654321098765": return False
    return p not in {"121212", "112233", "123123", "123321", "654321"}
while True:
    p = "".join(secrets.choice("0123456789") for _ in range(6))
    if strong(p): break
open(sys.argv[1], "w").write(p + "\n")
EOF
chmod 0600 "$pinfile"
pin_args=(); grep -q login_pin "$repo/agent-wbs/deploy/compose.prod.yaml" && pin_args=(--login-pin-file="$pinfile")
inst_server() {
  bash "$repo/install.sh" --prefix="$prefix" --only=server --tls-from="$certs" --import-secrets="$oldprod" --stack="$stack" --web-port="$PORT" \
    --image-tag="$IMAGE_TAG" "${pin_args[@]}" "$@"
}
inst_runner() {
  bash "$repo/install.sh" --prefix="$prefix" --only=runner --web-port="$PORT" \
    --node-tarball="$cache/node-v26.13.0-linux-x64.tar.xz" --node-shasums="$cache/SHASUMS256.txt" --pnpm-tarball="$cache/pnpm-12.16.1.tgz" "$@"
}
rc=0; inst_server > "$S/4-install.log" 2>&1 || rc=$?
check "install.sh --only=server 성공(종료 0)" test "$rc" == 0
check "옛 비밀 복사(secret-key 내용 같음, 원본 그대로)" cmp -s "$oldprod/secrets/secret-key" "$P/etc/secrets/secret-key"
check "서버 서비스 파일 설치" test -s "$S/state/systemd/agent-wbs.service"
check "share/ca.crt = 인증서 폴더 ca.crt" cmp -s "$certs/ca.crt" "$P/share/ca.crt"
check "설치 출력에 PIN·비밀 값 없음" bash -c '! grep -qF "$(head -c 6 "$1")" "$2" && ! grep -qF "$(cat "$3")" "$2"' _ "$pinfile" "$S/4-install.log" "$oldprod/secrets/secret-key"
check "설치 출력 끝: 시작 명령 안내" grep -q "시작: sudo systemctl start agent-wbs.service" "$S/4-install.log"
rc=0; inst_server > "$S/4-install-2.log" 2>&1 || rc=$?
check "같은 명령 두 번째: 종료 0·바뀐 것 0" bash -c '[[ "$2" == 0 ]] && grep -q "바뀐 것 0 개" "$1"' _ "$S/4-install-2.log" "$rc"

# ---------- 5. systemctl start agent-wbs.service ----------
step "5. systemctl start agent-wbs.service"
rc=0; systemctl start agent-wbs.service > "$S/5-start.log" 2>&1 || rc=$?
check "서버 시작 종료 0" test "$rc" == 0

# ---------- 6. https 확인·데이터 그대로·PIN 로그인 ----------
step "6. https://127.0.0.1:$PORT 확인"
check "curl --cacert share/ca.crt /health/db" curl -fsS -o /dev/null --cacert "$P/share/ca.crt" "https://127.0.0.1:$PORT/health/db"
check "평문 http 거부" bash -c '! curl -fsS -o /dev/null --max-time 3 "http://127.0.0.1:$1/health/db"' _ "$PORT"
check "DB 표식 그대로" test "$(psql_owner 'select v from public.mig_marker')" == "$marker"
check "데이터 파일 표식 그대로" test "$(docker exec "$stack-worker" sha256sum /home/node/.agentwbs/wbs/mig/m.bin 2>/dev/null | cut -d' ' -f1)" == "$data_marker"
check "postgres TLS 연결(ssl=true)" test "$(psql_owner "select count(*) from pg_stat_ssl s join pg_stat_activity a using(pid) where a.usename='awbs_app_login' and not s.ssl")" == 0
if ((${#pin_args[@]})); then
  # PIN 값은 화면·기록에 넣지 않는다. 요청 본문을 파일로 만들어 curl이 읽게 한다.
  python3 -c 'import json,sys; open(sys.argv[2],"w").write(json.dumps({"method":"pin","pin":open(sys.argv[1]).read().strip()}))' "$pinfile" "$S/pin-body.json"
  code="$(curl -sS -o /dev/null -D "$S/6-login.headers" -w '%{http_code}' --cacert "$P/share/ca.crt" -H "Origin: https://127.0.0.1:$PORT" \
    -H 'content-type: application/json' --data @"$S/pin-body.json" "https://127.0.0.1:$PORT/api/auth/session")"
  rm -f "$S/pin-body.json"
  check "PIN 로그인 성공(2xx, $code)" bash -c '[[ "$1" =~ ^2 ]]' _ "$code"
  check "세션 쿠키 __Host-·Secure" grep -qiE '^set-cookie: __Host-[^;]*;.*Secure' "$S/6-login.headers"
  sed -i -E 's/^(set-cookie: [^=]*=)[^;]*/\1<가림>/I' "$S/6-login.headers"
else
  log "   (이 판의 compose에는 login_pin이 없어 PIN 로그인 칸은 건너뜀)"
fi

# ---------- 7. Runner 설치(서버가 켜져 있어 토큰 등록까지) ----------
step "7. install.sh --only=runner"
rc=0; inst_runner > "$S/7-runner-install.log" 2>&1 || rc=$?
check "install.sh --only=runner 성공(종료 0)" test "$rc" == 0
check "Runner 서비스 파일 설치" test -s "$S/state/systemd/agent-wbs-runner.service"
check "runner.env AWBS_URL https 포트" grep -qx "AWBS_URL=https://127.0.0.1:$PORT" "$R/etc/runner.env"
check "Runner CA = share/ca.crt" cmp -s "$P/share/ca.crt" "$R/etc/ca.crt"
check "토큰 등록됨(토큰 파일 0600)" test "$(stat -c %a "$R/etc/secrets/runner-token" 2>/dev/null)" == 600
check "Runner 설치 출력에 토큰 값 없음" bash -c '! grep -qF "$(cat "$1")" "$2"' _ "$R/etc/secrets/runner-token" "$S/7-runner-install.log"
rc=0; inst_runner > "$S/7-runner-install-2.log" 2>&1 || rc=$?
check "Runner 같은 명령 두 번째: 종료 0·바뀐 것 0" bash -c '[[ "$2" == 0 ]] && grep -q "바뀐 것 0 개" "$1"' _ "$S/7-runner-install-2.log" "$rc"
rc=0; "$P/bin/agent-wbs" runner-enroll > "$S/7-enroll-again.log" 2>&1 || rc=$?
check "runner-enroll 다시: 토큰 있으면 그대로(종료 0)" test "$rc" == 0

# ---------- 8. Runner 시작(설치된 서비스 파일의 [Service] 줄 그대로, User·Group만 뺌) ----------
step "8. Runner 시작(사용자 transient 유닛 $unit)"
props=()
while IFS= read -r line; do
  case "$line" in
    ''|'#'*|'['*|User=*|Group=*|Type=*|ExecStart=*|Environment=AWBS_AGENT_USER=*) ;;
    *) props+=(-p "$line") ;;
  esac
done < <(sed -n '/^\[Service\]/,/^\[/p' "$S/state/systemd/agent-wbs-runner.service")
exec_start="$(sed -n 's/^ExecStart=//p' "$S/state/systemd/agent-wbs-runner.service")"
# ExecStartPre(preflight)는 시험 모드 표식이 있어야 옛 사용자 서비스 확인을 가짜 systemctl로 한다(실제 사용자 systemd를 건드리지 않게).
rc=0; /usr/bin/systemd-run --user --unit="$unit" "${props[@]}" \
  --setenv=AWBS_TEST_OWNER="$AWBS_TEST_OWNER" --setenv=AWBS_TEST_BIN="$S/bin" --setenv=FAKE_STATE="$S/state" --setenv=AWBS_TEST_SYSTEMD_DIR="$S/state/systemd" \
  $exec_start > "$S/8-start.log" 2>&1 || rc=$?
check "Runner 유닛 시작(종료 0)" test "$rc" == 0
sleep 3
check "Runner 유닛 active" /usr/bin/systemctl --user is-active --quiet "$unit"
# heartbeat-check가 읽는 서비스 상태를 실제 유닛 값으로 가짜 systemctl에 넘긴다.
/usr/bin/systemctl --user show -p ActiveEnterTimestampMonotonic --value "$unit" > "$S/state/show-agent-wbs-runner.service-ActiveEnterTimestampMonotonic"
touch "$S/state/active/agent-wbs-runner.service"

# ---------- 9. 첫 heartbeat ----------
step "9. agent-wbs-runner heartbeat-check"
rc=0; "$R/bin/agent-wbs-runner" heartbeat-check --wait=150 > "$S/9-heartbeat.log" 2>&1 || rc=$?
sed 's/^/   /' "$S/9-heartbeat.log" | tee -a "$result" >&2
check "heartbeat-check 통과(종료 0, 「heartbeat 확인」)" bash -c '[[ "$2" == 0 ]] && grep -q "heartbeat 확인:" "$1"' _ "$S/9-heartbeat.log" "$rc"
journalctl --user -u "$unit" --no-pager -o cat > "$S/8-runner-journal.log" 2>&1 || true
check "Runner 로그에 설정 오류 없음" bash -c '! grep -q "설정 오류" "$1"' _ "$S/8-runner-journal.log"
check "Runner 유닛에 AWBS_AGENT_USER 없음(시험 전용, 실제 sudo 없음)" bash -c '! /usr/bin/systemctl --user show -p Environment --value "$1" | grep -q AWBS_AGENT_USER' _ "$unit"
check "Runner 로그에 토큰 값 없음" bash -c '! grep -qF "$(cat "$1")" "$2"' _ "$R/etc/secrets/runner-token" "$S/8-runner-journal.log"

# ---------- R. 되돌리기 리허설(7일 안) ----------
step "R. 되돌리기: Runner 멈춤 → 서버 멈춤 → 새 상태 백업 → 볼륨 지움 → 이행 전 백업 복원(옛 판) → 옛 http 판 기동"
/usr/bin/systemctl --user stop "$unit"; rm -f "$S/state/active/agent-wbs-runner.service"
check "Runner 멈춤" bash -c '! /usr/bin/systemctl --user is-active --quiet "$1"' _ "$unit"
"$P/bin/agent-wbs" backup > "$S/R-backup-new.log" 2>&1 && pass "새 상태 백업(var/backups)" || bad "새 상태 백업 실패($S/R-backup-new.log)"
rc=0; systemctl stop agent-wbs.service > "$S/R-stop.log" 2>&1 || rc=$?
check "서버 stop 종료 0·컨테이너 0" bash -c '[[ "$1" == 0 && "$2" == 0 ]]' _ "$rc" "$(project_count)"
docker volume rm "$stack-pgdata" "$stack-data" >/dev/null
rc=0; AWBS_STACK="$stack" AWBS_COMPOSE_FILE="$migold" AWBS_PROD_HOME="$oldprod" AWBS_WEB_PORT="$OLD_PORT" \
  bash "$repo/agent-wbs/deploy/restore.sh" "$bdir" > "$S/R-restore.log" 2>&1 || rc=$?
check "이행 전 백업 복원(옛 이미지 ID 대조 포함) 종료 0" test "$rc" == 0
mig_dc up -d --wait >&2
check "옛 http 판 health" curl -fsS -o /dev/null "http://127.0.0.1:$OLD_PORT/health/db"
check "되돌린 DB 표식 그대로" test "$(psql_owner 'select v from public.mig_marker')" == "$marker"
check "되돌린 데이터 파일 표식 그대로" test "$(docker exec "$stack-worker" sha256sum /home/node/.agentwbs/wbs/mig/m.bin 2>/dev/null | cut -d' ' -f1)" == "$data_marker"
check "되돌린 뒤 이미지 = 옛 꼬리표" test "$(docker inspect -f '{{.Config.Image}}' "$stack-api")" == "awbs-app:$OLD_IMAGE_TAG"
check "가짜 sudo 호출은 래퍼 check뿐" bash -c '[[ -s "$1" ]] && ! grep -qv -- "^-n -u awbs-agent -- .* check$" "$1"' _ "$S/state/sudo-calls"
check "이 실행 동안 실제 sudo(awbs-agent-exec) 기록 0건" bash -c '[[ $(journalctl _COMM=sudo --since "$1" --no-pager -o cat 2>/dev/null | grep -c awbs-agent-exec) == 0 ]]' _ "$sudo_since"
check "새 https 포트 닫힘" bash -c '! curl -fsS -o /dev/null --max-time 3 --cacert "$2" "https://127.0.0.1:$1/health/db"' _ "$PORT" "$P/share/ca.crt"
((fails == 0))
