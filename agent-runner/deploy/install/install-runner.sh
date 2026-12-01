#!/usr/bin/env bash
# Agent WBS Runner 설치·업그레이드(설계 docs/ops/install-and-tls-design.md 2.3·4.3·4.5·6.1).
# 보통은 저장소 맨 위의 install.sh가 부른다:
#   sudo bash install.sh --prefix=/opt                  서버 + Runner
#   sudo bash install.sh --prefix=/opt --only=runner    Runner만
# 같은 명령이 처음 설치·다시 설치·업그레이드를 모두 한다. 기동·종료는 sudo systemctl start|restart|stop agent-wbs-runner.service
#
# 방식
#   (기본)       설치: 점검 → runtime → releases → etc → 옛 사용자 서비스 복구본·disable → 서비스 파일 설치·enable → 토큰 등록. 시작은 안 함
#   --dry-run    점검과 「무엇을 할지」만. 아무것도 바꾸지 않는다
#   --prepare    이행 준비(6.1 3단계): runtime·releases·etc·옛 Runner 복구본까지. 서비스 파일은 검증만, 옛 서비스·토큰은 그대로
#   --activate   이행 전환(6.1 7단계): 기본과 같다. 복구본 점검이 통과했는지 다시 본다
#
# Runner 옵션
#   --node-tarball=<파일> --node-shasums=<SHASUMS256.txt>   인터넷 없이 같은 공식 tarball 파일을 쓴다(둘 다 줘야 함)
#   --pnpm-tarball=<pnpm-12.16.1.tgz>                       인터넷 없이 pnpm 고정판을 쓴다(무결성 sha512 고정값과 대조)
#   --ca-file=<ca.crt>      서버 CA(기본: <prefix>/agent-wbs/share/ca.crt, 없으면 --tls-from 폴더의 ca.crt)
#   --web-port=<포트>        서버 https 포트(기본 8443). runner.env의 AWBS_URL을 처음 만들 때만 쓴다
#   --runner-env-from=<옛 .env>   비밀이 아닌 줄만 옮겨 올 옛 설정(기본: 옛 사용자 서비스의 --env-file, 없으면 <저장소>/agent-runner/.env)
#   --legacy-unit=<파일>     옛 사용자 서비스 파일(기본 <Runner 홈>/.config/systemd/user/awbs-runner.service)
#   --reissue-runner-token   토큰 파일이 있어도 다시 발급(새 것 먼저 저장, 옛 것 나중 폐기)
#   --no-enroll              토큰 등록 단계를 건너뛴다(나중에 sudo <prefix>/agent-wbs/bin/agent-wbs runner-enroll)
# 서버 전용 옵션(--import-secrets 등)은 받아서 무시한다(install.sh가 서버와 Runner에 같은 인자를 넘기기 때문).
#
# 규칙(서버 설치기와 같다): etc/는 없을 때만 만든다 · 두 번 실행해도 두 번째는 바뀌는 것이 없다 · 점검 실패면 아무것도 바꾸지 않는다
#   · 새 판은 <이름>.tmp에 다 만든 뒤 이름을 바꾸고 current 링크는 mv -T로 바꾼다 · 비밀 값은 출력하지 않는다
#   · Agent 전용 계정은 만들지 않고 확인만 한다(O-5) · sudo·래퍼·sudoers는 바꾸지 않는다
#
# 시험 전용 환경 변수(운영에서 쓰지 않는다): AWBS_TEST_OWNER, AWBS_TEST_SYSTEMD_DIR, AWBS_TEST_RUNNER_HOME,
#   AWBS_TEST_NODE_SHA256, AWBS_TEST_PNPM_INTEGRITY, AWBS_TEST_AGENT_EXEC, AWBS_TEST_BIN(가짜 명령 폴더, 필수),
#   AWBS_TEST_AGENT_CHECK(가짜 Agent 계정 전체 점검, 필수: 실제 check-agent-user.sh는 sudo 비밀번호를 묻기 때문)
#   하나라도 있으면 「시험 모드」: root가 아니어도 되고, 주인 이름·폴더만 그 값으로 바꾼다. 점검 자체는 그대로 한다.
set -euo pipefail
umask 077
export LC_ALL=C

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/../../.." && pwd)"

NODE_VERSION=26.13.0
NODE_DIST="node-v$NODE_VERSION-linux-x64"
# nodejs.org/dist/v26.13.0/SHASUMS256.txt 의 값(2026-11-28 확인). 받은 SHASUMS256.txt와 이 고정값이 모두 맞아야 한다.
NODE_SHA256=d28a96af6c38596f6d9d97c0ee531c13d238d757742387d1928de822d959e997
PNPM_VERSION=12.16.1
# registry.npmjs.org pnpm@12.16.1 dist.integrity(2026-11-28 확인)
PNPM_INTEGRITY='sha512-CR0d7nknV1Zhsl2rPCrjHK/BxU1rce1qZgDPDByxBDSkR+rhQBXxsj4ua+3u1535SpMuIWTSgyKA3OP7MvZW0Q=='
AGENT_USER=awbs-agent
AGENT_EXEC=/usr/local/libexec/awbs-agent-exec
UNIT=agent-wbs-runner.service
LEGACY_UNIT=awbs-runner.service
# 옛 .env에서 옮겨 오는 키(비밀 아님). AWBS_URL·AWBS_CA_FILE은 새로 쓰고, AWBS_RUNNER_TOKEN·AWBS_AGENT_USER는 옮기지 않는다.
ENV_KEYS='AWBS_HOME|LOG_LEVEL|AWBS_GITHUB_REPO|AWBS_GITHUB_MODE|AWBS_GITHUB_API_URL|AWBS_SYSTEM_DEPLOY_KEY_ID|AWBS_SYSTEM_SSH_AUTH_SOCK|AWBS_SYSTEM_SSH_KNOWN_HOSTS|AWBS_CLI_UPDATE|AWBS_CI_AUTO|AWBS_ATTEMPT_AUTO|AWBS_PLANNING_AUTO|AWBS_PLANNING_CLAUDE_MODEL|AWBS_PLANNING_CODEX_MODEL|AWBS_CALL_LIMIT|AWBS_AGENT_CALL_LIMIT|AWBS_AGENT_MAX_EFFORT'

prefix=/opt mode=install dry_run=0 node_tarball="" node_shasums="" pnpm_tarball="" ca_file="" tls_from=""
web_port=8443 env_from="" legacy_unit="" reissue=0 enroll=1
for arg in "$@"; do
  case "$arg" in
    --prefix=*) prefix="${arg#*=}" ;;
    --dry-run) dry_run=1 ;;
    --prepare) mode=prepare ;;
    --activate) mode=activate ;;
    --node-tarball=*) node_tarball="${arg#*=}" ;;
    --node-shasums=*) node_shasums="${arg#*=}" ;;
    --pnpm-tarball=*) pnpm_tarball="${arg#*=}" ;;
    --ca-file=*) ca_file="${arg#*=}" ;;
    --tls-from=*) tls_from="${arg#*=}" ;;
    --web-port=*) web_port="${arg#*=}" ;;
    --runner-env-from=*) env_from="${arg#*=}" ;;
    --legacy-unit=*) legacy_unit="${arg#*=}" ;;
    --reissue-runner-token) reissue=1 ;;
    --no-enroll) enroll=0 ;;
    --only=*) ;;
    --import-secrets=*|--new-secrets|--contract-change-checked|--skip-backup|--stack=*|--image-tag=*|--login-pin-file=*|--ask-login-pin) ;;
    -h|--help) sed -n '2,32p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "알 수 없는 옵션: $arg (--help)" >&2; exit 2 ;;
  esac
done

say() { printf '%s\n' "$*"; }
die() { printf '실패: %s\n' "$*" >&2; exit "${2:-1}"; }
changes=0
changed() { changes=$((changes + 1)); say "  바꿈: $*"; }
kept() { say "  그대로: $*"; }

test_mode=0
[[ -n "${AWBS_TEST_OWNER:-}${AWBS_TEST_SYSTEMD_DIR:-}${AWBS_TEST_RUNNER_HOME:-}" ]] && test_mode=1
OWNER="${AWBS_TEST_OWNER:-root}"
OWNER_GROUP="$(id -gn "$OWNER")"
SYSTEMD_DIR="${AWBS_TEST_SYSTEMD_DIR:-/etc/systemd/system}"
# 시험 모드에서 Runner 계정 명령(systemctl --user 등)도 가짜 명령 폴더를 먼저 보게 한다. 왜: 시험이 실제 사용자 systemd를 건드리면 안 된다.
TEST_BIN=""
if ((test_mode)); then TEST_BIN="${AWBS_TEST_BIN:-}"; [[ -n "$TEST_BIN" && -x "$TEST_BIN/systemctl" ]] || die "시험 모드는 AWBS_TEST_BIN(가짜 systemctl이 있는 폴더)을 정해야 합니다." 2; fi
((test_mode)) && { NODE_SHA256="${AWBS_TEST_NODE_SHA256:-$NODE_SHA256}"; PNPM_INTEGRITY="${AWBS_TEST_PNPM_INTEGRITY:-$PNPM_INTEGRITY}"; AGENT_EXEC="${AWBS_TEST_AGENT_EXEC:-$AGENT_EXEC}"; }
((test_mode)) && say "※ 시험 모드(AWBS_TEST_*): 주인 $OWNER, 서비스 파일 폴더 $SYSTEMD_DIR"
[[ "$web_port" =~ ^[0-9]{2,5}$ ]] || die "--web-port 형식: $web_port" 2
[[ -z "$node_tarball$node_shasums" || ( -n "$node_tarball" && -n "$node_shasums" ) ]] || die "--node-tarball 과 --node-shasums 는 함께 줍니다." 2
if ((test_mode == 0)); then [[ $EUID == 0 ]] || die "sudo로 실행하세요: sudo bash install.sh --prefix=$prefix --only=runner" 2; fi

# Runner 계정 = sudo를 부른 사람(설계 4.1: 실행 계정은 keeproll 그대로)
if [[ $EUID == 0 ]]; then
  runner_user="${SUDO_USER:-}"
  [[ -n "$runner_user" && "$runner_user" != root ]] || die "sudo로 실행해야 합니다(root 셸에서 직접 실행하면 Runner 계정을 알 수 없음)." 2
else
  runner_user="$(id -un)"
fi
runner_uid="$(id -u "$runner_user")"
runner_group="$(id -gn "$runner_user")"
runner_home="$(getent passwd "$runner_user" | cut -d: -f6)"
if ((test_mode)); then
  [[ -n "${AWBS_TEST_RUNNER_HOME:-}" ]] || die "시험 모드는 AWBS_TEST_RUNNER_HOME을 정해야 합니다(실제 홈의 ~/.agentwbs·사용자 서비스를 건드리지 않게)." 2
  runner_home="$AWBS_TEST_RUNNER_HOME"
fi
[[ -n "$legacy_unit" ]] || legacy_unit="$runner_home/.config/systemd/user/$LEGACY_UNIT"

P="$prefix/agent-runner"
RT_DIR="$P/runtime/$NODE_DIST"
work="$(mktemp -d)"; chmod 0711 "$work"
trap 'rm -rf "$work"' EXIT

# Runner 계정으로 실행한다(빈 환경 + 필요한 것만). root가 아니면(시험) 그대로.
as_runner() {
  local base=(env -i "PATH=${TEST_BIN:+$TEST_BIN:}${RUN_PATH:-/usr/local/bin:/usr/bin:/bin}" "HOME=$runner_home" "XDG_RUNTIME_DIR=/run/user/$runner_uid" LANG=C.UTF-8)
  ((test_mode)) && base+=("FAKE_STATE=${FAKE_STATE:-}" "AWBS_TEST_SYSTEMD_DIR=$SYSTEMD_DIR" "FAKE_AGENT_CHECK=${FAKE_AGENT_CHECK:-}")
  if [[ $EUID == 0 ]]; then runuser -u "$runner_user" -- "${base[@]}" "$@"; else "${base[@]}" "$@"; fi
}
user_systemctl() { as_runner systemctl --user "$@"; }
env_value() { [[ -r "$1" ]] || return 0; sed -n "s/^$2=//p" "$1" | tail -n1; }
# 폴더 내용 지문: 일반 파일은 sha256, 링크는 가리키는 곳. 대조는 다시 만들어 글자 그대로 비교한다(링크 폴더가 있어 sha256sum --check를 못 씀).
fingerprint() { (cd "$1" && { find . -type f ! -name MANIFEST.sha256 -print0 | sort -z | xargs -0 -r sha256sum; find . -type l -printf 'link %p -> %l\n' | sort; }); }
same_print() { [[ -r "$2" ]] && cmp -s <(fingerprint "$1") "$2"; } # $1 폴더 $2 지문 파일

say "Agent WBS Runner 설치: prefix=$prefix 방식=$mode$([[ $dry_run == 1 ]] && echo ' (dry-run)') Runner 계정=$runner_user 저장소=$repo"

# ================= 1. 점검(prefix 아래는 아무것도 바꾸지 않는다) =================
fails=()
fail() { fails+=("$*"); say "  FAIL $*"; }
ok() { say "  OK   $*"; }
say "1. 점검"
case "$prefix" in /*) ;; *) fail "prefix는 절대 경로여야 합니다: $prefix" ;; esac
if [[ "$prefix" == *"/../"* || "$prefix" == *"/.." || "$prefix" == *"/./"* || "$prefix" == */ && "$prefix" != / ]]; then fail "prefix에 ..·.·끝의 / 를 쓰지 마세요: $prefix"; fi
if [[ "$prefix" =~ ^/mnt/[A-Za-z](/|$) ]]; then fail "prefix가 Windows 드라이브(/mnt/<드라이브>)입니다. 리눅스 권한이 지켜지지 않습니다: $prefix"
else
  probe="$prefix"; while [[ ! -e "$probe" ]]; do probe="$(dirname "$probe")"; done
  fstype="$(findmnt -n -o FSTYPE -T "$probe" 2>/dev/null || echo unknown)"
  case "$fstype" in
    9p|v9fs|drvfs|fuseblk|vfat|exfat|msdos|ntfs|ntfs3|cifs|smb3|smbfs) fail "prefix의 파일시스템($fstype)은 리눅스 권한을 지키지 못합니다: $prefix" ;;
    *) ok "prefix 위치 $prefix (파일시스템 $fstype)" ;;
  esac
fi
[[ -d /run/systemd/system ]] && command -v systemctl >/dev/null && ok "systemd" || fail "systemd가 없습니다"
for c in curl tar xz sha256sum openssl git; do command -v "$c" >/dev/null || fail "$c 이(가) 없습니다"; done
if [[ $EUID == 0 ]]; then command -v runuser >/dev/null || fail "runuser가 없습니다"; fi

# linger: Agent scope를 만드는 사용자 systemd가 로그인 없이도 떠 있어야 한다(4.2)
[[ "$(loginctl show-user "$runner_user" -p Linger --value 2>/dev/null)" == yes ]] && ok "linger 켜짐($runner_user)" ||
  fail "linger가 꺼져 있습니다. owner 명령: sudo loginctl enable-linger $runner_user"

# Agent 전용 계정: 만들지 않고 확인만(O-5). Runner가 실행 직전마다 하는 것과 같은 확인(래퍼 check)을 Runner 계정으로 한다.
if getent passwd "$AGENT_USER" >/dev/null; then ok "Agent 전용 계정 $AGENT_USER 있음"; else fail "Agent 전용 계정 $AGENT_USER 이(가) 없습니다. agent-runner/docs/OWNER-RUNBOOK.md 2단계(setup-agent-user.sh)를 먼저 하세요"; fi
if [[ -x "$AGENT_EXEC" && "$(stat -c '%u' "$AGENT_EXEC")" == 0 && "$(stat -c '%a' "$AGENT_EXEC")" =~ ^[0-7][0-5][0-5]$ ]]; then ok "실행 래퍼 $AGENT_EXEC (root 소유, 남이 못 씀)"
else fail "실행 래퍼 $AGENT_EXEC 가 없거나 root 소유가 아니거나 남이 쓸 수 있습니다(OWNER-RUNBOOK.md 2단계)"; fi
if [[ "$(as_runner sudo -n -u "$AGENT_USER" -- "$AGENT_EXEC" check 2>/dev/null)" == ok ]]; then ok "래퍼 check(Runner 계정 → $AGENT_USER, 비밀번호 없이) = ok"
else fail "래퍼 check가 ok가 아닙니다(sudoers·/run/WSL 보호 확인). 자세히: bash agent-runner/scripts/isolation/check-agent-user.sh"; fi
# 전체 점검(리뷰 6): 설치 때는 기존 check-agent-user.sh를 Runner 계정으로 그대로 돌린다(계정 정보·추가 그룹·sudo 정책·홈/Docker/WSL 접근 등).
#   FAIL이 하나라도 있으면(또는 확인하지 못하면) 설치하지 않는다. WARN은 보여 주기만 한다.
#   이 점검은 「Agent 계정으로 해 보기」에 sudo를 쓰므로 비밀번호를 물을 수 있다(install.sh를 sudo로 실행한 같은 터미널).
#   서비스 시작마다(preflight)는 지금처럼 가벼운 래퍼 check만 한다(Runner도 실행 직전마다 같은 check를 한다).
agent_check="$repo/agent-runner/scripts/isolation/check-agent-user.sh"
if ((test_mode)); then agent_check="${AWBS_TEST_AGENT_CHECK:?시험 모드는 AWBS_TEST_AGENT_CHECK(가짜 전체 점검)를 정해야 합니다(실제 점검은 sudo 비밀번호를 물음)}"; fi
say "  Agent 전용 계정 전체 점검: $agent_check (Runner 계정 $runner_user로, sudo 비밀번호를 물을 수 있음)"
ac_rc=0; ac_out="$(as_runner bash "$agent_check" 2>&1)" || ac_rc=$?
ac_fail="$(grep -c '^FAIL' <<<"$ac_out" || true)"; ac_warn="$(grep -c '^WARN' <<<"$ac_out" || true)"; ac_pass="$(grep -c '^PASS' <<<"$ac_out" || true)"
grep -E '^(FAIL|WARN)' <<<"$ac_out" | sed 's/^/       /' || true
if ((ac_rc == 0 && ac_fail == 0 && ac_pass > 0)); then ok "Agent 전용 계정 전체 점검: PASS $ac_pass, WARN $ac_warn(표시만), FAIL 0"
else fail "Agent 전용 계정 전체 점검 실패(FAIL $ac_fail, 종료 코드 $ac_rc). 위 FAIL 줄을 고친 뒤 다시 실행하세요(자세히: bash agent-runner/scripts/isolation/check-agent-user.sh)"; fi

# 저장소: 커밋하지 않은 변경이 있으면 멈춘다(판 이름 = 커밋)
commit="" commit_full=""
if dirty="$(as_runner git -C "$repo" status --porcelain 2>/dev/null)"; then
  [[ -z "$dirty" ]] && ok "저장소에 커밋하지 않은 변경 없음" || fail "저장소에 커밋하지 않은 변경이 있습니다(git status). 커밋한 뒤 다시 실행하세요."
  commit="$(as_runner git -C "$repo" rev-parse --short HEAD)"; commit_full="$(as_runner git -C "$repo" rev-parse HEAD)"
else fail "git 저장소를 읽을 수 없습니다: $repo"; fi

# runtime(node 공식 배포본 + pnpm 고정판, 2.3). 받은 파일은 임시 폴더에만 둔다.
have_runtime=0
if [[ -d "$RT_DIR" ]]; then
  if same_print "$RT_DIR" "$P/runtime/$NODE_DIST.sha256"; then have_runtime=1; ok "runtime $NODE_DIST 이미 있음(지문 같음)"
  else fail "runtime $RT_DIR 가 있는데 지문이 맞지 않습니다. 손으로 확인하세요(지우지 않음)."; fi
else
  tarball="$work/$NODE_DIST.tar.xz" shasums="$work/SHASUMS256.txt"
  if [[ -n "$node_tarball" ]]; then
    [[ -r "$node_tarball" && -r "$node_shasums" ]] && cp "$node_tarball" "$tarball" && cp "$node_shasums" "$shasums" || fail "--node-tarball/--node-shasums 파일을 읽을 수 없습니다"
  else
    say "  내려받기(https만): https://nodejs.org/dist/v$NODE_VERSION/"
    curl -fsSL --proto '=https' --tlsv1.2 --max-time 300 -o "$shasums" "https://nodejs.org/dist/v$NODE_VERSION/SHASUMS256.txt" &&
      curl -fsSL --proto '=https' --tlsv1.2 --max-time 600 -o "$tarball" "https://nodejs.org/dist/v$NODE_VERSION/$NODE_DIST.tar.xz" ||
      fail "node 배포본을 내려받지 못했습니다. 인터넷이 없으면 --node-tarball·--node-shasums로 같은 공식 파일을 주세요"
  fi
  if [[ -s "$tarball" && -s "$shasums" ]]; then
    got="$(sha256sum "$tarball" | cut -d' ' -f1)"
    listed="$(awk -v f="$NODE_DIST.tar.xz" '$2 == f { print $1 }' "$shasums")"
    if [[ "$got" == "$listed" && "$got" == "$NODE_SHA256" ]]; then ok "node 배포본 sha256 = SHASUMS256.txt = 고정값"
    else fail "node 배포본 sha256이 맞지 않습니다(SHASUMS256.txt $([[ "$got" == "$listed" ]] && echo 같음 || echo 다름), 고정값 $([[ "$got" == "$NODE_SHA256" ]] && echo 같음 || echo 다름)). 설치하지 않습니다"; fi
  fi
  if [[ -n "$pnpm_tarball" ]]; then
    if [[ -r "$pnpm_tarball" ]] && [[ "sha512-$(openssl dgst -sha512 -binary "$pnpm_tarball" | base64 -w0)" == "$PNPM_INTEGRITY" ]]; then ok "pnpm 묶음 무결성 = 고정값($PNPM_VERSION)"
    else fail "--pnpm-tarball 무결성(sha512)이 pnpm@$PNPM_VERSION 고정값과 다릅니다"; fi
  fi
fi

# 서버 CA(공개). 없으면 Runner가 서버를 믿을 수 없다(5.5 CA 고정).
if [[ -z "$ca_file" ]]; then
  if [[ -r "$prefix/agent-wbs/share/ca.crt" ]]; then ca_file="$prefix/agent-wbs/share/ca.crt"
  elif [[ -n "$tls_from" ]]; then ca_file="$tls_from/ca.crt"
  elif [[ $test_mode == 0 && -r "$runner_home/awbs-tls/ca.crt" ]]; then ca_file="$runner_home/awbs-tls/ca.crt"; fi
fi
if [[ -e "$P/etc/ca.crt" ]]; then
  ok "etc/ca.crt 이미 있음(그대로 둠)"
  [[ -z "$ca_file" ]] || cmp -s "$ca_file" "$P/etc/ca.crt" || say "  참고: $ca_file 와 etc/ca.crt가 다릅니다. CA 교체는 agent-wbs replace-ca로 합니다(덮어쓰지 않음)."
elif [[ -z "$ca_file" || ! -r "$ca_file" ]]; then fail "서버 CA 파일이 없습니다. --ca-file=<ca.crt> 로 주세요"
elif openssl x509 -in "$ca_file" -noout -ext basicConstraints 2>/dev/null | grep -q 'CA:TRUE'; then ok "서버 CA $ca_file (CA:TRUE)"
else fail "서버 CA 파일이 CA 인증서가 아닙니다: $ca_file"; fi

# 옛 사용자 서비스(awbs-runner.service)와 복구본(6.1 3-1)
legacy=0 legacy_commit="" legacy_repo="" legacy_node="" legacy_env=""
if [[ -e "$legacy_unit" ]]; then
  legacy=1
  wd="$(sed -n 's/^WorkingDirectory=//p' "$legacy_unit" | tail -n1)"
  es="$(sed -n 's/^ExecStart=//p' "$legacy_unit" | tail -n1)"
  legacy_node="${es%% *}"
  legacy_env="$(grep -oE -- '--env-file=[^ ]+' <<<"$es" | head -n1 | cut -d= -f2-)"
  legacy_repo="$(dirname "$wd")"
  if [[ "$wd" == */agent-runner && -d "$legacy_repo/.git" || -f "$legacy_repo/.git" ]] && [[ "$legacy_node" == /*/bin/node && -x "$legacy_node" ]]; then
    legacy_commit="$(as_runner git -C "$legacy_repo" rev-parse --short HEAD 2>/dev/null || true)"
    if [[ -n "$(as_runner git -C "$legacy_repo" status --porcelain -- agent-runner 2>/dev/null)" ]]; then
      fail "옛 Runner 저장소의 agent-runner/에 커밋하지 않은 변경이 있습니다($legacy_repo). 복구본이 실제로 돌던 코드와 달라집니다"
    else ok "옛 사용자 서비스 $legacy_unit → 옛 커밋 $legacy_commit, 옛 node $legacy_node"; fi
  else fail "옛 사용자 서비스 파일을 읽지 못했습니다(WorkingDirectory·ExecStart 모양): $legacy_unit"; fi
  [[ -n "$legacy_env" && -r "$legacy_env" ]] || fail "옛 서비스의 --env-file을 찾지 못했습니다: ${legacy_env:-없음}"
  if [[ "$mode" == activate ]]; then
    same_print "$P/var/legacy/$legacy_commit" "$P/var/legacy/$legacy_commit/MANIFEST.sha256" &&
      ok "옛 Runner 복구본 점검 통과(var/legacy/$legacy_commit)" || fail "옛 Runner 복구본이 없거나 지문이 맞지 않습니다. --prepare를 먼저 하세요(되돌릴 수단 없이 전환하지 않음)"
  fi
else
  ok "옛 사용자 서비스 파일 없음($legacy_unit)"
fi
[[ -n "$env_from" ]] || { [[ -n "$legacy_env" ]] && env_from="$legacy_env" || env_from="$repo/agent-runner/.env"; }

# 설정 파일 금지 줄(5.5, T-9)
if [[ -e "$P/etc/runner.env" ]]; then
  if bad="$(grep -oE '^[[:space:]]*(export[[:space:]]+)?(NODE_EXTRA_CA_CERTS|NODE_TLS_REJECT_UNAUTHORIZED|NODE_OPTIONS|AWBS_RUNNER_TOKEN)[[:space:]]*=' "$P/etc/runner.env" | tr -d ' =' | sed 's/^export//' | sort -u | tr '\n' ' ')" && [[ -n "$bad" ]]; then
    fail "etc/runner.env 에 둘 수 없는 줄이 있습니다: $bad"
  else ok "etc/runner.env 이미 있음(그대로 둠), 금지 줄 없음"; fi
fi
if [[ -e "$P/etc/install.env" ]]; then
  [[ "$(env_value "$P/etc/install.env" RUNNER_USER)" == "$runner_user" ]] && ok "etc/install.env 의 Runner 계정 = $runner_user" ||
    fail "etc/install.env 의 Runner 계정이 지금 실행한 사람($runner_user)과 다릅니다"
fi

if ((${#fails[@]})); then say ""; say "점검 실패 ${#fails[@]}건. 아무것도 바꾸지 않았습니다."; exit 3; fi

say ""
say "할 일:"
say "  - runtime $NODE_DIST + pnpm $PNPM_VERSION $( ((have_runtime)) && echo '(있음)' || echo '(만들기)'), releases/$commit, current → $commit"
say "  - etc/(runner.env·ca.crt·install.env, 있으면 그대로), etc/secrets/"
((legacy)) && say "  - 옛 Runner 복구본 var/legacy/$legacy_commit$([[ "$mode" != prepare ]] && echo ", 옛 사용자 서비스 $LEGACY_UNIT disable --now")"
case "$mode" in
  prepare) say "  - 서비스 파일은 검증만(systemd-analyze verify). 설치·enable·토큰 등록 안 함" ;;
  *) say "  - $SYSTEMD_DIR/$UNIT 설치 → daemon-reload → enable(시작은 안 함)$( ((enroll)) && echo ' → 토큰 등록(서버가 켜져 있을 때)')" ;;
esac
if ((dry_run)); then say ""; say "dry-run: 여기서 멈춥니다(바뀐 것 0)."; exit 0; fi

# ================= 2. 변경 =================
say ""
say "2. 폴더"
mkdir_mode() { # $1 경로 $2 주인:그룹 $3 권한
  if [[ ! -d "$1" ]]; then install -d -o "${2%%:*}" -g "${2##*:}" -m "$3" "$1"; changed "폴더 $1"; return; fi
  local want="${2%%:*} ${2##*:} $3" got; got="$(stat -c '%U %G %a' "$1")"
  [[ "$got" == "$want" ]] || { chown "$2" "$1"; chmod "$3" "$1"; changed "폴더 권한 $1 ($got → $want)"; }
}
[[ -d "$prefix" ]] || { install -d -m 0755 "$prefix"; changed "폴더 $prefix"; }
for d in "$P" "$P/bin" "$P/runtime" "$P/releases" "$P/etc" "$P/var"; do mkdir_mode "$d" "$OWNER:$OWNER_GROUP" 755; done
mkdir_mode "$P/var/legacy" "$OWNER:$OWNER_GROUP" 755
mkdir_mode "$P/etc/secrets" "$OWNER:$OWNER_GROUP" 700

say "3. runtime(runtime/$NODE_DIST, root 소유)"
if ((have_runtime)); then kept "runtime/$NODE_DIST"
else
  tmp_rt="$RT_DIR.tmp"; rm -rf "$tmp_rt"; install -d -m 0755 "$tmp_rt"
  tar -xJf "$tarball" -C "$tmp_rt" --strip-components=1 --no-same-owner
  for f in node npm npx; do [[ -e "$tmp_rt/bin/$f" ]] || die "배포본에 bin/$f 가 없습니다"; done
  npm_args=(install --global --prefix "$tmp_rt" --ignore-scripts --no-fund --no-audit --no-update-notifier --loglevel=error --cache "$work/npm-cache")
  if [[ -n "$pnpm_tarball" ]]; then
    PATH="$tmp_rt/bin:/usr/bin:/bin" "$tmp_rt/bin/npm" "${npm_args[@]}" --offline "$pnpm_tarball" >/dev/null
  else
    PATH="$tmp_rt/bin:/usr/bin:/bin" "$tmp_rt/bin/npm" "${npm_args[@]}" --registry=https://registry.npmjs.org "pnpm@$PNPM_VERSION" >/dev/null
  fi
  got="$(PATH="$tmp_rt/bin:/usr/bin:/bin" "$tmp_rt/bin/pnpm" --version 2>/dev/null || true)"
  [[ "$got" == "$PNPM_VERSION" ]] || { rm -rf "$tmp_rt"; die "runtime의 pnpm 버전이 $PNPM_VERSION 이 아닙니다: ${got:-실행 불가}"; }
  chown -R "$OWNER:$OWNER_GROUP" "$tmp_rt"; chmod -R go-w,a+rX "$tmp_rt"
  fingerprint "$tmp_rt" > "$P/runtime/$NODE_DIST.sha256.new"
  mv -T "$tmp_rt" "$RT_DIR"; mv -f "$P/runtime/$NODE_DIST.sha256.new" "$P/runtime/$NODE_DIST.sha256"
  chown "$OWNER:$OWNER_GROUP" "$P/runtime/$NODE_DIST.sha256"; chmod 0644 "$P/runtime/$NODE_DIST.sha256"
  changed "runtime/$NODE_DIST (node $NODE_VERSION 공식 배포본 + pnpm $PNPM_VERSION)"
fi
if [[ "$(readlink "$P/runtime/current" 2>/dev/null)" == "$NODE_DIST" ]]; then kept "runtime/current → $NODE_DIST"
else ln -sfn "$NODE_DIST" "$P/runtime/current.tmp" && mv -T "$P/runtime/current.tmp" "$P/runtime/current"; changed "runtime/current → $NODE_DIST"; fi
RT="$P/runtime/current/bin"
RUN_PATH="$RT:/usr/local/bin:/usr/bin:/bin"

say "4. 판(releases/$commit)"
source_of() { # $1 저장소 $2 커밋 $3 풀 폴더(Runner 계정 소유) → agent-runner 소스
  as_runner sh -c 'git -C "$1" archive "$2" agent-runner | tar -x -C "$3"' _ "$1" "$2" "$3"
}
rel="$P/releases/$commit"
src="$work/src"; install -d -o "$runner_user" -g "$runner_group" -m 0700 "$src"
source_of "$repo" HEAD "$src"
(cd "$src/agent-runner" && find . -type f -print0 | sort -z | xargs -0 sha256sum) > "$work/SOURCE.sha256"
if [[ -d "$rel" ]]; then
  if cmp -s "$work/SOURCE.sha256" "$rel/SOURCE.sha256" && same_print "$rel" "$rel/MANIFEST.sha256"; then kept "releases/$commit (내용 지문 같음)"
  else die "releases/$commit 가 이미 있는데 내용이 다릅니다. 손으로 확인하세요(지우지 않음)."; fi
else
  say "  운영 의존성 설치(Runner 계정, runtime의 pnpm, --prod --frozen-lockfile)"
  (cd "$src/agent-runner" && as_runner env "PATH=$RUN_PATH" pnpm install --prod --frozen-lockfile --prefer-offline --reporter=silent) || die "pnpm install 실패"
  rm -rf "$rel.tmp"; cp -a "$src/agent-runner" "$rel.tmp"
  cp "$work/SOURCE.sha256" "$rel.tmp/SOURCE.sha256"
  printf 'commit=%s\nnode=%s\npnpm=%s\n' "$commit_full" "$NODE_VERSION" "$PNPM_VERSION" > "$rel.tmp/RELEASE"
  fingerprint "$rel.tmp" > "$work/MANIFEST.sha256"; mv "$work/MANIFEST.sha256" "$rel.tmp/MANIFEST.sha256"
  chown -R "$OWNER:$OWNER_GROUP" "$rel.tmp"; chmod -R go-w,a+rX "$rel.tmp"
  mv -T "$rel.tmp" "$rel"; changed "releases/$commit"
fi

say "5. 설정(etc/) — 있으면 덮어쓰지 않는다"
put_new() { # $1 원본 $2 대상 $3 권한 — 없을 때만
  install -o "$OWNER" -g "$OWNER_GROUP" -m "$3" "$1" "$2.new.$$"
  mv -n "$2.new.$$" "$2"; [[ ! -e "$2.new.$$" ]] || { rm -f "$2.new.$$"; die "이미 생긴 파일이 있어 멈춤: $2"; }
}
if [[ -e "$P/etc/ca.crt" ]]; then kept "etc/ca.crt"; else put_new "$ca_file" "$P/etc/ca.crt" 0644; changed "etc/ca.crt ← $ca_file"; fi
if [[ -e "$P/etc/install.env" ]]; then kept "etc/install.env"
else
  printf '# install.sh가 적은 값(비밀 아님). agent-wbs-runner가 읽는다.\nRUNNER_USER=%s\nRUNNER_UID=%s\nRUNNER_HOME=%s\n' "$runner_user" "$runner_uid" "$runner_home" > "$work/install.env"
  put_new "$work/install.env" "$P/etc/install.env" 0644; changed "etc/install.env"
fi
if [[ -e "$P/etc/runner.env" ]]; then kept "etc/runner.env"
else
  t="$work/runner.env" moved=() skipped=()
  {
    say "# Agent WBS Runner 설정(비밀 아님). install.sh가 처음 한 번 만들었다. 다시 설치해도 덮어쓰지 않는다."
    say "# Runner 토큰은 여기 넣지 않는다(etc/secrets/runner-token → systemd LoadCredential). NODE_EXTRA_CA_CERTS·NODE_TLS_REJECT_UNAUTHORIZED·NODE_OPTIONS도 두지 않는다."
    say "# 유료 AI 호출 한도 AWBS_CALL_LIMIT: 줄이 없거나 0이면 AI 실행 꺼짐, 0 이상 정수면 그 누적 횟수까지, unlimited(소문자 그대로)면 한도 없음."
    say "#   한도 없음이어도 장부(AWBS_HOME/paid-calls.json)는 모든 호출을 기록하고, 최대 Effort(AWBS_AGENT_MAX_EFFORT)·하위 Agent 차단은 그대로다. 빈 값·다른 글은 시작 오류."
    say "AWBS_URL=https://127.0.0.1:$web_port"
    say "AWBS_CA_FILE=$P/etc/ca.crt"
  } > "$t"
  home_line=0
  if [[ -r "$env_from" ]]; then
    while IFS= read -r line || [[ -n "$line" ]]; do
      [[ "$line" =~ ^[[:space:]]*(#|$) ]] && continue
      key="${line%%=*}"
      if [[ "$line" =~ ^($ENV_KEYS)= ]]; then
        [[ -n "${line#*=}" ]] || continue
        say "$line" >> "$t"; moved+=("$key"); [[ "$key" == AWBS_HOME ]] && home_line=1
      else skipped+=("$key"); fi
    done < "$env_from"
  fi
  ((home_line)) || say "AWBS_HOME=$runner_home/.agentwbs" >> "$t"
  put_new "$t" "$P/etc/runner.env" 0644
  changed "etc/runner.env (AWBS_URL=https://127.0.0.1:$web_port$([[ -r "$env_from" ]] && echo ", 옛 설정 $env_from 에서 옮긴 키: ${moved[*]:-없음} / 옮기지 않은 키: ${skipped[*]:-없음}"))"
fi

say "6. 관리 명령(bin/)"
for f in agent-wbs-runner uninstall.sh; do
  if [[ -e "$P/bin/$f" ]] && cmp -s "$rel/deploy/install/$f" "$P/bin/$f"; then kept "bin/$f"
  else install -o "$OWNER" -g "$OWNER_GROUP" -m 0755 "$rel/deploy/install/$f" "$P/bin/.$f.new" && mv -f "$P/bin/.$f.new" "$P/bin/$f"; changed "bin/$f"; fi
done

say "7. 서비스와 같은 PATH·같은 계정의 준비 점검(2.3 3번)"
for f in node npm npx pnpm; do
  got="$(as_runner env "PATH=$RUN_PATH" sh -c 'command -v "$1"' _ "$f")"
  [[ "$got" == "$RT/$f" ]] || die "$f 가 runtime 안에서 찾아지지 않습니다(찾은 곳: ${got:-없음}). 서비스 파일을 설치하지 않습니다."
done
say "  node $(as_runner "$RT/node" --version), npm $(as_runner env "PATH=$RUN_PATH" npm --version), npx $(as_runner env "PATH=$RUN_PATH" npx --version), pnpm $(as_runner env "PATH=$RUN_PATH" pnpm --version) — 모두 $RT 안"
# Runner 설정 엄격 판정(W4 loadConfig). 토큰은 아직 없을 수 있으므로 형식만 맞는 시험 토큰 파일(Runner 계정 0600)로 나머지를 본다.
probe_dir="$(as_runner mktemp -d)"
as_runner sh -c 'umask 077; head -c 48 /dev/urandom | od -An -tx1 | tr -d " \n" > "$1/token"' _ "$probe_dir"
# runner.env는 node --env-file로 읽는다(이미 있는 환경 변수는 바꾸지 않음). 금지 줄은 1단계에서 이미 거부했다.
if ! out="$(cd "$rel" && as_runner env "PATH=$RUN_PATH" NODE_ENV=production AWBS_AGENT_USER="$AGENT_USER" "AWBS_RUNNER_TOKEN_FILE=$probe_dir/token" \
    "$RT/node" --env-file="$P/etc/runner.env" scripts/service-check.ts 2>&1)"; then
  as_runner rm -rf "$probe_dir"; printf '%s\n' "$out" | sed 's/^/       /'; die "Runner 설정 점검 실패(etc/runner.env 확인). 서비스 파일을 설치하지 않습니다."
fi
as_runner rm -rf "$probe_dir"
ok "Runner 설정 엄격 판정 통과(scripts/service-check.ts, 토큰 제외)"

if [[ "$(readlink "$P/current" 2>/dev/null)" == "releases/$commit" ]]; then kept "current → releases/$commit"
else old_cur="$(readlink "$P/current" 2>/dev/null || true)"; ln -sfn "releases/$commit" "$P/current.tmp" && mv -T "$P/current.tmp" "$P/current"; changed "current → releases/$commit (전: ${old_cur:-없음})"; fi

if ((legacy)); then
  say "8. 옛 Runner 복구본(var/legacy/$legacy_commit, 6.1 3-1)"
  L="$P/var/legacy/$legacy_commit"
  if same_print "$L" "$L/MANIFEST.sha256"; then kept "var/legacy/$legacy_commit (지문 같음)"
  else
    [[ ! -e "$L" ]] || die "var/legacy/$legacy_commit 가 있는데 지문이 맞지 않습니다. 손으로 확인하세요(지우지 않음)."
    lsrc="$work/legacy-src"; install -d -o "$runner_user" -g "$runner_group" -m 0700 "$lsrc"
    source_of "$legacy_repo" "$legacy_commit" "$lsrc"
    old_node_dir="$(dirname "$(dirname "$legacy_node")")"
    say "  옛 운영 의존성 설치(옛 node $(as_runner "$legacy_node" --version), --prod --frozen-lockfile)"
    (cd "$lsrc/agent-runner" && as_runner env "PATH=$old_node_dir/bin:$RUN_PATH" "$RT/pnpm" install --prod --frozen-lockfile --prefer-offline --config.engine-strict=false --reporter=silent) || die "옛 Runner 의존성 설치 실패"
    rm -rf "$L.tmp"; install -d -m 0755 "$L.tmp" "$L.tmp/server"
    cp -a "$lsrc/agent-runner" "$L.tmp/agent-runner"
    cp -a "$old_node_dir" "$L.tmp/node"
    cp "$legacy_unit" "$L.tmp/awbs-runner.service.orig"
    sed -e "s|^WorkingDirectory=.*|WorkingDirectory=$L/agent-runner|" \
        -e "s|^ExecStart=.*|ExecStart=$L/node/bin/node --env-file=$legacy_env src/main.ts|" \
        -e "s|^Environment=PATH=.*|Environment=PATH=$L/node/bin:/usr/local/bin:/usr/bin:/bin|" "$legacy_unit" > "$L.tmp/awbs-runner.service"
    as_runner git -C "$legacy_repo" show "$legacy_commit:agent-wbs/deploy/compose.prod.yaml" > "$L.tmp/server/compose.prod.yaml" 2>/dev/null || say "  참고: 옛 커밋에 compose.prod.yaml이 없습니다(서버 되돌리기는 손으로)"
    old_deploy_env="$runner_home/.agentwbs/prod/deploy.env"
    printf 'old_commit=%s\nold_repo=%s\nold_node=%s\nold_node_version=%s\nold_env=%s\nold_deploy_env=%s\nold_image_tag=%s\nold_stack=awbs-prod\nold_compose=%s\n' \
      "$(as_runner git -C "$legacy_repo" rev-parse "$legacy_commit")" "$legacy_repo" "$legacy_node" "$(as_runner "$legacy_node" --version)" "$legacy_env" \
      "$old_deploy_env" "$(env_value "$old_deploy_env" AWBS_IMAGE_TAG)" "$legacy_repo/agent-wbs/deploy/compose.prod.yaml" > "$L.tmp/MANIFEST"
    fingerprint "$L.tmp" > "$work/legacy.sha256"; mv "$work/legacy.sha256" "$L.tmp/MANIFEST.sha256"
    chown -R "$OWNER:$OWNER_GROUP" "$L.tmp"; chmod -R go-w,a+rX "$L.tmp"
    # 복구본 점검(무과금, 서버에 붙지 않음): 옛 node 실행, 옛 코드의 설정 판정, 옛 유닛 검증. 하나라도 실패하면 만들지 않는다.
    as_runner "$L.tmp/node/bin/node" --version >/dev/null || { rm -rf "$L.tmp"; die "복구본 node 실행 실패"; }
    (cd "$L.tmp/agent-runner" && as_runner "$L.tmp/node/bin/node" --env-file="$legacy_env" --input-type=module -e "const m = await import('./src/config.ts'); m.loadConfig(process.env, true); console.log('ok')" >/dev/null 2>&1) ||
      { rm -rf "$L.tmp"; die "복구본의 옛 Runner 설정 점검 실패(옛 코드·옛 .env)"; }
    sed "s|$L/|$L.tmp/|g" "$L.tmp/awbs-runner.service" > "$work/awbs-runner.service"; chmod 0644 "$work/awbs-runner.service"
    as_runner systemd-analyze --user verify "$work/awbs-runner.service" >/dev/null 2>&1 || { rm -rf "$L.tmp"; die "복구본 사용자 서비스 파일 검증 실패(systemd-analyze --user verify)"; }
    mv -T "$L.tmp" "$L"; changed "var/legacy/$legacy_commit (옛 코드·운영 의존성·옛 node·옛 서비스 파일·MANIFEST)"
  fi
fi

say "9. 서비스 파일"
unit_tmp="$work/$UNIT"
sed -e "s|@PREFIX@|$prefix|g" -e "s|@USER@|$runner_user|g" -e "s|@GROUP@|$runner_group|g" -e "s|@UID@|$runner_uid|g" -e "s|@HOME@|$runner_home|g" \
  "$rel/deploy/install/agent-wbs-runner.service.in" > "$unit_tmp"
if verify_out="$(systemd-analyze verify "$unit_tmp" 2>&1)"; then ok "systemd-analyze verify 통과"
else printf '%s\n' "$verify_out" | sed 's/^/       /'; die "서비스 파일 검증 실패"; fi
if [[ "$mode" == prepare ]]; then
  say "  준비 단계: 서비스 파일을 설치하지 않습니다(검증만). 옛 사용자 서비스·토큰도 그대로. 전환 때 --activate"
else
  if ((legacy)) && { user_systemctl is-enabled --quiet "$LEGACY_UNIT" 2>/dev/null || user_systemctl is-active --quiet "$LEGACY_UNIT" 2>/dev/null; }; then
    user_systemctl disable --now "$LEGACY_UNIT" >/dev/null 2>&1 || die "옛 사용자 서비스 $LEGACY_UNIT 를 끄지 못했습니다"
    changed "옛 사용자 서비스 $LEGACY_UNIT disable --now (파일은 지우지 않음, 복구본: var/legacy/${legacy_commit:-없음})"
  fi
  if [[ -e "$SYSTEMD_DIR/$UNIT" ]] && cmp -s "$unit_tmp" "$SYSTEMD_DIR/$UNIT"; then kept "$SYSTEMD_DIR/$UNIT"
  else
    install -m 0644 "$unit_tmp" "$SYSTEMD_DIR/.$UNIT.new" && mv -f "$SYSTEMD_DIR/.$UNIT.new" "$SYSTEMD_DIR/$UNIT"
    changed "$SYSTEMD_DIR/$UNIT"; systemctl daemon-reload
    systemctl is-active --quiet "$UNIT" 2>/dev/null && say "  참고: 서비스가 켜져 있습니다. 새 판은 sudo systemctl restart $UNIT 뒤에 씁니다."
  fi
  if systemctl is-enabled --quiet "$UNIT" 2>/dev/null; then kept "$UNIT enable"
  else systemctl enable "$UNIT" >/dev/null; changed "$UNIT enable(부팅 때 자동 시작, 지금 시작은 안 함)"; fi
fi

if [[ "$mode" != prepare ]] && ((enroll)); then
  say "10. Runner 토큰 등록(4.5)"
  rc=0; "$P/bin/agent-wbs-runner" enroll $( ((reissue)) && echo --reissue) || rc=$?
  case "$rc" in
    0) ;;
    4) say "  토큰 등록 건너뜀(위 안내). 토큰 없이는 서비스 preflight가 시작을 거부합니다." ;;
    *) die "토큰 등록 실패(종료 코드 $rc). 다른 단계는 끝났습니다. 고친 뒤 다시: sudo $prefix/agent-wbs/bin/agent-wbs runner-enroll" ;;
  esac
fi

say ""
say "완료: 바뀐 것 $changes 개"
if [[ "$mode" == prepare ]]; then say "다음(전환): 옛 Runner·옛 서버를 멈춘 뒤 sudo bash install.sh --prefix=$prefix --activate"
elif ! systemctl is-active --quiet "$UNIT" 2>/dev/null; then
  say "시작: sudo systemctl start $UNIT"
  say "확인: systemctl status $UNIT · journalctl -u $UNIT -f · $P/bin/agent-wbs-runner status"
fi
