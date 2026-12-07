// 웹 보기 서버의 상태 파일(.web.json)과 기록(.web.log). 서버, muwi web, setup --remove가 함께 쓴다.
//   setup --remove는 모든 muwi 명령(훅 포함)이 불러오는 보기 모듈에서 부르므로, 이 파일은 node 기본 모듈만 쓴다 (서버 모듈은 muwi web을 칠 때만 불러온다)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * .web.json. port: 지금(또는 마지막으로) 듣는 포트. preferredPort: 듣고 싶었는데 그때 쓰이고 있던 포트 (다음에 먼저 해 본다).
 * pid·version: 지금 떠 있는 서버 (pid가 없으면 떠 있는 서버가 없거나 끝나는 중).
 * left: 끝나라고 한(적어 둔 것을 지운) 서버. 그 서버가 아직 포트를 잡고 있으면 muwi web이 끈다 (그 포트에서 답한 쪽이 알려 준 pid만 믿고 끄지 않게 여기 적힌 것만 끈다)
 */
export type WebState = { port: number; token: string; preferredPort?: number; pid?: number; version?: string; startedAt?: string; left?: { pid: number; startedAt?: string } };

export const stateFile = (dir: string) => path.join(dir, '.web.json');
export const logFile = (dir: string) => path.join(dir, '.web.log');

export function readState(dir: string): WebState | null {
  return parseState(stateText(dir));
}

/** .web.json의 글. 없으면 null, 읽지 못했으면 undefined (Windows에서 백신이나 색인이 잠깐 잡았다. 서버는 다음 확인에서 다시 본다) */
export function stateText(dir: string): string | null | undefined {
  try {
    return fs.readFileSync(stateFile(dir), 'utf8');
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? null : undefined;
  }
}

/** .web.json의 글을 푼다. 없거나 모양이 맞지 않으면 null */
export function parseState(text: string | null | undefined): WebState | null {
  if (!text) return null;
  try {
    const s = JSON.parse(text);
    if (typeof s?.port !== 'number' || typeof s?.token !== 'string' || !s.token) return null;
    if (s.preferredPort !== undefined && typeof s.preferredPort !== 'number') delete s.preferredPort;
    if (s.left !== undefined && typeof s.left?.pid !== 'number') delete s.left;
    return s;
  } catch {
    return null;
  }
}

/**
 * 토큰이 들어 있으므로 나만 읽게 적는다. Windows는 백신이나 색인이 .web.json을 잠깐 잡고 있으면 바꿔 넣기(rename)가 EPERM·EBUSY로
 * 실패한다. 몇 번 기다렸다 다시 한다 (서버가 뜨거나 다시 들을 때 적지 못하면 끝나 버린다)
 */
export function writeState(dir: string, s: WebState) {
  fs.mkdirSync(dir, { recursive: true });
  const file = stateFile(dir);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(s, null, 2) + '\n', { mode: 0o600 });
  for (let i = 0; ; i++) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (process.platform !== 'win32' || i >= 9 || !(code === 'EPERM' || code === 'EBUSY' || code === 'EACCES')) {
        fs.rmSync(tmp, { force: true });
        throw e;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
}

/** 그 pid의 프로세스가 있는가 */
export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * 적어 둔 서버 프로세스가 아직 살아 있나. 컴퓨터를 다시 켜기 전에 뜬 서버면 살아 있지 않다
 * (그 번호를 다른 프로세스가 받았을 수 있다). 서버가 토큰으로 답해서 누구인지 안 뒤에는 쓰지 않는다 (alive로 본다)
 */
export function serverAlive(s: Pick<WebState, 'pid' | 'startedAt'>): boolean {
  if (!s.pid || !alive(s.pid)) return false;
  const booted = Date.now() - os.uptime() * 1000;
  return !(s.startedAt && Date.parse(s.startedAt) < booted);
}

/** .web.json에서 지금 서버를 지운다 (포트와 토큰은 남긴다). 그 서버는 끝나라고 한 서버(left)로 적어 둔다 */
export function forget(dir: string) {
  const s = readState(dir);
  if (s?.pid === undefined) return false;
  const { pid, version: _version, startedAt, ...keep } = s;
  writeState(dir, { ...keep, left: { pid, ...(startedAt ? { startedAt } : {}) } });
  return true;
}

/**
 * 적어 둔 pid를 지운다. 서버는 그것을 보고 1분 안에 스스로 끝난다 (기다리지 않고 끝내야 할 때: setup --remove).
 * 그 pid가 살아 있었으면 true (재부팅 뒤처럼 서버 없이 pid만 남아 있었으면 false)
 */
export function releaseServer(dir: string): boolean {
  const s = readState(dir);
  return forget(dir) && Boolean(s && serverAlive(s));
}

/** 서버 기록(.web.log)에 한 줄 더한다. 적지 못해도 넘어간다 */
export function appendLog(dir: string, line: string) {
  try {
    fs.appendFileSync(logFile(dir), `${line}\n`);
  } catch {
    // 기록은 돕는 것이다
  }
}

/** 서버가 남긴 글에서 까닭이 되는 줄. Node가 죽을 때 끝에 찍는 판 줄(Node.js v24…)과 빈 줄은 건너뛰고, 오류나 muwi web의 줄을 고른다 */
export function reasonOf(text: string): string {
  const lines = text.split('\n').map(l => l.trim()).filter(l => l && !/^Node\.js v\d/.test(l)).slice(-20);
  return lines.findLast(l => /^muwi web:|Error\b/.test(l)) ?? lines.at(-1) ?? '';
}
