// 웹 보기 서버의 상태 파일(.web.json)과 기록(.web.log). 서버, muwi web, setup --remove가 함께 쓴다.
//   setup --remove는 모든 muwi 명령(훅 포함)이 불러오는 보기 모듈에서 부르므로, 이 파일은 node 기본 모듈만 쓴다 (서버 모듈은 muwi web을 칠 때만 불러온다)
import crypto from 'node:crypto';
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
export const lockFile = (dir: string) => path.join(dir, '.web.lock');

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

/** 잡고 있는 동안 잠금의 시각을 이만큼마다 새로 한다. 이보다 훨씬 오래(LOCK_STALE) 그대로인 잠금은 잡은 쪽이 멈춘 것이다 */
export const LOCK_BEAT = 5_000;
export const LOCK_STALE = 30_000;

/** 잠금에 적는 것: 잡은 프로세스와, 한 프로세스 안에서도 잡을 때마다 다른 값 */
export const lockMark = () => `${process.pid} ${crypto.randomBytes(6).toString('hex')}`;

/** 잠금 파일의 내용. 없으면 null */
export const readLock = (lock: string): string | null => {
  try {
    return fs.readFileSync(lock, 'utf8');
  } catch {
    return null;
  }
};

/** 그 폴더에 파일을 만들 수 있나 (만들어 보고 지운다). 권한이 없거나 읽기 전용이면 false. 그 밖의 오류는 쓸 수 있는 것으로 본다 */
export function canWrite(dir: string): boolean {
  const probe = path.join(dir, `.web.write-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  try {
    fs.writeFileSync(probe, '', { flag: 'wx' });
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return !(code === 'EPERM' || code === 'EACCES' || code === 'EROFS');
  }
  try {
    fs.unlinkSync(probe);
  } catch {
    // 남아도 점 파일이라 기록으로 읽히지 않는다
  }
  return true;
}

const REAP_STALE = 10_000;

function isStaleLock(lock: string, held: string, maxAge = LOCK_STALE): boolean {
  const pid = Number(held.split(' ')[0]);
  return (pid > 0 && !alive(pid)) || Date.now() - fs.statSync(lock).mtimeMs > maxAge;
}

/**
 * Acquire the server lifecycle lock (.web.lock) once. Returns true if acquired, false if held by another live process.
 * Stale locks (dead pid or untouched for >30s) are reaped under a short-lived .reap guard so a live lock acquired
 * concurrently is never moved or deleted.
 */
export function grabLock(lock: string, mine: string): boolean {
  const reap = `${lock}.reap`;
  for (let i = 0; i < 10; i++) {
    try {
      fs.writeFileSync(lock, mine, { flag: 'wx' });
      return true;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      // Windows reports EPERM/EACCES/EBUSY when recreating a file just unlinked while AV/indexer holds a handle.
      // Distinguish that from an unwritable directory by probing with a separate filename.
      if (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY')) {
        if (!canWrite(path.dirname(lock))) throw e;
        return false;
      }
      if (code !== 'EEXIST') throw e;
    }
    const held = readLock(lock);
    if (held === null) continue;
    let stale: boolean;
    try {
      stale = isStaleLock(lock, held);
    } catch {
      continue;
    }
    if (!stale) return false;
    // Serialize stale-lock removal so two reapers cannot clobber a freshly acquired lock.
    try {
      fs.writeFileSync(reap, mine, { flag: 'wx' });
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') return false;
      const reapHeld = readLock(reap);
      try {
        if (reapHeld !== null && isStaleLock(reap, reapHeld, REAP_STALE)) fs.rmSync(reap, { force: true });
      } catch {
        // already removed
      }
      return false;
    }
    try {
      const current = readLock(lock);
      if (current === held) {
        try {
          if (isStaleLock(lock, current)) fs.rmSync(lock, { force: true });
        } catch {
          // already removed
        }
      }
    } finally {
      releaseLock(reap, mine);
    }
  }
  return false;
}

/** 잡은 잠금을 푼다. 내가 적은 그대로일 때만 지운다 */
export function releaseLock(lock: string, mine: string) {
  try {
    if (readLock(lock) === mine) fs.rmSync(lock, { force: true });
  } catch {
    // 남은 잠금은 30초 뒤 치워진다
  }
}

/**
 * 적어 둔 pid를 지운다. 서버는 그것을 보고 1분 안에 스스로 끝난다 (기다리지 않고 끝내야 할 때: setup --remove).
 * 서버를 띄우거나 바꿔 띄우는 쪽(muwi web, 새 판으로 옮기는 서버)과 같은 잠금을 wait까지 기다려 잡고 한다: 그 사이에 지우면 새로 뜬 서버가 자기를 적어서 계속 돈다.
 * 잡지 못하면(오래 쥐고 있다, 잠금을 만들 수 없다) 잠금 없이 한다 (제거를 막지 않는다).
 * 그 pid가 살아 있었으면 true (재부팅 뒤처럼 서버 없이 pid만 남아 있었으면, 띄운 적이 없으면 false).
 * busy: 다른 쪽이 잠금을 쥐고 있어 기다리기 시작할 때 한 번. unlocked: 끝내 잡지 못해 잠금 없이 할 때 (그사이 새로 뜬 서버가 자기를 다시 적었을 수 있다)
 */
export function releaseServer(dir: string, wait = 30_000, o: { busy?: () => void; unlocked?: () => void } = {}): boolean {
  const lock = lockFile(dir);
  // 띄운 적이 없다 (기록 폴더나 .web.json이 없고, 띄우는 중인 쪽의 잠금도 없다): 끝낼 서버가 없다. 잠그려고 폴더를 만들지 않는다
  if (!fs.existsSync(stateFile(dir)) && !fs.existsSync(lock)) return false;
  const mine = lockMark();
  let got = false;
  try {
    for (const until = Date.now() + wait; !(got = grabLock(lock, mine)) && Date.now() < until; ) {
      if (o.busy) {
        o.busy();
        o = { ...o, busy: undefined };
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
  } catch {
    // 잠금을 만들 수 없다
  }
  if (!got) o.unlocked?.();
  try {
    const s = readState(dir);
    return forget(dir) && Boolean(s && serverAlive(s));
  } finally {
    if (got) releaseLock(lock, mine);
  }
}

/** 서버가 남긴 글에서 까닭이 되는 줄. Node가 죽을 때 끝에 찍는 판 줄(Node.js v24…)과 빈 줄은 건너뛰고, 오류나 muwi web의 줄을 고른다 */
export function reasonOf(text: string): string {
  // 서버 기록의 줄은 시각으로 시작한다 (까닭으로 보일 때는 뺀다)
  const lines = text.split('\n').map(l => l.trim().replace(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z /, '')).filter(l => l && !/^Node\.js v\d/.test(l)).slice(-20);
  return lines.findLast(l => /^muwi web:|Error\b/.test(l)) ?? lines.at(-1) ?? '';
}
