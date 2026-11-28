#!/usr/bin/env bash
# T-1 확인(설계 8장, owner가 sudo로 한 번 실행): 시스템 서비스(system.slice, User=<Runner 계정>) 안에서
#   ① Agent 격리(래퍼 check + systemd-run --user --scope)가 그대로 되는가
#   ② Runner가 멈췄다 다시 떠도(다른 서비스 실행) scope가 남아 있고, Runner가 cgroup.kill로 비울 수 있는가
#   ③ 실제 시스템 유닛의 LoadCredential 파일을 Runner 설정 판정(loadConfig)이 받아들이고 Runner가 시작해 첫 heartbeat를 보내는가
#      UnsetEnvironment가 NODE_EXTRA_CA_CERTS를 node가 뜨기 전에 지우는가
#   (실커널 격리 시험 test/exec/dedicated-scope.host.ts 는 이 스크립트에서 돌리지 않는다. 그 시험이 만드는 자원을 이 스크립트가 기록할 수 없기 때문이다.)
#
#   sudo bash <저장소>/agent-runner/deploy/install/t1-system-scope-check.sh --node=<node 절대 경로>
#   어느 폴더에서 불러도 된다(경로는 모두 이 스크립트 위치 기준 절대 경로).
#   작업자용: --user-mode-rehearsal  sudo 없이 같은 단계를 사용자 systemd(systemd-run --user)로 돌려 스크립트 자체를 미리 점검한다.
#            T-1 증명이 아니다(owner 실행만 증명). 이때만 실패 주입 환경 변수 T1_FAIL_AT=a|b|c, T1_PAUSE_AT=a|b|c(+T1_PAUSE_FILE),
#            T1_HOLD_AT=a|c(그 임시 서비스를 30초 더 붙잡아 「서비스가 도는 도중」 중단을 시험),
#            T1_FAULT=ledger-enospc(probe의 정리 기록을 /dev/full로: 쓰기 ENOSPC)|ledger-short(RLIMIT_FSIZE로 마지막 줄바꿈만 못 씀), T1_PROBE_PAUSE_FILE(probe가 폴더를 기록한 뒤·만들기 전에 멈춤)을 받는다.
#
# 무엇을 만드나(끝·Ctrl+C·중간 실패 때 모두 정리한다)
#   - 임시 시스템 서비스 awbs-w3-t1-<번호>-{a,b,c}(systemd-run, /run 아래). 각각 실행 시간 상한이 있다.
#   - 임시 폴더 /tmp/awbs-w3-t1-<번호>.<랜덤>/ (시험 토큰·시험 CA·가짜 서버 인증서·로그·정리 기록)
#   - Agent 작업 영역의 시험 폴더 /srv/agentwbs/worktrees/awbs-w3-t1-<번호>-<랜덤>/ 와 사용자 scope awbs-<uuid>.scope(Agent 가짜 sleep)
#   정리 기준: 「이번 실행이 만들었다고 기록한 것만」 지운다. probe가 시험 폴더는 만든 직후, scope는 띄우기 전에
#   정확한 이름을 이번 실행 전용 기록 파일(<임시 폴더>/run/ledger)에 적고, 정리는 그 목록만 본다.
#   - 시작 이후 새로 생긴 것 전부(차집합)·이름 패턴으로 한꺼번에 지우기는 하지 않는다. 다른 시험·도중에 켠 실제 Runner의 자원은 건드리지 않는다.
#   - 기록 줄이 이번 실행 이름(awbs-w3-t1-<번호>-…, awbs-<uuid>)과 맞지 않으면 지우지 않고 「남음」으로 보고한다.
#   - 임시 서비스는 이번 실행이 띄운 정확한 이름만, 가짜 서버는 띄운 프로세스 번호만 멈춘다.
#   정리 중 하나라도 남으면 임시 폴더(상태 파일·기록·로그)를 지우지 않고 경로를 알려 준다.
#   시작 전에 실제 Runner(agent-wbs-runner.service·awbs-runner.service·src/main.ts)가 돌고 있으면 시작하지 않는다(시험과 섞이지 않게).
#   실제 Runner 토큰·~/.agentwbs·운영 서버·awbs-runner 사용자 서비스·sudoers·래퍼는 쓰거나 바꾸지 않는다. 유료 호출 없음.
#   ③의 Runner는 임시 시험 CA로 듣는 가짜 서버(scripts/t1-fake-server.ts, 127.0.0.1 임의 포트, Runner 계정으로 실행)에만 붙고 첫 heartbeat 뒤 멈춘다.
#   실제 서버(agent-wbs.service)와의 첫 heartbeat는 이행 10단계에서 sudo <prefix>/agent-runner/bin/agent-wbs-runner heartbeat-check 로 본다.
# 결과: 줄마다 PASS·FAIL. 「T-1 결과: PASS <n> / FAIL <m>」 다음 줄 「정리: 남은 것 0」. FAIL이 있거나 정리가 남으면 종료 코드 1.
set -euo pipefail
export LC_ALL=C

node="" rehearsal=0
for arg in "$@"; do
  case "$arg" in
    --node=*) node="${arg#*=}" ;;
    --no-host-test) ;;   # 예전 옵션(지금은 host 시험을 돌리지 않음)
    --user-mode-rehearsal) rehearsal=1 ;;
    -h|--help) sed -n '2,30p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "알 수 없는 옵션: $arg" >&2; exit 2 ;;
  esac
done
if ((rehearsal)); then
  [[ $EUID != 0 ]] || { echo "--user-mode-rehearsal 은 sudo 없이 Runner 계정으로 실행합니다." >&2; exit 2; }
  user="$(id -un)"
else
  [[ $EUID == 0 ]] || { echo "sudo로 실행하세요." >&2; exit 2; }
  user="${SUDO_USER:-}"; [[ -n "$user" && "$user" != root ]] || { echo "sudo로 실행해야 합니다(Runner 계정을 SUDO_USER에서 읽음)." >&2; exit 2; }
  unset T1_FAIL_AT T1_PAUSE_AT T1_PAUSE_FILE T1_HOLD_AT T1_FAULT T1_PROBE_PAUSE_FILE   # 실패 주입은 리허설에서만
fi
[[ "$node" == /* && -x "$node" ]] || { echo "--node=<node 절대 경로>가 필요합니다(예: /home/$user/.nvm/versions/node/v26.13.0/bin/node)." >&2; exit 2; }
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
runner_dir="$(cd "$here/../.." && pwd)"
for f in scripts/service-scope-probe.ts scripts/service-check.ts scripts/t1-fake-server.ts src/main.ts; do
  [[ -r "$runner_dir/$f" ]] || { echo "Runner 코드가 없습니다: $runner_dir/$f" >&2; exit 2; }
done
uid="$(id -u "$user")"; group="$(id -gn "$user")"; home="$(getent passwd "$user" | cut -d: -f6)"
agent_uid="$(id -u awbs-agent 2>/dev/null || echo none)"
WT=/srv/agentwbs/worktrees
APP="/sys/fs/cgroup/user.slice/user-$uid.slice/user@$uid.service/app.slice"
tag="awbs-w3-t1-$$"
as_user() { if ((rehearsal)); then "$@"; else runuser -u "$user" -- "$@"; fi; }
sysctl_() { if ((rehearsal)); then systemctl --user "$@"; else systemctl "$@"; fi; }

# ---------- 실제 Runner가 돌고 있으면 시작하지 않는다(새 scope가 이번 실행 것인지 가릴 수 있게) ----------
busy=""
systemctl is-active --quiet agent-wbs-runner.service 2>/dev/null && busy+=" agent-wbs-runner.service(시스템)"
as_user env XDG_RUNTIME_DIR="/run/user/$uid" systemctl --user is-active --quiet awbs-runner.service 2>/dev/null && busy+=" awbs-runner.service(사용자)"
as_user env XDG_RUNTIME_DIR="/run/user/$uid" systemctl --user is-active --quiet agent-wbs-runner.service 2>/dev/null && busy+=" agent-wbs-runner.service(사용자)"
# Runner 본체만 센다: 「node … src/main.ts」이고 작업 폴더가 agent-runner 패키지인 프로세스(서버 api의 apps/api/src/main.ts 등은 아님)
for p in $(pgrep -u "$uid" -f '(^|/)node( [^ ]+)* src/main\.ts( |$)' 2>/dev/null); do
  c="$(readlink "/proc/$p/cwd" 2>/dev/null || true)"
  [[ -n "$c" && -r "$c/package.json" ]] && grep -q '"name": "agent-runner"' "$c/package.json" && busy+=" Runner 프로세스(pid $p)"
done
[[ -z "$busy" ]] || { echo "실제 Runner가 켜져 있어 시작하지 않습니다:$busy. 멈춘 뒤 다시 실행하세요(아무것도 만들지 않았습니다)." >&2; exit 2; }

# ---------- 정리 준비: 이번 실행 전용 기록 ----------
tmp="$(mktemp -d "/tmp/$tag.XXXXXX")"; chmod 0711 "$tmp"   # Runner 계정이 run/ 안에만 쓴다(목록은 못 봄)
install -d -o "$user" -g "$group" -m 0700 "$tmp/run"
ledger="$tmp/run/ledger"; as_user touch "$ledger"
# 원래 출력(터미널)을 3·4번에 보관한다. 왜: 중단 trap은 그때 돌던 명령의 출력 돌리기(> a.out) 안에서 돈다. 정리 보고가 거기로 가면 안 된다.
exec 3>&1 4>&2
fake_pid="" svc_pid=""
started_units=()
cleanup() {
  local rc=$? left=0 checked=0 kind value s d u
  trap - EXIT INT TERM
  set +e
  exec 1>&3 2>&4
  echo; echo "== 정리(이번 실행이 기록한 것만: $ledger) =="
  [[ -n "$fake_pid" ]] && { kill "$fake_pid" 2>/dev/null; wait "$fake_pid" 2>/dev/null; }
  [[ -n "$svc_pid" ]] && kill "$svc_pid" 2>/dev/null
  for u in "${started_units[@]}"; do sysctl_ stop "$u.service" >/dev/null 2>&1; sysctl_ reset-failed "$u.service" >/dev/null 2>&1; done
  if [[ -f "$ledger" && ! -L "$ledger" ]]; then
    # scope 먼저(그 안의 Agent 프로세스를 끝내야 폴더를 지울 수 있다)
    while read -r kind value || [[ -n "$kind" ]]; do
      [[ "$kind" == scope ]] || continue
      checked=$((checked + 1))
      if [[ ! "$value" =~ ^awbs-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]]; then echo "  남음(이름이 맞지 않아 지우지 않음): scope $value"; left=$((left + 1)); continue; fi
      s="$APP/$value.scope"
      [[ -e "$s" ]] || { echo "  기록됨·실제로 없음(확인): scope $value"; continue; }
      echo 1 > "$s/cgroup.kill" 2>/dev/null || as_user sh -c 'echo 1 > "$1"' _ "$s/cgroup.kill" 2>/dev/null
      for _ in $(seq 50); do { [[ ! -e "$s" ]] || grep -qx 'populated 0' "$s/cgroup.events" 2>/dev/null; } && break; sleep 0.1; done
      if [[ -e "$s" ]] && ! grep -qx 'populated 0' "$s/cgroup.events" 2>/dev/null; then echo "  남음: scope $value"; left=$((left + 1)); else echo "  정리(비었음 확인): scope $value"; fi
    done < "$ledger"
    while read -r kind value || [[ -n "$kind" ]]; do
      [[ "$kind" == dir ]] || continue
      checked=$((checked + 1))
      d="${value#"$WT"/}"
      if [[ "$value" != "$WT/$d" || ! "$d" =~ ^${tag}-[0-9a-f]{12}$ ]]; then echo "  남음(이번 실행 이름이 아니라 지우지 않음): $value"; left=$((left + 1)); continue; fi
      # probe가 기록 뒤 mkdir에 실패(이미 있었음 등)했다고 적었으면 그 폴더는 이번 실행 것이 아니다
      if grep -qxF "dir-not-created $value" "$ledger"; then echo "  기록됨·이번 실행이 만들지 않음(건드리지 않음): $value"; continue; fi
      [[ -e "$value" || -L "$value" ]] || { echo "  기록됨·실제로 없음(확인): $value"; continue; }
      as_user sudo -n -u awbs-agent -- /usr/local/libexec/awbs-agent-exec fix-perms "$value" >/dev/null 2>&1
      if ((rehearsal)); then rm -rf -- "$value" 2>/dev/null; else rm -rf --one-file-system -- "$value"; fi
      if [[ -e "$value" || -L "$value" ]]; then echo "  남음: $value"; left=$((left + 1)); else echo "  정리(지움 확인): $value"; fi
    done < "$ledger"
    # 마지막 줄이 줄바꿈 없이 끝났으면(부분 쓰기) 그 줄도 위에서 읽어 확인했다. 그 사실을 알린다.
    [[ -s "$ledger" && "$(tail -c1 "$ledger" | od -An -tx1 | tr -d ' ')" != 0a ]] && echo "  참고: 정리 기록의 마지막 줄이 줄바꿈 없이 끝났습니다(부분 쓰기). 그 줄도 읽어 확인했습니다."
    # 기록하지 못했다고 probe가 알린 경우: 그 경로는 만들지 않았어야 한다. 실제로 없는지 그 정확한 경로만 본다(지우지 않음).
    local intended; intended="$(sed -n 's/^intended_dir=//p' "$tmp/a.out" 2>/dev/null | tail -n1)"
    if [[ -n "$intended" ]] && ! grep -qxF "dir $intended" "$ledger"; then
      if [[ -e "$intended" || -L "$intended" ]]; then echo "  남음(기록 안 된 폴더, 지우지 않음): $intended"; left=$((left + 1))
      else echo "  기록 실패로 만들지 않음(확인: 없음): $intended"; fi
    fi
    grep -q '^ledger_error=' "$tmp/a.out" 2>/dev/null && echo "  참고: probe가 정리 기록을 쓰지 못해($(sed -n 's/^ledger_error=//p' "$tmp/a.out" | tail -n1)) 그 뒤로 아무것도 만들지 않고 멈췄습니다."
  else
    echo "  정리 기록이 없거나 읽을 수 없습니다. 아무것도 지우지 않습니다: $ledger"; left=$((left + 1))
  fi
  local units; units="$(sysctl_ list-units --all --no-legend "$tag-*" 2>/dev/null | wc -l)"
  ((units == 0)) || { echo "  남음: 시험 서비스 $units 개($tag-*)"; left=$((left + 1)); }
  # 이번 실행이 띄운 서비스의 정확한 cgroup 폴더: 사라질 때까지(최대 5초) 보고, 프로세스 0인 빈 폴더만 남았으면 그 폴더만 rmdir
  local cg
  for u in "${started_units[@]}"; do
    if ((rehearsal)); then cg="$APP/$u.service"; else cg="/sys/fs/cgroup/system.slice/$u.service"; fi
    for _ in $(seq 50); do [[ -e "$cg" ]] || break; sleep 0.1; done
    [[ -e "$cg" ]] || continue
    if [[ -z "$(cat "$cg/cgroup.procs" 2>/dev/null)" ]] && rmdir "$cg" 2>/dev/null; then echo "  정리(빈 cgroup 폴더, 프로세스 0 확인 뒤 지움): $u.service"
    else echo "  남음: 서비스 cgroup $cg"; left=$((left + 1)); fi
  done
  echo "  확인한 것: 기록 ${checked}줄, 이번 실행 임시 서비스 ${#started_units[@]}개. 기록 밖은 보지 않는다(probe는 기록·fsync 뒤에만 만든다. SIGKILL·전원 끊김 때는 보장하지 않음)."
  if ((left == 0)); then rm -rf -- "$tmp"; echo "정리: 남은 것 0"
  else echo "정리: 남은 것 $left — 상태 파일·기록·로그를 지우지 않았습니다: $tmp"; ((rc == 0)) && rc=1; fi
  exit "$rc"
}
trap cleanup EXIT
trap 'echo >&3; echo "중단됨(INT)" >&3; exit 130' INT
trap 'echo >&3; echo "중단됨(TERM)" >&3; exit 143' TERM
inject() { # 리허설 전용 실패 주입·멈춤
  [[ "${T1_FAIL_AT:-}" == "$1" ]] && { echo "주입한 실패: $1 뒤"; exit 9; }
  if [[ "${T1_PAUSE_AT:-}" == "$1" ]]; then : > "${T1_PAUSE_FILE:?}"; echo "주입한 멈춤: $1 뒤(신호를 기다림)"; while :; do sleep 1; done; fi
  return 0
}

passes=0 fails=0
pass() { printf 'PASS  %s\n' "$*"; passes=$((passes + 1)); }
fail() { printf 'FAIL  %s\n' "$*"; fails=$((fails + 1)); }
check() { if eval "$2"; then pass "$1"; else fail "$1"; fi; }
val() { sed -n "s/^$1=//p" "$2" | tail -n1; }

# 실제 서비스 파일(agent-wbs-runner.service.in)과 같은 계정·환경으로 임시 시스템 서비스를 띄운다.
svc() { # $1 이름 꼬리 $2 실행 시간 상한(초) · 나머지 = systemd-run 추가 인자 -- 명령
  local name="$tag-$1" max="$2"; shift 2
  started_units+=("$name")
  local who=(--uid="$user" --gid="$group"); ((rehearsal)) && who=(--user)
  # 백그라운드로 띄우고 wait로 기다린다. 왜: 앞에서 기다리면 Ctrl+C를 받아도 bash가 systemd-run이 끝날 때까지 trap을 미룬다.
  # wait는 trap이 걸린 신호를 받으면 바로 돌아오므로, 중단 즉시 정리(이번 실행이 띄운 정확한 서비스 이름만 stop)로 간다.
  systemd-run --quiet --wait --pipe --collect --unit="$name" "${who[@]}" \
    -p WorkingDirectory="$runner_dir" -p KillMode=mixed -p UMask=0077 -p RuntimeMaxSec="$max" \
    -E PATH="$(dirname "$node"):/usr/local/bin:/usr/bin:/bin" -E HOME="$home" -E XDG_RUNTIME_DIR="/run/user/$uid" "$@" < /dev/null &
  svc_pid=$!
  local rc=0; wait "$svc_pid" || rc=$?
  svc_pid=""
  return "$rc"
}

echo "T-1 확인: Runner 계정 $user(uid $uid), Agent 계정 awbs-agent(uid $agent_uid), Runner 코드 $runner_dir, node $("$node" --version)"
echo "linger: $(loginctl show-user "$user" -p Linger --value 2>/dev/null || echo 알 수 없음) · 정리 기록: $ledger"
echo

echo "== ① 시스템 서비스 안에서 격리 선택·scope 실행 (서비스 $tag-a) =="
state="$tmp/run/probe.json"
chmod 0711 "$tmp"
hold_a=(); [[ "${T1_HOLD_AT:-}" == a ]] && hold_a=(/bin/sh -c '"$@"; rc=$?; sleep 30; exit $rc' _)
probe_ledger="$ledger"; [[ "${T1_FAULT:-}" == ledger-enospc ]] && probe_ledger=/dev/full   # 리허설 전용: 기록 쓰기 ENOSPC
# 리허설 전용: 파일 크기 상한(RLIMIT_FSIZE)으로 첫 기록 줄의 마지막 줄바꿈 1바이트만 못 쓰게 한다(부분 쓰기). 줄 길이 = "dir <경로>\n"
#   probe 하나에만 건다(prlimit). 출력은 파이프로 cat에 넘긴다(서비스 출력 파일 a.out에는 상한이 걸리지 않게).
if [[ "${T1_FAULT:-}" == ledger-short ]]; then
  hold_a=(/bin/bash -c 'prlimit --fsize="$1" -- "${@:2}" 2>&1 | cat' _ "$(( ${#WT} + 1 + ${#tag} + 1 + 12 + 4 ))")
fi
svc a 120 -E NODE_ENV=production -E AWBS_AGENT_USER=awbs-agent -E T1_LEDGER="$probe_ledger" -E T1_TAG="$tag" -E T1_PROBE_PAUSE_FILE="${T1_PROBE_PAUSE_FILE:-}" -- "${hold_a[@]}" "$node" "$runner_dir/scripts/service-scope-probe.ts" start "$state" > "$tmp/a.out" 2>&1 || true
sed 's/^/    /' "$tmp/a.out"
slice_of() { if ((rehearsal)); then echo "/user.slice/user-$uid.slice/user@$uid.service/app.slice/$tag-$1.service"; else echo "/system.slice/$tag-$1.service"; fi; }
check "Runner(서비스)가 $( ((rehearsal)) && echo '사용자 서비스(리허설)' || echo system.slice) 안에 있음" '[[ "$(val self_cgroup "$tmp/a.out")" == "$(slice_of a)" ]]'
check "Runner 계정으로 실행(uid $uid)" '[[ "$(val runner_uid "$tmp/a.out")" == "$uid" ]]'
check "격리 선택 = 전용 계정 + 사용자 scope(래퍼 check·scope 시험 통과)" '[[ "$(val isolation "$tmp/a.out")" == dedicated-user+user-scope && "$(val isolation_reason "$tmp/a.out")" == none ]]'
check "실행 계획이 systemd-run --user --scope" '[[ "$(val launch_file "$tmp/a.out")" == /usr/bin/systemd-run ]]'
check "scope가 user@$uid.service/app.slice/awbs-<uuid>.scope 에 생김" '[[ "$(val scope_path_expected "$tmp/a.out")" =~ ^/user.slice/user-$uid.slice/user@$uid.service/app.slice/awbs-[0-9a-f-]{36}.scope$ && "$(val scope_members "$tmp/a.out")" -ge 1 ]]'
check "Agent 가짜 명령이 awbs-agent(uid $agent_uid)로 실행됨(래퍼 ci-run)" '[[ "$(val agent_uid_reported "$tmp/a.out")" == "$agent_uid" && ",$(val scope_member_uids "$tmp/a.out")," == *",$agent_uid,"* ]]'
echo
inject a

echo "== ② Runner 재시작 뒤 대조 (다른 서비스 $tag-b) =="
if [[ -e "$state" ]]; then
  cp "$state" "$tmp/probe.json.keep"   # 정리 끝날 때까지 상태 보존(probe가 finish 뒤 지움)
  svc b 120 -E NODE_ENV=production -E AWBS_AGENT_USER=awbs-agent -- "$node" "$runner_dir/scripts/service-scope-probe.ts" finish "$state" > "$tmp/b.out" 2>&1 || true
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
inject b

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
# 함수·서브셸을 거치지 않고 띄워 $!가 실제 프로세스(runuser 또는 timeout)가 되게 한다. 둘 다 받은 종료 신호를 자식(node)에게 넘긴다.
fake=(timeout 180 "$node" "$runner_dir/scripts/t1-fake-server.ts" "$srv/srv.key" "$srv/srv.crt" "$srv/port" "$tmp/run/heartbeat")
if ((rehearsal)); then "${fake[@]}" & else runuser -u "$user" -- "${fake[@]}" & fi
fake_pid=$!
for _ in $(seq 100); do [[ -s "$srv/port" ]] && break; sleep 0.1; done
port="$(cat "$srv/port" 2>/dev/null || true)"
[[ "$port" =~ ^[0-9]+$ ]] && pass "가짜 서버(시험 CA, 127.0.0.1:$port) 기동" || { fail "가짜 서버가 뜨지 않음($runner_dir/scripts/t1-fake-server.ts)"; port=9; }
data="$tmp/run/home"; install -d -o "$user" -g "$group" -m 0700 "$data"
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
[[ -n "${T1_HOLD:-}" ]] && sleep 30
kill -TERM "$pid" 2>/dev/null; wait "$pid"; echo "main_rc=$?"
echo "main_config_error=$(grep -c '설정 오류' "$1/main.log")"
echo "main_started=$(grep -c 'Runner 시작' "$1/main.log")"
EOS
chmod 0755 "$tmp/c.sh"
svc c 90 -E NODE_ENV=production -E NODE_EXTRA_CA_CERTS=/nonexistent/extra.pem -E T1_HOLD="$([[ "${T1_HOLD_AT:-}" == c ]] && echo 1)" \
  -p EnvironmentFile="$tmp/runner.env" -p LoadCredential=runner-token:"$cred/runner-token" \
  -p "UnsetEnvironment=NODE_EXTRA_CA_CERTS NODE_TLS_REJECT_UNAUTHORIZED NODE_OPTIONS AWBS_RUNNER_TOKEN" \
  -- /bin/bash "$tmp/c.sh" "$data" "$tmp/run/heartbeat" > "$tmp/c.out" 2>&1 || true
kill "$fake_pid" 2>/dev/null || true; wait "$fake_pid" 2>/dev/null || true; fake_pid=""
sed 's/^/    /' "$tmp/c.out"
[[ -r "$data/main.log" ]] && { echo "    (Runner 로그 마지막 5줄)"; tail -n 5 "$data/main.log" | sed 's/^/      /'; }
check "LoadCredential 파일이 서비스 계정에 읽힘" '[[ "$(val cred_readable "$tmp/c.out")" == yes ]]'
check "UnsetEnvironment가 NODE_EXTRA_CA_CERTS를 node 전에 지움" '[[ "$(val extra_ca_env "$tmp/c.out")" == absent ]]'
check "Runner 설정 판정(loadConfig, 엄격)이 자격 증명 파일을 받아들임(service-check = ok)" '[[ "$(val service_check "$tmp/c.out")" == "ok " ]]'
check "Runner(src/main.ts)가 설정 오류 없이 시작함(「Runner 시작」 로그, 「설정 오류」 0줄)" '[[ "$(val main_started "$tmp/c.out")" -ge 1 && "$(val main_config_error "$tmp/c.out")" == 0 ]]'
check "Runner가 CA 고정 https로 첫 heartbeat를 보냄(가짜 서버가 받음)" '[[ "$(val heartbeat "$tmp/c.out")" == received ]]'
echo
inject c

((rehearsal)) && echo "※ 사용자 systemd 리허설입니다. T-1 증명은 owner의 sudo 실행 결과로만 합니다."
echo "T-1 결과: PASS $passes / FAIL $fails"
((fails == 0))
