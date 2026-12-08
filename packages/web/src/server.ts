// 웹 보기의 서버: 그래프 칸(@muwi/graph의 main.js)을 브라우저에서 돌린다. Orca 패널의 워커가 하던 일을 HTTP로 한다.
//   이 컴퓨터(127.0.0.1)에서만 받는다. 주소에 붙은 토큰이 맞아야 페이지와 기록을 주고 muwi를 실행한다 (다른 웹사이트가 몰래 부르지 못하게).
//   페이지가 실행해 달라는 것은 muwi 명령(~/.local/bin/muwi)뿐이다. 기록 폴더가 바뀌면 페이지에 알린다 (Server-Sent Events).
//   muwi web이 뒤에서 띄운다: node server.ts <기록 폴더>. 토큰과 포트는 <기록 폴더>/.web.json에서 읽고(사람이 고른 포트는 MUWI_WEB_PORT),
//   듣기 시작하면 주소·토큰·pid·판을 그 파일에 적는다.
import { type ChildProcess, execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TOOLS } from '@muwi/core/connectors/tools';
import { places, wrapperState } from '@muwi/core/setup';
import { forDom } from '@muwi/graph/dom/imports.js';
import { grabLock, LOCK_BEAT, lockFile, lockMark, logFile, parseState, readLock, readState, reasonOf, releaseLock, stateFile, stateText, type WebState, writeState } from './state.ts';

const WIN = process.platform === 'win32';
/** 이 패키지의 폴더 */
export const ROOT = path.resolve(import.meta.dirname, '..');
const PACKAGE_JSON = path.join(ROOT, 'package.json');
const readVersion = (): string => JSON.parse(fs.readFileSync(PACKAGE_JSON, 'utf8')).version;
/** 이 서버의 판. 페이지와 muwi web이 같은 판의 서버인지 볼 때 쓴다 */
export const VERSION: string = readVersion();
/** 처음 쓰는 포트. 다른 프로그램이 쓰고 있으면 비어 있는 아무 포트로 듣고 그 포트를 기억한다 */
export const DEFAULT_PORT = 7387;
/** 이 파일. muwi web과 새 판으로 다시 뜰 때 이것을 띄운다 (npm으로 받은 사본은 .js, 저장소에서는 .ts) */
export const SELF = fileURLToPath(import.meta.url);

/** 페이지 입구 (index.html, boot.js, herdr.js) */
const APP = path.resolve(import.meta.dirname, '..', 'app');
/** 그래프 칸 (main.js와 계산 모듈, 아이콘) */
const UI = path.dirname(fileURLToPath(import.meta.resolve('@muwi/graph/ui/main.js')));
/** HTML 위에서 그래프 칸을 돌리는 GPUI 흉내 */
const DOM = path.dirname(fileURLToPath(import.meta.resolve('@muwi/graph/dom/gpui.js')));

/**
 * 이 서버의 파일이 디스크에 다 있는가. 서버가 돌던 패키지를 지웠거나(npm rm) 옮겼으면(nvm으로 Node를 바꾸고 옛 자리를 지움) 없다.
 * 그러면 서버는 스스로 끝나고, muwi web은 그 서버를 쓰지 않고 새로 띄운다 (페이지는 뜰 때 읽어 둔 것을 내놓지만, 다시 뜰 자리가 없다).
 * 판이 바뀌었으면 이것을 보기 전에 새 판으로 옮긴다 (새 판은 페이지 파일의 자리를 바꿀 수 있다). 옮길 때는 새 판도 이 파일(SELF)의 자리로 띄우므로
 * 이 파일의 자리와 이름(src/server.ts. 배포본은 패키지 뿌리가 빌드한 dist라서 src/server.js)은 판이 바뀌어도 그대로 둔다
 */
export const filesOk = () => [SELF, PACKAGE_JSON, path.join(APP, 'index.html'), path.join(APP, 'boot.js'), path.join(UI, 'main.js'), path.join(DOM, 'gpui.js')].every(f => fs.existsSync(f));

/**
 * 이 서버의 패키지가 그대로 있나 (/api/hello의 ok). 디스크의 판이 이 서버의 판과 다르면 새 판의 파일이다: 새 판은 페이지 파일의 자리를
 * 바꿨을 수 있고, 서버가 스스로 그 판으로 옮긴다. 그래서 파일이 없어진 것(패키지를 지웠다)으로 알리지 않는다
 * (muwi web이 그 서버를 지운 패키지의 서버로 보고 새 판이 뜨는지 보지 않고 끄면, 새 판이 뜨지 못할 때 서버가 남지 않는다)
 */
export function packageOk(): boolean {
  if (filesOk()) return true;
  try {
    return readVersion() !== VERSION && fs.existsSync(SELF);
  } catch {
    return false;
  }
}

/** 서버 기록(.web.log)에 남기는 줄. 언제 일어났는지 알 수 있게 앞에 시각을 붙인다 */
const say = (line: string) => console.error(`${new Date().toISOString()} ${line}`);

export { type WebState, stateFile, logFile, readState, writeState, alive } from './state.ts';

export const newToken = () => crypto.randomBytes(24).toString('hex');

/** 그래프 칸이 부르는 muwi 명령. 웹 보기는 이것만 실행한다 (주소의 토큰이 새도 훅을 넣거나 세션을 띄우는 명령은 부르지 못하게) */
export const PAGE_COMMANDS: ReadonlySet<string> = new Set(['board', 'title', 'archive', 'unarchive', 'delete', 'restore', 'viewed']);

/** 홈 폴더. setup과 같은 규칙으로 본다 (HOME이 먼저. Windows의 os.homedir()는 HOME을 보지 않아서, HOME을 따로 둔 사람의 muwi.cmd를 놓친다) */
export const homeOf = (env: NodeJS.ProcessEnv = process.env) => places(env).home;

export const muwiPath = (home: string, win: boolean = WIN) => (win ? path.win32.join(home, '.local', 'bin', 'muwi.cmd') : path.posix.join(home, '.local', 'bin', 'muwi'));
/** Windows의 cmd.exe. 이름만 주면 Windows는 지금 폴더에서 먼저 찾으므로 늘 온전한 경로로 부른다 */
export const comspecOf = () => process.env.ComSpec || path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe');

type Place = { home?: string; win?: boolean; comspec?: string };

/**
 * 페이지가 실행해 달라는 것이 그래프 칸이 부르는 muwi 명령(PAGE_COMMANDS)이면 muwi에 줄 인자, 아니면 null.
 * 그래프 칸은 ~/.local/bin/muwi를 부른다. Windows는 cmd.exe /d /c muwi.cmd …로 오고, muwi.cmd를 바로 주어도 받는다.
 * Windows에서는 cmd가 명령으로 읽을 글자(& | < > ^ % ! " 줄바꿈)가 든 인자는 받지 않는다 (muwiCall이 cmd를 거쳐 실행한다)
 */
export function muwiArgs(command: string, args: string[], o: Place & { anyChars?: boolean } = {}): string[] | null {
  const home = o.home ?? homeOf();
  const win = o.win ?? WIN;
  // 같은 파일인지는 경로를 고르게 한 뒤 본다 (HOME이 /로 끝나면 페이지는 //.local/bin/muwi를 보낸다). Windows는 대소문자를 가리지 않는다
  const same = (a: string | undefined, b: string) =>
    typeof a === 'string' && (win ? path.win32.normalize(a).toLowerCase() === path.win32.normalize(b).toLowerCase() : path.posix.normalize(a) === path.posix.normalize(b));
  const muwi = muwiPath(home, win);
  let rest: string[] | null = null;
  if (same(command, muwi)) rest = args;
  else if (win) {
    const comspec = o.comspec ?? comspecOf();
    const cmd = /^cmd(\.exe)?$/i.test(command) || same(command, comspec);
    if (cmd && args[0]?.toLowerCase() === '/d' && args[1]?.toLowerCase() === '/c' && same(args[2], muwi)) rest = args.slice(3);
  }
  if (!rest || !PAGE_COMMANDS.has(rest[0])) return null;
  if (win && !o.anyChars && rest.some(a => CMD_CHARS.test(a))) return null;
  return rest;
}

/** Windows의 cmd.exe가 명령으로 읽는 글자. muwi.cmd에 이 글자가 든 인자는 그대로 넘길 수 없다 */
const CMD_CHARS = /[&|<>^%!"\r\n]/;

/** env: 이 실행에만 더할 환경 변수 */
export type Call = { program: string; args: string[]; verbatim: boolean; env?: Record<string, string> };

/**
 * muwi에 줄 인자를 실제로 실행할 것으로. Windows의 muwi.cmd는 셸 없이 띄울 수 없다 (Node가 spawn EINVAL로 막는다).
 * 그래서 cmd.exe /d /v:off /s /c "<줄>"로 띄우고 줄은 직접 만든다 (windowsVerbatimArguments): /s는 바깥 따옴표 한 쌍만 벗기므로
 * 빈칸이 든 인자("New title")가 그대로 간다. 따옴표가 든 인자는 muwiArgs가 받지 않는다.
 * muwi.cmd의 경로는 줄에 쓰지 않고 환경 변수(MUWI_WEB_WRAPPER)로 넘겨 따옴표 안에서 펼친다: cmd는 줄의 %이름%을 따옴표 안에서도 펼치지만
 * 펼친 값을 다시 펼치지는 않는다 (사용자 폴더 이름에 a%PATH%b 같은 것이 있어도 그대로 간다). 펼친 값의 & ^ ( )는 따옴표 안이라 글자로 읽는다.
 * /v:off: 레지스트리로 지연 확장을 켠 사람의 cmd도 경로의 !를 지우지 않게
 */
export function muwiCall(args: string[], o: Place = {}): Call {
  const home = o.home ?? homeOf();
  const win = o.win ?? WIN;
  const muwi = muwiPath(home, win);
  if (!win) return { program: muwi, args, verbatim: false };
  // 안전한 글자로만 된 인자 말고는 따옴표로 감싼다.
  // 따옴표로 감싼 인자가 \로 끝나면 \"가 글자 따옴표로 읽힌다 (Windows의 인자 규칙). 끝의 \를 두 배로 쓴다
  const quote = (a: string) => `"${a.replace(/(\\+)$/, '$1$1')}"`;
  const word = (a: string) => (/^[\w@+=:,./\\~-]+$/.test(a) ? a : quote(a));
  return {
    program: o.comspec ?? comspecOf(),
    args: ['/d', '/v:off', '/s', '/c', `"${['"%MUWI_WEB_WRAPPER%"', ...args.map(word)].join(' ')}"`],
    verbatim: true,
    env: { MUWI_WEB_WRAPPER: muwi },
  };
}

/**
 * muwi board를 읽을 때는 --terminals를 붙인다: 웹 보기는 자기 터미널이 없어서, 연결이 하나여도 그래프에 나오는 터미널이 살아 있는지 받아야 한다
 * (그래야 닫힌 세션을 닫힌 것으로 그린다)
 */
export function withTerminals(args: string[]): string[] {
  return args[0] === 'board' && !args.includes('--terminals') && !args.includes('--here') ? [...args, '--terminals'] : args;
}

type Ran = { code: number; stdout: string; stderr: string };
type RunOptions = { timeout: number; cwd?: string };

/** 프로세스와 그 아래 프로세스를 모두 끝낸다 (Windows). cmd.exe만 끝내면 muwi.cmd가 띄운 node가 남는다 */
function killTree(pid: number, fallback: () => void) {
  const taskkill = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
  try {
    execFile(taskkill, ['/pid', String(pid), '/T', '/F'], { windowsHide: true }, err => {
      if (err) fallback();
    });
  } catch {
    fallback();
  }
}

/** 페이지가 부른 muwi의 출력은 이만큼까지 받는다 (넘으면 끝낸다) */
const MAX_OUTPUT = 16 * 1024 * 1024;

function run(c: Call, o: RunOptions): Promise<Ran> {
  return new Promise(resolve => {
    let child: ChildProcess;
    try {
      // 시간은 직접 재고, 시간이 지나면 muwi 아래에서 도는 프로세스까지 끝낸다. muwi는 셸(POSIX의 bin/muwi는 node를 exec 없이 띄운다)이나
      // cmd.exe(muwi.cmd)가 띄운 node로 돈다: 앞의 것만 끝내면 node가 남아 돌고, 실패라고 알린 동작(보관, 지우기)이 나중에 이뤄진다.
      // POSIX는 자기 프로세스 그룹으로 띄워 그룹째 끝낸다. Windows는 나무째 끝낸다 (taskkill /T)
      child = spawn(c.program, c.args, {
        ...(c.env ? { env: { ...process.env, ...c.env } } : {}),
        cwd: o.cwd,
        detached: !WIN,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        windowsVerbatimArguments: c.verbatim,
      });
    } catch (e) {
      // 띄우지도 못했다 (Node가 바로 던지는 것: 셸 없이 .cmd를 띄우려 했거나 인자가 잘못됐다). 페이지에는 같은 모양으로 알린다
      resolve({ code: 1, stdout: '', stderr: String((e as Error)?.message ?? e) });
      return;
    }
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let size = 0;
    let late = false;
    let tooBig = false;
    let settled = false;
    const timers: NodeJS.Timeout[] = [];
    const text = (b: Buffer[]) => Buffer.concat(b).toString('utf8');
    const lateText = `muwi didn't finish within ${Math.round(o.timeout / 1000)} seconds and was stopped.`;
    const finish = (r: Ran) => {
      if (settled) return;
      settled = true;
      for (const t of timers) clearTimeout(t);
      resolve(r);
    };
    // muwi와 그 아래 프로세스를 끝낸다. 띄우지 못한 자식(pid가 없다)에는 보내지 않는다 (pid 없이 보내면 kill(0)이 되어 이 서버의 그룹이 받는다)
    // POSIX는 그룹의 번호로 보낸다: 그 그룹에 프로세스가 남아 있는 동안 그 번호는 다른 프로세스에 가지 않는다.
    // Windows는 cmd.exe가 이미 끝났으면 보내지 않는다 (그 번호는 금방 다른 프로세스에 간다. 남은 아래 프로세스는 번호로 안전하게 고를 수 없다)
    const stop = (signal: NodeJS.Signals) => {
      const pid = child.pid;
      if (typeof pid !== 'number') return;
      if (WIN) {
        if (child.exitCode !== null || child.signalCode !== null) return;
        return killTree(pid, () => child.kill());
      }
      try {
        process.kill(-pid, signal);
      } catch {
        // 이미 다 끝났다
      }
    };
    const keep = (into: Buffer[]) => (chunk: Buffer) => {
      size += chunk.length;
      if (size <= MAX_OUTPUT) return void into.push(chunk);
      if (!tooBig) {
        tooBig = true;
        stop('SIGKILL');
      }
    };
    child.stdout?.on('data', keep(out));
    child.stderr?.on('data', keep(err));
    // 띄우지 못했다 (프로그램이 없다, 권한, 프로세스 한도)
    child.on('error', e => finish({ code: 1, stdout: text(out), stderr: String(e?.message ?? e) }));
    child.on('close', (code, signal) => {
      const stdout = text(out);
      const stderr = text(err);
      if (late) return finish({ code: 1, stdout, stderr: lateText });
      if (tooBig) return finish({ code: 1, stdout: '', stderr: 'muwi printed more than 16 MB and was stopped.' });
      if (code === 0) return finish({ code: 0, stdout, stderr });
      finish({ code: code ?? 1, stdout, stderr: stderr || `Command failed: ${[c.program, ...c.args].join(' ')}${signal ? ` (${signal})` : ''}` });
    });
    timers.push(
      setTimeout(() => {
        late = true;
        stop('SIGTERM');
        // SIGTERM에 끝나지 않으면 2초 뒤에 강제로 끝낸다. 그래도 출력이 닫히지 않으면(그룹에서 떨어져 나간 프로세스가 쥐고 있다) 더 기다리지 않고 알린다
        timers.push(setTimeout(() => stop('SIGKILL'), 2000));
        timers.push(setTimeout(() => finish({ code: 1, stdout: text(out), stderr: lateText }), 4000));
      }, o.timeout),
    );
  });
}

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.css': 'text/css; charset=utf-8',
};

/** 모든 응답에 붙인다. 주소에 토큰이 있으므로 다른 곳으로 갈 때 주소를 넘기지 않는다 */
const BASE_HEADERS = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
};
/** 페이지의 CSP. 인라인 스크립트는 해시를 준 것(페이지 입구)만 돈다 */
export const cspOf = (hashes: string[] = []) =>
  `default-src 'self'; script-src 'self'${hashes.map(h => ` ${h}`).join('')}; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'`;
const CSP = cspOf();

/** 페이지(index.html)에 쓴 인라인 스크립트의 CSP 해시 ('sha256-…') */
export const inlineHashes = (html: string) =>
  [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)]
    .filter(m => m[1].trim())
    .map(m => `'sha256-${crypto.createHash('sha256').update(m[1], 'utf8').digest('base64')}'`);

type PageFile = { type: string; body: string | Buffer; csp?: string };

let pages: Map<string, PageFile> | undefined;
/** 내놓지 못한 페이지 파일 (읽지 못했거나 그래프 칸의 모듈을 바꾸지 못했다) */
const pagesFailed = new Set<string>();
/** 페이지가 뜨려면 꼭 있어야 하는 파일 (페이지 입구, 그래프 칸, 흉내) */
const PAGE_NEEDED = ['index.html', 'boot.js', 'herdr.js', 'gpui.js', 'main.js'];
/** 이 서버가 내놓지 못하는 페이지 파일. 없으면 빈 목록 (뜨는지 볼 때 본다: 페이지가 뜨지 않는 판으로 옮기지 않게) */
export function pagesMissing(): string[] {
  const files = pageFiles();
  return [...new Set([...PAGE_NEEDED.filter(n => !files.has(n)), ...pagesFailed])];
}

/**
 * Host(또는 Origin의 주소 부분)가 이 컴퓨터의 그 포트인가. 80번 포트면 브라우저와 Node가 Host에서 :80을 빼고 보낸다
 */
export function localHost(host: string | undefined, port: number | undefined): boolean {
  if (!host || !port) return false;
  const h = host.toLowerCase();
  return ['127.0.0.1', 'localhost', '[::1]'].some(n => h === `${n}:${port}` || (port === 80 && h === n));
}

/** 페이지에 이 서버의 판을 넣는다 (<meta name="muwi-version">) */
export const withVersion = (html: string) =>
  html.replace('<head>', `<head>\n    <meta name="muwi-version" content="${VERSION.replace(/[^A-Za-z0-9.+-]/g, '')}" />`);

/**
 * 내놓는 파일. 이 프로세스에서 처음 부를 때(서버가 뜰 때) 한 번만 읽는다: npm이 패키지를 바꿔도(옮기기 전, 옮기기에 실패해 다시 들을 때,
 * 옮기기를 그만둔 뒤) 이 서버는 자기 판의 페이지를 내놓는다 (서버 코드와 페이지의 판이 늘 맞는다). 이름 → 내용.
 * 앞 폴더의 것이 먼저다 (페이지 입구, GPUI 흉내는 gpui.js만, 그래프 칸). 그래프 칸의 모듈은 Herdr 앱의 모듈 이름을 부른다. 같은 폴더의 흉내로 바꿔 둔다
 */
function pageFiles(): Map<string, PageFile> {
  if (pages) return pages;
  const files = new Map<string, PageFile>();
  const listed = (dir: string) => {
    try {
      return fs.readdirSync(dir, { withFileTypes: true }).filter(d => d.isFile()).map(d => d.name);
    } catch (e) {
      say(`muwi web: ${dir}의 파일을 읽지 못해서 내놓지 않아요 (${(e as Error)?.message ?? e})`);
      return [];
    }
  };
  for (const [dir, names] of [[APP, listed(APP)], [DOM, ['gpui.js']], [UI, listed(UI)]] as const) {
    for (const name of names) {
      const type = TYPES[path.extname(name)];
      if (!type || name.startsWith('.') || name.endsWith('.d.ts') || files.has(name)) continue;
      try {
        const file = path.join(dir, name);
        // 페이지(index.html)에 이 서버의 판을 적어 둔다: 페이지는 자기 파일을 내놓은 서버의 판을 알아야 옮겨 뜬 새 서버와 다른지 안다
        const body = dir === UI && name.endsWith('.js') ? forDom(fs.readFileSync(file, 'utf8'))
          : dir === APP && name === 'index.html' ? withVersion(fs.readFileSync(file, 'utf8'))
          : fs.readFileSync(file);
        files.set(name, { type, body, ...(typeof body === 'string' && name === 'index.html' ? { csp: cspOf(inlineHashes(body)) } : {}) });
      } catch (e) {
        // 읽지 못한 파일은 내놓지 않는다. 페이지는 그 파일을 부르지 못했다고만 알리므로 까닭은 서버 기록에 남긴다
        say(`muwi web: ${path.join(dir, name)}을 내놓지 못해요 (${(e as Error)?.message ?? e})`);
        pagesFailed.add(name);
      }
    }
  }
  pages = files;
  return files;
}

const FORBIDDEN_PAGE = `<!doctype html><meta charset="utf-8"><title>muwi</title>
<body style="font:14px system-ui,sans-serif;padding:24px;max-width:560px">
<p>This page needs the address that <code>muwi web</code> printed (it ends with <code>?t=…</code>).</p>
<p>Run <code>muwi web</code> in a terminal to open it, or <code>muwi web --status</code> to see the address.</p>`;

export type ServeOptions = {
  dir: string;
  token: string;
  /** 페이지가 부를 muwi의 홈 폴더 (시험에서 바꾼다) */
  home?: string;
  /** 페이지가 muwi를 부르면 muwi에 줄 인자로 이것을 부른다 (시험에서 바꾼다) */
  exec?: (args: string[], o: RunOptions) => Promise<Ran>;
  /** 기록 폴더를 어떻게 감시하나 (시험에서 바꾼다). 기본은 macOS·Windows는 recursive, Linux는 targeted (watchRecords) */
  watch?: 'recursive' | 'targeted';
  /**
   * 새 판으로 옮기는 형편. gaveUp: 옮기기를 그만둔 판 (몇 번 해도 뜨지 않았다. muwi web이 그 판이 뜨는지 보고 바꿔 띄운다).
   * retryAt: 뜨지 않아서 다음에 다시 해 볼 때. /api/hello로 알린다
   */
  moving?: () => { gaveUp?: string; retryAt?: number };
  /** 페이지가 부를 muwi(~/.local/bin/muwi) 자리에 setup이 넣지 않은 파일이 있다. 실행하지 않고 이것을 부른다 (서버가 끝난다) */
  foreign?: (file: string) => void;
};

/**
 * 그래프가 읽는 기록인가 (기록 폴더 안의 상대 경로). 작업 폴더의 계획과 사건, 세션, 서브에이전트 표시, 휴지통의 작업 목록.
 * 작업 폴더에 AI가 남긴 파일(worktree, 빌드)이나 잠금·임시 파일이 바뀐 것으로는 페이지를 깨우지 않는다
 */
export function graphReads(rel: string, type: string = 'rename'): boolean {
  const parts = rel.split(/[\\/]/).filter(Boolean);
  if (!parts.length) return true;
  const top = parts[0];
  const last = parts[parts.length - 1];
  if (last.endsWith('.tmp') || last.endsWith('.lock')) return false;
  // 폴더(작업 폴더, .sessions, .trash와 그 안의 작업 폴더, .subagents와 그 안의 세션 폴더)는 생기거나 없어질 때만 본다.
  // Windows는 폴더 안에 파일을 만들거나 지우면 그 폴더 자체가 바뀌었다고도 알린다. 안의 파일은 따로 알린다
  // 맨 위의 파일은 config.json만 그래프가 읽는다 (setup.json, layout.json 같은 것은 아니다)
  if (parts.length === 1 && top !== 'config.json' && /\.(json|jsonl|log|txt|md)$/.test(top)) return false;
  const folder = (parts.length === 1 && top !== 'config.json') || ((top === '.subagents' || top === '.trash') && parts.length === 2);
  if (folder && type === 'change') return false;
  // .sessions에서는 세션 파일(<세션>.json)만, .subagents에서는 세션 폴더와 서브에이전트 표시만 읽는다 (점으로 시작하는 잠금·곧 시작한다·끝난 표시는 훅만 읽는다)
  if (top === '.sessions') return parts.length === 1 || (parts.length === 2 && last.endsWith('.json') && !last.startsWith('.'));
  if (top === '.trash') return parts.length <= 2;
  if (top === '.subagents') return parts.length <= 2 || (parts.length === 3 && !last.startsWith('.'));
  if (top.startsWith('.')) return false;
  return parts.length === 1 || (parts.length === 2 && (last === 'plan.json' || last === 'events.jsonl'));
}

/** 이름 없는 감시 알림으로 깨우는 가장 짧은 간격 */
const BLIND_MS = 2000;

/** 그래프가 읽는 파일들(graphReads)의 이름·크기·고친 때를 모은 것. 이름 없는 감시 알림 뒤에 무엇이 바뀌었는지 볼 때 쓴다 */
export function readsStamp(dir: string): string {
  const out: string[] = [];
  const add = (rel: string) => {
    try {
      const st = fs.statSync(path.join(dir, rel));
      out.push(`${rel}:${st.size}:${st.mtimeMs}`);
    } catch {
      // 없다
    }
  };
  const names = (rel: string) => {
    try {
      return fs.readdirSync(path.join(dir, rel)).sort();
    } catch {
      return [];
    }
  };
  for (const name of names('')) {
    if (name === 'config.json') add(name);
    else if (name === '.sessions') for (const f of names(name)) graphReads(`${name}/${f}`) && add(`${name}/${f}`);
    else if (name === '.subagents') for (const s of names(name)) for (const a of names(`${name}/${s}`)) graphReads(`${name}/${s}/${a}`) && add(`${name}/${s}/${a}`);
    else if (name === '.trash') out.push(`${name}/${names(name).join('|')}`);
    else if (!name.startsWith('.') && graphReads(name)) {
      out.push(name);
      add(`${name}/plan.json`);
      add(`${name}/events.jsonl`);
    }
  }
  return out.join('\n');
}

/**
 * 기록 폴더를 감시하고 그래프가 읽는 것이 바뀌면 부른다. 감시를 시작하지 못하거나 멈춰도 서버는 돈다 (페이지는 15초마다 다시 읽는다).
 *   recursive: 폴더 전체를 한 번에 본다 (macOS·Windows는 운영체제가 해 준다).
 *   targeted: 그래프가 읽는 폴더만 하나씩 본다 (기록 폴더, 작업 폴더, .sessions, .subagents와 그 안의 세션 폴더, .trash). Linux의 재귀 감시는
 *     Node가 폴더 전체를 돌며 파일마다 감시를 건다. 작업 폴더에 둔 worktree·node_modules까지 걸어서 시작이 느리고 감시 한도를 다 쓴다
 */
export function watchRecords(dir: string, onChange: () => void, mode: 'recursive' | 'targeted' = process.platform === 'linux' ? 'targeted' : 'recursive'): { close(): void } {
  const failed = (e: unknown) => say(`muwi web: ${dir}를 감시하지 못해요 (${(e as Error)?.message ?? e}). 페이지는 15초마다 다시 읽어요`);
  if (mode === 'recursive') {
    // 이름 없는 알림: Windows는 감시 버퍼가 넘치면(파일 수천 개가 한꺼번에 바뀐다: 작업 폴더의 npm install, git checkout) 무엇이 바뀌었는지 없이 알린다.
    // 2초에 한 번만, 그래프가 읽는 파일의 크기와 고친 때를 보고 바뀐 것이 있을 때만 깨운다 (설치가 도는 몇 분 동안 페이지마다 muwi board를 거듭 부르지 않게)
    let blindAt = 0;
    let blind: NodeJS.Timeout | null = null;
    let seen = readsStamp(dir);
    const unnamed = () => {
      if (blind) return;
      blind = setTimeout(() => {
        blind = null;
        blindAt = Date.now();
        const stamp = readsStamp(dir);
        if (stamp === seen) return;
        seen = stamp;
        onChange();
      }, Math.max(0, blindAt + BLIND_MS - Date.now()));
    };
    try {
      const w = fs.watch(dir, { recursive: true }, (type, file) => {
        if (!file) unnamed();
        else if (graphReads(String(file), type)) onChange();
      });
      w.on('error', failed);
      return {
        close: () => {
          if (blind) clearTimeout(blind);
          w.close();
        },
      };
    } catch (e) {
      failed(e);
      return { close() {} };
    }
  }
  /** 보는 폴더 → 감시와 그 폴더의 inode. Linux의 감시는 inode를 따라간다: 지우고 같은 이름으로 다시 만든 폴더는 새로 걸어야 한다 */
  const watchers = new Map<string, { w: fs.FSWatcher; ino: number }>();
  /**
   * 부모 폴더의 감시가 생기거나 없어졌다고 알린 폴더. 다음에 맞출 때 inode가 같아도 새로 건다:
   * Linux(ext4, tmpfs)는 지운 폴더의 inode 번호를 곧바로 만든 새 폴더에 다시 준다
   */
  const touched = new Set<string>();
  const subagents = path.join(dir, '.subagents');
  const inodeOf = (p: string) => {
    try {
      return fs.statSync(p).ino;
    } catch {
      return -1;
    }
  };
  const dirsIn = (p: string) => {
    try {
      return fs.readdirSync(p, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name);
    } catch {
      return [];
    }
  };
  let again: NodeJS.Timeout | null = null;
  let closed = false;
  /** 볼 폴더를 다시 맞춘다 (작업 폴더나 세션 폴더가 생기거나 없어졌다) */
  const sync = () => {
    if (closed) return;
    const want = new Set([dir]);
    for (const name of dirsIn(dir)) {
      if (name === '.sessions' || name === '.trash') want.add(path.join(dir, name));
      else if (name === '.subagents') {
        want.add(subagents);
        for (const s of dirsIn(subagents)) want.add(path.join(subagents, s));
      } else if (!name.startsWith('.')) want.add(path.join(dir, name));
    }
    for (const [p, { w }] of watchers) {
      if (!want.has(p)) {
        w.close();
        watchers.delete(p);
      }
    }
    const renewed = new Set(touched);
    touched.clear();
    for (const p of want) {
      const ino = inodeOf(p);
      const had = watchers.get(p);
      if (had && had.ino === ino && !renewed.has(p)) continue;
      // 그 이름의 폴더가 바뀌었다 (지우고 곧바로 다시 만들었다): 옛 폴더를 보던 감시를 닫고 새로 건다
      if (had) {
        had.w.close();
        watchers.delete(p);
      }
      try {
        const w = fs.watch(p, (type, file) => {
          if (p === dir || p === subagents) {
            if (file && type === 'rename') touched.add(path.join(p, String(file)));
            if (again) clearTimeout(again);
            again = setTimeout(sync, 100);
          }
          if (!file || graphReads(path.relative(dir, path.join(p, String(file))), type)) onChange();
        });
        // 그 폴더가 지워졌다: 다음에 맞출 때 다시 본다
        w.on('error', () => {
          w.close();
          if (watchers.get(p)?.w === w) watchers.delete(p);
        });
        watchers.set(p, { w, ino });
      } catch (e) {
        if (p === dir) failed(e);
      }
    }
  };
  sync();
  return {
    close() {
      closed = true;
      if (again) clearTimeout(again);
      for (const { w } of watchers.values()) w.close();
      watchers.clear();
    },
  };
}

/** 웹 보기 서버를 만든다. 듣기는 부른 쪽이 한다 (listen) */
export function createServer(o: ServeOptions): http.Server & { closeAll(): void } {
  const home = o.home ?? homeOf();
  const exec = o.exec ?? ((args: string[], r: RunOptions) => run(muwiCall(args, { home }), r));
  /** 이때까지는 board에 --terminals를 붙이지 않는다 (그 자리의 muwi가 옛 판이라 모른다고 했다). 판을 올렸을 수 있어 10분 뒤에 다시 붙여 본다 */
  let noTerminalsUntil = 0;
  const files = pageFiles();
  const clients = new Set<http.ServerResponse>();
  const tokenBytes = Buffer.from(o.token);
  const tokenOk = (given: unknown) => {
    if (typeof given !== 'string') return false;
    const b = Buffer.from(given);
    return b.length === tokenBytes.length && crypto.timingSafeEqual(b, tokenBytes);
  };

  const server = http.createServer((req, res) => {
    handle(req, res).catch(e => {
      if (!res.headersSent) send(res, 500, 'text/plain; charset=utf-8', String(e?.message ?? e));
      else res.end();
    });
  }) as http.Server & { closeAll(): void };

  const send = (res: http.ServerResponse, status: number, type: string, body: string | Buffer, extra: Record<string, string> = {}) => {
    res.writeHead(status, { ...BASE_HEADERS, 'content-type': type, ...extra });
    res.end(body);
  };
  const json = (res: http.ServerResponse, status: number, body: unknown) => send(res, status, 'application/json; charset=utf-8', JSON.stringify(body));

  /** 이 서버를 부른 이름이 이 컴퓨터인가. DNS를 바꿔 다른 이름으로 127.0.0.1을 부르는 웹사이트(DNS rebinding)를 막는다 */
  const local = (host: string | undefined) => localHost(host, (server.address() as AddressInfo | null)?.port);

  async function body(req: http.IncomingMessage): Promise<any> {
    let size = 0;
    const chunks: Buffer[] = [];
    for await (const c of req) {
      size += (c as Buffer).length;
      if (size > 1024 * 1024) throw new Error('request too large');
      chunks.push(c as Buffer);
    }
    return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
  }

  async function handle(req: http.IncomingMessage, res: http.ServerResponse) {
    if (!local(req.headers.host)) return send(res, 403, 'text/plain; charset=utf-8', 'muwi web only answers on 127.0.0.1');
    const origin = req.headers.origin;
    if (origin && !local(origin.replace(/^http:\/\//i, ''))) return send(res, 403, 'text/plain; charset=utf-8', 'other sites cannot call muwi web');
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');

    if (url.pathname === '/') {
      if (!tokenOk(url.searchParams.get('t'))) return send(res, 403, 'text/html; charset=utf-8', FORBIDDEN_PAGE);
      const page = files.get('index.html');
      if (!page) return send(res, 500, 'text/plain; charset=utf-8', 'the muwi web package is missing its page (index.html). Reinstall it.');
      return send(res, 200, page.type, page.body, { 'content-security-policy': page.csp ?? CSP });
    }

    if (url.pathname.startsWith('/api/')) {
      // 토큰은 머리글로 받는다. 주소(?t=)로는 알림에만 받는다 (EventSource는 머리글을 보내지 못한다)
      const given = req.headers['x-muwi-token'] ?? (url.pathname === '/api/events' ? url.searchParams.get('t') : null);
      if (!tokenOk(given)) return json(res, 403, { error: 'This page needs the address that muwi web printed.' });
      // 페이지와 muwi web이 서버의 판과 pid를 본다. ok: 이 서버의 파일이 다 있다 (서버가 돌던 패키지를 지웠으면 false)
      if (url.pathname === '/api/hello') {
        const platform = WIN ? 'windows' : process.platform === 'darwin' ? 'macos' : 'linux';
        const { gaveUp, retryAt } = o.moving?.() ?? {};
        return json(res, 200, { home: path.resolve(home), platform, version: VERSION, pid: process.pid, root: ROOT, ok: packageOk(), ...(gaveUp ? { gaveUp } : {}), ...(retryAt ? { retryAt } : {}) });
      }
      if (url.pathname === '/api/exec' && req.method === 'POST') {
        let input: any;
        try {
          input = await body(req);
        } catch (e) {
          return json(res, 400, { error: String((e as Error)?.message ?? e) });
        }
        const command = String(input?.command ?? '');
        const args: string[] = Array.isArray(input?.args) ? input.args.map(String) : [];
        const muwi = muwiArgs(command, args, { home });
        if (!muwi) {
          // Windows에서 cmd가 읽을 글자 때문에 받지 않았으면 그렇다고 알린다 (제목을 바꿀 때 흔하다)
          const chars = WIN && muwiArgs(command, args, { home, anyChars: true });
          const error = chars
            ? 'On Windows, muwi can\'t be given text that contains & | < > ^ % ! " or a line break. Leave those characters out.'
            : `the task graph only runs ${muwiPath(home, WIN)} ${[...PAGE_COMMANDS].join('|')}`;
          // 페이지는 403에 주소 안내를 붙인다 (토큰이 틀렸다). 이것은 주소 문제가 아니라서 안내를 따로 준다
          return json(res, 403, { error, hint: chars ? 'Change the text and try again.' : 'Reload this page. If this stays, run muwi web in a terminal.' });
        }
        // 실행하기 바로 전에 본다: 그 자리에 setup이 넣지 않은 프로그램이 들어왔으면 실행하지 않고 서버를 끝낸다 (60초마다 보는 것을 기다리지 않는다).
        // 없으면 실행해 본다 (실행하지 못했다고 페이지에 알린다. 없어진 것은 60초마다 볼 때 끝난다).
        // 읽지 못했으면(백신이나 색인이 잠깐 잡았다) 이번에는 실행하지 않는다 (페이지가 곧 다시 부른다)
        const file = muwiPath(home, WIN);
        const there = wrapperState(file);
        if (there === 'foreign') {
          // 답을 보낸 뒤에 끝낸다
          res.once('close', () => o.foreign?.(file));
          return json(res, 409, { error: `${file} is not the muwi command that muwi setup installed, so muwi web stopped. Run muwi setup, then muwi web.` });
        }
        if (there === 'unread') return json(res, 503, { error: `Couldn't read ${file} just now. Try again in a moment.` });
        const timeout = Math.min(Math.max(Number(input?.timeout) || 30_000, 1000), 600_000);
        // 실행할 폴더는 페이지가 정하지 않는다 (서버가 뜬 홈 폴더). 그래프 칸이 부르는 muwi 명령은 폴더를 보지 않고,
        // 폴더를 받으면 Windows의 muwi.cmd가 Node를 그 폴더에서 먼저 찾을 수 있다
        const wanted = Date.now() < noTerminalsUntil ? muwi : withTerminals(muwi);
        let r = await exec(wanted, { timeout });
        // 옛 판의 muwi는 --terminals를 모른다 (함께 깐 패키지의 판이 어긋났을 때). 빼고 다시 읽고, 한동안은 붙이지 않는다
        // (기록이 바뀌어 다시 읽을 때마다 muwi를 두 번 돌리지 않게)
        if (wanted !== muwi && r.code === 2 && r.stderr.includes('--terminals')) {
          noTerminalsUntil = Date.now() + 10 * 60_000;
          r = await exec(muwi, { timeout });
        }
        return json(res, 200, r);
      }
      if (url.pathname === '/api/events') {
        res.writeHead(200, { ...BASE_HEADERS, 'content-type': 'text/event-stream; charset=utf-8', connection: 'keep-alive' });
        res.write(': muwi\n\n');
        clients.add(res);
        req.on('close', () => clients.delete(res));
        return;
      }
      return json(res, 404, { error: 'no such call' });
    }

    // 정적 파일: 페이지 입구, GPUI 흉내, 그래프 칸. 한 폴더처럼 이름만으로 찾는다. 기록은 들어 있지 않아 토큰 없이 준다
    // (npm 패키지에 든 것과 같은 코드다). 페이지(index.html)는 토큰을 붙인 /로만 준다
    let name: string;
    try {
      name = decodeURIComponent(url.pathname.slice(1));
    } catch {
      return send(res, 404, 'text/plain; charset=utf-8', 'not found');
    }
    // 읽어 둔 이름과 글자 그대로 같은 것만 준다 (대소문자를 가리지 않는 파일 시스템에서 Index.html로 페이지를 받거나, Windows의 예약 이름을 열지 않게)
    const file = name !== 'index.html' ? files.get(name) : undefined;
    if (!file) return send(res, 404, 'text/plain; charset=utf-8', 'not found');
    return send(res, 200, file.type, file.body);
  }

  // 기록 폴더 감시. 한꺼번에 바뀌는 것(여러 파일)은 모아서 한 번 알린다. 무엇이 바뀌었는지는 보내지 않는다 (페이지는 다시 읽기만 한다).
  // 쉬지 않고 바뀌어도(서브에이전트 여럿이 촘촘히 적는다) 첫 바뀜에서 1초 안에는 알린다
  let timer: NodeJS.Timeout | null = null;
  let since = 0;
  try {
    fs.mkdirSync(o.dir, { recursive: true });
  } catch {
    // 감시를 걸지 못하면 페이지는 15초마다 다시 읽는다
  }
  const watcher = watchRecords(o.dir, () => {
    const t = Date.now();
    if (!timer) since = t;
    else if (t - since >= 850) return;
    else clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      // 데이터가 빈 알림은 브라우저가 버린다
      for (const c of clients) c.write('event: changed\ndata: 1\n\n');
    }, 150);
  }, o.watch);
  // 연결이 끊긴 것을 알아채게 가끔 보낸다
  const alive = setInterval(() => {
    for (const c of clients) c.write(': ping\n\n');
  }, 25_000);
  alive.unref();

  server.closeAll = () => {
    clearInterval(alive);
    if (timer) clearTimeout(timer);
    watcher.close();
    for (const c of clients) c.end();
    clients.clear();
    server.close();
    server.closeAllConnections();
  };
  return server;
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/**
 * 그 포트에서 이 토큰의 웹 서버(같은 기록 폴더의 서버)가 답하는가. 답하면 그 서버의 판과 pid,
 * 그 서버의 파일이 다 있는지(ok. 그 서버가 돌던 패키지를 지웠으면 false. 이것을 알리기 전의 판은 true로 본다).
 * fetch는 쓰지 않는다: Node의 환경 프록시(NODE_USE_ENV_PROXY=1, --use-env-proxy)를 켜면 127.0.0.1로 가는 요청도 HTTP_PROXY로 간다
 * (NO_PROXY에 127.0.0.1이 없으면). 그러면 뜬 서버를 못 알아보고 끈다. 자기 agent(agent: false)로 부르면 프록시를 타지 않는다
 */
export function hello(port: number, token: string, ms = 1500): Promise<{ version: string; pid: number; ok: boolean; root?: string; gaveUp?: string; retryAt?: number } | null> {
  if (!port) return Promise.resolve(null);
  return new Promise(resolve => {
    let done = false;
    const finish = (body: string | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(body === null ? null : helloOf(body));
    };
    const req = http.get({ host: '127.0.0.1', port, path: '/api/hello', headers: { 'x-muwi-token': token }, agent: false }, res => {
      if (res.statusCode !== 200) {
        res.resume();
        finish(null);
        return;
      }
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c: string) => {
        body += c;
        // 답이 이렇게 길면 muwi 웹 서버가 아니다
        if (body.length > 65_536) req.destroy();
      });
      res.on('end', () => finish(body));
      res.on('error', () => finish(null));
      res.on('close', () => finish(res.complete ? body : null));
    });
    const timer = setTimeout(() => req.destroy(), ms);
    req.on('error', () => finish(null));
  });
}

function helloOf(body: string): { version: string; pid: number; ok: boolean; root?: string; gaveUp?: string; retryAt?: number } | null {
  try {
    const j = JSON.parse(body) as { version?: unknown; pid?: unknown; ok?: unknown; root?: unknown; gaveUp?: unknown; retryAt?: unknown } | null;
    if (typeof j?.version !== 'string' || typeof j.pid !== 'number') return null;
    return {
      version: j.version,
      pid: j.pid,
      ok: j.ok !== false,
      ...(typeof j.root === 'string' ? { root: j.root } : {}),
      ...(typeof j.gaveUp === 'string' ? { gaveUp: j.gaveUp } : {}),
      ...(typeof j.retryAt === 'number' ? { retryAt: j.retryAt } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * 듣지 못한 까닭. busy: 다른 프로그램이 쓰고 있다. denied: 쓸 수 없는 포트다 (권한이 없다. Windows는 Hyper-V·WSL·Docker가 예약해 둔 포트 범위를 EACCES로 거절한다)
 */
type Refused = 'busy' | 'denied';
const refusal = (e: NodeJS.ErrnoException): Refused | null => (e.code === 'EADDRINUSE' ? 'busy' : e.code === 'EACCES' || e.code === 'EADDRNOTAVAIL' ? 'denied' : null);

/**
 * 127.0.0.1의 그 포트에 누가 연결을 받는가. macOS·Windows는 다른 프로그램이 0.0.0.0이나 ::에서 듣는 포트에도 127.0.0.1로 듣게 해 주고,
 * 그 뒤로 127.0.0.1로 오는 연결은 muwi가 받는다 (그 프로그램을 가린다). 그래서 듣기 전에 연결해 본다.
 * 받으면 쓰이고 있다. 거절되거나 ms 안에 답이 없으면 비어 있는 것으로 본다: Windows는 듣는 프로그램이 없는 포트의 거절을 1~2초 뒤에야 알린다
 * (같은 주소에서 듣는 프로그램은 listen이 EADDRINUSE로 알려 준다)
 */
export function answered(port: number, ms = 300): Promise<boolean> {
  return new Promise(resolve => {
    const socket = net.connect({ port, host: '127.0.0.1' });
    const done = (yes: boolean) => {
      socket.destroy();
      resolve(yes);
    };
    socket.setTimeout(ms, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

/**
 * 그 포트가 연결을 받는데 ms 안에 HTTP로 아무 답도 하지 않는가 (멈춘 서버: 커널이 연결을 받아 두지만 서버는 읽지 않는다).
 * 연결을 받지 않거나, 무엇이든 답하거나(404, 다른 토큰의 서버) 연결을 닫으면 false: 그 포트는 다른 프로그램이 받았다
 */
export function stalled(port: number, ms = 1500): Promise<boolean> {
  return new Promise(resolve => {
    const socket = net.connect({ port, host: '127.0.0.1' });
    let connected = false;
    const done = (yes: boolean) => {
      socket.destroy();
      resolve(yes);
    };
    socket.setTimeout(ms, () => done(connected));
    socket.once('connect', () => {
      connected = true;
      socket.write(`GET /api/hello HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`);
    });
    socket.once('data', () => done(false));
    socket.once('end', () => done(false));
    socket.once('error', () => done(false));
  });
}

/** 그 포트에 들을 수 있는가 (누가 받는지 보고, 들어 보고 바로 놓는다). free, 아니면 그 까닭 */
export async function portUse(port: number): Promise<'free' | Refused> {
  if (port && (await answered(port))) return 'busy';
  return new Promise(resolve => {
    const probe = net.createServer();
    probe.once('error', (e: NodeJS.ErrnoException) => resolve(refusal(e) ?? 'busy'));
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolve('free')));
  });
}

/** 듣지 못한 포트를 사람에게 알리는 말 */
export const refusedText = (ports: number[] | number, why: Refused) =>
  why === 'denied' ? `${[ports].flat().join(', ')}번 포트를 쓸 수 없어요 (권한이 없거나 이 컴퓨터가 예약해 둔 포트예요)` : `${[ports].flat().join(', ')}번 포트를 다른 프로그램이 쓰고 있어요`;

/** MUWI_WEB_PORT: 사람이 고른 포트. 주지 않았으면 undefined, 0~65535의 정수가 아니면 null */
export function chosenPort(given: string | undefined): number | undefined | null {
  if (given === undefined || given.trim() === '') return undefined;
  // 10진 정수 글만 받는다 (Number는 0x1F, 1e3, 7387.0도 숫자로 읽는다)
  if (!/^\d+$/.test(given.trim())) return null;
  const n = Number(given.trim());
  return n <= 65535 ? n : null;
}

/** 다른 쪽이 잠금을 쥐고 있어서 기다리다 그만뒀다 */
export class Busy extends Error {}

/**
 * 서버를 띄우거나 끄는 일은 한 번에 하나만 한다 (muwi web 둘, 새 판으로 옮기는 서버와 muwi web이 겹치면 늦은 쪽이 다른 포트로 떠서 주소가 바뀐다.
 * setup --remove도 같은 잠금을 잡는다: state.ts의 releaseServer). 잡고 있는 동안은 잠금의 시각을 새로 한다 (서버를 바꿔 띄우는 일은 30초를 넘길 수 있다).
 * 남은 잠금을 치우는 것은 grabLock. wait 안에 잡지 못하면 Busy
 */
export async function locked<T>(dir: string, fn: () => Promise<T>, wait = 20_000): Promise<T> {
  fs.mkdirSync(dir, { recursive: true });
  const lock = lockFile(dir);
  const mine = lockMark();
  for (const until = Date.now() + wait; !grabLock(lock, mine); ) {
    if (Date.now() >= until) throw new Busy(lock);
    await sleep(100);
  }
  const beat = setInterval(() => {
    try {
      if (readLock(lock) === mine) fs.utimesSync(lock, new Date(), new Date());
    } catch {
      // 다음에 다시 한다
    }
  }, LOCK_BEAT);
  beat.unref();
  try {
    return await fn();
  } finally {
    clearInterval(beat);
    releaseLock(lock, mine);
  }
}

/** 한 포트에 들어 본다. 들으면 ok, 쓰이고 있거나(다른 주소에서 듣는 프로그램도: answered) 쓸 수 없는 포트면 그 까닭 */
async function tryListen(server: http.Server, port: number): Promise<'ok' | Refused> {
  if (port && (await answered(port))) return 'busy';
  return new Promise((resolve, reject) => {
    const failed = (e: NodeJS.ErrnoException) => {
      server.off('listening', listening);
      const why = refusal(e);
      if (why) resolve(why);
      else reject(e);
    };
    const listening = () => {
      server.off('error', failed);
      resolve('ok');
    };
    server.once('error', failed);
    server.once('listening', listening);
    server.listen(port, '127.0.0.1');
  });
}

/**
 * 포트에 듣는다. ports를 앞에서부터 해 본다. 쓰이고 있는 포트에서 이 토큰의 서버가 답하면(끝나는 중인 옛 서버) 몇 초 기다렸다 다시 해 본다.
 * 모두 쓰이고 있거나 쓸 수 없는 포트면(예약된 포트) 비어 있는 아무 포트로 듣는다. strict면 그러지 않고 실패한다 (사람이 고른 포트)
 */
export async function listen(server: http.Server, ports: number[], o: { token?: string; strict?: boolean; wait?: number } = {}): Promise<number> {
  const list = [...new Set(ports.filter(p => Number.isInteger(p) && p >= 0 && p < 65536))];
  let why: Refused = 'busy';
  for (const port of list) {
    const until = Date.now() + (o.wait ?? 5000);
    for (;;) {
      const got = await tryListen(server, port);
      if (got === 'ok') return (server.address() as AddressInfo).port;
      why = got;
      if (got === 'denied' || !o.token || Date.now() >= until || !(await hello(port, o.token))) break;
      await sleep(200);
    }
  }
  if (o.strict) throw new Error(refusedText(list, why));
  if ((await tryListen(server, 0)) !== 'ok') throw new Error('비어 있는 포트를 찾지 못했어요');
  return (server.address() as AddressInfo).port;
}

/** 떠 있던 서버를 바꿔 띄울 때 그 서버의 포트를 새 서버에 넘기는 변수 (spawnServer) */
export const KEEP_PORT = 'MUWI_WEB_KEEP_PORT';

/**
 * 남기는 변수: 사람이 정하는 muwi 설정(업데이트 확인, 명령 시간, 대신 쓸 orca·hc·herdr-app)과 orca 명령의 자리.
 * 나머지 MUWI_*·ORCA_*는 세션·터미널·명령 하나에 딸린 것이다
 */
const KEEP = new Set(['MUWI_UPDATE_REGISTRY', 'MUWI_NO_UPDATE_CHECK', 'MUWI_SHELL_TIMEOUT', 'MUWI_ORCA', 'MUWI_HC', 'MUWI_HERDR_APP', 'ORCA_CLI_COMMAND', 'ORCA_CLI_BIN_DIR']);
/** 그 터미널에 딸린 것 (Herdr·Orca의 칸, VS Code의 디버거가 Node에 붙이는 것) */
const TERMINAL_PREFIXES = ['MUWI_', 'HERDR_', 'HC_', 'ORCA_', 'VSCODE_'];
/** AI 도구의 세션 하나에 딸린 것 (Claude Code가 셸에 넘기는 세션의 소켓·토큰·프로세스). 도구 정의의 세션 변수 말고도 뺀다 */
const SESSION_PREFIXES = ['CLAUDE_CODE_', 'CLAUDE_PID'];
const TOOL_HOMES = new Set(TOOLS.map(t => t.home.env).filter((v): v is string => Boolean(v)));

/**
 * 서버를 띄울 환경. 처음 muwi web을 친 터미널과 세션에 딸린 것(muwi의 세션·작업·노드, AI 도구의 세션, Herdr·Orca의 칸)은 뺀다:
 * 서버는 계속 돌고, 페이지가 부르는 muwi가 그 세션이나 칸의 것으로 읽으면 안 된다. 기록 폴더는 서버가 보는 폴더로 정해 준다.
 * NODE_OPTIONS도 뺀다: 그 터미널에서만 맞는 것(VS Code 디버거의 --require)이면, 그 파일이 없어진 뒤로 서버와 muwi가 뜨지 못한다
 */
export function serverEnv(env: NodeJS.ProcessEnv, dir: string): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    if (!KEEP.has(k) && (TERMINAL_PREFIXES.some(p => k.startsWith(p)) || k === 'NODE_OPTIONS')) continue;
    if (!TOOL_HOMES.has(k) && SESSION_PREFIXES.some(p => k.startsWith(p))) continue;
    if (!TOOL_HOMES.has(k) && TOOLS.some(t => t.sessionEnv === k || t.env?.some(e => (e.endsWith('_') ? k.startsWith(e) : k === e)))) continue;
    out[k] = v;
  }
  out.MUWI_DIR = dir;
  return out;
}

/**
 * 서버를 뒤에서 띄운다. 홈 폴더에서 띄운다 (처음 muwi web을 친 폴더를 계속 잡고 있지 않게: 지우거나 옮길 수 있게).
 * port: 사람이 고른 포트 (MUWI_WEB_PORT. 그 포트로만 듣는다, 0은 아무 포트). keep: 떠 있던 서버를 바꿔 띄울 때 그 서버의 포트.
 * 새 서버는 keep을 먼저 해 본다 (열어 둔 페이지가 같은 주소로 이어지게. 원래 원하던 포트가 그사이 비었어도 옮기지 않는다).
 * script: 띄울 서버 (다른 패키지의 서버를 다시 띄울 때). 기록(.web.log)이 1MB를 넘으면 .web.log.1로 넘기고 새로 쓴다.
 * 서버가 스스로 새 판으로 옮길 때는 넘기지 않는다 (rotate: false. 옛 서버는 지금 기록 파일에 계속 쓰므로, 넘기면 옮긴 줄과 실패한 줄이 .web.log.1로 간다)
 */
export function spawnServer(dir: string, env: NodeJS.ProcessEnv, port?: number, keep?: number, script: string = SELF, rotate = true): ChildProcess {
  fs.mkdirSync(dir, { recursive: true });
  try {
    if (rotate && fs.statSync(logFile(dir)).size > 1_000_000) fs.renameSync(logFile(dir), `${logFile(dir)}.1`);
  } catch {
    // 아직 없다
  }
  const log = fs.openSync(logFile(dir), 'a');
  try {
    const bin = nodeBin(env);
    const cwd = homeOf(env);
    const child = spawn(bin, [script, dir], {
      detached: true,
      stdio: ['ignore', log, log],
      cwd,
      env: {
        ...serverEnv(env, dir),
        ...(port === undefined ? {} : { MUWI_WEB_PORT: String(port) }),
        ...(keep === undefined ? {} : { [KEEP_PORT]: String(keep) }),
      },
      windowsHide: true,
    });
    // 띄우지 못하면(Node나 홈 폴더가 없다, 권한, 프로세스·파일 한도) Node는 던지지 않고 pid 없이 돌려준다. 까닭은 다음 차례에 오류로 온다
    if (typeof child.pid !== 'number') {
      notSpawned.set(
        child,
        new Promise(resolve => {
          const t = setTimeout(() => resolve('서버 프로세스를 띄우지 못했어요'), 1000);
          t.unref();
          child.once('error', e => {
            clearTimeout(t);
            resolve(spawnWhy(e as NodeJS.ErrnoException, bin, cwd));
          });
        }),
      );
    }
    child.on('error', () => {});
    child.unref();
    return child;
  } finally {
    fs.closeSync(log);
  }
}

/** 띄우지 못한 서버 프로세스의 까닭 (spawnServer) */
const notSpawned = new WeakMap<ChildProcess, Promise<string>>();

function spawnWhy(e: NodeJS.ErrnoException, bin: string, cwd: string): string {
  const code = e?.code ?? '';
  // 홈 폴더가 없어도 Node는 ENOENT를 낸다
  if (code === 'ENOENT') return fs.existsSync(cwd) ? `Node(${bin})를 찾지 못했어요` : `홈 폴더(${cwd})가 없어요`;
  if (code === 'EACCES') return `Node(${bin})나 홈 폴더(${cwd})에 권한이 없어요`;
  if (code === 'EAGAIN' || code === 'EMFILE' || code === 'ENFILE') return `프로세스나 열린 파일이 너무 많아서 서버 프로세스를 띄우지 못했어요 (${code})`;
  return `서버 프로세스를 띄우지 못했어요 (${code || e?.message || e})`;
}

/** 띄운 서버 프로세스를 띄우지 못했으면 그 까닭, 띄웠으면 undefined */
export async function spawnFailure(child: ChildProcess): Promise<string | undefined> {
  if (typeof child.pid === 'number') return undefined;
  return (await notSpawned.get(child)) ?? '서버 프로세스를 띄우지 못했어요';
}

/**
 * 띄운 서버가 아직 돌고 있으면 끈다. 띄우지 못한 자식(pid가 없다)에는 보내지 않는다: Node는 pid 없이 kill(0)을 불러
 * 부른 쪽의 프로세스 그룹 전체(muwi web을 친 셸, 파이프로 이은 프로그램)가 신호를 받는다.
 * 이미 끝난 자식에도 보내지 않는다 (그 번호는 Windows가 금방 다른 프로세스에 준다)
 */
export function stopChild(child: ChildProcess) {
  if (typeof child.pid === 'number' && child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
}

/**
 * 서버를 띄울 Node. 지금 Node가 없어졌으면(Homebrew로 Node를 올리면 옛 자리가 지워진다) muwi가 찾아 둔 Node, 그것도 없으면 PATH의 node
 */
function nodeBin(env: NodeJS.ProcessEnv): string {
  if (fs.existsSync(process.execPath)) return process.execPath;
  try {
    const cached = fs.readFileSync(places(env).nodeCache, 'utf8').split('\n')[0].trim();
    if (cached && cached !== 'none' && fs.existsSync(cached)) return cached;
  } catch {
    // 찾아 둔 것이 없다
  }
  return 'node';
}

/** 띄운 서버가 듣기 시작해 .web.json에 자기를 적고 그 포트에서 답할 때까지 기다린다. 뜨면 그 상태, 끝나거나 시간이 지나면 null */
export async function waitUp(dir: string, child: ChildProcess, ms = 10_000): Promise<WebState | null> {
  // 띄우지도 못했다 (Node나 폴더가 없다, 프로세스 한도). pid가 없으면 아래의 pid 비교가 맞는 것으로 보인다
  if (typeof child.pid !== 'number') return null;
  for (const until = Date.now() + ms; Date.now() < until; ) {
    await sleep(100);
    const s = readState(dir);
    if (s?.pid === child.pid && (await hello(s.port, s.token))?.pid === child.pid) return s;
    if (child.exitCode !== null || child.signalCode !== null) return null;
  }
  return null;
}

/**
 * 서버 기록이 1MB를 넘으면 비운다 (지난 기록은 남기지 않는다). 기록은 muwi web이 서버를 띄울 때만 넘기므로, 스스로 새 판으로 옮기며 오래 도는 서버는 같은 파일에 계속 쓴다.
 * file: 기록 파일. fd: 서버가 쓰는 기록 (stderr). 그 파일일 때만 비운다 (터미널, 파이프, 넘겨진 옛 기록이면 두지 않는다). 비웠으면 true.
 * 경로로 다시 열어 자른다: Windows는 덧붙이기로 연 핸들로는 자르지 못한다. 서버의 덧붙이기 핸들은 그 뒤로도 파일 끝(처음)부터 쓴다
 */
export function trimLog(file: string, fd = 2, max = 1_000_000): boolean {
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size <= max) return false;
    const at = fs.statSync(file);
    if (at.ino !== st.ino || at.dev !== st.dev) return false;
    fs.truncateSync(file, 0);
    return true;
  } catch {
    return false;
  }
}

/** 새 판으로 옮기기를 몇 번까지 해 보나. 실패할 때마다 다음까지의 간격을 두 배로 늘린다 (2분 뒤, 4분 뒤. 세 번째 실패에서 그만) */
const UPGRADE_TRIES = 3;
/** 이 서버의 파일이 몇 번 이어서 없으면 끝나나 (npm이 파일을 바꾸는 중일 수 있어서 한 번은 기다린다) */
const MISSING_CHECKS = 2;

/**
 * 뜨는지 볼 때(--probe) 다 뜨면 찍는 표식. 떠 있는 옛 판의 서버가 새 판을 이 표식으로 본다 (판 사이의 약속):
 * 이 표식, --probe 인자, MUWI_WEB_KEEP_PORT, /api/hello의 version·root·gaveUp은 바꾸지 않는다. 바꾸면 떠 있는 서버가 새 판으로 옮기지 못한다
 */
export const PROBE_MARK = 'MUWI_WEB_PROBE_OK';

/**
 * 이 판의 서버가 뜨는지 본다: 서버와 같은 길(main)로 듣기까지 해 보고 끝난다 (.web.json에는 적지 않고, 비어 있는 아무 포트로 듣는다).
 * muwi web이 떠 있는 서버를 끄기 전에 부른다. 끄고 나면 되살릴 서버가 없을 때 (같은 패키지: 그 서버의 파일은 이미 이 판이다).
 * 뜨면 null, 아니면 그 까닭. script: 띄울 서버 (시험에서 바꾼다).
 * 30초까지 기다린다: 새로 깐 파일을 처음 열 때 백신이 훑으면 10초를 넘기기도 한다 (뜨지 않은 것으로 보면 옮기기를 몇 번 미루다 그만둔다).
 * 듣기를 끊기 전에 보므로 오래 기다려도 열어 둔 페이지가 끊기지 않는다
 */
export function probeServer(dir: string, env: NodeJS.ProcessEnv, script: string = SELF, ms = 30_000): Promise<string | null> {
  return new Promise(resolve => {
    try {
      execFile(nodeBin(env), [script, '--probe', dir], { cwd: homeOf(env), env: serverEnv(env, dir), timeout: ms, windowsHide: true, encoding: 'utf8' }, (err, stdout, stderr) => {
        if (!err && stdout.split(/\r?\n/).includes(PROBE_MARK)) return resolve(null);
        const killed = Boolean((err as { killed?: boolean } | null)?.killed);
        resolve((killed ? '' : reasonOf(`${stdout}\n${stderr}`)) || (killed ? `${ms / 1000}초 안에 뜨지 않았어요` : String(err?.message ?? '뜨지 않았어요')));
      });
    } catch (e) {
      resolve(String((e as Error)?.message ?? e));
    }
  });
}

/**
 * muwi web이 띄운 서버로 돈다: 듣고, 주소를 적고, 끝날 때까지 기다린다. probe면 듣기까지 해 보고 끝난다 (probeServer).
 * 60초마다 본다:
 *   - .web.json의 pid가 내가 아니면(다른 서버가 떴거나 setup --remove) 끝난다.
 *   - 페이지가 부르는 ~/.local/bin/muwi가 setup이 넣은 파일이 아니면(다른 프로그램이 그 자리에 들어옴) 바로 끝난다 (페이지가 실행해 달라고 할 때도 본다).
 *   - 이 패키지의 판이 바뀌었으면(npm이 파일을 바꿨다. 되돌렸어도) 그 판의 서버를 이 포트로 띄우고, 그 서버가 같은 주소에서 답하면 끝난다 (열어 둔 페이지가 그대로 이어진다).
 *     뜨지 못하면 이 서버가 다시 듣고, 간격을 늘려 몇 번만 더 해 본다. 그만둔 뒤에는 muwi web이 그 판이 뜨는지 보고 바꿔 띄운다.
 *   - 이 서버의 파일이 없어졌거나(패키지를 지웠다) ~/.local/bin/muwi가 없어졌으면(setup --remove) 끝난다 (npm이 바꾸는 중일 수 있어서 한 번은 기다린다).
 *     다음 muwi web이 남은 패키지로 새로 띄운다
 */
async function main(dir: string, probe = false) {
  // .web.json을 잠깐 읽지 못하면(Windows에서 백신이나 색인이 잡았다) 조금 기다린다. 그래도 읽지 못하면 뜨지 않는다:
  // 없는 것으로 보고 토큰을 새로 만들면 북마크한 주소와 열어 둔 페이지가 깨진다 (muwi web이 까닭을 알린다).
  // 뜨는지 볼 때는 읽지 않는다: 토큰과 포트가 필요 없다 (비어 있는 아무 포트로 듣고 끝난다. 잠깐 읽지 못한 것을 새 판이 뜨지 않는 것으로 보지 않게)
  let text = probe ? null : stateText(dir);
  for (let i = 0; text === undefined && i < 10; i++) {
    await sleep(200);
    text = stateText(dir);
  }
  if (text === undefined) {
    say(`muwi web: ${stateFile(dir)}를 읽지 못해서 뜨지 않아요 (토큰을 새로 만들면 주소가 바뀌어요). 잠시 뒤에 muwi web으로 다시 띄워요`);
    process.exit(1);
  }
  const saved = parseState(text);
  const token = saved?.token ?? newToken();
  // 사람이 고른 포트. 0은 비어 있는 아무 포트 (시험과 패키지 확인에서 쓴다). 읽고 나면 환경에서 지운다 (새 판으로 다시 뜰 때 넘기지 않게)
  const chosen = chosenPort(process.env.MUWI_WEB_PORT);
  if (chosen === null) {
    say(`muwi web: MUWI_WEB_PORT는 0부터 65535 사이의 정수로 줘요 (지금: ${process.env.MUWI_WEB_PORT})`);
    process.exit(2);
  }
  const keep = chosenPort(process.env[KEEP_PORT]) || undefined;
  // 확인 간격 (시험에서 줄인다. 새 판으로 옮겨 띄운 서버에는 넘기지 않는다)
  const every = Math.max(200, Number(process.env.MUWI_WEB_CHECK_MS) || 60_000);
  delete process.env.MUWI_WEB_PORT;
  delete process.env[KEEP_PORT];
  delete process.env.MUWI_WEB_CHECK_MS;
  // 고른 포트가 없으면: 떠 있던 서버를 바꿔 뜨는 것이면 그 서버의 포트(열어 둔 페이지가 이어지게), 전에 듣고 싶었던 포트, 마지막으로 들은 포트 순서로 해 본다
  // (사람이 muwi web을 쳐서 새로 띄울 때는 잠깐 비켜 간 포트가 북마크한 포트를 덮지 않게 원하던 포트로 돌아간다. 새 주소는 그때 알려 준다)
  const preferred = chosen ?? saved?.preferredPort ?? saved?.port ?? DEFAULT_PORT;
  const ports = chosen !== undefined ? [chosen] : [...(keep ? [keep] : []), preferred, saved?.port ?? preferred];

  /** 새 판마다 옮기기를 해 본 횟수와 다음에 해 볼 때 */
  const tried = new Map<string, { count: number; next: number }>();
  /** 디스크의 판으로 옮기는 형편 (/api/hello로 알린다): 그만뒀으면 그 판, 아니면 다음에 해 볼 때 */
  const moving = () => {
    try {
      const latest = readVersion();
      const t = latest === VERSION ? undefined : tried.get(latest);
      return !t ? {} : t.count >= UPGRADE_TRIES ? { gaveUp: latest } : { retryAt: t.next };
    } catch {
      return {};
    }
  };
  /** 서버를 끝낸다고 적고 끝난다 (포트와 토큰은 남긴다: 다시 띄우면 같은 주소) */
  const leave = (why: string) => {
    say(`muwi web: ${why}`);
    try {
      const s = readState(dir);
      if (s?.pid === process.pid) {
        const { pid: _pid, version: _version, startedAt: _startedAt, ...rest } = s;
        writeState(dir, rest);
      }
    } catch (e) {
      // 적지 못해도 끝난다 (muwi web은 답하지 않는 서버를 떠 있지 않은 것으로 본다)
      say(`muwi web: ${(e as Error)?.message ?? e}`);
    }
    quit();
  };
  const foreignText = (file: string) => `페이지가 부르는 ${file}가 muwi setup이 넣은 파일이 아니어서 끝나요 (다른 프로그램이에요). muwi setup이 넣은 명령만 실행해요`;
  /**
   * 다시 들을 때(새 판으로 옮기지 못했다) 적지 못한 .web.json. 듣기는 이어 가고 다음 확인에서 다시 적는다.
   * seen: 적으려던 때 파일에 있던 글 (그사이 다른 쪽이 적었으면 그 뜻을 따른다: muwi web stop, 다른 서버). 그때도 읽지 못했으면 undefined
   */
  let unsaved: { state: WebState; seen: string | null | undefined } | null = null;
  /** again: 다시 들을 때 그전에 듣던 포트 */
  const start = async (list: number[], strict: boolean, again?: number) => {
    const server = createServer({ dir, token, moving, foreign: file => leave(foreignText(file)) });
    let port: number;
    try {
      port = await listen(server, list, { token, strict });
    } catch (e) {
      // 듣지 못한 서버의 감시와 타이머를 닫는다 (다시 듣기를 몇 번 해 보는 동안 쌓이지 않게)
      server.closeAll();
      throw e;
    }
    // 듣기 시작한 뒤의 오류(연결을 받지 못함 등)로 서버가 죽지 않게 한다
    server.on('error', e => say(`muwi web: ${(e as Error)?.message ?? e}`));
    if (probe) return { server, port };
    // 다시 들을 때는 지금 적힌 원하던 포트를 따른다 (그사이 muwi web이 MUWI_WEB_PORT로 지금 포트를 골라 지웠을 수 있다). 없으면 듣던 포트
    const wanted = again === undefined ? preferred : (readState(dir)?.preferredPort ?? again);
    const want = wanted && wanted !== port ? { preferredPort: wanted } : {};
    const state = { port, token, ...want, pid: process.pid, version: VERSION, startedAt: new Date().toISOString() };
    const seen = again === undefined ? null : stateText(dir);
    try {
      writeState(dir, state);
    } catch (e) {
      // 처음 뜰 때는 적지 못하면 끝난다 (muwi web이 까닭을 알린다)
      if (again === undefined) {
        server.closeAll();
        throw e;
      }
      say(`muwi web: ${stateFile(dir)}에 적지 못했어요 (${(e as Error)?.message ?? e}). 듣기는 이어 가고 다음 확인에서 다시 적어요`);
      unsaved = { state, seen };
    }
    return { server, port };
  };
  // 페이지 파일을 내놓지 못하면 들어도 페이지가 뜨지 않는다: 뜨지 않는다 (뜨는지 볼 때와 새 판으로 옮길 때 잘 돌던 서버를 이 판으로 바꾸지 않게)
  const lack = pagesMissing();
  if (lack.length) {
    say(`muwi web: 이 판의 페이지 파일(${lack.join(', ')})을 내놓지 못해서 뜨지 않아요`);
    process.exit(1);
  }
  let now: { server: http.Server & { closeAll(): void }; port: number };
  try {
    now = await start(probe ? [0] : ports, !probe && chosen !== undefined && chosen !== 0);
  } catch (e) {
    say(`muwi web: ${(e as Error)?.message ?? e}`);
    process.exit(1);
  }
  if (probe) {
    now.server.closeAll();
    console.log(PROBE_MARK);
    process.exit(0);
  }
  // 떠 있던 서버의 포트를 그사이 다른 프로그램이 잡았거나 떠 있던 서버가 놓지 않았다: 열어 둔 페이지의 주소가 바뀐다
  if (keep && now.port !== keep) {
    const held = await hello(keep, token);
    say(held
      ? `muwi web: 떠 있던 서버(pid ${held.pid})가 ${keep}번 포트를 놓지 않아서 ${now.port}번 포트로 떴어요. 열어 둔 페이지의 주소가 바뀌었어요 (muwi web --status로 봐요)`
      : `muwi web: 떠 있던 서버의 ${keep}번 포트를 다른 프로그램이 잡아서 ${now.port}번 포트로 떴어요. 열어 둔 페이지의 주소가 바뀌었어요 (muwi web --status로 봐요)`);
  }
  function quit() {
    now.server.closeAll();
    process.exit(0);
  }
  process.on('SIGTERM', quit);
  process.on('SIGINT', quit);

  let busy = false;
  let missing = 0;
  /** 이어서 읽지 못한 횟수 (처음 한 번만 기록에 남긴다) */
  let unread = 0;
  /** 앞 확인에서 디스크에서 본 새 판 (두 번 이어서 보면 옮긴다) */
  let seenVersion: string | undefined;
  const check = async () => {
    const began = Date.now();
    if (busy) return;
    if (trimLog(logFile(dir))) say(`muwi web: 기록이 1MB를 넘어서 비웠어요`);
    // 읽지 못했으면(Windows에서 백신이나 색인이 잠깐 잡았다) 끝내지 않고 다음 확인에서 다시 본다.
    // 다른 쪽이 적은 것(다른 서버, muwi web stop)이나 없어진 것만 끝낼 까닭이다
    const text = stateText(dir);
    if (text === undefined) {
      if (!unread++) say(`muwi web: ${stateFile(dir)}를 읽지 못했어요. 다음 확인에서 다시 봐요`);
      return;
    }
    unread = 0;
    let s = parseState(text);
    if (unsaved && (unsaved.seen === undefined || text === unsaved.seen)) {
      try {
        writeState(dir, unsaved.state);
        s = unsaved.state;
        say(`muwi web: ${stateFile(dir)}에 다시 적었어요`);
      } catch {
        return;
      }
    }
    unsaved = null;
    if (s?.pid !== process.pid) {
      say(`muwi web: ${stateFile(dir)}에 이 서버가 적혀 있지 않아서 끝나요 (다른 서버로 바꿔 띄웠거나, muwi web stop이나 setup --remove로 지웠어요)`);
      return quit();
    }
    const muwi = muwiPath(homeOf());
    const w = wrapperState(muwi);
    if (w === 'unread') return;
    if (w === 'foreign') return leave(foreignText(muwi));
    const there = w === 'ours';
    // 판이 바뀌었으면 파일을 보기 전에 옮긴다 (새 판은 페이지 파일의 자리를 바꿨을 수 있다)
    let latest: string | undefined;
    try {
      latest = readVersion();
    } catch {
      // 패키지를 지웠거나 npm이 바꾸는 중이다. 아래에서 파일을 본다
    }
    if (there && latest && latest !== VERSION && fs.existsSync(SELF)) {
      missing = 0;
      // npm이 패키지들(웹 보기, 그래프 칸)을 푸는 중일 수 있다: 새 서버가 반쯤 쓰인 파일을 읽어 두지 않게, 처음 본 확인에서는 기억만 하고
      // 다음 확인에서도 같은 판이면 옮긴다
      if (seenVersion !== latest) {
        seenVersion = latest;
        say(`muwi web: 디스크의 판이 ${latest}예요. 패키지를 다 풀었는지 다음 확인에서 보고 옮겨요`);
        return;
      }
      return move(latest, began);
    }
    seenVersion = undefined;
    const gone = !filesOk() ? `${ROOT}의 파일이 없어져서 끝나요 (패키지를 지웠거나 옮겼어요). muwi web으로 다시 띄워요`
      : !there ? `페이지가 부르는 ${muwi}가 없어져서 끝나요 (setup --remove를 했어요). 다시 쓰려면 setup 뒤에 muwi web으로 띄워요`
      : null;
    if (!gone) {
      missing = 0;
      return;
    }
    if (++missing >= MISSING_CHECKS) leave(gone);
  };
  /** 옮기기를 시작하지도 못한 마지막 까닭 (같은 까닭을 확인마다 적지 않게) */
  let moveError: string | undefined;
  /** 디스크의 판(latest)으로 옮긴다. 그만뒀거나 다음에 해 볼 때가 아니면 하지 않는다 */
  const move = async (latest: string, began: number) => {
    const before = tried.get(latest);
    if (before && (before.count >= UPGRADE_TRIES || Date.now() < before.next)) return;
    busy = true;
    try {
      const count = (before?.count ?? 0) + 1;
      /** 새 판이 뜨지 않았다: 몇 번째인지 세고 다음에 해 볼 때를 정한다. 이 확인을 시작한 때부터 센다 (뜨기를 기다린 시간 때문에 다음 확인 하나를 건너뛰지 않게) */
      const failed = (why?: string) => {
        tried.set(latest, { count, next: began + 60_000 * 2 ** count - 5_000 });
        const because = why ? ` (${why})` : '';
        say(
          count >= UPGRADE_TRIES
            ? `muwi web: ${latest} 판의 서버가 ${count}번 뜨지 않아서 그만 옮겨요${because}. ${VERSION} 판이 계속 들어요 (${logFile(dir)}를 봐요. muwi web을 치면 그 판이 뜨는지 보고 바꿔 띄워요)`
            : `muwi web: ${latest} 판의 서버가 뜨지 않아서${because} ${VERSION} 판이 계속 들어요. ${2 ** count}분 뒤에 다시 해 봐요`,
        );
      };
      // 듣기를 닫기 전에 새 판이 뜨는지 본다 (npm이 아직 파일을 바꾸는 중, 새 판이 더 높은 Node를 바란다 등). 뜨지 않으면 듣기를 끊지 않는다:
      // 열어 둔 페이지가 그동안 서버 없이 남지 않고, 그사이 다른 프로그램이 포트를 잡아 주소가 바뀌지 않게.
      // 잠금 밖에서 본다: 뜨는지 보기는 .web.json도 포트도 건드리지 않고 30초까지 걸린다 (그동안 muwi web과 setup --remove가 기다리지 않게).
      // 그사이 바뀐 것(다른 서버가 떴다, 끝나라고 적혔다)은 잠금 안에서 다시 본다. 이 서버가 적혀 있지 않으면 보지 않는다 (잠금 안에서 끝난다)
      const text = stateText(dir);
      const probed = text !== undefined && parseState(text)?.pid === process.pid;
      if (probed) {
        const why = await probeServer(dir, process.env, SELF);
        if (why) {
          failed(why);
          return;
        }
      }
      // muwi web이 서버를 띄우거나 끄는 중이면 이번에는 넘어간다. 끝날 때는 잠금을 푼 뒤에 끝난다
      /** 옮겨 뜬 새 서버의 포트 (넘겨준 포트를 그사이 다른 프로그램이 잡았으면 다르다) */
      let movedPort: number | undefined;
      const next = await locked(dir, async (): Promise<'up' | 'quit' | 'stay'> => {
        const text = stateText(dir);
        // 읽지 못했으면 다음 확인에서 다시 한다
        if (text === undefined) return 'stay';
        if (parseState(text)?.pid !== process.pid) return 'quit';
        // 잠금 밖에서 뜨는지 보지 못했다 (그때는 .web.json을 읽지 못했다): 다음 확인에서 본다
        if (!probed) return 'stay';
        const port = now.port;
        await new Promise<void>(resolve => {
          now.server.once('close', () => resolve());
          now.server.closeAll();
        });
        // 무엇이 던져져도(기록 파일을 열지 못함, spawn 실패) 이 서버가 다시 듣는다. 기록은 넘기지 않는다 (이 서버는 지금 기록 파일에 계속 쓴다)
        let child: ChildProcess | undefined;
        try {
          child = spawnServer(dir, process.env, undefined, port, SELF, false);
          // 뜨는 것을 본 판이라 보통 곧 뜬다. 느린 첫 실행도 probe처럼 30초까지 기다린다 (끝나 버리면 바로 돌아온다)
          const up = await waitUp(dir, child, 30_000);
          if (up) {
            movedPort = up.port;
            return 'up';
          }
        } catch (e) {
          say(`muwi web: ${latest} 판의 서버를 띄우지 못했어요 (${(e as Error)?.message ?? e})`);
        }
        // 뜨는 것을 봤는데도 새 판의 서버가 뜨지 못했다 (띄우지도 못했으면 그 까닭을 적는다: 프로세스·파일 한도). 이 서버가 같은 포트로 다시 듣는다.
        // 아직 돌고 있을 때만 끈다 (stopChild)
        const why = child ? await spawnFailure(child) : undefined;
        if (child) stopChild(child);
        failed(why);
        now = await listenAgain(port);
        if (now.port !== port) say(`muwi web: ${port}번 포트로 다시 듣지 못해서 ${now.port}번 포트로 다시 들어요. 열어 둔 페이지의 주소가 바뀌었어요 (muwi web --status로 봐요)`);
        return 'stay';
      }, 0);
      moveError = undefined;
      if (next === 'up') {
        say(`muwi web: ${VERSION} 판에서 ${latest} 판으로 옮겼어요 (포트 ${movedPort ?? now.port})`);
        process.exit(0);
      }
      if (next === 'quit') quit();
    } catch (e) {
      if (e instanceof Busy) return;
      const why = String((e as Error)?.message ?? e);
      // 듣기를 닫기 전에 났다 (잠금 파일을 만들지 못했다: 읽기 전용 폴더, 디스크가 꽉 찼다). 이 서버가 계속 듣고 다음 확인에서 다시 해 본다.
      // 같은 까닭은 한 번만 적는다
      if (now.server.listening) {
        if (why !== moveError) say(`muwi web: ${latest} 판으로 옮기지 못했어요 (${why}). ${VERSION} 판이 계속 듣고 다음 확인에서 다시 해 봐요`);
        moveError = why;
        return;
      }
      // 다시 듣지 못했다 (아래 listenAgain이 몇 번 해 봤다). 듣는 서버가 없으니 끝난다. muwi web이 새로 띄운다
      say(`muwi web: 다시 듣지 못해서 끝나요 (${why}). muwi web으로 다시 띄워요`);
      process.exit(1);
    } finally {
      busy = false;
    }
  };
  /**
   * 새 판으로 옮기지 못한 뒤 이 서버가 다시 듣는다. 같은 포트(다른 프로그램이 잡았으면 빈 포트)로 해 보고,
   * 그래도 던지면(포트 말고 다른 까닭) 조금 기다렸다 빈 포트로 두 번 더 해 본다
   */
  const listenAgain = async (port: number) => {
    for (let i = 0; ; i++) {
      try {
        return await start(i ? [0] : [port], false, port);
      } catch (e) {
        if (i >= 2) throw e;
        say(`muwi web: 다시 듣지 못했어요 (${(e as Error)?.message ?? e}). ${i + 1}초 뒤에 빈 포트로 다시 해 봐요`);
        await new Promise(resolve => setTimeout(resolve, 1000 * (i + 1)));
      }
    }
  };
  setInterval(() => void check(), every).unref();
  // 위 setInterval은 unref라서, 서버가 듣는 동안 살아 있게 한다
  now.server.ref();
}

if (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(SELF)) {
  const probe = process.argv[2] === '--probe';
  const dir = process.argv[probe ? 3 : 2];
  if (!dir) {
    console.error('사용법: server [--probe] <기록 폴더>');
    process.exit(2);
  }
  await main(path.resolve(dir), probe);
}
