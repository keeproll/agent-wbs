#!/usr/bin/env bash
# T-1 스크립트 정리 시험(사용자 systemd 리허설, sudo 없음).
#   ① 정상·중간 실패·Ctrl+C(프로세스 그룹에 SIGINT)·SIGTERM 뒤 이번 실행이 만든 scope·Agent 프로세스·시험 작업 폴더·임시 서비스·임시 폴더·가짜 서버가 0개
#   ② 관계없는 같은 이름 패턴 자원(미리 만든 것 + 실행 도중에 만든 것: awbs-<uuid> scope, awbs-w3-t1-* · host-scope-* 폴더)은 그대로 남는다
#      (정리는 이번 실행이 기록한 것만 지운다. 차집합·패턴 삭제를 하지 않는다)
#   bash agent-runner/test/install/t1-cleanup-rehearsal.sh --node=<node 절대 경로>
# 이 PC에 Agent 전용 계정·래퍼·linger가 설치돼 있어야 한다. 유료 호출 없음. 미끼 자원은 이 시험이 만든 정확한 이름만 끝에 지운다.
set -uo pipefail
export LC_ALL=C
node=""
for a in "$@"; do case "$a" in --node=*) node="${a#*=}" ;; *) echo "알 수 없는 옵션: $a" >&2; exit 2 ;; esac; done
[[ "$node" == /* && -x "$node" ]] || { echo "--node=<절대 경로>" >&2; exit 2; }
script="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../deploy/install" && pwd)/t1-system-scope-check.sh"
uid="$(id -u)"
APP="/sys/fs/cgroup/user.slice/user-$uid.slice/user@$uid.service/app.slice"
WT=/srv/agentwbs/worktrees
agent_uid="$(id -u awbs-agent)"
work="$(mktemp -d)"
pass=0 fail=0
ok() { echo "PASS  $*"; pass=$((pass + 1)); }
bad() { echo "FAIL  $*"; fail=$((fail + 1)); }

# ---------- 미끼(관계없는 같은 패턴 자원). 이 시험이 만든 정확한 이름을 decoys 파일에 적고 끝에 그것만 지운다 ----------
decoys="$work/decoys"; : > "$decoys"
decoy_scope() { # awbs-<uuid> 사용자 scope + 그 안의 sleep
  local u; u="awbs-$(cat /proc/sys/kernel/random/uuid)"
  systemd-run --user --scope --quiet --collect --slice=app.slice --unit="$u" -- sleep 900 >/dev/null 2>&1 &
  for _ in $(seq 50); do [[ -e "$APP/$u.scope" ]] && break; sleep 0.1; done
  echo "scope $u" >> "$decoys"
}
decoy_dir() { mkdir -p "$WT/$1" && echo "decoy-file" > "$WT/$1/keep" && echo "dir $WT/$1" >> "$decoys"; }
decoys_alive() { # 모든 미끼가 그대로인가(scope는 살아 있는 프로세스까지)
  local kind v bad_n=0
  while read -r kind v; do
    if [[ "$kind" == scope ]]; then grep -qx 'populated 1' "$APP/$v.scope/cgroup.events" 2>/dev/null || { echo "      미끼 scope 사라짐: $v"; bad_n=$((bad_n + 1)); }
    else [[ -f "$v/keep" ]] || { echo "      미끼 폴더 사라짐: $v"; bad_n=$((bad_n + 1)); }; fi
  done < "$decoys"
  ((bad_n == 0))
}
remove_decoys() {
  local kind v
  while read -r kind v; do
    if [[ "$kind" == scope ]]; then echo 1 > "$APP/$v.scope/cgroup.kill" 2>/dev/null; else rm -rf -- "$v"; fi
  done < "$decoys"
  rm -rf "$work"
}
trap remove_decoys EXIT
decoy_scope
decoy_dir "awbs-w3-t1-999999-decoy"
decoy_dir "host-scope-decoy"
decoy_dir "host-perms-decoy"

snapshot() { # 지금 있는 것(미끼 제외): scope·시험 폴더·시험 서비스·임시 폴더·가짜 서버·Agent sleep
  { find "$APP" -maxdepth 1 -name 'awbs-*.scope' -printf 'scope %f\n' 2>/dev/null | sed 's/\.scope$//'
    find "$WT" -mindepth 1 -maxdepth 1 \( -name 'awbs-w3-t1-*' -o -name 'host-scope-*' -o -name 'host-perms-*' \) -printf "dir $WT/%f\n" 2>/dev/null
    systemctl --user list-units --all --no-legend 'awbs-w3-t1-*' 2>/dev/null | awk '{print "unit " $1}'
    find "$APP" -maxdepth 1 -name 'awbs-w3-t1-*' -printf 'cgroup %f\n' 2>/dev/null
    find /tmp -maxdepth 1 -name 'awbs-w3-t1-*' -printf 'tmp %f\n' 2>/dev/null
    pgrep -f 't1-fake-server\.ts' | sed 's/^/fake /'
    pgrep -u "$agent_uid" -x sleep | sed 's/^/agent-sleep /'
  } | grep -vxF -f "$decoys" | sort
}
# $1 이름 $2 기대 종료 코드 $3 신호(none|INT|TERM) $4 신호 보낼 때를 고르는 조건 나머지: 환경 변수
case_run() {
  local name="$1" want="$2" sig="$3" wait_for="$4"; shift 4
  snapshot > "$work/before"
  local log="$work/$name.log" pid rc
  # 비대화식 셸의 백그라운드 명령은 SIGINT가 「무시」로 시작해 bash가 trap을 걸 수 없다. 터미널처럼 기본 동작으로 되돌린 뒤 실행한다.
  # 자기 프로세스 그룹을 만든 뒤(pid 그대로) 실행한다. 그래서 "-$pid"가 터미널 Ctrl+C처럼 스크립트와 그 자식(systemd-run 등) 모두에게 간다.
  env "$@" python3 -c 'import os,signal,sys; os.setpgid(0, 0); signal.signal(signal.SIGINT, signal.SIG_DFL); os.execvp(sys.argv[1], sys.argv[1:])' \
    bash "$script" --user-mode-rehearsal --node="$node" > "$log" 2>&1 & pid=$!
  if [[ "$sig" != none ]]; then
    for _ in $(seq 1200); do eval "$wait_for" && break; kill -0 "$pid" 2>/dev/null || break; sleep 0.25; done
    # 실행 도중에 생긴 관계없는 자원: 같은 실행 번호 접두사 폴더(기록에는 없음)와 새 awbs scope
    decoy_dir "awbs-w3-t1-$pid-notmine"; decoy_scope
    kill -"$sig" -- "-$pid" 2>/dev/null   # 터미널 Ctrl+C처럼 프로세스 그룹 전체에
  fi
  for _ in $(seq 1600); do kill -0 "$pid" 2>/dev/null || break; sleep 0.25; done
  if kill -0 "$pid" 2>/dev/null; then bad "$name: 400초 안에 끝나지 않아 강제 종료"; kill -KILL -- "-$pid" 2>/dev/null; fi
  wait "$pid"; rc=$?
  sleep 1
  snapshot > "$work/after"
  local new; new="$(comm -13 "$work/before" "$work/after")"
  [[ "$rc" == "$want" ]] && ok "$name: 종료 코드 $rc" || { bad "$name: 종료 코드 $rc(기대 $want)"; tail -n 25 "$log" | sed 's/^/      /'; }
  grep -q '^정리: 남은 것 0$' "$log" && ok "$name: 스크립트가 「정리: 남은 것 0」" || bad "$name: 정리 줄: $(grep '^정리:' "$log")"
  [[ -z "$new" ]] && ok "$name: 바깥에서 센 새로 남은 것 0(미끼 제외)" || { bad "$name: 남은 것:"; printf '      %s\n' "$new"; }
  decoys_alive && ok "$name: 관계없는 미끼 scope·폴더 $(wc -l < "$decoys")개 그대로" || bad "$name: 미끼가 지워짐"
  if [[ -n "${WANT_LOG:-}" ]]; then grep -qF -- "$WANT_LOG" "$log" && ok "$name: 정리 보고에 「$WANT_LOG」" || bad "$name: 정리 보고에 「$WANT_LOG」 없음"; fi
  cp "$log" "${T1_CLEANUP_LOG_DIR:-$work}/t1-cleanup-$name.log" 2>/dev/null || true
}

pause="$work/paused"
case_run normal 0 none ''
case_run fail-after-a 9 none '' T1_FAIL_AT=a
case_run fail-after-c 9 none '' T1_FAIL_AT=c
rm -f "$pause"; case_run ctrlc-after-a 130 INT "[[ -e '$pause' ]]" T1_PAUSE_AT=a T1_PAUSE_FILE="$pause"
rm -f "$pause"; case_run term-after-b 143 TERM "[[ -e '$pause' ]]" T1_PAUSE_AT=b T1_PAUSE_FILE="$pause"
# 서비스 실행 도중 Ctrl+C: ①의 Agent scope가 막 생긴 순간(probe가 아직 도는 중) / ③의 가짜 서버가 뜬 순간
# 생성·기록 경계: 기록 쓰기 ENOSPC면 아무것도 만들지 않고, 정리는 그 정확한 경로가 없음을 확인해 보고한다
WANT_LOG="기록 실패로 만들지 않음(확인: 없음)" case_run ledger-enospc 1 none '' T1_FAULT=ledger-enospc
# 부분 쓰기: RLIMIT_FSIZE로 기록 줄의 마지막 줄바꿈 1바이트만 못 쓰게 → probe는 만들지 않고 멈추고, 정리는 줄바꿈 없는 마지막 줄도 읽어 확인한다
WANT_LOG="기록됨·실제로 없음(확인): /srv" case_run ledger-short 1 none '' T1_FAULT=ledger-short
WANT_LOG="마지막 줄이 줄바꿈 없이 끝났습니다(부분 쓰기)" case_run ledger-short-report 1 none '' T1_FAULT=ledger-short
# 폴더를 기록한 뒤·만들기 전에 SIGTERM: 기록은 있고 폴더는 없음 → 「기록됨·실제로 없음(확인)」
rm -f "$pause"; WANT_LOG="기록됨·실제로 없음(확인): /srv" case_run term-after-dir-record 143 TERM "[[ -e '$pause' ]]" T1_PROBE_PAUSE_FILE="$pause"
# (T1_HOLD_AT: 그 서비스를 30초 붙잡아 둔다. 신호는 서비스가 도는 동안 간다)
case_run ctrlc-during-a 130 INT "pgrep -u '$agent_uid' -x sleep >/dev/null" T1_HOLD_AT=a
case_run ctrlc-during-c 130 INT "pgrep -f 't1-fake-server\\.ts' >/dev/null" T1_HOLD_AT=c
echo
echo "정리 시험: PASS $pass / FAIL $fail"
((fail == 0))
