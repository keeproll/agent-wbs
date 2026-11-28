"""시험 전용: sudo 없이 띄울 때만 쓰는 compose 사본 고치기. 운영 compose(W1 소유)는 바꾸지 않는다.

왜: postgres는 키 파일이 「DB 계정 소유 0600」 또는 「root 소유 0640」일 때만 받는다. 운영 설치는 root:awbs-secret 0640이라 그대로 되지만,
sudo 없는 시험은 root 소유 파일을 만들 수 없다. 그래서 시험 사본에서만 postgres가 시작할 때 키를 자기(999) 소유 0600 임시 파일로 복사해 읽게 한다.
나머지(TLS 1.3, verify-full, pg_hba hostssl, user 999, group_add)는 그대로 시험한다.
  python3 patch-compose-nonroot.py <compose 파일>   (그 자리에서 고친다)
"""
import sys

path = sys.argv[1]
text = open(path, encoding="utf-8").read()
old_key = "'ssl_key_file=/run/secrets/db_key'"
anchor = "    user: '999:999'\n"
if text.count(old_key) != 1 or text.count(anchor) != 1:
    sys.exit(f"고칠 자리를 찾지 못함: {path}")
text = text.replace(old_key, "'ssl_key_file=/tmp/awbs-test-db.key'")
text = text.replace(anchor, anchor + "    entrypoint: ['sh', '-c', 'install -m 0600 /run/secrets/db_key /tmp/awbs-test-db.key && exec docker-entrypoint.sh \"$$@\"', '--']\n")
open(path, "w", encoding="utf-8").write(text)
print(f"시험 사본 고침: {path}")
