// muwi web: 그래프를 브라우저로 본다. 서버가 없으면 뒤에서 띄우고(이 컴퓨터에서만 열리는 주소) 브라우저를 연다.
//   서버는 터미널을 닫아도 돈다. 주소와 토큰은 다시 띄워도 그대로라 북마크해 두거나 T3 Code의 브라우저 패널에 열어 둘 수 있다.
//   muwi web stop으로 끄고, muwi web --status로 떠 있는지와 주소를 본다.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Fail, out, parseArgs, VALUED } from '@muwi/core/kit';
import { olderThan } from '@muwi/core/setup';
import { DEFAULT_PORT, VERSION, hello, logFile, muwiPath, newToken, readState, spawnServer, waitUp, writeState, type WebState } from './server.ts';

export const addressOf = (s: Pick<WebState, 'port' | 'token'>) => `http://127.0.0.1:${s.port}/?t=${s.token}`;

/** 그 pid의 프로세스가 있는가 */
function exists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

type Found = WebState & { pid: number; version: string; current: boolean };

/**
 * 이 기록 폴더의 서버가 적어 둔 포트에서 적어 둔 토큰으로 답하면 그 서버. current: .web.json에 적힌 지금 서버인가
 * (아니면 setup --remove나 다른 서버가 뜬 뒤라 1분 안에 스스로 끝난다). 적힌 pid가 살아 있는데 답이 늦으면(잠에서 깬 직후) 한 번 더 기다린다
 */
async function find(dir: string): Promise<Found | null> {
  const s = readState(dir);
  if (!s) return null;
  const h = (await hello(s.port, s.token)) ?? (s.pid && exists(s.pid) ? await hello(s.port, s.token, 5000) : null);
  return h ? { ...s, pid: h.pid, version: h.version, current: h.pid === s.pid } : null;
}

/** 떠 있는 이 기록 폴더의 지금 서버. 없으면 null */
export async function running(dir: string): Promise<Found | null> {
  const f = await find(dir);
  return f?.current ? f : null;
}

/** .web.json에서 지금 서버를 지운다 (포트와 토큰은 남긴다) */
function forget(dir: string) {
  const s = readState(dir);
  if (s?.pid === undefined) return false;
  const { pid: _pid, version: _version, startedAt: _startedAt, ...keep } = s;
  writeState(dir, keep);
  return true;
}

/** 적어 둔 pid를 지운다. 서버는 그것을 보고 1분 안에 스스로 끝난다 (기다리지 않고 끝내야 할 때: setup --remove). 지웠으면 true */
export function releaseServer(dir: string): boolean {
  return forget(dir);
}

/** 서버(토큰으로 내 것인지 확인한 pid)를 끄고, 포트를 놓을 때까지 기다린다 */
async function kill(f: Found) {
  try {
    process.kill(f.pid, 'SIGTERM');
  } catch {
    return;
  }
  for (let i = 0; i < 50 && exists(f.pid); i++) await sleep(100);
  for (let i = 0; i < 20 && (await hello(f.port, f.token, 300)); i++) await sleep(100);
}

/**
 * muwi web 둘이 동시에 서버를 띄우지 않게 한 번에 하나만 한다 (둘이 겹치면 늦은 쪽이 다른 포트로 떠서 주소가 바뀐다).
 * 잡은 쪽이 끝났는데 남은 잠금은 치운다
 */
async function locked<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  fs.mkdirSync(dir, { recursive: true });
  const lock = path.join(dir, '.web.lock');
  for (const until = Date.now() + 20_000; ; ) {
    try {
      fs.writeFileSync(lock, String(process.pid), { flag: 'wx' });
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
    let stale = false;
    try {
      const pid = Number(fs.readFileSync(lock, 'utf8'));
      stale = (pid > 0 && !exists(pid)) || Date.now() - fs.statSync(lock).mtimeMs > 30_000;
    } catch {
      continue; // 방금 풀렸다
    }
    if (stale) fs.rmSync(lock, { force: true });
    else if (Date.now() > until) throw new Fail(`다른 muwi web이 서버를 띄우는 중이에요. 잠시 뒤에 다시 해요 (오래 그대로면 ${lock}를 지워요).`);
    else await sleep(100);
  }
  try {
    return await fn();
  } finally {
    fs.rmSync(lock, { force: true });
  }
}

/** 서버를 끈다. 적어 둔 포트에서 적어 둔 토큰으로 답하는 서버만 끈다 (같은 pid나 포트를 다른 프로그램이 받았을 수 있다). 껐으면 true */
export async function stopServer(dir: string): Promise<boolean> {
  return locked(dir, async () => {
    const f = await find(dir);
    forget(dir);
    if (!f) return false;
    await kill(f);
    return true;
  });
}

/** 서버 기록(.web.log)의 마지막 줄. 띄우지 못한 까닭을 알릴 때 쓴다 */
function lastLog(dir: string): string {
  try {
    return fs.readFileSync(logFile(dir), 'utf8').trim().split('\n').at(-1)?.trim() ?? '';
  } catch {
    return '';
  }
}

/**
 * 서버가 떠 있으면 그대로, 없으면 뒤에서 띄운다. 떠 있는 서버가 더 낮은 판이면(업데이트한 뒤) 끄고 새로 띄운다.
 * 포트와 토큰은 전에 쓰던 것을 그대로 쓴다 (열어 둔 페이지와 북마크가 그대로 이어진다). 끝나는 중인 이 폴더의 서버가 그 포트를 잡고 있으면 끄고 띄운다.
 * MUWI_WEB_PORT를 주면 그 포트로 띄운다 (다른 프로그램이 쓰고 있으면 실패. 0은 비어 있는 아무 포트)
 */
export async function ensureServer(dir: string, env: NodeJS.ProcessEnv = process.env): Promise<WebState & { started: boolean }> {
  const given = env.MUWI_WEB_PORT;
  const chosen = given !== undefined && given !== '' && Number.isInteger(Number(given)) ? Number(given) : undefined;
  return locked(dir, async () => {
    const now = await find(dir);
    const fits = chosen === undefined || chosen === 0 || chosen === now?.port;
    if (now?.current && !olderThan(now.version, VERSION) && fits) return { ...now, started: false };
    if (now) await kill(now);
    // 토큰을 먼저 적어 둔다 (서버는 이 파일에서 토큰과 포트를 읽는다)
    const saved = readState(dir);
    if (!saved) writeState(dir, { port: DEFAULT_PORT, token: newToken() });
    else forget(dir);
    const child = spawnServer(dir, env, chosen);
    const up = await waitUp(dir, child);
    if (up) return { ...up, started: true };
    const why = lastLog(dir);
    throw new Fail(`웹 보기 서버를 띄우지 못했어요${why ? ` (${why})` : ''}. ${logFile(dir)}를 보세요.`);
  });
}

/** 주소를 기본 브라우저로 연다. 열지 못해도 주소는 알려 준다 */
function openBrowser(url: string) {
  // Windows: start의 첫 따옴표는 창 제목이다. 따옴표가 그대로 가게 줄을 직접 만든다 (주소에는 영문·숫자·:/?=.만 있다)
  const [cmd, args, verbatim] =
    process.platform === 'darwin'
      ? ['open', [url], false]
      : process.platform === 'win32'
        ? ['cmd.exe', ['/d', '/s', '/c', `"start "" "${url}""`], true]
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

export async function cmdWeb(argv: string[], dir: string) {
  const a = parseArgs(argv, VALUED, { cmd: 'web', flags: FLAGS });
  const sub = a.pos[0];
  if (sub === 'stop') {
    out((await stopServer(dir)) ? '웹 보기 서버를 껐어요.' : '떠 있는 웹 보기 서버가 없어요.');
    return;
  }
  if (sub) throw new Fail(`muwi web ${sub}: 모르는 명령이에요. muwi web, muwi web stop, muwi web --status 중에서 써요.`, 2);
  if (a.flags.status === true) {
    const s = await find(dir);
    if (!s) out('웹 보기 서버가 떠 있지 않아요. muwi web으로 띄워요.');
    else if (!s.current) out(`웹 보기 서버가 꺼지는 중이에요 (판 ${s.version}, pid ${s.pid}). 1분 안에 꺼져요. muwi web으로 다시 띄워요.`);
    else {
      out(`웹 보기 서버가 떠 있어요 (판 ${s.version}, pid ${s.pid}).`);
      out(addressOf(s));
    }
    return;
  }
  // 페이지는 muwi setup이 넣은 명령으로 기록을 읽는다. 없으면 서버를 띄워도 목록이 비므로 먼저 알린다
  const muwi = muwiPath(os.homedir());
  if (!fs.existsSync(muwi)) {
    throw new Fail(`웹 보기는 muwi setup이 넣는 ${muwi}로 기록을 읽어요. 먼저 setup을 해요: muwi-web setup (Herdr 패키지는 muwi setup, Orca 패키지는 muwi-orca setup).`);
  }
  const s = await ensureServer(dir);
  const url = addressOf(s);
  const open = a.flags['no-open'] !== true;
  if (open) openBrowser(url);
  out(`${s.started ? '웹 보기 서버를 띄웠어요' : '웹 보기 서버가 떠 있어요'}. ${open ? '브라우저로 열어요. 열리지 않으면 이 주소로 열어요' : '이 주소로 열어요'}:`);
  out(url);
  out('이 컴퓨터에서만 열리는 주소예요. 주소의 토큰은 다시 띄워도 그대로라 북마크해 둘 수 있어요. 끌 때는 muwi web stop.');
}
