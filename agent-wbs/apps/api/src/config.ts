import { deviceTokenHash, loadLoginPin, pinSessionTag } from './platform/login-pin.ts';
import { parseDatabaseUrl } from '@awbs/db';
import { isIP } from 'node:net';
import { effortCap } from './policy/effort-cap.ts';
import { swapPolicy } from './runner/swap.ts';

export interface Config {
  host: string;
  port: number;
  databaseUrl: string;
  poolMax: number;
  logLevel: string;
  lan: boolean;
  origin: string;
  loginPinHash?: string;
  loginPinTag?: string;
  loginDeviceKey?: string;
  trustProxy?: string[];
  tls?: { certFile: string; keyFile: string };
}

function integer(name: string, value: string | undefined, fallback: number, max: number): number {
  if (value === undefined || value === '') return fallback;
  const parsed = Number(value);
  if (!/^\d+$/.test(value) || parsed < 1 || parsed > max) {
    throw new Error(`${name}은 1~${String(max)} 정수여야 합니다.`);
  }
  return parsed;
}

const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'];

export function loadConfig(env: NodeJS.ProcessEnv, api = true): Config {
  const host = env.AWBS_HOST ?? '127.0.0.1';
  const lan = host !== '127.0.0.1' && host !== '::1';
  if (lan && env.AWBS_ALLOW_LAN !== 'true') throw new Error('LAN 공개는 AWBS_ALLOW_LAN=true를 명시해야 합니다.');
  const port = integer('AWBS_PORT', env.AWBS_PORT, 3100, 65_535);
  const certFile = env.AWBS_TLS_CERT_FILE;
  const keyFile = env.AWBS_TLS_KEY_FILE;
  if (api && ((!!certFile !== !!keyFile) || env.NODE_ENV === 'production' && (!certFile || !keyFile))) {
    throw new Error('운영 API에는 AWBS_TLS_CERT_FILE과 AWBS_TLS_KEY_FILE이 모두 필요합니다.');
  }
  const protocol = certFile || env.NODE_ENV === 'production' ? 'https:' : 'http:';
  const origin = env.AWBS_ORIGIN ?? (lan ? '' : `${protocol}//${host === '::1' ? '[::1]' : host}:${String(port)}`);
  const parsedOrigin = URL.parse(origin);
  if (!parsedOrigin || !['http:', 'https:'].includes(parsedOrigin.protocol) || parsedOrigin.origin !== origin) {
    throw new Error('AWBS_ORIGIN은 접속 주소의 Origin이어야 합니다. 예: http://192.168.1.2:3100');
  }
  if ((certFile || env.NODE_ENV === 'production') && parsedOrigin.protocol !== 'https:') {
    throw new Error('TLS 사용 시 AWBS_ORIGIN은 https 주소여야 합니다.');
  }
  const logLevel = env.LOG_LEVEL ?? 'info';
  if (!LOG_LEVELS.includes(logLevel)) throw new Error(`LOG_LEVEL은 ${LOG_LEVELS.join(', ')} 중 하나여야 합니다.`);
  // 최대 Effort 상한(B-5)은 등급 판정이 그때그때 읽는다. 여기서는 잘못된 값으로 시작하지 않게만 검사한다.
  effortCap(env);
  swapPolicy(env);
  const loginPinHash = api ? loadLoginPin(env) : undefined;
  const trustProxy = env.AWBS_TRUST_PROXY?.split(',').map(value => value.trim());
  if (trustProxy?.some(value => {
    const [address = '', prefix, extra] = value.split('/');
    const family = isIP(address);
    return !family || extra !== undefined || prefix !== undefined && (!/^\d+$/.test(prefix) || Number(prefix) < 1 || Number(prefix) > (family === 4 ? 32 : 128));
  })) {
    throw new Error('AWBS_TRUST_PROXY에는 신뢰하는 프록시 IP/CIDR만 쉼표로 구분해 지정하세요.');
  }
  return {
    ...(api && certFile && keyFile ? { tls: { certFile, keyFile } } : {}),
    ...(loginPinHash ? { loginPinHash, loginPinTag: pinSessionTag(loginPinHash, env.AWBS_SECRET_KEY),
      loginDeviceKey: deviceTokenHash('key-derivation', env.AWBS_SECRET_KEY ?? ''),
    } : {}),
    ...(trustProxy ? { trustProxy } : {}),
    host,
    port,
    databaseUrl: parseDatabaseUrl(env.DATABASE_URL),
    poolMax: integer('DB_POOL_MAX', env.DB_POOL_MAX, 10, 100),
    logLevel,
    lan,
    origin,
  };
}
