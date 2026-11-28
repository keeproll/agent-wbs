#!/usr/bin/env bash
# 시험 전용 사설 인증서 만들기(owner-cert.md 2단계와 같은 모양). 임시 폴더에만 쓴다. 키 값은 출력하지 않는다.
#   OUT=<새 폴더> [CA_DAYS=3650] [LEAF_DAYS=397] [CA_DIR=<이미 있는 CA 폴더(ca.crt, ca-offline/ca.key)>] [BAD_KEY=web] bash make-test-certs.sh
#   CA_DIR을 주면 그 CA로 서버 인증서만 새로 만든다(같은 CA 갱신 시험). BAD_KEY=<이름>은 그 인증서와 짝이 아닌 키를 넣는다.
set -euo pipefail
umask 077
O=openssl
OUT="${OUT:?OUT}"; CA_DAYS="${CA_DAYS:-3650}"; LEAF_DAYS="${LEAF_DAYS:-397}"
[[ ! -e "$OUT" ]] || { echo "이미 있음: $OUT" >&2; exit 1; }
mkdir -p "$OUT/ca-offline"
key() { "$O" genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out "$1" 2>/dev/null; chmod 0600 "$1"; }
serial() { echo "0x$("$O" rand -hex 16)"; }
if [[ -n "${CA_DIR:-}" ]]; then
  cp "$CA_DIR/ca.crt" "$OUT/ca.crt"; cp "$CA_DIR/ca-offline/ca.key" "$OUT/ca-offline/ca.key"
else
  nc="permitted;DNS:localhost,permitted;DNS:api,permitted;DNS:postgres,permitted;IP:127.0.0.0/255.0.0.0"
  key "$OUT/ca-offline/ca.key"
  "$O" req -x509 -new -key "$OUT/ca-offline/ca.key" -sha256 -days "$CA_DAYS" -set_serial "$(serial)" \
    -subj "/O=Agent WBS (test)/CN=awbs-W2 test CA $RANDOM" \
    -addext "basicConstraints=critical,CA:TRUE,pathlen:0" -addext "keyUsage=critical,keyCertSign,cRLSign" \
    -addext "subjectKeyIdentifier=hash" -addext "nameConstraints=critical,$nc" -out "$OUT/ca.crt" 2>/dev/null
fi
leaf() {
  key "$OUT/$1.key"
  "$O" req -new -key "$OUT/$1.key" -subj "/O=Agent WBS (test)/CN=$1" -out "$OUT/$1.csr" 2>/dev/null
  "$O" x509 -req -in "$OUT/$1.csr" -CA "$OUT/ca.crt" -CAkey "$OUT/ca-offline/ca.key" -sha256 -days "$LEAF_DAYS" -set_serial "$(serial)" \
    -extfile <(printf '%s\n' "basicConstraints=critical,CA:FALSE" "keyUsage=critical,digitalSignature" \
      "extendedKeyUsage=serverAuth" "subjectKeyIdentifier=hash" "authorityKeyIdentifier=keyid" "subjectAltName=$2") \
    -out "$OUT/$1.crt" 2>/dev/null
  rm -f "$OUT/$1.csr"
}
leaf web "IP:127.0.0.1,DNS:localhost"
leaf api "DNS:api,IP:127.0.0.1"
leaf db "DNS:postgres"
if [[ -n "${BAD_KEY:-}" ]]; then key "$OUT/$BAD_KEY.key"; fi
chmod 0644 "$OUT"/*.crt
chmod 0600 "$OUT"/*.key
echo "$OUT"
