// Orca 터미널 연결: 코어의 터미널 연결 규격을 Orca의 CLI로 채우는지 본다. orca는 흉내 낸 스크립트를 쓴다 ($MUWI_ORCA)
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { readEvents } from '@muwi/core/store';
import { commandLine, shellQuote } from '../src/orca.ts';
import orcaTerminals from '../src/terminals.ts';

/**
 * orca를 흉내 내는 스크립트. 받은 인자를 한 줄에 하나씩(JSON) 적어 두고 정해 둔 답을 한다.
 * answers: 명령(앞 두 낱말)마다 돌려줄 답. 배열이면 부를 때마다 하나씩 쓴다
 */
function fakeOrca(answers: Record<string, unknown>) {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'muwi-fake-orca-'));
  const log = path.join(bin, 'calls.log');
  const state = path.join(bin, 'state.json');
  fs.writeFileSync(state, JSON.stringify(answers));
  fs.writeFileSync(
    path.join(bin, 'orca.cjs'),
    `const fs = require('fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n');
const all = JSON.parse(fs.readFileSync(${JSON.stringify(state)}, 'utf8'));
const key = args.slice(0, 2).join(' ');
let answer = all[key];
if (Array.isArray(answer)) { const first = answer.shift(); fs.writeFileSync(${JSON.stringify(state)}, JSON.stringify(all)); answer = first; }
if (answer === undefined) { console.log(JSON.stringify({ ok: false, error: { code: 'unknown', message: 'no answer for ' + key } })); process.exit(1); }
if (answer === 'down') { console.error('Orca is not running'); process.exit(1); }
console.log(JSON.stringify(answer));
process.exit(answer.ok ? 0 : 1);
`,
  );
  const env = { ...process.env, MUWI_ORCA: path.join(bin, 'orca.cjs') };
  const calls = (): string[][] => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map(l => JSON.parse(l)) : []);
  return { env, calls, done: () => fs.rmSync(bin, { recursive: true, force: true }) };
}

/** @muwi/orca의 muwi 명령 (npm이 거는 이름은 muwi-orca): Orca 터미널 연결을 붙인 muwi */
const CLI = path.resolve(import.meta.dirname, '../bin/muwi.js');

const ok = (result: unknown) => ({ ok: true, result });
const fail = (code: string, message: string) => ({ ok: false, error: { code, message } });

test('이 터미널과 주소: Orca 터미널 안에서만 자리를 알고, term_로 시작하는 주소만 자기 것이다', () => {
  assert.deepEqual(orcaTerminals.place({ ORCA_TERMINAL_HANDLE: 'term_a1', ORCA_PANE_KEY: 'tab1:leaf1' }), { terminal: 'term_a1', pane: 'tab1:leaf1' });
  assert.equal(orcaTerminals.place({ HC_TERMINAL_ID: 't3' }), null);
  assert.equal(orcaTerminals.owns!('term_0e0b6071-0ce8-4c65-a35a-7478e434480e'), true);
  assert.equal(orcaTerminals.owns!('t3c'), false);
  assert.equal(orcaTerminals.owns!('machine/t7'), false);
});

test('목록: 붙어 있는 터미널에 에이전트 상태를 칸 키로 잇는다. 상태를 모르는 터미널은 none이라고 하지 않는다', () => {
  const f = fakeOrca({
    'terminal list': ok({
      terminals: [
        { handle: 'term_a', tabId: 'tab1', leafId: 'l1', connected: true },
        { handle: 'term_b', tabId: 'tab1', leafId: 'l2', connected: true },
        { handle: 'term_c', tabId: 'tab2', leafId: 'l3', connected: true },
        { handle: 'term_gone', tabId: 'tab3', leafId: 'l4', connected: false },
      ],
    }),
    'agent list': ok({ agents: [{ paneKey: 'tab1:l1', state: 'working' }, { paneKey: 'tab1:l2', state: 'waiting' }, { paneKey: 'tab9:l9', state: 'done' }] }),
  });
  try {
    assert.deepEqual(orcaTerminals.list!(f.env), [{ terminal: 'term_a', agent: 'working' }, { terminal: 'term_b', agent: 'blocked' }, { terminal: 'term_c' }]);
    assert.deepEqual(f.calls(), [['terminal', 'list', '--json'], ['agent', 'list', '--json']]);
  } finally {
    f.done();
  }
});

test('목록: Orca가 꺼져 있으면 null (아무 세션도 닫혔다고 하지 않는다). 에이전트 목록만 못 받으면 터미널만 준다', () => {
  const down = fakeOrca({ 'terminal list': 'down' });
  const noAgents = fakeOrca({ 'terminal list': ok({ terminals: [{ handle: 'term_a', tabId: 't', leafId: 'l', connected: true }] }), 'agent list': 'down' });
  try {
    assert.equal(orcaTerminals.list!(down.env), null);
    assert.deepEqual(orcaTerminals.list!(noAgents.env), [{ terminal: 'term_a' }]);
  } finally {
    down.done();
    noAgents.done();
  }
});

test('띄우기: 옆·아래는 부른 칸을 나누고 놓았다고 알린다. 새 탭은 부른 터미널의 작업 공간에 연다', () => {
  const f = fakeOrca({
    'terminal split': [ok({ split: { handle: 'term_new1' } }), ok({ split: { handle: 'term_new2' } })],
    'terminal create': ok({ terminal: { handle: 'term_new3', surface: 'visible' } }),
  });
  const env = { ...f.env, ORCA_TERMINAL_HANDLE: 'term_me', ORCA_WORKTREE_ID: 'repo::/w' };
  const o = { cwd: '/w/sub dir', name: 'impl', argv: ['claude', '첫 줄\n둘째 줄'], env: { MUWI_WORK: 'shop', MUWI_NODE: 'impl' } };
  try {
    assert.deepEqual(orcaTerminals.launch!({ ...o, spot: 'beside', near: 'term_me' }, env), { terminal: 'term_new1', name: 'impl', placed: true });
    assert.deepEqual(orcaTerminals.launch!({ ...o, spot: 'below', near: 'term_me' }, env), { terminal: 'term_new2', name: 'impl', placed: true });
    assert.deepEqual(orcaTerminals.launch!({ ...o, spot: 'tab', near: 'term_me' }, env), { terminal: 'term_new3', name: 'impl', placed: true });
    const command = commandLine(o.cwd, o.argv, o.env);
    assert.deepEqual(f.calls(), [
      ['terminal', 'split', '--terminal', 'term_me', '--direction', 'horizontal', '--command', command, '--keep-open', '--json'],
      ['terminal', 'split', '--terminal', 'term_me', '--direction', 'vertical', '--command', command, '--keep-open', '--json'],
      ['terminal', 'create', '--worktree', 'id:repo::/w', '--title', 'impl', '--command', command, '--keep-open', '--json'],
    ]);
  } finally {
    f.done();
  }
});

test('띄우기: 놓을 곳이 없으면 탭으로 열되 놓았다고 하지 않는다. Orca가 모르는 작업 공간이면 폴더, 지금 보이는 작업 공간 순서로 해 본다', () => {
  const f = fakeOrca({
    'terminal create': [
      fail('selector_not_found', 'No worktree matches id:gone'),
      fail('selector_not_found', 'No worktree matches path:/w'),
      ok({ terminal: { handle: 'term_bg' } }),
    ],
  });
  try {
    const r = orcaTerminals.launch!({ cwd: '/w', name: 'review', argv: ['codex'], env: {} }, { ...f.env, ORCA_WORKTREE_ID: 'gone' });
    assert.deepEqual(r, { terminal: 'term_bg', name: 'review', placed: false });
    assert.deepEqual(
      f.calls().map(c => c[3]),
      ['id:gone', 'path:/w', 'active'],
    );
  } finally {
    f.done();
  }
});

test('띄우기: 다른 실패는 그대로 알린다', () => {
  const f = fakeOrca({ 'terminal split': fail('runtime_unavailable', 'Orca is not running') });
  try {
    assert.throws(() => orcaTerminals.launch!({ cwd: '/w', name: 'x', argv: ['claude'], env: {}, spot: 'beside', near: 'term_me' }, f.env), /Orca is not running/);
  } finally {
    f.done();
  }
});

test('보내기·읽기·닫기', () => {
  const f = fakeOrca({
    'terminal send': [ok({ send: {} }), fail('runtime_unavailable', 'no')],
    'terminal read': [ok({ terminal: { handle: 'term_a', status: 'running', tail: ['> 안녕', '  working…'] } }), fail('terminal_not_found', 'gone')],
    'terminal close': ok({ close: { handle: 'term_a', ptyKilled: true } }),
  });
  try {
    assert.equal(orcaTerminals.send!('term_a', '이어서 해줘', f.env), true);
    assert.equal(orcaTerminals.send!('term_a', '이어서 해줘', f.env), false);
    assert.equal(orcaTerminals.read!('term_a', f.env), '> 안녕\n  working…');
    assert.equal(orcaTerminals.read!('term_a', f.env), null);
    assert.equal(orcaTerminals.close!('term_a', f.env), true);
    assert.deepEqual(f.calls()[0], ['terminal', 'send', '--terminal', 'term_a', '--text', '이어서 해줘', '--enter', '--json']);
    assert.deepEqual(f.calls()[2], ['terminal', 'read', '--terminal', 'term_a', '--screen', '--json']);
    assert.deepEqual(f.calls()[4], ['terminal', 'close', '--terminal', 'term_a', '--json']);
  } finally {
    f.done();
  }
});

test('Orca 터미널에 칠 명령: 셸이 폴더, 환경 변수, 인자를 그대로 받는다 (따옴표, 줄바꿈, 한글)', { skip: process.platform === 'win32' ? 'Windows에는 bash가 없을 수 있다' : false }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "muwi orca 'q' "));
  try {
    const args = ['한 줄', "it's", '두\n줄!', '$HOME `x` "y"', 'tab\there', ''];
    const line = commandLine(dir, [process.execPath, '-e', 'console.log(JSON.stringify({ cwd: process.cwd(), work: process.env.MUWI_WORK, args: process.argv.slice(1) }))', ...args], { MUWI_WORK: "a b'c" });
    // 한 줄로 친다 (줄바꿈이 있으면 셸이 이어지는 줄을 기다린다)
    assert.equal(line.includes('\n'), false);
    const r = spawnSync('bash', ['-c', line], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), { cwd: fs.realpathSync(dir), work: "a b'c", args });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('따옴표: 셸이 그대로 읽을 수 있는 낱말은 감싸지 않는다', () => {
  assert.equal(shellQuote('claude'), 'claude');
  assert.equal(shellQuote('/a/b-c.d'), '/a/b-c.d');
  assert.equal(shellQuote(''), "''");
  assert.equal(shellQuote('a b'), "'a b'");
  assert.equal(shellQuote("it's"), "'it'\\''s'");
  assert.equal(shellQuote('a\nb'), "$'a\\nb'");
});

test('@muwi/orca의 muwi: Orca 터미널 안에서 muwi run이 부른 칸을 나눠 띄우고 맡긴 노드를 적는다', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muwi-orca-'));
  const f = fakeOrca({ 'terminal split': ok({ split: { handle: 'term_new' } }) });
  const env = { MUWI_ORCA: f.env.MUWI_ORCA, PATH: process.env.PATH, HOME: dir, MUWI_DIR: dir, MUWI_SESSION: 'lead', ORCA_TERMINAL_HANDLE: 'term_me', ORCA_WORKTREE_ID: 'repo::/w' } as NodeJS.ProcessEnv;
  const muwi = (args: string[]) => spawnSync(process.execPath, [CLI, ...args], { env, encoding: 'utf8' });
  try {
    assert.equal(muwi(['plan', '--work', 'w', '{"nodes":[{"id":"impl","title":"구현","run":"session","show":"pane"}]}']).status, 0);
    const r = muwi(['run', 'impl', '해줘', '--cwd', dir]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /새 세션을 띄웠어요: impl \(term_new\) → 노드 impl · pane/);
    const split = f.calls().find(c => c[1] === 'split')!;
    assert.deepEqual(split.slice(0, 6), ['terminal', 'split', '--terminal', 'term_me', '--direction', 'horizontal']);
    // 맡은 작업과 노드를 환경 변수로 넘긴다
    assert.match(split[7], /^cd .+ && exec env .*MUWI_RUN_WORK=w.*MUWI_RUN_NODE=impl/);
    assert.deepEqual(readEvents(dir, 'w').filter(e => e.type === 'spawn').map(e => [(e as any).terminal, (e as any).from]), [['term_new', 'term_me']]);
  } finally {
    f.done();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
