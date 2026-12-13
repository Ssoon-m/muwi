// 세션이 살아 있는지와 맡은 노드: 훅(세션 시작·끝, 말을 걸고 끝낸 때), 세션 파일(같은 터미널의 더 늦은 세션), 터미널 연결의 목록을 합쳐 본다.
// 터미널 연결은 시험용 연결을 쓴다 (fake-terminals.ts). 특정 멀티플렉서에 기대지 않는다
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { handleHook } from '../src/hook.ts';
import { sessionStates } from '../src/live.ts';
import { markBg, markNode } from '../src/node.ts';
import { setTerminals } from '../src/plugins.ts';
import { agentOf, parsePs, setProcessTable, type ProcRow } from '../src/proc.ts';
import { attach, readSession, touchSession } from '../src/session.ts';
import { appendEvent, clock, readEvents, writePlan, type NodeStatus, type Plan } from '../src/store.ts';
import { PAST_DAYS, loadBoard, loadView } from '../src/view.ts';
import { calls, fakeTerminals } from './fake-terminals.ts';

setTerminals(fakeTerminals);
const ROOT = path.resolve(import.meta.dirname, '..');
const CLI = path.resolve(ROOT, 'src/cli.ts');
const FAKE = path.resolve(import.meta.dirname, 'fake-terminals.ts');
const ENV = {} as NodeJS.ProcessEnv;
const T0 = Date.parse('2026-11-22T05:00:00.000Z');
const at = (min: number) => { clock.now = () => new Date(T0 + min * 60_000); };
/** 터미널 연결이 알려 줄 살아 있는 터미널들 */
const live = (list: { terminal: string; agent?: string }[]) => ({ FAKE_TERMINALS_LIVE: JSON.stringify(list) }) as NodeJS.ProcessEnv;
const inTerminal = (t: string) => ({ TEST_PLACE: t }) as NodeJS.ProcessEnv;

function setup(nodes: { id: string; after?: string[] }[], work = 'w1') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muwi-live-'));
  at(0);
  const plan: Plan = {
    work, createdAt: new Date(T0).toISOString(), updatedAt: new Date(T0).toISOString(),
    nodes: nodes.map(n => ({ id: n.id, title: n.id, after: n.after ?? [], status: 'todo' as NodeStatus })),
  };
  writePlan(dir, plan);
  appendEvent(dir, work, { type: 'plan', by: 'ai', first: true, added: plan.nodes.map(n => n.id), removed: [], changed: [] }, 'lead');
  attach(dir, 'lead', work, ENV);
  const node = (id: string, status: NodeStatus, session: string, note?: string) => {
    assert.ok(markNode(dir, work, id, status, note, session, ENV));
    attach(dir, session, work, ENV);
  };
  const hook = (payload: Record<string, unknown>, session: string, env: NodeJS.ProcessEnv = ENV) =>
    handleHook('claude', { session_id: session, ...payload }, dir, 'record', env, ROOT);
  const view = (env: NodeJS.ProcessEnv = ENV) => loadView(dir, work, env)!;
  return { dir, work, node, hook, view };
}

test('세션이 닫혔는지: 훅이 끝났다고 했거나, 같은 터미널에 더 늦게 시작한 세션이 있거나, 터미널이 없거나 에이전트가 돌지 않으면 닫힌 것', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muwi-live-'));
  at(0);
  touchSession(dir, 'ended', { endedAt: new Date(T0 + 5 * 60_000).toISOString() }, inTerminal('t1'));
  touchSession(dir, 'gone', {}, inTerminal('t3'));      // 터미널을 닫았다
  touchSession(dir, 'shell', {}, inTerminal('t4'));     // 에이전트를 끝내고 셸만 남았다
  touchSession(dir, 'cleared', {}, inTerminal('t5'));   // 같은 터미널에서 /clear 하고 다른 대화를 시작했다
  touchSession(dir, 'alive', {}, inTerminal('t6'));     // 그대로 돌고 있다
  touchSession(dir, 'unknown', {}, ENV);                // 터미널을 모른다. 훅이 알려 준 것만 본다
  at(1);
  touchSession(dir, 'someone-else', {}, inTerminal('t5'));
  const keys = ['ended', 'gone', 'shell', 'cleared', 'alive', 'unknown'];
  const s = sessionStates(dir, keys, live([{ terminal: 't4', agent: 'none' }, { terminal: 't5' }, { terminal: 't6', agent: 'working' }]));
  assert.deepEqual([...s.closed.keys()].sort(), ['cleared', 'ended', 'gone', 'shell']);
  assert.equal(s.closed.get('ended'), T0 + 5 * 60_000);
  assert.equal(s.status.get('alive'), 'working');
  // 터미널 목록을 물어보지 못했으면 터미널로는 닫혔다고 하지 않는다 (훅과 세션 파일로 아는 것만)
  const blind = sessionStates(dir, keys, ENV);
  assert.deepEqual([...blind.closed.keys()].sort(), ['cleared', 'ended']);
});

test('터미널 연결 없이도 훅으로 세션이 일하는지 기다리는지 안다: 사람이 말을 걸면 일하는 중, 말을 끝내면 멈춤, 세션이 끝나면 닫힘', () => {
  const s = setup([{ id: 'a' }]);
  at(1); s.hook({ hook_event_name: 'SessionStart', source: 'startup' }, 'lead'); s.node('a', 'doing', 'lead');
  s.hook({ hook_event_name: 'UserPromptSubmit' }, 'lead');
  assert.deepEqual([s.view().state, s.view().nodes[0].quiet], ['doing', undefined]);
  // 노드를 끝냈다고 적지 않은 채 말을 끝냈다
  s.hook({ hook_event_name: 'Stop' }, 'lead');
  assert.deepEqual([s.view().state, s.view().nodes[0].quiet], ['waiting', 'stopped']);
  // 서브에이전트가 끝난 것은 세션의 차례가 아니다
  s.hook({ hook_event_name: 'UserPromptSubmit' }, 'lead');
  s.hook({ hook_event_name: 'Stop', agent_id: 'sub-1' }, 'lead');
  assert.equal(s.view().nodes[0].quiet, undefined);
  // 세션을 닫았다
  at(9); s.hook({ hook_event_name: 'SessionEnd', reason: 'prompt_input_exit' }, 'lead');
  assert.equal(readSession(s.dir, 'lead')!.endedAt, new Date(T0 + 9 * 60_000).toISOString());
  assert.deepEqual([s.view().state, s.view().nodes[0].closed], ['stalled', true]);
});

test('하던 세션이 닫힌 노드는 "세션이 닫힘"으로 보이고, 시간은 거기서 멈추고, 작업은 맨 위에서 내려온다', () => {
  const s = setup([{ id: 'impl' }, { id: 'pr', after: ['impl'] }]);
  at(1); touchSession(s.dir, 'worker', {}, inTerminal('t3')); s.node('impl', 'doing', 'worker');
  at(4); touchSession(s.dir, 'worker', {}, inTerminal('t3')); // 세션이 마지막으로 무언가를 한 때
  at(60);
  const alive = live([{ terminal: 't3', agent: 'working' }]);
  const dead = live([]);
  let v = s.view(alive);
  assert.deepEqual([v.state, v.nodes[0].closed, v.nodes[0].spentMs / 60_000], ['doing', undefined, 59]);
  // 터미널을 닫았다: 상태는 그대로 두고(끝났는지 모른다) 닫혔다고만 표시한다. 시간은 마지막으로 본 때까지
  v = s.view(dead);
  assert.deepEqual([v.state, v.nodes[0].status, v.nodes[0].closed, v.nodes[0].spentMs / 60_000], ['stalled', 'doing', true, 3]);
  // 닫힌 세션이 남긴 "응답 대기"는 작업을 맨 위로 올리지 않는다
  at(61); s.node('impl', 'waiting', 'worker', 'PR 올릴까요?');
  assert.equal(s.view(alive).state, 'waiting');
  assert.equal(s.view(dead).state, 'stalled');
  // 새 대화가 이어받으면 다시 살아난다 (같은 회차를 이어 한다)
  at(62); s.node('impl', 'doing', 'tomorrow');
  v = s.view(dead);
  assert.deepEqual([v.state, v.nodes[0].closed, v.nodes[0].attempts, v.nodes[0].who!.session], ['doing', undefined, 1, 'tomorrow']);
});

test('하는 노드가 없는 작업은 그 세션이 하는 일로 보인다: 일하는 중이면 작업 중, 멈췄으면 응답 대기, 맡은 세션이 없으면 멈춤', () => {
  const s = setup([{ id: 'read' }, { id: 'impl', after: ['read'] }]);
  at(1); touchSession(s.dir, 'lead', {}, inTerminal('t3')); s.node('read', 'doing', 'lead');
  at(2); s.node('read', 'done', 'lead');
  const shown = (env: NodeJS.ProcessEnv) => [s.view(env).state, s.view(env).between];
  const one = (agent: string) => live([{ terminal: 't3', agent }]);
  assert.deepEqual(shown(one('working')), ['doing', 'working']);
  assert.deepEqual(shown(one('done')), ['waiting', 'stopped']);
  assert.deepEqual(shown(one('idle')), ['waiting', 'stopped']);
  assert.deepEqual(shown(one('blocked')), ['waiting', 'asking']);
  assert.deepEqual(shown(live([])), ['stalled', 'gone']);
  // 터미널 연결도 훅도 알려 주지 않았다: 작업 중으로 본다
  assert.deepEqual(shown(ENV), ['doing', 'unknown']);
  // 세션이 다른 작업으로 갔다
  attach(s.dir, 'lead', 'other', ENV);
  assert.deepEqual(shown(one('working')), ['stalled', 'gone']);
});

test('하는 중이라고 적힌 노드도 그 세션이 일을 멈췄으면 멈춘 것으로 보인다. 목록에는 그 세션의 터미널도 준다', () => {
  const s = setup([{ id: 'a' }, { id: 'b' }]);
  at(1); touchSession(s.dir, 'lead', {}, inTerminal('t3')); s.node('a', 'doing', 'lead');
  at(2); touchSession(s.dir, 'worker', {}, inTerminal('t4')); s.node('b', 'doing', 'worker');
  const shown = (env: NodeJS.ProcessEnv) => [s.view(env).state, s.view(env).quiet, ...s.view(env).nodes.map(n => n.quiet)];
  const two = (a: string, b: string) => live([{ terminal: 't3', agent: a }, { terminal: 't4', agent: b }]);
  assert.deepEqual(shown(two('done', 'working')), ['doing', undefined, 'stopped', undefined]);
  assert.deepEqual(shown(two('done', 'blocked')), ['waiting', 'asking', 'stopped', 'asking']);
  const board = loadBoard(s.dir, two('done', 'blocked')).works.find(w => w.work === s.work)!;
  assert.deepEqual(board.active.map(n => [n.id, n.quiet, n.terminal]), [['a', 'stopped', 't3'], ['b', 'asking', 't4']]);
});

test('지난 작업: 끝났거나 멈춘 채로 오래된 작업은 접는다. 살아 있는 세션이 하는 작업은 오래돼도 접지 않는다', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muwi-past-'));
  const make = (work: string, session: string, terminal: string, done: boolean) => {
    writePlan(dir, { work, createdAt: new Date(T0).toISOString(), updatedAt: new Date(T0).toISOString(), nodes: [{ id: 'n', title: 'n', after: [], status: 'todo' }] });
    touchSession(dir, session, {}, inTerminal(terminal));
    markNode(dir, work, 'n', 'doing', undefined, session, ENV);
    if (done) markNode(dir, work, 'n', 'done', undefined, session, ENV), appendEvent(dir, work, { type: 'viewed' }, null);
  };
  at(0);
  make('old-done', 's1', 't1', true);
  make('old-stalled', 's2', 't2', false);
  make('old-live', 's3', 't3', false);
  at(60 * 24 * (PAST_DAYS + 1));
  make('new-done', 's4', 't4', true);
  const board = loadBoard(dir, live([{ terminal: 't3', agent: 'working' }, { terminal: 't4' }]));
  assert.deepEqual(board.works.map(w => `${w.work}:${w.state}:${w.past ? '지난' : '지금'}`), [
    'old-live:doing:지금', 'old-stalled:stalled:지난', 'new-done:done:지금', 'old-done:done:지난',
  ]);
});

/** muwi 명령을 시험용 터미널 연결과 함께 실행한다 */
function bench() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muwi-run-'));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'muwi-run-cwd-'));
  const log = path.join(dir, 'terminals.log');
  const muwi = (args: string[], env: Record<string, string> = {}) => {
    const r = spawnSync(process.execPath, [CLI, ...args], {
      env: { PATH: process.env.PATH ?? '', HOME: dir, MUWI_DIR: dir, MUWI_SESSION: 'lead', MUWI_TERMINALS: FAKE, FAKE_TERMINALS_LOG: log, TEST_PLACE: 't2', MUWI_WAIT_POLL_MS: '50', ...env },
      cwd, encoding: 'utf8',
    });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  const plan = JSON.stringify({ title: '링크 추가', nodes: [{ id: 'read', title: '읽기' }, { id: 'impl', title: '화면 구현', after: ['read'], run: 'session', show: 'pane' }, { id: 'review', title: '리뷰', after: ['impl'], run: 'subagent' }] });
  assert.equal(muwi(['plan', '--work', 'shop-1', '--request', '작업해줘', plan]).code, 0);
  return { dir, cwd, log, muwi, did: () => calls(log) };
}

test('muwi run: 연결에 새 터미널을 띄우게 하고, 맡은 작업과 노드는 환경 변수로 넘기고, 계획에 적은 자리에 놓는다', () => {
  const { dir, cwd, muwi, did } = bench();
  const r = muwi(['run', 'impl', '목록 화면에 링크를 추가해줘']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /새 세션을 띄웠어요: impl \(t7\) → 노드 impl · pane/);
  assert.match(r.out, /기다리려면 muwi wait impl --work shop-1, 화면을 보려면 muwi peek impl --work shop-1/);
  const [launch, arrange] = did();
  assert.equal(launch.do, 'launch');
  assert.equal(launch.name, 'impl');
  assert.ok(launch.cwd === cwd || launch.cwd === fs.realpathSync(cwd));
  assert.equal(launch.argv[0], 'claude');
  assert.match(launch.argv[1], /^목록 화면에 링크를 추가해줘\n\n\(muwi\) 작업 shop-1의 노드 impl\(화면 구현\)를 맡았어요[\s\S]*muwi tell "<결과나 막힌 점>"/);
  assert.equal(launch.env.MUWI_RUN_WORK, 'shop-1');
  assert.equal(launch.env.MUWI_RUN_NODE, 'impl');
  assert.match(launch.env.MUWI_RUN, /^impl-[0-9a-f]{8}$/);
  assert.deepEqual(arrange, { do: 'arrange', terminal: 't7', spot: 'beside', near: 't2' });
  const spawn = readEvents(dir, 'shop-1').find(e => e.type === 'spawn')!;
  assert.deepEqual({ ...spawn, at: '', cwd: '' }, { at: '', cwd: '', session: 'lead', type: 'spawn', id: launch.env.MUWI_RUN, node: 'impl', terminal: 't7', from: 't2', name: 'impl', show: 'pane', task: '목록 화면에 링크를 추가해줘' });
  // 환경 변수를 넘기지 못하는 연결을 위해 그 터미널의 표도 남긴다
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, '.spawns', 't7.json'), 'utf8')), { id: launch.env.MUWI_RUN, work: 'shop-1', node: 'impl' });
  const shown = muwi(['show', 'shop-1']).out;
  assert.match(shown, /impl +화면 구현 +← read +\(새 세션 t7 뜨는 중\)\n +맡긴 말 \(t7\): 목록 화면에 링크를 추가해줘/);
  // 놓을 곳과 띄울 명령은 부르는 쪽이 고른다
  assert.equal(muwi(['run', 'review', '리뷰해줘', '--agent', 'codex --model gpt-x', '--show', 'tab']).code, 0);
  const again = did().filter(c => c.do === 'launch')[1];
  assert.deepEqual(again.argv.slice(0, 1).concat(again.argv.slice(2)), ['codex', '--model', 'gpt-x']);
  assert.equal(did().at(-1)!.spot, 'tab');
  assert.equal(muwi(['run', 'impl', '해줘', '--down']).code, 0);
  assert.equal(did().at(-1)!.spot, 'below');
});

test('muwi run: 터미널 밖이거나, 없는 노드거나, 띄우지 못하면 이유를 말한다. 첫 말이 전달되지 않았으면 그렇다고 알린다', () => {
  const { muwi, did } = bench();
  assert.match(muwi(['run', 'impl', '해줘'], { TEST_PLACE: '' }).err, /시험 연결 터미널 안에서 띄워요/);
  assert.match(muwi(['run', 'nope', '해줘']).err, /없는 노드예요: nope/);
  assert.match(muwi(['run', 'impl']).err, /사용법: muwi run/);
  assert.match(muwi(['run', 'impl', '해줘', '--show', 'window']).err, /--show는 pane 또는 tab/);
  assert.match(muwi(['run', 'impl', '해줘'], { FAKE_LAUNCH_FAIL: '이름이 겹쳐요' }).err, /새 세션을 띄우지 못했어요: 이름이 겹쳐요/);
  assert.match(muwi(['run', 'impl', '해줘'], { FAKE_UNDELIVERED: '1' }).out, /맡길 일이 아직 전달되지 않았어요/);
  assert.equal(did().filter(c => c.do === 'launch').length, 2);
});

test('muwi run: 첫 말을 인자로 받지 못하는 도구는 뜬 뒤에 보낸다. 연결이 셸에 명령을 쳐 넣었으면(running: false) 셸이 받지 않게 보내지 않고 알린다', () => {
  const { muwi, did } = bench();
  assert.equal(muwi(['run', 'impl', '해줘', '--agent', 'kimi']).code, 0);
  assert.equal(did().filter(c => c.do === 'send').length, 1);
  const r = muwi(['run', 'impl', '해줘', '--agent', 'kimi'], { FAKE_NOT_RUNNING: '1' });
  assert.match(r.out, /맡길 일이 아직 전달되지 않았어요/);
  assert.equal(did().filter(c => c.do === 'send').length, 1);
});

test('muwi run으로 뜬 세션은 시작할 때 환경 변수로 맡은 노드를 알고 붙는다. 같은 터미널에서 나중에 시작한 대화는 다시 붙지 않는다', () => {
  const { dir, muwi, did } = bench();
  assert.equal(muwi(['run', 'impl', '구현해줘']).code, 0);
  const env = { ...did()[0].env, TEST_PLACE: 't7' } as NodeJS.ProcessEnv;
  at(1);
  const start = handleHook('claude', { session_id: 'child', hook_event_name: 'SessionStart', source: 'startup' }, dir, 'record', env, ROOT);
  const text = JSON.parse(start.stdout!).hookSpecificOutput.additionalContext as string;
  assert.match(text, /이 세션은 작업 `shop-1`의 노드 `impl`\(화면 구현\)를 맡아서 떴다/);
  assert.match(text, /muwi tell "<결과나 막힌 점>"/);
  assert.equal(readSession(dir, 'child')!.work, 'shop-1');
  const shown = JSON.parse(muwi(['show', 'shop-1', '--json']).out).nodes.find((n: any) => n.id === 'impl');
  assert.deepEqual([shown.status, shown.who.kind, shown.who.session], ['doing', 'session', 'child']);
  // /clear 하고 다른 일을 시작한 대화: 환경 변수는 남아 있지만 이미 붙은 세션이 있다
  at(2);
  const later = handleHook('claude', { session_id: 'unrelated', hook_event_name: 'SessionStart', source: 'clear' }, dir, 'record', env, ROOT);
  assert.doesNotMatch(JSON.parse(later.stdout!).hookSpecificOutput.additionalContext, /이 세션이 맡은 노드/);
  assert.equal(readEvents(dir, 'shop-1').filter(e => e.type === 'join').length, 1);
  // 그 대화가 시작돼서 앞 세션은 닫힌 것으로 보인다 (같은 터미널에 더 늦게 시작한 세션)
  assert.ok(sessionStates(dir, ['child'], ENV).closed.has('child'));
});

test('세션 시작을 알려 주지 않고 환경 변수도 받지 못한 세션: 그 터미널의 표로 첫 muwi 명령에서 맡은 노드에 붙는다. 띄울 때 준 모델을 물려받는다', () => {
  const { muwi } = bench();
  assert.equal(muwi(['run', 'impl', '구현해줘', '--agent', 'codex --model gpt-x']).code, 0);
  const done = muwi(['node', 'impl', 'done', '링크 추가함'], { MUWI_SESSION: 'worker', TEST_PLACE: 't7' });
  assert.equal(done.code, 0, done.err);
  const node = JSON.parse(muwi(['show', 'shop-1', '--json']).out).nodes.find((n: any) => n.id === 'impl');
  assert.deepEqual([node.status, node.who.kind, node.who.session, node.who.model], ['done', 'session', 'worker', 'gpt-x']);
});

test('muwi tell: 맡은 세션은 맡긴 세션의 터미널로 알리고, 맡긴 세션은 노드를 맡은 세션에 말을 보낸다', () => {
  const { dir, muwi, did } = bench();
  assert.equal(muwi(['run', 'impl', '구현해줘']).code, 0);
  const child = { MUWI_SESSION: 'child', TEST_PLACE: 't7', ...did()[0].env };
  const up = muwi(['tell', '링크 추가했어요. PR은 아직'], child);
  assert.equal(up.code, 0, up.err);
  assert.deepEqual(did().at(-1), { do: 'send', terminal: 't2', text: '(muwi) shop-1의 노드 impl에서 알림: 링크 추가했어요. PR은 아직' });
  const down = muwi(['tell', 'impl', '테스트도 돌려 줘']);
  assert.equal(down.code, 0, down.err);
  assert.deepEqual(did().at(-1), { do: 'send', terminal: 't7', text: '테스트도 돌려 줘' });
  assert.deepEqual(readEvents(dir, 'shop-1').filter(e => e.type === 'tell').map(e => [e.session, (e as any).node, (e as any).to, (e as any).sent]), [['child', 'impl', 't2', true], ['lead', 'impl', 't7', true]]);
  // 맡은 세션이 아니면 알릴 곳이 없다
  assert.match(muwi(['tell', '끝났어요']).err, /muwi run으로 노드를 맡은 세션이 아니에요/);
  assert.match(muwi(['tell', 'impl', '…'], { FAKE_SEND_FAIL: '1' }).err, /보내지 못했어요 \(t7\)/);
});

test('muwi wait: 맡긴 노드에 일이 생길 때까지 기다리고, 무엇이 일어났는지 알린다. 기한이 지나면 아직이라고 한다', async () => {
  const { muwi } = bench();
  assert.equal(muwi(['run', 'impl', '구현해줘']).code, 0);
  assert.match(muwi(['wait', '--timeout', '0.2']).out, /아직 하는 중이에요 \(0초 기다림\): impl/);
  // 기다리는 동안 맡은 세션이 노드를 끝낸다
  const { spawn } = await import('node:child_process');
  const dir = JSON.parse(muwi(['status', '--json']).out).dir as string;
  const child = spawn(process.execPath, [CLI, 'wait', 'impl', '--work', 'shop-1', '--timeout', '10'], {
    env: { PATH: process.env.PATH ?? '', HOME: dir, MUWI_DIR: dir, MUWI_SESSION: 'lead', MUWI_TERMINALS: FAKE, MUWI_WAIT_POLL_MS: '50' },
  });
  let out = '';
  child.stdout.on('data', d => (out += d));
  await new Promise(r => setTimeout(r, 400));
  assert.equal(muwi(['node', 'impl', 'done', '커밋 2개', '--work', 'shop-1'], { MUWI_SESSION: 'child', TEST_PLACE: 't7' }).code, 0);
  await new Promise(r => child.on('exit', r));
  assert.equal(out, 'impl: 끝: 커밋 2개\n');
  // 이미 일이 생긴 노드만 기다리면 바로 알린다
  assert.equal(muwi(['wait', 'impl']).out, 'impl: 끝: 커밋 2개\n');
  assert.match(muwi(['wait', 'nope']).err, /없는 노드예요: nope/);
});

test('muwi peek: 노드를 맡은 세션의 화면을 본다', () => {
  const { muwi, did } = bench();
  assert.match(muwi(['peek', 'impl']).err, /impl를 맡은 세션의 터미널을 몰라요/);
  assert.equal(muwi(['run', 'impl', '구현해줘']).code, 0);
  assert.equal(muwi(['peek', 'impl']).out, 't7의 화면\n둘째 줄\n');
  assert.deepEqual(did().at(-1), { do: 'read', terminal: 't7' });
});

test('muwi tidy: 끝난 노드를 맡았던 세션만, 그 터미널을 지금도 그 세션이 쓸 때만 닫는다', () => {
  const { dir, muwi, did } = bench();
  assert.equal(muwi(['run', 'impl', '구현해줘']).code, 0);
  assert.match(muwi(['tidy', 'shop-1']).out, /닫을 세션이 없어요/);
  const env = did()[0].env;
  assert.equal(muwi(['node', 'impl', 'done', '커밋 2개', '--work', 'shop-1'], { MUWI_SESSION: 'child', TEST_PLACE: 't7', ...env }).code, 0);
  assert.match(muwi(['show', 'shop-1']).out, /같이 한 쪽: 계획을 낸 세션 \S+ · 새 세션 1/);
  // 그 터미널을 다른 대화가 이어 쓰고 있으면 닫지 않는다 (그 대화가 더 늦게 시작해 맡은 세션보다 나중에 적었다)
  clock.now = () => new Date('2099-01-01T00:00:00.000Z');
  touchSession(dir, 'other', {}, inTerminal('t7'));
  at(0);
  assert.match(muwi(['tidy', 'shop-1']).out, /impl: 다른 대화가 그 터미널을 쓰고 있어 닫지 않았어요/);
  fs.rmSync(path.join(dir, '.sessions', 'other.json'));
  // 이미 없는 터미널은 닫지 않는다
  assert.match(muwi(['tidy', 'shop-1'], { FAKE_TERMINALS_LIVE: '[]' }).out, /impl: 이미 없어요 \(t7\)/);
  assert.match(muwi(['tidy', 'shop-1']).out, /impl: t7 닫음/);
  assert.deepEqual(did().at(-1), { do: 'close', terminal: 't7' });
  assert.equal(fs.existsSync(path.join(dir, '.spawns', 't7.json')), false);
});

test('muwi resume: 닫힌 세션이 하던 노드를 그 세션의 도구로 이어 한다. 하던 대화를 다시 열 수 있으면 열고, --new면 새 대화로 (muwi run처럼 노드에 붙는다)', () => {
  const { muwi, did } = bench();
  // 앞 세션은 Codex였다 (Codex는 대화 id로 하던 대화를 다시 연다)
  assert.equal(muwi(['node', 'impl', 'start', '--work', 'shop-1'], { MUWI_SESSION: 'gone-1', CODEX_THREAD_ID: 'gone-1' }).code, 0);
  assert.match(muwi(['resume', 'impl', '--work', 'shop-1']).out, /하던 대화를 다시 열었어요: impl \(t7\) → codex resume gone-1/);
  const r = muwi(['resume', 'impl', '--work', 'shop-1', '--new']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /새 대화로 이어 가요: impl \(t7\) → 노드 impl · pane/);
  const launch = did().filter(c => c.do === 'launch').at(-1)!;
  assert.equal(launch.argv[0], 'codex');
  assert.match(launch.argv[1], /shop-1 작업의 impl 노드 이어서 해줘/);
  assert.equal(launch.env.MUWI_RUN_NODE, 'impl');
});

test('다시 연 세션(--resume)은 닫힌 것으로 남지 않는다. 셸에서 잠깐 돌린 다른 세션이 끝나도 바깥 세션은 닫히지 않는다', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muwi-live-'));
  const hook = (session: string, payload: Record<string, unknown>, env: NodeJS.ProcessEnv) => handleHook('claude', { session_id: session, ...payload }, dir, 'record', env, ROOT);
  at(0); hook('S', { hook_event_name: 'SessionStart', source: 'startup' }, inTerminal('t2'));
  at(1); hook('S', { hook_event_name: 'SessionEnd', reason: 'exit' }, inTerminal('t2'));
  assert.ok(sessionStates(dir, ['S'], ENV).closed.has('S'));
  // 같은 대화를 다른 터미널에서 다시 열었다
  at(2); hook('S', { hook_event_name: 'SessionStart', source: 'resume' }, inTerminal('t3'));
  const s = sessionStates(dir, ['S'], live([{ terminal: 't3', agent: 'working' }]));
  assert.deepEqual([s.closed.has('S'), s.status.get('S')], [false, 'working']);
  // 그 세션이 셸에서 claude -p를 돌렸다: 같은 터미널에서 더 늦게 시작했지만 끝났으므로 바깥 세션을 닫지 않는다
  at(3); hook('nested', { hook_event_name: 'SessionStart', source: 'startup' }, inTerminal('t3'));
  at(4); hook('nested', { hook_event_name: 'SessionEnd', reason: 'other' }, inTerminal('t3'));
  assert.equal(sessionStates(dir, ['S'], live([{ terminal: 't3', agent: 'working' }])).closed.has('S'), false);
});

test('뜬 세션은 muwi run이 띄운 기록을 적기 전에 시작해도 맡은 노드에 붙는다. 붙으면 그 터미널의 표는 지운다', () => {
  const { dir, muwi } = bench();
  const env = { MUWI_RUN: 'impl-early', MUWI_RUN_WORK: 'shop-1', MUWI_RUN_NODE: 'impl', MUWI_RUN_MODEL: 'gpt-x', TEST_PLACE: 't9' } as NodeJS.ProcessEnv;
  fs.mkdirSync(path.join(dir, '.spawns'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.spawns', 't9.json'), JSON.stringify({ id: 'impl-early', work: 'shop-1', node: 'impl' }));
  const start = handleHook('claude', { session_id: 'early', hook_event_name: 'SessionStart', source: 'startup' }, dir, 'record', env, ROOT);
  assert.match(JSON.parse(start.stdout!).hookSpecificOutput.additionalContext, /노드 `impl`\(화면 구현\)를 맡아서 떴다/);
  const node = JSON.parse(muwi(['show', 'shop-1', '--json']).out).nodes.find((n: any) => n.id === 'impl');
  assert.deepEqual([node.status, node.who.session, node.who.model], ['doing', 'early', 'gpt-x']);
  assert.equal(fs.existsSync(path.join(dir, '.spawns', 't9.json')), false);
});

test('muwi resume·run 직후의 wait는 새 세션이 붙기 전에 앞 세션이 닫혀 있다는 것으로 돌아오지 않는다. 살아 있는 세션은 resume하지 않는다', () => {
  const { dir, muwi, did } = bench();
  // 앞 세션이 노드를 하다가 닫혔다
  assert.equal(muwi(['node', 'impl', 'start', '--work', 'shop-1'], { MUWI_SESSION: 'gone-1', CODEX_THREAD_ID: 'gone-1', TEST_PLACE: 't5' }).code, 0);
  touchSession(dir, 'gone-1', { terminal: 't5' }, ENV);
  const alive = { FAKE_TERMINALS_LIVE: JSON.stringify([{ terminal: 't5', agent: 'working' }]) };
  assert.match(muwi(['resume', 'impl', '--work', 'shop-1'], alive).err, /impl를 하던 세션이 아직 살아 있어요 \(t5\)/);
  const dead = { FAKE_TERMINALS_LIVE: '[]' };
  assert.equal(muwi(['resume', 'impl', '--work', 'shop-1', '--new'], dead).code, 0);
  assert.match(muwi(['wait', 'impl', '--work', 'shop-1', '--timeout', '0.2'], dead).out, /아직 하는 중이에요/);
  // 새 세션이 붙은 뒤 그 세션이 닫히면 알린다 (두 번 잇달아 보였을 때)
  const launched = did().filter(c => c.do === 'launch').at(-1)!;
  handleHook('claude', { session_id: 'again', hook_event_name: 'SessionStart', source: 'startup' }, dir, 'record', { ...launched.env, TEST_PLACE: 't7' }, ROOT);
  assert.match(muwi(['wait', 'impl', '--work', 'shop-1', '--timeout', '2'], dead).out, /^impl: 세션이 닫힘\n$/);
});

test('peek·tell은 그 노드를 지금 하는 세션의 터미널로 간다. 자기 터미널에는 보내지 않는다. tidy는 에이전트가 돌지 않는 터미널을 닫지 않는다', () => {
  const { dir, muwi, did } = bench();
  assert.equal(muwi(['run', 'impl', '구현해줘']).code, 0);
  const env = { ...did()[0].env, TEST_PLACE: 't7' } as NodeJS.ProcessEnv;
  at(1); handleHook('claude', { session_id: 'child', hook_event_name: 'SessionStart', source: 'startup' }, dir, 'record', env, ROOT);
  // 그 대화를 다른 터미널(t9)에서 다시 열었다
  at(2); handleHook('claude', { session_id: 'child', hook_event_name: 'SessionStart', source: 'resume' }, dir, 'record', inTerminal('t9'), ROOT);
  assert.match(muwi(['tell', 'impl', '테스트도']).out, /보냈어요 → t9/);
  assert.equal(muwi(['peek', 'impl']).out, 't9의 화면\n둘째 줄\n');
  assert.match(muwi(['tell', 'impl', '…'], { TEST_PLACE: 't9' }).err, /impl를 맡은 세션은 이 터미널이에요/);
  // 맡은 세션이 끝내고 나갔는데 그 터미널에 셸이 남았다
  assert.equal(muwi(['node', 'impl', 'done', '끝', '--work', 'shop-1'], { MUWI_SESSION: 'child', TEST_PLACE: 't9' }).code, 0);
  at(3); handleHook('claude', { session_id: 'child', hook_event_name: 'SessionEnd', reason: 'exit' }, dir, 'record', inTerminal('t9'), ROOT);
  assert.match(muwi(['tidy', 'shop-1'], { FAKE_TERMINALS_LIVE: JSON.stringify([{ terminal: 't7', agent: 'none' }]) }).out, /에이전트가 돌지 않는 터미널이라 닫지 않았어요 \(t7\)/);
});

test('muwi board: 보기가 터미널과 대화를 잇도록 터미널마다 지금 그 터미널을 쓰는 세션(owners)을 알려 준다', () => {
  const { dir, muwi } = bench();
  at(0); touchSession(dir, 'old', {}, inTerminal('t4'));
  at(1); touchSession(dir, 'new', {}, inTerminal('t4'));
  at(2); touchSession(dir, 'ended', { endedAt: new Date(T0 + 3 * 60_000).toISOString() }, inTerminal('t4'));
  // 계획을 낸 세션(lead)은 t2에서 돈다
  assert.deepEqual(JSON.parse(muwi(['board']).out).owners, { t2: 'lead', t4: 'new' });
});

test('muwi board: 터미널 연결이 여럿이면(Herdr와 Orca를 함께) 그래프에 나오는 터미널이 살아 있는지 알려 준다. 맡은 연결에만 묻는다', () => {
  const { dir, muwi } = bench();
  assert.equal(muwi(['run', 'impl', '구현해줘']).code, 0);
  // 연결이 하나면 보기가 스스로 보므로 주지 않는다
  assert.equal(JSON.parse(muwi(['board'], live([{ terminal: 't7' }])).out).terminalStates, undefined);
  // 볼 수 있는 터미널이 없는 보기(웹 보기)는 --terminals로 연결이 하나여도 받는다
  assert.deepEqual(JSON.parse(muwi(['board', '--terminals'], live([{ terminal: 't7' }])).out).terminalStates, { t2: 'closed', t7: 'alive' });
  // 다른 앱의 연결: term_로 시작하는 주소만 제 것이다. 목록을 물으면 적어 둔다
  const other = path.join(dir, 'other-terminals.mjs');
  const asked = path.join(dir, 'other-asked');
  fs.writeFileSync(other, `import fs from 'node:fs';
export default { name: '다른 앱', package: '@muwi/other', place: () => null, owns: t => t.startsWith('term_'),
  list: env => (fs.appendFileSync(${JSON.stringify(asked)}, 'x'), []) };
`);
  const both = { MUWI_TERMINALS: [FAKE, other].join(path.delimiter) };
  // 계획을 낸 세션(lead)은 t2, 맡긴 세션은 t7. t7만 떠 있다
  const states = JSON.parse(muwi(['board'], { ...both, ...live([{ terminal: 't7' }]) }).out).terminalStates;
  assert.deepEqual(states, { t2: 'closed', t7: 'alive' });
  // Herdr 쪽 터미널만 나오므로 다른 앱에는 묻지 않았다
  assert.equal(fs.existsSync(asked), false);
  // 그 앱이 꺼져 목록을 주지 못하면 모른다 (닫혔다고 하지 않는다)
  assert.deepEqual(JSON.parse(muwi(['board'], both).out).terminalStates, { t2: 'unknown', t7: 'unknown' });
});

test('muwi board --here: 보기가 준 터미널을 맡은 연결의 터미널은 빼고 다른 앱의 것만 준다. 한 번에 연결마다 목록을 한 번만 묻는다', () => {
  const { dir, muwi } = bench();
  const other = path.join(dir, 'other-terminals.mjs');
  const asked = path.join(dir, 'other-asked');
  fs.writeFileSync(other, `import fs from 'node:fs';
export default { name: '다른 앱', package: '@muwi/other', place: () => null, owns: t => t.startsWith('term_'),
  list: env => (fs.appendFileSync(${JSON.stringify(asked)}, 'x'), []) };
`);
  const both = { MUWI_TERMINALS: [FAKE, other].join(path.delimiter), ...live([{ terminal: 't2' }]) };
  // 다른 앱의 터미널(term_1)에서 도는 세션이 계획을 냈다
  const plan = JSON.stringify({ title: '다른 앱 작업', nodes: [{ id: 'a', title: 'A' }] });
  assert.equal(muwi(['plan', '--work', 'orca-1', '--request', '해줘', plan], { MUWI_SESSION: 'orca-lead', TEST_PLACE: 'term_1' }).code, 0);
  // 세션 상태(닫혔는가)와 터미널 상태가 같은 목록을 쓴다
  const all = JSON.parse(muwi(['board', '--work', 'orca-1'], both).out);
  assert.deepEqual(all.terminalStates, { term_1: 'closed' });
  assert.equal(fs.readFileSync(asked, 'utf8'), 'x');
  // 그 앱의 보기가 부르면 자기 터미널은 스스로 보므로 빠진다
  assert.deepEqual(JSON.parse(muwi(['board', '--work', 'orca-1', '--here', 'term_9'], both).out).terminalStates, {});
  // 다른 앱(Herdr 쪽 보기)이 부르면 그대로 준다
  assert.deepEqual(JSON.parse(muwi(['board', '--work', 'orca-1', '--here', 't2'], both).out).terminalStates, { term_1: 'closed' });
  // Herdr 쪽 연결도 자기 주소를 가리면, Herdr 칸이 부를 때 Herdr 터미널(t2)은 빠지고 Orca 터미널만 남는다
  const herdrLike = path.join(dir, 'herdr-like.ts');
  fs.writeFileSync(herdrLike, `import fake from ${JSON.stringify(pathToFileURL(FAKE).href)};\nexport default { ...fake, name: 'Herdr 흉내', owns: (t: string) => /^t\\d+$/.test(t) };\n`);
  const owned = { ...both, MUWI_TERMINALS: [herdrLike, other].join(path.delimiter) };
  assert.deepEqual(JSON.parse(muwi(['board', '--work', 'orca-1', '--work', 'shop-1'], owned).out).terminalStates, { term_1: 'closed', t2: 'alive' });
  assert.deepEqual(JSON.parse(muwi(['board', '--work', 'orca-1', '--work', 'shop-1', '--here', 't5'], owned).out).terminalStates, { term_1: 'closed' });
});

test('muwi board: --work를 여러 번 주면 그 작업들의 그래프를 모두 준다 (첫 작업이 고른 작업, 없는 작업은 뺀다)', () => {
  const { muwi } = bench();
  const plan = JSON.stringify({ title: 'QA 수정', nodes: [{ id: 'repro', title: '재현' }, { id: 'fix', title: '수정', after: ['repro'] }] });
  assert.equal(muwi(['plan', '--work', 'qa-2', '--request', '고쳐줘', plan], { MUWI_SESSION: 'other', TEST_PLACE: 't5' }).code, 0);
  const r = muwi(['board', '--work', 'qa-2', '--work', 'shop-1', '--work', 'gone', '--work', 'qa-2', '--fit', '600x260']);
  assert.equal(r.code, 0, r.err);
  const b = JSON.parse(r.out);
  assert.equal(b.selected.work, 'qa-2');
  assert.deepEqual(b.graphs.map((g: { work: string }) => g.work), ['qa-2', 'shop-1']);
  // 그래프마다 좌표가 있다
  for (const g of b.graphs) assert.equal(g.layout.nodes.length, g.nodes.length);
  // 작업 목록에는 만든 때가 있다 (보기가 늘 같은 순서로 늘어놓을 때 쓴다)
  for (const w of b.works) assert.match(w.createdAt, /^\d{4}-\d{2}-\d{2}T/);
  // --work가 하나면 지금처럼 고른 작업만 준다
  const one = JSON.parse(muwi(['board', '--work', 'shop-1']).out);
  assert.equal(one.selected.work, 'shop-1');
  assert.equal(one.graphs, undefined);
});

test('에이전트 프로세스: 부모 쪽으로 셸을 건너뛰고 처음 만난 것이 그 도구면 그것. 실행기로 돈 스크립트도. 셸이 아닌 것이 사이에 있으면 모른다', () => {
  const rows = parsePs([
    '    1     0 Mon Nov 30 00:00:00 2026 /sbin/launchd',
    '  100     1 Mon Nov 30 00:01:00 2026 -zsh',
    '  200   100 Mon Nov 30 00:02:00 2026 claude --resume abc',
    '  300   200 Mon Nov 30 00:03:00 2026 /bin/sh -c sh hooks/tool.sh claude',
    '  310   300 Mon Nov 30 00:03:00 2026 sh /x/core/bin/muwi hook --from claude',
    '  500   100 Mon Nov 30 00:04:00 2026 node /opt/homebrew/bin/codex',
    '  510   500 Mon Nov 30 00:05:00 2026 /bin/zsh -c muwi status',
    '  600   200 Mon Nov 30 00:06:00 2026 node --test tests/a.test.ts',
    '  700   100 Mon Nov 30 00:07:00 2026 node --no-warnings -r ./preload.js /opt/homebrew/bin/claude --resume xyz',
    '  710   700 Mon Nov 30 00:07:00 2026 /bin/sh -c muwi status',
    '  800   100 Mon Nov 30 00:08:00 2026 node -e claude',
    'garbage',
  ].join('\n'));
  assert.equal(rows.length, 11);
  assert.deepEqual(agentOf(rows, 310, 'claude'), { pid: 200, start: 'Mon Nov 30 00:02:00 2026' });
  assert.deepEqual(agentOf(rows, 510, 'codex'), { pid: 500, start: 'Mon Nov 30 00:04:00 2026' });
  // Runtime flags before the script path are skipped; inline eval is not treated as the tool script
  assert.deepEqual(agentOf(rows, 710, 'claude'), { pid: 700, start: 'Mon Nov 30 00:07:00 2026' });
  assert.equal(agentOf(rows, 800, 'claude'), null);
  // 시험 실행기(셸이 아닌 것)가 사이에 있다: 짐작하지 않는다
  assert.equal(agentOf(rows, 600, 'claude'), null);
  // 다른 도구를 찾으면 없다
  assert.equal(agentOf(rows, 310, 'codex'), null);
});

test('세션이 닫혔나는 그 프로세스로 본다: /fork 복사본은 같은 터미널로 적혀도 원래 세션을 닫지 않는다. /clear·없어진 프로세스·다시 쓰인 번호는 닫힘', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muwi-live-'));
  const row = (pid: number, start: string, args: string): ProcRow => ({ pid, ppid: 1, start, args });
  // 이 시험 프로세스의 부모가 셸이고 그 위가 claude인 것처럼 꾸민다 (훅이 에이전트를 찾게)
  // 표를 바꿀 때마다 다시 낀다 (잠깐 같은 표를 쓰는 것을 지운다)
  const use = (agent: ProcRow, others: ProcRow[] = []) => setProcessTable(() => [{ pid: process.ppid, ppid: agent.pid, start: 'S', args: 'zsh' }, agent, ...others]);
  use(row(4242, 'A', 'claude'));
  const hook = (session: string, payload: Record<string, unknown>) => handleHook('claude', { session_id: session, ...payload }, dir, 'record', inTerminal('t25'), ROOT);
  try {
    // 원래 대화 O가 t25에서 돈다
    at(0); hook('O', { hook_event_name: 'SessionStart', source: 'startup' });
    assert.deepEqual(readSession(dir, 'O')?.proc, { pid: 4242, start: 'A' });
    // /fork: 다른 프로세스(백그라운드)가 부모의 터미널 번호(t25)를 물려받아 시작한다
    use(row(9000, 'B', 'claude bg-spare'), [row(4242, 'A', 'claude')]);
    at(1); hook('F', { hook_event_name: 'SessionStart', source: 'startup' });
    assert.deepEqual(readSession(dir, 'F')?.proc, { pid: 9000, start: 'B' });
    // 원래 대화는 계속 일한다
    use(row(4242, 'A', 'claude'), [row(9000, 'B', 'claude bg-spare')]);
    at(2); hook('O', { hook_event_name: 'UserPromptSubmit', prompt: '계속' });
    const s = sessionStates(dir, ['O', 'F'], live([{ terminal: 't25', agent: 'idle' }]));
    assert.deepEqual([s.closed.has('O'), s.closed.has('F')], [false, false]);
    // 터미널의 상태(idle)는 그 터미널을 지금 쓰는 세션(가장 최근에 적은 O)의 것이다. 복사본은 훅이 알려 준 것만
    assert.equal(s.status.get('O'), 'idle');
    assert.equal(s.status.get('F'), undefined);
    // /clear: 같은 프로세스에서 새 세션 C가 시작했다 (SessionEnd가 오지 않는 도구라도) → O는 닫힘
    at(3); hook('C', { hook_event_name: 'SessionStart', source: 'clear' });
    assert.ok(sessionStates(dir, ['O'], ENV).closed.has('O'));
    assert.equal(sessionStates(dir, ['C'], ENV).closed.has('C'), false);
    // 요약돼 다시 시작한 것(compact)은 같은 대화라 프로세스를 그대로 둔다
    at(3.5); hook('C', { hook_event_name: 'SessionStart', source: 'compact' });
    assert.deepEqual(readSession(dir, 'C')?.proc, { pid: 4242, start: 'A' });
    // 한 프로세스가 여러 대화를 여는 도구(서버): 같은 프로세스라도 다른 터미널(또는 터미널 없음)의 세션은 닫지 않는다
    at(4); handleHook('claude', { session_id: 'G', hook_event_name: 'SessionStart', source: 'startup' }, dir, 'record', ENV, ROOT);
    assert.equal(sessionStates(dir, ['C'], ENV).closed.has('C'), false);
    // 그 프로세스가 없어졌다 (창을 닫음): C도 닫힘. 복사본 F는 살아 있다
    setProcessTable(() => [row(9000, 'B', 'claude bg-spare')]);
    const gone = sessionStates(dir, ['C', 'F'], ENV);
    assert.deepEqual([gone.closed.has('C'), gone.closed.has('F')], [true, false]);
    // 같은 번호를 다른 프로그램이 다시 쓰고 있다 (시작한 때가 다르다): 닫힘
    setProcessTable(() => [row(9000, 'C', 'vim')]);
    assert.ok(sessionStates(dir, ['F'], ENV).closed.has('F'));
    // 시작 훅 없이 새 프로세스에서 이어진 대화(훅이 도는 첫 기록): 적어 둔 프로세스가 없어졌으니 다시 찾는다 → 살아 있음
    use(row(5000, 'D', 'claude'));
    at(6); hook('C', { hook_event_name: 'UserPromptSubmit', prompt: '이어서' });
    assert.deepEqual(readSession(dir, 'C')?.proc, { pid: 5000, start: 'D' });
    assert.equal(sessionStates(dir, ['C'], ENV).closed.has('C'), false);
    // ps가 없는 곳(Windows): 프로세스를 모르니 터미널로 짐작한다 (t25를 지금 쓰는 세션은 가장 최근에 적은 C → F는 닫힘)
    setProcessTable(() => null);
    assert.deepEqual([...sessionStates(dir, ['C', 'F'], ENV).closed.keys()], ['F']);
  } finally {
    setProcessTable(null);
  }
});

test('백그라운드 기다림(muwi node <id> bg): 세션이 말을 멈춰도 그 노드는 멈춤이 아니고 작업은 응답 대기로 가지 않는다. 그 노드의 다음 기록에서 풀린다', () => {
  const s = setup([{ id: 'e2e' }, { id: 'report', after: ['e2e'] }]);
  at(1); touchSession(s.dir, 'lead', {}, inTerminal('t3')); s.node('e2e', 'doing', 'lead');
  const stopped = live([{ terminal: 't3', agent: 'done' }]);
  // e2e를 백그라운드로 띄워 두고 말을 마쳤다: 적지 않으면 멈춤 → 응답 대기
  assert.deepEqual([s.view(stopped).state, s.view(stopped).nodes[0].quiet], ['waiting', 'stopped']);
  at(2); assert.notEqual(typeof markBg(s.dir, s.work, 'e2e', '전체 e2e (로그: e2e.log)', 'lead'), 'string');
  const v = s.view(stopped);
  assert.deepEqual([v.state, v.quiet, v.nodes[0].quiet, v.nodes[0].bg?.note], ['doing', undefined, undefined, '전체 e2e (로그: e2e.log)']);
  assert.deepEqual(readEvents(s.dir, s.work).at(-1), { ...readEvents(s.dir, s.work).at(-1), type: 'bg', node: 'e2e', note: '전체 e2e (로그: e2e.log)', attempt: 1 });
  const board = loadBoard(s.dir, stopped).works.find(w => w.work === s.work)!;
  assert.deepEqual([board.state, board.active[0].bg?.note], ['doing', '전체 e2e (로그: e2e.log)']);
  // 입력을 기다리는 것(권한 확인 등)은 사람이 필요한 일이라 가리지 않는다
  const asking = s.view(live([{ terminal: 't3', agent: 'blocked' }]));
  assert.deepEqual([asking.state, asking.nodes[0].quiet], ['waiting', 'asking']);
  // 세션이 닫히면 지금처럼 닫힘이다
  assert.equal(s.view(live([])).nodes[0].closed, true);
  // 그 노드의 다음 기록(끝냄)에서 풀린다
  at(30); s.node('e2e', 'done', 'lead', '통과');
  assert.equal(s.view(stopped).nodes[0].bg, undefined);
  // 하는 중이 아닌 노드, 없는 노드에는 적지 않는다
  assert.equal(markBg(s.dir, s.work, 'report', '빌드', 'lead'), 'idle');
  assert.equal(markBg(s.dir, s.work, 'nope', '빌드', 'lead'), 'missing');
});

test('muwi node <id> bg: 무엇을 기다리는지 꼭 적고, 하는 중인 노드에만. status·show에 기다린 시간과 같이 나온다', () => {
  const { muwi } = bench();
  assert.match(muwi(['node', 'read', 'bg']).err, /무엇을 기다리는지 적어요/);
  assert.match(muwi(['node', 'read', 'bg', '빌드', '--work', 'shop-1']).err, /하는 중인 노드에만 적어요: read/);
  assert.equal(muwi(['node', 'read', 'start', '--work', 'shop-1']).code, 0);
  const r = muwi(['node', 'read', 'bg', '전체 e2e', '--work', 'shop-1']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /● read 백그라운드 기다림 · 전체 e2e \(shop-1\)/);
  assert.match(muwi(['status']).out, /● read {2}읽기 \(백그라운드 기다림 · 전체 e2e · \S+째\)/);
  assert.match(muwi(['show', 'shop-1']).out, /백그라운드 기다림 · 전체 e2e · \S+째/);
  // 세션이 입력을 기다리면(권한 확인 등) 그 글이 먼저다 (백그라운드 기다림이어도 사람이 필요하다)
  const asking = { FAKE_TERMINALS_LIVE: JSON.stringify([{ terminal: 't2', agent: 'blocked' }]) };
  assert.match(muwi(['status'], asking).out, /응답 대기[\s\S]*● read {2}읽기 \(세션이 입력을 기다림\)/);
  assert.match(muwi(['show', 'shop-1'], asking).out, /세션이 입력을 기다림/);
  // 계획을 고쳐도(노드를 더함) 그 노드에 일어난 일이 아니라 그대로다
  assert.equal(muwi(['add', 'lint', '린트', '--after', 'impl', '--why', '빠뜨림', '--work', 'shop-1']).code, 0);
  assert.match(muwi(['show', 'shop-1']).out, /백그라운드 기다림 · 전체 e2e/);
  // 다음 기록에서 풀린다
  assert.equal(muwi(['node', 'read', 'done', '읽음', '--work', 'shop-1']).code, 0);
  assert.doesNotMatch(muwi(['show', 'shop-1']).out, /백그라운드 기다림/);
});

test('목록의 노드에 터미널을 붙이는 것은 그 터미널을 지금 쓰는 세션의 노드일 때만 (같은 터미널로 적힌 /fork 복사본의 노드에는 붙이지 않는다)', () => {
  const s = setup([{ id: 'a' }, { id: 'b' }]);
  const row = (pid: number, start: string, args: string): ProcRow => ({ pid, ppid: 1, start, args });
  const use = (agent: ProcRow, others: ProcRow[] = []) => setProcessTable(() => [{ pid: process.ppid, ppid: agent.pid, start: 'S', args: 'zsh' }, agent, ...others]);
  const hook = (session: string, payload: Record<string, unknown>) => handleHook('claude', { session_id: session, ...payload }, s.dir, 'record', inTerminal('t9'), ROOT);
  try {
    use(row(100, 'A', 'claude'));
    at(1); hook('O', { hook_event_name: 'SessionStart', source: 'startup' }); s.node('a', 'doing', 'O');
    use(row(200, 'B', 'claude bg-spare'), [row(100, 'A', 'claude')]);
    at(2); hook('F', { hook_event_name: 'SessionStart', source: 'startup' }); s.node('b', 'doing', 'F');
    // 원래 세션이 더 최근에 적었다: t9를 지금 쓰는 세션은 O
    use(row(100, 'A', 'claude'), [row(200, 'B', 'claude bg-spare')]);
    at(3); hook('O', { hook_event_name: 'UserPromptSubmit', prompt: '계속' });
    const board = loadBoard(s.dir, ENV).works.find(w => w.work === s.work)!;
    assert.deepEqual(board.active.map(n => [n.id, n.terminal]), [['a', 't9'], ['b', undefined]]);
  } finally {
    setProcessTable(null);
  }
});
