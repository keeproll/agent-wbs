#!/usr/bin/env bash
# owner 이행 명령서(owner-migrate.md)의 칸을 「글자 그대로」 꺼내 시험 이름으로만 바꿔 실행한다. 성공과 일부러 넣은 실패를 함께 본다.
#   bash agent-wbs/scripts/test/owner-runbook-blocks-check.sh <owner-migrate.md>
#   선택: OLD_REF=827b06c OLD_IMAGE_TAG=827b06c RT_NAME=awbs-int-rb OLD_PORT=25472 WORK=<작업 폴더>
#
# 바꾸는 것(이것 말고는 칸의 글자를 바꾸지 않는다):
#   awbs-prod → <RT_NAME>, /home/keeproll/awbs-migrate → 임시 폴더, /home/keeproll/.agentwbs/prod → 옛 판 prod-init으로 만든 임시 폴더,
#   /home/keeproll/projects/agent-wbs → 「옛 체크아웃」(OLD_CHECKOUT_REF, 기본 e14b8a8로 만든 임시 git worktree. 옛 http 판을 여기의 compose로 띄운다 — 운영과 같음),
#   /home/keeproll/awbs-release-<판> → 임시 폴더(1칸이 그 옛 체크아웃에서 git worktree add로 진짜로 만든다),
#   /home/keeproll/awbs-tls → 시험 인증서, 127.0.0.1:5173 → 127.0.0.1:<OLD_PORT>, clip.exe → 가짜(받은 내용을 0600 파일로),
#   「sudo 」 → 없음(systemctl은 가짜 fixtures/fake-bin/systemctl, 시스템 유닛·실제 sudo를 쓰지 않는다).
# 바꾼 뒤 awbs-prod·/home/keeproll/·/opt/·/mnt/c·sudo가 하나라도 남으면 실행하지 않고 멈춘다.
# 칸은 HOME=<작업 폴더>/home 으로 실행한다. 칸 안의 기본 경로(${HOME}/.agentwbs/prod 등)가 실제 홈의 비밀을 가리키지 않게 하려는 것이다.
# 쓰지 않는 것: awbs-prod, ~/.agentwbs, /home/keeproll/awbs-tls, 실제 /opt·/etc·시스템 유닛, sudo, docker volume prune, 유료 CLI.
# 1칸의 이미지 빌드는 가짜 docker build(아무 이미지도 만들지 않음)로 대신한다. 운영이 쓸 꼬리표(awbs-app:<판>)를 시험이 만들지 않게 하려는 것이다.
# 1칸의 git fetch origin main은 실제로 원격을 받는다(공유 저장소의 원격 추적 정보만 바뀜).
# 끝나면 그 구성만 compose down -v 로 지우고, 만든 git worktree 두 개를 지운다.
set -euo pipefail
umask 077
export LC_ALL=C AWBS_CALL_LIMIT=0

runbook="${1:?사용법: owner-runbook-blocks-check.sh <owner-migrate.md>}"
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
src_repo="$(cd "$here/../../.." && pwd)"
OLD_REF="${OLD_REF:-827b06c}" OLD_IMAGE_TAG="${OLD_IMAGE_TAG:-827b06c}"
RT_NAME="${RT_NAME:-awbs-int-rb}" OLD_PORT="${OLD_PORT:-25472}" OLD_CHECKOUT_REF="${OLD_CHECKOUT_REF:-e14b8a8}"
stack="$RT_NAME"
S="${WORK:-$(mktemp -d "${TMPDIR:-/tmp}/$RT_NAME-XXXXXX")}"
result="$S/result.txt"; : > "$result"
passes=0 fails=0
log() { printf '[rb %s] %s\n' "$(date -u +%H:%M:%SZ)" "$*" | tee -a "$result" >&2; }
pass() { passes=$((passes + 1)); log "PASS $*"; }
bad() { fails=$((fails + 1)); log "FAIL $*"; }
check() { local what="$1"; shift; if "$@"; then pass "$what"; else bad "$what"; fi; }

for i in "awbs-app:$OLD_IMAGE_TAG" "awbs-web:$OLD_IMAGE_TAG"; do docker image inspect "$i" >/dev/null 2>&1 || { echo "이미지 없음: $i" >&2; exit 2; }; done
for v in "$stack-pgdata" "$stack-data"; do docker volume inspect "$v" >/dev/null 2>&1 && { echo "이전 시험 볼륨이 남아 있습니다: $v" >&2; exit 2; }; done

# ---------- 준비: 옛 판 폴더·가짜 명령·시험 인증서 ----------
oldprod="$S/oldprod" mig="$S/awbs-migrate" certs="$S/awbs-tls"
mkdir -p "$S/bin" "$S/state/systemd" "$S/old"
# 옛 체크아웃(운영의 /home/keeproll/projects/agent-wbs 역할)과 1칸이 만들 새 판 폴더
orig="$S/origrepo" release="$S/awbs-release"
git -C "$src_repo" worktree add --detach "$orig" "$OLD_CHECKOUT_REF" >/dev/null 2>&1
real_docker="$(command -v docker)"
cat > "$S/bin/docker" <<DOCKER
#!/usr/bin/env bash
# 시험용: build만 가짜(이미지를 만들지 않음), 나머지는 진짜 docker.
if [[ "\$1" == build ]]; then echo "가짜 docker build(시험): 이미지를 만들지 않음" >&2; exit 0; fi
exec "$real_docker" "\$@"
DOCKER
chmod 0755 "$S/bin/docker"
cp "$src_repo/agent-wbs/scripts/test/fixtures/fake-bin/systemctl" "$S/bin/systemctl"
cat > "$S/bin/clip.exe" <<'CLIP'
#!/usr/bin/env bash
umask 077; cat > "${FAKE_STATE:?}/clipboard"
CLIP
chmod 0755 "$S/bin/clip.exe"
OUT="$certs" bash "$src_repo/agent-wbs/scripts/test/fixtures/make-test-certs.sh" >/dev/null
git -C "$src_repo" show "$OLD_REF:agent-wbs/deploy/compose.prod.yaml" > "$S/old/compose.prod.yaml"
git -C "$src_repo" show "$OLD_REF:agent-wbs/deploy/prod-init.sh" > "$S/old/prod-init.sh"
git -C "$src_repo" show "$OLD_REF:agent-wbs/deploy/set-image.sh" > "$S/old/set-image.sh"
AWBS_PROD_HOME="$oldprod" bash "$S/old/prod-init.sh" >/dev/null
AWBS_PROD_HOME="$oldprod" bash "$S/old/set-image.sh" "$OLD_IMAGE_TAG" >/dev/null
# 칸 안의 compose는 -p만 주므로 컨테이너 이름·포트는 compose 파일의 환경 변수로 정해진다. 시험 이름·포트로 고정한다.
export AWBS_STACK="$stack" AWBS_WEB_PORT="$OLD_PORT"
# 칸은 HOME을 시험 폴더로 두고 실행한다. 옛 compose는 AWBS_PROD_HOME이 없으면 ${HOME}/.agentwbs/prod 의 비밀을 붙이므로,
# 시험 HOME 아래 .agentwbs/prod 를 시험 옛 폴더로 연결해 두면 운영 명령서와 같은 기본 경로 풀이를 시험하면서 실제 ~/.agentwbs에는 닿지 않는다.
real_home="$HOME"
mkdir -p "$S/home/.agentwbs" && ln -sfn "$oldprod" "$S/home/.agentwbs/prod"
unset AWBS_PROD_HOME
export PATH="$S/bin:$PATH" FAKE_STATE="$S/state" AWBS_TEST_SYSTEMD_DIR="$S/state/systemd"
# 옛 http 판은 운영처럼 「옛 체크아웃」의 compose 파일로 띄운다(0칸·1칸이 그 경로를 확인한다).
old_dc() { AWBS_PROD_HOME="$oldprod" docker compose -p "$stack" -f "$orig/agent-wbs/deploy/compose.prod.yaml" --env-file "$oldprod/deploy.env" "$@"; }
psql_owner() { docker exec "$stack-postgres" psql -X -tA -U awbs_owner -d awbs -c "$1" 2>/dev/null; }

cleanup() {
  set +e
  old_dc down -v --remove-orphans >/dev/null 2>&1
  docker ps -aq --filter "label=com.docker.compose.project=$stack" | xargs -r docker rm -f -v >/dev/null 2>&1
  docker volume rm "$stack-pgdata" "$stack-data" >/dev/null 2>&1
  rm -f "$S/state/clipboard"
  for w in "$release" "$orig"; do [[ -e "$w" ]] && git -C "$src_repo" worktree remove --force "$w" >/dev/null 2>&1; done
  git -C "$src_repo" worktree prune >/dev/null 2>&1
  log "정리: $stack 구성·볼륨 지움. 남은 컨테이너 $(docker ps -aq --filter "label=com.docker.compose.project=$stack" | wc -l)개, 남은 볼륨 $(docker volume ls -q --filter "name=^$stack-" | wc -l)개"
  log "합계: PASS $passes, FAIL $fails (기록 $result)"
}
trap cleanup EXIT

# ---------- 칸 꺼내기·바꾸기·실행 ----------
block() { # $1 칸 머리(줄 맨 앞) → 그 뒤 첫 ```bash 블록
  awk -v h="$1" 'index($0, h) == 1 { f = 1; next } f && /^```bash$/ { b = 1; next } b && /^```$/ { exit } b { print }' "$runbook"
}
xlate() {
  sed -E -e "s#/home/keeproll/awbs-migrate#$mig#g" -e "s#/home/keeproll/\\.agentwbs/prod#$oldprod#g" \
    -e "s#/home/keeproll/awbs-release-[^/ ]+#$release#g" -e "s#/home/keeproll/projects/agent-wbs#$orig#g" \
    -e "s#/home/keeproll/awbs-tls#$certs#g" -e "s#awbs-prod#$stack#g" -e "s#127\\.0\\.0\\.1:5173#127.0.0.1:$OLD_PORT#g" \
    -e "s#/mnt/c/WINDOWS/system32/clip\\.exe#$S/bin/clip.exe#g" -e "s#sudo ##g"
}
# 칸을 실행하고 마지막 줄(exit=… tee=…)을 돌려준다. 칸 출력은 $S/<이름>.out 에 남긴다.
run_block() { # $1 칸 머리 $2 기록 이름
  local code="$S/$2.sh"
  block "$1" | xlate > "$code"
  [[ -s "$code" ]] || { echo "칸을 찾지 못함: $1"; return 1; }
  # 허용한 시험 경로(이 작업 트리·작업 폴더)를 지운 뒤에도 운영 이름·경로가 남으면 실행하지 않는다.
  if sed -e "s#$src_repo#<SRC>#g" -e "s#$S#<WORK>#g" "$code" | grep -nE 'awbs-prod|/home/keeproll/|/opt/|/mnt/c|sudo' >&2; then echo "운영 이름·경로가 남아 실행하지 않음: $1" >&2; exit 3; fi
  bash -n "$code" || return 1
  env HOME="$S/home" DOCKER_CONFIG="${DOCKER_CONFIG:-$real_home/.docker}" bash "$code" > "$S/$2.out" 2>&1 || true
  tail -n1 "$S/$2.out"
}
ok_line() { [[ "$1" == "exit=0 tee=0" ]]; }
fail_line() { [[ "$1" =~ ^exit=[1-9][0-9]*\ tee=0$ ]]; }

log "명령서: $runbook, 시험 이름 $stack, 옛 http 127.0.0.1:$OLD_PORT"
n_blocks=$(grep -c '^```bash$' "$runbook")
syntax_bad=0
for i in $(seq 1 "$n_blocks"); do
  awk -v n="$i" '/^```bash$/ { k++; if (k == n) { b = 1; next } } b && /^```$/ { exit } b { print }' "$runbook" | bash -n || syntax_bad=$((syntax_bad + 1))
done
check "명령서 bash 칸 $n_blocks 개 모두 bash -n 통과" test "$syntax_bad" == 0

log "== 옛 http 판 기동(지금 운영 흉내)"
old_dc up -d --wait >&2
marker="rb-$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')"
psql_owner "create table public.rb_marker(v text); insert into public.rb_marker values ('$marker')" >/dev/null

log "== 0칸"
line="$(run_block '## 0칸' 0)"; log "   $line"
# 이 PC의 Agent 계정·linger·8443은 실제 값이다. 운영 컨테이너 칸은 시험 구성을 본다.
check "0칸: 시험 구성 기준 통과(exit=0 tee=0)" ok_line "$line"
docker stop "$stack-worker" >/dev/null
line="$(run_block '## 0칸' 0-fail)"; log "   실패 주입(worker 멈춤): $line"
check "0칸 실패 주입: 컨테이너 3개 → exit≠0" fail_line "$line"
check "0칸 실패 주입: 「기대와 다름: 운영 컨테이너 3개」" grep -q '기대와 다름: 운영 컨테이너 3개' "$S/0-fail.out"
old_dc up -d --wait >&2

log "== 1칸(옛 compose 꺼내기·새 판 폴더·빌드)"
[[ "$(cmp -s <(git -C "$src_repo" show "$OLD_REF:agent-wbs/deploy/compose.prod.yaml") "$orig/agent-wbs/deploy/compose.prod.yaml" && echo same)" == same ]] || { log "옛 체크아웃 $OLD_CHECKOUT_REF 의 compose가 $OLD_REF 와 다름(시험 전제)"; exit 2; }
printf '\n# 시험: 운영 compose가 바뀐 상황\n' >> "$orig/agent-wbs/deploy/compose.prod.yaml"
line="$(run_block '## 1칸' 1-fail)"; log "   실패 주입(운영 compose가 827b06c 판과 다름): $line"
check "1칸 실패 주입: compose 다름 → exit≠0·「기대와 다름」" bash -c '[[ "$1" =~ ^exit=[1-9] ]] && grep -q "기대와 다름: 운영을 띄운 compose" "$2"' _ "$line" "$S/1-fail.out"
check "1칸 실패 주입: 새 판 폴더를 만들지 않음" test ! -e "$release"
git -C "$orig" checkout -- agent-wbs/deploy/compose.prod.yaml
line="$(run_block '## 1칸' 1)"; log "   $line"
check "1칸: exit=0 tee=0" ok_line "$line"
check "1칸: 옛 compose 사본 = $OLD_REF 판" cmp -s <(git -C "$src_repo" show "$OLD_REF:agent-wbs/deploy/compose.prod.yaml") "$mig/old/compose.prod.yaml"
check "1칸: 새 판 폴더 = 설치할 커밋" bash -c '[[ "$(git -C "$1" rev-parse HEAD)" == "$(grep -oE "worktree add --detach [^ ]+ [0-9a-f]{40}" "$2" | awk "{print \$NF}")" ]]' _ "$release" "$runbook"
check "1칸: 옛 체크아웃은 그대로(HEAD·파일)" bash -c '[[ "$(git -C "$1" rev-parse --short HEAD)" == "$2" && -z "$(git -C "$1" status --porcelain)" ]]' _ "$orig" "$OLD_CHECKOUT_REF"
check "1칸: 출력에 「원래 저장소: $OLD_CHECKOUT_REF (그대로)」" grep -qx "원래 저장소: $OLD_CHECKOUT_REF (그대로)" "$S/1.out"

log "== 2칸(이행 전 백업): 미래 시각의 옛 백업 폴더가 있어도 이번 백업을 고른다"
mkdir -p "$oldprod/backups/20990101T000000Z" && printf 'image_tag=%s\n' "$OLD_IMAGE_TAG" > "$oldprod/backups/20990101T000000Z/manifest.txt"
docker stop "$stack-postgres" >/dev/null
line="$(run_block '## 2칸' 2-fail)"; log "   실패 주입(postgres 멈춤): $line"
check "2칸 실패 주입: backup.sh 실패 → exit≠0" fail_line "$line"
check "2칸 실패 주입: premig-backup.path 만들지 않음" test ! -e "$mig/premig-backup.path"
old_dc up -d --wait >&2
line="$(run_block '## 2칸' 2)"; log "   $line"
check "2칸: exit=0 tee=0" ok_line "$line"
got="$(cat "$mig/premig-backup.path" 2>/dev/null || true)"
check "2칸: 기록한 백업 = 이번 backup.sh 결과(미래 폴더 아님)" bash -c '[[ "$1" == "$2"/backups/* && "$1" != *20990101T000000Z* && -r "$1/db.dump" ]]' _ "$got" "$oldprod"
check "2칸: 출력의 「이행 전 백업:」 경로 = 기록 경로" grep -qxF "이행 전 백업: $got" "$S/2.out"

log "== 3칸(옛 판 down, 볼륨 남김)"
line="$(run_block '## 3칸' 3)"; log "   $line"
check "3칸: exit=0 tee=0, 컨테이너 0, 볼륨 남음" bash -c '[[ "$1" == "exit=0 tee=0" ]] && docker volume inspect "$2-pgdata" "$2-data" >/dev/null' _ "$line" "$stack"

log "== R4-a(5칸 전 되돌리기: 옛 판 다시 켜기)"
cp -p "$oldprod/deploy.env" "$S/deploy.env.keep"
sed -i "s/^AWBS_IMAGE_TAG=.*/AWBS_IMAGE_TAG=no-such-tag-$RT_NAME/" "$oldprod/deploy.env"
line="$(run_block 'R4-a.' R4a-fail)"; log "   실패 주입(없는 이미지 꼬리표 → up 실패): $line"
check "R4-a 실패 주입: up 실패 → exit≠0(뒤 echo가 덮지 않음)" fail_line "$line"
cp -p "$S/deploy.env.keep" "$oldprod/deploy.env"
line="$(run_block 'R4-a.' R4a)"; log "   $line"
check "R4-a: exit=0 tee=0, 이미지 옛 꼬리표" bash -c '[[ "$1" == "exit=0 tee=0" ]] && grep -qx "이미지: awbs-app:$2" "$3"' _ "$line" "$OLD_IMAGE_TAG" "$S/R4a.out"
check "R4-a: DB 표식 그대로" test "$(psql_owner 'select v from public.rb_marker')" == "$marker"

log "== R1·R3(가짜 systemctl): 유닛 없음 / 있음 / stop 실패"
line="$(run_block 'R1.' R1-none)"; log "   유닛 없음: $line"
check "R1 유닛 없음: 「할 일 없음」·exit=0" bash -c '[[ "$1" == "exit=0 tee=0" ]] && grep -q "할 일 없음" "$2"' _ "$line" "$S/R1-none.out"
: > "$S/state/systemd/agent-wbs-runner.service"; mkdir -p "$S/state/enabled" "$S/state/active"
touch "$S/state/enabled/agent-wbs-runner.service" "$S/state/active/agent-wbs-runner.service"
line="$(run_block 'R1.' R1)"; log "   유닛 있음: $line"
check "R1 유닛 있음: inactive / disabled · exit=0" bash -c '[[ "$1" == "exit=0 tee=0" ]] && grep -qx "Runner 서비스: inactive / disabled" "$2"' _ "$line" "$S/R1.out"
touch "$S/state/enabled/agent-wbs-runner.service" "$S/state/active/agent-wbs-runner.service"
rm -f "$S/state/count-stop"
line="$(export FAKE_SYSTEMCTL_FAIL=stop:1; run_block 'R1.' R1-fail)"; log "   실패 주입(stop 실패): $line"
check "R1 실패 주입: stop 실패 → exit≠0" fail_line "$line"
: > "$S/state/systemd/agent-wbs.service"; touch "$S/state/enabled/agent-wbs.service" "$S/state/active/agent-wbs.service"
rm -f "$S/state/count-stop"
line="$(export FAKE_SYSTEMCTL_FAIL=stop:1; run_block 'R3.' R3-fail)"; log "   실패 주입(stop 실패): $line"
check "R3 실패 주입: stop 실패 → exit≠0(뒤 echo가 덮지 않음)" fail_line "$line"
line="$(run_block 'R3.' R3-left)"; log "   실패 주입(옛 판이 떠 있어 컨테이너가 남음): $line"
check "R3 실패 주입: 컨테이너 남음 → exit≠0·「기대와 다름」" bash -c 'fail_line() { [[ "$1" =~ ^exit=[1-9][0-9]*\ tee=0$ ]]; }; fail_line "$1" && grep -q "기대와 다름: .*컨테이너가 남음" "$2"' _ "$line" "$S/R3-left.out"

log "== R6(옛 판 로그인 링크): 화면에 출력하지 않고 클립보드로"
line="$(run_block 'R6.' R6)"; log "   $line"
check "R6: exit=0 tee=0" ok_line "$line"
check "R6: 클립보드 내용이 로그인 링크 형식" grep -qE "^http://127\\.0\\.0\\.1:$OLD_PORT/#login-token=[A-Za-z0-9_-]+$" "$S/state/clipboard"
check "R6: 칸 출력·기록에 로그인 토큰 없음" bash -c '! grep -q "login-token" "$1" "$2"' _ "$S/R6.out" "$mig/R6.log"
rm -f "$S/state/clipboard"

log "== 5칸 뒤 되돌리기 흉내: 볼륨을 「새 판이 바꾼 것」으로 보고 R3 → R4-b → R5"
old_dc down >&2
rm -f "$S/state/active/agent-wbs.service" "$S/state/count-stop"
line="$(run_block 'R3.' R3)"; log "   R3: $line"
check "R3: exit=0 tee=0, 남은 컨테이너 0" bash -c '[[ "$1" == "exit=0 tee=0" ]] && grep -qx "남은 컨테이너: 0" "$2"' _ "$line" "$S/R3.out"
cp -p "$mig/premig-backup.path" "$S/premig.keep"; rm -f "$mig/premig-backup.path"
line="$(run_block 'R4-b.' R4b-fail)"; log "   실패 주입(이행 전 백업 기록 없음): $line"
check "R4-b 실패 주입: 백업 기록 없음 → 지우지 않고 exit≠0" bash -c '[[ "$1" =~ ^exit=[1-9] ]] && docker volume inspect "$2-pgdata" >/dev/null' _ "$line" "$stack"
cp -p "$S/premig.keep" "$mig/premig-backup.path"
psql_marker_before="$marker"
line="$(run_block 'R4-b.' R4b)"; log "   R4-b: $line"
check "R4-b: exit=0 tee=0, 볼륨 없음" bash -c '[[ "$1" == "exit=0 tee=0" ]] && ! docker volume inspect "$2-pgdata" >/dev/null 2>&1' _ "$line" "$stack"
line="$(run_block 'R5.' R5)"; log "   R5: $line"
check "R5: exit=0 tee=0, 이미지 옛 꼬리표" bash -c '[[ "$1" == "exit=0 tee=0" ]] && grep -qx "이미지: awbs-app:$2" "$3"' _ "$line" "$OLD_IMAGE_TAG" "$S/R5.out"
check "R5: 복원한 백업 = 2칸이 기록한 백업" grep -qxF "복원할 백업: $got" "$S/R5.out"
check "R5: DB 표식 그대로(이행 전 백업 시점)" test "$(psql_owner 'select v from public.rb_marker')" == "$psql_marker_before"
((fails == 0))
