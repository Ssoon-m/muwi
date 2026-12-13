// muwi web: 그래프를 브라우저로 본다. 서버가 없으면 뒤에서 띄우고(이 컴퓨터에서만 열리는 주소) 브라우저를 연다.
//   서버는 터미널을 닫아도 돈다. 주소와 토큰은 다시 띄워도 그대로라 북마크해 두거나 T3 Code의 브라우저 패널에 열어 둘 수 있다.
//   muwi web stop으로 끄고, muwi web --status로 떠 있는지와 주소를 본다.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Fail, out, parseArgs, VALUED } from '@muwi/core/kit';
import { olderThan, wrapperState } from '@muwi/core/setup';
import {
  Busy, DEFAULT_PORT, SELF, VERSION, chosenPort, comspecOf, hello, homeOf, locked as lockedOr, muwiPath, newToken, portUse, refusedText, spawnFailure, spawnServer, stalled, stopChild, waitUp,
} from './server.ts';
import { alive, forget, lockFile, logFile, readLock, readState, reasonOf, serverAlive, stateFile, stateText, type WebState, writeState } from './state.ts';

export { releaseServer } from './state.ts';

export const addressOf = (s: Pick<WebState, 'port' | 'token'>) => `http://127.0.0.1:${s.port}/?t=${s.token}`;

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

type Found = WebState & { pid: number; version: string; current: boolean; ok: boolean };

/**
 * 이 기록 폴더의 서버가 적어 둔 포트에서 적어 둔 토큰으로 답하면 그 서버. current: .web.json에 적힌 지금 서버인가
 * (아니면 setup --remove나 다른 서버가 뜬 뒤라 1분 안에 스스로 끝난다). 적힌 pid가 살아 있는데 답이 늦으면(잠에서 깬 직후) 한 번 더 기다린다
 */
async function find(dir: string): Promise<Found | null> {
  const s = readState(dir);
  if (!s) return null;
  const h = (await hello(s.port, s.token)) ?? (serverAlive(s) ? await hello(s.port, s.token, 5000) : null);
  return h ? { ...s, pid: h.pid, version: h.version, current: h.pid === s.pid, ok: h.ok } : null;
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

/** 적힌 서버 중 살아 있는데 답하지 않는 것: 지금 서버, 없으면 끝나라고 한 서버(left) */
async function silentServer(s: WebState | null | undefined): Promise<{ pid: number; left: boolean } | undefined> {
  if (!s) return undefined;
  if (s.pid && (await silent(s))) return { pid: s.pid, left: false };
  if (s.left && (await silent({ port: s.port, ...s.left }))) return { pid: s.left.pid, left: true };
  return undefined;
}

const silentText = (pid: number, then: string) => `웹 보기 서버(pid ${pid})가 답하지 않아요 (멈춰 있거나 컴퓨터가 몹시 바빠요). ${then}`;
const endItText = (pid: number) => `pid ${pid}가 muwi web 서버(명령줄에 @muwi/web이나 packages/web의 server가 든 node)인지 확인한 뒤 직접 끝내요`;

/**
 * 서버를 끄고, 포트를 놓을 때까지 기다린다. .web.json에 적힌 서버(지금 서버, 끝나라고 한 서버)만 끈다.
 * 껐으면 true, 답하지 않는 서버면 'silent'.
 */
async function kill(f: Found): Promise<boolean | 'silent'> {
  if (!(f.current || f.left?.pid === f.pid) || !alive(f.pid)) return false;
  const again = (await hello(f.port, f.token)) ?? (alive(f.pid) ? await hello(f.port, f.token, 5000) : null);
  if (again?.pid !== f.pid) return !again && (await silent(f, true)) ? 'silent' : !alive(f.pid);
  try {
    process.kill(f.pid, 'SIGTERM');
  } catch {
    return false;
  }
  for (let i = 0; i < 50 && alive(f.pid); i++) await sleep(100);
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

/** 기록 폴더에 잠금 파일을 만들 수 없다 (waitLock) */
export class Unwritable extends Fail {}

/** 서버를 띄우거나 끄는 일은 한 번에 하나만 한다 (server.ts의 locked). wait(30초)까지 기다린다 */
export async function waitLock<T>(dir: string, fn: () => Promise<T>, o: { wait?: number } = {}): Promise<T> {
  const { wait = 30_000 } = o;
  let started = false;
  try {
    return await lockedOr(dir, () => {
      started = true;
      return fn();
    }, wait);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code;
    if (!started && (code === 'EACCES' || code === 'EPERM' || code === 'EROFS')) {
      throw new Unwritable(`기록 폴더(${dir})에 쓸 수 없어요 (${code}). 그 폴더의 권한을 봐요.`);
    }
    if (!(e instanceof Busy)) throw e;
    const holder = lockHolder(dir);
    throw new Fail(
      holder !== undefined
        ? `다른 쪽(pid ${holder})이 웹 보기 서버를 띄우거나 끄는 중이에요. 잠시 뒤에 다시 해요.`
        : '다른 쪽이 웹 보기 서버를 띄우거나 끄는 중이에요. 잠시 뒤에 다시 해요.',
    );
  }
}

const locked = <T>(dir: string, fn: () => Promise<T>) => waitLock(dir, fn);

/** .web.json을 읽을 수 있을 때까지 잠깐(2초) 기다린다 (Windows에서 백신이나 색인이 잡았다) */
async function readable(dir: string, then = '잠시 뒤에 다시 해요.') {
  for (const until = Date.now() + 2000; stateText(dir) === undefined; await sleep(200)) {
    if (Date.now() >= until) throw new Fail(`${stateFile(dir)}를 지금 읽지 못해요 (백신이나 색인 프로그램이 잡고 있을 수 있어요). ${then}`);
  }
}

/** 서버를 끈다. 적어 둔 포트에서 적어 둔 토큰으로 답하는 서버만 끈다. 껐으면 true */
export async function stopServer(dir: string): Promise<boolean> {
  if (!fs.existsSync(dir)) return false;
  return locked(dir, async () => {
    await readable(dir);
    const before = readState(dir);
    const f = await find(dir);
    forget(dir);
    const stopped = f ? await kill(f) : false;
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

const logSize = (dir: string) => {
  try {
    return fs.statSync(logFile(dir)).size;
  } catch {
    return 0;
  }
};

export function lastLog(dir: string, from = 0): string {
  try {
    const all = fs.readFileSync(logFile(dir));
    return reasonOf(all.subarray(from <= all.length ? from : 0).toString('utf8'));
  } catch {
    return '';
  }
}

export type Ensured = WebState & {
  started: boolean;
  /** 처음 띄웠다 (북마크한 주소가 아직 없다) */
  fresh?: boolean;
};

/**
 * 서버가 떠 있으면 그대로, 없거나 더 낮은 판이거나 파일이 없어졌으면 바꿔 띄운다.
 * 토큰은 전에 쓰던 것을 그대로 쓴다. 떠 있던 서버를 바꿔 띄우면 그 포트를, 새로 띄우면 원하던 포트를 먼저 쓴다.
 * MUWI_WEB_PORT를 주면 그 포트로 띄운다 (쓸 수 없으면 떠 있는 서버를 그대로 두고 실패. 0은 비어 있는 아무 포트).
 */
export async function ensureServer(dir: string, env: NodeJS.ProcessEnv = process.env, o: { script?: string } = {}): Promise<Ensured> {
  const script = o.script ?? SELF;
  dir = path.resolve(dir);
  const chosen = chosenPort(env.MUWI_WEB_PORT);
  if (chosen === null) throw new Fail(`MUWI_WEB_PORT는 0부터 65535 사이의 정수로 줘요 (지금: ${env.MUWI_WEB_PORT}).`, 2);
  return locked(dir, async () => {
    await readable(dir);
    const now = await find(dir);
    const quiet = now ? undefined : await silentServer(readState(dir));
    if (quiet) {
      throw new Fail(silentText(quiet.pid, quiet.left
        ? `끝나라고 적어 둔 서버라 다시 돌면 스스로 끝나요. 지금 새로 띄우면 그 서버가 쥔 포트를 피해 다른 주소로 떠요. 그 서버가 끝난 뒤에 muwi web을 쳐요 (끝나지 않으면 ${endItText(quiet.pid)}).`
        : `지금 새로 띄우면 그 서버가 쥔 포트를 피해 다른 주소로 떠요. 잠시 뒤에 다시 해요. 그래도 그대로면 muwi web stop으로 끝나라고 적어 두고, 그 서버가 끝난 뒤에 muwi web을 쳐요 (끝나지 않으면 ${endItText(quiet.pid)}).`));
    }
    const fits = chosen === undefined || chosen === 0 || chosen === now?.port;
    if (now?.current && chosen && chosen === now.port && now.preferredPort !== undefined) {
      const s = readState(dir);
      if (s?.pid === now.pid) {
        const { preferredPort: _preferredPort, ...rest } = s;
        writeState(dir, rest);
      }
      delete now.preferredPort;
    }
    if (now?.current && now.ok && fits && !olderThan(now.version, VERSION)) {
      return { ...now, started: false };
    }
    if (chosen && chosen !== now?.port) {
      const use = await portUse(chosen);
      const token = use === 'busy' ? readState(dir)?.token : undefined;
      const ours = token ? await hello(chosen, token) : null;
      if (ours) throw new Fail(`${chosen}번 포트를 끝나는 중인 웹 보기 서버(pid ${ours.pid})가 쥐고 있어요. 1분 안에 놓아요. 잠시 뒤에 다시 해요.`);
      if (use !== 'free') throw new Fail(`${refusedText(chosen, use)}. 다른 포트를 주거나 MUWI_WEB_PORT를 빼요.${now ? ` 떠 있는 서버(포트 ${now.port})는 그대로 둬요.` : ''}`);
    }
    const before = readState(dir);
    if (now) {
      if ((await kill(now)) === 'silent') throw new Fail(silentText(now.pid, '그 서버를 그대로 두고 새로 띄우지 않았어요. 잠시 뒤에 다시 해요.'));
      await readable(dir, '떠 있던 서버는 껐어요. 잠시 뒤에 muwi web으로 다시 띄워요.');
    }
    const saved = readState(dir) ?? before;
    const fresh = !saved;
    if (!saved) writeState(dir, { port: DEFAULT_PORT, token: newToken() });
    else {
      if (!readState(dir)) {
        const { pid: _pid, version: _version, startedAt: _startedAt, ...kept } = saved;
        writeState(dir, kept);
      }
      forget(dir);
    }
    const keep = chosen === undefined && now ? now.port : undefined;
    const from = logSize(dir);
    const child = spawnServer(dir, env, chosen, keep, script);
    const up = await waitUp(dir, child, 30_000);
    if (up) return { ...up, started: true, ...(fresh ? { fresh: true } : {}) };
    const failed = await spawnFailure(child);
    stopChild(child);
    const why = failed ?? (lastLog(dir, from) || '30초 안에 뜨지 않았어요');
    throw new Fail(`웹 보기 서버를 띄우지 못했어요 (${why}). ${logFile(dir)}를 보세요.`);
  });
}

/** 주소를 기본 브라우저로 연다. 열지 못해도 주소는 알려 준다 */
function openBrowser(url: string) {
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

export const movedText = (s: WebState, fresh = false) =>
  !s.preferredPort || s.preferredPort === s.port
    ? null
    : fresh
      ? `${s.preferredPort}번 포트를 쓸 수 없어서 ${s.port}번 포트로 띄웠어요. 그 포트를 쓰는 프로그램을 끈 뒤 muwi web stop, muwi web으로 ${s.preferredPort}번 포트로 옮길 수 있어요.`
      : `${s.preferredPort}번 포트를 쓸 수 없어서 ${s.port}번 포트로 떠 있어요 (${s.preferredPort}번 포트의 주소로는 열리지 않아요). 그 포트를 쓰는 프로그램을 끈 뒤 muwi web stop, muwi web으로 ${s.preferredPort}번 포트로 옮길 수 있어요.`;

export async function cmdWeb(argv: string[], given: string) {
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
        if (olderThan(s.version, VERSION)) out(`새 판(${VERSION})으로 바꾸려면 muwi web을 실행해요 (주소는 그대로).`);
        const moved = movedText(s);
        if (moved) out(moved);
      }
    };
    if (fs.existsSync(dir)) {
      try {
        await locked(dir, show);
      } catch (e) {
        if (!(e instanceof Unwritable)) throw e;
        await show();
      }
    } else await show();
    return;
  }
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
  out(`${s.started ? '웹 보기 서버를 띄웠어요' : '웹 보기 서버가 떠 있어요'}. ${open ? '브라우저로 열어요. 열리지 않으면 이 주소로 열어요' : '이 주소로 열어요'}:`);
  out(url);
  const moved = movedText(s, s.fresh);
  if (moved) out(moved);
  out('이 컴퓨터에서만 열리는 주소예요. 주소의 토큰은 다시 띄워도 그대로라 북마크해 둘 수 있어요. 끌 때는 muwi web stop.');
}
