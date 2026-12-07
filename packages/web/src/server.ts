// 웹 보기의 서버: 그래프 칸(@muwi/graph의 main.js)을 브라우저에서 돌린다. Orca 패널의 워커가 하던 일을 HTTP로 한다.
//   이 컴퓨터(127.0.0.1)에서만 받는다. 주소에 붙은 토큰이 맞아야 페이지와 기록을 주고 muwi를 실행한다 (다른 웹사이트가 몰래 부르지 못하게).
//   페이지가 실행해 달라는 것은 muwi 명령(~/.local/bin/muwi)뿐이다. 기록 폴더가 바뀌면 페이지에 알린다 (Server-Sent Events).
//   muwi web이 뒤에서 띄운다: node server.ts <기록 폴더>. 토큰과 포트는 <기록 폴더>/.web.json에서 읽고(사람이 고른 포트는 MUWI_WEB_PORT),
//   듣기 시작하면 주소·토큰·pid·판을 그 파일에 적는다.
import { type ChildProcess, execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TOOLS } from '@muwi/core/connectors/tools';
import { olderThan } from '@muwi/core/setup';
import { forDom } from '@muwi/graph/dom/imports.js';

const WIN = process.platform === 'win32';
const PACKAGE_JSON = path.resolve(import.meta.dirname, '..', 'package.json');
const readVersion = (): string => JSON.parse(fs.readFileSync(PACKAGE_JSON, 'utf8')).version;
/** 이 서버의 판. 페이지와 muwi web이 같은 판의 서버인지 볼 때 쓴다 */
export const VERSION: string = readVersion();
/** 처음 쓰는 포트. 다른 프로그램이 쓰고 있으면 비어 있는 아무 포트로 듣고 그 포트를 기억한다 */
export const DEFAULT_PORT = 7387;
/** 이 파일. muwi web과 새 판으로 다시 뜰 때 이것을 띄운다 (npm으로 받은 사본은 .js, 저장소에서는 .ts) */
const SELF = fileURLToPath(import.meta.url);

/** 페이지 입구 (index.html, boot.js, herdr.js) */
const APP = path.resolve(import.meta.dirname, '..', 'app');
/** 그래프 칸 (main.js와 계산 모듈, 아이콘) */
const UI = path.dirname(fileURLToPath(import.meta.resolve('@muwi/graph/ui/main.js')));
/** HTML 위에서 그래프 칸을 돌리는 GPUI 흉내 */
const DOM = path.dirname(fileURLToPath(import.meta.resolve('@muwi/graph/dom/gpui.js')));

/**
 * .web.json. port: 지금(또는 마지막으로) 듣는 포트. preferredPort: 듣고 싶었는데 그때 쓰이고 있던 포트 (다음에 먼저 해 본다).
 * pid·version: 지금 떠 있는 서버 (pid가 없으면 떠 있는 서버가 없거나 끝나는 중)
 */
export type WebState = { port: number; token: string; preferredPort?: number; pid?: number; version?: string; startedAt?: string };

export const stateFile = (dir: string) => path.join(dir, '.web.json');
export const logFile = (dir: string) => path.join(dir, '.web.log');

export function readState(dir: string): WebState | null {
  try {
    const s = JSON.parse(fs.readFileSync(stateFile(dir), 'utf8'));
    if (typeof s?.port !== 'number' || typeof s?.token !== 'string' || !s.token) return null;
    if (s.preferredPort !== undefined && typeof s.preferredPort !== 'number') delete s.preferredPort;
    return s;
  } catch {
    return null;
  }
}

/** 토큰이 들어 있으므로 나만 읽게 적는다 */
export function writeState(dir: string, s: WebState) {
  fs.mkdirSync(dir, { recursive: true });
  const file = stateFile(dir);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(s, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export const newToken = () => crypto.randomBytes(24).toString('hex');

/** 그래프 칸이 부르는 muwi 명령. 웹 보기는 이것만 실행한다 (주소의 토큰이 새도 훅을 넣거나 세션을 띄우는 명령은 부르지 못하게) */
export const PAGE_COMMANDS: ReadonlySet<string> = new Set(['board', 'title', 'archive', 'unarchive', 'delete', 'restore', 'viewed']);

export const muwiPath = (home: string, win: boolean = WIN) => (win ? path.win32.join(home, '.local', 'bin', 'muwi.cmd') : path.posix.join(home, '.local', 'bin', 'muwi'));
const comspecOf = () => process.env.ComSpec || path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe');

type Place = { home?: string; win?: boolean; comspec?: string };

/**
 * 페이지가 실행해 달라는 것이 그래프 칸이 부르는 muwi 명령(PAGE_COMMANDS)이면 muwi에 줄 인자, 아니면 null.
 * 그래프 칸은 ~/.local/bin/muwi를 부른다. Windows는 cmd.exe /d /c muwi.cmd …로 오고, muwi.cmd를 바로 주어도 받는다.
 * Windows에서는 cmd가 명령으로 읽을 글자(& | < > ^ % ! " 줄바꿈)가 든 인자는 받지 않는다 (muwiCall이 cmd를 거쳐 실행한다)
 */
export function muwiArgs(command: string, args: string[], o: Place = {}): string[] | null {
  const home = o.home ?? os.homedir();
  const win = o.win ?? WIN;
  const muwi = muwiPath(home, win);
  let rest: string[] | null = null;
  if (command === muwi) rest = args;
  else if (win) {
    const comspec = o.comspec ?? comspecOf();
    const cmd = /^cmd(\.exe)?$/i.test(command) || command.toLowerCase() === comspec.toLowerCase();
    if (cmd && args[0]?.toLowerCase() === '/d' && args[1]?.toLowerCase() === '/c' && args[2] === muwi) rest = args.slice(3);
  }
  if (!rest || !PAGE_COMMANDS.has(rest[0])) return null;
  if (win && rest.some(a => /[&|<>^%!"\r\n]/.test(a))) return null;
  return rest;
}

export type Call = { program: string; args: string[]; verbatim: boolean };

/**
 * muwi에 줄 인자를 실제로 실행할 것으로. Windows의 muwi.cmd는 셸 없이 띄울 수 없다 (Node가 spawn EINVAL로 막는다).
 * 그래서 cmd.exe /d /s /c "<줄>"로 띄우고 줄은 직접 만든다 (windowsVerbatimArguments): /s는 바깥 따옴표 한 쌍만 벗기므로
 * 빈칸이 든 경로(C:\Users\John Doe)와 인자("New title")가 그대로 간다. 따옴표가 든 인자는 muwiArgs가 받지 않는다
 */
export function muwiCall(args: string[], o: Place = {}): Call {
  const home = o.home ?? os.homedir();
  const win = o.win ?? WIN;
  const muwi = muwiPath(home, win);
  if (!win) return { program: muwi, args, verbatim: false };
  const word = (a: string) => (a && !/\s/.test(a) ? a : `"${a}"`);
  return { program: o.comspec ?? comspecOf(), args: ['/d', '/s', '/c', `"${[muwi, ...args].map(word).join(' ')}"`], verbatim: true };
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

function run(c: Call, o: RunOptions): Promise<Ran> {
  return new Promise(resolve => {
    try {
      execFile(c.program, c.args, { timeout: o.timeout, cwd: o.cwd, maxBuffer: 16 * 1024 * 1024, windowsHide: true, windowsVerbatimArguments: c.verbatim, encoding: 'utf8' }, (err, stdout, stderr) => {
        if (!err) return resolve({ code: 0, stdout, stderr });
        const code = typeof (err as { code?: unknown }).code === 'number' ? ((err as { code: number }).code) : 1;
        resolve({ code, stdout: stdout ?? '', stderr: stderr || err.message });
      });
    } catch (e) {
      // 띄우지도 못했다 (Node가 바로 던지는 것: 셸 없이 .cmd를 띄우려 했거나 인자가 잘못됐다). 페이지에는 같은 모양으로 알린다
      resolve({ code: 1, stdout: '', stderr: String((e as Error)?.message ?? e) });
    }
  });
}

const isDir = (p: string) => {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
};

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
const CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'";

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
};

/** 웹 보기 서버를 만든다. 듣기는 부른 쪽이 한다 (listen) */
export function createServer(o: ServeOptions): http.Server & { closeAll(): void } {
  const home = o.home ?? os.homedir();
  const exec = o.exec ?? ((args: string[], r: RunOptions) => run(muwiCall(args, { home }), r));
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
  const local = (host: string | undefined) => {
    const port = (server.address() as AddressInfo | null)?.port;
    return Boolean(host && port) && [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`].includes(host!.toLowerCase());
  };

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
      return send(res, 200, TYPES['.html'], fs.readFileSync(path.join(APP, 'index.html')), { 'content-security-policy': CSP });
    }

    if (url.pathname.startsWith('/api/')) {
      // 토큰은 머리글로 받는다. 주소(?t=)로는 알림에만 받는다 (EventSource는 머리글을 보내지 못한다)
      const given = req.headers['x-muwi-token'] ?? (url.pathname === '/api/events' ? url.searchParams.get('t') : null);
      if (!tokenOk(given)) return json(res, 403, { error: 'This page needs the address that muwi web printed.' });
      // 페이지와 muwi web이 서버의 판과 pid를 본다
      if (url.pathname === '/api/hello') {
        return json(res, 200, { home, platform: WIN ? 'windows' : process.platform === 'darwin' ? 'macos' : 'linux', version: VERSION, pid: process.pid });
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
        if (!muwi) return json(res, 403, { error: `the task graph only runs ${muwiPath(home, WIN)} ${[...PAGE_COMMANDS].join('|')}` });
        const timeout = Math.min(Math.max(Number(input?.timeout) || 30_000, 1000), 600_000);
        const cwd = typeof input?.cwd === 'string' && input.cwd && isDir(input.cwd) ? input.cwd : undefined;
        const wanted = withTerminals(muwi);
        let r = await exec(wanted, { timeout, cwd });
        // 옛 판의 muwi는 --terminals를 모른다 (함께 깐 패키지의 판이 어긋났을 때). 빼고 다시 읽는다
        if (wanted !== muwi && r.code === 2 && r.stderr.includes('--terminals')) r = await exec(muwi, { timeout, cwd });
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
    if (!/^[\w.-]+$/.test(name) || name.startsWith('.') || name === 'index.html') return send(res, 404, 'text/plain; charset=utf-8', 'not found');
    const ext = path.extname(name);
    const type = TYPES[ext];
    const file = [path.join(APP, name), name === 'gpui.js' ? path.join(DOM, name) : null, path.join(UI, name)].find(f => f && fs.existsSync(f));
    if (!file || !type || name.endsWith('.d.ts')) return send(res, 404, 'text/plain; charset=utf-8', 'not found');
    // 그래프 칸의 모듈은 Herdr 앱의 모듈 이름을 부른다. 같은 폴더의 흉내로 바꿔 준다
    if (ext === '.js' && file.startsWith(UI)) return send(res, 200, type, forDom(fs.readFileSync(file, 'utf8')));
    return send(res, 200, type, fs.readFileSync(file));
  }

  // 기록 폴더 감시. 한꺼번에 바뀌는 것(여러 파일)은 모아서 한 번 알린다. 이 서버가 쓰는 파일(.web.*)은 뺀다
  let timer: NodeJS.Timeout | null = null;
  let batch = new Set<string>();
  let watcher: fs.FSWatcher | null = null;
  try {
    fs.mkdirSync(o.dir, { recursive: true });
    watcher = fs.watch(o.dir, { recursive: true }, (_type, file) => {
      if (!file || String(file).startsWith('.web.')) return;
      batch.add(path.join(o.dir, String(file)));
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        const paths = [...batch];
        batch = new Set();
        for (const c of clients) c.write(`event: changed\ndata: ${JSON.stringify(paths)}\n\n`);
      }, 150);
    });
    // 감시가 멈춰도(감시하던 폴더가 지워짐, 감시 한도) 서버는 돈다. 페이지는 15초마다 다시 읽는다
    watcher.on('error', e => console.error(`watch ${o.dir}: ${e?.message ?? e}`));
  } catch (e) {
    console.error(`watch ${o.dir}: ${(e as Error)?.message ?? e}`);
  }
  // 연결이 끊긴 것을 알아채게 가끔 보낸다
  const alive = setInterval(() => {
    for (const c of clients) c.write(': ping\n\n');
  }, 25_000);
  alive.unref();

  server.closeAll = () => {
    clearInterval(alive);
    if (timer) clearTimeout(timer);
    watcher?.close();
    for (const c of clients) c.end();
    clients.clear();
    server.close();
    server.closeAllConnections();
  };
  return server;
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/** 그 포트에서 이 토큰의 웹 서버(같은 기록 폴더의 서버)가 답하는가. 답하면 그 서버의 판과 pid */
export async function hello(port: number, token: string, ms = 1500): Promise<{ version: string; pid: number } | null> {
  if (!port) return null;
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/hello`, { headers: { 'x-muwi-token': token }, signal: AbortSignal.timeout(ms) });
    if (!r.ok) return null;
    const j = (await r.json()) as { version?: unknown; pid?: unknown };
    return typeof j.version === 'string' && typeof j.pid === 'number' ? { version: j.version, pid: j.pid } : null;
  } catch {
    return null;
  }
}

/** 한 포트에 들어 본다. 쓰이고 있으면 false */
function tryListen(server: http.Server, port: number): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const failed = (e: NodeJS.ErrnoException) => {
      server.off('listening', listening);
      if (e.code === 'EADDRINUSE') resolve(false);
      else reject(e);
    };
    const listening = () => {
      server.off('error', failed);
      resolve(true);
    };
    server.once('error', failed);
    server.once('listening', listening);
    server.listen(port, '127.0.0.1');
  });
}

/**
 * 포트에 듣는다. ports를 앞에서부터 해 본다. 쓰이고 있는 포트에서 이 토큰의 서버가 답하면(끝나는 중인 옛 서버) 몇 초 기다렸다 다시 해 본다.
 * 모두 쓰이고 있으면 비어 있는 아무 포트로 듣는다. strict면 그러지 않고 실패한다 (사람이 고른 포트)
 */
export async function listen(server: http.Server, ports: number[], o: { token?: string; strict?: boolean; wait?: number } = {}): Promise<number> {
  const list = [...new Set(ports.filter(p => Number.isInteger(p) && p >= 0 && p < 65536))];
  for (const port of list) {
    const until = Date.now() + (o.wait ?? 5000);
    for (;;) {
      if (await tryListen(server, port)) return (server.address() as AddressInfo).port;
      if (!o.token || Date.now() >= until || !(await hello(port, o.token, 500))) break;
      await sleep(200);
    }
  }
  if (o.strict) throw new Error(`port ${list.join(', ')} is in use by another program`);
  await tryListen(server, 0);
  return (server.address() as AddressInfo).port;
}

/** 내 것만 남기는 muwi 변수 (기록 폴더, 업데이트 확인, 명령 시간). 나머지 MUWI_*는 세션·터미널·명령 하나에 딸린 것이다 */
const KEEP_MUWI = new Set(['MUWI_UPDATE_REGISTRY', 'MUWI_NO_UPDATE_CHECK', 'MUWI_SHELL_TIMEOUT']);
const TOOL_HOMES = new Set(TOOLS.map(t => t.home.env).filter((v): v is string => Boolean(v)));

/**
 * 서버를 띄울 환경. 처음 muwi web을 친 터미널과 세션에 딸린 것(muwi의 세션·작업·노드, AI 도구의 세션, Herdr·Orca의 칸)은 뺀다:
 * 서버는 계속 돌고, 페이지가 부르는 muwi가 그 세션이나 칸의 것으로 읽으면 안 된다. 기록 폴더는 서버가 보는 폴더로 정해 준다
 */
export function serverEnv(env: NodeJS.ProcessEnv, dir: string): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    if (k.startsWith('MUWI_') && !KEEP_MUWI.has(k)) continue;
    if (k.startsWith('HERDR_') || k.startsWith('ORCA_')) continue;
    if (!TOOL_HOMES.has(k) && TOOLS.some(t => t.sessionEnv === k || t.env?.some(e => (e.endsWith('_') ? k.startsWith(e) : k === e)))) continue;
    out[k] = v;
  }
  out.MUWI_DIR = dir;
  return out;
}

/**
 * 서버를 뒤에서 띄운다. 홈 폴더에서 띄운다 (처음 muwi web을 친 폴더를 계속 잡고 있지 않게: 지우거나 옮길 수 있게).
 * port를 주면 그 포트로만 듣는다 (사람이 고른 포트, 0은 아무 포트)
 */
export function spawnServer(dir: string, env: NodeJS.ProcessEnv, port?: number): ChildProcess {
  fs.mkdirSync(dir, { recursive: true });
  const log = fs.openSync(logFile(dir), 'a');
  try {
    const child = spawn(process.execPath, [SELF, dir], {
      detached: true,
      stdio: ['ignore', log, log],
      cwd: os.homedir(),
      env: { ...serverEnv(env, dir), ...(port === undefined ? {} : { MUWI_WEB_PORT: String(port) }) },
      windowsHide: true,
    });
    child.on('error', () => {});
    child.unref();
    return child;
  } finally {
    fs.closeSync(log);
  }
}

/** 띄운 서버가 듣기 시작해 .web.json에 자기를 적고 그 포트에서 답할 때까지 기다린다. 뜨면 그 상태, 끝나거나 시간이 지나면 null */
export async function waitUp(dir: string, child: ChildProcess, ms = 10_000): Promise<WebState | null> {
  for (const until = Date.now() + ms; Date.now() < until; ) {
    await sleep(100);
    const s = readState(dir);
    if (s?.pid === child.pid && (await hello(s.port, s.token))?.pid === child.pid) return s;
    if (child.exitCode !== null || child.signalCode !== null) return null;
  }
  return null;
}

/**
 * muwi web이 띄운 서버로 돈다: 듣고, 주소를 적고, 끝날 때까지 기다린다.
 * 60초마다 본다: .web.json의 pid가 내가 아니면(다른 서버가 떴거나 setup --remove) 끝난다. 이 패키지가 새 판으로 바뀌었으면(npm이 파일을 바꿨다)
 * 새 판의 서버를 띄우고, 그 서버가 같은 주소에서 답하면 끝난다 (열어 둔 페이지가 그대로 이어진다). 뜨지 못하면 이 서버가 다시 듣는다
 */
async function main(dir: string) {
  const saved = readState(dir);
  const token = saved?.token ?? newToken();
  // 사람이 고른 포트. 0은 비어 있는 아무 포트 (시험과 패키지 확인에서 쓴다). 읽고 나면 환경에서 지운다 (새 판으로 다시 뜰 때 넘기지 않게)
  const given = process.env.MUWI_WEB_PORT;
  delete process.env.MUWI_WEB_PORT;
  const chosen = given !== undefined && given !== '' && Number.isInteger(Number(given)) ? Number(given) : undefined;
  // 고른 포트가 없으면: 전에 듣고 싶었던 포트, 마지막으로 들은 포트 순서로 해 본다 (잠깐 비켜 간 포트가 북마크한 포트를 덮지 않게)
  const preferred = chosen ?? saved?.preferredPort ?? saved?.port ?? DEFAULT_PORT;
  const ports = chosen !== undefined ? [chosen] : [preferred, saved?.port ?? preferred];

  const start = async (list: number[], strict: boolean) => {
    const server = createServer({ dir, token });
    const port = await listen(server, list, { token, strict });
    const want = preferred && preferred !== port ? { preferredPort: preferred } : {};
    writeState(dir, { port, token, ...want, pid: process.pid, version: VERSION, startedAt: new Date().toISOString() });
    return { server, port };
  };
  let now: { server: http.Server & { closeAll(): void }; port: number };
  try {
    now = await start(ports, chosen !== undefined && chosen !== 0);
  } catch (e) {
    console.error(`muwi web: ${(e as Error)?.message ?? e}`);
    process.exit(1);
  }
  const quit = () => {
    now.server.closeAll();
    process.exit(0);
  };
  process.on('SIGTERM', quit);
  process.on('SIGINT', quit);

  let busy = false;
  const check = async () => {
    if (busy) return;
    if (readState(dir)?.pid !== process.pid) return quit();
    let latest: string;
    try {
      latest = readVersion();
    } catch {
      return; // 옮기는 중이거나 지워졌다. 다음에 다시 본다
    }
    // 더 새 판으로 바뀌었을 때만 (되돌린 낮은 판으로 바꾸지 않는다)
    if (!olderThan(VERSION, latest)) return;
    busy = true;
    try {
      const port = now.port;
      await new Promise<void>(resolve => {
        now.server.once('close', () => resolve());
        now.server.closeAll();
      });
      const child = spawnServer(dir, process.env, undefined);
      if (await waitUp(dir, child)) process.exit(0);
      // 새 판의 서버가 뜨지 못했다 (npm이 아직 파일을 바꾸는 중, 지운 Node 등). 이 서버가 같은 포트로 다시 듣고, 다음에 다시 해 본다
      try {
        if (child.pid) process.kill(child.pid, 'SIGTERM');
      } catch {
        // 이미 끝났다
      }
      console.error(`muwi web: ${latest} 판의 서버가 뜨지 않아서 ${VERSION} 판이 계속 들어요`);
      now = await start([port], false);
    } catch (e) {
      console.error(`muwi web: ${(e as Error)?.message ?? e}`);
      process.exit(1);
    } finally {
      busy = false;
    }
  };
  setInterval(() => void check(), 60_000).unref();
  // 위 setInterval은 unref라서, 서버가 듣는 동안 살아 있게 한다
  now.server.ref();
}

if (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(SELF)) {
  const dir = process.argv[2];
  if (!dir) {
    console.error('usage: server <records folder>');
    process.exit(2);
  }
  await main(path.resolve(dir));
}
