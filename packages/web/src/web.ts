// muwi web: 그래프를 브라우저로 본다. 서버가 없으면 뒤에서 띄우고(이 컴퓨터에서만 열리는 주소) 브라우저를 연다.
//   서버는 터미널을 닫아도 돈다. 주소와 토큰은 다시 띄워도 그대로라 북마크해 두거나 T3 Code의 브라우저 패널에 열어 둘 수 있다.
//   muwi web stop으로 끄고, muwi web --status로 떠 있는지와 주소를 본다.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Fail, out, parseArgs, VALUED } from '@muwi/core/kit';
import { olderThan, wrapperState } from '@muwi/core/setup';
import {
  Busy, DEFAULT_PORT, ROOT, SELF, VERSION, answered, chosenPort, comspecOf, hello, homeOf, locked as lockedOr, muwiPath, newToken, portUse, probeServer, refusedText, spawnFailure, spawnServer, stalled, stopChild, waitUp,
} from './server.ts';
import { alive, appendLog, forget, lockFile, logFile, readLock, readState, reasonOf, serverAlive, stateFile, stateText, type WebState, writeState } from './state.ts';

export { releaseServer } from './state.ts';

export const addressOf = (s: Pick<WebState, 'port' | 'token'>) => `http://127.0.0.1:${s.port}/?t=${s.token}`;

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

type Found = WebState & { pid: number; version: string; current: boolean; ok: boolean; root?: string; gaveUp?: string; retryAt?: number };

/**
 * 이 기록 폴더의 서버가 적어 둔 포트에서 적어 둔 토큰으로 답하면 그 서버. current: .web.json에 적힌 지금 서버인가
 * (아니면 setup --remove나 다른 서버가 뜬 뒤라 1분 안에 스스로 끝난다). 적힌 pid가 살아 있는데 답이 늦으면(잠에서 깬 직후) 한 번 더 기다린다
 */
async function find(dir: string): Promise<Found | null> {
  const s = readState(dir);
  if (!s) return null;
  const h = (await hello(s.port, s.token)) ?? (serverAlive(s) ? await hello(s.port, s.token, 5000) : null);
  return h
    ? { ...s, pid: h.pid, version: h.version, current: h.pid === s.pid, ok: h.ok || Boolean(h.root && samePackage(h.root)), ...(h.root ? { root: h.root } : {}), ...(h.gaveUp ? { gaveUp: h.gaveUp } : {}), ...(h.retryAt ? { retryAt: h.retryAt } : {}) }
    : null;
}

/** 떠 있는 이 기록 폴더의 지금 서버. 없으면 null */
export async function running(dir: string): Promise<Found | null> {
  const f = await find(dir);
  return f?.current ? f : null;
}

/**
 * 적힌 서버가 살아 있는데 토큰으로 답하지 않는가 (멈춰 있다, 디버거, 심한 스왑): 그 번호가 살아 있고, 그 포트가 연결을 받는데 HTTP로 아무 답도 하지 않는다.
 * 포트가 연결을 받지 않으면 그 서버는 끝났고 그 번호는 다른 프로세스가 받은 것이다 (Windows의 빠른 시작은 재부팅 전의 번호를 살아 있는 것으로 보이게 한다).
 * 그 포트에서 무엇이든 답하면(404, 다른 토큰의 서버) 그 서버가 끝난 뒤 다른 프로그램이 그 포트를 받은 것이다: 멈춘 서버가 아니다 (새로 띄우면 빈 포트로 뜨고 알린다)
 */
async function silent(s: Pick<WebState, 'port' | 'pid' | 'startedAt'> | null | undefined, pidOnly = false): Promise<boolean> {
  if (!s?.pid || !(pidOnly ? alive(s.pid) : serverAlive(s))) return false;
  return stalled(s.port);
}

/**
 * 적힌 서버 중 살아 있는데 답하지 않는 것: 지금 서버, 없으면 끝나라고 한 서버(left. 답하지 않는 서버에 muwi web stop이나 setup --remove를 했다).
 * 그 서버가 포트를 쥐고 있는 동안 새로 띄우면 다른 포트로 떠 주소가 바뀐다
 */
async function silentServer(s: WebState | null | undefined): Promise<{ pid: number; left: boolean } | undefined> {
  if (!s) return undefined;
  if (s.pid && (await silent(s))) return { pid: s.pid, left: false };
  if (s.left && (await silent({ port: s.port, ...s.left }))) return { pid: s.left.pid, left: true };
  return undefined;
}

/** 답하지 않는 서버를 알리는 말. 새로 띄우지 않는다: 그 서버가 포트를 쥐고 있어서 다른 포트로 떠 주소가 바뀐다 */
const silentText = (pid: number, then: string) => `웹 보기 서버(pid ${pid})가 답하지 않아요 (멈춰 있거나 컴퓨터가 몹시 바빠요). ${then}`;
/** 직접 끝내라고 할 때: 그 번호를 다른 프로세스가 받았을 수 있으므로 muwi web 서버인지 먼저 보게 한다 */
const endItText = (pid: number) => `pid ${pid}가 muwi web 서버(명령줄에 @muwi/web이나 packages/web의 server가 든 node)인지 확인한 뒤 직접 끝내요`;

/**
 * 서버를 끄고, 포트를 놓을 때까지 기다린다. .web.json에 적힌 서버(지금 서버, 끝나라고 한 서버)만 끈다
 * (그 포트를 그사이 다른 프로그램이 잡았으면 그 프로그램이 답하며 알려 준 pid를 끄지 않는다). 껐으면 true.
 * 그 서버가 살아 있는데 다시 물어도 답하지 않으면 끄지 않고 'silent'.
 * 그 서버가 토큰으로 답하며 그 pid를 알려 주었으므로 재부팅 전의 번호인지는 보지 않는다 (시계가 앞으로 크게 옮겨지면 살아 있는 서버를 재부팅 전의 것으로 본다)
 */
async function kill(f: Found): Promise<boolean | 'silent'> {
  if (!(f.current || f.left?.pid === f.pid) || !alive(f.pid)) return false;
  // 찾은 뒤에 그 서버가 스스로 끝나고 그 번호를 다른 프로세스가 받았을 수 있다: 신호를 보내기 바로 전에 그 서버가 그 pid로 답하는지 다시 본다.
  // 찾을 때만큼 기다린다 (늦게 답하는 서버를 없는 서버로 보지 않게). 답하지 않으면 끄지 않는다 (번호도 없어졌으면 이미 끝난 것이다)
  const again = (await hello(f.port, f.token)) ?? (alive(f.pid) ? await hello(f.port, f.token, 5000) : null);
  if (again?.pid !== f.pid) return !again && (await silent(f, true)) ? 'silent' : !alive(f.pid);
  try {
    process.kill(f.pid, 'SIGTERM');
  } catch {
    return false;
  }
  for (let i = 0; i < 50 && alive(f.pid); i++) await sleep(100);
  // 5초 안에 끝나지 않았다 (멈춘 서버): 껐다고 하지 않는다. 그 서버가 포트를 쥔 채 새 서버를 띄우면 빈 포트로 떠서 주소가 바뀐다
  if (alive(f.pid) && (await hello(f.port, f.token, 1000))?.pid === f.pid) {
    throw new Fail(`웹 보기 서버(pid ${f.pid})에 끝나라고 했지만 5초 안에 끝나지 않았어요. 잠시 뒤에 다시 해요 (그래도 그대로면 그 프로세스를 직접 끝내요).`);
  }
  for (let i = 0; i < 20 && (await hello(f.port, f.token, 300)); i++) await sleep(100);
  return true;
}

/** 잠금(.web.lock)을 쥔 프로세스. 없거나 읽지 못하면 undefined */
function lockHolder(dir: string): number | undefined {
  const pid = Number(readLock(lockFile(dir))?.split(' ')[0]);
  return Number.isInteger(pid) && pid > 0 ? pid : undefined;
}

/**
 * 서버를 띄우거나 끄는 일은 한 번에 하나만 한다 (server.ts의 locked). wait(30초)까지 기다린다.
 * 잠금을 쥔 쪽이 .web.json에 적힌 서버면 새 판으로 옮기는 중이다 (서버는 잠금을 쥔 채 듣기를 닫고, 새 판이 뜨기를 30초까지 기다리고, 뜨지 못하면 다시 듣는다):
 * 한 줄 알리고 moving(75초)까지 기다린다. 그래도 잡지 못하면 쥔 프로세스를 알린다.
 * 잠금을 지우라고 하지 않는다: 잡지 못한 잠금은 쥔 쪽이 살아 있다 (끝났거나 30초 넘게 멈춘 쪽의 잠금은 grabLock이 치운다).
 * 옮기는 중에 지우면 이 명령이 듣는 서버가 없다고 보고 새로 띄워, 옮겨 뜨는 새 판과 포트를 다투다 다른 주소로 뜬다
 */
export async function waitLock<T>(dir: string, fn: () => Promise<T>, o: { wait?: number; moving?: number; say?: (line: string) => void } = {}): Promise<T> {
  const { wait = 30_000, moving = 75_000, say = out } = o;
  const from = Date.now();
  let told = false;
  let started = false;
  const run = () => {
    started = true;
    return fn();
  };
  for (;;) {
    const limit = told ? moving : wait;
    try {
      // 조금씩 나눠 기다리며 누가 쥐고 있는지 본다
      return await lockedOr(dir, run, Math.max(0, Math.min(1000, from + limit - Date.now())));
    } catch (e) {
      // 잠금 파일을 만들지 못했다 (읽기만 되는 폴더, 권한)
      const code = (e as NodeJS.ErrnoException)?.code;
      if (!started && (code === 'EACCES' || code === 'EPERM' || code === 'EROFS')) throw new Unwritable(`기록 폴더(${dir})에 쓸 수 없어요 (${code}). 그 폴더의 권한을 봐요.`);
      if (!(e instanceof Busy)) throw e;
    }
    const holder = lockHolder(dir);
    const server = holder !== undefined && holder === readState(dir)?.pid;
    if (server && !told) {
      told = true;
      say('웹 보기 서버가 새 판으로 옮기는 중이라 끝나기를 기다려요 (1분쯤).');
      continue;
    }
    if (Date.now() - from < limit) continue;
    throw new Fail(
      server ? `웹 보기 서버(pid ${holder})가 아직 새 판으로 옮기는 중이에요. 잠시 뒤에 다시 해요 (muwi web --status로 봐요).`
      : holder !== undefined ? `다른 쪽(pid ${holder})이 웹 보기 서버를 띄우거나 끄는 중이에요. 잠시 뒤에 다시 해요.`
      : '다른 쪽이 웹 보기 서버를 띄우거나 끄는 중이에요. 잠시 뒤에 다시 해요.',
    );
  }
}

const locked = <T>(dir: string, fn: () => Promise<T>) => waitLock(dir, fn);

/** 기록 폴더에 잠금 파일을 만들 수 없다 (waitLock) */
export class Unwritable extends Fail {}

/**
 * .web.json을 읽을 수 있을 때까지 잠깐(2초) 기다린다. 그래도 읽지 못하면(Windows에서 백신이나 색인이 잡았다) 알린다:
 * 없는 것으로 보면 떠 있는 서버를 못 본 채 새 토큰으로 서버를 하나 더 띄워 주소가 바뀐다
 */
async function readable(dir: string, then = '잠시 뒤에 다시 해요.') {
  for (const until = Date.now() + 2000; stateText(dir) === undefined; await sleep(200)) {
    if (Date.now() >= until) throw new Fail(`${stateFile(dir)}를 지금 읽지 못해요 (백신이나 색인 프로그램이 잡고 있을 수 있어요). ${then}`);
  }
}

/**
 * 서버를 끈다. 적어 둔 포트에서 적어 둔 토큰으로 답하는 서버만 끈다 (같은 pid나 포트를 다른 프로그램이 받았을 수 있다). 껐으면 true.
 * 껐거나 답하는 서버가 없으면 끝나라고 한 서버(left)도 지운다 (그 번호를 나중에 다른 프로세스가 받으면 살아 있는 서버로 보게 된다)
 */
export async function stopServer(dir: string): Promise<boolean> {
  // 기록 폴더가 없으면 띄운 적이 없다. 잠그려고 폴더를 만들지 않는다 (MUWI_DIR를 잘못 쳤을 때 빈 폴더가 생긴다)
  if (!fs.existsSync(dir)) return false;
  return locked(dir, async () => {
    await readable(dir);
    const before = readState(dir);
    const f = await find(dir);
    forget(dir);
    const stopped = f ? await kill(f) : false;
    // 적힌 서버가 살아 있는데 답하지 않는다 (멈춰 있다, 디버거, 심한 스왑): 끝나라고 적어 둔 채로(left) 알린다.
    // 다시 돌면 자기가 적혀 있지 않은 것을 보고 스스로 끝나고, 그 전에 muwi web을 치면 그 서버가 답하지 않는 동안은 새로 띄우지 않는다
    // 앞에서 끝나라고 적어 둔 서버(left)가 아직 답하지 않아도 그렇다 (두 번째 stop): 그 기록을 지우지 않는다 (지우면 그 뒤의 muwi web이 그 서버를 모르고 새로 띄운다)
    const stuck = stopped === 'silent' ? f!.pid : !f ? (await silentServer(before))?.pid : undefined;
    if (stuck) throw new Fail(silentText(stuck, `끝나라고 적어 뒀어요: 다시 돌면 스스로 끝나요. 그래도 그대로면 ${endItText(stuck)}.`));
    if (!f || stopped) {
      const s = readState(dir);
      if (s?.left) {
        const { left: _left, ...rest } = s;
        writeState(dir, rest);
      }
    }
    return stopped === true;
  });
}

/** 서버 기록(.web.log)의 크기. 서버를 띄우기 전에 재 두면 그 뒤에 쓰인 줄만 볼 수 있다 */
const logSize = (dir: string) => {
  try {
    return fs.statSync(logFile(dir)).size;
  } catch {
    return 0;
  }
};

/** 서버 기록(.web.log)의 마지막 줄 (from: 이 바이트 뒤에 쓰인 것만. 지난 실행의 줄을 까닭으로 보여 주지 않게). 띄우지 못한 까닭을 알릴 때 쓴다 */
export function lastLog(dir: string, from = 0): string {
  try {
    const all = fs.readFileSync(logFile(dir));
    // 띄울 때 기록을 새로 시작했으면(1MB를 넘어 넘겼다) 처음부터 본다
    return reasonOf(all.subarray(from <= all.length ? from : 0).toString('utf8'));
  } catch {
    return '';
  }
}

/** 떠 있는 서버가 이 패키지의 서버인가 (같은 패키지를 업데이트했으면 그 서버가 스스로 새 판으로 옮긴다). 알 수 없으면(옛 판) 그렇다고 본다 */
const samePackage = (root: string | undefined) => {
  if (!root) return true;
  try {
    // Windows는 경로의 대소문자를 가리지 않는다 (서버를 띄운 경로와 wrapper가 쓴 경로의 드라이브 글자가 c:와 C:로 다를 수 있다)
    const real = (p: string) => (process.platform === 'win32' ? fs.realpathSync(p).toLowerCase() : fs.realpathSync(p));
    return real(root) === real(ROOT);
  } catch {
    return false;
  }
};

export type Ensured = WebState & {
  started: boolean;
  /** 떠 있는 같은 패키지의 서버가 다른 판이다 (올렸거나 되돌렸다). 이 판으로 스스로 옮긴다 (이 판) */
  moving?: string;
  /** 처음 띄웠다 (북마크한 주소가 아직 없다) */
  fresh?: boolean;
  /** 새 판의 서버가 뜨지 않아 떠 있던 다른 패키지의 서버를 다시 띄웠다 (그 까닭) */
  fellBack?: string;
  /** 이 판의 서버가 뜨지 않아서(뜨는지 먼저 봤다) 떠 있는 서버를 그대로 둔다 (그 까닭) */
  stuck?: string;
};

/**
 * 서버가 떠 있으면 그대로, 없으면 뒤에서 띄운다.
 *   - 떠 있는 서버가 더 낮은 판이면(업데이트한 뒤): 같은 패키지의 서버는 끄지 않는다. 몇 분 안에 스스로 새 판으로 옮기고(같은 주소, 열어 둔 페이지도 다시 불러온다),
 *     새 판이 뜨지 못하면 옛 판이 계속 듣는다. 옮기기를 그만둔 서버는 이 판이 뜨는지 먼저 보고, 뜨면 바꿔 띄운다 (그사이 까닭을 고쳤을 수 있다. 이 명령의 Node로 띄운다).
 *     다른 패키지가 띄운 서버(그 패키지는 업데이트하지 않았다)는 끄고 이 패키지의 서버를 띄운다. 그 서버가 뜨지 못하면 떠 있던 서버를 다시 띄운다.
 *   - 그 서버의 파일이 없어졌으면(그 패키지를 지웠다) 끄고 새로 띄운다. 끝나는 중인 이 폴더의 서버가 그 포트를 잡고 있으면 끄고 띄운다.
 * 듣고 있는 서버를 끄면 되살릴 것이 없을 때(같은 패키지)는 이 판이 뜨는지 먼저 본다. 뜨지 않으면 떠 있는 서버를 그대로 둔다 (stuck).
 * 토큰은 전에 쓰던 것을 그대로 쓴다. 떠 있던 서버를 바꿔 띄우면 그 포트를, 새로 띄우면 원하던 포트를 먼저 쓴다 (열어 둔 페이지와 북마크가 그대로 이어진다).
 * MUWI_WEB_PORT를 주면 그 포트로 띄운다 (쓸 수 없으면 떠 있는 서버를 그대로 두고 실패. 0은 비어 있는 아무 포트).
 * script: 띄울 서버 (시험에서 바꾼다)
 */
export async function ensureServer(dir: string, env: NodeJS.ProcessEnv = process.env, o: { script?: string } = {}): Promise<Ensured> {
  const script = o.script ?? SELF;
  // 서버는 홈 폴더에서 뜬다. 상대 경로면 서버와 이쪽이 다른 폴더를 보게 된다
  dir = path.resolve(dir);
  const chosen = chosenPort(env.MUWI_WEB_PORT);
  if (chosen === null) throw new Fail(`MUWI_WEB_PORT는 0부터 65535 사이의 정수로 줘요 (지금: ${env.MUWI_WEB_PORT}).`, 2);
  return locked(dir, async () => {
    await readable(dir);
    const now = await find(dir);
    // 적힌 서버(지금 서버나 끝나라고 한 서버)가 살아 있는데 답하지 않는다: 새로 띄우지 않는다 (그 서버가 쥔 포트를 피해 다른 주소로 뜬다)
    const quiet = now ? undefined : await silentServer(readState(dir));
    if (quiet) {
      throw new Fail(silentText(quiet.pid, quiet.left
        ? `끝나라고 적어 둔 서버라 다시 돌면 스스로 끝나요. 지금 새로 띄우면 그 서버가 쥔 포트를 피해 다른 주소로 떠요. 그 서버가 끝난 뒤에 muwi web을 쳐요 (끝나지 않으면 ${endItText(quiet.pid)}).`
        : `지금 새로 띄우면 그 서버가 쥔 포트를 피해 다른 주소로 떠요. 잠시 뒤에 다시 해요. 그래도 그대로면 muwi web stop으로 끝나라고 적어 두고, 그 서버가 끝난 뒤에 muwi web을 쳐요 (끝나지 않으면 ${endItText(quiet.pid)}).`));
    }
    const fits = chosen === undefined || chosen === 0 || chosen === now?.port;
    // 비켜 간 포트를 MUWI_WEB_PORT로 골랐다: 원하던 포트를 지운다 (다시 띄울 때 그 포트로 돌아가지 않고, 다르다고 알리지 않게)
    if (now?.current && chosen && chosen === now.port && now.preferredPort !== undefined) {
      const s = readState(dir);
      if (s?.pid === now.pid) {
        const { preferredPort: _preferredPort, ...rest } = s;
        writeState(dir, rest);
      }
      delete now.preferredPort;
    }
    // 이 판으로 옮기기를 그만둔 같은 패키지의 서버(몇 번 해도 뜨지 않았다)는 기다리지 않는다: 이 판이 뜨는지 보고 바꿔 띄운다 (아래).
    // 판을 올렸든 되돌렸든 같다
    const gaveUp = Boolean(now && samePackage(now.root) && now.version !== VERSION && now.gaveUp === VERSION);
    if (now?.current && now.ok && fits && !gaveUp) {
      // 같은 패키지면 서버가 스스로 이 판으로 옮긴다 (알린다. 낮은 판으로 되돌렸어도)
      if (samePackage(now.root) && now.version !== VERSION) return { ...now, started: false, moving: VERSION };
      // 다른 패키지의 서버인데 그 패키지가 이 판보다 낮지 않은 판으로 올라가 있으면, 그 서버가 곧 스스로 그 판으로 옮긴다 (옮기기를 그만두지 않았으면):
      // 바꿔 띄우지 않고 알린다. 이 판으로 바꿔 띄우면 그 서버가 더 높은 판으로 옮겨 가지 못한다
      const disk = now.root && !samePackage(now.root) ? versionAt(now.root) : undefined;
      if (disk && disk !== now.version && now.gaveUp !== disk && !olderThan(disk, VERSION)) return { ...now, started: false, moving: disk };
      // 다른 패키지의 서버는 더 낮은 판일 때만 바꿔 띄운다 (아래)
      if (!olderThan(now.version, VERSION)) return { ...now, started: false };
    }
    // 고른 포트를 쓸 수 없으면 떠 있는 서버를 끄기 전에 알린다
    if (chosen && chosen !== now?.port) {
      const use = await portUse(chosen);
      // 그 포트를 쥔 것이 이 기록 폴더의 끝나는 중인 서버면(같은 토큰으로 답한다) 1분 안에 놓는다
      const token = use === 'busy' ? readState(dir)?.token : undefined;
      const ours = token ? await hello(chosen, token) : null;
      if (ours) throw new Fail(`${chosen}번 포트를 끝나는 중인 웹 보기 서버(pid ${ours.pid})가 쥐고 있어요. 1분 안에 놓아요. 잠시 뒤에 다시 해요.`);
      if (use !== 'free') throw new Fail(`${refusedText(chosen, use)}. 다른 포트를 주거나 MUWI_WEB_PORT를 빼요.${now ? ` 떠 있는 서버(포트 ${now.port})는 그대로 둬요.` : ''}`);
    }
    // 다른 패키지가 띄운 서버를 바꿔 띄운다: 새 서버가 뜨지 못하면 그 서버를 다시 띄운다 (그 패키지의 파일이 아직 그 서버의 판일 때.
    // 같은 패키지거나, 그 패키지도 올렸으면(muwi update는 Herdr·Orca 패키지를 함께 올린다) 그 파일이 이미 새 판이라 다시 띄울 옛 서버가 없다)
    const back = now?.current && now.ok && now.root && !samePackage(now.root) && versionAt(now.root) === now.version ? serverIn(now.root) : undefined;
    // 듣고 있는 서버를 끄면 되살릴 것이 없으면(같은 패키지: 그 서버의 파일은 이미 이 판이다) 이 판이 뜨는지 먼저 본다.
    // 뜨지 않으면(새 판이 더 높은 Node를 바란다, 새 판에 버그가 있다) 떠 있는 서버를 그대로 쓴다
    if (now?.current && now.ok && !back) {
      const why = await probeServer(dir, env, script);
      if (why) {
        appendLog(dir, `muwi web: ${VERSION} 판의 서버가 뜨지 않아서 떠 있는 ${now.version} 판의 서버를 그대로 둬요 (${why})`);
        if (!fits) throw new Fail(`${VERSION} 판의 서버가 뜨지 않아서 ${chosen}번 포트로 바꿔 띄우지 못했어요 (${why}). 떠 있는 서버(포트 ${now.port})는 그대로 둬요. ${logFile(dir)}를 보세요.`);
        return { ...now, started: false, stuck: why };
      }
    }
    // 끄기 전에 읽어 둔다 (앞에서 읽을 수 있는 것을 봤다)
    const before = readState(dir);
    if (now) {
      // 찾은 서버가 끄기 직전에 답하지 않으면 그대로 둔다 (새 서버는 그 서버가 쥔 포트를 피해 다른 주소로 뜬다)
      if ((await kill(now)) === 'silent') throw new Fail(silentText(now.pid, '그 서버를 그대로 두고 새로 띄우지 않았어요. 잠시 뒤에 다시 해요.'));
      // 끈 서버가 끝나는 사이 .web.json을 잠깐 읽지 못할 수 있다 (Windows에서 백신이나 색인이 잡는다): 기다린다.
      // 그래도 읽지 못하면 새 토큰을 만들지 않고 알린다 (북마크한 주소와 열어 둔 페이지가 끊기지 않게)
      await readable(dir, '떠 있던 서버는 껐어요. 잠시 뒤에 muwi web으로 다시 띄워요.');
    }
    // 토큰을 먼저 적어 둔다 (서버는 이 파일에서 토큰과 포트를 읽는다). 그사이 파일이 없어졌으면 끄기 전에 읽은 것을 다시 적는다
    const saved = readState(dir) ?? before;
    // 처음 띄운다 (주소를 처음 알린다)
    const fresh = !saved;
    if (!saved) writeState(dir, { port: DEFAULT_PORT, token: newToken() });
    else {
      if (!readState(dir)) {
        const { pid: _pid, version: _version, startedAt: _startedAt, ...kept } = saved;
        writeState(dir, kept);
      }
      forget(dir);
    }
    // 떠 있던 서버를 바꿔 띄우면 그 포트를 먼저 쓴다 (열어 둔 페이지가 같은 주소로 이어진다)
    const keep = chosen === undefined && now ? now.port : undefined;
    const from = logSize(dir);
    const child = spawnServer(dir, env, chosen, keep, script);
    // 늦게 뜨는 서버도 30초까지 기다린다 (처음 깐 뒤 첫 실행에 백신이 패키지를 훑으면 10초를 넘기기도 한다). 뜨지 못하고 끝난 서버는 바로 안다.
    // 되살릴 옛 서버가 있으면(다른 패키지가 띄운 서버를 바꿔 띄운다) 10초만 기다리고 그 서버를 다시 띄운다 (열어 둔 페이지가 오래 끊기지 않게)
    const ms = back ? 10_000 : 30_000;
    const up = await waitUp(dir, child, ms);
    if (up) return { ...up, started: true, ...(fresh ? { fresh: true } : {}) };
    // 띄우지도 못했으면(Node나 홈 폴더가 없다, 권한, 프로세스·파일 한도) 그 까닭을 알린다 (기다린 시간 탓이 아니다)
    const failed = await spawnFailure(child);
    // 기다린 동안 뜨지 않았는데 아직 돌고 있으면 끈다 (실패라고 알린 뒤에 늦게 떠서 주소를 차지하지 않게). 띄우지 못한 자식에는 보내지 않는다 (stopChild)
    stopChild(child);
    const why = failed ?? (lastLog(dir, from) || `${ms / 1000}초 안에 뜨지 않았어요`);
    let backFailed = false;
    if (back && fs.existsSync(back)) {
      // 고른 포트(MUWI_WEB_PORT)가 아니라 그 서버가 듣던 포트로 띄운다 (열어 둔 페이지가 같은 주소로 이어진다. 고른 포트가 실패한 까닭일 수도 있다)
      const revived = spawnServer(dir, env, undefined, now!.port, back);
      const again = await waitUp(dir, revived);
      if (again) return { ...again, started: true, fellBack: why };
      // 되살린 서버도 기다린 동안 뜨지 않았으면 끈다 (둘 다 띄우지 못했다고 알린 뒤에 늦게 떠서 주소를 차지하지 않게)
      stopChild(revived);
      backFailed = true;
    }
    throw new Fail(`웹 보기 서버를 띄우지 못했어요 (${why}).${backFailed ? ` 떠 있던 ${now!.version} 판의 서버도 다시 띄우지 못했어요.` : ''} ${logFile(dir)}를 보세요.`);
  });
}

/**
 * 그 패키지 폴더에 든 서버 파일 (이 파일과 같은 자리). 없으면 undefined.
 * 소스(.ts)로 돈 muwi web이 npm 패키지(.js)의 서버를 볼 때도 찾게 둘 다 찾아본다 (그 반대도)
 */
export function serverIn(root: string): string | undefined {
  const base = path.join(root, path.relative(ROOT, SELF)).replace(/\.[jt]s$/, '');
  const ext = path.extname(SELF);
  return [ext, ext === '.ts' ? '.js' : '.ts'].map(x => `${base}${x}`).find(f => fs.existsSync(f));
}

/** 그 패키지 폴더에 깔린 판. 읽지 못하면 undefined */
function versionAt(root: string): string | undefined {
  try {
    const v = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
    return typeof v === 'string' ? v : undefined;
  } catch {
    return undefined;
  }
}

/** 주소를 기본 브라우저로 연다. 열지 못해도 주소는 알려 준다 */
function openBrowser(url: string) {
  // Windows: start의 첫 따옴표는 창 제목이다. 따옴표가 그대로 가게 줄을 직접 만든다 (주소에는 영문·숫자·:/?=.만 있다).
  // cmd.exe는 온전한 경로로 부른다 (이름만 주면 지금 폴더의 cmd.exe를 먼저 찾는다)
  const [cmd, args, verbatim] =
    process.platform === 'darwin'
      ? ['open', [url], false]
      : process.platform === 'win32'
        ? [comspecOf(), ['/d', '/v:off', '/s', '/c', `"start "" "${url}""`], true]
        : ['xdg-open', [url], false];
  try {
    const child = spawn(cmd as string, args as string[], { detached: true, stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: verbatim as boolean });
    child.on('error', () => {});
    child.unref();
  } catch {
    // 주소를 알려 주므로 사람이 연다
  }
}

const FLAGS = new Set(['no-open', 'status']);

/** 그때까지 남은 분 (서버는 60초마다 보므로 1분을 더한다) */
const minutesUntil = (at: number) => Math.max(1, Math.ceil((at - Date.now()) / 60_000 + 1));

/** 떠 있는 서버가 새 판으로 옮기는 형편 (--status). 옮길 것이 없으면 null */
function movingText(s: Found, dir: string): string | null {
  if (s.gaveUp) return `${s.gaveUp} 판의 서버가 몇 번 뜨지 않아서 그 판으로 옮기기를 그만뒀어요. ${s.version} 판이 계속 들어요 (까닭은 ${logFile(dir)}에 있어요). muwi web을 치면 그 판이 뜨는지 보고 바꿔 띄워요.`;
  if (s.retryAt) return `새 판의 서버가 뜨지 않아서 ${minutesUntil(s.retryAt)}분 안에 다시 옮겨 봐요 (까닭은 ${logFile(dir)}에 있어요). 그때까지 ${s.version} 판이 계속 들어요.`;
  if (samePackage(s.root) && s.version !== VERSION) return `2~3분 안에 스스로 ${VERSION} 판으로 옮겨요 (주소는 그대로).`;
  return null;
}

/**
 * 원하던 포트를 다른 프로그램이 써서 다른 포트로 떴으면 알린다. 처음 띄웠으면 아직 열어 둔 주소가 없다.
 * 그 뒤에는 전에 원하던 포트로 뜬 적이 있는지 모른다 (그 포트를 늘 다른 프로그램이 쥐고 있었을 수 있다): 북마크가 그 포트라고 단정하지 않는다
 */
export const movedText = (s: WebState, fresh = false) =>
  !s.preferredPort || s.preferredPort === s.port
    ? null
    : fresh
      ? `${s.preferredPort}번 포트를 쓸 수 없어서 ${s.port}번 포트로 띄웠어요. 그 포트를 쓰는 프로그램을 끈 뒤 muwi web stop, muwi web으로 ${s.preferredPort}번 포트로 옮길 수 있어요.`
      : `${s.preferredPort}번 포트를 쓸 수 없어서 ${s.port}번 포트로 떠 있어요 (${s.preferredPort}번 포트의 주소로는 열리지 않아요). 그 포트를 쓰는 프로그램을 끈 뒤 muwi web stop, muwi web으로 ${s.preferredPort}번 포트로 옮길 수 있어요.`;

export async function cmdWeb(argv: string[], given: string) {
  // 서버는 홈 폴더에서 뜬다. MUWI_DIR가 상대 경로여도 같은 폴더를 보게 절대 경로로 바꾼다
  const dir = path.resolve(given);
  const a = parseArgs(argv, VALUED, { cmd: 'web', flags: FLAGS });
  const sub = a.pos[0];
  if (sub === 'stop') {
    out((await stopServer(dir)) ? '웹 보기 서버를 껐어요.' : '떠 있는 웹 보기 서버가 없어요.');
    return;
  }
  if (sub) throw new Fail(`muwi web ${sub}: 모르는 명령이에요. muwi web, muwi web stop, muwi web --status 중에서 써요.`, 2);
  if (a.flags.status === true) {
    const show = async () => {
      await readable(dir);
      const s = await find(dir);
      const quiet = s ? undefined : await silentServer(readState(dir));
      if (quiet) {
        out(silentText(quiet.pid, quiet.left
          ? '끝나라고 적어 뒀어요: 다시 돌면 스스로 끝나요. 끝난 뒤에 muwi web으로 다시 띄워요.'
          : '다시 돌면 이어서 답해요. 그래도 그대로면 muwi web stop으로 끝나라고 적어 둬요.'));
      } else if (!s) out('웹 보기 서버가 떠 있지 않아요. muwi web으로 띄워요.');
      else if (!s.current) out(`웹 보기 서버가 꺼지는 중이에요 (판 ${s.version}, pid ${s.pid}). 1분 안에 꺼져요. muwi web으로 다시 띄워요.`);
      else if (!s.ok) out(`웹 보기 서버가 떠 있지만 그 서버의 파일이 없어졌어요 (판 ${s.version}, pid ${s.pid}. 패키지를 지웠거나 옮겼어요). muwi web으로 다시 띄워요.`);
      else {
        out(`웹 보기 서버가 떠 있어요 (판 ${s.version}, pid ${s.pid}).`);
        out(addressOf(s));
        const moving = movingText(s, dir);
        if (moving) out(moving);
        const moved = movedText(s);
        if (moved) out(moved);
      }
    };
    // 다른 muwi web이 서버를 띄우거나 끄는 중이거나 서버가 새 판으로 옮기는 중이면 끝날 때까지 기다린다 (그 틈에는 답하는 서버가 없다).
    // 기록 폴더가 아직 없으면 잠글 곳도 없다 (띄운 적이 없다)
    if (fs.existsSync(dir)) {
      try {
        await locked(dir, show);
      } catch (e) {
        // 기록 폴더에 쓸 수 없으면(읽기만 되는 폴더) 잠그지 않고 본다 (보기만 한다)
        if (!(e instanceof Unwritable)) throw e;
        await show();
      }
    } else await show();
    return;
  }
  // 페이지는 muwi setup이 넣은 명령으로 기록을 읽는다. 없으면 서버를 띄워도 목록이 비므로 먼저 알린다.
  // 그 자리에 다른 프로그램이 있으면(setup이 넣지 않고 건너뛰었다) 그 프로그램을 실행하지 않는다
  const muwi = muwiPath(homeOf());
  if (!fs.existsSync(muwi)) {
    throw new Fail(`웹 보기는 muwi setup이 넣는 ${muwi}로 기록을 읽어요. 먼저 setup을 해요: muwi-web setup (Herdr 패키지는 muwi setup, Orca 패키지는 muwi-orca setup).`);
  }
  const there = wrapperState(muwi);
  if (there === 'unread') throw new Fail(`${muwi}를 지금 읽지 못해요 (백신이나 색인 프로그램이 잡고 있을 수 있어요). 잠시 뒤에 다시 해요.`);
  if (there !== 'ours') {
    throw new Fail(`${muwi}는 muwi setup이 넣은 파일이 아니에요 (다른 프로그램이에요). 웹 보기는 setup이 넣은 명령만 실행해요. 그 파일을 옮기거나 지운 뒤 setup을 다시 해요.`);
  }
  const s = await ensureServer(dir);
  const url = addressOf(s);
  const open = a.flags['no-open'] !== true;
  if (open) openBrowser(url);
  if (s.fellBack) out(`${VERSION} 판의 서버가 뜨지 않아서 떠 있던 서버를 다시 띄웠어요 (${s.fellBack}). ${logFile(dir)}를 보세요.`);
  out(`${s.started ? '웹 보기 서버를 띄웠어요' : '웹 보기 서버가 떠 있어요'}. ${open ? '브라우저로 열어요. 열리지 않으면 이 주소로 열어요' : '이 주소로 열어요'}:`);
  out(url);
  if (s.moving) {
    // 새 판이 뜨지 않아서 다음에 다시 해 볼 때를 기다리는 중이면 그때까지 (서버는 60초마다 본다)
    out(
      s.retryAt
        ? `떠 있는 서버는 ${s.version} 판이에요. ${s.moving} 판의 서버가 뜨지 않아서 ${minutesUntil(s.retryAt)}분 안에 다시 옮겨 봐요 (까닭은 ${logFile(dir)}에 있어요). 그때까지 ${s.version} 판이 계속 들어요.`
        : `떠 있는 서버는 ${s.version} 판이에요. 2~3분 안에 스스로 ${s.moving} 판으로 옮겨요 (주소는 그대로, 열어 둔 페이지는 다시 불러와요). 옮기지 못하면 옛 판이 계속 듣고 까닭을 ${logFile(dir)}에 적어요.`,
    );
  }
  if (s.stuck) out(`떠 있는 서버는 ${s.version} 판이에요. ${VERSION} 판의 서버가 뜨지 않아서 그 서버를 그대로 둬요 (${s.stuck}). 까닭을 고친 뒤 muwi web을 다시 쳐요.`);
  const moved = movedText(s, s.fresh);
  if (moved) out(moved);
  out('이 컴퓨터에서만 열리는 주소예요. 주소의 토큰은 다시 띄워도 그대로라 북마크해 둘 수 있어요. 끌 때는 muwi web stop.');
}
