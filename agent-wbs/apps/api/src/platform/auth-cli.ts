import { readFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { createPool } from '@awbs/db';
import { loadConfig } from '../config.ts';
import { issueRunnerToken, listRememberedDevices, revokeRememberedDevice, revokeRunnerToken, unlockLogin } from './credentials.ts';
import { gradesCommand } from './grades-cli.ts';
import { jobsCommand } from './jobs-cli.ts';
import { taskGradesCommand } from './task-grades-cli.ts';
import { JobsError } from './jobs.ts';
import { runnerPublicKey } from './runner-key.ts';

const config = loadConfig(process.env, false);
const pool = createPool(config.databaseUrl, { onError: () => undefined });
try {
  const [command, runnerId, publicKeyPath] = process.argv.slice(2);
  switch (command) {
    case 'unlock-login': {
      if (process.argv.length > 4 || runnerId !== undefined && runnerId !== '--forget-devices') {
        throw new JobsError('명령: unlock-login [--forget-devices]');
      }
      const forget = runnerId === '--forget-devices';
      await unlockLogin(pool, forget);
      process.stdout.write(forget ? '로그인 대기 제한을 해제하고 기억된 기기를 모두 폐기했습니다.\n' : '로그인 대기 제한을 해제했습니다.\n');
      break;
    }
    case 'devices': {
      if (runnerId === 'list' && publicKeyPath === undefined) {
        process.stdout.write(`${JSON.stringify(await listRememberedDevices(pool))}\n`);
      } else if (runnerId === 'revoke' && publicKeyPath && process.argv.length === 5) {
        const count = await revokeRememberedDevice(pool, publicKeyPath);
        if (!count && publicKeyPath !== 'all') throw new JobsError('기억된 기기를 찾을 수 없습니다. devices list에서 기기 ID를 확인하세요.');
        process.stdout.write(`기억된 기기 표식 ${String(count)}개를 폐기했습니다. 기존 로그인 세션은 원래 만료까지 유지됩니다.\n`);
      } else throw new JobsError('명령: devices list | devices revoke <기기 ID|all>');
      break;
    }
    case 'jobs': {
      await jobsCommand(pool, process.argv.slice(3), text => process.stdout.write(text));
      break;
    }
    case 'grades': {
      await gradesCommand(pool, process.argv.slice(3), text => process.stdout.write(text));
      break;
    }
    case 'task-grades': {
      await taskGradesCommand(pool, process.argv.slice(3), text => process.stdout.write(text));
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
    default: throw new JobsError('명령: unlock-login [--forget-devices] | devices list | devices revoke <기기 ID|all> | runner-token <ID> <공개키 파일> | revoke-runner(표준 입력) | jobs open | jobs reissue | grades list | grades set | grades unset | task-grades replace-model | task-grades rejudge-disallowed');
  }
} catch (error) {
  process.stderr.write(error instanceof JobsError ? `${error.message}\n` : '관리 명령 실패: 명령·입력·DB 연결 상태를 확인하세요.\n');
  process.exitCode = 1;
} finally { await pool.end(); }
