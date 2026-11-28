import { readFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { createPool } from '@awbs/db';
import { loadConfig } from '../config.ts';
import { issueRunnerToken, revokeRunnerToken, unlockLogin } from './credentials.ts';
import { jobsCommand } from './jobs-cli.ts';
import { JobsError } from './jobs.ts';
import { runnerPublicKey } from './runner-key.ts';

const config = loadConfig(process.env, false);
const pool = createPool(config.databaseUrl, { onError: () => undefined });
try {
  const [command, runnerId, publicKeyPath] = process.argv.slice(2);
  switch (command) {
    case 'unlock-login': {
      await unlockLogin(pool);
      process.stdout.write('로그인 대기 제한을 해제했습니다.\n');
      break;
    }
    case 'jobs': {
      await jobsCommand(pool, process.argv.slice(3), text => process.stdout.write(text));
      break;
    }
    case 'runner-token': {
      if (!runnerId || !publicKeyPath) throw new Error('Runner ID와 공개키 파일 경로가 필요합니다.');
      const publicKey = runnerPublicKey(await readFile(publicKeyPath, 'utf8')).export({ type: 'spki', format: 'pem' });
      process.stdout.write(`${await issueRunnerToken(pool, runnerId, publicKey)}\n`);
      break;
    }
    case 'revoke-runner': {
      const token = readFileSync(0, 'utf8').trim();
      await revokeRunnerToken(pool, token);
      process.stdout.write('Runner 토큰을 폐기했습니다.\n');
      break;
    }
    default: throw new JobsError('명령: unlock-login | runner-token <ID> <공개키 파일> | revoke-runner(표준 입력) | jobs open | jobs reissue');
  }
} catch (error) {
  process.stderr.write(error instanceof JobsError ? `${error.message}\n` : '관리 명령 실패: 명령·입력·DB 연결 상태를 확인하세요.\n');
  process.exitCode = 1;
} finally { await pool.end(); }
