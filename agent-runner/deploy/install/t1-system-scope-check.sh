#!/usr/bin/env bash
# T-1 확인(설계 8장, owner가 sudo로 한 번 실행): 시스템 서비스(system.slice, User=<Runner 계정>) 안에서
#   ① Agent 격리(래퍼 check + systemd-run --user --scope)가 그대로 되는가
#   ② Runner가 멈췄다 다시 떠도(다른 서비스 실행) scope가 남아 있고, Runner가 cgroup.kill로 비울 수 있는가
#   ③ 실제 시스템 유닛의 LoadCredential 파일을 Runner 설정 판정(loadConfig)이 받아들이고 Runner가 시작해 첫 heartbeat를 보내는가
#      UnsetEnvironment가 NODE_EXTRA_CA_CERTS를 node가 뜨기 전에 지우는가
#   ④ (기본 켬) 실커널 격리 시험 test/exec/dedicated-scope.host.ts 를 시스템 서비스 안에서 돌린다
#
#   sudo bash agent-runner/deploy/install/t1-system-scope-check.sh --node=<node 절대 경로>
#   선택: --no-host-test(④ 건너뜀)
#   작업자용: --user-mode-rehearsal  sudo 없이 같은 단계를 사용자 systemd(systemd-run --user)로 돌려 스크립트 자체를 미리 점검한다.
#            이때 ①의 「system.slice」 항목은 user@<uid>.service/app.slice 로 바꿔 본다. T-1 증명이 아니다(owner 실행만 증명).
#
# 무엇을 바꾸나: 아무것도 설치하지 않는다. systemd-run 임시 시스템 서비스(awbs-w3-t1-*, /run 아래, 끝나면 사라짐)만 만든다.
#   임시 폴더(/tmp/awbs-w3-t1-*)와 Agent 작업 영역의 시험 폴더(/srv/agentwbs/worktrees/awbs-w3-t1-*)는 끝에 지운다.
#   실제 Runner 토큰·~/.agentwbs·운영 서버·awbs-runner 사용자 서비스는 쓰지 않는다. 유료 호출 없음.
#   ③의 Runner는 임시 시험 CA로 듣는 가짜 서버(scripts/t1-fake-server.ts, 127.0.0.1 임의 포트)에만 붙고 첫 heartbeat 뒤 멈춘다. 데이터 폴더는 임시 폴더다.
#   실제 서버(agent-wbs.service)와의 첫 heartbeat는 이행 10단계에서 sudo <prefix>/agent-runner/bin/agent-wbs-runner heartbeat-check 로 본다.
# 결과: 줄마다 PASS·FAIL. 마지막 줄 「T-1 결과: PASS <n> / FAIL <m>」. FAIL이 하나라도 있으면 종료 코드 1.
set -euo pipefail
export LC_ALL=C

node="" host_test=1 rehearsal=0
for arg in "$@"; do
  case "$arg" in
    --node=*) node="${arg#*=}" ;;
    --no-host-test) host_test=0 ;;
    --user-mode-rehearsal) rehearsal=1 ;;
    -h|--help) sed -n '2,19p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "알 수 없는 옵션: $arg" >&2; exit 2 ;;
  esac
done
if ((rehearsal)); then
  [[ $EUID != 0 ]] || { echo "--user-mode-rehearsal 은 sudo 없이 Runner 계정으로 실행합니다." >&2; exit 2; }
  user="$(id -un)"
else
  [[ $EUID == 0 ]] || { echo "sudo로 실행하세요." >&2; exit 2; }
  user="${SUDO_USER:-}"; [[ -n "$user" && "$user" != root ]] || { echo "sudo로 실행해야 합니다(Runner 계정을 SUDO_USER에서 읽음)." >&2; exit 2; }
fi
[[ "$node" == /* && -x "$node" ]] || { echo "--node=<node 절대 경로>가 필요합니다(예: /home/$user/.nvm/versions/node/v26.13.0/bin/node)." >&2; exit 2; }
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
runner_dir="$(cd "$here/../.." && pwd)"
uid="$(id -u "$user")"; group="$(id -gn "$user")"; home="$(getent passwd "$user" | cut -d: -f6)"
agent_uid="$(id -u awbs-agent 2>/dev/null || echo none)"
tag="awbs-w3-t1-$$"
tmp="$(mktemp -d "/tmp/$tag.XXXXXX")"; chmod 0755 "$tmp"
trap 'rm -rf "$tmp"' EXIT

passes=0 fails=0
pass() { printf 'PASS  %s\n' "$*"; passes=$((passes + 1)); }
fail() { printf 'FAIL  %s\n' "$*"; fails=$((fails + 1)); }
check() { if eval "$2"; then pass "$1"; else fail "$1"; fi; }
val() { sed -n "s/^$1=//p" "$2" | tail -n1; }

# 실제 서비스 파일(agent-wbs-runner.service.in)과 같은 계정·환경으로 임시 시스템 서비스를 띄운다.
svc() { # $1 이름 꼬리 · 나머지 = systemd-run 추가 인자 -- 명령
  local name="$tag-$1"; shift
  local who=(--uid="$user" --gid="$group"); ((rehearsal)) && who=(--user)
  systemd-run --quiet --wait --pipe --collect --unit="$name" "${who[@]}" \
    -p WorkingDirectory="$runner_dir" -p KillMode=mixed -p UMask=0077 \
    -E PATH="$(dirname "$node"):/usr/local/bin:/usr/bin:/bin" -E HOME="$home" -E XDG_RUNTIME_DIR="/run/user/$uid" "$@"
}

echo "T-1 확인: Runner 계정 $user(uid $uid), Agent 계정 awbs-agent(uid $agent_uid), Runner 코드 $runner_dir, node $("$node" --version)"
echo "linger: $(loginctl show-user "$user" -p Linger --value 2>/dev/null || echo 알 수 없음)"
echo

echo "== ① 시스템 서비스 안에서 격리 선택·scope 실행 (서비스 $tag-a) =="
state="$tmp/probe.json"; chown "$user:$group" "$tmp"
svc a -E NODE_ENV=production -E AWBS_AGENT_USER=awbs-agent -- "$node" scripts/service-scope-probe.ts start "$state" > "$tmp/a.out" 2>&1 || true
sed 's/^/    /' "$tmp/a.out"
slice_of() { if ((rehearsal)); then echo "/user.slice/user-$uid.slice/user@$uid.service/app.slice/$tag-$1.service"; else echo "/system.slice/$tag-$1.service"; fi; }
check "Runner(서비스)가 $( ((rehearsal)) && echo '사용자 서비스(리허설)' || echo system.slice) 안에 있음" '[[ "$(val self_cgroup "$tmp/a.out")" == "$(slice_of a)" ]]'
check "Runner 계정으로 실행(uid $uid)" '[[ "$(val runner_uid "$tmp/a.out")" == "$uid" ]]'
check "격리 선택 = 전용 계정 + 사용자 scope(래퍼 check·scope 시험 통과)" '[[ "$(val isolation "$tmp/a.out")" == dedicated-user+user-scope && "$(val isolation_reason "$tmp/a.out")" == none ]]'
check "실행 계획이 systemd-run --user --scope" '[[ "$(val launch_file "$tmp/a.out")" == /usr/bin/systemd-run ]]'
check "scope가 user@$uid.service/app.slice/awbs-<uuid>.scope 에 생김" '[[ "$(val scope_path_expected "$tmp/a.out")" =~ ^/user.slice/user-$uid.slice/user@$uid.service/app.slice/awbs-[0-9a-f-]{36}.scope$ && "$(val scope_members "$tmp/a.out")" -ge 1 ]]'
check "Agent 가짜 명령이 awbs-agent(uid $agent_uid)로 실행됨(래퍼 ci-run)" '[[ "$(val agent_uid_reported "$tmp/a.out")" == "$agent_uid" && ",$(val scope_member_uids "$tmp/a.out")," == *",$agent_uid,"* ]]'
echo

echo "== ② Runner 재시작 뒤 대조 (다른 서비스 $tag-b) =="
if [[ -e "$state" ]]; then
  svc b -E NODE_ENV=production -E AWBS_AGENT_USER=awbs-agent -- "$node" scripts/service-scope-probe.ts finish "$state" > "$tmp/b.out" 2>&1 || true
  sed 's/^/    /' "$tmp/b.out"
  check "Runner 재시작 쪽도 같은 위치($(slice_of b))" '[[ "$(val self_cgroup "$tmp/b.out")" == "$(slice_of b)" ]]'
  check "앞 서비스가 끝난 뒤에도 scope와 그 안의 Agent 프로세스가 그대로 남음" '[[ "$(val scope_survived_restart "$tmp/b.out")" == true && "$(val scope_empty_before_kill "$tmp/b.out")" == false ]]'
  check "새 Runner(다른 서비스)가 cgroup.kill로 scope를 비움" '[[ "$(val clear_scope "$tmp/b.out")" == true && "$(val scope_empty_after_kill "$tmp/b.out")" == true ]]'
  check "kill 뒤 살아 있는 scope 프로세스 0개" '[[ "$(val members_alive_after_kill "$tmp/b.out")" == 0 ]]'
  check "시험 작업 폴더 정리(래퍼 fix-perms)" '[[ "$(val workdir_removed "$tmp/b.out")" == true ]]'
else
  fail "①이 상태 파일을 남기지 않아 ②를 할 수 없음(①의 FAIL을 보세요. 격리가 안 되면 Runner는 Agent 실행을 거부한다)"
fi
echo

echo "== ③ LoadCredential·UnsetEnvironment·Runner 시작·첫 heartbeat (서비스 $tag-c, 실제 서비스 파일과 같은 속성) =="
cred="$tmp/cred"; install -d -m 0700 "$cred"
head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n' > "$cred/runner-token"; chmod 0600 "$cred/runner-token"   # 시험용 가짜 토큰(root 0600, 값은 출력 안 함)
# 시험 CA와 127.0.0.1 서버 인증서(임시). 가짜 서버는 이 인증서로만 https를 듣는다.
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 2 -subj "/CN=$tag test CA" \
  -addext basicConstraints=critical,CA:TRUE -addext keyUsage=critical,keyCertSign,cRLSign -keyout "$cred/ca.key" -out "$tmp/ca.crt" >/dev/null 2>&1
# 가짜 서버는 Runner 계정으로 돌린다(root가 사용자 저장소의 코드를 실행하지 않게). 그래서 그 키(버리는 시험 키)는 Runner 계정 폴더에 둔다.
srv="$tmp/srv"; install -d -o "$user" -g "$group" -m 0700 "$srv"
openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj "/CN=$tag server" -keyout "$srv/srv.key" -out "$cred/srv.csr" >/dev/null 2>&1
printf 'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\nsubjectAltName=IP:127.0.0.1\n' > "$cred/srv.ext"
openssl x509 -req -in "$cred/srv.csr" -CA "$tmp/ca.crt" -CAkey "$cred/ca.key" -CAcreateserial -days 1 -extfile "$cred/srv.ext" -out "$srv/srv.crt" >/dev/null 2>&1
chmod 0644 "$tmp/ca.crt"; ((rehearsal)) || chown "$user:$group" "$srv/srv.key" "$srv/srv.crt"
as_user() { if ((rehearsal)); then "$@"; else runuser -u "$user" -- "$@"; fi; }
as_user "$node" scripts/t1-fake-server.ts "$srv/srv.key" "$srv/srv.crt" "$srv/port" "$tmp/heartbeat" & fake_pid=$!
for _ in $(seq 50); do [[ -s "$srv/port" ]] && break; sleep 0.1; done
port="$(cat "$srv/port" 2>/dev/null || echo 9)"
data="$tmp/home"; install -d -o "$user" -g "$group" -m 0700 "$data"
printf 'AWBS_URL=https://127.0.0.1:%s\nAWBS_CA_FILE=%s\nAWBS_HOME=%s\nAWBS_CLI_UPDATE=0\nAWBS_CALL_LIMIT=0\n' "$port" "$tmp/ca.crt" "$data" > "$tmp/runner.env"; chmod 0644 "$tmp/runner.env"
cat > "$tmp/c.sh" <<'EOS'
f="$CREDENTIALS_DIRECTORY/runner-token"
echo "cred_stat=$(stat -c '%U:%G %a' "$f" 2>&1)"
echo "cred_acl=$(getfacl -cp "$f" 2>/dev/null | tr '\n' ' ' || echo 'getfacl 없음')"
echo "cred_readable=$( [[ -r "$f" ]] && echo yes || echo no)"
echo "extra_ca_env=$( [[ -n "${NODE_EXTRA_CA_CERTS+x}" ]] && echo present || echo absent)"
echo "invocation_id=$( [[ -n "${INVOCATION_ID:-}" ]] && echo set || echo unset)"
echo "service_check=$(node scripts/service-check.ts 2>&1 | tr '\n' ' ')"
node src/main.ts > "$1/main.log" 2>&1 & pid=$!
for _ in $(seq 150); do [[ -e "$2" ]] && break; kill -0 "$pid" 2>/dev/null || break; sleep 0.1; done
echo "heartbeat=$( [[ -e "$2" ]] && echo received || echo none)"
kill -TERM "$pid" 2>/dev/null; wait "$pid"; echo "main_rc=$?"
echo "main_config_error=$(grep -c '설정 오류' "$1/main.log")"
echo "main_started=$(grep -c 'Runner 시작' "$1/main.log")"
EOS
chmod 0755 "$tmp/c.sh"; chmod 0711 "$tmp"
svc c -E NODE_ENV=production -E NODE_EXTRA_CA_CERTS=/nonexistent/extra.pem \
  -p EnvironmentFile="$tmp/runner.env" -p LoadCredential=runner-token:"$cred/runner-token" \
  -p "UnsetEnvironment=NODE_EXTRA_CA_CERTS NODE_TLS_REJECT_UNAUTHORIZED NODE_OPTIONS AWBS_RUNNER_TOKEN" \
  -- /bin/bash "$tmp/c.sh" "$data" "$tmp/heartbeat" > "$tmp/c.out" 2>&1 || true
kill "$fake_pid" 2>/dev/null || true; wait "$fake_pid" 2>/dev/null || true
sed 's/^/    /' "$tmp/c.out"
[[ -r "$data/main.log" ]] && { echo "    (Runner 로그 마지막 5줄)"; tail -n 5 "$data/main.log" | sed 's/^/      /'; }
check "LoadCredential 파일이 서비스 계정에 읽힘" '[[ "$(val cred_readable "$tmp/c.out")" == yes ]]'
check "UnsetEnvironment가 NODE_EXTRA_CA_CERTS를 node 전에 지움" '[[ "$(val extra_ca_env "$tmp/c.out")" == absent ]]'
check "Runner 설정 판정(loadConfig, 엄격)이 자격 증명 파일을 받아들임(service-check = ok)" '[[ "$(val service_check "$tmp/c.out")" == "ok " ]]'
check "Runner(src/main.ts)가 설정 오류 없이 시작함(「Runner 시작」 로그, 「설정 오류」 0줄)" '[[ "$(val main_started "$tmp/c.out")" -ge 1 && "$(val main_config_error "$tmp/c.out")" == 0 ]]'
check "Runner가 CA 고정 https로 첫 heartbeat를 보냄(가짜 서버가 받음)" '[[ "$(val heartbeat "$tmp/c.out")" == received ]]'
echo

if ((host_test)); then
  echo "== ④ 실커널 격리 시험(test/exec/dedicated-scope.host.ts)을 시스템 서비스 안에서 (서비스 $tag-d) =="
  if svc d -E AWBS_HOST_ARCHIVE="$tmp/host" -- "$node" scripts/vitest.ts --config vitest.host.config.ts test/exec/dedicated-scope.host.ts > "$tmp/d.out" 2>&1; then
    tail -n 8 "$tmp/d.out" | sed 's/^/    /'; pass "dedicated-scope.host.ts 통과(system.slice 안)"
  else
    tail -n 30 "$tmp/d.out" | sed 's/^/    /'; fail "dedicated-scope.host.ts 실패(system.slice 안)"
  fi
  echo
fi

# 남은 것 확인: 시험 서비스·scope·작업 폴더
left_units="$(systemctl list-units --all --no-legend "$tag-*" 2>/dev/null | wc -l)"
left_dirs="$(find /srv/agentwbs/worktrees -maxdepth 1 -name 'awbs-w3-t1-*' 2>/dev/null | wc -l)"
check "남은 시험 서비스 0개, 남은 시험 작업 폴더 0개" '[[ "$left_units" == 0 && "$left_dirs" == 0 ]]'
echo
((rehearsal)) && echo "※ 사용자 systemd 리허설입니다. T-1 증명은 owner의 sudo 실행 결과로만 합니다."
echo "T-1 결과: PASS $passes / FAIL $fails"
((fails == 0))
