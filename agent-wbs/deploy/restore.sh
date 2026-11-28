#!/usr/bin/env bash
# Agent WBS 복원(M8-06). 백업 폴더 하나를 「새」 DB·데이터 볼륨에 되살린다. 저장소 맨 위 폴더에서 실행한다.
#   AWBS_STACK=<대상 이름> bash agent-wbs/deploy/restore.sh <백업 폴더>
#
# 안전 규칙: 대상의 DB 볼륨(<대상>-pgdata)이나 데이터 볼륨(<대상>-data)이 이미 있으면 멈춘다.
#   왜: 복원은 덮어쓰기가 아니라 「빈 곳에 새로 만들기」여야 실수로 지금 데이터를 지우지 않는다.
#   운영 이름(awbs-prod)으로 되살려야 한다면 옛 볼륨을 owner가 직접 지운 뒤 실행한다(docs/ops/operations.md 「복원」).
# 비밀 파일은 백업에 없다. 대상 AWBS_PROD_HOME/secrets의 secret-key가 백업한 쪽과 같아야 암호화한 토큰을 열 수 있다.
#
# 이미지 규칙: 백업 manifest에 적힌 이미지(꼬리표와 ID)로만 복원한다. 이미지를 새로 만들지 않는다.
#   - AWBS_IMAGE_TAG를 주지 않으면 manifest의 image_tag를 쓰고, manifest의 두 이미지 ID(app·web)가 모두 있어야 하며 이 PC의 이미지 ID와 같아야 한다.
#   - AWBS_IMAGE_TAG를 직접 주면 그 꼬리표를 쓴다(예: 같은 커밋을 다시 빌드해 ID가 달라진 경우). owner가 판단한 값이다.
#   - 이미지가 없거나 ID가 다르면 아무것도 만들기 전에 멈춘다.
#   왜: DB를 백업 시점으로 되돌리면서 새 프로그램을 띄우면, 새 프로그램이 새 마이그레이션을 실행해 「되돌림」이 깨진다.
#
# 순서와 이유
# 1. 파일 sha256을 manifest와 대조한다. 왜: 옮기다 깨진 파일로 복원하지 않는다.
# 2. 빈 DB 서버를 처음 띄웠다가 멈추고, 트랜잭션 번호의 epoch(위쪽 32비트)를 백업 쪽보다 1 크게 올린다(pg_resetwal -e).
#    왜: 보고서 이력은 트랜잭션 번호(xid8)로 커밋 시각을 찾는다(commit_log·commit_real·state_log).
#        새 DB 서버는 번호를 작은 값부터 다시 매기므로, 그대로 두면 새 변경이 백업 안의 옛 번호와 겹쳐
#        새 변경의 커밋 시각이 기록되지 않거나 옛 시각으로 읽힌다. epoch를 올리면 새 번호가 언제나 옛 번호보다 크다.
# 3. 역할(roles.sql) → DB(pg_restore, 한 트랜잭션) → 지문 대조 → 데이터 파일 순서로 되살린다.
# 4. api·worker는 켜지 않는다. 켜는 명령은 마지막에 보여 준다.
set -euo pipefail
umask 077

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
backup="${1:?사용법: AWBS_STACK=<대상 이름> bash agent-wbs/deploy/restore.sh <백업 폴더>}"
backup="$(cd "$backup" && pwd)"
export AWBS_STACK="${AWBS_STACK:-awbs-prod}"
# compose 파일 경로. 기본은 이 폴더의 compose.prod.yaml. 옛 이미지로 복원할 때는 그 판의 compose 파일을 넘긴다(설계 2.6 ②).
compose_file="${AWBS_COMPOSE_FILE:-$here/compose.prod.yaml}"
compose=(docker compose -p "$AWBS_STACK" -f "$compose_file")
pg="$AWBS_STACK-postgres"

log() { printf '[restore %s] %s\n' "$(date -u +%H:%M:%SZ)" "$*" >&2; }
field() { sed -n "s/^$1=//p" "$backup/manifest.txt" | head -n1; }

[[ -r "$backup/manifest.txt" ]] || { echo "manifest.txt가 없습니다: $backup" >&2; exit 2; }
db="$(field database)"
export AWBS_DB_NAME="${AWBS_DB_NAME:-$db}"
if [[ "$AWBS_DB_NAME" != "$db" ]]; then echo "AWBS_DB_NAME($AWBS_DB_NAME)이 백업의 DB 이름($db)과 다릅니다." >&2; exit 2; fi
epoch="$(field xid_epoch)"
[[ "$epoch" =~ ^[0-9]+$ ]] || { echo "manifest의 xid_epoch가 없습니다." >&2; exit 2; }

manifest_tag="$(field image_tag)"
[[ -n "$manifest_tag" ]] || manifest_tag="$(field image | sed -n 's/^awbs-app://p')"
if [[ -n "${AWBS_IMAGE_TAG:-}" ]]; then
  tag="$AWBS_IMAGE_TAG"; explicit=1
else
  tag="$manifest_tag"; explicit=0
fi
[[ "$tag" =~ ^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$ ]] || { echo "복원에 쓸 이미지 꼬리표를 정하지 못했습니다(manifest image_tag 없음). AWBS_IMAGE_TAG로 정하세요." >&2; exit 2; }
# 기본 경로(꼬리표를 직접 주지 않음)는 manifest에 두 이미지 ID가 모두 제 형식으로 있어야 한다. 없으면 대조할 수 없으므로 멈춘다.
# 왜: 이름(꼬리표)이 같다고 백업 때와 같은 이미지라는 뜻은 아니다. 대조 정보가 빠진 것을 「같음」으로 보면 안 된다.
# 이미지 ID가 없는 예전 백업은 owner가 쓸 이미지를 확인한 뒤 AWBS_IMAGE_TAG=<꼬리표>로 직접 정한다(docs/ops/operations.md §7.2).
if [[ $explicit == 0 ]]; then
  for key in image_id web_image_id; do
    if [[ ! "$(field "$key")" =~ ^sha256:[0-9a-f]{64}$ ]]; then
      echo "manifest의 $key 가 없거나 형식이 잘못되었습니다. 백업 때의 이미지를 확인할 수 없어 멈춥니다. 쓸 이미지를 확인한 뒤 AWBS_IMAGE_TAG=<꼬리표>로 직접 정하세요." >&2
      exit 6
    fi
  done
fi
for kind in app web; do
  if ! id="$(docker image inspect -f '{{.Id}}' "awbs-$kind:$tag")" || [[ -z "$id" ]]; then
    echo "이미지 awbs-$kind:$tag 가 이 PC에 없습니다. 백업한 커밋($(field git_commit))으로 build.sh를 실행해 준비한 뒤, AWBS_IMAGE_TAG=<꼬리표>로 다시 실행하세요." >&2
    exit 6
  fi
  want="$(field "$([[ $kind == app ]] && echo image_id || echo web_image_id)")"
  if [[ $explicit == 0 && "$id" != "$want" ]]; then
    echo "awbs-$kind:$tag 의 이미지 ID가 백업 때와 다릅니다(지금 $id, 백업 $want). 쓸 이미지를 확인한 뒤 AWBS_IMAGE_TAG=<꼬리표>로 직접 정하세요." >&2
    exit 6
  fi
done
export AWBS_IMAGE_TAG="$tag"
log "이미지: awbs-app:$tag, awbs-web:$tag ($([[ $explicit == 1 ]] && echo '직접 정함' || echo 'manifest와 ID 같음'))"

# 필수 입력 누락은 볼륨을 만들기 전에 compose의 구체적인 오류와 함께 중단한다.
"${compose[@]}" config --quiet

log "파일 sha256 대조"
(cd "$backup" && sed -n 's/^sha256 //p' manifest.txt | sha256sum --check --quiet)

existing_volumes="$(docker volume ls --format '{{.Name}}')"
for volume in $existing_volumes; do
  case "$volume" in "$AWBS_STACK-pgdata"|"$AWBS_STACK-data")
    echo "볼륨 $volume 이(가) 이미 있습니다. 복원은 빈 곳에만 합니다(이 스크립트 머리말 「안전 규칙」)." >&2
    exit 3 ;;
  esac
done

log "빈 DB 서버 준비"
"${compose[@]}" up -d --wait postgres >&2
fresh="$(docker exec "$pg" psql -X -tA -U awbs_owner -d postgres -c 'select pg_current_xact_id()::text')"
log "새 서버의 지금 트랜잭션 번호 $fresh, 백업 순간의 번호 $(field xid_at_backup)"
"${compose[@]}" stop postgres >&2
new_epoch=$((epoch + 1))
log "트랜잭션 번호 epoch를 $new_epoch 로 올림(백업 쪽 $epoch)"
"${compose[@]}" run --rm --no-deps -T --user postgres --entrypoint pg_resetwal postgres \
  -e "$new_epoch" /var/lib/postgresql/data >&2
"${compose[@]}" up -d --wait postgres >&2

psql_to() { local target="$1"; shift; docker exec -i "$pg" psql -X -q -v ON_ERROR_STOP=1 -U awbs_owner -d "$target" "$@"; }

log "역할 되살리기"
# awbs_owner는 새 서버를 만들 때 이미 생겼으므로(POSTGRES_USER) 그 줄만 뺀다.
grep -vE '^(CREATE|ALTER) ROLE awbs_owner( |;)' "$backup/roles.sql" | psql_to postgres >&2

log "DB 되살리기(pg_restore)"
docker exec -i "$pg" pg_restore -U awbs_owner -d "$db" --exit-on-error --single-transaction < "$backup/db.dump"
psql_to "$db" -c 'ANALYZE' >&2

log "표 지문 대조"
psql_to "$db" < "$here/sql/fingerprint.sql" > "$backup/fingerprint.restored.tsv"
if ! diff -u "$backup/fingerprint.tsv" "$backup/fingerprint.restored.tsv" >&2; then
  echo "복원한 표 내용이 백업과 다릅니다(위 diff). 대상 볼륨을 지우고 원인을 확인하세요." >&2
  exit 4
fi
tables="$(wc -l < "$backup/fingerprint.tsv")"
log "표 ${tables}개 행 수·지문 모두 같음"

history="$(psql_to "$db" -tAc "select to_regclass('public.commit_log') is not null
  and to_regclass('public.commit_real') is not null
  and to_regclass('public.state_log') is not null
  and to_regclass('public.global_log') is not null")"
if [[ "$history" == t ]]; then
  check="$(psql_to "$db" -tAc "select pg_current_xact_id() > greatest(
  coalesce((select max(xid) from public.commit_log), '0'::xid8),
  coalesce((select max(xid) from public.commit_real), '0'::xid8),
  coalesce((select max(xid) from public.state_log), '0'::xid8),
  coalesce((select max(xid) from public.global_log), '0'::xid8))")"
  if [[ "$check" != t ]]; then
    echo "새 트랜잭션 번호가 백업 안의 번호보다 크지 않습니다. 복원을 쓰지 마세요." >&2
    exit 5
  fi
  log "새 트랜잭션 번호가 백업 안의 모든 번호보다 큼"
else
  log "보고서 이력 표가 없어 트랜잭션 번호 확인을 건너뜀"
fi

log "데이터 파일 되살리기($AWBS_STACK-data)"
# compose로 실행해야 볼륨이 이 구성 소속으로 만들어진다. 비어 있는 볼륨을 처음 붙이면 이미지 폴더의 소유자(node)를 이어받는다.
"${compose[@]}" run --rm --no-deps -T --entrypoint tar worker -C /home/node/.agentwbs -xf - < "$backup/data.tar"
chmod 0600 "$backup/fingerprint.restored.tsv"

log "복원 완료. 앱 켜기(이 명령 그대로):"
echo "AWBS_STACK=$AWBS_STACK AWBS_IMAGE_TAG=$tag AWBS_DB_NAME=$db AWBS_PROD_HOME=${AWBS_PROD_HOME:-$HOME/.agentwbs/prod} docker compose -p $AWBS_STACK -f $compose_file up -d --wait" >&2
if [[ "$AWBS_STACK" == awbs-prod ]]; then
  echo "운영 이름으로 되살렸다면 켜기 전에: bash $here/set-image.sh $tag" >&2
fi
