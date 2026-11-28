import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** 인증서·키는 실행마다 임시 폴더에만 만든다. 만료 시험은 2020년으로 고정한다. */
export function tlsFixture() {
  const root = mkdtempSync(join(tmpdir(), 'awbs-w4-tls-'));
  const openssl = (...args: string[]) => execFileSync('openssl', args, { cwd: root, stdio: 'pipe' });
  const read = (name: string) => readFileSync(join(root, name), 'utf8');
  for (const ca of ['ca', 'other']) {
    openssl('req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', `${ca}.key`, '-out', `${ca}.crt`, '-days', '2', '-subj', `/CN=awbs-w4-${ca}`, '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign');
  }
  writeFileSync(join(root, 'index'), '');
  writeFileSync(join(root, 'serial'), '01\n');
  writeFileSync(join(root, 'ca.cnf'), `[ca]\ndefault_ca=local\n[local]\ndatabase=index\nserial=serial\nnew_certs_dir=.\ncertificate=ca.crt\nprivate_key=ca.key\ndefault_md=sha256\npolicy=names\n[names]\ncommonName=supplied\n`);
  for (const name of ['good', 'wrong-name', 'expired']) {
    openssl('req', '-new', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', `${name}.key`, '-out', `${name}.csr`, '-subj', `/CN=awbs-w4-${name}`);
    writeFileSync(join(root, `${name}.ext`), `basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\nsubjectAltName=${name === 'wrong-name' ? 'DNS:wrong.invalid' : 'IP:127.0.0.1,DNS:localhost'}\n`);
    if (name === 'expired') openssl('ca', '-batch', '-config', 'ca.cnf', '-in', `${name}.csr`, '-out', `${name}.crt`, '-extfile', `${name}.ext`, '-startdate', '200101000000Z', '-enddate', '200102000000Z', '-notext');
    else openssl('x509', '-req', '-in', `${name}.csr`, '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial', '-out', `${name}.crt`, '-days', '1', '-extfile', `${name}.ext`);
  }
  return { root, read, ca: read('ca.crt'), server: (name = 'good') => ({ key: read(`${name}.key`), cert: read(`${name}.crt`) }) };
}
