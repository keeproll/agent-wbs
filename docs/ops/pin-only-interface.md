# 설치기 PIN 인터페이스 (W2)

운영 API는 `AWBS_LOGIN_PIN_FILE` 또는 `AWBS_LOGIN_PIN` 중 정확히 하나를 받는다. 파일 권장 위치는 `<설치 설정 폴더>/secrets/login-pin`, 컨테이너 경로는 `/run/secrets/login_pin`이다. 파일은 소유자만 읽고 쓸 수 있는 0600 일반 파일이며 API 실행 사용자 소유로 둔다. 내용은 ASCII 숫자 여섯 자리와 선택적인 마지막 줄바꿈 하나다. 환경 변수에는 줄바꿈을 넣지 않는다. 둘 다 없거나 둘 다 지정하거나 잘못된 형식이면 API 기동을 거부한다. CLI·worker·migrate에는 PIN이 필요하지 않다.

owner가 비밀 번호를 입력한다. 반복 숫자, 두세 자리 무늬 반복, 순환하는 오름차순·내림차순 연속 숫자와 대표적인 쉬운 번호는 거부한다. 설치기는 입력·파일 내용을 로그나 명령 인수에 남기지 않는다. 자동 생성 시 암호학적 난수로 만들고 같은 검증을 거친다. 저장소·deploy.env·백업 출력에는 PIN을 넣지 않는다.

변경은 파일 또는 환경 변수를 교체한 다음 API를 재시작한다. 이전 PIN으로 만든 세션은 즉시 거부한다. 유출 때문에 바꿀 때 기존 접속도 끊어야 하기 때문이다. 동일한 PIN으로 재시작하면 원래 세션 만료(발급 후 12시간)를 유지한다. Runner 토큰에는 영향이 없다.

`AWBS_TRUST_PROXY`는 기본 미설정(프록시 불신)이다. 사용할 때 Fastify가 지원하는 신뢰 프록시 IP/CIDR 목록을 쉼표로 지정한다. `true`나 전체 인터넷 범위 대신 실제 프록시 주소만 넣는다. 신뢰하는 소켓에서 온 전달 헤더만 클라이언트 주소 계산에 사용한다. 공개 주소 Origin과 HTTPS 설정은 W1의 계약을 따른다.

API는 `AWBS_SECRET_KEY`(DB 백업에 넣지 않는 32바이트 16진수 키)도 필요하다. 메모리에서만 PIN의 scrypt 해시를 쓰고 세션 DB의 `pin_hash`에는 이 키로 만든 HMAC만 쓴다. 키를 바꾸고 재시작해도 이전 세션은 폐기된다. W1 진입점은 이미 `/run/secrets/secret_key`를 읽어 이 환경 변수로 넘긴다.

설치기가 같은 검증을 쓸 수 있는 명령은 `node agent-wbs/apps/api/src/platform/login-pin-check.ts < PIN파일`이다. 빌드한 이미지 안에서는 `node apps/api/dist/platform/login-pin-check.js`로 표준 입력을 받는다. 성공은 종료 코드 0·출력 없음, 거부는 종료 코드 1·비밀을 포함하지 않는 한국어 안내다. 파일은 숫자 6자리+선택 LF 하나만 받으므로 여러 LF·CRLF는 거부한다. Node가 없는 설치기에서는 빌드한 이미지의 Node로 실행할 수 있다.

관리 CLI는 `auth unlock-login [--forget-devices]`이다. 기본은 주소/기기별 실패 기록과 전역 대기·저장 시각을 초기화하면서 기억된 기기를 보존한다. `--forget-devices`는 모든 기기 표식도 폐기한다. PIN·기존 로그인 세션·Runner 토큰은 바꾸지 않는다. 설치판 래퍼는 `agent-wbs unlock-login "$@"`을 `exec_api auth unlock-login "$@"`으로 연결해야 한다. 이 명령은 서버 셸/DB 접근 권한이 있는 관리자만 실행하며 공개 API 경로는 없다.

`auth devices list`는 아직 만료되지 않은 기기의 관리 ID·등록 시각·마지막 PIN 성공 시각·만료 시각만 JSON으로 출력한다. `auth devices revoke <관리 ID|all>`은 지정한 표식 또는 모든 표식을 즉시 폐기한다. 쿠키 원문/HMAC/기기 HMAC 키는 출력하지 않는다. W2 래퍼는 `agent-wbs devices "$@"`을 `exec_api auth devices "$@"`으로 연결한다. 기존 W2 잠금 해제 명령은 인수를 버리므로 `"$@"` 전달을 추가해야 한다.

0050 마이그레이션이 API 시작보다 먼저 필요하다. 새 파일/환경 변수는 없고 기존 `AWBS_SECRET_KEY`에서 기기 표식 전용 HMAC 키를 분리해 만든다. HTTPS PIN 성공 때 자동 등록하며 최대 10개, 마지막 PIN 성공 뒤 90일이다. 기본 잠금 해제에서 기기를 남겨 두는 이유는 공격 중 owner의 전체 잠금 면제를 보존하기 위해서다. PIN/서버 키 변경 후 재시작은 기존 세션과 모든 표식을 폐기한다. 백업 복원 뒤에는 `unlock-login --forget-devices`로 예전 폐기 상태가 되살아나는 것을 막는다.
