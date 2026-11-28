// 서버가 실제로 내미는 TLS 인증서의 일련번호를 읽는다(설계 5.9 갱신 5단계). agent-wbs renew-cert·replace-ca가 부른다.
//   node tls-probe.mjs <이름>=<호스트>:<포트>[/<검증 이름>][-starttls] …
//   예) web=127.0.0.1:8443  api=127.0.0.1:3100/api  db=postgres:5432/postgres-starttls
// CA 파일은 /probe/ca.crt(또는 AWBS_PROBE_CA). 그 CA만 믿고 이름까지 검증한다. 검증에 실패하면 그 이름은 FAIL.
// 출력: 한 줄 "web=<일련번호> api=<일련번호> …" (16진수 대문자, 앞의 0 없음). 키·비밀은 다루지 않는다.
import { readFileSync } from 'node:fs';
import net from 'node:net';
import tls from 'node:tls';

const ca = readFileSync(process.env.AWBS_PROBE_CA ?? '/probe/ca.crt');

function parse(arg) {
  const m = /^([a-z]+)=([^:/]+):(\d+)(?:\/([a-z0-9.-]+?))?(-starttls)?$/.exec(arg);
  if (!m) throw new Error(`형식: ${arg}`);
  return { name: m[1], host: m[2], port: Number(m[3]), servername: m[4], starttls: Boolean(m[5]) };
}

function handshake(target, socket) {
  return new Promise((resolve, reject) => {
    const opts = { ca, rejectUnauthorized: true, minVersion: 'TLSv1.2' };
    if (socket) opts.socket = socket; else { opts.host = target.host; opts.port = target.port; }
    if (target.servername) opts.servername = target.servername;
    else if (!net.isIP(target.host)) opts.servername = target.host;
    else opts.host = target.host; // IP는 SAN의 IP 항목으로 검증한다
    const s = tls.connect(opts, () => {
      const serial = s.getPeerCertificate().serialNumber ?? '';
      s.end();
      resolve(serial.toUpperCase().replace(/^0+/, ''));
    });
    s.setTimeout(8000, () => s.destroy(new Error('timeout')));
    s.on('error', reject);
  });
}

// PostgreSQL은 평문으로 SSLRequest(8바이트)를 보내고 'S'를 받은 뒤 TLS를 시작한다.
function postgresStartTls(target) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(target.port, target.host, () => {
      const req = Buffer.alloc(8);
      req.writeInt32BE(8, 0);
      req.writeInt32BE(80877103, 4);
      sock.write(req);
    });
    sock.setTimeout(8000, () => sock.destroy(new Error('timeout')));
    sock.once('data', (b) => {
      if (b[0] !== 0x53) { sock.destroy(); reject(new Error('SSL 거부')); return; }
      sock.setTimeout(0);
      handshake(target, sock).then(resolve, reject);
    });
    sock.on('error', reject);
  });
}

const out = [];
for (const arg of process.argv.slice(2)) {
  const t = parse(arg);
  try {
    out.push(`${t.name}=${t.starttls ? await postgresStartTls(t) : await handshake(t)}`);
  } catch {
    out.push(`${t.name}=FAIL`);
  }
}
console.log(out.join(' '));
