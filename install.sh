#!/usr/bin/env bash
# Agent WBS 설치·업그레이드(설계 docs/ops/install-and-tls-design.md 2.6). 저장소 맨 위 폴더에서:
#   sudo bash install.sh --prefix=/opt              처음 설치·다시 설치·업그레이드(같은 명령)
#   sudo bash install.sh --prefix=/opt --dry-run    점검과 「무엇을 할지」만 보여 준다. 아무것도 바꾸지 않는다
#   sudo bash install.sh --prefix=/opt --prepare    이행 준비(6.1 3단계): 서비스 파일은 검증만, 설치·enable 하지 않음
#   sudo bash install.sh --prefix=/opt --activate   이행 전환(6.1 7단계): 서비스 파일 설치·enable(옛 서버가 멈춰 있어야 함)
#
# 그 밖의 옵션
#   --tls-from=<폴더>          인증서 폴더(기본 /home/<sudo 사용자>/awbs-tls). ca.crt, web·api·db 의 .crt/.key. ca-offline/은 복사하지 않는다
#   --import-secrets=<폴더>    옛 운영 비밀 폴더(기본: /home/<sudo 사용자>/.agentwbs/prod 가 있으면 그것). <폴더>/secrets/ 의 세 파일을 「복사」만 한다
#   --new-secrets             옛 폴더가 있어도 가져오지 않고 새 비밀을 만든다(처음 쓰는 PC에서만)
#   --contract-change-checked 서버 계약이 바뀐 업그레이드를 operations §4.4 절차를 끝낸 뒤 진행할 때
#   --skip-backup             서버가 꺼져 있어 업그레이드 전 자동 백업을 할 수 없을 때(owner 판단)
#   --only=server|runner|all  기본 all(서버 다음 Runner). Runner 옵션은 agent-runner/deploy/install/install-runner.sh --help
#   --web-port=<포트>          기본 8443(O-1)
#   --stack=<이름>             compose project 이름. 기본 awbs-prod(바꾸지 않는다. 시험·리허설 전용)
#   --image-tag=<꼬리표>        이미 있는 이미지를 쓰고 빌드하지 않는다(판 이름도 이 꼬리표)
#   --ask-login-pin           owner 로그인 PIN을 화면에 보이지 않게 두 번 입력받아 etc/secrets/login-pin 에 둔다
#   --login-pin-file=<파일>    PIN 파일을 etc/secrets/login-pin 으로 복사한다(입력 대신. 값은 출력하지 않음)
#                             PIN 계약: docs/ops/pin-only-interface.md — 숫자 6자리, 쉬운 번호 거부, API 실행 계정(uid 1000) 소유 0600.
#                             설치하는 compose가 login_pin을 쓰면 처음 설치 때 둘 중 하나가 꼭 있어야 한다. 이미 있으면 바꾸지 않는다
#
# 규칙(설계 2.6 공통 원칙)
#   - etc/ 아래 파일은 없을 때만 만든다. 비밀 값은 읽어 보이지 않고 권한·형식만 확인한다.
#   - 같은 커밋으로 두 번 실행하면 두 번째는 바뀌는 것이 없다.
#   - 점검이 하나라도 실패하면 아무것도 바꾸지 않는다.
#   - 새 판은 releases/<꼬리표>.tmp 에 다 만든 뒤 이름을 바꾸고, current 링크는 mv -T 로 한 번에 바꾼다.
#   - docker 볼륨은 만들거나 지우지 않는다. docker volume prune·system prune은 쓰지 않는다.
#
# 시험 전용 환경 변수(운영에서 쓰지 않는다): AWBS_TEST_OWNER, AWBS_TEST_SECRET_GROUP, AWBS_TEST_SYSTEMD_DIR
#   하나라도 있으면 「시험 모드」: root가 아니어도 되고, 주인 이름만 그 값으로 바꾼다. 비밀·인증서 폴더는 명령 인자로만 받는다.
set -euo pipefail
umask 077
export LC_ALL=C

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
kit="$repo/agent-wbs/deploy/install"

prefix=/opt mode=install dry_run=0 tls_from="" import_dir="" new_secrets=0 contract_ok=0 skip_backup=0
only=all web_port=8443 stack=awbs-prod image_tag="" pin_file="" ask_pin=0
# Runner(W3) 전용 옵션은 서버 단계에 넘기지 않는다. 서버·Runner 공통 옵션(--prefix·--dry-run·--prepare·--activate·--tls-from·--web-port)은 둘 다 받는다.
server_args=() runner_only=0
for arg in "$@"; do
  case "$arg" in
    --node-tarball=*|--node-shasums=*|--pnpm-tarball=*|--ca-file=*|--runner-env-from=*|--legacy-unit=*|--reissue-runner-token|--no-enroll) runner_only=1 ;;
    --only=*) ;;
    *) server_args+=("$arg") ;;
  esac
done
for arg in "$@"; do
  case "$arg" in
    --node-tarball=*|--node-shasums=*|--pnpm-tarball=*|--ca-file=*|--runner-env-from=*|--legacy-unit=*|--reissue-runner-token|--no-enroll) continue ;;
    --prefix=*) prefix="${arg#*=}" ;;
    --dry-run) dry_run=1 ;;
    --prepare) mode=prepare ;;
    --activate) mode=activate ;;
    --tls-from=*) tls_from="${arg#*=}" ;;
    --import-secrets=*) import_dir="${arg#*=}" ;;
    --new-secrets) new_secrets=1 ;;
    --contract-change-checked) contract_ok=1 ;;
    --skip-backup) skip_backup=1 ;;
    --only=*) only="${arg#*=}" ;;
    --web-port=*) web_port="${arg#*=}" ;;
    --stack=*) stack="${arg#*=}" ;;
    --image-tag=*) image_tag="${arg#*=}" ;;
    --login-pin-file=*) pin_file="${arg#*=}" ;;
    --ask-login-pin) ask_pin=1 ;;
    -h|--help) sed -n '2,30p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "알 수 없는 옵션: $arg (--help)" >&2; exit 2 ;;
  esac
done

say() { printf '%s\n' "$*"; }
die() { printf '실패: %s\n' "$*" >&2; exit "${2:-1}"; }
changes=0
changed() { changes=$((changes + 1)); say "  바꿈: $*"; }

# 설정 파일(KEY=VALUE 줄)에 줄을 덧붙인다. 왜 따로: 마지막 줄바꿈이 없는 파일에 그냥 덧붙이면 기존 마지막 값 뒤에 붙어 값이 바뀐다(FIX-S 리뷰 2차).
# 1) 끝이 줄바꿈이 아니면(CRLF의 \r로 끝나는 경우 포함) 줄바꿈부터 넣는다. 2) 덧붙인 뒤 기존 KEY=VALUE 줄이 바이트 그대로인지 확인하고, 다르면 원본으로 되돌리고 멈춘다.
ends_without_newline() { [[ -s "$1" && "$(tail -c1 "$1" | od -An -tx1 | tr -d ' \n')" != 0a ]]; }
env_pairs() { grep -aE '^[A-Za-z_][A-Za-z0-9_]*=' "$1" || true; }
append_env_lines() { # $1 파일, 나머지: 덧붙일 줄(주석·KEY=VALUE)
  local f="$1" backup before after; shift
  backup="$(mktemp "$f.bak.XXXXXX")" || die "설정 파일 보관본을 만들지 못했습니다: $f"
  cp -p "$f" "$backup" || { rm -f "$backup"; die "설정 파일 보관본을 만들지 못했습니다: $f"; }
  before="$(env_pairs "$f")"
  { if ends_without_newline "$f"; then printf '\n'; fi; printf '%s\n' "$@"; } >> "$f"
  after="$(env_pairs "$f" | grep -avxF -f <(printf '%s\n' "$@") || true)"
  if [[ "$before" != "$after" ]] || ! cmp -s <(head -c "$(stat -c %s "$backup")" "$f") "$backup"; then
    cp -p "$backup" "$f"; rm -f "$backup"
    die "설정 파일 $f 에 줄을 덧붙이다 기존 값이 달라졌습니다. 원본으로 되돌렸습니다. 손으로 확인하세요."
  fi
  rm -f "$backup"
}
kept() { say "  그대로: $*"; }

test_mode=0
[[ -n "${AWBS_TEST_OWNER:-}${AWBS_TEST_SECRET_GROUP:-}${AWBS_TEST_SYSTEMD_DIR:-}" ]] && test_mode=1
OWNER="${AWBS_TEST_OWNER:-root}"
SECRET_GROUP="${AWBS_TEST_SECRET_GROUP:-awbs-secret}"
SYSTEMD_DIR="${AWBS_TEST_SYSTEMD_DIR:-/etc/systemd/system}"
OWNER_GROUP="$(id -gn "$OWNER")"
((test_mode)) && say "※ 시험 모드(AWBS_TEST_*): 주인 $OWNER, 비밀 그룹 $SECRET_GROUP, 서비스 파일 폴더 $SYSTEMD_DIR"

case "$only" in
  server) ;;
  runner) exec bash "$repo/agent-runner/deploy/install/install-runner.sh" "$@" ;;
  all)
    # 서버 먼저, 그다음 Runner(같은 PC면 Runner 토큰을 서버에서 바로 받는다, 설계 4.5). 서버가 실패하면 Runner는 하지 않는다.
    bash "${BASH_SOURCE[0]}" "${server_args[@]}" --only=server || exit $?
    printf '\n'
    exec bash "$repo/agent-runner/deploy/install/install-runner.sh" "$@" ;;
  *) die "--only 는 server·runner·all 중 하나입니다: $only" 2 ;;
esac
((runner_only == 0)) || die "Runner 전용 옵션은 --only=server 와 함께 쓸 수 없습니다." 2
[[ "$web_port" =~ ^[0-9]{2,5}$ ]] || die "--web-port 형식: $web_port" 2
[[ "$stack" =~ ^[a-z0-9][a-z0-9_-]{0,40}$ ]] || die "--stack 형식: $stack" 2
if ((test_mode == 0)); then
  [[ $EUID == 0 ]] || die "sudo로 실행하세요: sudo bash install.sh --prefix=$prefix" 2
fi

# 빌드·git은 저장소 주인(sudo를 부른 사람)으로 한다. 왜: root로 git을 돌리면 dubious ownership으로 거부되고, 우회 설정을 root에 넣지 않는다.
if [[ $EUID == 0 ]]; then
  build_user="${SUDO_USER:-}"
  [[ -n "$build_user" && "$build_user" != root ]] || die "sudo로 실행해야 합니다(root 셸에서 직접 실행하면 빌드할 사용자를 알 수 없음)." 2
  as_user() { runuser -u "$build_user" -- "$@"; }
else
  build_user="$(id -un)"
  as_user() { "$@"; }
fi
user_home="$(getent passwd "$build_user" | cut -d: -f6)"

# 시험 모드에서는 기본 경로(실제 홈의 인증서·운영 비밀)를 절대 쓰지 않는다. 왜: 시험이 운영 비밀을 읽거나 복사하면 안 된다.
if ((test_mode)); then
  [[ -n "$tls_from" ]] || die "시험 모드는 --tls-from을 직접 정해야 합니다." 2
  [[ -n "$import_dir" || $new_secrets == 1 ]] || die "시험 모드는 --import-secrets 또는 --new-secrets를 직접 정해야 합니다." 2
fi
tls_from="${tls_from:-$user_home/awbs-tls}"
if [[ -z "$import_dir" && $new_secrets == 0 && -d "$user_home/.agentwbs/prod" ]]; then import_dir="$user_home/.agentwbs/prod"; fi

P="$prefix/agent-wbs"
ENV_FILE="$P/etc/agent-wbs.env"
run_log="$(mktemp)"
exec > >(tee -a "$run_log") 2>&1
finish_log() {
  if [[ -d "$P/var" && $dry_run == 0 ]]; then
    mkdir -p "$P/var/install-log" && chmod 0700 "$P/var/install-log"
    cp "$run_log" "$P/var/install-log/$(date -u +%Y%m%dT%H%M%SZ)-$$.log"
  fi
  rm -f "$run_log"
}
trap finish_log EXIT

say "Agent WBS 설치: prefix=$prefix 방식=$mode$([[ $dry_run == 1 ]] && echo ' (dry-run)') 저장소=$repo"

# ================= 1. 점검(아무것도 바꾸지 않는다) =================
fails=()
fail() { fails+=("$*"); say "  FAIL $*"; }
ok() { say "  OK   $*"; }

say "1. 점검"
# prefix 위치. 리눅스 권한(0600·0640)을 지키지 못하는 곳(Windows 드라이브 등)은 거부한다(설계 2.2).
case "$prefix" in
  /*) ;;
  *) fail "prefix는 절대 경로여야 합니다: $prefix" ;;
esac
if [[ "$prefix" == *"/../"* || "$prefix" == *"/.." || "$prefix" == *"/./"* || "$prefix" == */ && "$prefix" != / ]]; then
  fail "prefix에 ..·.·끝의 / 를 쓰지 마세요: $prefix"
fi
if [[ "$prefix" =~ ^/mnt/[A-Za-z](/|$) ]]; then
  fail "prefix가 Windows 드라이브(/mnt/<드라이브>)입니다. 리눅스 권한이 지켜지지 않아 비밀 파일을 둘 수 없습니다: $prefix"
else
  probe="$prefix"; while [[ ! -e "$probe" ]]; do probe="$(dirname "$probe")"; done
  fstype="$(findmnt -n -o FSTYPE -T "$probe" 2>/dev/null || echo unknown)"
  case "$fstype" in
    9p|v9fs|drvfs|fuseblk|vfat|exfat|msdos|ntfs|ntfs3|cifs|smb3|smbfs) fail "prefix의 파일시스템($fstype)은 리눅스 권한을 지키지 못합니다: $prefix" ;;
    *) ok "prefix 위치 $prefix (파일시스템 $fstype)" ;;
  esac
fi
[[ -d /run/systemd/system ]] && command -v systemctl >/dev/null && ok "systemd" || fail "systemd가 없습니다(/run/systemd/system)"
if command -v docker >/dev/null && timeout 20 docker info >/dev/null 2>&1; then
  ok "docker 응답"
  cv="$(docker compose version --short 2>/dev/null || true)"
  [[ "${cv%%.*}" =~ ^[0-9]+$ && "${cv%%.*}" -ge 2 ]] && ok "docker compose $cv" || fail "docker compose v2 이상이 필요합니다(지금: ${cv:-없음})"
else
  fail "docker가 응답하지 않습니다(Docker Desktop이 켜져 있는지 확인)"
fi
command -v openssl >/dev/null || fail "openssl이 없습니다"

# 저장소: 커밋하지 않은 변경이 있으면 멈춘다. 왜: 판 이름(커밋)과 내용이 달라지면 되돌릴 때 어느 코드인지 알 수 없다.
commit="" commit_full=""
if dirty="$(as_user git -C "$repo" status --porcelain 2>/dev/null)"; then
  [[ -z "$dirty" ]] && ok "저장소에 커밋하지 않은 변경 없음" || fail "저장소에 커밋하지 않은 변경이 있습니다(git status). 커밋한 뒤 다시 실행하세요."
  commit="$(as_user git -C "$repo" rev-parse --short HEAD)"
  commit_full="$(as_user git -C "$repo" rev-parse HEAD)"
else
  fail "git 저장소를 읽을 수 없습니다: $repo"
fi
tag="${image_tag:-$commit}"
[[ "$tag" =~ ^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$ ]] || fail "꼬리표 형식이 잘못되었습니다: $tag"
if [[ -n "$image_tag" ]]; then
  for k in app web; do docker image inspect "awbs-$k:$image_tag" >/dev/null 2>&1 && ok "이미지 awbs-$k:$image_tag 있음" || fail "--image-tag 이미지가 없습니다: awbs-$k:$image_tag"; done
fi

installed=0; [[ -e "$ENV_FILE" ]] && installed=1
current_rel=""; [[ -L "$P/current" ]] && current_rel="$(basename "$(readlink "$P/current")")"
upgrade=0; ((installed)) && [[ -n "$current_rel" && "$current_rel" != "$tag" ]] && upgrade=1
# 적용 대기 표식: 업그레이드에서 current를 바꾼 뒤 reload·health 확인까지 끝나야 지운다.
# 왜: 링크만 보고 「이미 이 판」이라고 판단하면, reload가 실패한 뒤 다시 실행했을 때 적용을 건너뛰고 성공으로 끝난다.
pending_file="$P/var/apply-pending" pending=0 pending_from=""
if [[ -r "$pending_file" ]] && [[ "$(sed -n 's/^to=//p' "$pending_file")" == "$tag" && "$current_rel" == "$tag" ]]; then
  pending=1; pending_from="$(sed -n 's/^from=//p' "$pending_file")"
fi
say "  상태: $( ((installed)) && echo "이미 설치됨(지금 판 ${current_rel:-없음})" || echo '처음 설치')$( ((upgrade)) && echo " → 업그레이드 $tag")$( ((pending)) && echo " — 지난 실행의 적용($pending_from → $tag)이 끝나지 않아 reload·health 확인을 다시 함")"

# 비밀: 이미 있으면 그대로. 없으면 가져오기(세 파일 모두, 형식 맞아야 함) 또는 새로 만들기.
secret_files=(db-password db-app-password secret-key)
secret_ok() { # $1 파일, $2 종류 → 값은 출력하지 않고 길이·문자 종류만 본다
  local v; v="$(cat "$1")"
  case "$2" in
    secret-key) [[ "$v" =~ ^[0-9a-fA-F]{64}$ ]] ;;
    *) [[ "$v" =~ ^[A-Za-z0-9]{48}$ ]] ;;
  esac
}
have_secrets=0 n=0
for f in "${secret_files[@]}"; do [[ -e "$P/etc/secrets/$f" ]] && n=$((n + 1)); done
if ((n == 3)); then have_secrets=1; ok "비밀 3개 이미 있음(그대로 둠)"
elif ((n > 0)); then fail "etc/secrets에 비밀이 일부만 있습니다($n/3). 손으로 확인하세요(새로 만들어 채우지 않음)."
elif [[ -n "$import_dir" ]]; then
  bad=0
  for f in "${secret_files[@]}"; do
    s="$import_dir/secrets/$f"
    if [[ ! -r "$s" ]]; then fail "가져올 비밀이 없습니다: $s (새로 만들어 채우지 않고 멈춤)"; bad=1
    elif ! secret_ok "$s" "$f"; then fail "가져올 비밀의 형식이 맞지 않습니다: $s (값은 보이지 않음)"; bad=1; fi
  done
  ((bad)) || ok "가져올 비밀 3개 확인($import_dir/secrets, 형식만 봄)"
else
  ok "비밀 3개를 새로 만듦(가져올 옛 폴더 없음)"
fi

# 인증서 교체(renew-cert·replace-ca)가 중간에 끊긴 흔적이 있으면 먼저 맞춘다(되돌리거나 마저 정리).
# 왜: 흔적을 두고 세면 etc/tls가 없는 것을 「처음 설치」로 오해해 다른 인증서를 넣을 수 있다.
if ((installed)) && compgen -G "$P/etc/.tls.*" >/dev/null; then
  if ((dry_run)); then fail "인증서 교체가 중간에 멈춘 흔적이 있습니다($P/etc/.tls.*). dry-run 없이 실행하면 먼저 맞춥니다."
  elif out="$(AWBS_ROOT="$P" bash "$kit/agent-wbs" recover-tls 2>&1)"; then ok "멈춘 인증서 교체 흔적을 맞춤"; printf '%s\n' "$out" | sed 's/^/       /'
  else fail "멈춘 인증서 교체 흔적을 맞추지 못했습니다"; printf '%s\n' "$out" | sed 's/^/       /'; fi
fi
have_tls=0 n=0
tls_files=(ca.crt web.crt web.key api.crt api.key db.crt db.key)
for f in "${tls_files[@]}"; do [[ -e "$P/etc/tls/$f" ]] && n=$((n + 1)); done
if ((n == 7)); then have_tls=1; ok "인증서 7개 이미 있음(그대로 둠)"
elif ((n > 0)); then fail "etc/tls에 인증서가 일부만 있습니다($n/7)."
else
  for f in "${tls_files[@]}"; do [[ -r "$tls_from/$f" ]] || fail "인증서 파일이 없습니다: $tls_from/$f (owner-cert.md 2단계)"; done
  if out="$(bash "$kit/agent-wbs" check-tls-dir "$tls_from" 2>&1)"; then ok "인증서 폴더 $tls_from: CA 검증·키 짝·SAN·기간"
  else fail "인증서 폴더 점검 실패: $tls_from"; printf '%s\n' "$out" | sed 's/^/       /'; fi
fi

if getent group "$SECRET_GROUP" >/dev/null; then ok "그룹 $SECRET_GROUP 있음"
elif ((test_mode)); then fail "시험 모드 그룹이 없습니다: $SECRET_GROUP"
else command -v groupadd >/dev/null && ok "그룹 $SECRET_GROUP 을 만듦" || fail "groupadd가 없습니다"; fi

# 같은 이름의 컨테이너가 이 prefix가 아닌 compose(옛 운영)로 떠 있는가
foreign=""
if command -v docker >/dev/null; then
  foreign="$(docker ps -a --filter "label=com.docker.compose.project=$stack" --format '{{.Label "com.docker.compose.project.config_files"}}' 2>/dev/null | grep -v "^$P/" | sort -u | head -n1 || true)"
fi
if [[ -n "$foreign" ]]; then
  if [[ "$mode" == prepare ]]; then ok "옛 $stack 구성이 떠 있음(준비 단계라 그대로 둠): $foreign"
  else fail "$stack 이름의 컨테이너가 다른 compose 파일($foreign)로 있습니다. 옛 서버를 먼저 down(볼륨 남김)하세요(설계 6.1 6단계)."; fi
fi
if ((installed == 0)) && [[ "$mode" != prepare ]]; then
  if (exec 3<>"/dev/tcp/127.0.0.1/$web_port") 2>/dev/null; then fail "포트 $web_port 를 이미 누가 쓰고 있습니다"; else ok "포트 $web_port 비어 있음"; fi
fi

# 서버 계약 변경 감지(업그레이드). 새 판의 계약 파일 지문이 지금 판과 다르면 멈춘다(operations §4.4).
contracts_of_head() {
  local tmp; tmp="$(mktemp -d)"
  as_user git -C "$repo" archive HEAD agent-wbs/contracts | tar -x -C "$tmp"
  (cd "$tmp/agent-wbs/contracts" && find . -type f -print0 | sort -z | xargs -0 sha256sum)
  rm -rf "$tmp"
}
if ((upgrade)) && [[ -n "$commit" ]]; then
  if [[ -r "$P/current/contracts.sha256" ]] && cmp -s <(contracts_of_head) "$P/current/contracts.sha256"; then
    ok "서버 계약 그대로(contracts.sha256 같음)"
  elif ((contract_ok)); then
    ok "서버 계약이 바뀜 — --contract-change-checked 로 진행(owner가 operations §4.4 절차를 끝냄)"
  else
    fail "서버 계약이 바뀌었습니다($current_rel → $tag). operations §4.4(옛 job 정리) 절차를 끝낸 뒤 --contract-change-checked 를 붙여 다시 실행하세요."
  fi
  if ((skip_backup == 0)); then
    [[ "$(docker inspect -f '{{.State.Running}}' "$stack-postgres" 2>/dev/null)" == true ]] && ok "업그레이드 전 백업 가능(DB 켜져 있음)" ||
      fail "업그레이드 전 자동 백업을 하려면 서버가 켜져 있어야 합니다. 켜거나, owner 판단으로 --skip-backup 을 붙이세요."
  fi
fi

# owner 로그인 PIN(선택). 이미 있으면 그대로 둔다. 값은 읽어 형식(숫자 6자리)만 보고 출력하지 않는다.
# PIN 규칙은 서버(apps/api/src/platform/login-pin.ts validateLoginPin)와 같다. 서버가 거부할 PIN을 설치하지 않는다.
pin_strong() { # $1 PIN → 0이면 받을 수 있음. 값은 출력하지 않는다.
  local p="$1" a
  [[ "$p" =~ ^[0-9]{6}$ ]] || return 1
  a="${p:0:1}"; [[ "$p" == "$a$a$a$a$a$a" ]] && return 1
  [[ "$p" == "${p:0:2}${p:0:2}${p:0:2}" || "$p" == "${p:0:3}${p:0:3}" ]] && return 1
  [[ "012345678901234" == *"$p"* || "987654321098765" == *"$p"* ]] && return 1
  case "$p" in 121212|112233|123123|123321|654321) return 1 ;; esac
  return 0
}
# PIN 파일의 「원래 바이트」를 본다. 셸 문자열($(cat …))은 NUL 바이트를 버리므로 쓰지 않는다.
# 서버(loadLoginPin)와 같은 규칙: 7바이트 이하, 마지막 줄바꿈(LF) 하나만 떼면 ASCII 숫자 정확히 6개.
pin_bytes_ok() { # $1 파일 → 0이면 형식 맞음(값은 출력하지 않음)
  local size hex
  size="$(stat -c %s "$1" 2>/dev/null)" || return 1
  [[ "$size" == 6 || "$size" == 7 ]] || return 1
  hex="$(od -An -v -tx1 -N8 "$1" | tr -d ' \n')"
  [[ "$hex" =~ ^(3[0-9]){6}(0a)?$ && ${#hex} == $((size * 2)) ]]
}
pin_file_ok() { pin_bytes_ok "$1" && pin_strong "$(head -c 6 "$1")"; }
# API 실행 계정: 앱 이미지의 node(uid 1000). PIN 파일은 이 계정 소유 0600이어야 API가 읽는다(PIN 계약).
API_UID="${AWBS_TEST_API_UID:-1000}"
((test_mode)) && API_UID="$(id -u "$OWNER")"
needs_pin=0
if [[ -n "$commit" ]] && as_user git -C "$repo" show HEAD:agent-wbs/deploy/compose.prod.yaml 2>/dev/null | grep -q 'login_pin'; then needs_pin=1; fi
if [[ -e "$P/etc/secrets/login-pin" ]]; then
  ok "로그인 PIN 이미 있음(그대로 둠, 바꾸지 않음. 바꾸려면 파일을 직접 교체한 뒤 서비스 restart)"
elif [[ -n "$pin_file" ]]; then
  if [[ -r "$pin_file" ]] && pin_file_ok "$pin_file"; then ok "로그인 PIN 파일 형식(숫자 6자리, 쉬운 번호 아님)"
  else fail "로그인 PIN 파일이 없거나, 숫자 6자리가 아니거나, 쉬운 번호(반복·연속)입니다: $pin_file (값은 보이지 않음)"; fi
elif ((ask_pin)); then
  ((dry_run)) || [[ -t 0 ]] || fail "--ask-login-pin 은 터미널에서만 쓸 수 있습니다(파일은 --login-pin-file)"
elif ((needs_pin)); then
  fail "이 판의 서버는 owner 로그인 PIN이 있어야 시작합니다. --ask-login-pin(화면에 보이지 않게 입력) 또는 --login-pin-file=<파일>을 붙이세요."
fi

if ((${#fails[@]})); then
  say ""
  say "점검 실패 ${#fails[@]}건. 아무것도 바꾸지 않았습니다."
  exit 3
fi

say ""
say "할 일:"
((installed)) || say "  - $P 폴더 만들기, 그룹 $SECRET_GROUP, etc/(비밀 $([[ -n "$import_dir" ]] && echo "가져오기: $import_dir/secrets" || echo '새로 만들기'), 인증서 복사: $tls_from)"
say "  - 이미지 awbs-app:$tag·awbs-web:$tag $([[ -n "$image_tag" ]] && echo '(이미 있음, 빌드 안 함)' || echo '(없으면 빌드)')"
say "  - releases/$tag, current → $tag$( ((upgrade)) && echo " (업그레이드 전 백업 $([[ $skip_backup == 1 ]] && echo '건너뜀' || echo '함'))")"
case "$mode" in
  prepare) say "  - 서비스 파일은 검증만(systemd-analyze verify), 설치·enable 안 함" ;;
  *) say "  - 서비스 파일 설치($SYSTEMD_DIR/agent-wbs.service, agent-wbs-certcheck.{service,timer}) → daemon-reload → enable(시작은 안 함)" ;;
esac
if ((dry_run)); then say ""; say "dry-run: 여기서 멈춥니다(바뀐 것 0)."; exit 0; fi

# ================= 2. 변경 =================
say ""
say "2. 그룹·폴더"
if ! getent group "$SECRET_GROUP" >/dev/null; then groupadd --system "$SECRET_GROUP"; changed "그룹 $SECRET_GROUP"; fi
gid="$(getent group "$SECRET_GROUP" | cut -d: -f3)"
mkdir_mode() { # $1 경로 $2 주인:그룹 $3 권한
  if [[ ! -d "$1" ]]; then install -d -o "${2%%:*}" -g "${2##*:}" -m "$3" "$1"; changed "폴더 $1"; return; fi
  local want="${2%%:*} ${2##*:} $3" got; got="$(stat -c '%U %G %a' "$1")"
  [[ "$got" == "$want" ]] || { chown "$2" "$1"; chmod "$3" "$1"; changed "폴더 권한 $1 ($got → $want)"; }
}
[[ -d "$prefix" ]] || { install -d -m 0755 "$prefix"; changed "폴더 $prefix"; }
mkdir_mode "$P" "$OWNER:$OWNER_GROUP" 755
for d in bin share releases etc; do mkdir_mode "$P/$d" "$OWNER:$OWNER_GROUP" 755; done
mkdir_mode "$P/var" "$OWNER:$OWNER_GROUP" 700
mkdir_mode "$P/var/backups" "$OWNER:$OWNER_GROUP" 700
# 비밀·인증서 폴더는 이미 있을 때만 권한을 맞춘다. 새로 만들 때는 아래 3·4단계가 준비 폴더에 다 만든 뒤 이름을 바꿔 넣는다.
((have_secrets)) && mkdir_mode "$P/etc/secrets" "$OWNER:$SECRET_GROUP" 750
((have_tls)) && mkdir_mode "$P/etc/tls" "$OWNER:$SECRET_GROUP" 750
# 지난 실행이 중간에 멈춰 남긴 준비 폴더(이 설치기가 만든 이름)만 지운다.
rm -rf "$P/etc/.secrets.new."* "$P/etc/.tls.new."*

say "3. 비밀(etc/secrets) — 있으면 덮어쓰지 않는다"
# 묶음 넣기: 준비 폴더에 파일을 모두 쓰고 확인한 뒤 폴더 이름을 한 번에 바꾼다. 중간에 실패하면 준비 폴더만 지우고 끝난다
# (일부만 들어간 폴더가 남지 않으므로 고친 뒤 같은 명령으로 다시 할 수 있다).
put_set() { # $1 대상 폴더, $2 준비 폴더(파일이 다 들어 있음)
  if ! mv -T "$2" "$1"; then rm -rf "$2"; die "$1 넣기 실패. 아무것도 남기지 않았습니다. 원인을 고친 뒤 같은 명령으로 다시 실행하세요."; fi
}
new_stage() { # $1 이름 → 준비 폴더 경로
  local d="$P/etc/.$1.new.$$"
  install -d -o "$OWNER" -g "$SECRET_GROUP" -m 0750 "$d" || die "준비 폴더를 만들 수 없습니다: $d"
  echo "$d"
}
stage_fail() { rm -rf "$1"; die "$2. 아무것도 남기지 않았습니다. 원인을 고친 뒤 같은 명령으로 다시 실행하세요."; }
if ((have_secrets)); then
  for f in "${secret_files[@]}"; do kept "etc/secrets/$f (값은 보지 않음)"; done
elif [[ -n "$import_dir" ]]; then
  st="$(new_stage secrets)"
  for f in "${secret_files[@]}"; do
    install -o "$OWNER" -g "$SECRET_GROUP" -m 0640 "$import_dir/secrets/$f" "$st/$f" || stage_fail "$st" "비밀 복사 실패: $f"
    cmp -s "$import_dir/secrets/$f" "$st/$f" || stage_fail "$st" "복사한 비밀이 원본과 다릅니다: $f"
  done
  put_set "$P/etc/secrets" "$st"
  for f in "${secret_files[@]}"; do changed "etc/secrets/$f ← 옛 파일 복사(원본과 같음, 옛 파일은 그대로 둠)"; done
else
  st="$(new_stage secrets)"
  gen="$(mktemp -d)"
  od -An -N24 -tx1 /dev/urandom | tr -d ' \n' > "$gen/db-password"
  od -An -N24 -tx1 /dev/urandom | tr -d ' \n' > "$gen/db-app-password"
  od -An -N32 -tx1 /dev/urandom | tr -d ' \n' > "$gen/secret-key"
  for f in "${secret_files[@]}"; do
    echo >> "$gen/$f"
    install -o "$OWNER" -g "$SECRET_GROUP" -m 0640 "$gen/$f" "$st/$f" || { rm -rf "$gen"; stage_fail "$st" "비밀 쓰기 실패: $f"; }
  done
  rm -rf "$gen"
  put_set "$P/etc/secrets" "$st"
  for f in "${secret_files[@]}"; do changed "etc/secrets/$f (새로 만듦)"; done
  say "  주의: etc/secrets/secret-key를 잃으면 DB에 암호화한 토큰을 다시 열 수 없습니다. 따로 한 벌 보관하세요(operations §3.2)."
fi

if [[ ! -e "$P/etc/secrets/login-pin" ]] && [[ -n "$pin_file" || $ask_pin == 1 ]]; then
  pin_tmp="$(mktemp)"
  if [[ -n "$pin_file" ]]; then cat "$pin_file" > "$pin_tmp"
  else
    read -rs -p "owner 로그인 PIN(숫자 6자리, 화면에 보이지 않음): " p1; echo
    read -rs -p "한 번 더: " p2; echo
    if [[ "$p1" != "$p2" ]] || ! pin_strong "$p1"; then
      unset p1 p2; rm -f "$pin_tmp"; die "PIN이 서로 다르거나, 숫자 6자리가 아니거나, 쉬운 번호(반복·연속)입니다. 다시 실행하세요."
    fi
    printf '%s\n' "$p1" > "$pin_tmp"; unset p1 p2
  fi
  # 넣기 직전에 원래 바이트를 다시 본다(점검 뒤 파일이 바뀌었을 수 있다). 숫자 6개 + 선택적 LF 하나만.
  pin_file_ok "$pin_tmp" || { rm -f "$pin_tmp"; die "PIN 파일에는 숫자 6자리와 줄바꿈 하나만 넣으세요(쉬운 번호 아님)."; }
  install -o "$API_UID" -g "$OWNER_GROUP" -m 0600 "$pin_tmp" "$P/etc/secrets/.login-pin.new.$$" || { rm -f "$pin_tmp" "$P/etc/secrets/.login-pin.new.$$"; die "PIN 파일 쓰기 실패"; }
  rm -f "$pin_tmp"
  mv -n "$P/etc/secrets/.login-pin.new.$$" "$P/etc/secrets/login-pin"
  [[ ! -e "$P/etc/secrets/.login-pin.new.$$" ]] || { rm -f "$P/etc/secrets/.login-pin.new.$$"; die "이미 생긴 PIN 파일이 있어 멈춤"; }
  changed "etc/secrets/login-pin (API 실행 계정 uid $API_UID 소유 0600, 값은 출력하지 않음)"
fi

say "4. 인증서(etc/tls, share/ca.crt) — 있으면 덮어쓰지 않는다. CA 키는 복사하지 않는다"
if ((have_tls)); then
  for f in "${tls_files[@]}"; do kept "etc/tls/$f"; done
else
  st="$(new_stage tls)"
  for f in "${tls_files[@]}"; do
    m=0644; [[ "$f" == *.key ]] && m=0640
    install -o "$OWNER" -g "$SECRET_GROUP" -m "$m" "$tls_from/$f" "$st/$f" || stage_fail "$st" "인증서 복사 실패: $f"
  done
  out="$(bash "$kit/agent-wbs" check-tls-dir "$st" 2>&1)" || { printf '%s\n' "$out" | sed 's/^/       /'; stage_fail "$st" "복사한 인증서 묶음 점검 실패"; }
  put_set "$P/etc/tls" "$st"
  for f in "${tls_files[@]}"; do changed "etc/tls/$f"; done
fi
if [[ -e "$P/share/ca.crt" ]] && cmp -s "$P/share/ca.crt" "$P/etc/tls/ca.crt"; then kept "share/ca.crt"
else
  install -o "$OWNER" -g "$OWNER_GROUP" -m 0644 "$P/etc/tls/ca.crt" "$P/share/.ca.crt.new" && mv -f "$P/share/.ca.crt.new" "$P/share/ca.crt"
  changed "share/ca.crt(공개 CA 사본, 사람 계정의 curl 확인용)"
fi

say "5. 설정(etc/agent-wbs.env)"
if [[ ! -e "$ENV_FILE" ]]; then
  t="$(mktemp)"
  cat > "$t" <<EOF
# Agent WBS 서버 설정(비밀 아님). install.sh가 처음 한 번 만들었다. 다시 설치해도 덮어쓰지 않는다.
# 바꾸는 명령: agent-wbs use <꼬리표>(AWBS_IMAGE_TAG). compose 입력 인터페이스: docs/ops/server-tls-interface.md
AWBS_STACK=$stack
AWBS_IMAGE_TAG=$tag
AWBS_WEB_PORT=$web_port
AWBS_PROD_HOME=$P/etc
AWBS_SECRET_GID=$gid
AWBS_DB_NAME=awbs
# 최대 Effort 상한(low·medium·high). Runner 설정(<prefix>/agent-runner/etc/runner.env)의 AWBS_AGENT_MAX_EFFORT와 같은 값을 둔다.
AWBS_AGENT_MAX_EFFORT=high
EOF
  install -o "$OWNER" -g "$OWNER_GROUP" -m 0644 "$t" "$ENV_FILE"; rm -f "$t"
  changed "etc/agent-wbs.env"
else
  kept "etc/agent-wbs.env"
  grep -qx "AWBS_SECRET_GID=$gid" "$ENV_FILE" || die "etc/agent-wbs.env의 AWBS_SECRET_GID가 그룹 $SECRET_GROUP($gid)과 다릅니다. 손으로 확인하세요."
  grep -qx "AWBS_STACK=$stack" "$ENV_FILE" || die "etc/agent-wbs.env의 AWBS_STACK이 --stack=$stack 과 다릅니다."
  # 옛 설치 설정에는 Effort 상한 줄이 없다. 기본 high를 한 번만 덧붙인다(있으면 owner 값을 그대로 둔다).
  if ! grep -q '^AWBS_AGENT_MAX_EFFORT=' "$ENV_FILE"; then
    append_env_lines "$ENV_FILE" '# 최대 Effort 상한(low·medium·high). Runner 설정(<prefix>/agent-runner/etc/runner.env)의 AWBS_AGENT_MAX_EFFORT와 같은 값을 둔다.' 'AWBS_AGENT_MAX_EFFORT=high'
    changed "etc/agent-wbs.env: AWBS_AGENT_MAX_EFFORT=high 추가"
  fi
fi
grep -Eq '^AWBS_AGENT_MAX_EFFORT=(low|medium|high)$' "$ENV_FILE" || die "etc/agent-wbs.env의 AWBS_AGENT_MAX_EFFORT는 low·medium·high 중 하나여야 합니다(Runner와 같은 규칙)." 

say "6. 이미지"
if [[ -n "$image_tag" ]]; then kept "이미지 awbs-app:$tag·awbs-web:$tag (--image-tag)"
elif [[ "$(docker image inspect -f '{{index .Config.Labels "org.agentwbs.commit"}}' "awbs-app:$tag" 2>/dev/null)" == "$commit_full" &&
        "$(docker image inspect -f '{{index .Config.Labels "org.agentwbs.commit"}}' "awbs-web:$tag" 2>/dev/null)" == "$commit_full" ]]; then
  kept "이미지 awbs-app:$tag·awbs-web:$tag (이 커밋으로 이미 만듦)"
else
  say "  빌드(사용자 $build_user): bash agent-wbs/deploy/build.sh"
  built="$(as_user bash "$repo/agent-wbs/deploy/build.sh" | tail -n1)"
  [[ "$built" == "$tag" ]] || die "빌드 결과 꼬리표($built)가 기대($tag)와 다릅니다."
  changed "이미지 awbs-app:$tag·awbs-web:$tag (빌드)"
fi

say "7. 판(releases/$tag)"
make_release() { # $1 만들 폴더
  local out="$1" tmp; tmp="$(mktemp -d)"
  as_user git -C "$repo" archive HEAD agent-wbs/deploy agent-wbs/contracts docs/ops | tar -x -C "$tmp"
  mkdir -p "$out/docs"
  cp -a "$tmp/agent-wbs/deploy" "$out/deploy"
  cp -a "$tmp/docs/ops" "$out/docs/ops"
  (cd "$tmp/agent-wbs/contracts" && find . -type f -print0 | sort -z | xargs -0 sha256sum) > "$out/contracts.sha256"
  printf 'commit=%s\nimage_tag=%s\n' "$commit_full" "$tag" > "$out/RELEASE"
  rm -rf "$tmp"
  (cd "$out" && find . -type f ! -name MANIFEST.sha256 -print0 | sort -z | xargs -0 sha256sum) > "$out/MANIFEST.sha256"
  chown -R "$OWNER:$OWNER_GROUP" "$out"
  find "$out" -type d -exec chmod 0755 {} + ; find "$out" -type f -exec chmod go+r,go-w,u+r {} +
}
rel="$P/releases/$tag"
if [[ -d "$rel" ]]; then
  check="$(mktemp -d)"; make_release "$check/r"
  if cmp -s "$check/r/MANIFEST.sha256" "$rel/MANIFEST.sha256" && (cd "$rel" && sha256sum --check --quiet MANIFEST.sha256); then
    kept "releases/$tag (내용 지문 같음)"; rm -rf "$check"
  else
    rm -rf "$check"; die "releases/$tag 가 이미 있는데 내용이 다릅니다. 손으로 확인하세요(지우지 않음)."
  fi
else
  rm -rf "$rel.tmp"; make_release "$rel.tmp"; mv -T "$rel.tmp" "$rel"; changed "releases/$tag"
fi

if ((upgrade)); then
  say "8. 업그레이드 전 백업"
  if ((skip_backup)); then say "  건너뜀(--skip-backup)"
  else AWBS_ROOT="$P" bash "$P/bin/agent-wbs" backup || die "백업 실패. 업그레이드를 멈춥니다(current는 그대로 $current_rel)."; fi
fi

say "9. 관리 명령(bin/)"
for f in agent-wbs uninstall.sh; do
  if [[ -e "$P/bin/$f" ]] && cmp -s "$rel/deploy/install/$f" "$P/bin/$f"; then kept "bin/$f"
  else install -o "$OWNER" -g "$OWNER_GROUP" -m 0755 "$rel/deploy/install/$f" "$P/bin/.$f.new" && mv -f "$P/bin/.$f.new" "$P/bin/$f"; changed "bin/$f"; fi
done

say "10. 지금 판(current)"
if ((upgrade)) && [[ "$mode" != prepare ]]; then
  # current를 바꾸기 전에 「적용 대기」를 남긴다. 12단계(reload·health)가 성공해야 지운다.
  printf 'from=%s\nto=%s\n' "$current_rel" "$tag" > "$pending_file.new" && mv -f "$pending_file.new" "$pending_file" ||
    die "적용 대기 표식을 쓸 수 없습니다: $pending_file (current는 그대로 $current_rel)"
fi
if [[ "$current_rel" == "$tag" ]]; then kept "current → releases/$tag"
elif [[ "$mode" == prepare && -n "$current_rel" ]]; then say "  준비 단계: current는 그대로($current_rel)"
else ln -sfn "releases/$tag" "$P/current.tmp" && mv -T "$P/current.tmp" "$P/current"; changed "current → releases/$tag (전: ${current_rel:-없음})"; fi
if grep -qx "AWBS_IMAGE_TAG=$tag" "$ENV_FILE"; then kept "AWBS_IMAGE_TAG=$tag"
elif [[ "$mode" != prepare || -z "$current_rel" ]]; then
  t="$(mktemp)"; sed "s|^AWBS_IMAGE_TAG=.*|AWBS_IMAGE_TAG=$tag|" "$ENV_FILE" > "$t"
  install -o "$OWNER" -g "$OWNER_GROUP" -m 0644 "$t" "$ENV_FILE.new" && mv -f "$ENV_FILE.new" "$ENV_FILE"; rm -f "$t"
  changed "AWBS_IMAGE_TAG=$tag"
fi

say "11. 서비스 파일"
units="$(mktemp -d)"
docker_after="" docker_requires=""
if systemctl cat docker.service >/dev/null 2>&1; then docker_after=" docker.service"; docker_requires="Requires=docker.service"
  say "  docker 종류: Docker Engine(docker.service 있음) → Requires/After=docker.service"
else say "  docker 종류: Docker Desktop(docker.service 없음) → 시작 전에 wait-docker 180초"; fi
render() { sed -e "s|@PREFIX@|$prefix|g" -e "s|@DOCKER_AFTER@|$docker_after|" -e "s|@DOCKER_REQUIRES@|$docker_requires|" "$1"; }
render "$rel/deploy/install/agent-wbs.service.in" > "$units/agent-wbs.service"
render "$rel/deploy/install/agent-wbs-certcheck.service.in" > "$units/agent-wbs-certcheck.service"
cp "$rel/deploy/install/agent-wbs-certcheck.timer" "$units/agent-wbs-certcheck.timer"
if verify_out="$(systemd-analyze verify "$units/agent-wbs.service" "$units/agent-wbs-certcheck.service" "$units/agent-wbs-certcheck.timer" 2>&1)"; then
  ok "systemd-analyze verify 통과"
else
  printf '%s\n' "$verify_out" | sed 's/^/       /'; rm -rf "$units"; die "서비스 파일 검증 실패"
fi
if [[ "$mode" == prepare ]]; then
  say "  준비 단계: 서비스 파일을 설치하지 않습니다(검증만). 전환 때 --activate"
else
  reload_needed=0
  for u in agent-wbs.service agent-wbs-certcheck.service agent-wbs-certcheck.timer; do
    if [[ -e "$SYSTEMD_DIR/$u" ]] && cmp -s "$units/$u" "$SYSTEMD_DIR/$u"; then kept "$SYSTEMD_DIR/$u"
    else install -m 0644 "$units/$u" "$SYSTEMD_DIR/.$u.new" && mv -f "$SYSTEMD_DIR/.$u.new" "$SYSTEMD_DIR/$u"; changed "$SYSTEMD_DIR/$u"; reload_needed=1; fi
  done
  # 서비스 파일 내용이 같아도 늘 다시 읽힌다. 왜: 지난 실행이 파일만 쓰고 daemon-reload 전에 멈췄다면 내용 비교로는 알 수 없다.
  systemctl daemon-reload || die "systemctl daemon-reload 실패. 원인을 고친 뒤 같은 명령으로 다시 실행하세요."
  ((reload_needed)) || true
  if systemctl is-enabled --quiet agent-wbs.service 2>/dev/null; then kept "agent-wbs.service enable"
  else systemctl enable agent-wbs.service; changed "agent-wbs.service enable(부팅 때 자동 시작, 지금 시작은 안 함)"; fi
  if systemctl is-enabled --quiet agent-wbs-certcheck.timer 2>/dev/null; then kept "agent-wbs-certcheck.timer enable"
  else systemctl enable --now agent-wbs-certcheck.timer; changed "agent-wbs-certcheck.timer enable --now(매일 인증서 확인)"; fi
fi
rm -rf "$units"

if ((upgrade || pending)) && [[ "$mode" != prepare ]]; then
  say "12. 새 판 적용"
  back="$current_rel"; ((pending)) && back="$pending_from"
  hint="고친 뒤 같은 명령으로 다시 실행하면 적용(reload·health)을 다시 합니다. 되돌리기: sudo $P/bin/agent-wbs use $back"
  if systemctl is-active --quiet agent-wbs.service; then
    systemctl reload agent-wbs.service || die "reload 실패. $hint"
    if curl -fsS --max-time 15 --cacert "$P/share/ca.crt" -o /dev/null "https://127.0.0.1:$web_port/health/db"; then ok "https://127.0.0.1:$web_port/health/db 정상"
    else die "health 확인 실패. $hint"; fi
    changed "새 판 적용(reload·health 확인)"
  else
    say "  서비스가 꺼져 있습니다. 다음 start 때 새 판으로 뜹니다(시작 전 preflight가 다시 점검)."
  fi
  rm -f "$pending_file"
fi

say ""
say "완료: 바뀐 것 $changes 개"
if [[ "$mode" == prepare ]]; then
  say "다음(전환): 옛 서버 down(볼륨 남김) → sudo bash install.sh --prefix=$prefix --activate"
elif ! systemctl is-active --quiet agent-wbs.service 2>/dev/null; then
  say "시작: sudo systemctl start agent-wbs.service"
  say "확인: curl --cacert $P/share/ca.crt https://127.0.0.1:$web_port/health/db"
fi
