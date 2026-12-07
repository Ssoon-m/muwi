// 웹 보기 서버: 이 컴퓨터의 이름으로 부른 것만 받고, 토큰이 맞아야 페이지·기록·muwi 실행을 준다. muwi 말고는 실행하지 않는다.
// 그래프 칸의 모듈은 Herdr 앱의 모듈 이름을 흉내로 바꿔 내놓고, 기록 폴더가 바뀌면 페이지에 알린다. muwi web은 서버를 뒤에서 띄우고 끈다.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createServer, listen, muwiProgram, readState, withTerminals, writeState } from '../src/server.ts';
import { ensureServer, ping, running, stopServer } from '../src/web.ts';

const tmp = (name: string) => fs.mkdtempSync(path.join(os.tmpdir(), `muwi-web-${name}-`));
const TOKEN = 'a'.repeat(48);

/** 서버에 보낸다. Host를 바꿀 수 있게 http로 직접 보낸다 */
function call(port: number, p: string, o: { method?: string; headers?: Record<string, string>; body?: unknown } = {}): Promise<{ status: number; type: string; text: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, method: o.method ?? (o.body === undefined ? 'GET' : 'POST'), headers: { host: `127.0.0.1:${port}`, ...o.headers } }, res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', c => (text += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, type: String(res.headers['content-type'] ?? ''), text }));
    });
    req.on('error', reject);
    if (o.body !== undefined) {
      req.setHeader('content-type', 'application/json');
      req.write(JSON.stringify(o.body));
    }
    req.end();
  });
}

async function bench() {
  const dir = tmp('dir');
  const home = tmp('home');
  const ran: string[][] = [];
  let answer = (args: string[]) => ({ code: 0, stdout: JSON.stringify({ args }), stderr: '' });
  const server = createServer({ dir, token: TOKEN, home, exec: async (_p, args) => (ran.push(args), answer(args)) });
  const port = await listen(server, 0);
  return { dir, home, ran, port, server, answerWith: (f: typeof answer) => (answer = f) };
}

test('페이지 실행: muwi 명령만 실행한다 (Windows는 cmd.exe /d /c muwi.cmd, cmd가 읽을 글자가 든 인자는 받지 않는다)', () => {
  assert.equal(muwiProgram('/h/.local/bin/muwi', ['board'], { home: '/h', win: false }), '/h/.local/bin/muwi');
  assert.equal(muwiProgram('/bin/sh', ['-c', 'x'], { home: '/h', win: false }), null);
  assert.equal(muwiProgram('/h/.local/bin/muwi2', [], { home: '/h', win: false }), null);
  const win = { home: 'C:\\Users\\me', win: true, comspec: 'C:\\Windows\\System32\\cmd.exe' };
  assert.equal(muwiProgram('cmd.exe', ['/d', '/c', 'C:\\Users\\me\\.local\\bin\\muwi.cmd', 'board'], win), win.comspec);
  assert.equal(muwiProgram('cmd.exe', ['/d', '/c', 'C:\\Users\\me\\.local\\bin\\muwi.cmd', 'x&calc'], win), null);
  assert.equal(muwiProgram('cmd.exe', ['/c', 'calc'], win), null);
});

test('board를 읽을 때는 --terminals를 붙인다 (웹 보기는 자기 터미널이 없다). --here를 주면 그대로', () => {
  assert.deepEqual(withTerminals('/h/.local/bin/muwi', ['board', '--work', 'a']), ['board', '--work', 'a', '--terminals']);
  assert.deepEqual(withTerminals('/h/.local/bin/muwi', ['archive', 'a']), ['archive', 'a']);
  assert.deepEqual(withTerminals('/h/.local/bin/muwi', ['board', '--here', 't1']), ['board', '--here', 't1']);
  assert.deepEqual(withTerminals('C:\\Windows\\System32\\cmd.exe', ['/d', '/c', 'muwi.cmd', 'board']), ['/d', '/c', 'muwi.cmd', 'board', '--terminals']);
});

test('이 컴퓨터의 이름으로, 맞는 토큰으로 부른 것만 받는다', async () => {
  const b = await bench();
  try {
    assert.equal((await call(b.port, '/api/ping')).status, 200);
    // 다른 이름으로 부른 것 (DNS를 바꿔 127.0.0.1을 가리키게 한 웹사이트)
    assert.equal((await call(b.port, '/api/ping', { headers: { host: `evil.example:${b.port}` } })).status, 403);
    // 페이지: 토큰이 없거나 틀리면 주소를 다시 받으라고만 한다
    const bare = await call(b.port, '/');
    assert.equal(bare.status, 403);
    assert.match(bare.text, /muwi web/);
    assert.equal((await call(b.port, `/?t=${'b'.repeat(48)}`)).status, 403);
    const page = await call(b.port, `/?t=${TOKEN}`);
    assert.equal(page.status, 200);
    assert.match(page.text, /boot\.js/);
    // 기록과 실행: 토큰 머리글이 있어야 하고, 다른 곳(Origin)에서 부르면 막는다
    assert.equal((await call(b.port, '/api/hello')).status, 403);
    assert.equal((await call(b.port, '/api/hello', { headers: { 'x-muwi-token': TOKEN, origin: 'http://evil.example' } })).status, 403);
    const hello = JSON.parse((await call(b.port, '/api/hello', { headers: { 'x-muwi-token': TOKEN, origin: `http://127.0.0.1:${b.port}` } })).text);
    assert.equal(hello.home, b.home);
  } finally {
    b.server.closeAll();
  }
});

test('muwi만 실행하고, board에는 --terminals를 붙인다. 옛 판이 --terminals를 모르면 빼고 다시 읽는다', async () => {
  const b = await bench();
  const muwi = path.join(b.home, '.local', 'bin', 'muwi');
  const exec = (body: unknown) => call(b.port, '/api/exec', { headers: { 'x-muwi-token': TOKEN }, body });
  try {
    assert.equal((await exec({ command: '/bin/sh', args: ['-c', 'echo hi'] })).status, 403);
    assert.deepEqual(b.ran, []);
    const r = JSON.parse((await exec({ command: muwi, args: ['board', '--work', 'w1'] })).text);
    assert.equal(r.code, 0);
    assert.deepEqual(b.ran.at(-1), ['board', '--work', 'w1', '--terminals']);
    b.answerWith(args => (args.includes('--terminals') ? { code: 2, stdout: '', stderr: 'muwi board: 모르는 옵션 --terminals' } : { code: 0, stdout: 'ok', stderr: '' }));
    const old = JSON.parse((await exec({ command: muwi, args: ['board'] })).text);
    assert.deepEqual([old.code, old.stdout], [0, 'ok']);
    assert.deepEqual(b.ran.slice(-2), [['board', '--terminals'], ['board']]);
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
    for (const p of ['/..%2Fpackage.json', '/package.json', '/.web.json', '/imports.js', '/nothing.js']) assert.equal((await call(b.port, p)).status, 404, p);
  } finally {
    b.server.closeAll();
  }
});

test('기록 폴더가 바뀌면 페이지에 알린다 (서버가 쓰는 .web.* 파일은 빼고)', async () => {
  const b = await bench();
  try {
    const got = await new Promise<string>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: b.port, path: `/api/events?t=${TOKEN}`, headers: { host: `127.0.0.1:${b.port}` } }, res => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', c => {
          text += c;
          // 폴더를 막 만든 것이 먼저 알려질 수 있다 (macOS). w1이 나올 때까지 듣는다
          if (text.includes('w1')) {
            resolve(text);
            req.destroy();
          }
        });
      });
      req.on('error', e => (e.message.includes('socket hang up') ? null : reject(e)));
      req.end();
      setTimeout(() => {
        fs.writeFileSync(path.join(b.dir, '.web.log'), 'x');
        fs.mkdirSync(path.join(b.dir, 'w1'), { recursive: true });
        fs.writeFileSync(path.join(b.dir, 'w1', 'events.jsonl'), '{}\n');
      }, 200);
      setTimeout(() => reject(new Error('no change event')), 5000);
    });
    assert.match(got, /w1/);
    assert.doesNotMatch(got, /\.web\.log/);
  } finally {
    b.server.closeAll();
  }
});

test('muwi web: 서버를 뒤에서 띄우고, 다시 부르면 떠 있는 것을 쓰고, stop으로 끈다. 토큰과 포트는 그대로 남는다', async () => {
  const dir = tmp('life');
  writeState(dir, { port: 0, token: TOKEN });
  const s = await ensureServer(dir);
  try {
    assert.equal(s.started, true);
    assert.equal(s.token, TOKEN);
    assert.ok(s.port > 0);
    assert.equal((await ping(s.port))?.pid, s.pid);
    // 토큰이 든 파일은 나만 읽는다
    if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(dir, '.web.json')).mode & 0o077, 0);
    const again = await ensureServer(dir);
    assert.deepEqual([again.started, again.pid], [false, s.pid]);
  } finally {
    assert.equal(await stopServer(dir), true);
  }
  assert.equal(await running(dir), null);
  assert.deepEqual(readState(dir), { port: s.port, token: TOKEN });
  assert.equal(await stopServer(dir), false);
});
