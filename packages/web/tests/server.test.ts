// 웹 보기 서버: 이 컴퓨터의 이름으로 부른 것만 받고, 토큰이 맞아야 페이지·기록·muwi 실행을 준다. muwi 말고는 실행하지 않는다.
// 그래프 칸의 모듈은 Herdr 앱의 모듈 이름을 흉내로 바꿔 내놓고, 기록 폴더가 바뀌면 페이지에 알린다. muwi web은 서버를 뒤에서 띄우고 끈다.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import net from 'node:net';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { Busy, KEEP_PORT, PROBE_MARK, ROOT, SELF, VERSION, chosenPort, inlineHashes, localHost, createServer, graphReads, hello, listen, locked, muwiArgs, muwiCall, muwiPath, portUse, probeServer, readState, readsStamp, serverEnv, spawnFailure, spawnServer, trimLog, waitUp, watchRecords, withTerminals, writeState } from '../src/server.ts';
import { cmdWeb, ensureServer, lastLog, movedText, releaseServer, running, serverIn, stopServer, waitLock } from '../src/web.ts';
import { alive, canWrite, grabLock, lockFile, stateFile, stateText } from '../src/state.ts';
import webView from '../src/view.ts';

const tmp = (name: string) => fs.mkdtempSync(path.join(os.tmpdir(), `muwi-web-${name}-`));
// 시험이 띄운 서버가 이 컴퓨터의 ~/.local/bin/muwi를 보지 않게 홈을 시험 폴더로 둔다: 그 명령이 없으면 서버는 스스로 끝난다
// (단언이 깨져 끄지 못한 서버가 계속 남아 진짜 muwi를 부르지 않게). 홈이 필요한 시험은 따로 준다
const REAL_HOME = os.homedir();
const TEST_HOME = tmp('home');
process.env.HOME = TEST_HOME;
process.env.USERPROFILE = TEST_HOME;
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
/**
 * muwi가 stdout에 쓰는 글만 모으는 write. 시험 실행기가 같은 stdout으로 보내는 보고(바이너리)는 그대로 내보낸다:
 * 그것까지 모으면 앞 시험의 결과가 보고에서 빠진다 (실패해도 보이지 않는다)
 */
function textOnly(write: typeof process.stdout.write, keep: (text: string) => void): typeof process.stdout.write {
  return ((chunk: unknown, ...rest: unknown[]) => {
    if (typeof chunk === 'string') {
      keep(chunk);
      return true;
    }
    return (write as (...a: unknown[]) => boolean).call(process.stdout, chunk, ...rest);
  }) as typeof process.stdout.write;
}

/** 될 때까지 기다린다 (몇 초 안에) */
async function until(ok: () => boolean, ms = 4000) {
  for (const end = Date.now() + ms; !ok(); ) {
    if (Date.now() > end) throw new Error('timed out');
    await sleep(50);
  }
}
const TOKEN = 'a'.repeat(48);

/** 서버에 보낸다. Host를 바꿀 수 있게 http로 직접 보낸다 */
function call(port: number, p: string, o: { method?: string; headers?: Record<string, string>; body?: unknown; raw?: string } = {}): Promise<{ status: number; type: string; text: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, method: o.method ?? (o.body === undefined ? 'GET' : 'POST'), headers: { host: `127.0.0.1:${port}`, ...o.headers } }, res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', c => (text += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, type: String(res.headers['content-type'] ?? ''), text }));
    });
    req.on('error', reject);
    if (o.body !== undefined || o.raw !== undefined) {
      req.setHeader('content-type', 'application/json');
      req.write(o.raw ?? JSON.stringify(o.body));
    }
    req.end();
  });
}

async function bench() {
  const dir = tmp('dir');
  const home = tmp('home');
  const ran: string[][] = [];
  let answer = (args: string[]) => ({ code: 0, stdout: JSON.stringify({ args }), stderr: '' });
  const server = createServer({ dir, token: TOKEN, home, exec: async args => (ran.push(args), answer(args)) });
  const port = await listen(server, [0]);
  return { dir, home, ran, port, server, answerWith: (f: typeof answer) => (answer = f) };
}

test('페이지 실행: 그래프 칸이 부르는 muwi 명령만 받는다 (Windows는 cmd.exe /d /c muwi.cmd나 muwi.cmd, cmd가 읽을 글자가 든 인자는 받지 않는다)', () => {
  const posix = { home: '/h', win: false };
  assert.deepEqual(muwiArgs('/h/.local/bin/muwi', ['board'], posix), ['board']);
  assert.deepEqual(muwiArgs('/h/.local/bin/muwi', ['title', 'w', '--', 'a b'], posix), ['title', 'w', '--', 'a b']);
  assert.equal(muwiArgs('/bin/sh', ['-c', 'x'], posix), null);
  assert.equal(muwiArgs('/h/.local/bin/muwi2', ['board'], posix), null);
  // 훅을 넣거나 세션을 띄우는 명령은 받지 않는다 (토큰이 새도)
  for (const cmd of ['setup', 'update', 'run', 'config', 'layout', 'node', 'plan', '']) assert.equal(muwiArgs('/h/.local/bin/muwi', [cmd], posix), null, cmd);
  const win = { home: 'C:\\Users\\John Doe', win: true, comspec: 'C:\\Windows\\System32\\cmd.exe' };
  const cmd = 'C:\\Users\\John Doe\\.local\\bin\\muwi.cmd';
  assert.deepEqual(muwiArgs('cmd.exe', ['/d', '/c', cmd, 'board'], win), ['board']);
  assert.deepEqual(muwiArgs(cmd, ['board'], win), ['board']);
  assert.equal(muwiArgs('cmd.exe', ['/d', '/c', cmd, 'title', 'w', '--', 'x&calc'], win), null);
  assert.equal(muwiArgs('cmd.exe', ['/d', '/c', cmd, 'title', 'w', '--', 'say "hi"'], win), null);
  assert.equal(muwiArgs('cmd.exe', ['/d', '/c', cmd, 'setup'], win), null);
  // 그 글자 때문에만 받지 않은 것인지 따로 볼 수 있다 (페이지에 까닭을 알린다)
  assert.deepEqual(muwiArgs('cmd.exe', ['/d', '/c', cmd, 'title', 'w', '--', 'x&calc'], { ...win, anyChars: true }), ['title', 'w', '--', 'x&calc']);
  assert.equal(muwiArgs('cmd.exe', ['/d', '/c', cmd, 'setup', 'x&y'], { ...win, anyChars: true }), null);
  assert.equal(muwiArgs('cmd.exe', ['/c', 'calc'], win), null);
  // 같은 파일이면 경로 모양이 달라도 받는다 (HOME이 /로 끝난다, Windows의 대소문자)
  assert.deepEqual(muwiArgs('/Users/x//.local/bin/muwi', ['board'], { home: '/Users/x/', win: false }), ['board']);
  assert.deepEqual(muwiArgs('C:\\WINDOWS\\system32\\CMD.EXE', ['/D', '/C', 'c:\\users\\john doe\\.local\\bin\\MUWI.cmd', 'board'], win), ['board']);
  assert.equal(muwiArgs('/Users/x/.local/bin/../bin/muwi2', ['board'], { home: '/Users/x', win: false }), null);
  // POSIX는 muwi를 바로, Windows는 cmd.exe /d /v:off /s /c로 줄을 직접 만들어 띄운다 (빈칸이 든 경로와 인자를 따옴표로 감싼다)
  assert.deepEqual(muwiCall(['board'], posix), { program: '/h/.local/bin/muwi', args: ['board'], verbatim: false });
  assert.deepEqual(muwiCall(['title', 'w', '--', 'New title'], win), {
    program: win.comspec,
    args: ['/d', '/v:off', '/s', '/c', '""%MUWI_WEB_WRAPPER%" title w -- "New title""'],
    verbatim: true,
    env: { MUWI_WEB_WRAPPER: 'C:\\Users\\John Doe\\.local\\bin\\muwi.cmd' },
  });
  // muwi의 경로는 줄에 쓰지 않고 환경 변수로 넘겨 따옴표 안에서 펼친다: 사용자 폴더 이름에 cmd가 읽는 글자(&, ^, 괄호)나 %이름%이 있을 수 있다.
  // cmd는 %를 한 번만 펼쳐서 펼친 값 안의 %PATH%는 그대로 간다
  const odd = muwiCall(['board'], { ...win, home: 'C:\\Users\\a%PATH%b&c' });
  assert.equal(odd.args.at(-1), '""%MUWI_WEB_WRAPPER%" board"');
  assert.equal(odd.env?.MUWI_WEB_WRAPPER, 'C:\\Users\\a%PATH%b&c\\.local\\bin\\muwi.cmd');
  assert.ok(!odd.args.join(' ').includes('a%PATH%b'));
  // 따옴표로 감싼 인자가 \로 끝나면 \를 두 배로 쓴다 (그러지 않으면 \"가 글자 따옴표가 된다)
  assert.equal(muwiCall(['title', 'w', '--', 'Fix C:\\Temp\\'], win).args.at(-1), '""%MUWI_WEB_WRAPPER%" title w -- "Fix C:\\Temp\\\\""');
});

test('Node의 환경 프록시를 켜도(NODE_USE_ENV_PROXY와 HTTP_PROXY, NO_PROXY에 127.0.0.1이 없다) 자기 서버를 찾는다', async () => {
  const b = await bench();
  try {
    const code = `import(${JSON.stringify(pathToFileURL(path.join(ROOT, 'src', 'server.ts')).href)}).then(m => m.hello(${b.port}, ${JSON.stringify(TOKEN)})).then(r => process.stdout.write(JSON.stringify(r)))`;
    const proxy = 'http://127.0.0.1:9';
    const out = await new Promise<string>((resolve, reject) =>
      execFile(process.execPath, ['--input-type=module', '-e', code], { env: { ...process.env, NODE_USE_ENV_PROXY: '1', HTTP_PROXY: proxy, http_proxy: proxy, NO_PROXY: 'localhost', no_proxy: 'localhost' }, encoding: 'utf8', timeout: 20_000 }, (e, stdout, stderr) => (e ? reject(new Error(`${e.message}\n${stderr}`)) : resolve(stdout))));
    assert.equal(JSON.parse(out)?.pid, process.pid);
  } finally {
    b.server.closeAll();
  }
});

test('이 컴퓨터의 이름만 받는다: 80번 포트면 브라우저와 Node가 Host에서 :80을 빼고 보낸다', () => {
  assert.equal(localHost('127.0.0.1:7387', 7387), true);
  assert.equal(localHost('LOCALHOST:7387', 7387), true);
  assert.equal(localHost('[::1]:7387', 7387), true);
  assert.equal(localHost('127.0.0.1', 7387), false);
  assert.equal(localHost('127.0.0.1:7388', 7387), false);
  assert.equal(localHost('127.0.0.1', 80), true);
  assert.equal(localHost('localhost', 80), true);
  assert.equal(localHost('127.0.0.1:80', 80), true);
  assert.equal(localHost('evil.com', 80), false);
  assert.equal(localHost('evil.com:80', 80), false);
  assert.equal(localHost(undefined, 80), false);
});

test('페이지 입구는 인라인 스크립트 하나이고, CSP는 그 해시만 허락한다 (boot.js를 받지 못해도 다시 불러온다)', async () => {
  const b = await bench();
  try {
    const { csp, body } = await new Promise<{ csp: string; body: string }>((resolve, reject) => {
      http.get({ host: '127.0.0.1', port: b.port, path: `/?t=${TOKEN}`, headers: { host: `127.0.0.1:${b.port}` }, agent: false }, res => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', c => (text += c));
        res.on('end', () => resolve({ csp: String(res.headers['content-security-policy']), body: text }));
      }).on('error', reject);
    });
    const scripts = [...body.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)];
    assert.equal(scripts.length, 1);
    assert.match(scripts[0][1], /import\("\.\/boot\.js"\)/);
    const hash = `'sha256-${crypto.createHash('sha256').update(scripts[0][1], 'utf8').digest('base64')}'`;
    assert.deepEqual(inlineHashes(body), [hash]);
    assert.ok(csp.includes(`script-src 'self' ${hash};`), csp);
    assert.doesNotMatch(csp, /script-src[^;]*unsafe-inline/);
  } finally {
    b.server.closeAll();
  }
});

/** 테스트용 가짜 서버를 자식 프로세스로 띄운다: 연결을 받고 /api/hello에 늦게 답하거나(ms) 아예 답하지 않는다(null). 듣는 포트를 돌려준다 */
async function helloServer(ms: number | null): Promise<{ child: ReturnType<typeof spawn>; port: number }> {
  const code = ms === null
    ? `const s = require('net').createServer(() => {}); s.listen(0, '127.0.0.1', () => console.log(s.address().port));`
    : `const s = require('http').createServer((q, r) => setTimeout(() => { r.writeHead(200, { 'content-type': 'application/json' }); r.end(JSON.stringify({ version: '0.0.1', pid: process.pid, ok: true })); }, ${ms})); s.listen(0, '127.0.0.1', () => console.log(s.address().port));`;
  const child = spawn(process.execPath, ['-e', code], { stdio: ['ignore', 'pipe', 'ignore'] });
  const port = await new Promise<number>((resolve, reject) => {
    let text = '';
    child.stdout!.setEncoding('utf8');
    child.stdout!.on('data', (c: string) => {
      text += c;
      if (text.includes('\n')) resolve(Number(text.trim()));
    });
    child.once('exit', () => reject(new Error('fake server exited')));
  });
  return { child, port };
}

test('muwi web stop: 적힌 서버가 살아 있는데 답하지 않으면 알리고, 끝나라고 적어 둔다 (기록에서 지우지 않는다). muwi web도 새로 띄우지 않는다', async () => {
  const dir = tmp('silent');
  const { child: stuck, port } = await helloServer(null);
  try {
    writeState(dir, { port, token: TOKEN, pid: stuck.pid, version: VERSION, startedAt: new Date().toISOString() });
    await assert.rejects(ensureServer(dir, { ...process.env, MUWI_WEB_PORT: '' }), /답하지 않아요/);
    assert.equal(readState(dir)?.pid, stuck.pid);
    await assert.rejects(stopServer(dir), /답하지 않아요/);
    assert.deepEqual([readState(dir)?.pid, readState(dir)?.left?.pid, readState(dir)?.port], [undefined, stuck.pid, port]);
    // stop 뒤에도: muwi web은 끝나라고 적어 둔 그 서버가 답하지 않는 동안 새로 띄우지 않고, 두 번째 stop은 그 기록을 지우지 않는다
    await assert.rejects(ensureServer(dir, { ...process.env, MUWI_WEB_PORT: '' }), /끝나라고 적어 둔 서버라/);
    await assert.rejects(stopServer(dir), /답하지 않아요/);
    assert.deepEqual([readState(dir)?.pid, readState(dir)?.left?.pid], [undefined, stuck.pid]);
    // --status도 떠 있지 않다고 하지 않는다
    const write = process.stdout.write;
    let printed = '';
    process.stdout.write = textOnly(write, c => (printed += c));
    try {
      await cmdWeb(['--status'], dir);
    } finally {
      process.stdout.write = write;
    }
    assert.match(printed, /답하지 않아요/);
    assert.doesNotMatch(printed, /떠 있지 않아요/);
  } finally {
    stuck.kill();
  }
  // 끝난 뒤에는 남은 것을 치운다
  await until(() => stuck.exitCode !== null || stuck.signalCode !== null);
  assert.notEqual(os.homedir(), REAL_HOME);
  assert.equal(await stopServer(dir), false);
  assert.equal(readState(dir)?.left, undefined);
});

test('setup --remove가 답하지 않는 서버를 놓은 뒤에도 muwi web은 그 서버가 답하지 않는 동안 새로 띄우지 않는다', async () => {
  const dir = tmp('silent-release');
  const { child: stuck, port } = await helloServer(null);
  try {
    writeState(dir, { port, token: TOKEN, pid: stuck.pid, version: VERSION, startedAt: new Date().toISOString() });
    releaseServer(dir, 1000);
    assert.equal(readState(dir)?.left?.pid, stuck.pid);
    await assert.rejects(ensureServer(dir, { ...process.env, MUWI_WEB_PORT: '' }), /끝나라고 적어 둔 서버라/);
    assert.equal(readState(dir)?.pid, undefined);
  } finally {
    stuck.kill();
    // 단언이 깨져 서버를 띄웠으면 끈다
    await until(() => stuck.exitCode !== null || stuck.signalCode !== null);
    await stopServer(dir).catch(() => {});
  }
});

test('적힌 pid가 살아 있어도 그 포트에서 다른 프로그램이 HTTP로 답하면 멈춘 서버가 아니다 (끝난 서버의 번호와 포트를 다른 것이 받았다)', async () => {
  const dir = tmp('other-http');
  const other = http.createServer((_q, r) => {
    r.writeHead(404);
    r.end('nope');
  });
  await new Promise<void>(r => other.listen(0, '127.0.0.1', r));
  const port = (other.address() as AddressInfo).port;
  const sleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60_000)'], { stdio: 'ignore' });
  try {
    writeState(dir, { port, token: TOKEN, pid: sleeper.pid, version: VERSION, startedAt: new Date().toISOString() });
    const write = process.stdout.write;
    let printed = '';
    process.stdout.write = textOnly(write, c => (printed += c));
    try {
      await cmdWeb(['--status'], dir);
    } finally {
      process.stdout.write = write;
    }
    assert.doesNotMatch(printed, /답하지 않아요/);
    assert.equal(await stopServer(dir), false);
    assert.equal(readState(dir)?.left, undefined);
  } finally {
    sleeper.kill();
    other.close();
  }
});

/** 페이지의 herdr.js를 브라우저 없이 불러온다: 서버 답(respond)과 알림 연결(EventSource)을 흉내 낸다 */
async function pageModule(respond: (path: string) => Response) {
  type Source = { url: string; readyState: number; fire(type: string): void; close(): void };
  const sources: Source[] = [];
  class FakeSource {
    static CLOSED = 2;
    readyState = 0;
    handlers = new Map<string, ((e: unknown) => void)[]>();
    url: string;
    constructor(url: string) {
      this.url = url;
      sources.push(this);
    }
    addEventListener(type: string, f: (e: unknown) => void) {
      this.handlers.set(type, [...(this.handlers.get(type) ?? []), f]);
    }
    close() {
      this.readyState = 2;
    }
    fire(type: string) {
      for (const f of this.handlers.get(type) ?? []) f({});
    }
  }
  const g = globalThis as Record<string, unknown>;
  const names = ['location', 'document', 'EventSource', 'fetch', 'addEventListener', 'matchMedia'];
  const was = new Map(names.map(n => [n, Object.getOwnPropertyDescriptor(g, n)]));
  const set = (n: string, v: unknown) => Object.defineProperty(g, n, { value: v, configurable: true, writable: true });
  set('location', { href: 'http://127.0.0.1:7387/?t=tok', reload() {} });
  set('document', { visibilityState: 'visible', querySelector: () => null, addEventListener() {}, hasFocus: () => true });
  set('EventSource', FakeSource);
  set('fetch', async (path: string) => respond(path));
  set('addEventListener', () => {});
  set('matchMedia', () => ({ matches: false, addEventListener() {} }));
  const mod = await import(new URL(`../app/herdr.js?page=${crypto.randomUUID()}`, import.meta.url).href);
  const restore = () => {
    for (const [n, d] of was) {
      if (d) Object.defineProperty(g, n, d);
      else delete g[n];
    }
  };
  return { mod, sources, restore };
}

const helloAnswer = () => new Response(JSON.stringify({ home: '/h', version: VERSION, platform: 'macos' }), { status: 200, headers: { 'content-type': 'application/json' } });

test('페이지: 알림 연결이 닫히면(서버가 꺼진 사이 다른 프로그램이 그 포트에서 답했다) 잠시 뒤 다시 붙는다. 끊겨 다시 붙는 중의 오류는 브라우저에 맡긴다', async () => {
  const page = await pageModule(() => helloAnswer());
  try {
    await page.mod.ready();
    assert.equal(page.sources.length, 1);
    page.sources[0].readyState = 2;
    page.sources[0].fire('error');
    await until(() => page.sources.length === 2, 3000);
    page.sources[1].readyState = 0;
    page.sources[1].fire('error');
    await sleep(1300);
    assert.equal(page.sources.length, 2);
  } finally {
    page.restore();
  }
});

test('페이지: muwi 명령의 실행 결과에 웹 보기에 맞는 안내를 붙인다 (그래프 칸의 기본 안내는 Herdr 칸의 것이다)', async () => {
  const page = await pageModule(path => (path === '/api/hello' ? helloAnswer() : new Response(JSON.stringify({ code: 1, stdout: '', stderr: 'broken record' }), { status: 200, headers: { 'content-type': 'application/json' } })));
  try {
    await page.mod.ready();
    const r = await page.mod.exec('muwi', ['board']);
    assert.equal(r.code, 1);
    assert.match(r.hint, /muwi status in a terminal/);
    assert.doesNotMatch(r.hint, /pane/);
    // 더 새 기록 형식에는 muwi status를 보라고 하지 않는다 (그 오류는 페이지 쪽 것이다)
    assert.match(r.newerHint, /run muwi web/i);
    assert.doesNotMatch(r.newerHint, /muwi status/);
  } finally {
    page.restore();
  }
});

test('페이지: 200인데 JSON이 아닌 답(muwi web이 아닌 것이 답했다)은 기록을 읽지 못한 것이 아니라 서버가 답하지 않는 것으로 알린다', async () => {
  const page = await pageModule(path => (path === '/api/hello' ? helloAnswer() : new Response('<html>other</html>', { status: 200 })));
  try {
    await page.mod.ready();
    await assert.rejects(page.mod.exec('muwi', ['board']), (e: Error & { hint?: string }) => /isn't answering at this address/.test(e.message) && /muwi web --status/.test(e.hint ?? ''));
  } finally {
    page.restore();
  }
});

test('페이지: 서버가 HTTP 오류로 답하면 상태에 맞는 웹 보기 안내를 붙인다 (그래프 칸의 기본 안내는 Herdr 칸의 것이다)', async () => {
  const cases: [number, RegExp][] = [
    [403, /muwi web --status in a terminal and open the address/],
    [409, /muwi setup, then muwi web/],
    [503, /reads again by itself/],
    [500, /muwi web --status/],
    [400, /muwi web --status/],
  ];
  for (const [status, hint] of cases) {
    const page = await pageModule(path => (path === '/api/hello' ? helloAnswer() : new Response(JSON.stringify({ error: `failed ${status}` }), { status, headers: { 'content-type': 'application/json' } })));
    try {
      await page.mod.ready();
      await assert.rejects(page.mod.exec('muwi', ['board']), (e: Error & { hint?: string; status?: number }) => {
        assert.equal(e.message, `failed ${status}`);
        assert.equal(e.status, status);
        assert.match(e.hint ?? '', hint);
        assert.doesNotMatch(e.hint ?? '', /pane|layout/);
        return true;
      });
    } finally {
      page.restore();
    }
  }
});

test('muwi web stop: 적힌 번호가 살아 있어도 그 포트가 연결을 받지 않으면 끝난 서버다 (번호를 다른 프로세스가 받았다)', async () => {
  const dir = tmp('reused');
  const other = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60_000)'], { stdio: 'ignore' });
  try {
    const port = await new Promise<number>(resolve => {
      const probe = net.createServer().listen(0, '127.0.0.1', () => {
        const p = (probe.address() as AddressInfo).port;
        probe.close(() => resolve(p));
      });
    });
    writeState(dir, { port, token: TOKEN, pid: other.pid, version: VERSION, startedAt: new Date().toISOString() });
    assert.equal(await stopServer(dir), false);
    assert.equal(readState(dir)?.left, undefined);
    assert.equal(alive(other.pid!), true);
  } finally {
    other.kill();
  }
});

test('muwi web stop: 1초 넘게 늦게 답하는 서버도 끈다 (없는 서버로 보지 않는다)', async () => {
  const dir = tmp('slow');
  const { child: slow, port } = await helloServer(1200);
  try {
    writeState(dir, { port, token: TOKEN, pid: slow.pid, version: '0.0.1', startedAt: new Date().toISOString() });
    assert.equal(await stopServer(dir), true);
    await until(() => slow.exitCode !== null || slow.signalCode !== null, 6000);
  } finally {
    slow.kill();
  }
});

test('muwi web: 고른 포트를 끝나는 중인 이 폴더의 서버가 쥐고 있으면 그렇다고 알린다 (다른 프로그램이라고 하지 않는다)', async () => {
  const dir = tmp('held');
  const { child: old, port } = await helloServer(0);
  try {
    writeState(dir, { port: 1, token: TOKEN });
    await assert.rejects(ensureServer(dir, { ...process.env, MUWI_WEB_PORT: String(port) }), /끝나는 중인 웹 보기 서버/);
  } finally {
    old.kill();
  }
});

test('board를 읽을 때는 --terminals를 붙인다 (웹 보기는 자기 터미널이 없다). --here를 주면 그대로', () => {
  assert.deepEqual(withTerminals(['board', '--work', 'a']), ['board', '--work', 'a', '--terminals']);
  assert.deepEqual(withTerminals(['archive', 'a']), ['archive', 'a']);
  assert.deepEqual(withTerminals(['board', '--here', 't1']), ['board', '--here', 't1']);
});

test('서버는 처음 muwi web을 친 세션과 터미널의 변수 없이 띄운다 (기록 폴더는 정해 준다)', () => {
  const env = serverEnv(
    {
      PATH: '/bin', HOME: '/h', CODEX_HOME: '/c', CLAUDE_CONFIG_DIR: '/cc', MUWI_UPDATE_REGISTRY: 'r', MUWI_DIR: '/old',
      MUWI_SESSION: 's', MUWI_WORK: 'w', MUWI_NODE: 'n', MUWI_VIEWS: '/v', MUWI_TERMINALS: '/t', MUWI_WEB_PORT: '1',
      HERDR_PANE_ID: 'p', HC_TERMINAL_ID: 't7', ORCA_TERMINAL_HANDLE: 'o', CLAUDE_CODE_SESSION_ID: 'c', CLAUDECODE: '1', CODEX_THREAD_ID: 't',
      CLAUDE_CODE_MESSAGING_SOCKET: '/s', CLAUDE_CODE_MESSAGING_TOKEN: 'k', CLAUDE_CODE_ENTRYPOINT: 'cli', CLAUDE_PID: '42',
      NODE_OPTIONS: '--require /x/bootloader.js', VSCODE_INSPECTOR_OPTIONS: '{}',
      // 사람이 정하는 설정과 orca 명령의 자리는 남긴다
      MUWI_ORCA: '/o', MUWI_HC: '/hc', MUWI_HERDR_APP: '/ha', ORCA_CLI_COMMAND: '/orca',
    },
    '/records',
  );
  assert.deepEqual(env, {
    PATH: '/bin', HOME: '/h', CODEX_HOME: '/c', CLAUDE_CONFIG_DIR: '/cc', MUWI_UPDATE_REGISTRY: 'r',
    MUWI_ORCA: '/o', MUWI_HC: '/hc', MUWI_HERDR_APP: '/ha', ORCA_CLI_COMMAND: '/orca', MUWI_DIR: '/records',
  });
});

test('이 컴퓨터의 이름으로, 맞는 토큰으로 부른 것만 받는다', async () => {
  const b = await bench();
  try {
    assert.equal((await call(b.port, '/api/hello', { headers: { 'x-muwi-token': TOKEN } })).status, 200);
    // 다른 이름으로 부른 것 (DNS를 바꿔 127.0.0.1을 가리키게 한 웹사이트)
    assert.equal((await call(b.port, '/api/hello', { headers: { 'x-muwi-token': TOKEN, host: `evil.example:${b.port}` } })).status, 403);
    // 토큰 없이 떠 있는지 묻는 곳은 없다. 페이지는 토큰을 붙인 /로만 준다
    assert.equal((await call(b.port, '/api/ping')).status, 403);
    assert.equal((await call(b.port, '/index.html')).status, 404);
    // 페이지: 토큰이 없거나 틀리면 주소를 다시 받으라고만 한다
    const bare = await call(b.port, '/');
    assert.equal(bare.status, 403);
    assert.match(bare.text, /muwi web/);
    assert.equal((await call(b.port, `/?t=${'b'.repeat(48)}`)).status, 403);
    const page = await call(b.port, `/?t=${TOKEN}`);
    assert.equal(page.status, 200);
    assert.match(page.text, /boot\.js/);
    // 페이지는 자기 파일을 내놓은 서버의 판을 안다 (옮겨 뜬 새 서버와 견준다)
    assert.ok(page.text.includes(`<meta name="muwi-version" content="${VERSION}" />`), page.text.slice(0, 300));
    // 기록과 실행: 토큰 머리글이 있어야 하고, 다른 곳(Origin)에서 부르면 막는다
    assert.equal((await call(b.port, '/api/hello')).status, 403);
    assert.equal((await call(b.port, '/api/hello', { headers: { 'x-muwi-token': TOKEN, origin: 'http://evil.example' } })).status, 403);
    const hello = JSON.parse((await call(b.port, '/api/hello', { headers: { 'x-muwi-token': TOKEN, origin: `http://127.0.0.1:${b.port}` } })).text);
    assert.equal(hello.home, path.resolve(b.home));
    assert.equal(hello.pid, process.pid);
    assert.equal(hello.ok, true);
    // 주소의 토큰(?t=)은 알림에만 받는다
    assert.equal((await call(b.port, `/api/hello?t=${TOKEN}`)).status, 403);
  } finally {
    b.server.closeAll();
  }
});

test('muwi만 실행하고, board에는 --terminals를 붙인다. 옛 판이 --terminals를 모르면 빼고 다시 읽는다', async () => {
  const b = await bench();
  const muwi = muwiPath(b.home);
  const exec = (body: unknown) => call(b.port, '/api/exec', { headers: { 'x-muwi-token': TOKEN }, body });
  try {
    assert.equal((await exec({ command: '/bin/sh', args: ['-c', 'echo hi'] })).status, 403);
    assert.equal((await exec({ command: muwi, args: ['setup', '--all'] })).status, 403);
    assert.deepEqual(b.ran, []);
    // JSON이 아닌 요청은 400 (JSON으로 답한다)
    const bad = await call(b.port, '/api/exec', { method: 'POST', headers: { 'x-muwi-token': TOKEN }, raw: '{not json' });
    assert.equal(bad.status, 400);
    assert.ok(JSON.parse(bad.text).error);
    const r = JSON.parse((await exec({ command: muwi, args: ['board', '--work', 'w1'] })).text);
    assert.equal(r.code, 0);
    assert.deepEqual(b.ran.at(-1), ['board', '--work', 'w1', '--terminals']);
    b.answerWith(args => (args.includes('--terminals') ? { code: 2, stdout: '', stderr: 'muwi board: 모르는 옵션 --terminals' } : { code: 0, stdout: 'ok', stderr: '' }));
    const old = JSON.parse((await exec({ command: muwi, args: ['board'] })).text);
    assert.deepEqual([old.code, old.stdout], [0, 'ok']);
    assert.deepEqual(b.ran.slice(-2), [['board', '--terminals'], ['board']]);
    // 한 번 모른다고 하면 한동안 붙이지 않는다 (기록이 바뀌어 다시 읽을 때마다 muwi를 두 번 돌리지 않게)
    await exec({ command: muwi, args: ['board'] });
    assert.deepEqual(b.ran.slice(-3), [['board', '--terminals'], ['board'], ['board']]);
  } finally {
    b.server.closeAll();
  }
});

test('그래프 칸의 모듈은 흉내로 바꿔 내놓고, 그 밖의 파일은 주지 않는다', async () => {
  const b = await bench();
  try {
    const main = await call(b.port, '/main.js');
    assert.equal(main.status, 200);
    assert.match(main.type, /javascript/);
    assert.match(main.text, /from "\.\/gpui\.js"/);
    assert.match(main.text, /from "\.\/herdr\.js"/);
    assert.doesNotMatch(main.text, /from "gpui-kit"/);
    assert.equal((await call(b.port, '/gpui.js')).status, 200);
    assert.equal((await call(b.port, '/herdr.js')).status, 200);
    assert.equal((await call(b.port, '/pin.svg')).status, 200);
    // 내놓는 이름과 글자 그대로 같을 때만 준다 (대소문자를 가리지 않는 파일 시스템, Windows의 예약 이름)
    for (const p of ['/..%2Fpackage.json', '/package.json', '/.web.json', '/imports.js', '/nothing.js', '/%E0%A4%A', '/index.html', '/Index.html', '/INDEX.html', '/Boot.js', '/MAIN.js', '/CON.js', '/nul.js']) {
      assert.equal((await call(b.port, p)).status, 404, p);
    }
  } finally {
    b.server.closeAll();
  }
});

test('기록 폴더가 바뀌면 페이지에 알린다 (바뀐 경로는 보내지 않는다)', async () => {
  const b = await bench();
  try {
    const got = await new Promise<string>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: b.port, path: `/api/events?t=${TOKEN}`, headers: { host: `127.0.0.1:${b.port}` } }, res => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', c => {
          text += c;
          if (text.includes('event: changed')) {
            resolve(text);
            req.destroy();
          }
        });
      });
      req.on('error', e => (e.message.includes('socket hang up') ? null : reject(e)));
      req.end();
      setTimeout(() => {
        fs.mkdirSync(path.join(b.dir, 'w1'), { recursive: true });
        fs.writeFileSync(path.join(b.dir, 'w1', 'events.jsonl'), '{}\n');
      }, 200);
      setTimeout(() => reject(new Error('no change event')), 5000);
    });
    assert.match(got, /event: changed\ndata: 1\n\n/);
    assert.doesNotMatch(got, /w1/);
  } finally {
    b.server.closeAll();
  }
});

test('이름 없는 감시 알림 뒤에는 그래프가 읽는 파일이 바뀌었을 때만 깨운다 (작업 폴더의 설치·빌드로는 깨우지 않는다)', () => {
  const dir = tmp('stamp');
  const put = (rel: string, text = '{}') => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  };
  for (const rel of ['w1/plan.json', 'w1/events.jsonl', '.sessions/s1.json', '.subagents/s1/a1', 'config.json']) put(rel);
  const before = readsStamp(dir);
  for (const rel of ['w1/repo/node_modules/x/index.js', 'w1/notes.md', '.sessions/s1.ok', '.sessions/.s1.lock.pid', '.subagents/s1/.ended/a0', '.subagents/s1/.starting/x.json', 'setup.json', '.web.log']) put(rel, 'changed');
  assert.equal(readsStamp(dir), before);
  for (const rel of ['w1/events.jsonl', 'w2/plan.json', '.sessions/s2.json', '.subagents/s1/a2', 'config.json']) {
    const was = readsStamp(dir);
    put(rel, `changed ${rel} ${Math.random()}`);
    assert.notEqual(readsStamp(dir), was, rel);
  }
});

test('기록이 쉬지 않고 바뀌어도 첫 바뀜에서 1초 안에는 페이지에 알린다', async () => {
  const b = await bench();
  const writer = setInterval(() => {
    fs.mkdirSync(path.join(b.dir, 'busy'), { recursive: true });
    fs.appendFileSync(path.join(b.dir, 'busy', 'events.jsonl'), '{}\n');
  }, 40);
  try {
    const took = await new Promise<number>((resolve, reject) => {
      let began = 0;
      const req = http.request({ host: '127.0.0.1', port: b.port, path: `/api/events?t=${TOKEN}`, headers: { host: `127.0.0.1:${b.port}` } }, res => {
        res.setEncoding('utf8');
        began = Date.now();
        res.on('data', c => {
          if (String(c).includes('event: changed')) {
            resolve(Date.now() - began);
            req.destroy();
          }
        });
      });
      req.on('error', e => (e.message.includes('socket hang up') ? null : reject(e)));
      req.end();
      setTimeout(() => reject(new Error('no change event while writes keep coming')), 3000);
    });
    assert.ok(took < 1600, `took ${took}ms`);
  } finally {
    clearInterval(writer);
    b.server.closeAll();
  }
});

test('그래프가 읽는 기록만 깨운다 (작업 폴더에 둔 파일, 잠금, 임시 파일, 서버의 파일은 빼고)', () => {
  for (const p of ['w1', 'w1/plan.json', 'w1/events.jsonl', '.sessions/s1.json', '.subagents/s1', '.subagents/s1/a1', '.trash/2026-w1', 'config.json']) assert.equal(graphReads(p), true, p);
  for (const p of ['.web.json', '.web.log', '.web.lock', 'w1/notes.md', 'w1/repo/a.ts', 'w1/plan.json.123.tmp', '.sessions/.s1.lock', '.sessions/s1.json.9.tmp', '.sessions/s1.ok', '.sessions/.s1.lock.pid', '.subagents/s1/.ended', '.subagents/s1/.starting', '.subagents/s1/.starting/x.json', '.trash/2026-w1/plan.json', '.spawns/t.json', '.orca-plugin/x']) {
    assert.equal(graphReads(p), false, p);
  }
  // 폴더 자체가 바뀌었다는 알림(Windows는 안에 파일을 만들거나 지우면 보낸다)으로는 깨우지 않는다. 생기거나 없어진 것은 깨운다
  for (const p of ['w1', '.sessions', '.trash', '.trash/2026-w1', '.subagents', '.subagents/s1']) {
    assert.equal(graphReads(p, 'change'), false, p);
    assert.equal(graphReads(p, 'rename'), true, p);
  }
  for (const p of ['config.json', 'w1/plan.json', 'w1/events.jsonl', '.sessions/s1.json', '.subagents/s1/a1']) assert.equal(graphReads(p, 'change'), true, p);
  // 맨 위의 파일은 config.json만 본다
  for (const p of ['setup.json', 'layout.json', 'notes.md']) assert.equal(graphReads(p, 'rename'), false, p);
});

for (const mode of ['recursive', 'targeted'] as const) {
  test(`기록 폴더 감시 (${mode}): 그래프가 읽는 것이 바뀌면 깨우고, 새로 생긴 작업 폴더와 세션 폴더도 본다`, { skip: mode === 'recursive' && process.platform === 'linux' && 'Linux는 targeted로만 본다' }, async () => {
    const dir = tmp(`watch-${mode}`);
    fs.mkdirSync(path.join(dir, 'w1', 'repo'), { recursive: true });
    fs.mkdirSync(path.join(dir, '.sessions'));
    let n = 0;
    const w = watchRecords(dir, () => n++, mode);
    try {
      await sleep(300);
      n = 0;
      fs.writeFileSync(path.join(dir, '.web.log'), 'x');
      fs.writeFileSync(path.join(dir, 'w1', 'notes.md'), 'x');
      fs.writeFileSync(path.join(dir, 'w1', 'repo', 'a.ts'), 'x');
      fs.mkdirSync(path.join(dir, '.sessions', '.s1.lock'));
      await sleep(600);
      assert.equal(n, 0);
      fs.writeFileSync(path.join(dir, 'w1', 'events.jsonl'), '{}\n');
      await until(() => n > 0);
      // 새 작업 폴더
      fs.mkdirSync(path.join(dir, 'w2'));
      await sleep(400);
      n = 0;
      fs.writeFileSync(path.join(dir, 'w2', 'plan.json'), '{}');
      await until(() => n > 0);
      // 새 세션의 서브에이전트 표시
      fs.mkdirSync(path.join(dir, '.subagents', 's1'), { recursive: true });
      await sleep(400);
      n = 0;
      fs.writeFileSync(path.join(dir, '.subagents', 's1', 'a1'), '');
      await until(() => n > 0);
      // 작업 폴더를 지우고 곧바로 같은 이름으로 다시 만들었다 (Linux의 감시는 지운 폴더를 따라가므로 새 폴더를 다시 걸어야 한다)
      fs.rmSync(path.join(dir, 'w2'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'w2'));
      await sleep(400);
      n = 0;
      fs.writeFileSync(path.join(dir, 'w2', 'plan.json'), '{}');
      await until(() => n > 0);
    } finally {
      w.close();
    }
  });
}

test('muwi web: 서버를 뒤에서 띄우고, 다시 부르면 떠 있는 것을 쓰고, stop으로 끈다. 토큰과 포트는 그대로 남는다', async () => {
  const dir = tmp('life');
  writeState(dir, { port: 0, token: TOKEN });
  const s = await ensureServer(dir);
  try {
    assert.equal(s.started, true);
    assert.equal(s.token, TOKEN);
    assert.ok(s.port > 0);
    assert.equal((await hello(s.port, TOKEN))?.pid, s.pid);
    // 토큰이 든 파일은 나만 읽는다
    if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(dir, '.web.json')).mode & 0o077, 0);
    const again = await ensureServer(dir);
    assert.deepEqual([again.started, again.pid], [false, s.pid]);
  } finally {
    assert.equal(await stopServer(dir), true);
  }
  assert.equal(await running(dir), null);
  // 포트와 토큰은 남는다. 끈 것을 확인했으므로 끝나라고 한 서버(left)도 남기지 않는다 (그 번호를 나중에 다른 프로세스가 받는다)
  const left = readState(dir);
  assert.deepEqual([left?.port, left?.token, left?.pid, left?.left], [s.port, TOKEN, undefined, undefined]);
  assert.equal(await stopServer(dir), false);
});

test('muwi web stop은 토큰으로 답한 서버면 뜬 때가 재부팅 전처럼 보여도 끈다 (시계를 앞으로 크게 옮겼다)', async () => {
  const dir = tmp('clock');
  writeState(dir, { port: 0, token: TOKEN });
  const s = await ensureServer(dir);
  const state = readState(dir)!;
  writeState(dir, { ...state, startedAt: '2000-01-01T00:00:00.000Z' });
  assert.equal(await stopServer(dir), true);
  await until(() => !alive(s.pid), 5000);
});

test('페이지가 부른 muwi를 실제로 실행해 결과를 JSON으로 돌려준다 (실행할 폴더는 페이지가 정하지 않는다)', { skip: process.platform === 'win32' }, async () => {
  const dir = tmp('run');
  const home = tmp('runhome');
  const bin = path.join(home, '.local', 'bin');
  fs.mkdirSync(bin, { recursive: true });
  // muwi setup이 넣은 파일만 실행한다 (그 표시가 있어야 한다)
  fs.writeFileSync(path.join(bin, 'muwi'), '#!/bin/sh\n# muwi setup이 만든 파일\nprintf "%s|" "$@"; pwd\n', { mode: 0o755 });
  const server = createServer({ dir, token: TOKEN, home });
  const port = await listen(server, [0]);
  try {
    const file = path.join(dir, 'a-file');
    fs.writeFileSync(file, '');
    const r = await call(port, '/api/exec', { headers: { 'x-muwi-token': TOKEN }, body: { command: path.join(bin, 'muwi'), args: ['title', 'w', '--', 'New title'], cwd: file } });
    assert.equal(r.status, 200);
    const j = JSON.parse(r.text);
    assert.equal(j.code, 0, j.stderr);
    assert.match(j.stdout, /^title\|w\|--\|New title\|/);
    const inDir = JSON.parse((await call(port, '/api/exec', { headers: { 'x-muwi-token': TOKEN }, body: { command: path.join(bin, 'muwi'), args: ['viewed'], cwd: dir } })).text);
    assert.equal(fs.realpathSync(inDir.stdout.split('|').at(-1).trim()), fs.realpathSync(process.cwd()));
  } finally {
    server.closeAll();
  }
});

test('페이지가 부른 muwi가 시간 안에 끝나지 않으면 그 아래에서 도는 node까지 끝낸다 (실패라고 알린 동작이 나중에 이뤄지지 않게)', { skip: process.platform === 'win32' }, async () => {
  const dir = tmp('late');
  const home = tmp('late-home');
  const muwi = muwiPath(home);
  fs.mkdirSync(path.dirname(muwi), { recursive: true });
  const pidFile = path.join(home, 'pid');
  const done = path.join(home, 'done');
  // core의 bin/muwi처럼 셸이 node를 exec 없이 띄운다
  const js = 'const fs = require("fs"); fs.writeFileSync(process.argv[1], String(process.pid)); setTimeout(() => fs.writeFileSync(process.argv[2], "late"), 3000)';
  fs.writeFileSync(muwi, `#!/bin/sh\n# muwi setup이 만든 파일\n"${process.execPath}" -e '${js}' "${pidFile}" "${done}"\n`, { mode: 0o755 });
  const server = createServer({ dir, token: TOKEN, home });
  const port = await listen(server, [0]);
  try {
    const from = Date.now();
    const r = JSON.parse((await call(port, '/api/exec', { headers: { 'x-muwi-token': TOKEN }, body: { command: muwi, args: ['archive', 'w'], timeout: 1000 } })).text);
    assert.ok(Date.now() - from < 2800, `${Date.now() - from}ms`);
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /didn't finish within 1 seconds/);
    const pid = Number(fs.readFileSync(pidFile, 'utf8'));
    await until(() => !alive(pid), 3000);
    await sleep(2500);
    assert.equal(fs.existsSync(done), false);
  } finally {
    server.closeAll();
  }
});

test('서버 프로세스를 띄우지 못하면(없는 홈 폴더) 그 까닭을 알리고, 부른 쪽의 프로세스 그룹에 신호를 보내지 않는다', { skip: process.platform === 'win32' }, async () => {
  const dir = tmp('spawn-fail');
  const home = '/nonexistent-muwi-test-home';
  const code = `
    import { spawn } from 'node:child_process';
    const { ensureServer } = await import(${JSON.stringify(pathToFileURL(path.join(ROOT, 'src', 'web.ts')).href)});
    const sibling = spawn('sleep', ['30'], { stdio: 'ignore' });
    let message = '';
    try {
      await ensureServer(${JSON.stringify(tmp('spawn-fail-dir'))}, { HOME: ${JSON.stringify(home)}, MUWI_WEB_PORT: '0' });
    } catch (e) {
      message = String(e?.message ?? e);
    }
    await new Promise(r => setTimeout(r, 300));
    const live = sibling.exitCode === null && sibling.signalCode === null;
    sibling.kill();
    process.stdout.write(JSON.stringify({ message, live }));
  `;
  // 자기 프로세스 그룹에서 돌린다 (이 시험을 돌리는 쪽은 그 그룹에 들지 않는다)
  const run = spawn(process.execPath, ['--input-type=module', '-e', code], { detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  run.stdout.on('data', c => (stdout += c));
  run.stderr.on('data', c => (stderr += c));
  const ended = await new Promise<[number | null, string | null]>(r => run.on('close', (c, s) => r([c, s])));
  assert.deepEqual(ended, [0, null], stderr);
  const r = JSON.parse(stdout);
  assert.equal(r.live, true);
  assert.match(r.message, /웹 보기 서버를 띄우지 못했어요 \(홈 폴더\(\/nonexistent-muwi-test-home\)가 없어요\)/);
  // 띄우지 못한 자식은 pid가 없다 (그 자식에 보내면 kill(0)이 되어 그 그룹 전체가 받는다). 까닭은 다음 차례에 온다
  const child = spawnServer(dir, { HOME: home });
  assert.equal(child.pid, undefined);
  assert.equal(await spawnFailure(child), `홈 폴더(${home})가 없어요`);
});

test('다른 패키지의 서버 파일은 .js와 .ts를 다 찾아본다 (소스로 돌린 muwi web이 npm 패키지의 서버를 되살릴 때)', () => {
  const root = tmp('pkg-root');
  const rel = path.relative(ROOT, SELF);
  assert.equal(serverIn(root), undefined);
  fs.mkdirSync(path.join(root, path.dirname(rel)), { recursive: true });
  const js = path.join(root, rel.replace(/\.ts$/, '.js'));
  fs.writeFileSync(js, '');
  assert.equal(serverIn(root), js);
});

test('기록 폴더에 쓸 수 없으면 --status는 잠그지 않고 형편을 보여 주고, muwi web과 stop은 한국어로 알린다', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
  const dir = tmp('readonly');
  fs.writeFileSync(path.join(dir, 'setup.json'), '{}');
  fs.chmodSync(dir, 0o555);
  try {
    const write = process.stdout.write;
    let printed = '';
    process.stdout.write = textOnly(write, c => (printed += c));
    try {
      await cmdWeb(['--status'], dir);
    } finally {
      process.stdout.write = write;
    }
    assert.match(printed, /떠 있지 않아요/);
    await assert.rejects(ensureServer(dir, { ...process.env, MUWI_WEB_PORT: '0' }), /기록 폴더\(.+\)에 쓸 수 없어요/);
    await assert.rejects(stopServer(dir), /기록 폴더\(.+\)에 쓸 수 없어요/);
  } finally {
    fs.chmodSync(dir, 0o755);
  }
});

test('실행하기 바로 전에 그 자리의 muwi가 setup이 넣은 파일인지 본다: 아니면 실행하지 않고 서버를 끝내게 한다', { skip: process.platform === 'win32' }, async () => {
  const dir = tmp('swap');
  const home = tmp('swaphome');
  const muwi = muwiPath(home);
  fs.mkdirSync(path.dirname(muwi), { recursive: true });
  const ran = path.join(home, 'ran');
  fs.writeFileSync(muwi, `#!/bin/sh\n# muwi setup이 만든 파일\necho ours >> "${ran}"\necho '{}'\n`, { mode: 0o755 });
  const told: string[] = [];
  const server = createServer({ dir, token: TOKEN, home, foreign: file => told.push(file) });
  const port = await listen(server, [0]);
  const exec = () => call(port, '/api/exec', { headers: { 'x-muwi-token': TOKEN }, body: { command: muwi, args: ['board'] } });
  try {
    assert.equal((await exec()).status, 200);
    // 서버가 도는 동안 다른 프로그램이 그 자리에 들어왔다
    fs.writeFileSync(muwi, `#!/bin/sh\necho foreign >> "${ran}"\necho '{}'\n`, { mode: 0o755 });
    const r = await exec();
    assert.equal(r.status, 409);
    assert.match(JSON.parse(r.text).error, /not the muwi command that muwi setup installed/);
    await until(() => told.length > 0);
    assert.deepEqual(told, [muwi]);
    assert.equal(fs.readFileSync(ran, 'utf8'), 'ours\n');
  } finally {
    server.closeAll();
  }
});

test('그 자리의 muwi를 잠깐 읽지 못하면(백신이나 색인이 잡았다) 실행하지 않고 503으로 답한다. 다른 프로그램으로 보지 않는다 (서버를 끝내지 않는다)', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
  const dir = tmp('unread');
  const home = tmp('unread-home');
  const muwi = muwiPath(home);
  fs.mkdirSync(path.dirname(muwi), { recursive: true });
  fs.writeFileSync(muwi, '#!/bin/sh\n# muwi setup이 만든 파일\necho "{}"\n', { mode: 0o755 });
  const told: string[] = [];
  const ran: string[][] = [];
  const server = createServer({ dir, token: TOKEN, home, foreign: file => told.push(file), exec: async args => (ran.push(args), { code: 0, stdout: '{}', stderr: '' }) });
  const port = await listen(server, [0]);
  const exec = () => call(port, '/api/exec', { headers: { 'x-muwi-token': TOKEN }, body: { command: muwi, args: ['board'] } });
  try {
    fs.chmodSync(muwi, 0o000);
    const r = await exec();
    assert.equal(r.status, 503);
    assert.match(JSON.parse(r.text).error, /Couldn't read/);
    // 다시 읽을 수 있으면 그대로 실행한다
    fs.chmodSync(muwi, 0o755);
    assert.equal((await exec()).status, 200);
    await sleep(100);
    assert.deepEqual([told, ran.length], [[], 1]);
  } finally {
    fs.chmodSync(muwi, 0o755);
    server.closeAll();
  }
});

test('.web.json을 읽지 못한 것과 없는 것을 나눈다 (서버는 읽지 못하면 끝내지 않고 다음 확인에서 다시 본다)', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, () => {
  const dir = tmp('state-unread');
  assert.equal(stateText(dir), null);
  writeState(dir, { port: 7387, token: TOKEN });
  fs.chmodSync(stateFile(dir), 0o000);
  try {
    assert.equal(stateText(dir), undefined);
    assert.equal(readState(dir), null);
  } finally {
    fs.chmodSync(stateFile(dir), 0o600);
  }
  assert.equal(readState(dir)?.port, 7387);
});

test('떠 있는 서버는 페이지가 실행해 달라고 할 때 그 자리에 다른 프로그램이 들어온 것을 보면 실행하지 않고 바로 끝난다', { skip: process.platform === 'win32' }, async () => {
  const dir = tmp('swap-live');
  const home = tmp('swap-live-home');
  const muwi = muwiPath(home);
  fs.mkdirSync(path.dirname(muwi), { recursive: true });
  fs.writeFileSync(muwi, '#!/bin/sh\n# muwi setup이 만든 파일\necho "{}"\n', { mode: 0o755 });
  writeState(dir, { port: 0, token: TOKEN });
  const s = await ensureServer(dir, { ...process.env, HOME: home });
  try {
    fs.writeFileSync(muwi, '#!/bin/sh\necho foreign\n', { mode: 0o755 });
    const r = await call(s.port, '/api/exec', { headers: { 'x-muwi-token': TOKEN }, body: { command: muwi, args: ['board'] } });
    assert.equal(r.status, 409);
    await until(() => !alive(s.pid), 5000);
    const left = readState(dir);
    assert.deepEqual([left?.pid, left?.port, left?.token], [undefined, s.port, TOKEN]);
    assert.match(fs.readFileSync(path.join(dir, '.web.log'), 'utf8'), /setup이 넣은 파일이 아니어서 끝나요/);
  } finally {
    await stopServer(dir);
  }
});

test('새 판으로 옮기는 형편(그만둔 판, 다음에 다시 해 볼 때)을 /api/hello로 알린다', async () => {
  let state: { gaveUp?: string; retryAt?: number } = { retryAt: 1234 };
  const server = createServer({ dir: tmp('moving'), token: TOKEN, home: tmp('moving-home'), moving: () => state });
  const port = await listen(server, [0]);
  try {
    assert.equal((await hello(port, TOKEN))?.retryAt, 1234);
    state = { gaveUp: '9.9.9' };
    const h = await hello(port, TOKEN);
    assert.deepEqual([h?.gaveUp, h?.retryAt], ['9.9.9', undefined]);
  } finally {
    server.closeAll();
  }
});

/** 뜨지 못하는 서버 (새 판에 버그가 있다, 더 높은 Node를 바란다) */
function brokenServer(): string {
  const file = path.join(tmp('broken'), 'server.js');
  fs.writeFileSync(file, "console.error('Error: lab: this version cannot start');\nprocess.exit(1);\n");
  return file;
}

test('이 판의 서버가 뜨는지 본다: 듣기까지 해 보고 끝난다 (.web.json에는 적지 않는다)', async () => {
  const dir = tmp('probe');
  writeState(dir, { port: 0, token: TOKEN });
  assert.equal(await probeServer(dir, process.env), null);
  assert.deepEqual(readState(dir), { port: 0, token: TOKEN });
  assert.match((await probeServer(dir, process.env, brokenServer())) ?? '', /lab: this version cannot start/);
});

test('뜨는지 볼 때는 .web.json을 읽지 않는다 (Windows에서 백신이 잠깐 잡아도 새 판이 뜨지 않는 것으로 보지 않게)', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
  const dir = tmp('probe-unread');
  writeState(dir, { port: 0, token: TOKEN });
  fs.chmodSync(path.join(dir, '.web.json'), 0o000);
  try {
    assert.equal(await probeServer(dir, process.env), null);
  } finally {
    fs.chmodSync(path.join(dir, '.web.json'), 0o600);
  }
});

test('듣기는 해도 페이지 파일(그래프 칸, 페이지 입구)을 내놓지 못하는 판은 뜨지 않는 것으로 본다', async () => {
  // 페이지 입구(boot.js)가 빠진 패키지
  const pkg = tmp('no-boot');
  const web = path.resolve(import.meta.dirname, '..');
  fs.mkdirSync(path.join(pkg, 'src'));
  fs.mkdirSync(path.join(pkg, 'app'));
  fs.copyFileSync(path.join(web, 'package.json'), path.join(pkg, 'package.json'));
  for (const f of ['server.ts', 'state.ts']) fs.copyFileSync(path.join(web, 'src', f), path.join(pkg, 'src', f));
  for (const f of ['index.html', 'herdr.js']) fs.copyFileSync(path.join(web, 'app', f), path.join(pkg, 'app', f));
  fs.symlinkSync(path.join(web, 'node_modules'), path.join(pkg, 'node_modules'), 'junction');
  const dir = tmp('probe-pages');
  writeState(dir, { port: 0, token: TOKEN });
  assert.match((await probeServer(dir, process.env, path.join(pkg, 'src', 'server.ts'))) ?? '', /boot\.js/);
});

/** 지금 비어 있는 포트 하나 */
async function freePort(): Promise<number> {
  const s = net.createServer();
  await new Promise<void>(r => s.listen(0, '127.0.0.1', r));
  const port = (s.address() as AddressInfo).port;
  await new Promise(r => s.close(r));
  return port;
}

/** 다른 프로그램이 포트를 잡고 있다 (host: 그 프로그램이 듣는 주소) */
async function occupy(port: number, host = '127.0.0.1'): Promise<net.Server> {
  const s = net.createServer(c => c.destroy());
  await new Promise<void>((r, j) => {
    s.once('error', j);
    s.listen(port, host, r);
  });
  return s;
}

test('muwi web 둘을 동시에 쳐도 서버는 하나, 주소는 그대로다', async () => {
  const dir = tmp('both');
  const port = await freePort();
  writeState(dir, { port, token: TOKEN });
  const [a, b] = await Promise.all([ensureServer(dir), ensureServer(dir)]);
  try {
    assert.deepEqual([a.port, b.port], [port, port]);
    assert.equal(a.pid, b.pid);
    assert.deepEqual([a.started, b.started].sort(), [false, true]);
    assert.ok(!fs.existsSync(path.join(dir, '.web.lock')));
  } finally {
    await stopServer(dir);
  }
});

/** 낮은 판의 서버를 흉내 낸다 (root: 그 서버가 도는 패키지, gaveUp: 옮기기를 그만둔 판) */
/** 웹 서버를 흉내 낸다. once: 한 번만 답하고 포트를 놓는다 (프로세스는 남는다) */
async function fakeServer(o: { version?: string; root?: string; pid?: number; gaveUp?: string; retryAt?: number; once?: boolean } = {}) {
  const fake = spawn(process.execPath, ['-e', `
    const http = require('node:http');
    const answer = ${JSON.stringify({ version: o.version ?? '0.0.1', ok: true, ...(o.root ? { root: o.root } : {}), ...(o.gaveUp ? { gaveUp: o.gaveUp } : {}), ...(o.retryAt ? { retryAt: o.retryAt } : {}) })};
    const s = http.createServer((q, r) => {
      r.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
      r.end(JSON.stringify({ ...answer, pid: ${o.pid ?? 'process.pid'} }), () => { if (${Boolean(o.once)}) { s.close(); s.closeAllConnections(); } });
    });
    s.listen(0, '127.0.0.1', () => console.log(s.address().port));
    process.on('SIGTERM', () => process.exit(0));
  `], { stdio: ['ignore', 'pipe', 'inherit'] });
  const port = await new Promise<number>(resolve => fake.stdout!.once('data', d => resolve(Number(String(d).trim()))));
  return { fake, port };
}

test('업데이트한 뒤 muwi web은 같은 패키지의 낮은 판 서버를 끄지 않는다 (서버가 스스로 옮긴다. 새 판이 뜨지 못해도 옛 판이 남는다)', async () => {
  const dir = tmp('older');
  const { fake, port } = await fakeServer();
  writeState(dir, { port, token: TOKEN, pid: fake.pid, version: '0.0.1', startedAt: new Date().toISOString() });
  try {
    const s = await ensureServer(dir);
    assert.deepEqual([s.started, s.moving, s.pid, s.port], [false, VERSION, fake.pid, port]);
    assert.equal(fake.exitCode, null);
    assert.equal(readState(dir)?.pid, fake.pid);
  } finally {
    fake.kill();
  }
});

test('새 판이 뜨지 않아 다시 해 볼 때를 기다리는 서버면 그때까지 몇 분인지 알린다', { skip: process.platform === 'win32' }, async () => {
  const dir = tmp('backoff');
  const home = tmp('backoff-home');
  const muwi = muwiPath(home);
  fs.mkdirSync(path.dirname(muwi), { recursive: true });
  fs.writeFileSync(muwi, '#!/bin/sh\n# muwi setup이 만든 파일\n', { mode: 0o755 });
  const { fake, port } = await fakeServer({ root: ROOT, retryAt: Date.now() + 3.5 * 60_000 });
  writeState(dir, { port, token: TOKEN, pid: fake.pid, version: '0.0.1', startedAt: new Date().toISOString() });
  const was = process.env.HOME;
  const write = process.stdout.write;
  let printed = '';
  process.env.HOME = home;
  process.stdout.write = textOnly(write, c => (printed += c));
  try {
    await cmdWeb(['--no-open'], dir);
  } finally {
    process.stdout.write = write;
    process.env.HOME = was;
    fake.kill();
  }
  assert.match(printed, /뜨지 않아서 5분 안에 다시 옮겨 봐요/);
  assert.doesNotMatch(printed, /1분 안에/);
});

test('muwi web --status도 새 판으로 옮기는 형편(다시 해 볼 때, 그만둠)을 알린다', { skip: process.platform === 'win32' }, async () => {
  const status = async (o: { retryAt?: number; gaveUp?: string }) => {
    const dir = tmp('status-moving');
    const { fake, port } = await fakeServer({ root: ROOT, ...o });
    writeState(dir, { port, token: TOKEN, pid: fake.pid, version: '0.0.1', startedAt: new Date().toISOString() });
    const write = process.stdout.write;
    let printed = '';
    process.stdout.write = textOnly(write, c => (printed += c));
    try {
      await cmdWeb(['--status'], dir);
    } finally {
      process.stdout.write = write;
      fake.kill();
    }
    return printed;
  };
  assert.match(await status({ retryAt: Date.now() + 3.5 * 60_000 }), /새 판의 서버가 뜨지 않아서 5분 안에 다시 옮겨 봐요/);
  assert.match(await status({ gaveUp: '9.9.9' }), /9\.9\.9 판의 서버가 몇 번 뜨지 않아서 그 판으로 옮기기를 그만뒀어요/);
  assert.match(await status({}), new RegExp(`2~3분 안에 스스로 ${VERSION.replace(/\./g, '\\.')} 판으로 옮겨요`));
});

test('muwi web --status는 다른 쪽이 서버를 띄우거나 옮기는 중이면 끝날 때까지 기다린다 (그 틈에 떠 있지 않다고 하지 않는다)', async () => {
  const dir = tmp('status-lock');
  writeState(dir, { port: 0, token: TOKEN });
  let released = 0;
  const held = locked(dir, async () => {
    await sleep(700);
    released = Date.now();
  });
  await sleep(50);
  const write = process.stdout.write;
  let printed = '';
  process.stdout.write = textOnly(write, c => (printed += c));
  try {
    await cmdWeb(['--status'], dir);
  } finally {
    process.stdout.write = write;
  }
  const answered = Date.now();
  await held;
  assert.ok(released > 0 && answered >= released, `${answered} ${released}`);
  assert.match(printed, /떠 있지 않아요/);
});

test('잠금을 쥔 쪽이 적힌 서버면(새 판으로 옮기는 중) 한 줄 알리고 더 기다린다. 다른 쪽이 쥐고 있으면 잠금을 지우라고 하지 않고 쥔 프로세스를 알린다', async () => {
  const dir = tmp('wait-lock');
  const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60_000)'], { stdio: 'ignore' });
  try {
    writeState(dir, { port: 0, token: TOKEN, pid: holder.pid, version: VERSION, startedAt: new Date().toISOString() });
    fs.writeFileSync(lockFile(dir), `${holder.pid} aaaa`);
    const told: string[] = [];
    const release = setTimeout(() => fs.rmSync(lockFile(dir), { force: true }), 900);
    const from = Date.now();
    assert.equal(await waitLock(dir, async () => 'ran', { wait: 300, moving: 5000, say: l => told.push(l) }), 'ran');
    clearTimeout(release);
    assert.ok(Date.now() - from >= 800, String(Date.now() - from));
    assert.equal(told.length, 1);
    assert.match(told[0], /새 판으로 옮기는 중/);
    // 적힌 서버가 아닌 쪽(다른 muwi web)이 쥐고 있다: 더 기다리지 않고, 잠금을 지우라고 하지 않는다 (쥔 쪽이 살아 있다)
    writeState(dir, { port: 0, token: TOKEN });
    fs.writeFileSync(lockFile(dir), `${holder.pid} bbbb`);
    told.length = 0;
    const again = Date.now();
    await assert.rejects(waitLock(dir, async () => 'ran', { wait: 300, moving: 5000, say: l => told.push(l) }), (e: Error) => {
      assert.ok(e.message.includes(`pid ${holder.pid}`), e.message);
      assert.doesNotMatch(e.message, /지워요|\.web\.lock/);
      return true;
    });
    assert.ok(Date.now() - again < 2500);
    assert.deepEqual(told, []);
  } finally {
    holder.kill();
    fs.rmSync(lockFile(dir), { force: true });
  }
});

test('이 판으로 옮기기를 그만둔 같은 패키지의 서버는 이 판이 뜨는지 보고 바꿔 띄운다 (같은 주소)', async () => {
  const dir = tmp('gaveup');
  const { fake, port } = await fakeServer({ root: ROOT, gaveUp: VERSION });
  writeState(dir, { port, token: TOKEN, pid: fake.pid, version: '0.0.1', startedAt: new Date().toISOString() });
  try {
    const s = await ensureServer(dir);
    assert.deepEqual([s.started, s.moving, s.stuck, s.port], [true, undefined, undefined, port]);
    await until(() => fake.exitCode !== null || fake.signalCode !== null);
  } finally {
    fake.kill();
    await stopServer(dir);
  }
  // 다른 판을 그만뒀으면(디스크의 판이 또 바뀌었다) 이 판으로는 스스로 옮긴다
  const other = await fakeServer({ root: ROOT, gaveUp: '0.0.2' });
  writeState(dir, { port: other.port, token: TOKEN, pid: other.fake.pid, version: '0.0.1', startedAt: new Date().toISOString() });
  try {
    const s = await ensureServer(dir);
    assert.deepEqual([s.started, s.moving], [false, VERSION]);
  } finally {
    other.fake.kill();
  }
});

test('옮기기를 그만둔 서버를 바꿔 띄우려는데 이 판이 뜨지 않으면 떠 있는 서버를 그대로 둔다 (서버 없이 남지 않는다)', async () => {
  const dir = tmp('gaveup-broken');
  const broken = brokenServer();
  const { fake, port } = await fakeServer({ root: ROOT, gaveUp: VERSION });
  writeState(dir, { port, token: TOKEN, pid: fake.pid, version: '0.0.1', startedAt: new Date().toISOString() });
  try {
    const s = await ensureServer(dir, process.env, { script: broken });
    assert.deepEqual([s.started, s.pid, s.port], [false, fake.pid, port]);
    assert.match(s.stuck ?? '', /lab: this version cannot start/);
    assert.equal(fake.exitCode, null);
    assert.equal(readState(dir)?.pid, fake.pid);
    assert.match(fs.readFileSync(path.join(dir, '.web.log'), 'utf8'), /그대로 둬요 \(.*lab: this version cannot start/);
    // 고른 포트로 바꿔 띄우려 할 때도 같다: 실패를 알리고 떠 있는 서버는 그대로 둔다
    await assert.rejects(ensureServer(dir, { ...process.env, MUWI_WEB_PORT: String(await freePort()) }, { script: broken }), /뜨지 않아서 \d+번 포트로 바꿔 띄우지 못했어요/);
    assert.equal(fake.exitCode, null);
    assert.equal(readState(dir)?.pid, fake.pid);
  } finally {
    fake.kill();
  }
});

test('MUWI_DIR가 상대 경로여도 서버는 같은 기록 폴더를 본다 (서버는 홈 폴더에서 뜬다)', async () => {
  const base = tmp('relative');
  const was = process.cwd();
  process.chdir(base);
  try {
    writeState(path.join(base, 'rel'), { port: 0, token: TOKEN });
    // 서버가 뜨는 홈 폴더도 시험 폴더로 둔다 (상대 경로를 홈 폴더 기준으로 풀면 그 아래에 기록 폴더가 생긴다)
    const s = await ensureServer('rel', { ...process.env, HOME: tmp('relative-home') });
    try {
      assert.equal(s.started, true);
      assert.equal(readState(path.join(base, 'rel'))?.pid, s.pid);
    } finally {
      assert.equal(await stopServer('rel'), true);
    }
  } finally {
    process.chdir(was);
  }
});

test('muwi web: ~/.local/bin/muwi가 setup이 넣은 파일이 아니면(다른 프로그램) 서버를 띄우지 않는다', { skip: process.platform === 'win32' }, async () => {
  const home = tmp('foreign');
  const dir = tmp('foreign-records');
  const muwi = muwiPath(home);
  fs.mkdirSync(path.dirname(muwi), { recursive: true });
  fs.writeFileSync(muwi, '#!/bin/sh\necho another muwi\n', { mode: 0o755 });
  const was = process.env.HOME;
  process.env.HOME = home;
  try {
    await assert.rejects(cmdWeb(['--no-open'], dir), /setup이 넣은 파일이 아니에요/);
    assert.equal(readState(dir), null);
  } finally {
    process.env.HOME = was;
    // 띄웠으면 끈다 (그 서버는 그 파일이 남아 있는 동안 끝나지 않는다)
    await stopServer(dir).catch(() => false);
  }
});

test('다른 패키지가 띄운 낮은 판의 서버는 바꿔 띄우고, 원하던 포트가 그사이 비었어도 그 서버의 포트로 뜬다 (열어 둔 페이지가 이어진다)', async () => {
  const dir = tmp('keep');
  const wanted = await freePort();
  // 원하던 포트를 다른 프로그램이 쓰던 때 비켜 간 포트에서 도는, 다른 패키지의 낮은 판 서버를 흉내 낸다
  const { fake, port } = await fakeServer({ root: tmp('other-package') });
  writeState(dir, { port, token: TOKEN, preferredPort: wanted, pid: fake.pid, version: '0.0.1', startedAt: new Date().toISOString() });
  try {
    const s = await ensureServer(dir);
    assert.equal(s.started, true);
    assert.equal(s.port, port);
    assert.equal(readState(dir)?.preferredPort, wanted);
  } finally {
    fake.kill();
    await stopServer(dir);
  }
  // 사람이 끄고 다시 띄우면 원하던 포트로 돌아간다
  const back = await ensureServer(dir);
  try {
    assert.equal(back.port, wanted);
  } finally {
    await stopServer(dir);
  }
});

/** 이 웹 패키지의 사본 (그 판을 version으로 적는다). broken이면 그 서버는 뜨지 않는다 */
function packageCopy(name: string, version: string, broken = false): string {
  const pkg = tmp(name);
  const web = path.resolve(import.meta.dirname, '..');
  fs.mkdirSync(path.join(pkg, 'src'));
  fs.cpSync(path.join(web, 'app'), path.join(pkg, 'app'), { recursive: true });
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ ...JSON.parse(fs.readFileSync(path.join(web, 'package.json'), 'utf8')), version }));
  for (const f of ['server.ts', 'state.ts']) fs.copyFileSync(path.join(web, 'src', f), path.join(pkg, 'src', f));
  if (broken) fs.writeFileSync(path.join(pkg, 'src', 'server.ts'), "console.error('Error: lab: this version cannot start');\nprocess.exit(1);\n");
  fs.symlinkSync(path.join(web, 'node_modules'), path.join(pkg, 'node_modules'), 'junction');
  return pkg;
}

test('다른 패키지의 서버를 바꿔 띄우다 이 판이 뜨지 않으면: 그 패키지의 파일이 그 서버의 판이면 그 서버를 다시 띄우고, 그 패키지도 올렸으면 끄지 않고 그대로 둔다', async () => {
  // Herdr·Orca 패키지를 함께 깔았다. 서버는 다른 사본에서 0.0.1 판으로 돈다
  const kept = packageCopy('kept-package', '0.0.1');
  const dir = tmp('fallback');
  const { fake, port } = await fakeServer({ root: kept });
  writeState(dir, { port, token: TOKEN, pid: fake.pid, version: '0.0.1', startedAt: new Date().toISOString() });
  try {
    const s = await ensureServer(dir, process.env, { script: brokenServer() });
    assert.deepEqual([s.started, s.port, s.version], [true, port, '0.0.1']);
    assert.match(s.fellBack ?? '', /lab: this version cannot start/);
  } finally {
    fake.kill();
    await stopServer(dir);
  }
  // muwi update가 그 패키지도 이 판보다 낮은 판으로 올렸다 (그 사본의 파일도 뜨지 않는 새 판이다): 떠 있는 서버를 끄지 않는다
  const updated = packageCopy('updated-package', '0.0.2', true);
  const dir2 = tmp('no-fallback');
  const other = await fakeServer({ root: updated });
  writeState(dir2, { port: other.port, token: TOKEN, pid: other.fake.pid, version: '0.0.1', startedAt: new Date().toISOString() });
  try {
    const s = await ensureServer(dir2, process.env, { script: brokenServer() });
    assert.deepEqual([s.started, s.pid], [false, other.fake.pid]);
    assert.match(s.stuck ?? '', /lab: this version cannot start/);
    await sleep(200);
    assert.equal(other.fake.exitCode, null);
  } finally {
    other.fake.kill();
  }
  // 그 패키지가 이 판보다 낮지 않은 판으로 올라가 있으면 그 서버가 곧 스스로 그 판으로 옮긴다: 이 판으로 바꿔 띄우지 않고(뜨는지 보지도 않는다) 알린다
  const higher = packageCopy('higher-package', '99.0.0');
  const dir3 = tmp('moving-other');
  const third = await fakeServer({ root: higher });
  writeState(dir3, { port: third.port, token: TOKEN, pid: third.fake.pid, version: '0.0.1', startedAt: new Date().toISOString() });
  try {
    const s = await ensureServer(dir3, process.env, { script: brokenServer() });
    assert.deepEqual([s.started, s.pid, s.moving, s.stuck], [false, third.fake.pid, '99.0.0', undefined]);
    await sleep(200);
    assert.equal(third.fake.exitCode, null);
  } finally {
    third.fake.kill();
  }
});

test('되살린 옛 서버도 기다린 동안 뜨지 않으면 끈다 (둘 다 띄우지 못했다고 알린 뒤에 늦게 떠서 주소를 차지하지 않게)', { skip: process.platform === 'win32' }, async () => {
  const slow = packageCopy('slow-back', '0.0.1');
  const marker = path.join(slow, 'pid');
  // 되살린 서버가 뜨지 않고 오래 돈다 (백신이 첫 실행을 훑는다)
  fs.writeFileSync(path.join(slow, 'src', 'server.ts'), `import fs from 'node:fs';\nfs.writeFileSync(${JSON.stringify(marker)}, String(process.pid));\nsetTimeout(() => {}, 60_000);\n`);
  const dir = tmp('slow-back-dir');
  const { fake, port } = await fakeServer({ root: slow });
  writeState(dir, { port, token: TOKEN, pid: fake.pid, version: '0.0.1', startedAt: new Date().toISOString() });
  try {
    await assert.rejects(ensureServer(dir, process.env, { script: brokenServer() }), /떠 있던 0\.0\.1 판의 서버도 다시 띄우지 못했어요/);
    const pid = Number(fs.readFileSync(marker, 'utf8'));
    await until(() => !alive(pid), 3000);
  } finally {
    fake.kill();
  }
});

test('MUWI_WEB_PORT로 고른 포트에서 이 판이 뜨지 않아 다른 패키지의 서버를 되살릴 때는 고른 포트가 아니라 그 서버가 듣던 포트로 띄운다', { skip: process.platform === 'win32' }, async () => {
  const back = packageCopy('port-back', '0.0.1');
  const marker = path.join(back, 'env.json');
  // 되살린 서버가 받은 포트를 적고 끝난다
  fs.writeFileSync(path.join(back, 'src', 'server.ts'), `import fs from 'node:fs';\nfs.writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ port: process.env.MUWI_WEB_PORT ?? null, keep: process.env.MUWI_WEB_KEEP_PORT ?? null }));\nprocess.exit(1);\n`);
  const dir = tmp('port-back-dir');
  const { fake, port } = await fakeServer({ root: back });
  writeState(dir, { port, token: TOKEN, pid: fake.pid, version: '0.0.1', startedAt: new Date().toISOString() });
  try {
    const chosen = await freePort();
    await assert.rejects(ensureServer(dir, { ...process.env, MUWI_WEB_PORT: String(chosen) }, { script: brokenServer() }), /다시 띄우지 못했어요/);
    assert.deepEqual(JSON.parse(fs.readFileSync(marker, 'utf8')), { port: null, keep: String(port) });
  } finally {
    fake.kill();
  }
});

test('폴더에 파일을 만들 수 있는지 본다 (Windows에서 잠금을 만들지 못한 까닭이 잡힌 잠금인지 쓸 수 없는 폴더인지 가른다)', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, () => {
  const dir = tmp('can-write');
  assert.equal(canWrite(dir), true);
  assert.deepEqual(fs.readdirSync(dir), []);
  fs.chmodSync(dir, 0o555);
  try {
    assert.equal(canWrite(dir), false);
  } finally {
    fs.chmodSync(dir, 0o755);
  }
});

test('띄우지도 못한 서버(Node가 없다)는 뜬 것으로 보지 않는다', async () => {
  const dir = tmp('nospawn');
  writeState(dir, { port: 1, token: TOKEN });
  const child = spawn(path.join(dir, 'no-such-node'), [], { stdio: 'ignore' });
  child.on('error', () => {});
  assert.equal(await waitUp(dir, child, 500), null);
});

test('적어 둔 포트에서 답한 프로그램이 알려 준 pid는, .web.json에 적힌 서버가 아니면 끄지 않는다', async () => {
  const dir = tmp('impostor');
  // 서버가 꺼진 동안 다른 프로그램이 그 포트를 잡고 다른 프로세스의 번호를 댄다
  const victim = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  const { fake, port } = await fakeServer({ pid: victim.pid });
  writeState(dir, { port, token: TOKEN });
  try {
    assert.equal(await stopServer(dir), false);
    await sleep(200);
    assert.equal(victim.exitCode, null);
    assert.equal(victim.signalCode, null);
  } finally {
    victim.kill();
    fake.kill();
  }
});

test('muwi web stop은 찾은 서버가 신호를 보내기 바로 전에도 그 pid로 답할 때만 끈다 (그사이 끝나고 번호를 다른 프로세스가 받았을 수 있다)', async () => {
  const dir = tmp('gone');
  const victim = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  // 한 번 답하고 끝난 서버. 그 번호는 지금 다른 프로세스(victim)가 쓴다
  const { fake, port } = await fakeServer({ pid: victim.pid, once: true });
  writeState(dir, { port, token: TOKEN, pid: victim.pid, version: VERSION, startedAt: new Date().toISOString() });
  try {
    assert.equal(await stopServer(dir), false);
    await sleep(200);
    assert.equal(victim.exitCode, null);
    assert.equal(victim.signalCode, null);
  } finally {
    victim.kill();
    fake.kill();
  }
});

test('쓸 수 없는 포트(권한이 없거나 예약된 포트)는 다른 프로그램이 쓰는 포트처럼 비켜 가고, 고른 포트면 까닭을 맞게 알린다', async () => {
  // 1024 아래 포트는 관리자가 아니면 들을 수 없다 (그렇게 막지 않는 환경이면 건너뛴다)
  if ((await portUse(80)) !== 'denied') return;
  // 서버는 만들 때 기록 폴더 감시를 건다. 듣지 못했어도 closeAll로 닫는다 (감시가 남으면 테스트가 끝나지 않는다)
  const server = createServer({ dir: tmp('denied'), token: TOKEN });
  try {
    assert.notEqual(await listen(server, [80]), 80);
  } finally {
    server.closeAll();
  }
  const strict = createServer({ dir: tmp('denied2'), token: TOKEN });
  try {
    await assert.rejects(listen(strict, [80], { strict: true }), /80번 포트를 쓸 수 없어요/);
  } finally {
    strict.closeAll();
  }
  const dir = tmp('denied3');
  await assert.rejects(ensureServer(dir, { ...process.env, MUWI_WEB_PORT: '80' }), /80번 포트를 쓸 수 없어요/);
});

test('setup --remove는 서버가 살아 있을 때만 꺼진다고 알린다 (재부팅 뒤에 남은 pid)', () => {
  const dir = tmp('stale');
  writeState(dir, { port: 1, token: TOKEN, pid: 2 ** 22 + 12345, version: VERSION });
  assert.equal(releaseServer(dir), false);
  assert.equal(readState(dir)?.pid, undefined);
  assert.equal(readState(dir)?.token, TOKEN);
  // 다시 켜기 전에 뜬 서버의 번호를 지금 다른 프로세스가 쓰고 있다
  writeState(dir, { port: 1, token: TOKEN, pid: process.pid, version: VERSION, startedAt: '2000-01-01T00:00:00.000Z' });
  assert.equal(releaseServer(dir), false);
});

test('setup --remove는 서버를 띄우는 쪽과 같은 잠금을 기다려 잡고 지운다 (새 판으로 옮기는 서버가 띄운 새 서버도 끝나게)', async () => {
  const dir = tmp('remove-lock');
  writeState(dir, { port: 1, token: TOKEN, pid: 2 ** 22 + 12345, version: VERSION });
  // 옮기는 서버: 잠금을 쥐고 있다가 새 서버(여기서는 이 테스트 프로세스)를 적고 놓는다
  const mover = spawn(process.execPath, ['-e', `
    const fs = require('node:fs');
    const [lock, state, pid] = process.argv.slice(1);
    fs.writeFileSync(lock, process.pid + ' mover', { flag: 'wx' });
    console.log('locked');
    setTimeout(() => {
      const s = JSON.parse(fs.readFileSync(state, 'utf8'));
      fs.writeFileSync(state, JSON.stringify({ ...s, pid: Number(pid), startedAt: new Date().toISOString() }));
      fs.rmSync(lock);
    }, 500);
  `, path.join(dir, '.web.lock'), path.join(dir, '.web.json'), String(process.pid)], { stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    await new Promise(r => mover.stdout!.once('data', r));
    assert.equal(releaseServer(dir, 10_000), true);
    assert.equal(readState(dir)?.pid, undefined);
    assert.equal(readState(dir)?.left?.pid, process.pid);
    assert.equal(fs.existsSync(path.join(dir, '.web.lock')), false);
  } finally {
    mover.kill();
  }
  // 오래 쥐고 있으면 기다리다 잠금 없이 한다 (제거를 막지 않는다). 남의 잠금은 그대로 둔다
  writeState(dir, { port: 1, token: TOKEN, pid: 2 ** 22 + 12345, version: VERSION });
  fs.writeFileSync(path.join(dir, '.web.lock'), `${process.pid} other`);
  const from = Date.now();
  const told: string[] = [];
  assert.equal(releaseServer(dir, 300, { busy: () => told.push('busy'), unlocked: () => told.push('unlocked') }), false);
  assert.ok(Date.now() - from >= 250);
  assert.deepEqual(told, ['busy', 'unlocked']);
  assert.equal(readState(dir)?.pid, undefined);
  assert.equal(fs.readFileSync(path.join(dir, '.web.lock'), 'utf8'), `${process.pid} other`);
});

test('setup --remove: 서버에 끝나라고 적지 못해도 나머지 제거를 막지 않는다', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, () => {
  const dir = tmp('readonly');
  writeState(dir, { port: 1, token: TOKEN, pid: process.pid, version: VERSION, startedAt: new Date().toISOString() });
  const said: string[] = [];
  fs.chmodSync(dir, 0o500);
  try {
    assert.doesNotThrow(() => webView.remove!(undefined as never, { dir, log: (m: string) => said.push(m) } as never));
  } finally {
    fs.chmodSync(dir, 0o700);
  }
  assert.match(said.join('\n'), /적지 못했어요/);
});

test('오래 도는 서버는 기록이 1MB를 넘으면 비우고 이어 쓴다 (스스로 옮기는 서버의 기록은 muwi web이 넘기지 않는다)', () => {
  const file = path.join(tmp('trim'), '.web.log');
  fs.writeFileSync(file, 'x'.repeat(2000));
  const fd = fs.openSync(file, 'a');
  try {
    assert.equal(trimLog(file, fd, 5000), false);
    // 다른 파일(넘겨진 옛 기록)이면 두지 않는다
    assert.equal(trimLog(`${file}.1`, fd, 1000), false);
    assert.equal(trimLog(file, fd, 1000), true);
    fs.writeSync(fd, 'next\n');
    assert.equal(fs.readFileSync(file, 'utf8'), 'next\n');
  } finally {
    fs.closeSync(fd);
  }
});

test('띄우지 못한 까닭은 로그에서 고른다 (Node가 끝에 찍는 판 줄은 건너뛴다)', () => {
  const dir = tmp('log');
  fs.writeFileSync(path.join(dir, '.web.log'), 'node:internal/modules\n    at x\nError [ERR_MODULE_NOT_FOUND]: Cannot find package \'@muwi/core\'\n    at y\n\nNode.js v24.21.0\n');
  assert.equal(lastLog(dir), "Error [ERR_MODULE_NOT_FOUND]: Cannot find package '@muwi/core'");
  fs.writeFileSync(path.join(dir, '.web.log'), 'muwi web: 7387번 포트를 다른 프로그램이 쓰고 있어요\n');
  assert.equal(lastLog(dir), 'muwi web: 7387번 포트를 다른 프로그램이 쓰고 있어요');
  // 이번에 띄운 뒤로 쓰인 줄만 본다 (지난 실행의 줄을 까닭으로 보여 주지 않게)
  const from = fs.statSync(path.join(dir, '.web.log')).size;
  assert.equal(lastLog(dir, from), '');
  fs.appendFileSync(path.join(dir, '.web.log'), 'Error: 새로 난 오류\n');
  assert.equal(lastLog(dir, from), 'Error: 새로 난 오류');
  // 서버가 남긴 줄은 시각으로 시작한다. 까닭으로 보일 때는 뺀다
  fs.appendFileSync(path.join(dir, '.web.log'), '2026-12-07T11:22:33.456Z muwi web: 8080번 포트를 다른 프로그램이 쓰고 있어요\n');
  assert.equal(lastLog(dir, from), 'muwi web: 8080번 포트를 다른 프로그램이 쓰고 있어요');
});

test('끝나는 중인 서버(setup --remove 뒤)가 포트를 잡고 있으면 끄고 같은 주소로 띄운다', async () => {
  const dir = tmp('release');
  const port = await freePort();
  writeState(dir, { port, token: TOKEN });
  const first = await ensureServer(dir);
  try {
    assert.equal(releaseServer(dir), true);
    assert.equal(await running(dir), null);
    const again = await ensureServer(dir);
    assert.equal(again.started, true);
    assert.equal(again.port, port);
    assert.notEqual(again.pid, first.pid);
    assert.equal((await hello(port, TOKEN))?.pid, again.pid);
  } finally {
    await stopServer(dir);
  }
});

test('포트를 다른 프로그램이 쓰면 비어 있는 포트로 뜨고, 다음에는 원래 포트를 먼저 해 본다', async () => {
  const dir = tmp('moved');
  const port = await freePort();
  writeState(dir, { port, token: TOKEN });
  const other = await occupy(port);
  let s;
  try {
    s = await ensureServer(dir);
    assert.notEqual(s.port, port);
    assert.equal(readState(dir)?.preferredPort, port);
    await stopServer(dir);
  } finally {
    await new Promise(r => other.close(r));
  }
  const back = await ensureServer(dir);
  try {
    assert.equal(back.port, port);
    assert.equal(readState(dir)?.preferredPort, undefined);
  } finally {
    await stopServer(dir);
  }
});

test('비켜 간 포트를 MUWI_WEB_PORT로 고르면 그 포트를 지키고 원하던 포트를 지운다 (다르다고 알리지 않고, 다시 띄워도 그 포트)', async () => {
  const dir = tmp('pin');
  const port = await freePort();
  writeState(dir, { port, token: TOKEN });
  const other = await occupy(port);
  try {
    const s = await ensureServer(dir);
    assert.equal(readState(dir)?.preferredPort, port);
    const pinned = await ensureServer(dir, { ...process.env, MUWI_WEB_PORT: String(s.port) });
    assert.deepEqual([pinned.started, pinned.pid, pinned.preferredPort], [false, s.pid, undefined]);
    assert.equal(readState(dir)?.preferredPort, undefined);
  } finally {
    await stopServer(dir);
    await new Promise(r => other.close(r));
  }
  const again = await ensureServer(dir);
  try {
    assert.notEqual(again.port, port);
    assert.equal(readState(dir)?.port, again.port);
  } finally {
    await stopServer(dir);
  }
});

test('MUWI_WEB_PORT로 고른 포트를 다른 프로그램이 쓰면 다른 포트로 가지 않고 알린다', async () => {
  const dir = tmp('chosen');
  writeState(dir, { port: 0, token: TOKEN });
  const port = await freePort();
  const other = await occupy(port);
  try {
    await assert.rejects(ensureServer(dir, { ...process.env, MUWI_WEB_PORT: String(port) }), /다른 프로그램이 쓰고 있어요/);
    assert.equal(await running(dir), null);
    // 떠 있는 서버는 끄지 않고 알린다
    const s = await ensureServer(dir);
    try {
      await assert.rejects(ensureServer(dir, { ...process.env, MUWI_WEB_PORT: String(port) }), new RegExp(`포트 ${s.port}\\)는 그대로`));
      assert.equal((await running(dir))?.pid, s.pid);
    } finally {
      await stopServer(dir);
    }
  } finally {
    await new Promise(r => other.close(r));
  }
});

test('다른 프로그램이 모든 주소(0.0.0.0, ::)에서 듣는 포트도 쓰이는 포트로 본다 (macOS·Windows는 127.0.0.1로 겹쳐 듣게 해 주고, 그 뒤 연결을 muwi가 가로챈다)', async () => {
  for (const host of ['0.0.0.0', '::']) {
    const port = await freePort();
    let other: net.Server;
    try {
      other = await occupy(port, host);
    } catch {
      continue; // 이 컴퓨터에 IPv6가 없다
    }
    try {
      assert.equal(await portUse(port), 'busy', host);
      const label = host === '::' ? 'v6' : 'v4';
      const strict = createServer({ dir: tmp(`shadow-strict-${label}`), token: TOKEN });
      try {
        await assert.rejects(listen(strict, [port], { strict: true }), /다른 프로그램이 쓰고 있어요/, host);
      } finally {
        strict.closeAll();
      }
      await assert.rejects(ensureServer(tmp(`shadow-chosen-${label}`), { ...process.env, MUWI_WEB_PORT: String(port) }), /다른 프로그램이 쓰고 있어요/, host);
      const dir = tmp(`shadow-${label}`);
      writeState(dir, { port, token: TOKEN });
      const s = await ensureServer(dir);
      try {
        assert.notEqual(s.port, port, host);
        assert.equal(readState(dir)?.preferredPort, port, host);
      } finally {
        await stopServer(dir);
      }
    } finally {
      await new Promise(r => other.close(r));
    }
  }
});

test('MUWI_WEB_PORT가 포트 번호가 아니면 무엇을 줘야 하는지 알린다', async () => {
  const dir = tmp('badport');
  for (const bad of ['70000', '-1', '1.5', 'abc', '0x1F', '1e3', '7387.0']) await assert.rejects(ensureServer(dir, { ...process.env, MUWI_WEB_PORT: bad }), /0부터 65535/, bad);
  assert.equal(readState(dir), null);
  assert.deepEqual([chosenPort(' 7387 '), chosenPort('0'), chosenPort('')], [7387, 0, undefined]);
});

test('그 서버의 파일이 없어졌으면(서버가 돌던 패키지를 지웠다) 판이 같아도 끄고 새로 띄운다', async () => {
  const dir = tmp('gone');
  // 파일이 없어진 서버를 흉내 낸다: 같은 판이라고 답하지만 ok가 false
  const fake = spawn(process.execPath, ['-e', `
    const http = require('node:http');
    const s = http.createServer((q, r) => { r.writeHead(200, { 'content-type': 'application/json' }); r.end(JSON.stringify({ version: ${JSON.stringify(VERSION)}, pid: process.pid, ok: false })); });
    s.listen(0, '127.0.0.1', () => console.log(s.address().port));
  `], { stdio: ['ignore', 'pipe', 'inherit'] });
  const port = await new Promise<number>(resolve => fake.stdout!.once('data', d => resolve(Number(String(d).trim()))));
  writeState(dir, { port, token: TOKEN, pid: fake.pid, version: VERSION });
  try {
    const s = await ensureServer(dir);
    assert.equal(s.started, true);
    assert.equal(s.port, port);
    assert.notEqual(s.pid, fake.pid);
    assert.equal((await hello(port, TOKEN))?.ok, true);
  } finally {
    fake.kill();
    await stopServer(dir);
  }
});

test('서버를 띄우거나 끄는 일은 한 번에 하나만 한다: 기다리지 않을 때는 잡혀 있으면 바로 Busy', async () => {
  const dir = tmp('lock');
  const lock = path.join(dir, '.web.lock');
  fs.writeFileSync(lock, String(process.pid));
  await assert.rejects(locked(dir, async () => 1, 0), Busy);
  // 끝난 pid가 남긴 잠금은 치우고 잡는다
  fs.writeFileSync(lock, '999999');
  assert.equal(await locked(dir, async () => 2, 0), 2);
  assert.equal(fs.existsSync(lock), false);
  // 살아 있는 pid라도 30초 넘게 그대로인 잠금(잡은 쪽이 멈췄다)은 치운다
  fs.writeFileSync(lock, `${process.pid} other`);
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(lock, old, old);
  assert.equal(await locked(dir, async () => 3, 0), 3);
  // 풀 때는 내 잠금만 지운다 (그사이 다른 쪽이 낡았다고 치우고 새로 잡았다)
  assert.equal(
    await locked(dir, async () => {
      fs.writeFileSync(lock, `${process.pid} someone-else`);
      return 4;
    }, 0),
    4,
  );
  assert.equal(fs.readFileSync(lock, 'utf8'), `${process.pid} someone-else`);
});

test('서버가 스스로 새 판으로 옮길 때는 기록(.web.log)을 넘기지 않는다 (옛 서버가 지금 기록 파일에 계속 쓴다)', async () => {
  const dir = tmp('rotate');
  const script = path.join(tmp('script'), 'quit.mjs');
  fs.writeFileSync(script, 'process.exit(0);\n');
  const log = path.join(dir, '.web.log');
  const big = () => fs.writeFileSync(log, 'x'.repeat(1_000_001));
  const ended = (c: ReturnType<typeof spawnServer>) => until(() => c.exitCode !== null);
  big();
  await ended(spawnServer(dir, process.env, 0, undefined, script, false));
  assert.equal(fs.existsSync(`${log}.1`), false);
  await ended(spawnServer(dir, process.env, 0, undefined, script));
  assert.equal(fs.statSync(`${log}.1`).size, 1_000_001);
});

test('같은 패키지를 낮은 판으로 되돌렸으면 떠 있는 높은 판의 서버를 끄지 않고, 1분 안에 이 판으로 옮긴다고 알린다', async () => {
  const dir = tmp('rollback');
  const { fake, port } = await fakeServer({ root: ROOT, version: '99.0.0' });
  writeState(dir, { port, token: TOKEN, pid: fake.pid, version: '99.0.0', startedAt: new Date().toISOString() });
  try {
    const s = await ensureServer(dir);
    assert.deepEqual([s.started, s.pid, s.moving], [false, fake.pid, VERSION]);
    assert.equal(fake.exitCode, null);
  } finally {
    fake.kill();
  }
});

test('되돌린 이 판으로 옮기기를 그만둔 높은 판의 서버도 기다리지 않고, 이 판이 뜨는지 보고 바꿔 띄운다 (같은 주소)', async () => {
  const dir = tmp('rollback-gaveup');
  const { fake, port } = await fakeServer({ root: ROOT, version: '99.0.0', gaveUp: VERSION });
  writeState(dir, { port, token: TOKEN, pid: fake.pid, version: '99.0.0', startedAt: new Date().toISOString() });
  try {
    const s = await ensureServer(dir);
    assert.deepEqual([s.started, s.moving, s.stuck, s.port], [true, undefined, undefined, port]);
    assert.equal(s.version, VERSION);
    await until(() => fake.exitCode !== null || fake.signalCode !== null);
  } finally {
    fake.kill();
    await stopServer(dir);
  }
});

test('.web.json을 읽지 못하면(Windows에서 백신이나 색인이 잡았다) 잠깐 기다리고, 그래도 못 읽으면 서버를 하나 더 띄우지 않고 알린다. 서버도 새 토큰으로 뜨지 않는다', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
  const dir = tmp('state-locked');
  writeState(dir, { port: 0, token: TOKEN });
  fs.chmodSync(stateFile(dir), 0o000);
  try {
    const began = Date.now();
    await assert.rejects(ensureServer(dir), /읽지 못해요/);
    assert.ok(Date.now() - began >= 1900, '2초는 기다린다');
    await assert.rejects(stopServer(dir), /읽지 못해요/);
    assert.equal(fs.existsSync(path.join(dir, '.web.log')), false);
    // 서버를 직접 띄워도(새 판으로 옮기며 띄운 서버) 토큰을 새로 만들지 않고 끝난다
    const child = spawn(process.execPath, [SELF, dir], { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    child.stderr!.on('data', d => (err += d));
    const code = await new Promise(resolve => child.on('exit', resolve));
    assert.equal(code, 1);
    assert.match(err, /읽지 못해서 뜨지 않아요/);
  } finally {
    fs.chmodSync(stateFile(dir), 0o600);
  }
  assert.deepEqual(readState(dir), { port: 0, token: TOKEN });
  // 기다리는 사이에 읽을 수 있게 되면 그대로 띄운다 (토큰은 그대로)
  fs.chmodSync(stateFile(dir), 0o000);
  setTimeout(() => fs.chmodSync(stateFile(dir), 0o600), 500);
  const s = await ensureServer(dir);
  try {
    assert.deepEqual([s.started, s.token, s.fresh], [true, TOKEN, undefined]);
  } finally {
    await stopServer(dir);
  }
});

test('기록 폴더가 없으면 muwi web stop은 떠 있는 서버가 없다고 하고 그 폴더를 만들지 않는다', async () => {
  const dir = path.join(tmp('nodir'), 'typo');
  assert.equal(await stopServer(dir), false);
  assert.equal(fs.existsSync(dir), false);
});

test('setup --remove: 기록 폴더나 .web.json이 없으면(서버를 띄운 적이 없다) 서버가 꺼진다고 알리지 않고 폴더도 만들지 않는다', () => {
  const missing = path.join(tmp('remove-none'), 'nope');
  const told: string[] = [];
  assert.equal(releaseServer(missing, 300, { busy: () => told.push('busy'), unlocked: () => told.push('unlocked') }), false);
  assert.deepEqual(told, []);
  assert.equal(fs.existsSync(missing), false);
  const said: string[] = [];
  webView.remove!(undefined as never, { dir: missing, log: (m: string) => said.push(m) } as never);
  assert.deepEqual(said, []);
  assert.equal(fs.existsSync(missing), false);
  // 폴더는 있는데 .web.json도 잠금도 없다
  const empty = tmp('remove-empty');
  assert.equal(releaseServer(empty, 300, { busy: () => told.push('busy'), unlocked: () => told.push('unlocked') }), false);
  webView.remove!(undefined as never, { dir: empty, log: (m: string) => said.push(m) } as never);
  assert.deepEqual([told, said], [[], []]);
  assert.equal(fs.existsSync(stateFile(empty)), false);
});

test('오래된 잠금(쥔 프로세스가 없다)은 치우고 잡는다. 치우며 옮겨 둔 파일을 남기지 않고, 산 프로세스의 잠금은 잡지 않는다', () => {
  const dir = tmp('stale-lock');
  const lock = path.join(dir, '.web.lock');
  const dead = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).stdout;
  fs.writeFileSync(lock, `${dead} old`);
  assert.equal(grabLock(lock, `${process.pid} mine`), true);
  assert.equal(fs.readFileSync(lock, 'utf8'), `${process.pid} mine`);
  assert.deepEqual(fs.readdirSync(dir), ['.web.lock']);
  assert.equal(grabLock(lock, `${process.pid} again`), false);
  assert.equal(fs.readFileSync(lock, 'utf8'), `${process.pid} mine`);
});

test('처음 띄워서 원하던 포트를 비켜 갔으면 북마크한 주소와 다르다고 하지 않는다', async () => {
  const dir = tmp('fresh');
  const s = await ensureServer(dir, { ...process.env, MUWI_WEB_PORT: '0' });
  try {
    assert.equal(s.fresh, true);
  } finally {
    await stopServer(dir);
  }
  const again = await ensureServer(dir, { ...process.env, MUWI_WEB_PORT: '0' });
  try {
    assert.equal(again.fresh, undefined);
  } finally {
    await stopServer(dir);
  }
  const moved = { port: 50000, token: TOKEN, preferredPort: 7387 };
  assert.doesNotMatch(movedText(moved, true) ?? '', /북마크/);
  assert.match(movedText(moved, true) ?? '', /7387번 포트를 쓸 수 없어서 50000번 포트로 띄웠어요/);
  // 그 뒤에도 전에 원하던 포트로 뜬 적이 있는지 모른다 (늘 다른 프로그램이 쥐고 있었을 수 있다): 북마크를 단정하지 않는다
  assert.doesNotMatch(movedText(moved) ?? '', /북마크/);
  assert.match(movedText(moved) ?? '', /7387번 포트를 쓸 수 없어서 50000번 포트로 떠 있어요 \(7387번 포트의 주소로는 열리지 않아요\)/);
  assert.equal(movedText({ port: 7387, token: TOKEN }, true), null);
});

test('판 사이의 약속(떠 있는 옛 판의 서버가 새 판을 띄우고 확인하는 이름)은 그대로다', async () => {
  assert.equal(PROBE_MARK, 'MUWI_WEB_PROBE_OK');
  assert.equal(KEEP_PORT, 'MUWI_WEB_KEEP_PORT');
  const dir = tmp('contract');
  writeState(dir, { port: 0, token: TOKEN });
  const r = spawnSync(process.execPath, [SELF, '--probe', dir], { encoding: 'utf8', env: { ...process.env, MUWI_DIR: dir } });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.split(/\r?\n/).includes('MUWI_WEB_PROBE_OK'), r.stdout);
  const { port, server } = await bench();
  try {
    const h = await hello(port, TOKEN);
    assert.deepEqual([typeof h?.version, typeof h?.root, typeof h?.pid], ['string', 'string', 'number']);
  } finally {
    server.closeAll();
  }
});

/** 패키지 사본에서 서버를 띄운다 (확인 간격을 줄인다). 홈에는 setup이 넣은 것 같은 muwi를 둔다 */
async function copyServer(name: string, version: string) {
  const pkg = packageCopy(name, version);
  const home = tmp(`${name}-home`);
  const muwi = muwiPath(home);
  fs.mkdirSync(path.dirname(muwi), { recursive: true });
  fs.writeFileSync(muwi, process.platform === 'win32' ? '@echo off\r\nrem Created by muwi setup.\r\necho {}\r\n' : '#!/bin/sh\n# muwi setup이 만든 파일\necho "{}"\n', { mode: 0o755 });
  const dir = tmp(`${name}-dir`);
  writeState(dir, { port: 0, token: TOKEN });
  const log = fs.openSync(path.join(dir, '.web.log'), 'a');
  const child = spawn(process.execPath, [path.join(pkg, 'src', 'server.ts'), dir], { env: { ...process.env, HOME: home, USERPROFILE: home, MUWI_WEB_CHECK_MS: '300' }, stdio: ['ignore', log, log] });
  fs.closeSync(log);
  await until(() => readState(dir)?.pid === child.pid, 10_000);
  const bump = (to: string) => {
    const file = path.join(pkg, 'package.json');
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), version: to }));
  };
  return { pkg, dir, child, port: readState(dir)!.port, bump, log: () => fs.readFileSync(path.join(dir, '.web.log'), 'utf8') };
}

test('패키지의 판이 바뀌면 떠 있는 서버가 스스로 그 판으로 옮긴다: 같은 포트와 토큰으로 새 판이 듣고 옛 서버는 끝난다', async () => {
  const s = await copyServer('move-ok', '0.0.1');
  try {
    assert.equal((await hello(s.port, TOKEN))?.version, '0.0.1');
    // 열린 페이지의 알림 연결을 붙여 둔 채 옮긴다: 옛 서버가 먼저 끊은 연결이 그 포트에 남아도 새 판은 같은 포트로 듣는다 (Windows는 CI가 본다)
    await new Promise<void>((resolve, reject) => {
      const req = http.get({ host: '127.0.0.1', port: s.port, path: `/api/events?t=${TOKEN}`, headers: { host: `127.0.0.1:${s.port}` }, agent: false }, res => {
        assert.equal(res.statusCode, 200);
        res.on('error', () => {});
        res.resume();
        resolve();
      });
      req.on('error', reject);
    });
    s.bump('0.0.2');
    await until(() => readState(s.dir)?.version === '0.0.2', 20_000);
    assert.deepEqual([(await hello(s.port, TOKEN))?.version, readState(s.dir)?.port, readState(s.dir)?.token], ['0.0.2', s.port, TOKEN]);
    await until(() => s.child.exitCode !== null);
    assert.equal(s.child.exitCode, 0);
    assert.match(s.log(), /0\.0\.1 판에서 0\.0\.2 판으로 옮겼어요/);
    // npm이 푸는 중일 수 있어서 새 판을 처음 본 확인에서는 옮기지 않는다
    assert.ok(s.log().indexOf('디스크의 판이 0.0.2예요') >= 0 && s.log().indexOf('디스크의 판이 0.0.2예요') < s.log().indexOf('판으로 옮겼어요'), s.log());
  } finally {
    s.child.kill();
    await stopServer(s.dir);
  }
});

test('서버가 새 판으로 옮길 때 새 판이 뜨는지 보는 동안은 잠금을 쥐지 않는다 (그동안 muwi web과 setup --remove가 기다리지 않게)', async () => {
  const s = await copyServer('move-probe', '0.0.1');
  try {
    // 새 판은 뜨는지 볼 때(--probe)만 표시를 남기고 1.5초 늦게 뜬다
    const file = path.join(s.pkg, 'src', 'server.ts');
    const mark = path.join(s.dir, 'probe-started');
    fs.writeFileSync(file, `import probeFs from 'node:fs';\nif (process.argv.includes('--probe')) {\n  probeFs.writeFileSync(${JSON.stringify(mark)}, 'x');\n  await new Promise(r => setTimeout(r, 1500));\n}\n${fs.readFileSync(file, 'utf8')}`);
    s.bump('0.0.2');
    await until(() => fs.existsSync(mark), 20_000);
    assert.equal(fs.existsSync(lockFile(s.dir)), false);
    await until(() => readState(s.dir)?.version === '0.0.2', 20_000);
    assert.equal((await hello(s.port, TOKEN))?.version, '0.0.2');
    await until(() => s.child.exitCode !== null);
    assert.match(s.log(), /0\.0\.1 판에서 0\.0\.2 판으로 옮겼어요/);
  } finally {
    s.child.kill();
    await stopServer(s.dir);
  }
});

test('새 판이 뜨지 않으면 떠 있는 서버는 듣기를 끊지 않고 계속 듣는다 (다음에 다시 해 본다)', async () => {
  const s = await copyServer('move-broken', '0.0.1');
  try {
    s.bump('0.0.2');
    fs.writeFileSync(path.join(s.pkg, 'src', 'server.ts'), "console.error('Error: lab: this version cannot start');\nprocess.exit(1);\n");
    await until(() => /0\.0\.2 판의 서버가 뜨지 않아서 \(Error: lab: this version cannot start\) 0\.0\.1 판이 계속 들어요\. 2분 뒤에 다시 해 봐요/.test(s.log()), 20_000);
    assert.equal((await hello(s.port, TOKEN))?.version, '0.0.1');
    assert.deepEqual([readState(s.dir)?.pid, s.child.exitCode], [s.child.pid, null]);
  } finally {
    s.child.kill();
  }
});

test('새 판이 페이지 파일의 자리를 바꿔도 떠 있는 서버는 파일이 없어졌다고 하지 않는다 (같은 판인데 파일이 없을 때만)', async () => {
  const s = await copyServer('move-files', '0.0.1');
  try {
    // 같은 판인데 페이지 파일이 없다: 패키지를 지웠거나 옮겼다
    fs.renameSync(path.join(s.pkg, 'app', 'boot.js'), path.join(s.pkg, 'app', 'boot2.js'));
    assert.equal((await hello(s.port, TOKEN))?.ok, false);
    // 디스크가 새 판이다 (그 판은 boot2.js를 쓴다): 서버가 옮길 것이라 없어진 것이 아니다. 새 판은 뜨지 못하게 해 둔다
    fs.writeFileSync(path.join(s.pkg, 'src', 'server.ts'), "console.error('Error: lab: this version cannot start');\nprocess.exit(1);\n");
    s.bump('0.0.2');
    assert.equal((await hello(s.port, TOKEN))?.ok, true);
    await until(() => /0\.0\.2 판의 서버가 뜨지 않아서/.test(s.log()), 20_000);
    assert.deepEqual([(await hello(s.port, TOKEN))?.version, s.child.exitCode], ['0.0.1', null]);
    // 기록 줄은 시각으로 시작한다
    assert.match(s.log(), /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d+Z muwi web: 0\.0\.2 판의 서버가 뜨지 않아서/m);
  } finally {
    s.child.kill();
  }
});

test('.web.json에서 밀려난 서버는 끝난 까닭을 기록에 남긴다', async () => {
  const s = await copyServer('pushed-out', '0.0.1');
  try {
    writeState(s.dir, { port: s.port, token: TOKEN });
    await until(() => s.child.exitCode !== null, 10_000);
    assert.match(s.log(), /이 서버가 적혀 있지 않아서 끝나요/);
  } finally {
    s.child.kill();
  }
});

test('끝나라고 해도 끝나지 않는 서버는 껐다고 하지 않는다 (그 서버를 .web.json에서 놓지 않는다)', { skip: process.platform === 'win32' }, async () => {
  const dir = tmp('stuck');
  const fake = spawn(process.execPath, ['-e', `
    const http = require('node:http');
    const s = http.createServer((q, r) => {
      r.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
      r.end(JSON.stringify({ version: '0.0.1', ok: true, pid: process.pid }));
    });
    s.listen(0, '127.0.0.1', () => console.log(s.address().port));
    process.on('SIGTERM', () => {});
  `], { stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    const port = await new Promise<number>(resolve => fake.stdout!.once('data', d => resolve(Number(String(d).trim()))));
    writeState(dir, { port, token: TOKEN, pid: fake.pid, version: '0.0.1', startedAt: new Date().toISOString() });
    await assert.rejects(stopServer(dir), /5초 안에 끝나지 않았어요/);
    assert.equal(readState(dir)?.left?.pid, fake.pid);
  } finally {
    fake.kill('SIGKILL');
  }
});

test('떠 있는 서버를 끈 뒤 .web.json을 잠깐 읽지 못해도 토큰을 새로 만들지 않는다 (기다렸다 쓰고, 그래도 못 읽으면 알린다)', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
  for (const back of [true, false]) {
    const dir = tmp('kill-unread');
    const file = stateFile(dir);
    // 파일이 없어진 서버(ok: false)라 바꿔 띄운다. 끝날 때 .web.json을 읽지 못하게 해 둔다 (back이면 0.7초 뒤 다시 읽을 수 있다)
    const fake = spawn(process.execPath, ['-e', `
      const http = require('node:http');
      const fs = require('node:fs');
      const { spawn } = require('node:child_process');
      const s = http.createServer((q, r) => {
        r.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
        r.end(JSON.stringify({ version: '0.0.1', ok: false, pid: process.pid }));
      });
      s.listen(0, '127.0.0.1', () => console.log(s.address().port));
      process.on('SIGTERM', () => {
        fs.chmodSync(${JSON.stringify(file)}, 0);
        if (${back}) spawn(process.execPath, ['-e', 'setTimeout(() => require("node:fs").chmodSync(${JSON.stringify(file).replace(/"/g, '\\"')}, 0o600), 700)'], { detached: true, stdio: 'ignore' }).unref();
        process.exit(0);
      });
    `], { stdio: ['ignore', 'pipe', 'inherit'] });
    const port = await new Promise<number>(resolve => fake.stdout!.once('data', d => resolve(Number(String(d).trim()))));
    writeState(dir, { port, token: TOKEN, preferredPort: 7387, pid: fake.pid, version: '0.0.1', startedAt: new Date().toISOString() });
    try {
      if (back) {
        const s = await ensureServer(dir);
        assert.deepEqual([s.started, s.token, s.port, s.fresh], [true, TOKEN, port, undefined]);
        assert.equal(readState(dir)?.preferredPort, 7387);
      } else {
        await assert.rejects(ensureServer(dir), /읽지 못해요.*떠 있던 서버는 껐어요/);
      }
    } finally {
      fs.chmodSync(file, 0o600);
      fake.kill();
      await stopServer(dir);
    }
    assert.equal(readState(dir)?.token, TOKEN, String(back));
  }
});

test('떠 있는 서버가 더 새 판이면 낮은 판의 muwi web이 끄지 않는다', async () => {
  const dir = tmp('newer');
  const fake = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ version: '999.0.0', pid: process.pid }));
  });
  const port = await listen(fake, [0]);
  try {
    writeState(dir, { port, token: TOKEN, pid: process.pid, version: '999.0.0' });
    const s = await ensureServer(dir);
    assert.deepEqual([s.started, s.pid, s.port], [false, process.pid, port]);
  } finally {
    fake.close();
  }
});
