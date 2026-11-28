import { createHash, randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import type { Pool, PoolClient } from '@awbs/db';
import { inEpoch } from './transaction.ts';

export const randomToken = (): string => randomBytes(32).toString('base64url');
export const tokenHash = (token: string): string => createHash('sha256').update(token).digest('hex');

async function credentialWrite<T>(pool: Pool, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const state = (await pool.query<{ epoch: number }>('select epoch from system_state where id=1')).rows[0];
  assert(state, '시스템 초기값이 필요합니다.');
  return inEpoch(pool, state.epoch, fn);
}

export async function issueRunnerToken(pool: Pool, runnerId: string, publicKey: string): Promise<string> {
  if (!runnerId.trim() || !publicKey.trim()) throw new Error('Runner ID와 공개키가 필요합니다.');
  const token = randomToken();
  await credentialWrite(pool, (client) => client.query('insert into runner_tokens(token_hash,runner_id,public_key) values($1,$2,$3)', [tokenHash(token), runnerId, publicKey]));
  return token;
}

export async function revokeRunnerToken(pool: Pool, token: string): Promise<void> {
  await credentialWrite(pool, (client) => client.query('update runner_tokens set revoked_at=now() where token_hash=$1 and revoked_at is null', [tokenHash(token)]));
}

export async function unlockLogin(pool: Pool): Promise<void> {
  await credentialWrite(pool, async client => {
    await client.query("insert into login_guards(key) values('*') on conflict do nothing");
    await client.query("select key from login_guards where key='*' for update");
    // 대기 중인 로그인도 같은 전역 행을 이어서 잠글 수 있게 행 자체는 유지한다.
    await client.query("delete from login_guards where key<>'*'");
    await client.query("update login_guards set failures=0,blocked_until=0,seen_at=0 where key='*'");
  });
}
