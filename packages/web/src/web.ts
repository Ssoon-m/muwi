// muwi web: 그래프를 브라우저로 본다. 서버가 없으면 뒤에서 띄우고(이 컴퓨터에서만 열리는 주소) 브라우저를 연다.
//   서버는 터미널을 닫아도 돈다. 주소와 토큰은 다시 띄워도 그대로라 북마크해 두거나 T3 Code의 브라우저 패널에 열어 둘 수 있다.
//   muwi web stop으로 끄고, muwi web --status로 떠 있는지와 주소를 본다.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Fail, out, parseArgs, VALUED } from '@muwi/core/kit';
import { DEFAULT_PORT, VERSION, logFile, newToken, readState, writeState, type WebState } from './server.ts';

/** 서버로 띄울 파일 (npm으로 받은 사본은 .js, 저장소에서는 .ts) */
const SERVER = ['server.js', 'server.ts'].map(f => path.join(import.meta.dirname, f)).find(f => fs.existsSync(f))!;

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

/** 그 포트에서 muwi 웹 서버가 답하는가. 답하면 그 서버의 판과 pid */
export async function ping(port: number, ms = 1500): Promise<{ version: string; pid: number } | null> {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/ping`, { signal: AbortSignal.timeout(ms) });
    if (!r.ok) return null;
    const j = (await r.json()) as { ok?: boolean; version?: string; pid?: number };
    return j?.ok && typeof j.version === 'string' && typeof j.pid === 'number' ? { version: j.version, pid: j.pid } : null;
  } catch {
    return null;
  }
}

/** 떠 있는 이 서버 (적어 둔 pid가 그 포트에서 답한다). 없으면 null */
export async function running(dir: string): Promise<(WebState & { version: string }) | null> {
  const s = readState(dir);
  if (!s?.pid || !exists(s.pid)) return null;
  const p = await ping(s.port);
  return p && p.pid === s.pid ? { ...s, version: p.version } : null;
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/** 적어 둔 pid를 지운다. 서버는 그것을 보고 1분 안에 스스로 끝난다 (기다리지 않고 끝내야 할 때: setup --remove). 지웠으면 true */
export function releaseServer(dir: string): boolean {
  const s = readState(dir);
  if (!s?.pid) return false;
  writeState(dir, { port: s.port, token: s.token });
  return true;
}

/** 서버를 끈다. 적어 둔 pid가 그 포트에서 답할 때만 (같은 번호를 다른 프로그램이 받았을 수 있다). 껐으면 true */
export async function stopServer(dir: string): Promise<boolean> {
  const s = await running(dir);
  const saved = readState(dir);
  if (saved?.pid) writeState(dir, { port: saved.port, token: saved.token });
  if (!s?.pid) return false;
  try {
    process.kill(s.pid, 'SIGTERM');
  } catch {
    return false;
  }
  for (let i = 0; i < 30 && exists(s.pid); i++) await sleep(100);
  return true;
}

/**
 * 서버가 떠 있으면 그대로, 없으면 뒤에서 띄운다. 다른 판의 서버가 떠 있으면(업데이트한 뒤) 끄고 새로 띄운다.
 * 포트와 토큰은 전에 쓰던 것을 그대로 쓴다 (열어 둔 페이지와 북마크가 그대로 이어진다)
 */
export async function ensureServer(dir: string, env: NodeJS.ProcessEnv = process.env): Promise<WebState & { started: boolean }> {
  const now = await running(dir);
  if (now && now.version === VERSION) return { ...now, started: false };
  if (now) await stopServer(dir);
  const saved = readState(dir);
  const token = saved?.token ?? newToken();
  // 환경에 준 포트(MUWI_WEB_PORT)가 먼저다. 0은 비어 있는 아무 포트 (패키지 확인에서 쓴다)
  const given = env.MUWI_WEB_PORT;
  const port = given !== undefined && given !== '' && Number.isInteger(Number(given)) ? Number(given) : (saved?.port ?? DEFAULT_PORT);
  // 서버가 자기 주소를 적기 전에 토큰부터 적어 둔다 (띄우지 못해도 다음에 같은 토큰을 쓴다)
  writeState(dir, { port, token });
  fs.mkdirSync(dir, { recursive: true });
  const log = fs.openSync(logFile(dir), 'a');
  const child = spawn(process.execPath, [SERVER, dir], {
    detached: true,
    stdio: ['ignore', log, log],
    env: { ...env, MUWI_WEB_PORT: String(port), MUWI_WEB_TOKEN: token },
    windowsHide: true,
  });
  child.unref();
  fs.closeSync(log);
  for (let i = 0; i < 80; i++) {
    await sleep(100);
    const s = readState(dir);
    if (s?.pid === child.pid && (await ping(s.port))) return { ...s, started: true };
    if (child.exitCode !== null) break;
  }
  throw new Fail(`웹 보기 서버를 띄우지 못했어요. ${logFile(dir)}를 보세요.`);
}

/** 주소를 기본 브라우저로 연다. 열지 못해도 주소는 알려 준다 */
function openBrowser(url: string) {
  const [cmd, args] =
    process.platform === 'darwin' ? ['open', [url]] : process.platform === 'win32' ? ['cmd.exe', ['/d', '/c', 'start', '""', url]] : ['xdg-open', [url]];
  try {
    const child = spawn(cmd, args as string[], { detached: true, stdio: 'ignore', windowsHide: true });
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
    const s = await running(dir);
    if (!s) {
      out('웹 보기 서버가 떠 있지 않아요. muwi web으로 띄워요.');
      return;
    }
    out(`웹 보기 서버가 떠 있어요 (판 ${s.version}, pid ${s.pid}).`);
    out(addressOf(s));
    return;
  }
  const s = await ensureServer(dir);
  const url = addressOf(s);
  if (a.flags['no-open'] !== true) openBrowser(url);
  out(`${s.started ? '웹 보기 서버를 띄웠어요' : '웹 보기 서버가 떠 있어요'}. ${a.flags['no-open'] === true ? '이 주소로 열어요' : '브라우저로 열었어요'}:`);
  out(url);
  out('이 컴퓨터에서만 열리는 주소예요. 주소의 토큰은 다시 띄워도 그대로라 북마크해 둘 수 있어요. 끌 때는 muwi web stop.');
}
