// 웹 보기의 서버: 그래프 칸(@muwi/graph의 main.js)을 브라우저에서 돌린다. Orca 패널의 워커가 하던 일을 HTTP로 한다.
//   이 컴퓨터(127.0.0.1)에서만 받는다. 주소에 붙은 토큰이 맞아야 페이지와 기록을 주고 muwi를 실행한다 (다른 웹사이트가 몰래 부르지 못하게).
//   페이지가 실행해 달라는 것은 muwi 명령(~/.local/bin/muwi)뿐이다. 기록 폴더가 바뀌면 페이지에 알린다 (Server-Sent Events).
//   muwi web이 뒤에서 띄운다: node server.ts <기록 폴더>. 포트와 토큰은 환경(MUWI_WEB_PORT, MUWI_WEB_TOKEN)으로 받고,
//   듣기 시작하면 주소·토큰·pid·판을 <기록 폴더>/.web.json에 적는다.
import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { forDom } from '@muwi/graph/dom/imports.js';

const WIN = process.platform === 'win32';
const PACKAGE_JSON = path.resolve(import.meta.dirname, '..', 'package.json');
const readVersion = (): string => JSON.parse(fs.readFileSync(PACKAGE_JSON, 'utf8')).version;
/** 이 서버의 판. 페이지와 muwi web이 같은 판의 서버인지 볼 때 쓴다 */
export const VERSION: string = readVersion();
/** 처음 쓰는 포트. 쓰이고 있으면 비어 있는 아무 포트로 듣고 그 포트를 기억한다 */
export const DEFAULT_PORT = 7387;

/** 페이지 입구 (index.html, boot.js, herdr.js) */
const APP = path.resolve(import.meta.dirname, '..', 'app');
/** 그래프 칸 (main.js와 계산 모듈, 아이콘) */
const UI = path.dirname(fileURLToPath(import.meta.resolve('@muwi/graph/ui/main.js')));
/** HTML 위에서 그래프 칸을 돌리는 GPUI 흉내 */
const DOM = path.dirname(fileURLToPath(import.meta.resolve('@muwi/graph/dom/gpui.js')));

export type WebState = { port: number; token: string; pid?: number; version?: string; startedAt?: string };

export const stateFile = (dir: string) => path.join(dir, '.web.json');
export const logFile = (dir: string) => path.join(dir, '.web.log');

export function readState(dir: string): WebState | null {
  try {
    const s = JSON.parse(fs.readFileSync(stateFile(dir), 'utf8'));
    return typeof s?.port === 'number' && typeof s?.token === 'string' && s.token ? s : null;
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

/**
 * 페이지가 실행해 달라는 것이 muwi 명령이면 실제로 실행할 프로그램, 아니면 null (Orca 패널의 워커와 같은 규칙).
 * 그래프 칸은 ~/.local/bin/muwi를 부른다. Windows는 cmd.exe /d /c muwi.cmd …로 온다. 그때 cmd.exe는 시스템의 것을 쓰고,
 * cmd가 명령으로 읽을 글자(& | < > ^ % ! " 줄바꿈)가 든 인자는 받지 않는다
 */
export function muwiProgram(command: string, args: string[], o: { home?: string; win?: boolean; comspec?: string } = {}): string | null {
  const home = o.home ?? os.homedir();
  const win = o.win ?? WIN;
  const muwi = win ? path.win32.join(home, '.local', 'bin', 'muwi.cmd') : path.posix.join(home, '.local', 'bin', 'muwi');
  if (command === muwi) return command;
  if (!win) return null;
  const comspec = o.comspec ?? (process.env.ComSpec || path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe'));
  const cmd = /^cmd(\.exe)?$/i.test(command) || command.toLowerCase() === comspec.toLowerCase();
  if (!cmd || args[0] !== '/d' || args[1] !== '/c' || args[2] !== muwi) return null;
  if (args.slice(3).some(a => /[&|<>^%!"\r\n]/.test(a))) return null;
  return comspec;
}

/**
 * muwi board를 읽을 때는 --terminals를 붙인다: 웹 보기는 자기 터미널이 없어서, 연결이 하나여도 그래프에 나오는 터미널이 살아 있는지 받아야 한다
 * (그래야 닫힌 세션을 닫힌 것으로 그린다). 명령 이름은 muwi 바로 뒤에 온다 (Windows는 cmd.exe /d /c muwi.cmd 뒤)
 */
export function withTerminals(program: string, args: string[]): string[] {
  const at = path.win32.basename(program).toLowerCase().startsWith('cmd') ? 3 : 0;
  return args[at] === 'board' && !args.includes('--terminals') && !args.includes('--here') ? [...args, '--terminals'] : args;
}

type Ran = { code: number; stdout: string; stderr: string };

function run(program: string, args: string[], o: { timeout: number; cwd?: string }): Promise<Ran> {
  return new Promise(resolve => {
    execFile(program, args, { timeout: o.timeout, cwd: o.cwd, maxBuffer: 16 * 1024 * 1024, windowsHide: true, encoding: 'utf8' }, (err, stdout, stderr) => {
      if (!err) return resolve({ code: 0, stdout, stderr });
      const code = typeof (err as { code?: unknown }).code === 'number' ? ((err as { code: number }).code) : 1;
      resolve({ code, stdout: stdout ?? '', stderr: stderr || err.message });
    });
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
  /** 페이지가 muwi를 부르면 이것으로 실행한다 (시험에서 바꾼다) */
  exec?: (program: string, args: string[], o: { timeout: number; cwd?: string }) => Promise<Ran>;
};

/** 웹 보기 서버를 만든다. 듣기는 부른 쪽이 한다 (listen) */
export function createServer(o: ServeOptions): http.Server & { closeAll(): void } {
  const home = o.home ?? os.homedir();
  const exec = o.exec ?? run;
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

    // muwi web이 서버가 떠 있는지와 판을 본다. 기록은 주지 않으므로 토큰 없이 답한다
    if (url.pathname === '/api/ping') return json(res, 200, { ok: true, version: VERSION, pid: process.pid });

    if (url.pathname === '/') {
      if (!tokenOk(url.searchParams.get('t'))) return send(res, 403, 'text/html; charset=utf-8', FORBIDDEN_PAGE);
      return send(res, 200, TYPES['.html'], fs.readFileSync(path.join(APP, 'index.html')), { 'content-security-policy': CSP });
    }

    if (url.pathname.startsWith('/api/')) {
      if (!tokenOk(req.headers['x-muwi-token'] ?? url.searchParams.get('t'))) return json(res, 403, { error: 'This page needs the address that muwi web printed.' });
      if (url.pathname === '/api/hello') {
        return json(res, 200, { home, platform: WIN ? 'windows' : process.platform === 'darwin' ? 'macos' : 'linux', version: VERSION });
      }
      if (url.pathname === '/api/exec' && req.method === 'POST') {
        const input = await body(req);
        const command = String(input?.command ?? '');
        const args: string[] = Array.isArray(input?.args) ? input.args.map(String) : [];
        const program = muwiProgram(command, args, { home });
        if (!program) return json(res, 403, { error: `only ${path.join(home, '.local', 'bin', 'muwi')} runs from the task graph` });
        const timeout = Math.min(Math.max(Number(input?.timeout) || 30_000, 1000), 600_000);
        const cwd = typeof input?.cwd === 'string' && input.cwd && fs.existsSync(input.cwd) ? input.cwd : undefined;
        const wanted = withTerminals(command, args);
        let r = await exec(program, wanted, { timeout, cwd });
        // 옛 판의 muwi는 --terminals를 모른다 (함께 깐 패키지의 판이 어긋났을 때). 빼고 다시 읽는다
        if (wanted !== args && r.code === 2 && r.stderr.includes('--terminals')) r = await exec(program, args, { timeout, cwd });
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

    // 정적 파일: 페이지 입구, GPUI 흉내, 그래프 칸. 한 폴더처럼 이름만으로 찾는다
    const name = decodeURIComponent(url.pathname.slice(1));
    if (!/^[\w.-]+$/.test(name) || name.startsWith('.')) return send(res, 404, 'text/plain; charset=utf-8', 'not found');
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

/** 포트에 듣는다. 쓰이고 있으면 비어 있는 포트로 */
export function listen(server: http.Server, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const done = () => resolve((server.address() as AddressInfo).port);
    server.once('error', (e: NodeJS.ErrnoException) => {
      if (e.code !== 'EADDRINUSE' || port === 0) return reject(e);
      server.once('error', reject);
      server.listen(0, '127.0.0.1', done);
    });
    server.listen(port, '127.0.0.1', done);
  });
}

/**
 * muwi web이 띄운 서버로 돈다: 듣고, 주소를 적고, 끝날 때까지 기다린다.
 * 60초마다 본다: .web.json의 pid가 내가 아니면(다른 서버가 떴다) 끝난다. 이 패키지가 새 판으로 바뀌었으면(npm이 파일을 바꿨다)
 * 같은 포트와 토큰으로 새 서버를 띄우고 끝난다 (열어 둔 페이지가 그대로 이어진다)
 */
async function main(dir: string) {
  const token = process.env.MUWI_WEB_TOKEN || readState(dir)?.token || newToken();
  // 포트 0은 비어 있는 아무 포트 (시험에서 쓴다)
  const given = process.env.MUWI_WEB_PORT;
  const want = given !== undefined && given !== '' && Number.isInteger(Number(given)) ? Number(given) : (readState(dir)?.port ?? DEFAULT_PORT);
  const server = createServer({ dir, token });
  const port = await listen(server, want);
  writeState(dir, { port, token, pid: process.pid, version: VERSION, startedAt: new Date().toISOString() });
  const quit = () => {
    server.closeAll();
    process.exit(0);
  };
  process.on('SIGTERM', quit);
  process.on('SIGINT', quit);
  setInterval(() => {
    if (readState(dir)?.pid !== process.pid) return quit();
    let now: string | null = null;
    try {
      now = readVersion();
    } catch {
      return; // 옮기는 중이거나 지워졌다. 다음에 다시 본다
    }
    if (now === VERSION) return;
    server.closeAll();
    server.once('close', () => {
      const child = spawn(process.execPath, [fileURLToPath(import.meta.url), dir], {
        detached: true,
        stdio: ['ignore', fs.openSync(logFile(dir), 'a'), fs.openSync(logFile(dir), 'a')],
        env: { ...process.env, MUWI_WEB_PORT: String(port), MUWI_WEB_TOKEN: token },
        windowsHide: true,
      });
      child.unref();
      process.exit(0);
    });
  }, 60_000).unref();
  // 위 setInterval은 unref라서, 서버가 듣는 동안 살아 있게 한다
  server.ref();
}

const self = fileURLToPath(import.meta.url);
if (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(self)) {
  const dir = process.argv[2];
  if (!dir) {
    console.error('usage: server <records folder>');
    process.exit(2);
  }
  await main(path.resolve(dir));
}
