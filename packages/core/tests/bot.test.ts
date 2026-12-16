// 봇: 봇 폴더 만들기, 봇 세션 띄우기, 요청을 새 세션에 넘기기, board에 봇과 넘긴 작업 붙이기.
// 터미널 연결은 시험용 연결을 쓴다 (fake-terminals.ts)
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { calls } from './fake-terminals.ts';

const CLI = path.resolve(import.meta.dirname, '../src/cli.ts');
const FAKE = path.resolve(import.meta.dirname, 'fake-terminals.ts');

function bench() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muwi-bot-'));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'muwi-bot-cwd-'));
  const log = path.join(dir, 'terminals.log');
  const muwi = (args: string[], env: Record<string, string> = {}) => {
    const r = spawnSync(process.execPath, [CLI, ...args], {
      env: { PATH: process.env.PATH ?? '', HOME: dir, MUWI_DIR: dir, MUWI_SESSION: 'lead', MUWI_TERMINALS: FAKE, FAKE_TERMINALS_LOG: log, TEST_PLACE: 't2', ...env },
      cwd, encoding: 'utf8',
    });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  return { dir, cwd, muwi, did: () => calls(log) };
}

test('muwi bot new: 기록 폴더의 .bots/<이름>에 봇 폴더와 맡은 일(AGENTS.md)을 만든다. 작업 목록에는 나오지 않는다', () => {
  const { dir, muwi } = bench();
  const r = muwi(['bot', 'new', 'dispatch', '--about', '요청을 나눠 새 세션에 넘긴다']);
  assert.equal(r.code, 0, r.err);
  const folder = path.join(dir, '.bots', 'dispatch');
  assert.match(r.out, /봇을 만들었어요: dispatch/);
  assert.match(fs.readFileSync(path.join(folder, 'AGENTS.md'), 'utf8'), /^# dispatch\n\n요청을 나눠 새 세션에 넘긴다\n[\s\S]*muwi bot hand <작업 이름>/);
  for (const f of ['CLAUDE.md', 'GEMINI.md', 'QWEN.md']) assert.equal(fs.readFileSync(path.join(folder, f), 'utf8'), '@AGENTS.md\n');
  assert.equal(JSON.parse(fs.readFileSync(path.join(folder, 'bot.json'), 'utf8')).about, '요청을 나눠 새 세션에 넘긴다');
  assert.match(muwi(['bot', 'new', 'dispatch']).err, /이미 있는 봇이에요/);
  assert.match(muwi(['bot', 'new', 'Bad Name']).err, /봇 이름은 영문 소문자로/);
  assert.match(muwi(['bot', 'list']).out, /^dispatch  요청을 나눠 새 세션에 넘긴다  \(넘긴 작업 0개\)/);
  assert.deepEqual(JSON.parse(muwi(['board']).out).works, []);
});

test('muwi bot start: 봇 폴더에서 첫 말 없이 봇 세션을 띄우고(기본은 놓지 않고 뒤에서) 봇 이름을 환경 변수로 넘긴다. 떠 있으면 다시 띄우지 않는다', () => {
  const { dir, muwi, did } = bench();
  muwi(['bot', 'new', 'dispatch']);
  const r = muwi(['bot', 'start', 'dispatch']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /봇을 띄웠어요: dispatch \(t7\)\n/);
  const [launch, ...rest] = did();
  assert.equal(rest.filter(c => c.do === 'arrange').length, 0);
  assert.deepEqual(launch.argv, ['claude']);
  assert.equal(launch.env.MUWI_BOT, 'dispatch');
  assert.equal(fs.realpathSync(launch.cwd), fs.realpathSync(path.join(dir, '.bots', 'dispatch')));
  muwi(['bot', 'new', 'tabbed']);
  muwi(['bot', 'start', 'tabbed', '--show', 'tab']);
  assert.equal(did().filter(c => c.do === 'arrange').at(-1)!.spot, 'tab');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, '.bots', 'dispatch', 'bot.json'), 'utf8')).terminal, 't7');
  // 첫 말을 받는 옵션도 함께 뺀다
  muwi(['bot', 'new', 'other']);
  muwi(['bot', 'start', 'other', '--agent', 'gemini']);
  assert.deepEqual(did().filter(c => c.do === 'launch').at(-1)!.argv, ['gemini']);
  assert.match(muwi(['bot', 'start', 'dispatch'], { FAKE_TERMINALS_LIVE: JSON.stringify([{ terminal: 't7', agent: 'idle' }]) }).err, /이미 떠 있어요/);
  assert.match(muwi(['bot', 'start', 'nobody']).err, /없는 봇이에요: nobody. 있는 봇: dispatch, other/);
});

test('muwi bot hand: 요청과 작업 이름을 새 세션에 넘기고 봇 장부에 남긴다. board는 넘긴 작업에 봇을 붙이고 봇 목록을 준다', () => {
  const { dir, cwd, muwi, did } = bench();
  muwi(['bot', 'new', 'dispatch']);
  muwi(['bot', 'start', 'dispatch']);
  // 봇 세션에서 부른다 (봇 세션은 MUWI_BOT을 받는다)
  const r = muwi(['bot', 'hand', 'shop-BUG-1', 'BUG-1 고쳐줘', '--show', 'pane', '--cwd', cwd], { MUWI_BOT: 'dispatch', FAKE_LAUNCH: 't8', TEST_PLACE: 't7' });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /넘겼어요: shop-BUG-1 → shop-bug-1 \(t8\) · pane/);
  const launch = did().filter(c => c.do === 'launch').at(-1)!;
  assert.equal(launch.argv[0], 'claude');
  assert.match(launch.argv[1], /^BUG-1 고쳐줘\n\n\(muwi\) dispatch 봇이 넘긴 일이에요. 이 일의 작업 이름은 shop-BUG-1예요. 계획은 muwi plan --work shop-BUG-1로 적어요.$/);
  assert.equal(launch.env.MUWI_RUN, undefined);
  const row = JSON.parse(fs.readFileSync(path.join(dir, '.bots', 'dispatch', 'handed.jsonl'), 'utf8'));
  assert.equal(row.work, 'shop-BUG-1');
  assert.equal(row.terminal, 't8');
  // 새 세션이 그 작업 이름으로 계획을 적으면 그 작업이 봇 아래에 나온다
  muwi(['plan', '--work', 'shop-BUG-1', '--request', 'BUG-1 고쳐줘', JSON.stringify({ title: '고치기', nodes: [{ id: 'fix', title: '고치기' }] })], { MUWI_SESSION: 'worker' });
  muwi(['plan', '--work', 'mine', '--request', '직접 시킨 일', JSON.stringify({ title: '직접', nodes: [{ id: 'a', title: 'a' }] })], { MUWI_SESSION: 'me' });
  const board = JSON.parse(muwi(['board']).out);
  assert.equal(board.works.find((w: any) => w.work === 'shop-BUG-1').bot, 'dispatch');
  assert.equal(board.works.find((w: any) => w.work === 'mine').bot, undefined);
  assert.deepEqual(board.bots, [{ name: 'dispatch', terminal: 't7', works: ['shop-BUG-1'] }]);
  assert.match(muwi(['bot', 'list']).out, /dispatch  \(넘긴 작업 1개 · 터미널 t7\)/);
});

test('muwi bot hand: 이 터미널에 띄운 봇이면 그 봇으로 안다. 어느 봇인지 모르면 장부에 적지 않고 실패한다', () => {
  const { dir, muwi } = bench();
  muwi(['bot', 'new', 'dispatch']);
  muwi(['bot', 'start', 'dispatch']);
  assert.equal(muwi(['bot', 'hand', 'w1', '해줘'], { TEST_PLACE: 't7', FAKE_LAUNCH: 't9' }).code, 0);
  assert.equal(fs.readFileSync(path.join(dir, '.bots', 'dispatch', 'handed.jsonl'), 'utf8').trim().split('\n').length, 1);
  assert.match(muwi(['bot', 'hand', 'w2', '해줘'], { TEST_PLACE: 't2' }).err, /어느 봇이 넘기는지 알 수 없어요/);
  assert.match(muwi(['bot', 'hand', 'w2', '해줘', '--bot', 'nobody']).err, /없는 봇이에요/);
  assert.match(muwi(['bot', 'hand', 'bad name', '해줘', '--bot', 'dispatch']).err, /작업 이름에는/);
  assert.match(muwi(['bot', 'hand', 'w2', '--bot', 'dispatch']).err, /사용법: muwi bot hand/);
  assert.match(muwi(['bot', 'hand', 'w2', '해줘', '--bot', 'dispatch'], { FAKE_LAUNCH_FAIL: '안 됨' }).err, /새 세션을 띄우지 못했어요: 안 됨/);
  assert.equal(fs.readFileSync(path.join(dir, '.bots', 'dispatch', 'handed.jsonl'), 'utf8').trim().split('\n').length, 1);
  assert.match(muwi(['bot', 'what']).err, /사용법: muwi bot new/);
});

test('muwi bot hand: 넘겼는데 아직 계획이 없는 작업은 board의 starting에 나오고, 계획을 적으면 빠진다. 같은 작업을 여러 봇이 넘겼으면 나중 봇이다', () => {
  const { dir, muwi } = bench();
  muwi(['bot', 'new', 'one']);
  muwi(['bot', 'new', 'two']);
  assert.equal(muwi(['bot', 'hand', 'w1', '해줘', '--bot', 'one']).code, 0);
  let bots = JSON.parse(muwi(['board']).out).bots;
  assert.deepEqual(bots[0].starting.map((x: any) => [x.work, x.terminal, x.task]), [['w1', 't7', '해줘']]);
  // 깨진 줄은 건너뛴다
  fs.appendFileSync(path.join(dir, '.bots', 'one', 'handed.jsonl'), '{깨진 줄\n');
  assert.equal(muwi(['bot', 'hand', 'w1', '이어서 해줘', '--bot', 'two']).code, 0);
  muwi(['plan', '--work', 'w1', '--request', '해줘', JSON.stringify({ title: 't', nodes: [{ id: 'a', title: 'a' }] })], { MUWI_SESSION: 'worker' });
  const board = JSON.parse(muwi(['board']).out);
  assert.equal(board.works[0].bot, 'two');
  bots = board.bots;
  assert.deepEqual(bots.map((b: any) => [b.name, b.works, b.starting]), [['one', [], undefined], ['two', ['w1'], undefined]]);
});

test('muwi bot hand: 봇 폴더에서 --cwd 없이 넘기지 않는다. 봇 이름이 아닌 --bot과 하위 명령이 받지 않는 옵션은 오류다', () => {
  const { dir, muwi } = bench();
  muwi(['bot', 'new', 'dispatch']);
  const spawnIn = (cwd: string, args: string[]) => spawnSync(process.execPath, [CLI, ...args], {
    env: { PATH: process.env.PATH ?? '', HOME: dir, MUWI_DIR: dir, MUWI_SESSION: 'lead', MUWI_TERMINALS: FAKE, TEST_PLACE: 't2', MUWI_BOT: 'dispatch' }, cwd, encoding: 'utf8',
  });
  assert.match(spawnIn(path.join(dir, '.bots', 'dispatch'), ['bot', 'hand', 'w1', '해줘']).stderr, /--cwd <폴더>로 주세요/);
  assert.equal(spawnIn(path.join(dir, '.bots', 'dispatch'), ['bot', 'hand', 'w1', '해줘', '--cwd', os.tmpdir()]).status, 0);
  assert.match(muwi(['bot', 'hand', 'w1', '해줘', '--bot', '../x']).err, /봇 이름은 영문 소문자로/);
  assert.match(muwi(['bot', 'list', '--show', 'tab']).err, /muwi bot list는 --show를 받지 않아요/);
  assert.match(muwi(['bot', 'new', 'x', '--cwd', '/tmp']).err, /muwi bot new는 --cwd를 받지 않아요/);
});

test('muwi bot hand: 첫 말을 보내지 못했으면 그 터미널과 붙여 넣을 말을 알린다', () => {
  const { muwi } = bench();
  muwi(['bot', 'new', 'dispatch']);
  const r = muwi(['bot', 'hand', 'w1', '해줘', '--bot', 'dispatch', '--agent', 'kimi'], { FAKE_SEND_FAIL: '1' });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /맡길 일이 아직 전달되지 않았어요. 그 터미널\(t7\)[\s\S]*해줘\n\n\(muwi\) dispatch 봇이 넘긴 일이에요/);
});

test('muwi bot start --inline: 이 터미널에서 봇 세션을 돌리고 이 터미널을 봇의 터미널로 적는다. --agent는 기억한다', () => {
  const { dir, muwi } = bench();
  muwi(['bot', 'new', 'dispatch']);
  const r = muwi(['bot', 'start', 'dispatch', '--inline', '--agent', `${process.execPath} -e process.stdout.write(process.env.MUWI_BOT+':'+process.cwd())`]);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, `dispatch:${fs.realpathSync(path.join(dir, '.bots', 'dispatch'))}`);
  const bot = JSON.parse(fs.readFileSync(path.join(dir, '.bots', 'dispatch', 'bot.json'), 'utf8'));
  assert.equal(bot.terminal, 't2');
  assert.match(bot.agent, /-e process/);
  // 다음 start는 기억한 도구로 띄운다
  const again = muwi(['bot', 'start', 'dispatch', '--inline']);
  assert.equal(again.out, r.out);
});

test('muwi bot ask: 봇 세션이 떠 있으면 그 터미널에 보내고, 꺼져 있으면 그 말을 첫 말로 봇을 띄운다', () => {
  const { dir, muwi } = bench();
  muwi(['bot', 'new', 'dispatch']);
  const first = muwi(['bot', 'ask', 'dispatch', '--', 'BUG-1 고쳐줘'], { FAKE_LAUNCH: 't9' });
  assert.equal(first.code, 0, first.err);
  assert.match(first.out, /dispatch 봇을 띄우고 말했어요 \(t9\)/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, '.bots', 'dispatch', 'bot.json'), 'utf8')).terminal, 't9');
  const again = muwi(['bot', 'ask', 'dispatch', '--', '하나 더'], { FAKE_TERMINALS_LIVE: JSON.stringify([{ terminal: 't9', agent: 'idle' }]) });
  assert.equal(again.code, 0, again.err);
  assert.match(again.out, /dispatch 봇에게 보냈어요 \(t9\)/);
  // 터미널은 살아 있는데 에이전트가 끝났으면 다시 띄운다
  const shell = muwi(['bot', 'ask', 'dispatch', '--', '셋'], { FAKE_TERMINALS_LIVE: JSON.stringify([{ terminal: 't9', agent: 'none' }]), FAKE_LAUNCH: 'ta' });
  assert.match(shell.out, /띄우고 말했어요 \(ta\)/);
  assert.match(muwi(['bot', 'ask', 'dispatch']).err, /사용법: muwi bot ask/);
});
