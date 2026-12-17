// 노드를 누가 했는지(계획을 낸 세션, 새 세션, 서브에이전트)를 기록에서 알아내는 부분과, 새 세션을 띄우는 muwi run.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { handleHook, nodeStartsIn } from '../src/hook.ts';
import { detachedIn, mayStart } from '../src/events.ts';
import { fromSubagent, markNode } from '../src/node.ts';
import { parsePlan, diffPlan, carryStatus, addNode } from '../src/plan.ts';
import { addStarting, agentName, attach, clearAgents, markAgent, pendingStarts, pruneAgents, readSession, runningAgents, touchSession } from '../src/session.ts';
import { modelIn } from '../src/connectors/tools.ts';
import { SCHEMA, appendEvent, clock, nowIso, readEvents, readPlan, withLock, writePlan, type NodeStatus, type Plan, type RunBy } from '../src/store.ts';
import { PAST_DAYS, loadBoard, loadView } from '../src/view.ts';
import { setProcessTable, type ProcRow } from '../src/proc.ts';
import { setTerminals, type Terminals } from '../src/plugins.ts';

/** sh 스크립트(tool.sh, find-node.sh, bin/muwi)를 직접 시험하는 테스트. Windows에서는 CI가 Git Bash로 따로 확인한다 */
const SH = process.platform === 'win32' ? { skip: 'sh 스크립트를 시험한다 (Windows는 CI의 Git Bash 단계에서 본다)' } : {};


const CLI = path.resolve(import.meta.dirname, '../src/cli.ts');
const ENV = {} as NodeJS.ProcessEnv;
const T0 = Date.parse('2026-11-22T05:00:00.000Z');
const at = (min: number) => { clock.now = () => new Date(T0 + min * 60_000); };
/** 적어 둔 "곧 시작한다" (<작업>/<노드>, 세션 자신의 것이면 뒤에 :self) */
const starting = (dir: string, key: string) => pendingStarts(dir, key).map(p => `${p.work}/${p.node}${p.agent ? '' : ':self'}`);

function setup(nodes: { id: string; after?: string[]; run?: RunBy }[], work = 'w1') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muwi-actors-'));
  at(0);
  const plan: Plan = {
    work, createdAt: new Date(T0).toISOString(), updatedAt: new Date(T0).toISOString(),
    nodes: nodes.map(n => ({ id: n.id, title: n.id, after: n.after ?? [], status: 'todo' as NodeStatus, ...(n.run ? { run: n.run } : {}) })),
  };
  writePlan(dir, plan);
  appendEvent(dir, work, { type: 'plan', by: 'ai', first: true, added: plan.nodes.map(n => n.id), removed: [], changed: [] }, 'lead');
  attach(dir, 'lead', work, ENV);
  /** muwi node <id> … 가 하는 일 */
  const node = (id: string, status: NodeStatus, session: string, note?: string) => {
    assert.ok(markNode(dir, work, id, status, note, session, ENV));
    attach(dir, session, work, ENV);
  };
  /** Claude Code가 훅에 넘기는 입력을 흉내 낸다 */
  const hook = (payload: Record<string, unknown>, mode: 'record' | 'command' | 'after' = 'record', session = 'lead', env: NodeJS.ProcessEnv = ENV) =>
    handleHook('claude', { session_id: session, ...payload }, dir, mode, env, path.resolve(import.meta.dirname, '..'));
  const sub = {
    start: (agent: string, session = 'lead') => hook({ hook_event_name: 'SubagentStart', agent_id: agent, agent_type: 'general-purpose' }, 'record', session),
    stop: (agent: string, session = 'lead') => hook({ hook_event_name: 'SubagentStop', agent_id: agent, agent_type: 'general-purpose' }, 'record', session),
    reads: (agent: string, skill: string, session = 'lead') => hook({ hook_event_name: 'PostToolUse', tool_name: 'Skill', tool_input: { skill }, agent_id: agent, agent_type: 'general-purpose' }, 'record', session),
    runs: (agent: string, command: string, session = 'lead') => hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, agent_id: agent }, 'command', session),
  };
  const reads = (skill: string, session = 'lead') => hook({ hook_event_name: 'PostToolUse', tool_name: 'Skill', tool_input: { skill } }, 'record', session);
  // 빈 환경을 준다: Herdr에 물어보지 않는다 (테스트가 이 컴퓨터의 터미널 상태에 기대지 않게)
  const view = () => loadView(dir, work, ENV)!;
  const of = (id: string) => view().nodes.find(n => n.id === id)!;
  const skillsOf = (id: string) => of(id).skills.map(s => `${s.skill}:${s.state}${s.agent ? ':sub' : ''}${s.guess ? ':guess' : ''}`).sort();
  return { dir, work, node, hook, sub, reads, view, of, skillsOf };
}


test('계획: 누가 할지(run)와 어디에 보여 줄지(show)는 적어도 되고 안 적어도 된다', () => {
  const ok = parsePlan({ nodes: [{ id: 'a', title: 'A' }, { id: 'b', title: 'B', after: ['a'], run: 'subagent' }, { id: 'c', title: 'C', run: 'session', show: 'pane' }] });
  assert.deepEqual(ok.problems, []);
  assert.deepEqual(ok.plan!.nodes.map(n => [n.id, n.run, n.show]), [['a', undefined, undefined], ['b', 'subagent', undefined], ['c', 'session', 'pane']]);
  assert.match(parsePlan({ nodes: [{ id: 'a', title: 'A', run: 'worker' }] }).problems.join('\n'), /run은 me, subagent, session 중 하나/);
  assert.match(parsePlan({ nodes: [{ id: 'a', title: 'A', run: 'subagent', show: 'pane' }] }).problems.join('\n'), /show는 run이 session일 때만/);
  assert.match(parsePlan({ nodes: [{ id: 'a', title: 'A', run: 'session', show: 'window' }] }).problems.join('\n'), /show는 pane, tab 중 하나/);
});

test('계획: 누가 할지를 바꾸면 바뀐 노드로 잡히고, 상태를 이어도 run과 show는 새 계획을 따른다', () => {
  const old = carryStatus([], [{ id: 'a', title: 'A', after: [] }, { id: 'b', title: 'B', after: ['a'], run: 'subagent' }]);
  old[1].status = 'doing';
  const next = [{ id: 'a', title: 'A', after: [] as string[] }, { id: 'b', title: 'B', after: ['a'], run: 'session' as const, show: 'tab' as const }];
  assert.deepEqual(diffPlan(old, next), { added: [], removed: [], changed: ['b'] });
  assert.deepEqual(carryStatus(old, next)[1], { id: 'b', title: 'B', after: ['a'], run: 'session', show: 'tab', status: 'doing' });
  const plan = { work: 'w', createdAt: '', updatedAt: '', nodes: old } as Plan;
  assert.deepEqual(addNode(plan, { id: 'c', title: 'C', after: ['b'], run: 'me' }).nodes.map(n => n.run), [undefined, 'subagent', 'me']);
});

test('서브에이전트가 읽은 skill은 그 노드에 "서브에이전트가 읽음"으로 붙고, 세션이 읽어 둔 것으로 치지 않는다', () => {
  const s = setup([{ id: 'impl' }, { id: 'review', after: ['impl'], run: 'subagent' }, { id: 'pr', after: ['review'] }]);
  at(1); s.reads('team-rules');
  at(2); s.node('impl', 'doing', 'lead');
  at(5); s.node('impl', 'done', 'lead');
  at(6); s.node('review', 'doing', 'lead');
  at(7); s.sub.start('ag1');
  at(8); s.sub.reads('ag1', 'team-review');
  at(9); s.sub.stop('ag1');
  at(10); s.node('review', 'done', 'lead');
  at(11); s.node('pr', 'doing', 'lead');

  assert.deepEqual(s.of('review').who, { kind: 'subagent', session: 'lead', agents: [{ id: 'ag1', kind: 'general-purpose' }] });
  // 서브에이전트는 빈 상태에서 시작한다: 리드가 앞에서 읽은 team-rules를 "이미 읽은 상태"로 붙이지 않는다
  assert.deepEqual(s.skillsOf('review'), ['team-review:read:sub']);
  // 서브에이전트가 읽은 내용은 리드에 남지 않는다: 다음 노드에 "이미 읽은 상태"로 넘어가지 않는다
  assert.deepEqual(s.skillsOf('pr'), ['team-rules:loaded']);
  assert.equal(readSession(s.dir, 'lead')!.loaded['team-review'], undefined);
  assert.deepEqual(s.of('impl').who, { kind: 'me', session: 'lead', agents: [] });
  assert.equal(s.of('review').offPlan, undefined);
  assert.deepEqual(s.view().helpers, { sessions: 0, subagents: 1 });
  assert.equal(s.view().lead, 'lead');
  const skill = readEvents(s.dir, s.work).find(e => e.type === 'skill' && e.skill === 'team-review')!;
  assert.equal((skill as any).agent, 'ag1');
});

test('서브에이전트가 노드를 직접 시작하면 그 노드에 묶인다 (리드가 다른 노드를 하고 있어도)', () => {
  const s = setup([{ id: 'main' }, { id: 'ra' }, { id: 'rb' }]);
  at(1); s.node('main', 'doing', 'lead');
  at(2); s.sub.start('ag1'); s.sub.start('ag2');
  // 훅은 명령이 실행되기 전에 불린다: 누가 실행하는지는 여기서만 알 수 있다
  at(3); s.sub.runs('ag1', 'muwi node ra start'); s.node('ra', 'doing', 'lead');
  at(3); s.sub.runs('ag2', 'cd /repo && muwi start rb --work w1'); s.node('rb', 'doing', 'lead');
  at(4); s.sub.reads('ag1', 'skill-a'); s.sub.reads('ag2', 'skill-b');
  at(5); s.reads('skill-lead');
  assert.deepEqual(s.of('ra').who, { kind: 'subagent', session: 'lead', agents: [{ id: 'ag1', kind: 'general-purpose', own: true }] });
  assert.deepEqual(s.of('rb').who!.agents.map(a => `${a.id}:${a.own}`), ['ag2:true']);
  // 노드 시작 줄에 누가 시작했는지가 적힌다. 나중에 짐작하지 않는다
  assert.deepEqual(readEvents(s.dir, s.work).filter(e => e.type === 'node' && e.status === 'doing').map(e => [(e as any).node, (e as any).agent, (e as any).attempt]), [['main', undefined, 1], ['ra', 'ag1', 1], ['rb', 'ag2', 1]]);
  assert.deepEqual(s.skillsOf('ra'), ['skill-a:read:sub']);
  assert.deepEqual(s.skillsOf('rb'), ['skill-b:read:sub']);
  // 자기 노드를 시작한 서브에이전트는 띄운 세션의 노드를 도운 것으로 치지 않는다
  assert.deepEqual(s.of('main').who, { kind: 'me', session: 'lead', agents: [] });
  // 리드가 읽은 것은 리드가 하던 노드에 붙는다. 서브에이전트가 시작한 노드는 세션 id가 같아도 리드의 것이 아니다
  assert.deepEqual(s.skillsOf('main'), ['skill-lead:read']);
});

test('같은 회차를 이어 하는 서브에이전트는 하나로 남는다: 훅이 알아본 서브에이전트가 --why로 다시 적어도, --sub로 밝힌 서브에이전트가 기다렸다 이어 해도', () => {
  const s = setup([{ id: 'main' }, { id: 'ra' }, { id: 'rb' }]);
  at(1); s.node('main', 'doing', 'lead');
  at(2); s.sub.start('ag1'); s.sub.runs('ag1', 'muwi node ra start'); s.node('ra', 'doing', 'lead');
  // 근거를 붙여 다시 적는다 (훅이 이 명령은 알려 주지 않았다): 새 이름을 짓지 않고 훅이 알아본 서브에이전트로 적는다
  at(3); assert.ok(markNode(s.dir, s.work, 'ra', 'doing', undefined, 'lead', ENV, { sub: true, why: '맡긴 대로' }));
  // --sub로 밝힌 서브에이전트가 묻고 기다렸다가 이어 한다
  at(4); assert.ok(markNode(s.dir, s.work, 'rb', 'doing', undefined, 'lead', ENV, { sub: true }));
  at(5); assert.ok(markNode(s.dir, s.work, 'rb', 'waiting', 'A안?', 'lead', ENV));
  at(6); assert.ok(markNode(s.dir, s.work, 'rb', 'doing', undefined, 'lead', ENV, { sub: true }));
  const starts = (id: string) => readEvents(s.dir, s.work).filter(e => e.type === 'node' && e.node === id && e.status === 'doing').map(e => (e as any).agent);
  assert.deepEqual(starts('ra'), ['ag1', 'ag1']);
  const rb = starts('rb');
  assert.equal(rb.length, 2);
  assert.match(rb[0], /^sub-/);
  assert.equal(rb[1], rb[0]);
  assert.deepEqual(s.of('ra').who!.agents.map(a => a.id), ['ag1']);
  assert.deepEqual(s.of('rb').who!.agents.map(a => a.id), [rb[0]]);
  // 같은 세션이 --sub 없이 이어 하면 세션이 넘겨받은 것이다
  at(7); assert.ok(markNode(s.dir, s.work, 'rb', 'waiting', 'B안?', 'lead', ENV));
  at(8); assert.ok(markNode(s.dir, s.work, 'rb', 'doing', undefined, 'lead', ENV));
  assert.equal(starts('rb')[2], undefined);
});

test('다른 작업으로 간 세션이 남긴 노드는 떠난 때까지만 시간을 센다. 떠난 것은 떠난 작업에 그 순간 적는다', () => {
  const s = setup([{ id: 'read' }, { id: 'impl', after: ['read'] }]);
  writePlan(s.dir, { work: 'w2', createdAt: new Date(T0).toISOString(), updatedAt: new Date(T0).toISOString(), nodes: [{ id: 'x', title: 'x', after: [], status: 'todo' }] });
  at(1); s.node('read', 'doing', 'lead');
  at(5); attach(s.dir, 'lead', 'w2', ENV);
  const left = readEvents(s.dir, s.work).filter(e => e.type === 'session');
  assert.deepEqual(left.map(e => [(e as any).what, (e as any).to, e.session, e.at]), [['left', 'w2', 'lead', new Date(T0 + 5 * 60_000).toISOString()]]);
  // 옮겨 간 작업에는 적지 않는다
  assert.equal(readEvents(s.dir, 'w2').filter(e => e.type === 'session').length, 0);
  at(30);
  const v = s.view();
  const read = v.nodes.find(n => n.id === 'read')!;
  assert.equal(read.moved, 'w2');
  assert.equal(read.spentMs, 4 * 60_000);
  assert.equal(read.tries[0].spentMs, 4 * 60_000);
  assert.equal(v.spentMs, 4 * 60_000);
  assert.equal(loadBoard(s.dir, ENV).works.find(w => w.work === s.work)!.spentMs, 4 * 60_000);
  // 떠난 기록이 없으면(이 기록이 생기기 전) 그 세션이 이 작업에 마지막으로 적은 때까지
  const file = path.join(s.dir, s.work, 'events.jsonl');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').split('\n').filter(l => !l.includes('"left"')).join('\n'));
  appendEvent(s.dir, s.work, { type: 'flag', node: 'read', text: '표시' }, 'lead', new Date(T0 + 3 * 60_000).toISOString());
  assert.equal(s.of('read').spentMs, 2 * 60_000);
  // 떠난 것은 작업에 일어난 일이 아니다: 보관한 작업을 꺼내지 않고, 작업이 바뀐 때로 치지 않는다
  at(31); attach(s.dir, 'lead', s.work, ENV);
  at(32); appendEvent(s.dir, s.work, { type: 'archive' }, null);
  at(33); attach(s.dir, 'lead', 'w2', ENV);
  assert.equal(s.view().archived, true);
  assert.equal(s.view().updatedAt, new Date(T0 + 3 * 60_000).toISOString());
});

test('세션이 직접 하는 노드에서 서브에이전트가 잠깐 떠도 노드의 주인은 바뀌지 않는다', () => {
  const s = setup([{ id: 'branch', run: 'me' }]);
  at(1); s.reads('branch-rule');
  at(2); s.node('branch', 'doing', 'lead');
  // Claude Code가 파일을 찾으려고 조사용 서브에이전트를 띄웠다
  at(3); s.hook({ hook_event_name: 'SubagentStart', agent_id: 'ex1', agent_type: 'Explore' });
  at(4); s.hook({ hook_event_name: 'SubagentStop', agent_id: 'ex1', agent_type: 'Explore' });
  at(5); s.node('branch', 'done', 'lead', 'feature/x 만듦');
  assert.deepEqual(s.of('branch').who, { kind: 'me', session: 'lead', agents: [{ id: 'ex1', kind: 'Explore' }] });
  // 세션이 읽어 둔 skill이 그대로 보인다. "skill 없이 일했다"로 읽히지 않는다
  assert.deepEqual(s.skillsOf('branch'), ['branch-rule:loaded']);
  assert.equal(s.of('branch').offPlan, undefined);
  // 뜬 순간에 어느 노드였는지가 사건에 적혀 있다
  const start = readEvents(s.dir, s.work).find(e => e.type === 'agent' && e.what === 'start')!;
  assert.deepEqual([(start as any).node, (start as any).attempt, (start as any).guess], ['branch', 1, undefined]);
});

test('노드 여럿을 동시에 하는 중에 제때 뜬 서브에이전트는 그 노드를 도운 것으로 센다 (늦게 본 것만 뺀다)', () => {
  const s = setup([{ id: 'a' }, { id: 'b', run: 'subagent' }]);
  at(1); s.node('a', 'doing', 'lead');
  at(2); s.node('b', 'doing', 'lead');
  at(3); s.sub.start('A');
  at(4); s.sub.stop('A'); s.node('b', 'done', 'lead');
  const b = s.of('b');
  assert.deepEqual([b.who?.kind, b.offPlan, b.who?.agents.map(x => x.id)], ['subagent', undefined, ['A']]);
  // 늦게 본 서브에이전트(뜬 훅 없이 처음 본 명령)는 언제 떴는지 몰라서 세지 않는다
  const t = setup([{ id: 'c', run: 'subagent' }]);
  at(1); t.node('c', 'doing', 'lead');
  at(2); t.sub.runs('L', 'ls');
  at(3); t.node('c', 'done', 'lead');
  assert.deepEqual([t.of('c').who?.kind, t.of('c').who?.agents.map(x => x.id)], ['me', []]);
});

test('같은 쪽이 노드 여러 개를 동시에 하고 있으면 가장 늦게 시작한 노드에 적고, 확실하지 않다고 표시한다', () => {
  const s = setup([{ id: 'a' }, { id: 'b' }]);
  at(1); s.node('a', 'doing', 'lead');
  at(2); s.node('b', 'doing', 'lead');
  at(3); s.reads('team-rules');
  assert.deepEqual(s.skillsOf('b'), ['team-rules:read:guess']);
  assert.deepEqual(s.skillsOf('a'), []);
  at(4); s.node('b', 'done', 'lead');
  at(5); s.reads('team-rules');
  // 하나만 남으면 확실하다
  assert.deepEqual(s.skillsOf('a'), ['team-rules:read']);
  // 어느 노드도 하고 있지 않을 때 뜬 서브에이전트가 읽은 것은 노드 밖으로 모인다
  const t = setup([{ id: 'a' }]);
  at(1); t.sub.start('x1'); t.sub.reads('x1', 'explore');
  assert.deepEqual(t.view().outside.map(o => [o.skill, o.agent]), [['explore', true]]);
});

test('다시 한 노드는 회차별로 남는다. 처음에 skill 없이 한 사실이 다시 한 기록에 덮이지 않는다', () => {
  const s = setup([{ id: 'branch' }, { id: 'review', after: ['branch'] }]);
  at(1); s.reads('muwi');
  at(2); s.node('branch', 'doing', 'lead');
  at(5); s.node('branch', 'done', 'lead', 'feature/x');
  at(6); s.node('review', 'doing', 'lead');
  at(7); s.reads('branch-rule'); // 리뷰에서 걸려서 그제야 읽음
  at(8); s.node('review', 'done', 'lead', '브랜치 이름이 규칙과 다름');
  at(9); s.node('branch', 'doing', 'lead');
  at(12); s.node('branch', 'done', 'lead', 'feature/PROJ-123');
  const b = s.of('branch');
  assert.equal(b.attempts, 2);
  const row = (t: (typeof b.tries)[number]) => [t.n, t.note, t.skills.map(k => `${k.skill}:${k.state}`).sort().join(','), t.seen, t.instant];
  assert.deepEqual(b.tries.map(row), [
    [1, 'feature/x', 'muwi:loaded', true, false],
    [2, 'feature/PROJ-123', 'branch-rule:loaded,muwi:loaded', true, false],
  ]);
  // 카드에는 가장 최근 회차가 나온다
  assert.equal(b.note, 'feature/PROJ-123');
  assert.deepEqual(s.skillsOf('review'), ['branch-rule:read', 'muwi:loaded']);
});

test('시작과 끝을 한꺼번에 적은 노드, 훅이 보지 못한 세션은 그렇게 표시된다 ("없음"과 구분한다)', () => {
  const s = setup([{ id: 'a' }, { id: 'b' }, { id: 'c' }]);
  at(1); s.reads('team-rules');
  // 일을 다 하고 시작과 끝을 연달아 적었다
  at(2); s.node('a', 'doing', 'lead'); s.node('a', 'done', 'lead', '끝');
  assert.deepEqual([s.of('a').instant, s.of('a').seen], [true, true]);
  // 시작을 적지 않고 끝만 적었다
  at(3); s.node('b', 'done', 'lead', '끝');
  assert.equal(s.of('b').instant, true);
  assert.equal(s.of('b').who!.session, 'lead');
  // 훅이 한 번도 돌지 않은 세션 (다른 도구, 훅이 꺼진 환경)
  at(4); s.node('c', 'doing', 'no-hooks');
  at(9); s.node('c', 'done', 'no-hooks');
  assert.deepEqual([s.of('c').seen, s.of('c').instant, s.of('c').skills.length], [false, false, 0]);
});

test('muwi run으로 뜬 세션만 "새 세션"이다. 이어서 하는 다른 대화는 직접 한 것으로 본다', () => {
  const s = setup([{ id: 'a', run: 'session' }, { id: 'b', run: 'me' }, { id: 'c', run: 'session' }, { id: 'd', run: 'subagent' }, { id: 'e', run: 'subagent' }]);
  // muwi run으로 뜬 세션: 붙을 때 기록이 남는다
  appendEvent(s.dir, s.work, { type: 'join', node: 'a', terminal: 't7' }, 'child');
  at(1); s.node('a', 'doing', 'child'); s.reads('react-quality', 'child');
  at(2); s.node('a', 'done', 'child');
  // 다음 날 새 대화가 이어서 한다 (/clear 뒤도 같다)
  at(3); s.node('b', 'doing', 'tomorrow');
  at(4); s.node('b', 'done', 'tomorrow');
  // 새 세션으로 하기로 한 노드를 대화가 직접 했다 (훅이 이 대화를 보고 있다)
  at(5); s.hook({ hook_event_name: 'UserPromptSubmit', prompt: '계속해' }); s.node('c', 'doing', 'lead');
  assert.equal(s.of('c').offPlan, undefined); // 하는 중에는 따지지 않는다
  at(6); s.node('c', 'done', 'lead');
  // 서브에이전트로 하기로 한 노드: 세션이 시작해 두고 서브에이전트를 띄웠다
  at(7); s.node('d', 'doing', 'lead'); s.sub.start('ag1');
  at(8); s.node('d', 'done', 'lead');
  assert.deepEqual([s.of('a').who!.kind, s.of('a').who!.session, s.of('a').offPlan], ['session', 'child', undefined]);
  assert.deepEqual(s.skillsOf('a'), ['react-quality:read']);
  assert.deepEqual([s.of('b').who!.kind, s.of('b').offPlan], ['me', undefined]);
  assert.deepEqual([s.of('c').who!.kind, s.of('c').offPlan], ['me', true]);
  assert.deepEqual([s.of('d').who!.kind, s.of('d').offPlan], ['subagent', undefined]);
  assert.deepEqual(s.view().helpers, { sessions: 1, subagents: 1 });
  // 훅이 돌지 않는 세션(플러그인을 설치하기 전에 연 세션)은 서브에이전트를 알아볼 수 없다.
  // 직접 한 것으로 적히지만, 계획과 다르다고 하지 않고 확인하지 못했다고 둔다
  at(9); s.node('e', 'doing', 'no-hooks');
  at(10); s.node('e', 'done', 'no-hooks');
  assert.deepEqual([s.of('e').who!.kind, s.of('e').seen, s.of('e').offPlan, s.of('e').runUnknown], ['me', false, undefined, true]);
});

test('세션이 시작해 둔 노드를 새 세션이 넘겨받으면 같은 회차이고, 넘겨준 세션이 읽은 skill은 붙지 않는다', () => {
  const s = setup([{ id: 'impl', run: 'session' }]);
  at(1); s.reads('branch-rule');
  at(2); s.node('impl', 'doing', 'lead');
  appendEvent(s.dir, s.work, { type: 'join', node: 'impl', terminal: 't7' }, 'child');
  at(3); s.node('impl', 'doing', 'child');
  at(4); s.reads('react-quality', 'child');
  // 넘겨준 세션이 그 뒤에 읽은 것은 이 노드의 것이 아니다 (지금 하고 있는 쪽은 새 세션이다)
  at(5); s.reads('team-rules');
  at(9); s.node('impl', 'done', 'child', '커밋 2개');
  const n = s.of('impl');
  assert.equal(n.attempts, 1);
  assert.deepEqual([n.who!.kind, n.who!.session], ['session', 'child']);
  assert.deepEqual(s.skillsOf('impl'), ['react-quality:read']);
  assert.deepEqual(s.view().outside.map(o => o.skill), ['branch-rule', 'team-rules']);
  assert.equal(n.spentMs, 7 * 60_000);
});

test('명령에서 노드 시작을 읽는다', () => {
  assert.deepEqual(nodeStartsIn('muwi node review start'), [{ node: 'review' }]);
  assert.deepEqual(nodeStartsIn('cd x && /p/bin/muwi node "r-1" start --work shop-1 && ls'), [{ node: 'r-1', work: 'shop-1' }]);
  assert.deepEqual(nodeStartsIn('muwi start impl --work=w2'), [{ node: 'impl', work: 'w2' }]);
  // 짧은 옵션의 값을 받는 명령을 거쳐 실행한다
  assert.deepEqual(nodeStartsIn('env -u X muwi node a start'), [{ node: 'a' }]);
  assert.deepEqual(nodeStartsIn('stdbuf -oL muwi node a start; caffeinate -i muwi node b start --work w; nice -n 10 muwi node c start'), [{ node: 'a' }, { node: 'b', work: 'w' }, { node: 'c', joined: 'w' }]);
  assert.deepEqual(nodeStartsIn('grep -e muwi node a start'), []);
  // 큰따옴표 안의 명령 치환은 새 명령 문맥이다: Claude Code의 커밋 꼴에서 본문(따옴표가 홀수 개)에 든 언급은 시작이 아니고, 뒤에 이어 붙인 시작은 읽는다
  const commit = `git commit -m "$(cat <<'EOF'\nfix(core): the "b node\n\nmuwi node b start --work w1 now records the subagent\nEOF\n)"`;
  assert.deepEqual(nodeStartsIn(commit), []);
  assert.deepEqual(nodeStartsIn(`${commit} && muwi node test start --work w1`), [{ node: 'test', work: 'w1' }]);
  assert.deepEqual(nodeStartsIn(`gh pr create --body "$(cat <<'EOF'\nRun "muwi node x start\nEOF\n)" && muwi node pr start`), [{ node: 'pr' }]);
  for (const c of ['echo "$(muwi node x start --work w1)"', 'out="$(muwi node x start --work w1)"', 'echo "$(echo "$(muwi node x start --work w1)")"', 'echo "a $( (cd /r && muwi node x start --work w1) ) b"']) {
    assert.deepEqual(nodeStartsIn(c), [{ node: 'x', work: 'w1' }], c);
  }
  // 산술 명령 (( )) 안의 <<는 heredoc이 아니다
  assert.deepEqual(nodeStartsIn('(( n = 1 << 3 ))\nmuwi node y start --work w1'), [{ node: 'y', work: 'w1' }]);
  // 폴더를 값으로 받는 옵션의 값(…/muwi)은 muwi를 실행하는 것이 아니다
  for (const c of ['pnpm -C ~/work/muwi start --filter web', 'npx --prefix ~/src/muwi start api', 'cd ~/x && pnpm -C ../muwi start dev']) {
    assert.deepEqual(nodeStartsIn(c), [], c);
  }
  assert.deepEqual(nodeStartsIn('pnpm -C ~/work dlx muwi node z start'), [{ node: 'z' }]);
  // 돌려 보내기 뒤의 파일 이름은 인자가 아니다 (xargs가 채우는 --work)
  assert.deepEqual(nodeStartsIn('ls | xargs -n1 muwi node a start --work < works'), [{ node: 'a', anyWork: true }]);
  assert.deepEqual(nodeStartsIn('muwi node a start --work w1 > log 2>&1'), [{ node: 'a', work: 'w1' }]);
  assert.deepEqual(nodeStartsIn('diff <(muwi node a start --work w1) x'), [{ node: 'a', work: 'w1' }]);
  // function f { … }의 몸
  assert.deepEqual(nodeStartsIn('function f { muwi node a start --work w1; }; f'), [{ node: 'a', work: 'w1' }]);
  // 작업을 준 계획도 돌려준다 (훅이 누가 적는지 적어 둔다)
  assert.deepEqual(nodeStartsIn(`muwi plan --work w2 '{}' && muwi node x start`, { joins: false, plans: true }), [{ node: '.plan', work: 'w2', plan: true }, { node: 'x', joined: 'w2' }]);
  assert.deepEqual(nodeStartsIn(`muwi plan '{}'`, { plans: true }), []);
  // xargs가 채우는 자리 표시는 모르는 값이다
  for (const c of ['ls | xargs -I % muwi node a start --work %', 'ls | xargs -I% muwi node a start --work %', 'ls | xargs --replace=@ muwi node a start --work @', 'ls | xargs -i muwi node a start --work {}']) {
    assert.deepEqual(nodeStartsIn(c), [{ node: 'a', anyWork: true }], c);
  }
  // 한 명령으로 여러 작업의 노드를 시작한다. --work는 그 시작의 것만 본다
  assert.deepEqual(nodeStartsIn('muwi node check start --sub --work a; muwi node check start --sub --work b && muwi node impl start'), [
    { node: 'check', work: 'a' },
    { node: 'check', work: 'b' },
    { node: 'impl' },
  ]);
  // --work는 그 시작이 든 단순 명령에서만 본다. 여럿이면 마지막 것 (muwi가 그렇게 고른다)
  assert.deepEqual(nodeStartsIn('muwi node y start && muwi show --work wc'), [{ node: 'y' }]);
  assert.deepEqual(nodeStartsIn('muwi node y start | tee log; muwi status --work wc'), [{ node: 'y' }]);
  assert.deepEqual(nodeStartsIn('muwi node y start --work a --work b'), [{ node: 'y', work: 'b' }]);
  // MUWI_WORK: 같은 단순 명령 앞에 주었거나 앞에서 export했다. --work가 먼저다
  assert.deepEqual(nodeStartsIn('MUWI_WORK=wc muwi node z start'), [{ node: 'z', work: 'wc' }]);
  assert.deepEqual(nodeStartsIn('cd /r && MUWI_WORK="wc" /p/bin/muwi node z start'), [{ node: 'z', work: 'wc' }]);
  assert.deepEqual(nodeStartsIn('export MUWI_WORK=wc; muwi node z start'), [{ node: 'z', work: 'wc' }]);
  assert.deepEqual(nodeStartsIn('MUWI_WORK=wc ls; muwi node z start'), [{ node: 'z' }]);
  assert.deepEqual(nodeStartsIn('MUWI_WORK=wc muwi node z start --work a'), [{ node: 'z', work: 'a' }]);
  // 변수로 준 작업은 명령만 보고 알 수 없다: 어느 작업이든 그 노드면 이 시작이다 (anyWork)
  assert.deepEqual(nodeStartsIn('muwi node z start --work "$W"'), [{ node: 'z', anyWork: true }]);
  assert.deepEqual(nodeStartsIn('muwi node z start --work "$W" && muwi show --work wc'), [{ node: 'z', anyWork: true }]);
  // 목록을 글자로 적은 반복문은 작업마다 펼친다. 목록을 알 수 없으면(while read, $(…)) 어느 작업인지 모른다
  assert.deepEqual(nodeStartsIn('for w in wa wb; do muwi node check start --sub --work=$w; done'), [{ node: 'check', work: 'wa' }, { node: 'check', work: 'wb' }]);
  assert.deepEqual(nodeStartsIn('for w in wa wb\ndo\n  MUWI_WORK="$w" muwi node check start\ndone'), [{ node: 'check', work: 'wa' }, { node: 'check', work: 'wb' }]);
  assert.deepEqual(nodeStartsIn('for n in a b; do muwi node "${n}" start --work w; done'), [{ node: 'a', work: 'w' }, { node: 'b', work: 'w' }]);
  assert.deepEqual(nodeStartsIn('while read w; do muwi node check start --work $w; done < list'), [{ node: 'check', anyWork: true }]);
  assert.deepEqual(nodeStartsIn('for w in $(cat list); do muwi node check start --work $w; done'), [{ node: 'check', anyWork: true }]);
  // heredoc 본문과 주석은 명령이 아니다
  assert.deepEqual(nodeStartsIn("cat > run.sh <<'EOF'\nmuwi node impl start --work A\nEOF\nmuwi node real start"), [{ node: 'real' }]);
  assert.deepEqual(nodeStartsIn('cat <<-END\n\tmuwi node x start\n\tEND\nls'), []);
  assert.deepEqual(nodeStartsIn('muwi node impl start # --work other'), [{ node: 'impl' }]);
  assert.deepEqual(nodeStartsIn('echo hi # muwi node x start'), []);
  assert.deepEqual(nodeStartsIn('muwi node x start>/dev/null --work w'), [{ node: 'x', work: 'w' }]);
  assert.deepEqual(nodeStartsIn('export MUWI_WORK=`cat f`; muwi node z start'), [{ node: 'z', anyWork: true }]);
  assert.deepEqual(nodeStartsIn('export MUWI_WORK=wc; unset MUWI_WORK; muwi node z start'), [{ node: 'z' }]);
  // 뒤에서 돌리는 명령(&)으로 이어도 따로 본다. 출력을 돌려 보내는 2>&1은 끊지 않는다
  assert.deepEqual(nodeStartsIn('muwi node a start --work wa & muwi node b start --work wb 2>&1 >log'), [{ node: 'a', work: 'wa' }, { node: 'b', work: 'wb' }]);
  // 선택지를 노드 id 앞에 줘도 된다
  assert.deepEqual(nodeStartsIn('muwi node --work wa --why "다시 함" x start'), [{ node: 'x', work: 'wa' }]);
  assert.deepEqual(nodeStartsIn('muwi --work wa node x start'), [{ node: 'x', work: 'wa' }]);
  assert.deepEqual(nodeStartsIn('muwi node review done "ok"'), []);
  assert.deepEqual(nodeStartsIn('echo "muwi node x started"'), []);
  assert.deepEqual(nodeStartsIn('echo muwi node x start'), []);
  assert.deepEqual(nodeStartsIn('grep -r "muwi node x start" docs'), []);
  assert.deepEqual(nodeStartsIn('mymuwi node x start'), []);
  assert.deepEqual(nodeStartsIn('muwi node "$N" start'), []);
  // sh -c 앞에서 준 MUWI_WORK는 안쪽 명령의 것이다. 빈 MUWI_WORK는 주지 않은 것이다
  assert.deepEqual(nodeStartsIn("MUWI_WORK=a sh -c 'muwi node x start'"), [{ node: 'x', work: 'a' }]);
  assert.deepEqual(nodeStartsIn('env MUWI_WORK=a bash -c "muwi node x start"'), [{ node: 'x', work: 'a' }]);
  assert.deepEqual(nodeStartsIn('MUWI_WORK= muwi node x start'), [{ node: 'x' }]);
  // 감싸 실행하는 명령과 그 옵션, 명령 치환, 반복문 안의 반복문
  for (const c of ['npx -y muwi node x start', 'pnpm exec muwi node x start', 'pnpm dlx muwi node x start', 'bunx muwi node x start', 'nice -n 10 muwi node x start', 'timeout 30s muwi node x start', 'echo `muwi node x start`']) {
    assert.deepEqual(nodeStartsIn(c), [{ node: 'x' }], c);
  }
  assert.deepEqual(nodeStartsIn(`printf 'a\nb' | xargs -I{} muwi node check start --work {}`), [{ node: 'check', anyWork: true }]);
  assert.deepEqual(nodeStartsIn('ls | xargs muwi node check start --work'), [{ node: 'check', anyWork: true }]);
  assert.deepEqual(
    nodeStartsIn('for w in a b; do for n in x y; do muwi node $n start --work $w; done; done').map(s => `${s.work}/${s.node}`).sort(),
    ['a/x', 'a/y', 'b/x', 'b/y'],
  );
  // 같은 명령의 앞 muwi 명령이 세션이 붙은 작업을 바꾸면 그 뒤의 작업 없는 시작은 그 작업이다 (joined)
  assert.deepEqual(nodeStartsIn(`muwi plan --work w2 '{"nodes":[]}' && muwi node read start`), [{ node: 'read', joined: 'w2' }]);
  assert.deepEqual(nodeStartsIn(`muwi plan --work "$W" '{}' && muwi node read start`), [{ node: 'read', joined: null }]);
  assert.deepEqual(nodeStartsIn(`muwi plan '{}' && muwi node read start`), [{ node: 'read' }]);
  assert.deepEqual(nodeStartsIn(`sh -c "muwi plan --work w2 '{}'" && muwi node read start`), [{ node: 'read', joined: 'w2' }]);
  assert.deepEqual(nodeStartsIn('muwi node a start --work w2 && muwi node b start'), [{ node: 'a', work: 'w2' }, { node: 'b', joined: 'w2' }]);
  // 서브에이전트의 시작과 서브에이전트라고 밝힌 시작은 세션이 붙은 작업을 바꾸지 않는다
  assert.deepEqual(nodeStartsIn('muwi node a start --work w2 && muwi node b start', { joins: false }), [{ node: 'a', work: 'w2' }, { node: 'b' }]);
  assert.deepEqual(nodeStartsIn('muwi node a start --sub --work w2 && muwi node b start'), [{ node: 'a', work: 'w2' }, { node: 'b' }]);
});

test('tool.sh claude: 서브에이전트의 시작·끝과 서브에이전트가 실행한 muwi 명령을 넘긴다', SH, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muwi-hooksh-'));
  const sh = path.resolve(import.meta.dirname, '../hooks/tool.sh');
  const run = (payload: object, mode: string[] = []) =>
    spawnSync('sh', [sh, 'claude', ...mode], { input: JSON.stringify(payload), encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: dir, MUWI_DIR: dir, MUWI_SESSION: '' } });
  const plan: Plan = { work: 'w1', createdAt: '', updatedAt: '', nodes: [{ id: 'main', title: '구현', after: [], status: 'todo' }, { id: 'rev', title: '리뷰', after: [], status: 'todo' }] };
  writePlan(dir, plan);
  clock.now = () => new Date();
  attach(dir, 's1', 'w1', {} as NodeJS.ProcessEnv);
  markNode(dir, 'w1', 'main', 'doing', undefined, 's1', {} as NodeJS.ProcessEnv);
  run({ hook_event_name: 'SubagentStart', session_id: 's1', agent_id: 'ag9', agent_type: 'Explore' });
  run({ hook_event_name: 'PreToolUse', session_id: 's1', tool_name: 'Bash', tool_input: { command: 'muwi node rev start' }, agent_id: 'ag9' }, ['command']);
  assert.deepEqual(pendingStarts(dir, 's1').map(p => [p.work, p.node, p.agent]), [['w1', 'rev', 'ag9']]);
  run({ hook_event_name: 'PreToolUse', session_id: 's1', tool_name: 'Bash', tool_input: { command: 'ls -la' }, agent_id: 'ag9' }, ['command']);
  // 서브에이전트가 muwi node rev start를 실행한다 (명령에는 세션 id만 있다)
  markNode(dir, 'w1', 'rev', 'doing', undefined, 's1', {} as NodeJS.ProcessEnv);
  run({ hook_event_name: 'PostToolUse', session_id: 's1', tool_name: 'Read', tool_input: { file_path: '/x/skills/team-rules/SKILL.md' }, agent_id: 'ag9' });
  run({ hook_event_name: 'SubagentStop', session_id: 's1', agent_id: 'ag9', agent_type: 'Explore' });
  const events = readEvents(dir, 'w1').filter(e => e.type !== 'skill' || !e.carried).map(e =>
    e.type === 'agent' ? `agent:${e.what}:${e.agent}:${e.node ?? ''}`
    : e.type === 'skill' ? `skill:${e.skill}:${e.agent}:${e.node}`
    : e.type === 'node' ? `node:${e.node}:${e.status}:${e.agent ?? ''}`
    : e.type);
  assert.deepEqual(events, ['node:main:doing:', 'agent:start:ag9:main', 'node:rev:doing:ag9', 'skill:team-rules:ag9:rev', 'agent:stop:ag9:']);
  assert.deepEqual(starting(dir, 's1'), []);
});

test('tool.sh claude: 뜬 것을 놓친 서브에이전트(muwi를 업데이트하기 전에 떴다 등)도 명령·읽기를 처음 볼 때 뜬 것으로 적고, 그 뒤로는 node를 띄우지 않는다', SH, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muwi-hooksh-'));
  const sh = path.resolve(import.meta.dirname, '../hooks/tool.sh');
  const run = (payload: object, mode: string[] = []) =>
    spawnSync('sh', [sh, 'claude', ...mode], { input: JSON.stringify(payload), encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: dir, MUWI_DIR: dir, MUWI_SESSION: '' } });
  writePlan(dir, { work: 'w1', createdAt: '', updatedAt: '', nodes: [{ id: 'main', title: '구현', after: [], status: 'todo' }] });
  clock.now = () => new Date();
  attach(dir, 's1', 'w1', ENV);
  run({ hook_event_name: 'UserPromptSubmit', session_id: 's1' });
  markNode(dir, 'w1', 'main', 'doing', undefined, 's1', ENV);
  // SubagentStart 없이 서브에이전트가 파일을 읽고 명령을 실행한다
  run({ hook_event_name: 'PostToolUse', session_id: 's1', tool_name: 'Read', tool_input: { file_path: '/repo/a.ts' }, agent_id: 'agX' });
  assert.deepEqual(runningAgents(dir, 's1'), ['agX']);
  const seenAt = fs.statSync(path.join(dir, 'w1', 'events.jsonl')).mtimeMs;
  run({ hook_event_name: 'PostToolUse', session_id: 's1', tool_name: 'Read', tool_input: { file_path: '/repo/b.ts' }, agent_id: 'agX' });
  // 폴더 이름에 muwi가 들어 있어도(이 저장소) 명령에 muwi가 없으면 넘기지 않는다
  run({ session_id: 's1', cwd: '/Users/me/muwi', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'ls -la' }, agent_id: 'agX' }, ['command']);
  // 세션 자신의 파일 읽기는 여전히 넘기지 않는다
  run({ hook_event_name: 'PostToolUse', session_id: 's1', tool_name: 'Read', tool_input: { file_path: '/repo/c.ts' } });
  assert.equal(fs.statSync(path.join(dir, 'w1', 'events.jsonl')).mtimeMs, seenAt);
  const agentEvents = () => readEvents(dir, 'w1').filter(e => e.type === 'agent').map(e => `${(e as any).what}:${(e as any).agent}:${(e as any).node ?? ''}`);
  assert.deepEqual(agentEvents(), ['start:agX:main']);
  // 세션이 차례를 끝내도 서브에이전트가 도는 동안은 멈춤이 아니다
  run({ hook_event_name: 'Stop', session_id: 's1' });
  const main = () => loadView(dir, 'w1', ENV)!.nodes.find(n => n.id === 'main')!;
  assert.deepEqual([main().quiet, main().subLive], [undefined, true]);
  run({ hook_event_name: 'SubagentStop', session_id: 's1', agent_id: 'agX', agent_type: 'general-purpose' });
  assert.deepEqual(runningAgents(dir, 's1'), []);
  assert.deepEqual([main().quiet, main().subLive], ['stopped', undefined]);
  assert.deepEqual(agentEvents(), ['start:agX:main', 'stop:agX:']);
});

test('마지막 서브에이전트가 끝나도 세션의 표시 폴더는 남긴다 (그 순간 뜨는 서브에이전트가 폴더를 만든 뒤 파일을 쓰려는 참일 수 있다)', () => {
  const s = setup([{ id: 'ra', run: 'subagent' }]);
  at(1); s.sub.start('ag1'); s.sub.stop('ag1');
  assert.deepEqual(runningAgents(s.dir, 'lead'), []);
  assert.ok(fs.existsSync(path.join(s.dir, '.subagents', 'lead')));
  // 폴더는 세션이 끝날 때 치운다
  s.hook({ hook_event_name: 'SessionEnd' });
  assert.equal(fs.existsSync(path.join(s.dir, '.subagents', 'lead')), false);
});

test('Node가 낮으면 무엇이 필요한지 알린다 (조용히 실패하지 않는다)', SH, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muwi-node-'));
  const old = fs.mkdtempSync(path.join(os.tmpdir(), 'muwi-oldnode-'));
  // 22.14인 척하는 node: TypeScript 파일을 실행하지 못한다
  fs.writeFileSync(path.join(old, 'node'), '#!/bin/sh\nif [ "$1" = "-v" ]; then echo v22.14.0; exit 0; fi\necho "ERR_UNKNOWN_FILE_EXTENSION" >&2\nexit 1\n', { mode: 0o755 });
  // 로그인 셸에 묻지 않게 없는 셸을 준다. SHELL을 빼면 macOS의 /bin/sh(bash)가 사용자의 로그인 셸로 채워서,
  // 그 셸이 찾은 Node(CI 러너의 Homebrew Node 같은)로 성공해 버린다. 캐시는 기록 폴더 밖에 둔다
  const env = (p: string) => ({ PATH: p, HOME: dir, MUWI_DIR: dir, SHELL: '/nonexistent/sh', XDG_CACHE_HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'muwi-cache-')) });
  const bin = path.resolve(import.meta.dirname, '../bin/muwi');
  const stale = spawnSync('/bin/sh', [bin, '--version'], { encoding: 'utf8', env: env(`${old}:/usr/bin:/bin`) });
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /muwi: Node 24 이상이 필요해요 \(지금: v22\.14\.0\)/);
  const good = spawnSync('/bin/sh', [bin, '--version'], { encoding: 'utf8', env: env(`${path.dirname(process.execPath)}:/usr/bin:/bin`) });
  assert.equal(good.status, 0, good.stderr);
  assert.match(good.stdout, /^\d+\.\d+\.\d+/);
  assert.equal(good.stderr, '');
  // 기록 폴더에 node 경로 같은 것을 남기지 않는다
  assert.deepEqual(fs.readdirSync(dir), []);

  // 훅도 같다: 어느 도구든 무엇이 필요한지 알리고 실패로 끝난다 (도구는 훅의 실패로 세션을 막지 않는다)
  const sh = path.resolve(import.meta.dirname, '../hooks/tool.sh');
  const start = JSON.stringify({ hook_event_name: 'SessionStart', session_id: 's1' });
  const told = spawnSync('sh', [sh, 'claude'], { input: start, encoding: 'utf8', env: env(`${old}:/usr/bin:/bin`) });
  assert.notEqual(told.status, 0);
  assert.equal(told.stdout, '');
  assert.match(told.stderr, /muwi: Node 24 이상이 필요해요 \(지금: v22\.14\.0\)/);
  const fine = spawnSync('sh', [sh, 'claude'], { input: start, encoding: 'utf8', env: env(`${path.dirname(process.execPath)}:/usr/bin:/bin`) });
  assert.match(JSON.parse(fine.stdout).hookSpecificOutput.additionalContext, /작업 기록 \(muwi\)/);
});

test('셸 설정 없이 실행되면 로그인 셸의 PATH에서 Node를 찾고 캐시해 둔다 (Herdr가 띄운 세션, 그래프 칸)', SH, () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'muwi-shell-'));
  const cache = path.join(home, 'cache');
  const cached = path.join(cache, 'muwi', 'node');
  const old = fs.mkdtempSync(path.join(os.tmpdir(), 'muwi-oldnode-'));
  fs.writeFileSync(path.join(old, 'node'), '#!/bin/sh\nif [ "$1" = "-v" ]; then echo v22.14.0; exit 0; fi\nexit 1\n', { mode: 0o755 });
  // 셸 설정으로만 PATH에 들어가는 Node (nvm, mise 같은)
  const good = fs.mkdtempSync(path.join(os.tmpdir(), 'muwi-goodnode-'));
  const goodNode = path.join(good, 'node');
  fs.symlinkSync(process.execPath, goodNode);
  // 로그인 셸인 척하는 셸: 인사말을 찍고, 셸 설정처럼 PATH를 바꾸고, 받은 명령을 실행한다
  const shell = path.join(home, 'shell');
  const writeShell = (body: string) => fs.writeFileSync(shell, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  const loginShell = `echo "어서 오세요"\nPATH="${good}:/usr/bin:/bin"; export PATH\neval "$2"`;
  writeShell(loginShell);
  const env = (p: string, more: object = {}) => ({ PATH: p, HOME: home, MUWI_DIR: home, SHELL: shell, XDG_CACHE_HOME: cache, ...more });
  const find = (p: string, more: object = {}) =>
    spawnSync('sh', ['-c', `. "${path.resolve(import.meta.dirname, '../src/find-node.sh')}"; muwi_find_node`], { encoding: 'utf8', env: env(p, more) }).stdout.trim();

  // PATH의 node가 24 이상이면 셸을 띄우지 않는다
  assert.equal(find(`${path.dirname(process.execPath)}:/usr/bin:/bin`), 'node');
  assert.equal(fs.existsSync(cached), false);
  // PATH에 없거나 낮으면 로그인 셸의 PATH에서 찾고 캐시에 적는다
  assert.equal(find(`${old}:/usr/bin:/bin`), goodNode);
  assert.equal(fs.readFileSync(cached, 'utf8'), `${goodNode}\n`);
  // 다음부터는 셸을 띄우지 않고 캐시를 쓴다
  writeShell('exit 1');
  assert.equal(find('/usr/bin:/bin'), goodNode);

  // 캐시한 Node가 없어지면 다시 묻는다. 셸에서도 못 찾으면 setup을 실행한 Node를 쓰고, 못 찾았다는 것을 적어 둔다
  fs.rmSync(goodNode);
  assert.equal(find('/usr/bin:/bin', { MUWI_SETUP_NODE: process.execPath }), process.execPath);
  assert.equal(fs.readFileSync(cached, 'utf8'), 'none\n');
  // 못 찾았다고 적은 뒤 한 시간 동안은 셸을 다시 띄우지 않는다 (훅마다 1초씩 늘지 않게)
  fs.symlinkSync(process.execPath, goodNode);
  writeShell(loginShell);
  assert.equal(find('/usr/bin:/bin'), 'node');
  // 캐시를 버리면 (muwi setup) 다시 찾는다
  fs.rmSync(cached);
  assert.equal(find('/usr/bin:/bin'), goodNode);

  // 셸 설정이 멈춰도 시간 제한 뒤에 넘어간다
  fs.rmSync(cached);
  writeShell('exec sleep 30');
  const t = Date.now();
  assert.equal(find('/usr/bin:/bin', { MUWI_SHELL_TIMEOUT: '1' }), 'node');
  assert.ok(Date.now() - t < 5000, `${Date.now() - t}ms`);

  // 명령과 훅이 그 Node로 동작한다
  fs.rmSync(cached);
  writeShell(loginShell);
  const ran = spawnSync('/bin/sh', [path.resolve(import.meta.dirname, '../bin/muwi'), '--version'], { encoding: 'utf8', env: env(`${old}:/usr/bin:/bin`) });
  assert.equal(ran.status, 0, ran.stderr);
  assert.match(ran.stdout, /^\d+\.\d+\.\d+/);
  const start = JSON.stringify({ hook_event_name: 'SessionStart', session_id: 's1' });
  const hook = spawnSync('sh', [path.resolve(import.meta.dirname, '../hooks/tool.sh'), 'claude'], { input: start, encoding: 'utf8', env: env('/usr/bin:/bin') });
  assert.match(JSON.parse(hook.stdout).hookSpecificOutput.additionalContext, /작업 기록 \(muwi\)/);
});


/** muwi 명령을 자식 프로세스로 돌린다 (화면 없이). shop-1 작업을 하나 적어 둔다 */
function bench() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muwi-run-'));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'muwi-run-cwd-'));
  const muwi = (args: string[], env: Record<string, string> = {}) => {
    const r = spawnSync(process.execPath, [CLI, ...args], {
      env: { PATH: process.env.PATH ?? '', HOME: dir, MUWI_DIR: dir, MUWI_SESSION: 'lead', ...env },
      cwd, encoding: 'utf8',
    });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  const plan = JSON.stringify({ title: '링크 추가', nodes: [{ id: 'read', title: '읽기' }, { id: 'impl', title: '화면 구현', after: ['read'], run: 'session', show: 'pane' }, { id: 'review', title: '리뷰', after: ['impl'], run: 'subagent' }] });
  assert.equal(muwi(['plan', '--work', 'shop-1', '--request', '작업해줘', plan]).code, 0);
  return { dir, cwd, muwi };
}

test('적는 명령은 작업을 짐작하지 않는다. 같은 폴더에 남의 끝나지 않은 작업이 있어도 거기에 적지 않는다', () => {
  const { dir, muwi } = bench();
  // 어제의 다른 대화가 남겨 둔 작업 (같은 폴더)
  assert.equal(muwi(['plan', '--work', 'old-100', '--request', 'x', '{"nodes":[{"id":"pr","title":"PR"}]}'], { MUWI_SESSION: 'yesterday' }).code, 0);
  // 오늘의 대화는 muwi run으로 뜬 세션이 아니다 (터미널에 맡은 노드의 이름표가 없다)
  const today = { MUWI_SESSION: 'today', HC_TERMINAL_ID: '' };
  const r = muwi(['add', 'fix', '리뷰 반영', '--after', 'pr', '--why', '리뷰'], today);
  assert.equal(r.code, 1);
  assert.match(r.err, /어느 작업인지 알 수 없어요\. --work <이름>을 붙여요\. 이 폴더의 작업: .*old-100\(진행 중\)/);
  assert.equal(readPlan(dir, 'old-100')!.nodes.length, 1);
  assert.match(muwi(['node', 'pr', 'start'], today).err, /어느 작업인지 알 수 없어요/);
  // 보기만 하는 명령은 짐작해도 된다
  assert.equal(muwi(['show'], { MUWI_SESSION: 'today', MUWI_DIR: dir }).code, 1); // 폴더에 끝나지 않은 작업이 둘이라 고르지 못한다
  assert.match(muwi(['show', 'old-100'], { MUWI_SESSION: 'today' }).out, /old-100/);
  // 붙어 있는 작업은 다 끝난 뒤에도 그 세션의 작업이다 (연장하는 노드를 넣을 수 있다)
  assert.equal(muwi(['node', 'pr', 'start'], { MUWI_SESSION: 'yesterday' }).code, 0);
  assert.equal(muwi(['node', 'pr', 'done'], { MUWI_SESSION: 'yesterday' }).code, 0);
  assert.match(muwi(['add', 'fix', '리뷰 반영', '--after', 'pr', '--why', '리뷰가 달림'], { MUWI_SESSION: 'yesterday' }).out, /노드를 넣었어요: fix \(old-100/);
});

test('계획을 통째로 다시 낼 때 이미 시작했거나 끝난 노드가 빠져 있으면 받지 않는다', () => {
  const { dir, muwi } = bench();
  const child = { MUWI_SESSION: 'child' };
  // 새 세션이 자기 일을 쪼개서 노드를 넣고 시작했다
  assert.equal(muwi(['add', 'impl-api', 'API 연결', '--after', 'read', '--why', '쪼갬', '--work', 'shop-1'], child).code, 0);
  // 노드를 넣는 것만으로는 그 작업에 붙지 않는다. 시작할 때 붙는다
  assert.equal(muwi(['node', 'impl-api', 'start', '--work', 'shop-1'], child).code, 0);
  // 리드는 그걸 모른 채 갖고 있던 계획에 lint만 더해서 다시 낸다
  const stale = JSON.stringify({ nodes: [{ id: 'read', title: '읽기' }, { id: 'impl', title: '화면 구현', after: ['read'] }, { id: 'review', title: '리뷰', after: ['impl'] }, { id: 'lint', title: 'lint', after: ['impl'] }] });
  const r = muwi(['plan', '--why', 'lint 추가', stale]);
  assert.equal(r.code, 2);
  assert.match(r.err, /이미 시작했거나 끝난 노드가 새 계획에 없어요: impl-api\(● API 연결\)/);
  assert.match(r.err, /muwi remove <id> --why/);
  assert.ok(readPlan(dir, 'shop-1')!.nodes.some(n => n.id === 'impl-api' && n.status === 'doing' && n.by?.session === 'child'));
  // 아직 시작하지 않은 노드가 빠지는 것은 평범한 계획 변경이다. 하고 있는 쪽 기록은 계획을 바꿔도 이어진다
  const fresh = JSON.stringify({ nodes: [{ id: 'read', title: '읽기' }, { id: 'impl', title: '화면 구현', after: ['read'] }, { id: 'impl-api', title: 'API 연결', after: ['read'] }, { id: 'lint', title: 'lint', after: ['impl'] }] });
  assert.equal(muwi(['plan', '--why', 'lint 추가, 리뷰는 뺌', fresh]).code, 0);
  const plan = readPlan(dir, 'shop-1')!;
  assert.deepEqual(plan.nodes.map(n => n.id), ['read', 'impl', 'impl-api', 'lint']);
  assert.deepEqual([plan.nodes[2].attempt, plan.nodes[2].by?.session], [1, 'child']);
  assert.equal(plan.schema, SCHEMA);
});

test('뺀 노드의 기록은 남는다. 하던 노드를 빼면 알려 주고, 그 노드에 남긴 표시도 보인다', () => {
  const { muwi } = bench();
  assert.equal(muwi(['node', 'review', 'start']).code, 0);
  assert.equal(muwi(['flag', 'review', '리뷰가 구현 전에 시작됨']).code, 0);
  const r = muwi(['remove', 'review', '--why', '리뷰는 PR에서 받기로 함']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /review는 하는 중였어요\. 기록은 남아 있어요/);
  const shown = muwi(['show', 'shop-1']).out;
  assert.match(shown, /빠진 노드\n +\S+ +\S+ +● review +리뷰 +이유: 리뷰는 PR에서 받기로 함/);
  assert.match(shown, /문제 표시\n +\S+ +\S+ +review\(빠진 노드\) · 리뷰가 구현 전에 시작됨/);
});

test('muwi show: 다시 한 노드는 회차별로, 훅이 보지 못한 세션과 한꺼번에 적은 노드는 그렇게 적는다', () => {
  const { dir, muwi } = bench();
  const hook = (payload: object) => spawnSync(process.execPath, [CLI, 'hook', '--from', 'claude'], { input: JSON.stringify(payload), encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: dir, MUWI_DIR: dir } });
  // 훅이 한 번도 돌지 않은 세션
  assert.equal(muwi(['node', 'read', 'start'], { MUWI_SESSION: 'bare', HC_TERMINAL_ID: '' }).code, 1); // 붙은 작업이 없다
  assert.equal(muwi(['node', 'read', 'start', '--work', 'shop-1'], { MUWI_SESSION: 'bare' }).code, 0);
  assert.equal(muwi(['node', 'read', 'done', '요구사항 2건'], { MUWI_SESSION: 'bare' }).code, 0);
  // 훅이 보고 있는 세션: 처음엔 skill 없이, 다시 할 때는 읽고
  hook({ hook_event_name: 'SessionStart', session_id: 'lead' });
  assert.equal(muwi(['node', 'impl', 'start']).code, 0);
  assert.equal(muwi(['node', 'impl', 'done', 'feature/x']).code, 0);
  hook({ hook_event_name: 'PostToolUse', session_id: 'lead', tool_name: 'Skill', tool_input: { skill: 'branch-rule' } });
  assert.equal(muwi(['node', 'impl', 'start']).code, 0);
  assert.equal(muwi(['node', 'impl', 'done', 'feature/PROJ-1']).code, 0);
  const shown = muwi(['show', 'shop-1']).out;
  assert.match(shown, /read +읽기 +\([^)]*\)\n +결과: 요구사항 2건\n +읽은 skill: 볼 수 없었음\(이 세션에서 훅이 돌지 않았어요\)/);
  assert.match(shown, /impl +화면 구현 +← read +\(2회차 · /);
  assert.match(shown, /\n +1회차 · [^\n]*읽은 skill: 기록 없음\(시작과 끝을 한꺼번에 적었어요\) · 결과: feature\/x\n +2회차 · [^\n]*이미 읽은 상태: branch-rule/);
  const json = JSON.parse(muwi(['show', 'shop-1', '--json']).out);
  assert.deepEqual(json.nodes.find((n: any) => n.id === 'impl').tries.map((x: any) => [x.n, x.note]), [[1, 'feature/x'], [2, 'feature/PROJ-1']]);
});

test('작업 목록은 그 작업을 한 대화들을 알려 준다: 계획을 낸 대화 먼저, 나머지는 최근에 본 순', () => {
  const s = setup([{ id: 'a' }, { id: 'b', after: ['a'] }, { id: 'c', after: ['b'] }]);
  at(1); s.node('a', 'doing', 'old'); s.node('a', 'done', 'old');
  at(2); s.node('b', 'doing', 'new'); s.node('b', 'done', 'new');
  const w = loadBoard(s.dir).works.find(x => x.work === s.work)!;
  assert.deepEqual(w.talks, ['lead', 'new', 'old']);
});

test('서브에이전트가 하는 노드: 서브에이전트가 끝나기 전에는 세션이 차례를 끝내도 멈춤이 아니고, 끝났는데 노드를 끝내지 않았으면 멈춤이다', () => {
  const s = setup([{ id: 'main' }, { id: 'ra', after: ['main'], run: 'subagent' }, { id: 'rb', after: ['main'], run: 'subagent' }]);
  at(1); s.hook({ hook_event_name: 'UserPromptSubmit' }); s.node('main', 'doing', 'lead');
  // 훅이 서브에이전트를 보지 못한 도구: 스스로 밝힌 서브에이전트(--sub)는 끝났는지 알 수 없다 (그때 도는 서브에이전트가 없다. 있으면 후보로 적는다)
  at(2); assert.ok(markNode(s.dir, s.work, 'rb', 'doing', undefined, 'lead', ENV, { sub: true }));
  at(2); s.sub.start('ag1'); s.sub.runs('ag1', 'muwi node ra start'); s.node('ra', 'doing', 'lead');
  // 세션이 서브에이전트를 뒤에서 돌려 두고 차례를 끝냈다. 터미널이 없는 세션(Orca의 채팅 세션 등)은 훅이 적은 차례만 안다
  at(3); s.hook({ hook_event_name: 'Stop' });
  assert.deepEqual([s.of('ra').quiet, s.of('ra').subLive], [undefined, true]);
  assert.deepEqual([s.of('rb').quiet, s.of('rb').subLive], ['stopped', undefined]);
  // 세션이 직접 하던 노드도 멈춘 것이 아니다: 세션은 자기가 띄운 서브에이전트(ra를 맡은 ag1)를 기다린다. 작업은 응답 대기로 가지 않는다
  assert.deepEqual([s.of('main').quiet, s.of('main').subLive], [undefined, true]);
  assert.deepEqual([s.view().state, s.view().quiet], ['doing', undefined]);
  // 목록(그래프 칸이 앱의 세션 상태로 다시 보는 것)에도 붙는다
  const board = loadBoard(s.dir, ENV).works.find(w => w.work === s.work)!;
  assert.deepEqual(board.active.map(n => [n.id, n.quiet, n.subLive]), [['main', undefined, true], ['ra', undefined, true], ['rb', 'stopped', undefined]]);
  // 서브에이전트가 끝났는데 노드를 끝내지 않았다: 그때는 멈춘 것이다
  at(4); s.sub.stop('ag1');
  assert.deepEqual([s.of('ra').quiet, s.of('ra').subLive], ['stopped', undefined]);
  assert.equal(s.of('main').quiet, 'stopped');
  assert.deepEqual([s.view().state, s.view().quiet], ['waiting', 'stopped']);
  // 세션이 같은 서브에이전트에게 이어 시키면 같은 id로 다시 뜬다: 마지막 사건을 따른다
  at(5); s.sub.start('ag1');
  assert.deepEqual([s.of('ra').quiet, s.of('ra').subLive], [undefined, true]);
});

test('같은 노드를 시작하겠다고 남긴 서브에이전트가 여럿이면 누구의 시작인지 모른다: 후보를 함께 적고, 그중 하나라도 돌면 멈춤이 아니다 (먼저 남긴 쪽이 거절됐거나 먼저 끝나도)', () => {
  for (const aRuns of [false, true]) {
    const s = setup([{ id: 'x', run: 'subagent' }]);
    at(1); s.hook({ hook_event_name: 'UserPromptSubmit' }); s.sub.start('agA'); s.sub.start('agB');
    // A가 먼저 남겼지만 권한 확인을 기다리는 사이 B가 먼저 실행한다
    at(2); s.sub.runs('agA', 'muwi node x start --sub --work w1'); s.sub.runs('agB', 'muwi node x start --sub --work w1');
    assert.ok(markNode(s.dir, s.work, 'x', 'doing', undefined, 'lead', ENV, { sub: true }));
    const start = readEvents(s.dir, s.work).findLast(e => e.type === 'node' && e.status === 'doing') as { agent?: string; maybe?: string[] };
    assert.deepEqual([start.agent, start.maybe], ['agA', ['agB']]);
    // A는 거절됐거나(aRuns false) 뒤늦게 실행했다
    if (aRuns) assert.ok(markNode(s.dir, s.work, 'x', 'doing', undefined, 'lead', ENV, { sub: true }));
    // A가 먼저 끝났다. 실제로 시작한 B는 아직 돈다
    at(3); s.hook({ hook_event_name: 'Stop' }); s.sub.stop('agA');
    assert.deepEqual([s.of('x').quiet, s.of('x').subLive, s.view().state], [undefined, true, 'doing'], String(aRuns));
    // B도 끝났는데 노드를 끝내지 않았다: 그때는 멈춘 것이다
    at(4); s.sub.stop('agB');
    assert.deepEqual([s.of('x').quiet, s.of('x').subLive], ['stopped', undefined], String(aRuns));
  }
});

test('--sub 없이 같은 노드를 시작하겠다고 남긴 리뷰어 둘: 늦게 남긴 쪽이 먼저 실행해도 둘째 시작이 세션의 것으로 적히지 않는다 (다른 작업의 노드여도 세션이 붙은 작업은 그대로)', () => {
  for (const other of [false, true]) {
    const s = setup([{ id: 'main' }, { id: 'review' }]);
    const work = other ? 'w2' : 'w1';
    if (other) writePlan(s.dir, { work: 'w2', createdAt: new Date(T0).toISOString(), updatedAt: new Date(T0).toISOString(), nodes: [{ id: 'review', title: 'review', after: [], status: 'todo' }] });
    const before = (agent: string, use: string) =>
      s.hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: `muwi node review start --work ${work}` }, tool_use_id: use, agent_id: agent }, 'command');
    const after = (agent: string, use: string) => s.hook({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'x' }, tool_use_id: use, agent_id: agent }, 'after');
    at(1); s.hook({ hook_event_name: 'UserPromptSubmit' }); s.node('main', 'doing', 'lead');
    s.sub.start('r1'); s.sub.start('r3');
    // r1이 먼저 남겼지만 권한 확인을 기다리는 사이 r3이 먼저 실행한다
    before('r1', 'tu1'); before('r3', 'tu3');
    // muwi node … start는 서브에이전트의 명령이면 세션이 붙은 작업을 바꾸지 않는다 (fromSubagent)
    assert.equal(fromSubagent(s.dir, work, 'review', 'lead'), true);
    assert.ok(markNode(s.dir, work, 'review', 'doing', undefined, 'lead', ENV));
    after('r3', 'tu3');
    // 이제 r1의 명령이 실행된다: 남은 항목은 r1의 것 하나다
    assert.equal(fromSubagent(s.dir, work, 'review', 'lead'), true, String(other));
    assert.ok(markNode(s.dir, work, 'review', 'doing', undefined, 'lead', ENV));
    after('r1', 'tu1');
    const starts = readEvents(s.dir, work).filter(e => e.type === 'node' && e.node === 'review' && e.status === 'doing') as { agent?: string; maybe?: string[] }[];
    assert.deepEqual(starts.map(e => [e.agent, e.maybe]), [['r1', ['r3']], ['r1', undefined]], String(other));
    assert.deepEqual(starting(s.dir, 'lead'), [], String(other));
  }
  // 같은 노드를 시작하겠다고 남긴 서브에이전트의 항목이 아직 있어도, 세션 자신이 하던 그 노드를 끝낸 것은 세션의 명령이다
  const s = setup([{ id: 'x' }]);
  at(1); s.node('x', 'doing', 'lead'); s.sub.start('r9'); s.sub.runs('r9', 'muwi node x start');
  assert.equal(fromSubagent(s.dir, 'w1', 'x', 'lead', false, false), false);
  assert.equal(fromSubagent(s.dir, 'w1', 'x', 'lead'), true);
});

test('서브에이전트가 다른 작업의 노드를 맡아도(--work), 그 서브에이전트가 끝나기 전에는 멈춤이 아니다', () => {
  const s = setup([{ id: 'main' }]);
  writePlan(s.dir, { work: 'w2', createdAt: new Date(T0).toISOString(), updatedAt: new Date(T0).toISOString(), nodes: [{ id: 'x', title: 'x', after: [], status: 'todo' }] });
  at(1); s.hook({ hook_event_name: 'UserPromptSubmit' }); s.node('main', 'doing', 'lead');
  // 세션은 w1에 붙어 있고, 서브에이전트는 w2의 노드를 시작한다
  at(2); s.sub.start('ag1'); s.sub.runs('ag1', 'muwi node x start --work w2');
  assert.ok(markNode(s.dir, 'w2', 'x', 'doing', undefined, 'lead', ENV));
  at(3); s.hook({ hook_event_name: 'Stop' });
  const x = () => loadView(s.dir, 'w2', ENV)!.nodes.find(n => n.id === 'x')!;
  assert.deepEqual([x().quiet, x().subLive, x().who?.kind], [undefined, true, 'subagent']);
  // 세션이 w1에서 직접 하는 노드도 그 서브에이전트를 기다리는 것이다. w1은 응답 대기로 가지 않는다
  assert.deepEqual([s.of('main').quiet, s.of('main').subLive, s.view().state], [undefined, true, 'doing']);
  at(4); s.sub.stop('ag1');
  assert.deepEqual([x().quiet, x().subLive], ['stopped', undefined]);
  assert.deepEqual([s.of('main').quiet, s.view().state], ['stopped', 'waiting']);
});

test('뜰 때의 훅(SubagentStart)이 오지 않아도, 서브에이전트가 노드를 시작했으면 끝날 때까지 멈춤이 아니다', () => {
  const s = setup([{ id: 'ra', run: 'subagent' }]);
  at(1); s.hook({ hook_event_name: 'UserPromptSubmit' });
  at(2); s.sub.runs('ag2', 'muwi node ra start'); s.node('ra', 'doing', 'lead');
  at(3); s.hook({ hook_event_name: 'Stop' });
  assert.deepEqual([s.of('ra').quiet, s.of('ra').subLive], [undefined, true]);
  at(4); s.sub.stop('ag2');
  assert.deepEqual([s.of('ra').quiet, s.of('ra').subLive], ['stopped', undefined]);
});

test('같은 회차를 다른 세션이 이어받았으면, 넘겨준 세션의 서브에이전트는 그 노드의 멈춤을 가리지 않는다', () => {
  const s = setup([{ id: 'a' }]);
  writePlan(s.dir, { work: 'w2', createdAt: new Date(T0).toISOString(), updatedAt: new Date(T0).toISOString(), nodes: [{ id: 'b', title: 'b', after: [], status: 'todo' }] });
  at(1); s.hook({ hook_event_name: 'UserPromptSubmit' }); s.node('a', 'doing', 'lead'); s.sub.start('agA');
  // s2가 같은 회차를 이어받고, lead는 w2로 가서 그 서브에이전트를 계속 돌린다
  at(2); s.hook({ hook_event_name: 'UserPromptSubmit' }, 'record', 's2'); s.node('a', 'doing', 's2');
  at(3); assert.ok(markNode(s.dir, 'w2', 'b', 'doing', undefined, 'lead', ENV)); attach(s.dir, 'lead', 'w2', ENV);
  at(4); s.hook({ hook_event_name: 'Stop' }, 'record', 's2');
  assert.deepEqual([s.of('a').quiet, s.of('a').subLive, s.view().state], ['stopped', undefined, 'waiting']);
  // 이어받은 세션의 서브에이전트가 돌면 멈춤이 아니다
  at(5); s.sub.start('agB', 's2');
  assert.deepEqual([s.of('a').quiet, s.of('a').subLive, s.view().state], [undefined, true, 'doing']);
});

test('세션이 끝나면 그 세션의 서브에이전트 표시를 지운다. 오래된 표시는 board가 치운다', () => {
  const s = setup([{ id: 'ra', run: 'subagent' }]);
  at(1); s.sub.start('ag1'); s.sub.start('ag2');
  assert.deepEqual(runningAgents(s.dir, 'lead').sort(), ['ag1', 'ag2']);
  s.sub.stop('ag2');
  assert.deepEqual(runningAgents(s.dir, 'lead'), ['ag1']);
  s.hook({ hook_event_name: 'SessionEnd' });
  assert.deepEqual(runningAgents(s.dir, 'lead'), []);
  // 끝도 세션 끝도 오지 않은 표시: 7일이 지나면 치운다
  s.sub.start('ag3', 'other');
  pruneAgents(s.dir, 7, Date.now() + 6 * 86_400_000);
  assert.deepEqual(runningAgents(s.dir, 'other'), ['ag3']);
  pruneAgents(s.dir, 7, Date.now() + 8 * 86_400_000);
  assert.deepEqual(runningAgents(s.dir, 'other'), []);
});

test('오래된 "곧 시작한다" 폴더를 치울 때 그 안의 새 항목은 두고 오래된 항목만 지운다 (치우는 사이 훅이 새로 적은 항목을 지우지 않게)', () => {
  const s = setup([{ id: 'x' }]);
  addStarting(s.dir, 'lead', [{ agent: 'old', work: 'w1', node: 'x' }]);
  const folder = path.join(s.dir, '.subagents', 'lead', '.starting');
  const week = new Date(Date.now() - 8 * 86_400_000);
  for (const f of fs.readdirSync(folder)) fs.utimesSync(path.join(folder, f), week, week);
  addStarting(s.dir, 'lead', [{ agent: 'fresh', work: 'w1', node: 'x' }]);
  // 폴더의 시각이 오래됐다 (훅이 시각을 본 뒤 새 항목을 적은 것과 같다)
  fs.utimesSync(folder, week, week);
  fs.utimesSync(path.join(s.dir, '.subagents', 'lead'), week, week);
  pruneAgents(s.dir);
  const left = fs.readdirSync(folder).map(f => JSON.parse(fs.readFileSync(path.join(folder, f), 'utf8')).agent);
  assert.deepEqual(left, ['fresh']);
  // 다 오래됐으면 폴더와 빈 세션 폴더도 치운다
  for (const f of fs.readdirSync(folder)) fs.utimesSync(path.join(folder, f), week, week);
  fs.utimesSync(folder, week, week);
  fs.utimesSync(path.join(s.dir, '.subagents', 'lead'), week, week);
  pruneAgents(s.dir);
  pruneAgents(s.dir);
  assert.equal(fs.existsSync(path.join(s.dir, '.subagents', 'lead')), false);
});

test('서브에이전트 여럿이 한꺼번에 떠도(훅이 동시에 돈다) 표시를 잃지 않는다', async () => {
  const s = setup([{ id: 'ra', run: 'subagent' }]);
  const { spawn } = await import('node:child_process');
  const code = `const m = await import(${JSON.stringify(new URL('../src/session.ts', import.meta.url).href)}); m.markAgent(process.argv[1], 'lead', process.argv[2], true);`;
  const ids = Array.from({ length: 12 }, (_, i) => `par${i}`);
  await Promise.all(ids.map(id => new Promise<void>((resolve, reject) => {
    const c = spawn(process.execPath, ['--input-type=module', '-e', code, s.dir, id], { stdio: 'ignore' });
    c.on('exit', n => (n === 0 ? resolve() : reject(new Error(`exit ${n}`))));
  })));
  assert.deepEqual(runningAgents(s.dir, 'lead').sort(), [...ids].sort());
});

test('끝난 서브에이전트가 남긴 "곧 시작한다"는 버린다: 부모가 같은 id의 노드를 시작해도 그 서브에이전트의 것이 아니고 표시도 되살아나지 않는다', () => {
  const s = setup([{ id: 'main' }, { id: 'x', after: ['main'] }, { id: 'y', after: ['main'] }]);
  at(1); s.hook({ hook_event_name: 'UserPromptSubmit' }); s.node('main', 'doing', 'lead');
  // 서브에이전트의 명령에 muwi node x start가 들어 있었지만 실행되지 않았다 (권한 거부, 앞 명령의 실패 등)
  at(2); s.sub.start('ag1'); s.sub.runs('ag1', 'muwi node x start'); s.sub.start('ag2'); s.sub.runs('ag2', 'muwi node y start');
  s.sub.stop('ag1');
  // 끝난 서브에이전트의 것만 버린다. 아직 도는 서브에이전트의 것은 남는다
  assert.deepEqual(starting(s.dir, 'lead'), [`${s.work}/y`]);
  // 1분 뒤 부모 세션이 같은 id의 노드를 직접 시작한다
  at(3); s.node('x', 'doing', 'lead');
  assert.deepEqual(runningAgents(s.dir, 'lead'), ['ag2']);
  assert.equal(s.of('x').agent, undefined);
  // 세션이 직접 하는 노드는 아직 도는 서브에이전트(ag2)가 있는 동안 멈춤이 아니고, 그것도 끝나면 멈춤이다
  at(4); s.hook({ hook_event_name: 'Stop' });
  assert.deepEqual([s.of('x').quiet, s.of('x').subLive], [undefined, true]);
  s.sub.stop('ag2');
  assert.deepEqual([s.of('x').quiet, s.of('x').subLive], ['stopped', undefined]);
});

test('창을 닫아 죽은 세션을 다시 열면(--resume) 그때 돌던 서브에이전트의 표시를 지운다. 요약(compact)은 같은 프로세스라 그대로 둔다', () => {
  const s = setup([{ id: 'ra', run: 'subagent' }]);
  at(1); s.hook({ hook_event_name: 'SessionStart', source: 'startup' }); s.hook({ hook_event_name: 'UserPromptSubmit' });
  at(2); s.sub.start('ag1'); s.sub.runs('ag1', 'muwi node ra start'); s.node('ra', 'doing', 'lead');
  at(3); s.hook({ hook_event_name: 'SessionStart', source: 'compact' });
  assert.deepEqual(runningAgents(s.dir, 'lead'), ['ag1']);
  // 끝(SessionEnd) 없이 프로세스가 사라졌고, 사람이 같은 대화를 다시 연다
  at(4); s.hook({ hook_event_name: 'SessionStart', source: 'resume' }); s.hook({ hook_event_name: 'UserPromptSubmit' });
  assert.deepEqual(runningAgents(s.dir, 'lead'), []);
  at(5); s.hook({ hook_event_name: 'Stop' });
  assert.deepEqual([s.of('ra').quiet, s.of('ra').subLive], ['stopped', undefined]);
});

test('세션이 시작해 두고 서브에이전트를 띄워 맡긴 노드: 그 서브에이전트가 끝나기 전에는 세션이 차례를 끝내도 멈춤이 아니다', () => {
  const s = setup([{ id: 'review', run: 'subagent' }, { id: 'next', after: ['review'] }]);
  at(1); s.hook({ hook_event_name: 'UserPromptSubmit' }); s.node('review', 'doing', 'lead');
  // 서브에이전트는 노드를 다시 시작하지 않고 일한다
  at(2); s.sub.start('agH');
  at(3); s.hook({ hook_event_name: 'Stop' });
  assert.deepEqual([s.of('review').quiet, s.of('review').subLive], [undefined, true]);
  assert.deepEqual([s.view().state, s.view().quiet], ['doing', undefined]);
  at(4); s.sub.stop('agH');
  assert.deepEqual([s.of('review').quiet, s.of('review').subLive], ['stopped', undefined]);
});

test('점만으로 된 세션 id나 서브에이전트 id로 표시를 적고 지워도 기록 폴더를 건드리지 않는다', () => {
  const s = setup([{ id: 'ra' }]);
  fs.writeFileSync(path.join(s.dir, 'setup.json'), '{}');
  for (const key of ['..', '.']) {
    markAgent(s.dir, key, 'setup.json', true);
    markAgent(s.dir, key, 'setup.json', false);
    clearAgents(s.dir, key);
  }
  markAgent(s.dir, 'lead', '..', true);
  assert.ok(runningAgents(s.dir, 'lead').includes(agentName('..')));
  clearAgents(s.dir, 'lead');
  assert.ok(fs.existsSync(path.join(s.dir, 'setup.json')));
  assert.ok(readPlan(s.dir, 'w1'));
});

test('같은 세션의 훅 여럿이 한꺼번에 "곧 시작한다"를 적어도 서로의 것을 잃지 않는다', async () => {
  const s = setup([{ id: 'ra', run: 'subagent' }]);
  const { spawn } = await import('node:child_process');
  const ids = Array.from({ length: 12 }, (_, i) => `n${i}`);
  for (const id of ids) markAgent(s.dir, 'lead', id, true);
  const code = `const m = await import(${JSON.stringify(new URL('../src/session.ts', import.meta.url).href)});
const [dir, id] = process.argv.slice(1);
m.addStarting(dir, 'lead', [{ agent: id, work: 'w1', node: id }]);`;
  await Promise.all(ids.map(id => new Promise<void>((resolve, reject) => {
    const c = spawn(process.execPath, ['--input-type=module', '-e', code, s.dir, id], { stdio: 'ignore' });
    c.on('exit', n => (n === 0 ? resolve() : reject(new Error(`exit ${n}`))));
  })));
  clock.now = () => new Date();
  assert.deepEqual(starting(s.dir, 'lead').sort(), ids.map(id => `w1/${id}`).sort());
});

test('죽은 훅이 남긴 세션 잠금을 여럿이 동시에 넘겨받아도 세션 파일에 적은 것을 잃지 않는다', async () => {
  const s = setup([{ id: 'ra' }]);
  const { spawn } = await import('node:child_process');
  // 죽은 프로세스가 쥔 잠금 (훅이 시간 제한에 잘렸다)
  const dead = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).stdout;
  const lock = path.join(s.dir, '.sessions', '.lead.lock');
  fs.mkdirSync(lock);
  fs.writeFileSync(`${lock}.pid`, `${dead} ${fs.statSync(lock).ino} ${fs.statSync(lock).birthtimeMs}\n`);
  const code = `const m = await import(${JSON.stringify(new URL('../src/session.ts', import.meta.url).href)});
const [dir, id, go] = process.argv.slice(1);
while (Date.now() < Number(go)) {}
m.touchSession(dir, 'lead', old => ({ agents: { ...(old?.agents ?? {}), [id]: { work: 'w1', own: false } } }), {});`;
  const ids = Array.from({ length: 16 }, (_, i) => `a${i}`);
  // 모두 같은 순간에 잠금을 만나게 한다
  const go = String(Date.now() + 1500);
  await Promise.all(ids.map(id => new Promise<void>((resolve, reject) => {
    const c = spawn(process.execPath, ['--input-type=module', '-e', code, s.dir, id, go], { stdio: 'ignore' });
    c.on('exit', n => (n === 0 ? resolve() : reject(new Error(`exit ${n}`))));
  })));
  assert.deepEqual(Object.keys(readSession(s.dir, 'lead')?.agents ?? {}).sort(), [...ids].sort());
  // 잠금은 풀렸고, 쥔 쪽의 번호는 잠금 폴더 밖(<잠금>.pid)에 적는다: 옛 판(폴더를 rmdir로 넘겨받는다)이 만나도 넘겨받을 수 있다
  assert.equal(fs.existsSync(lock), false);
  withLock(path.join(s.dir, '.sessions'), () => {
    assert.deepEqual(fs.readdirSync(lock), []);
    assert.equal(fs.readFileSync(`${lock}.pid`, 'utf8').split(' ')[0], String(process.pid));
  }, { name: '.lead.lock' });
  assert.deepEqual([fs.existsSync(lock), fs.existsSync(`${lock}.pid`)], [false, false]);
});

test('서브에이전트가 명령 하나로 여러 작업의 노드를 시작해도 모두 그 서브에이전트의 것이다', () => {
  const s = setup([{ id: 'main' }]);
  for (const w of ['wa', 'wb']) writePlan(s.dir, { work: w, createdAt: new Date(T0).toISOString(), updatedAt: new Date(T0).toISOString(), nodes: [{ id: 'check', title: 'check', after: [], status: 'todo' }] });
  at(1); s.hook({ hook_event_name: 'UserPromptSubmit' }); s.node('main', 'doing', 'lead');
  at(2); s.sub.start('ag1'); s.sub.runs('ag1', 'muwi node check start --sub --work wa; muwi node check start --sub --work wb');
  for (const w of ['wa', 'wb']) assert.ok(markNode(s.dir, w, 'check', 'doing', undefined, 'lead', ENV, { sub: true }));
  assert.deepEqual(starting(s.dir, 'lead'), []);
  const check = (w: string) => loadView(s.dir, w, ENV)!.nodes.find(n => n.id === 'check')!;
  at(3); s.hook({ hook_event_name: 'Stop' });
  for (const w of ['wa', 'wb']) assert.deepEqual([check(w).agent, check(w).subLive, check(w).quiet], ['ag1', true, undefined], w);
  at(4); s.sub.stop('ag1');
  for (const w of ['wa', 'wb']) assert.equal(check(w).quiet, 'stopped', w);
});

test('예전에 노드를 맡았던 서브에이전트를 이어 시켜도(같은 id로 다시 뜬다) 세션이 하는 노드는 그것을 기다린다', () => {
  const s = setup([{ id: 'x' }, { id: 'y', after: ['x'] }]);
  at(1); s.hook({ hook_event_name: 'UserPromptSubmit' });
  at(2); s.sub.start('agD'); s.sub.runs('agD', 'muwi node x start'); s.node('x', 'doing', 'lead');
  assert.equal(s.of('x').agent, 'agD');
  s.node('x', 'done', 'lead', 'ok'); s.sub.stop('agD');
  at(3); s.node('y', 'doing', 'lead');
  at(4); s.sub.start('agD'); s.hook({ hook_event_name: 'Stop' });
  assert.deepEqual([s.of('y').quiet, s.of('y').subLive, s.view().state], [undefined, true, 'doing']);
});

test('같은 서브에이전트를 처음 보는 훅이 여럿 와도 뜬 것은 한 번만 적는다', () => {
  const s = setup([{ id: 'main' }]);
  at(1); s.node('main', 'doing', 'lead');
  // SubagentStart를 놓친 서브에이전트의 명령 둘 (동시에 오면 표시를 먼저 만든 쪽만 적는다: markAgent가 새로 만들었을 때만 true)
  s.sub.runs('ag1', 'ls'); s.sub.runs('ag1', 'pwd');
  assert.equal(markAgent(s.dir, 'lead', 'ag1', true), false);
  assert.deepEqual(readEvents(s.dir, s.work).filter(e => e.type === 'agent').map(e => (e as { what: string }).what), ['start']);
});

test('끝 소식이 오지 않은 서브에이전트 표시는 12시간 소식이 없으면 믿지 않고, 표시마다 7일 지나면 치운다. 점으로 시작하는 파일은 서브에이전트가 아니다', () => {
  const s = setup([{ id: 'main' }]);
  at(1); s.hook({ hook_event_name: 'UserPromptSubmit' }); s.node('main', 'doing', 'lead');
  s.sub.start('ag1'); s.sub.start('ag2');
  const file = (a: string) => path.join(s.dir, '.subagents', 'lead', a);
  const ago = (h: number) => new Date(Date.now() - h * 3_600_000);
  fs.utimesSync(file('ag1'), ago(13), ago(13));
  fs.writeFileSync(file('.DS_Store'), '');
  assert.deepEqual(runningAgents(s.dir, 'lead'), ['ag2']);
  // 소식이 오면(그 서브에이전트의 muwi 명령, skill 읽기) 다시 믿는다
  s.sub.reads('ag1', 'team-rules');
  assert.deepEqual(runningAgents(s.dir, 'lead').sort(), ['ag1', 'ag2']);
  // 7일 넘게 소식이 없는 표시는 board가 치운다. 다른 서브에이전트가 오가서 폴더의 시각이 새것이어도
  fs.utimesSync(file('ag2'), ago(24 * 8), ago(24 * 8));
  pruneAgents(s.dir);
  assert.deepEqual([fs.existsSync(file('ag1')), fs.existsSync(file('ag2'))], [true, false]);
});

test('시작 훅 없이 새 프로세스에서 이어진 세션은 옛 프로세스의 서브에이전트 표시를 치운다', () => {
  const s = setup([{ id: 'main' }]);
  const claude = (pid: number, start: string): ProcRow => ({ pid, ppid: 1, start, args: 'claude' });
  const use = (agent: ProcRow) => setProcessTable(() => [{ pid: process.ppid, ppid: agent.pid, start: 'S', args: 'zsh' }, agent]);
  try {
    use(claude(9001, 'A'));
    at(1); s.hook({ hook_event_name: 'UserPromptSubmit' }); s.node('main', 'doing', 'lead');
    s.sub.start('ag1');
    assert.deepEqual(runningAgents(s.dir, 'lead'), ['ag1']);
    // 프로세스가 끝을 알리지 못하고 사라졌고, 새 프로세스에서 같은 대화가 SessionStart 없이 이어진다
    use(claude(9002, 'B'));
    at(2); s.hook({ hook_event_name: 'UserPromptSubmit' });
    assert.deepEqual(runningAgents(s.dir, 'lead'), []);
  } finally {
    setProcessTable(null);
  }
});

test('세션 잠금이 남아 있어도 훅이 오래 기다리지 않는다 (5초 넘은 잠금과 쥔 프로세스가 죽은 잠금은 넘겨받고, 막 잡힌 잠금은 3초만 기다린다)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muwi-lock-'));
  const lock = path.join(dir, '.sessions', '.s1.lock');
  fs.mkdirSync(lock, { recursive: true });
  const old = new Date(Date.now() - 6000);
  fs.utimesSync(lock, old, old);
  let t = Date.now();
  touchSession(dir, 's1', { cwd: '/a' }, ENV);
  assert.ok(Date.now() - t < 500, `${Date.now() - t}ms`);
  // 쥔 프로세스가 죽은 잠금 (훅이 시간 제한에 잘렸다)
  const dead = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });
  fs.mkdirSync(lock);
  fs.writeFileSync(`${lock}.pid`, `${dead.stdout} ${fs.statSync(lock).ino} ${fs.statSync(lock).birthtimeMs}\n`);
  t = Date.now();
  touchSession(dir, 's1', { cwd: '/b' }, ENV);
  assert.ok(Date.now() - t < 500, `${Date.now() - t}ms`);
  assert.equal(fs.existsSync(lock), false);
  // 쥔 쪽을 모르는 막 잡힌 잠금: 3초 기다린 뒤 잠그지 않고 쓴다.
  // 5초(stale)까지 기다려 넘겨받지 않았다는 것은 걸린 시간이 아니라 잠금이 그대로 남았는지로 본다 (Windows 러너는 1초쯤 멈출 때가 있다)
  fs.mkdirSync(lock);
  const held = fs.statSync(lock);
  t = Date.now();
  touchSession(dir, 's1', { cwd: '/c' }, ENV);
  const took = Date.now() - t;
  assert.ok(took >= 2900, `${took}ms`);
  assert.ok(took < 10_000, `${took}ms`);
  assert.equal(fs.statSync(lock).ino, held.ino);
  assert.equal(fs.statSync(lock).birthtimeMs, held.birthtimeMs);
  assert.equal(readSession(dir, 's1')?.cwd, '/c');
});

test('tool.sh: 처음 본 서브에이전트를 적는 것은 Claude Code만 한다 (다른 도구의 서브에이전트 읽기·명령은 node를 띄우지 않는다)', SH, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muwi-hooksh-'));
  const sh = path.resolve(import.meta.dirname, '../hooks/tool.sh');
  const run = (tool: string, payload: object, mode: string[] = []) =>
    spawnSync('sh', [sh, tool, ...mode], { input: JSON.stringify(payload), encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: dir, MUWI_DIR: dir, MUWI_SESSION: '' } });
  run('qwen', { hook_event_name: 'PostToolUse', session_id: 'q1', tool_name: 'read_file', tool_input: { file_path: '/repo/a.ts' }, agent_id: 'agQ' });
  run('qwen', { hook_event_name: 'PreToolUse', session_id: 'q1', tool_name: 'run_shell_command', tool_input: { command: 'ls' }, agent_id: 'agQ' }, ['command']);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('세션이 TaskStop으로 멈춘 서브에이전트는 끝난 것으로 본다. 뒤에서 도는 셸이나 이 세션에 돈다고 적히지 않은 id를 멈춘 것은 적지 않는다', () => {
  const s = setup([{ id: 'main' }]);
  at(1); s.hook({ hook_event_name: 'UserPromptSubmit' }); s.node('main', 'doing', 'lead');
  at(2); s.sub.start('a7db'); s.hook({ hook_event_name: 'Stop' });
  assert.deepEqual([s.of('main').quiet, s.of('main').subLive], [undefined, true]);
  const stop = (task_id: string, extra: Record<string, unknown> = {}) =>
    s.hook({ hook_event_name: 'PostToolUse', tool_name: 'TaskStop', tool_input: { task_id }, tool_response: { message: 'Successfully stopped task' }, ...extra });
  const agentEvents = () => readEvents(s.dir, s.work).filter(e => e.type === 'agent').map(e => `${(e as { what: string }).what}:${(e as { agent: string }).agent}`);
  at(3); stop('b8091odc2');
  assert.deepEqual(runningAgents(s.dir, 'lead'), ['a7db']);
  assert.deepEqual(agentEvents(), ['start:a7db']);
  stop('a7db');
  assert.deepEqual(runningAgents(s.dir, 'lead'), []);
  assert.deepEqual([s.of('main').quiet, s.of('main').subLive, s.view().state], ['stopped', undefined, 'waiting']);
  assert.deepEqual(agentEvents(), ['start:a7db', 'stop:a7db']);
  // 이미 끝난 것을 다시 멈춰도 적지 않는다
  stop('a7db');
  assert.deepEqual(agentEvents(), ['start:a7db', 'stop:a7db']);
});

test('tool.sh claude: 세션의 TaskStop은 넘기고, 그 밖의 도구 사용은 그대로 거른다', SH, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muwi-hooksh-'));
  const sh = path.resolve(import.meta.dirname, '../hooks/tool.sh');
  const run = (payload: object) =>
    spawnSync('sh', [sh, 'claude'], { input: JSON.stringify(payload), encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: dir, MUWI_DIR: dir, MUWI_SESSION: '' } });
  writePlan(dir, { work: 'w1', createdAt: '', updatedAt: '', nodes: [{ id: 'main', title: '구현', after: [], status: 'todo' }] });
  clock.now = () => new Date();
  attach(dir, 's1', 'w1', ENV);
  markNode(dir, 'w1', 'main', 'doing', undefined, 's1', ENV);
  run({ hook_event_name: 'SubagentStart', session_id: 's1', agent_id: 'a7db', agent_type: 'general-purpose' });
  assert.deepEqual(runningAgents(dir, 's1'), ['a7db']);
  run({ hook_event_name: 'PostToolUse', session_id: 's1', tool_name: 'TaskStop', tool_input: { task_id: 'a7db' }, tool_response: { message: 'ok' } });
  assert.deepEqual(runningAgents(dir, 's1'), []);
});

test('작업을 변수로 줘서(--work "$W") 명령으로 알 수 없으면 어느 작업의 그 노드든 그 서브에이전트의 시작이다', () => {
  const s = setup([{ id: 'main' }]);
  writePlan(s.dir, { work: 'w2', createdAt: '', updatedAt: '', nodes: [{ id: 'z', title: 'z', after: [], status: 'todo' }, { id: 'q', title: 'q', after: [], status: 'todo' }] });
  at(1); s.node('main', 'doing', 'lead'); s.sub.start('ag1');
  s.sub.runs('ag1', 'muwi node z start --work "$W"');
  assert.deepEqual(starting(s.dir, 'lead'), ['*/z']);
  assert.equal(fromSubagent(s.dir, 'w2', 'z', 'lead'), true);
  assert.ok(markNode(s.dir, 'w2', 'z', 'doing', undefined, 'lead', ENV));
  assert.equal(readPlan(s.dir, 'w2')!.nodes.find(n => n.id === 'z')!.by?.agent, 'ag1');
  // 작업을 아는 시작은 다른 작업의 같은 id 노드로 넘어가지 않는다
  s.sub.runs('ag1', 'muwi node q start --work a; muwi node q start --work b');
  assert.equal(fromSubagent(s.dir, 'w2', 'q', 'lead'), false);
  // 그 서브에이전트가 도는 동안은 오래 지나도 믿는다 (권한 확인을 오래 기다렸다, 반복문이 오래 돈다). 끝나면 버린다
  at(4); s.sub.runs('ag1', 'muwi node q start --work "$X"');
  assert.equal(fromSubagent(s.dir, 'w2', 'q', 'lead'), true);
  at(90);
  assert.equal(fromSubagent(s.dir, 'w2', 'q', 'lead'), true);
  s.sub.stop('ag1');
  assert.equal(fromSubagent(s.dir, 'w2', 'q', 'lead'), false);
});

test('잠금은 내 것일 때만 푼다: 오래 쥐고 있는 사이에 다른 쪽이 넘겨받아 새로 잡았으면 그 잠금을 지우지 않는다', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muwi-lock-'));
  const lock = path.join(dir, '.lock');
  withLock(dir, () => {
    // 다른 쪽이 낡은 잠금으로 보고 지운 뒤 새로 잡았다
    fs.rmSync(lock, { recursive: true });
    fs.mkdirSync(path.join(dir, 'other'));
    fs.mkdirSync(lock);
  });
  assert.equal(fs.existsSync(lock), true);
  fs.rmdirSync(lock);
  withLock(dir, () => {});
  assert.equal(fs.existsSync(lock), false);
});

test('표시가 이미 있는 서브에이전트가 다시 뜨면(늦게 본 것이 먼저 적혔다, 끝을 알리지 않은 서브에이전트를 이어 시켰다) 뜬 것을 종류와 함께 적는다', () => {
  const s = setup([{ id: 'x' }]);
  at(1); s.node('x', 'doing', 'lead');
  s.sub.runs('ag1', 'ls');
  at(2); s.sub.start('ag1');
  const starts = readEvents(s.dir, s.work).filter(e => e.type === 'agent').map(e => {
    const a = e as { what: string; agent: string; node?: string; guess?: boolean; kind?: string };
    return `${a.what}:${a.agent}:${a.node ?? ''}:${a.guess ? 'guess' : ''}:${a.kind ?? ''}`;
  });
  assert.deepEqual(starts, ['start:ag1:x:guess:', 'start:ag1:x::general-purpose']);
});

test('뜬 것을 늦게 본 서브에이전트는 언제 떴는지 모르므로 그때 세션이 하던 노드를 도운 것이 확실하지 않다고 적는다', () => {
  const s = setup([{ id: 'p' }, { id: 'q', after: ['p'] }]);
  at(1); s.node('p', 'done', 'lead', 'ok');
  at(2); s.node('q', 'doing', 'lead');
  s.sub.reads('agL', 'team-rules');
  assert.deepEqual(s.skillsOf('q'), ['team-rules:read:sub:guess']);
});

test('점으로 시작하거나 ASCII가 아닌 서브에이전트 id도 tool.sh와 muwi가 같은 표시를 본다 (이미 본 서브에이전트는 node를 띄우지 않는다)', SH, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muwi-hooksh-'));
  // tool.sh를 가짜 muwi 옆에 두고, node까지 넘어왔는지를 파일로 본다
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'muwi-root-'));
  fs.mkdirSync(path.join(root, 'hooks'));
  fs.mkdirSync(path.join(root, 'bin'));
  fs.copyFileSync(path.resolve(import.meta.dirname, '../hooks/tool.sh'), path.join(root, 'hooks', 'tool.sh'));
  const called = path.join(root, 'called');
  fs.writeFileSync(path.join(root, 'bin', 'muwi'), `#!/bin/sh\ncat >/dev/null\necho x >> "${called}"\n`, { mode: 0o755 });
  const read = (agent: string) =>
    spawnSync('sh', [path.join(root, 'hooks', 'tool.sh'), 'claude'], {
      input: JSON.stringify({ hook_event_name: 'PostToolUse', session_id: 's.1', tool_name: 'Read', tool_input: { file_path: '/repo/a.ts' }, agent_id: agent }),
      encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: dir, MUWI_DIR: dir, MUWI_SESSION: '', LANG: 'en_US.UTF-8' },
    });
  const long = `.${'c'.repeat(300)}`;
  assert.deepEqual([agentName(agentName(long)), agentName(long).length], [agentName(long), 200]);
  for (const agent of ['.hidden', 'ag😀é', '..', long]) {
    markAgent(dir, 's.1', agent, true);
    assert.ok(runningAgents(dir, 's.1').includes(agentName(agent)), agent);
    read(agent);
    assert.equal(fs.existsSync(called), false, agent);
  }
  read('agNew');
  assert.equal(fs.existsSync(called), true);
});

test('서브에이전트가 반복문으로 여러 작업의 같은 노드를 시작해도(작업을 변수로 줬다) 모두 그 서브에이전트의 것이고, 세션은 붙은 작업에 그대로 있다', () => {
  const s = setup([{ id: 'main' }]);
  for (const w of ['wa', 'wb']) writePlan(s.dir, { work: w, createdAt: '', updatedAt: '', nodes: [{ id: 'check', title: 'check', after: [], status: 'todo' }] });
  at(1); s.node('main', 'doing', 'lead'); s.sub.start('ag1');
  s.sub.runs('ag1', 'for w in wa wb; do muwi node check start --work $w; done');
  for (const w of ['wa', 'wb']) {
    // muwi node check start --work <w>가 하는 일: 서브에이전트의 시작이면 세션을 그 작업에 붙이지 않는다
    assert.equal(fromSubagent(s.dir, w, 'check', 'lead'), true, w);
    assert.ok(markNode(s.dir, w, 'check', 'doing', undefined, 'lead', ENV));
    assert.equal(readPlan(s.dir, w)!.nodes[0].by?.agent, 'ag1', w);
  }
  assert.equal(readSession(s.dir, 'lead')!.work, 'w1');
  // 서브에이전트가 끝나면 남은 것도 버린다
  s.sub.stop('ag1');
  assert.deepEqual(starting(s.dir, 'lead'), []);
});

test('서브에이전트가 작업을 밝히고 시작하려던 노드를 세션이 다른 작업에서 같은 id로 시작하면 세션이 한 것이다', () => {
  const s = setup([{ id: 'main' }, { id: 'z', after: ['main'] }]);
  writePlan(s.dir, { work: 'w2', createdAt: '', updatedAt: '', nodes: [{ id: 'z', title: 'z', after: [], status: 'todo' }] });
  at(1); s.node('main', 'doing', 'lead'); s.sub.start('ag1');
  s.sub.runs('ag1', 'muwi node z start --work w2');
  assert.deepEqual(starting(s.dir, 'lead'), ['w2/z']);
  // 세션이 붙은 작업(w1)의 z를 직접 시작한다
  assert.equal(fromSubagent(s.dir, 'w1', 'z', 'lead'), false);
  s.node('z', 'doing', 'lead');
  assert.equal(readPlan(s.dir, 'w1')!.nodes.find(n => n.id === 'z')!.by?.agent, undefined);
  assert.deepEqual(starting(s.dir, 'lead'), ['w2/z']);
});

test('Claude Code에서 사람이 Esc로 중단한 서브에이전트는 세션이 다음에 말을 받거나 차례를 끝낼 때 대화 기록을 보고 끝난 것으로 적는다', () => {
  const s = setup([{ id: 'main' }]);
  const talks = fs.mkdtempSync(path.join(os.tmpdir(), 'muwi-transcript-'));
  const transcript = path.join(talks, 'lead.jsonl');
  fs.writeFileSync(transcript, '{}\n');
  fs.mkdirSync(path.join(talks, 'lead', 'subagents'), { recursive: true });
  const line = (text: string) => JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } });
  const log = (agent: string, ...lines: string[]) => fs.writeFileSync(path.join(talks, 'lead', 'subagents', `agent-${agent}.jsonl`), lines.join('\n') + '\n');
  at(1); s.node('main', 'doing', 'lead');
  s.sub.start('agEsc'); s.sub.start('agRun'); s.sub.start('agEsc2');
  log('agEsc', line('일해 줘'), line('[Request interrupted by user]'));
  log('agRun', line('일해 줘'), JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '[Request interrupted by user] 라는 글을 읽었다' }] } }));
  at(2); s.hook({ hook_event_name: 'Stop', transcript_path: transcript });
  assert.deepEqual(runningAgents(s.dir, 'lead').sort(), ['agEsc2', 'agRun']);
  log('agEsc2', line('일해 줘'), line('[Request interrupted by user for tool use]'));
  at(3); s.hook({ hook_event_name: 'UserPromptSubmit', prompt: '계속해', transcript_path: transcript });
  assert.deepEqual(runningAgents(s.dir, 'lead'), ['agRun']);
  const stops = readEvents(s.dir, s.work).filter(e => e.type === 'agent' && (e as { what: string }).what === 'stop').map(e => (e as { agent: string }).agent);
  assert.deepEqual(stops, ['agEsc', 'agEsc2']);
  // 세션이 기다리는 서브에이전트가 남아 있으니 하던 노드는 멈춤이 아니다
  assert.equal(s.of('main').subLive, true);
});

test('TaskStop으로 멈춘 서브에이전트의 끝 훅(SubagentStop)이 뒤이어 와도 끝은 한 번만 적는다', () => {
  const s = setup([{ id: 'main' }]);
  at(1); s.node('main', 'doing', 'lead'); s.sub.start('ag1');
  s.hook({ hook_event_name: 'PostToolUse', tool_name: 'TaskStop', tool_input: { task_id: 'ag1' }, tool_response: {} });
  s.sub.stop('ag1');
  const what = readEvents(s.dir, s.work).filter(e => e.type === 'agent').map(e => (e as { what: string }).what);
  assert.deepEqual(what, ['start', 'stop']);
});

test('끝난 서브에이전트의 훅이 끝 뒤에 늦게 처리돼도 다시 뜬 것으로 적지 않고, 차례 끝의 목록도 표시를 만들지 않는다. 다시 뜨는 훅(이어 시켰다)은 적는다', () => {
  const s = setup([{ id: 'main' }]);
  at(1); s.node('main', 'doing', 'lead'); s.sub.start('ag1');
  s.hook({ hook_event_name: 'PostToolUse', tool_name: 'TaskStop', tool_input: { task_id: 'ag1' }, tool_response: {} });
  // 멈추기 직전에 띄운 훅이 늦게 처리된다
  at(2); s.sub.runs('ag1', 'ls'); s.sub.reads('ag1', 'muwi');
  assert.deepEqual(runningAgents(s.dir, 'lead'), []);
  // 차례 끝의 목록을 만든 뒤에 끝났다: 목록에 있어도 표시를 다시 만들지 않는다
  s.hook({ hook_event_name: 'Stop', background_tasks: [{ id: 'ag1', type: 'subagent', status: 'running', description: 'r' }] });
  assert.deepEqual(runningAgents(s.dir, 'lead'), []);
  assert.ok(!s.of('main').subLive);
  const what = () => readEvents(s.dir, s.work).filter(e => e.type === 'agent').map(e => `${(e as { what: string }).what}:${(e as { agent: string }).agent}`);
  assert.deepEqual(what(), ['start:ag1', 'stop:ag1']);
  // 끝난 서브에이전트를 이어 시켰다 (같은 id로 다시 뜬다)
  at(3); s.sub.start('ag1');
  assert.deepEqual(runningAgents(s.dir, 'lead'), ['ag1']);
  assert.deepEqual(what(), ['start:ag1', 'stop:ag1', 'start:ag1']);
});

test('뜬 것을 늦게 본 서브에이전트는 그 노드를 도운 서브에이전트로 세지 않는다', () => {
  const s = setup([{ id: 'q' }]);
  at(1); s.node('q', 'doing', 'lead');
  s.sub.runs('agL', 'ls');
  s.sub.start('agS');
  assert.deepEqual(s.of('q').tries.at(-1)!.who!.agents!.map(a => a.id), ['agS']);
});

test('세션 id가 길어도(한글 100자) 표시와 잠금을 쓸 수 있고, tool.sh와 muwi가 같은 표시를 본다', SH, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muwi-hooksh-'));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'muwi-root-'));
  fs.mkdirSync(path.join(root, 'hooks'));
  fs.mkdirSync(path.join(root, 'bin'));
  fs.copyFileSync(path.resolve(import.meta.dirname, '../hooks/tool.sh'), path.join(root, 'hooks', 'tool.sh'));
  const called = path.join(root, 'called');
  fs.writeFileSync(path.join(root, 'bin', 'muwi'), `#!/bin/sh\ncat >/dev/null\necho x >> "${called}"\n`, { mode: 0o755 });
  const key = '가'.repeat(100);
  const agent = '.나'.repeat(80);
  clock.now = () => new Date();
  attach(dir, key, 'w1', ENV);
  touchSession(dir, key, { turn: 'working' }, ENV);
  assert.equal(readSession(dir, key)!.turn, 'working');
  assert.equal(markAgent(dir, key, agent, true), true);
  assert.deepEqual(runningAgents(dir, key), [agentName(agent)]);
  assert.ok(agentName(agent).length <= 201);
  spawnSync('sh', [path.join(root, 'hooks', 'tool.sh'), 'claude'], {
    input: JSON.stringify({ hook_event_name: 'PostToolUse', session_id: key, tool_name: 'Read', tool_input: { file_path: '/repo/a.ts' }, agent_id: agent }),
    encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: dir, MUWI_DIR: dir, MUWI_SESSION: '', LANG: 'en_US.UTF-8' },
  });
  assert.equal(fs.existsSync(called), false);
  assert.equal(markAgent(dir, key, agent, false), true);
});

test('tool.sh: 서브에이전트의 명령은 muwi와 start가 함께 들어 있을 때만 넘긴다 (경로에 muwi가 든 명령은 node를 띄우지 않는다). 서브에이전트 id 이름이 달라도 된다', SH, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muwi-hooksh-'));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'muwi-root-'));
  fs.mkdirSync(path.join(root, 'hooks'));
  fs.mkdirSync(path.join(root, 'bin'));
  fs.copyFileSync(path.resolve(import.meta.dirname, '../hooks/tool.sh'), path.join(root, 'hooks', 'tool.sh'));
  const called = path.join(root, 'called');
  fs.writeFileSync(path.join(root, 'bin', 'muwi'), `#!/bin/sh\ncat >/dev/null\necho x >> "${called}"\n`, { mode: 0o755 });
  const passes = (tool: string, payload: object) => {
    fs.rmSync(called, { force: true });
    spawnSync('sh', [path.join(root, 'hooks', 'tool.sh'), tool, 'command'], { input: JSON.stringify(payload), encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: dir, MUWI_DIR: dir, MUWI_SESSION: '' } });
    return fs.existsSync(called);
  };
  markAgent(dir, 's1', 'ag1', true);
  const bash = (command: string) => ({ session_id: 's1', cwd: '/Users/me/muwi', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, agent_id: 'ag1' });
  assert.equal(passes('claude', bash('cd /Users/me/muwi && pnpm test')), false);
  assert.equal(passes('claude', bash('ls ~/.muwi/w1')), false);
  assert.equal(passes('claude', bash('muwi node rev start --sub')), true);
  assert.equal(passes('claude', bash('muwi --work w2 node rev start')), true);
  assert.equal(passes('claude', bash('/p/bin/muwi start rev')), true);
  // 세션 자신이 노드를 시작하는 명령도 넘긴다 (같은 노드를 시작하겠다고 남긴 서브에이전트의 것과 가르게). 그 밖의 세션 자신의 명령은 넘기지 않는다
  const main = (command: string, extra: object = {}) => ({ session_id: 's1', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, ...extra });
  assert.equal(passes('claude', main('muwi node rev start')), true);
  assert.equal(passes('claude', main('ls ~/.muwi')), false);
  assert.equal(passes('claude', main('ls', { agent_id: '' })), false);
  // 명령 안의 "}에서 자르지 않는다 (계획 JSON을 적고 바로 시작한다)
  assert.equal(passes('claude', bash(`muwi plan --work w '{"title":"t","nodes":[{"id":"read","title":"Read"}]}' && muwi node read start --work w`)), true);
  assert.equal(passes('claude', bash(`echo '{"k":"v"}' > f && muwi node check start`)), true);
  // 작업을 준 계획 (그 계획을 서브에이전트가 적는지 적어 둔다)
  assert.equal(passes('claude', bash(`muwi plan --work w2 '{"nodes":[]}'`)), true);
  assert.equal(passes('claude', main('MUWI_WORK=w2 muwi plan "$(cat p.json)"')), true);
  assert.equal(passes('claude', main(`muwi plan --why x '{}'`)), false);
  assert.equal(passes('claude', main('cd ~/muwi && cat plan.md # work')), false);
  // start는 낱말로 본다
  assert.equal(passes('claude', bash('git -C /x/muwi log; echo restart')), false);
  assert.equal(passes('claude', bash('grep -n startingKey /x/muwi/src')), false);
  // muwi는 명령 낱말이어야 한다 (경로의 muwi에 낱말 start가 함께 있어도 넘기지 않는다)
  assert.equal(passes('claude', main('cd ~/work/muwi && pnpm start')), false);
  assert.equal(passes('claude', main('cd /x/worktrees/muwi/graph-right && grep -n start f')), false);
  // 줄 이음이나 탭 뒤의 start (명령은 JSON 그대로라 \n, \t 뒤다)
  assert.equal(passes('claude', main('muwi node x \\\nstart --work a')), true);
  assert.equal(passes('claude', main('for w in a b; do muwi node x\tstart --work $w; done')), true);
  // 따옴표 친 muwi 경로, 탭 뒤의 낱말 (JSON에서 \", \t로 온다)
  assert.equal(passes('claude', main('"$HOME/.local/bin/muwi" node rev start')), true);
  assert.equal(passes('claude', main('muwi\tnode rev start')), true);
  assert.equal(passes('claude', main('cd "/x/muwi" && pnpm test')), false);
  // 작은따옴표 친 muwi 경로, muwi 바로 뒤의 줄 이음, 옛 꼴의 탭
  assert.equal(passes('claude', main("'/usr/local/bin/muwi' node rev start")), true);
  assert.equal(passes('claude', main('muwi \\\n  node rev start')), true);
  assert.equal(passes('claude', main('muwi start\trev')), true);
  assert.equal(passes('claude', main("cd '/x/muwi' && pnpm start")), false);
  // muwi로 끝나는 폴더에서 node로 무언가를 시작하는 명령도 아니다 (muwi와 node 사이에 명령을 잇는 글자가 있다)
  assert.equal(passes('claude', main('cd ~/muwi && node scripts/start.js')), false);
  assert.equal(passes('claude', main('cd ~/muwi && pnpm --filter @muwi/core node:start')), false);
  assert.equal(passes('claude', main('cd ~/muwi; node --test start.test.ts')), false);
  // muwi가 든 경로 뒤에 node로 시작하는 낱말이 있고 뒤 명령에 start가 있어도 아니다 (node와 start 사이에 명령을 잇는 글자가 있다)
  assert.equal(passes('claude', main('git -C /x/muwi log --oneline -- packages/core/src/node.ts | grep start')), false);
  assert.equal(passes('claude', main('ls ~/muwi node_modules; npm start')), false);
  assert.equal(passes('claude', main('ls ~/muwi node_modules && npm start')), false);
  // 경로 안의 start는 낱말이 아니다
  assert.equal(passes('claude', main('pnpm --dir ~/work/muwi node scripts/start.mjs')), false);
  assert.equal(passes('claude', main('ls ~/muwi node_modules/.bin/start')), false);
  // muwi가 든 경로 뒤의 start는 옛 꼴(muwi start)이 아니다 (muwi 저장소에서 개발 서버를 띄운다). bin 아래의 muwi는 옛 꼴이다
  assert.equal(passes('claude', main('pnpm --dir ~/work/muwi start --port 3000')), false);
  assert.equal(passes('claude', main('npm --prefix ~/x/muwi start -- --x')), false);
  assert.equal(passes('claude', main('~/.local/bin/muwi start rev')), true);
  // 판을 붙여 부른 muwi도 넘긴다 (muwi가 읽지 못하는 꼴로 적어 둔다)
  assert.equal(passes('claude', main('npx -y muwi@latest node a start')), true);
  assert.equal(passes('claude', main(`muwi node rev 'start'`)), true);
  assert.equal(passes('claude', main('muwi node rev "start"')), true);
  // 처음 보는 서브에이전트의 도구 묶음 끝은 넘기고, 이미 본 서브에이전트의 것은 거른다
  const batch = (agent: string) => ({ session_id: 's1', hook_event_name: 'PostToolBatch', tool_calls: [{ tool_name: 'Grep', tool_use_id: 'g' }], agent_id: agent });
  const after = (payload: object) => {
    fs.rmSync(called, { force: true });
    spawnSync('sh', [path.join(root, 'hooks', 'tool.sh'), 'claude', 'after'], { input: JSON.stringify(payload), encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: dir, MUWI_DIR: dir, MUWI_SESSION: '' } });
    return fs.existsSync(called);
  };
  assert.equal(after(batch('agNew')), true);
  assert.equal(after(batch('ag1')), false);
  assert.equal(after({ session_id: 's1', hook_event_name: 'PostToolUse', tool_name: 'Grep', agent_id: 'agNew' }), false);
  assert.equal(passes('claude', main('muwi node impl start 2>&1 | tail -1')), true);
  assert.equal(passes('claude', main('muwi node a done x && muwi node b start')), true);
  // 긴 명령(체크리스트를 적는 heredoc)도 금방 거른다 (sh의 패턴은 되짚느라 길이의 세제곱으로 느려졌다: 7KB에 수십 초)
  const list = Array.from({ length: 300 }, (_, i) => `- muwi node r${i} done "ok"`).join('\n');
  const began = Date.now();
  assert.equal(passes('claude', main(`cat > plan.md <<EOF\n${list}\nEOF\necho restart`)), false);
  assert.equal(passes('claude', main(`cat > plan.md <<EOF\n${list}\nEOF\nmuwi node zz start`)), true);
  assert.ok(Date.now() - began < 3000, `${Date.now() - began}ms`);
  // 아주 긴 명령(리뷰를 적는 한국어 heredoc 300KB)도 UTF-8 로캘에서 금방 거른다 (macOS sh의 \${c%%…*}는 길이의 제곱으로 느려서 수 초 걸렸다)
  const review = '리뷰 결과를 적어요. "따옴표"와\t탭도 든 한국어 줄이에요.\n'.repeat(4000);
  const utf8 = (command: string) => {
    fs.rmSync(called, { force: true });
    spawnSync('sh', [path.join(root, 'hooks', 'tool.sh'), 'claude', 'command'], { input: JSON.stringify(main(command)), encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: dir, MUWI_DIR: dir, MUWI_SESSION: '', LANG: 'en_US.UTF-8' } });
    return fs.existsSync(called);
  };
  const long = Date.now();
  assert.equal(utf8(`cat > review.md <<'EOF'\n${review}EOF`), false);
  assert.equal(utf8(`cat > review.md <<'EOF'\n${review}EOF\necho restart`), false);
  assert.equal(utf8(`cat > review.md <<'EOF'\n${review}EOF\nmuwi node zz start`), true);
  assert.ok(Date.now() - long < 1500, `${Date.now() - long}ms`);
  // Cursor가 Claude Code의 훅을 돌린 것은 Cursor 커넥터가 본다
  assert.equal(passes('claude', { ...bash('ls'), cursor_version: '1.0', agent_id: undefined, subagent_id: 'agC' }), false);
  // 서브에이전트 id는 처음 나온 것을 본다 (Claude Code는 agent_id를 도구 입력보다 앞에 준다. 도구 입력 안의 같은 이름의 키는 아니다)
  const nested = { session_id: 's1', agent_id: 'ag1', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'ls', meta: { agent_id: 'agOther' } } };
  assert.equal(passes('claude', nested), false);
  assert.equal(passes('claude', { ...nested, agent_id: 'agNew2' }), true);
  // Cursor는 서브에이전트 id를 subagent_id로 준다
  const cursor = (command: string) => ({ conversation_id: 's1', hook_event_name: 'preToolUse', tool_name: 'Shell', tool_input: { command }, subagent_id: 'ag1' });
  assert.equal(passes('cursor', cursor('muwi node rev start')), true);
  assert.equal(passes('cursor', cursor('ls')), false);
  assert.equal(passes('cursor', { conversation_id: 's1', hook_event_name: 'preToolUse', tool_name: 'Shell', tool_input: { command: 'muwi node rev start' }, subagentId: 'ag1' }), true);
});

test('tool.sh claude after: 명령이 끝난 뒤·한 묶음이 끝난 뒤의 훅은 그 세션에 "곧 시작한다"가 남아 있을 때만 넘긴다 (처음 보는 서브에이전트도 넘기지 않는다). 차례가 끊긴 것은 늘 넘긴다', SH, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muwi-hooksh-'));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'muwi-root-'));
  fs.mkdirSync(path.join(root, 'hooks'));
  fs.mkdirSync(path.join(root, 'bin'));
  fs.copyFileSync(path.resolve(import.meta.dirname, '../hooks/tool.sh'), path.join(root, 'hooks', 'tool.sh'));
  const called = path.join(root, 'called');
  fs.writeFileSync(path.join(root, 'bin', 'muwi'), `#!/bin/sh\ncat >/dev/null\necho x >> "${called}"\n`, { mode: 0o755 });
  const passes = (payload: object) => {
    fs.rmSync(called, { force: true });
    spawnSync('sh', [path.join(root, 'hooks', 'tool.sh'), 'claude', 'after'], { input: JSON.stringify(payload), encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: dir, MUWI_DIR: dir, MUWI_SESSION: '' } });
    return fs.existsSync(called);
  };
  const done = { session_id: 's1', hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'muwi node a start' }, tool_use_id: 'tu1', agent_id: 'agNew' };
  const batch = { session_id: 's1', hook_event_name: 'PostToolBatch', tool_calls: [{ tool_name: 'Bash', tool_input: { command: 'muwi node a start' }, tool_use_id: 'tu1' }] };
  const interrupt = { session_id: 's1', hook_event_name: 'Interrupt', source: 'user', reason: 'permission_denied' };
  assert.equal(passes(done), false);
  assert.equal(passes(batch), false);
  // 차례가 끊긴 것은 늘 넘긴다 (세션의 차례를 마친 것으로 적는다)
  assert.equal(passes(interrupt), true);
  addStarting(dir, 's1', [{ work: 'w1', node: 'a', use: 'tu1' }]);
  assert.equal(passes(done), true);
  assert.equal(passes(batch), true);
  assert.equal(passes(interrupt), true);
  // 명령 하나가 끝난 것은 그 명령이 남긴 항목이 있을 때만 (다른 명령의 항목이 오래 남아 있어도 셸 명령마다 node를 띄우지 않는다).
  // 명령의 출력에 든 id(따옴표가 \"로 온다)는 보지 않는다
  assert.equal(passes({ ...done, tool_use_id: 'tu2', tool_input: { command: 'ls' } }), false);
  assert.equal(passes({ ...done, tool_use_id: 'tu2', tool_response: { stdout: '{"tool_use_id":"tu1"}' } }), false);
  assert.equal(passes({ ...done, hook_event_name: 'PostToolUseFailure' }), true);
  assert.equal(passes({ ...done, hook_event_name: 'PostToolUseFailure', tool_use_id: 'tu2' }), false);
  // 다른 세션의 것은 상관없다
  assert.equal(passes({ ...batch, session_id: 's2' }), false);
  // 한 묶음이 끝난 것, auto mode가 거절한 것도 그 묶음·명령이 남긴 항목이 있을 때만 (읽기만 한 묶음, 다른 명령의 항목이 남아 있을 때는 넘기지 않는다)
  const reads = { session_id: 's1', hook_event_name: 'PostToolBatch', tool_calls: [{ tool_name: 'Read', tool_input: { file_path: '/a' }, tool_use_id: 'tuR' }, { tool_name: 'Grep', tool_input: { pattern: 'x' }, tool_use_id: 'tuG' }] };
  assert.equal(passes(reads), false);
  assert.equal(passes({ ...batch, tool_calls: [...reads.tool_calls, ...batch.tool_calls] }), true);
  assert.equal(passes({ ...done, hook_event_name: 'PermissionDenied', tool_use_id: 'tu2' }), false);
  assert.equal(passes({ ...done, hook_event_name: 'PermissionDenied' }), true);
  // 차례가 끊긴 것은 항목과 상관없이 넘긴다 (차례를 마친 것으로 적는다)
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'muwi-hooksh-'));
  addStarting(other, 's1', [{ agent: 'ag1', work: 'w1', node: 'a', use: 'tu9' }]);
  const at = (payload: object) => {
    fs.rmSync(called, { force: true });
    spawnSync('sh', [path.join(root, 'hooks', 'tool.sh'), 'claude', 'after'], { input: JSON.stringify(payload), encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: other, MUWI_DIR: other, MUWI_SESSION: '' } });
    return fs.existsSync(called);
  };
  assert.equal(at(interrupt), true);
  assert.equal(at(reads), false);
  addStarting(other, 's1', [{ work: 'w1', node: 'b', use: 'tu8' }]);
  assert.equal(at(interrupt), true);
});

test('서브에이전트가 반복문으로 시작하려는 노드와 같은 id의 노드를 세션이 반복문에 없는 작업에서 시작하면 세션이 한 것이다', () => {
  const s = setup([{ id: 'main' }, { id: 'check', after: ['main'] }]);
  for (const w of ['wb', 'wc']) writePlan(s.dir, { work: w, createdAt: '', updatedAt: '', nodes: [{ id: 'check', title: 'check', after: [], status: 'todo' }] });
  at(1); s.node('main', 'doing', 'lead'); s.sub.start('ag1');
  s.sub.runs('ag1', 'for w in wb wc; do muwi node check start --work $w; done');
  assert.deepEqual(starting(s.dir, 'lead').sort(), ['wb/check', 'wc/check']);
  assert.equal(fromSubagent(s.dir, 'w1', 'check', 'lead'), false);
  for (const w of ['wb', 'wc']) assert.equal(fromSubagent(s.dir, w, 'check', 'lead'), true, w);
});

test('작업을 알 수 없는 반복문(while read)의 시작은 그 서브에이전트가 도는 동안 믿고, 그사이 세션이 직접 시작한 같은 id의 노드는 세션의 것이다', () => {
  const s = setup([{ id: 'main' }]);
  for (const w of ['wb', 'wc']) writePlan(s.dir, { work: w, createdAt: '', updatedAt: '', nodes: [{ id: 'check', title: 'check', after: [], status: 'todo' }] });
  at(1); s.node('main', 'doing', 'lead'); s.sub.start('ag1'); s.sub.start('ag2');
  s.sub.runs('ag1', 'while read w; do muwi node check start --work $w; done < works.txt');
  assert.deepEqual(starting(s.dir, 'lead'), ['*/check']);
  // 세션 자신이 다른 작업의 check를 시작한다 (메인 스레드의 명령도 훅이 본다)
  at(2); s.hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'muwi node check start --work wc' } }, 'command');
  assert.deepEqual(starting(s.dir, 'lead'), ['*/check', 'wc/check:self']);
  assert.equal(fromSubagent(s.dir, 'wc', 'check', 'lead'), false);
  assert.ok(markNode(s.dir, 'wc', 'check', 'doing', undefined, 'lead', ENV));
  assert.equal(readPlan(s.dir, 'wc')!.nodes[0].by?.agent, undefined);
  // 반복문은 오래 돌아도 그 서브에이전트의 것이다
  at(30);
  assert.ok(markNode(s.dir, 'wb', 'check', 'doing', undefined, 'lead', ENV, { sub: true }));
  assert.equal(readPlan(s.dir, 'wb')!.nodes[0].by?.agent, 'ag1');
  // 다른 서브에이전트(ag2)가 이 작업을 밝히고 시작하면 그 서브에이전트의 것이다
  writePlan(s.dir, { work: 'wd', createdAt: '', updatedAt: '', nodes: [{ id: 'check', title: 'check', after: [], status: 'todo' }] });
  s.sub.runs('ag2', 'muwi node check start --sub --work wd');
  assert.ok(markNode(s.dir, 'wd', 'check', 'doing', undefined, 'lead', ENV, { sub: true }));
  assert.equal(readPlan(s.dir, 'wd')!.nodes[0].by?.agent, 'ag2');
  s.sub.stop('ag1');
  assert.deepEqual(starting(s.dir, 'lead'), []);
});

test('서브에이전트의 명령 앞에 작업을 주지 않으면 도구가 넘긴 환경의 MUWI_WORK를 쓴다 (muwi 명령처럼)', () => {
  const s = setup([{ id: 'main' }]);
  writePlan(s.dir, { work: 'wx', createdAt: '', updatedAt: '', nodes: [{ id: 'n', title: 'n', after: [], status: 'todo' }] });
  at(1); s.node('main', 'doing', 'lead'); s.sub.start('ag1');
  s.hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'muwi node n start' }, agent_id: 'ag1' }, 'command', 'lead', { MUWI_WORK: 'wx' } as NodeJS.ProcessEnv);
  assert.deepEqual(starting(s.dir, 'lead'), ['wx/n']);
});

test('서브에이전트의 끝은 그 서브에이전트가 노드를 맡았던 작업에 적는다 (그사이 세션이 다른 작업으로 옮겼어도)', () => {
  const s = setup([{ id: 'main' }]);
  writePlan(s.dir, { work: 'wz', createdAt: '', updatedAt: '', nodes: [{ id: 'z', title: 'z', after: [], status: 'todo' }] });
  at(1); s.node('main', 'doing', 'lead'); s.sub.start('ag1');
  // 세션이 다른 작업으로 옮긴다
  at(2); assert.ok(markNode(s.dir, 'wz', 'z', 'doing', undefined, 'lead', ENV)); attach(s.dir, 'lead', 'wz', ENV);
  assert.equal(readSession(s.dir, 'lead')!.work, 'wz');
  s.sub.stop('ag1');
  const whats = (w: string) => readEvents(s.dir, w).filter(e => e.type === 'agent').map(e => (e as { what: string }).what);
  assert.deepEqual([whats('w1'), whats('wz')], [['start', 'stop'], []]);
});

test('아주 긴 세션 id도 세션 파일을 쓸 수 있다 (파일 이름을 잘라 쓴다)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muwi-long-'));
  const a = 'x'.repeat(300), b = 'x'.repeat(299) + 'y';
  touchSession(dir, a, { cwd: '/a' }, ENV);
  touchSession(dir, b, { cwd: '/b' }, ENV);
  assert.deepEqual([readSession(dir, a)?.cwd, readSession(dir, b)?.cwd], ['/a', '/b']);
});

test('tool.sh: 이미 본 서브에이전트의 명령·읽기는 node를 띄우지 않고 표시의 시각을 새로 한다. 명령 설명에 든 start로는 넘기지 않는다', SH, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muwi-hooksh-'));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'muwi-root-'));
  fs.mkdirSync(path.join(root, 'hooks'));
  fs.mkdirSync(path.join(root, 'bin'));
  fs.copyFileSync(path.resolve(import.meta.dirname, '../hooks/tool.sh'), path.join(root, 'hooks', 'tool.sh'));
  const called = path.join(root, 'called');
  fs.writeFileSync(path.join(root, 'bin', 'muwi'), `#!/bin/sh\ncat >/dev/null\necho x >> "${called}"\n`, { mode: 0o755 });
  const run = (payload: object, mode: string[] = []) => {
    fs.rmSync(called, { force: true });
    spawnSync('sh', [path.join(root, 'hooks', 'tool.sh'), 'claude', ...mode], { input: JSON.stringify(payload), encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: dir, MUWI_DIR: dir, MUWI_SESSION: '', LANG: 'en_US.UTF-8' } });
    return fs.existsSync(called);
  };
  for (const agent of ['ag1', 'aéb']) {
    markAgent(dir, 's1', agent, true);
    const mark = path.join(dir, '.subagents', 's1', agentName(agent));
    const old = new Date(Date.now() - 13 * 3600_000);
    fs.utimesSync(mark, old, old);
    assert.equal(run({ session_id: 's1', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'cd /me/muwi && pnpm dev', description: 'Restart dev server' }, agent_id: agent }, ['command']), false, agent);
    assert.ok(Date.now() - fs.statSync(mark).mtimeMs < 60_000, agent);
    fs.utimesSync(mark, old, old);
    assert.equal(run({ session_id: 's1', hook_event_name: 'PostToolUse', tool_name: 'Read', tool_input: { file_path: '/repo/a.ts' }, agent_id: agent }), false, agent);
    assert.ok(Date.now() - fs.statSync(mark).mtimeMs < 60_000, agent);
    // 10분이 지나지 않았으면 시각을 고치지 않는다 (기록 폴더를 지켜보는 보기가 도구를 쓸 때마다 다시 읽지 않게)
    const recent = new Date(Date.now() - 2 * 60_000);
    fs.utimesSync(mark, recent, recent);
    assert.equal(run({ session_id: 's1', hook_event_name: 'PostToolUse', tool_name: 'Read', tool_input: { file_path: '/repo/b.ts' }, agent_id: agent }), false, agent);
    assert.equal(Math.round(fs.statSync(mark).mtimeMs / 1000), Math.round(recent.getTime() / 1000), agent);
  }
  assert.deepEqual(runningAgents(dir, 's1').sort(), [agentName('aéb'), 'ag1'].sort());
  assert.equal(run({ session_id: 's1', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'cd /me/muwi && muwi node x start', description: 'Start x' }, agent_id: 'ag1' }, ['command']), true);
});

test('서브에이전트 둘이 같은 노드를 거의 동시에 시작하면(리뷰어 여럿) 둘 다 그 노드를 하는 쪽이고, 하나가 끝나도 다른 하나가 도는 동안 멈춤이 아니다', () => {
  const s = setup([{ id: 'check', run: 'subagent' }]);
  at(1); s.hook({ hook_event_name: 'UserPromptSubmit' });
  s.sub.start('ag1'); s.sub.start('ag2');
  // 두 시작 명령의 훅이 먼저 돌고, 그다음 명령이 실행된다
  s.sub.runs('ag1', 'muwi node check start --sub --work w1');
  s.sub.runs('ag2', 'muwi node check start --sub --work w1');
  assert.ok(markNode(s.dir, 'w1', 'check', 'doing', undefined, 'lead', ENV, { sub: true }));
  assert.ok(markNode(s.dir, 'w1', 'check', 'doing', undefined, 'lead', ENV, { sub: true }));
  // 두 명령이 다 실행된 뒤에야 명령이 끝난 훅이 온다: 시작마다 누구의 것인지 모르므로 먼저 남긴 쪽의 이름과 다른 쪽을 후보로 적는다 (둘 다 그 노드를 하는 쪽이다)
  const starts = readEvents(s.dir, s.work).filter(e => e.type === 'node' && e.status === 'doing') as { agent?: string; maybe?: string[] }[];
  assert.deepEqual(starts.map(e => [e.agent, e.maybe]), [['ag1', ['ag2']], ['ag1', ['ag2']]]);
  at(2); s.hook({ hook_event_name: 'Stop' });
  s.sub.stop('ag2');
  assert.deepEqual([s.of('check').subLive, s.of('check').quiet], [true, undefined]);
  s.sub.stop('ag1');
  assert.deepEqual([s.of('check').subLive, s.of('check').quiet], [undefined, 'stopped']);
});

test('Esc로 끊긴 서브에이전트의 대화 기록 끝에 메시지가 아닌 줄(훅 결과)이 붙어 있어도 끝난 것으로 본다', () => {
  const s = setup([{ id: 'main' }]);
  const talks = fs.mkdtempSync(path.join(os.tmpdir(), 'muwi-transcript-'));
  const transcript = path.join(talks, 'lead.jsonl');
  fs.writeFileSync(transcript, '{}\n');
  fs.mkdirSync(path.join(talks, 'lead', 'subagents'), { recursive: true });
  const user = (text: string) => JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } });
  const hookLine = JSON.stringify({ type: 'attachment', attachment: { type: 'hook_success', hookName: 'SubagentStop', content: 'x'.repeat(30_000) } });
  const log = (agent: string, ...lines: string[]) => fs.writeFileSync(path.join(talks, 'lead', 'subagents', `agent-${agent}.jsonl`), lines.join('\n') + '\n');
  at(1); s.node('main', 'doing', 'lead');
  s.sub.start('agEsc'); s.sub.start('agRun');
  log('agEsc', user('일해 줘'), user('[Request interrupted by user]'), hookLine, JSON.stringify({ type: 'system', subtype: 'info' }));
  log('agRun', user('[Request interrupted by user]'), JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '이어서 할게요' }] } }), hookLine);
  at(2); s.hook({ hook_event_name: 'Stop', transcript_path: transcript });
  assert.deepEqual(runningAgents(s.dir, 'lead'), ['agRun']);
});

test('세션이 노드를 끝내고 다음 일을 뒤에서 도는 서브에이전트에 맡긴 채 차례를 끝내면(하는 노드가 없다) 그 서브에이전트가 도는 동안 작업 중이다', () => {
  const s = setup([{ id: 'a' }, { id: 'b', after: ['a'] }]);
  at(1); s.hook({ hook_event_name: 'UserPromptSubmit' }); s.node('a', 'doing', 'lead');
  at(2); s.node('a', 'done', 'lead', 'ok'); s.sub.start('ag1');
  at(3); s.hook({ hook_event_name: 'Stop' });
  assert.deepEqual([s.view().between, s.view().state, s.view().subLive], ['working', 'doing', true]);
  assert.equal(loadBoard(s.dir, ENV).works.find(w => w.work === s.work)?.subLive, true);
  s.sub.stop('ag1');
  assert.deepEqual([s.view().between, s.view().subLive], ['stopped', undefined]);
});

test('서브에이전트가 노드를 시작하려던 사이에 멈췄으면(TaskStop) 그 시작은 세션의 것이고 돈다는 표시를 되살리지 않는다', () => {
  const s = setup([{ id: 'main' }, { id: 'x', after: ['main'] }]);
  at(1); s.node('main', 'doing', 'lead'); s.sub.start('ag1');
  s.sub.runs('ag1', 'muwi node x start --work w1');
  s.hook({ hook_event_name: 'PostToolUse', tool_name: 'TaskStop', tool_input: { task_id: 'ag1' }, tool_response: {} });
  assert.ok(markNode(s.dir, 'w1', 'x', 'doing', undefined, 'lead', ENV));
  assert.deepEqual(runningAgents(s.dir, 'lead'), []);
  assert.equal(readPlan(s.dir, 'w1')!.nodes.find(n => n.id === 'x')!.by?.agent, undefined);
});

test('오래된 "곧 시작한다" 폴더도 board가 치운다', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muwi-prune-'));
  clock.now = () => new Date();
  addStarting(dir, 'gone', [{ work: 'w', node: 'n' }]);
  const folder = path.join(dir, '.subagents', 'gone');
  const old = new Date(Date.now() - 8 * 86_400_000);
  for (const f of fs.readdirSync(path.join(folder, '.starting'))) fs.utimesSync(path.join(folder, '.starting', f), old, old);
  fs.utimesSync(path.join(folder, '.starting'), old, old);
  fs.utimesSync(folder, old, old);
  // 폴더가 오래됐는지는 안을 치우기 전에 본다 (치우면 폴더의 시각이 바뀐다): 한 번에 치운다
  pruneAgents(dir);
  assert.equal(fs.existsSync(folder), false);
});

test('실행되지 않은 시작(앞 명령이 실패했다, 권한 확인에서 거절됐다)은 그 명령이 끝나면 버린다: 뒤에 다른 쪽이 시작한 같은 노드를 가져가지 않는다', () => {
  const s = setup([{ id: 'a' }, { id: 'b' }, { id: 'review' }]);
  const before = (command: string, use: string, agent?: string, input: object = {}) =>
    s.hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command, ...input }, tool_use_id: use, ...(agent ? { agent_id: agent } : {}) }, 'command');
  const after = (event: string, use: string, agent?: string, input: object = {}) =>
    s.hook({ hook_event_name: event, tool_name: 'Bash', tool_input: { command: 'x', ...input }, tool_use_id: use, ...(agent ? { agent_id: agent } : {}) }, 'after');
  at(1);
  s.hook({ hook_event_name: 'UserPromptSubmit' });
  // 세션 자신의 시작: 테스트가 실패해 muwi가 돌지 않았다. 그 노드를 서브에이전트가 시작하면 그 서브에이전트의 것이다
  before('pnpm test && muwi node a done ok && muwi node b start', 'tu1');
  after('PostToolUseFailure', 'tu1');
  s.sub.start('ag1');
  before('muwi node b start', 'tu2', 'ag1');
  markNode(s.dir, 'w1', 'b', 'doing', undefined, 'lead', ENV);
  assert.equal(readPlan(s.dir, 'w1')!.nodes.find(n => n.id === 'b')!.by?.agent, 'ag1');
  after('PostToolUse', 'tu2', 'ag1');
  // 리뷰어 둘: 하나는 lint가 실패해 시작하지 못했다. 다른 하나의 시작은 그 리뷰어의 것이고, 실패한 쪽이 끝나도 멈춤이 아니다
  s.sub.start('agA');
  s.sub.start('agB');
  before('pnpm lint && muwi node review start', 'tuA', 'agA');
  after('PostToolUseFailure', 'tuA', 'agA');
  before('muwi node review start', 'tuB', 'agB');
  markNode(s.dir, 'w1', 'review', 'doing', undefined, 'lead', ENV);
  assert.equal(readPlan(s.dir, 'w1')!.nodes.find(n => n.id === 'review')!.by?.agent, 'agB');
  at(2);
  s.hook({ hook_event_name: 'Stop' });
  s.sub.stop('agA');
  assert.equal(s.of('review').quiet, undefined);
  // 거절된 명령
  before('muwi node a start', 'tu3', 'ag1');
  after('PermissionDenied', 'tu3', 'ag1');
  assert.deepEqual(starting(s.dir, 'lead'), []);
  // 반복문이 남긴 *도 그 명령이 끝나면 버린다
  before('for w in $(cat l); do muwi node a start --work $w; done', 'tu4', 'ag1');
  assert.deepEqual(starting(s.dir, 'lead'), ['*/a']);
  after('PostToolUse', 'tu4', 'ag1');
  assert.deepEqual(starting(s.dir, 'lead'), []);
});

test('끝을 알려 주지 않은 세션 자신의 시작은 세션이 차례를 마치면 버리고, 뒤에서 돌게 띄운 명령의 시작은 띄운 직후의 PostToolUse와 차례 끝에도 둔다', () => {
  const s = setup([{ id: 'b' }]);
  const cmd = (mode: 'command' | 'after', event: string, command: string, use: string, agent?: string, input: object = {}) =>
    s.hook({ hook_event_name: event, tool_name: 'Bash', tool_input: { command, ...input }, tool_use_id: use, ...(agent ? { agent_id: agent } : {}) }, mode);
  at(1);
  s.hook({ hook_event_name: 'UserPromptSubmit' });
  cmd('command', 'PreToolUse', 'false && muwi node b start', 'tu1');
  // 일하는 중에 사람이 보낸 말은 도는 명령보다 먼저 올 수 있다: 그때는 버리지 않는다
  s.hook({ hook_event_name: 'UserPromptSubmit' });
  assert.deepEqual(starting(s.dir, 'lead'), ['w1/b:self']);
  s.hook({ hook_event_name: 'Stop' });
  assert.deepEqual(starting(s.dir, 'lead'), []);
  s.sub.start('ag1');
  const bg = { run_in_background: true };
  cmd('command', 'PreToolUse', 'sleep 5 && muwi node b start', 'tu2', 'ag1', bg);
  cmd('after', 'PostToolUse', 'sleep 5 && muwi node b start', 'tu2', 'ag1', bg);
  cmd('command', 'PreToolUse', 'sleep 5 && muwi node b start', 'tu3', undefined, bg);
  cmd('after', 'PostToolUse', 'sleep 5 && muwi node b start', 'tu3', undefined, bg);
  s.hook({ hook_event_name: 'Stop' });
  assert.deepEqual(starting(s.dir, 'lead').sort(), ['w1/b', 'w1/b:self']);
  // 띄우지 못했으면(실패) 끝난 것이다
  cmd('after', 'PostToolUseFailure', 'sleep 5 && muwi node b start', 'tu2', 'ag1', bg);
  assert.deepEqual(starting(s.dir, 'lead'), ['w1/b:self']);
});

test('같은 명령에서 muwi plan --work X로 새 작업을 적고 시작한 노드는 X의 것이다 (서브에이전트가 적었으면 그 서브에이전트, 세션이 적었으면 세션)', () => {
  const s = setup([{ id: 'read' }], 'w0');
  const before = (command: string, agent?: string) =>
    s.hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, tool_use_id: `tu-${command.length}-${agent}`, ...(agent ? { agent_id: agent } : {}) }, 'command');
  s.sub.start('ag1');
  before(`muwi plan --work w2 --request r '{"nodes":[{"id":"read","title":"Read"}]}' && muwi node read start`, 'ag1');
  // 계획을 서브에이전트가 적는다는 항목도 남는다 (muwi plan이 가져간다)
  assert.deepEqual(starting(s.dir, 'lead'), ['w2/.plan', 'w2/read']);
  // 서브에이전트의 반복문이 같은 id를 밝혀 둔 채, 세션 자신이 새 작업을 적고 시작한다
  before('for w in $(cat list); do muwi node read start --work $w; done', 'ag1');
  before(`muwi plan --work w3 '{"nodes":[{"id":"read","title":"Read"}]}' && muwi node read start`);
  writePlan(s.dir, { work: 'w3', createdAt: '', updatedAt: '', nodes: [{ id: 'read', title: 'Read', after: [], status: 'todo' }] });
  attach(s.dir, 'lead', 'w3', ENV);
  markNode(s.dir, 'w3', 'read', 'doing', undefined, 'lead', ENV);
  assert.equal(readPlan(s.dir, 'w3')!.nodes[0].by?.agent, undefined);
  // 서브에이전트의 start --work는 세션이 붙은 작업을 바꾸지 않는다
  before('muwi node a start --work w9 && muwi node b start', 'ag1');
  assert.ok(starting(s.dir, 'lead').includes('w3/b'));
});

test('휴지통으로 옮긴 작업에 잠금 번호 파일이 남지 않고, 번호 파일은 ino가 같아도 만든 시각이 다른 잠금의 것으로 보지 않는다', async () => {
  const s = setup([{ id: 'a' }]);
  const { trashWork } = await import('../src/trash.ts');
  withLock(path.join(s.dir, 'w1'), () => {
    at(5);
    trashWork(s.dir, 'w1');
  });
  const trash = path.join(s.dir, '.trash');
  assert.deepEqual(fs.readdirSync(path.join(trash, fs.readdirSync(trash)[0])).filter(n => n.startsWith('.lock')), []);
  // 앞서 쥔 쪽(죽었다)이 남긴 번호: 지금 잠금과 ino가 같고 만든 시각이 다르다. 죽은 번호로 넘겨받지 않고 기다린다
  const folder = path.join(s.dir, 'w2');
  fs.mkdirSync(folder);
  const lock = path.join(folder, '.lock');
  fs.mkdirSync(lock);
  const st = fs.statSync(lock);
  const dead = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).stdout;
  fs.writeFileSync(`${lock}.pid`, `${dead} ${st.ino} ${st.birthtimeMs - 1000}\n`);
  const t = Date.now();
  withLock(folder, () => {}, { wait: 400, orRun: true, stale: 60_000 });
  assert.ok(Date.now() - t >= 350);
  assert.equal(fs.existsSync(lock), true);
});

test('뒤로 옮겨진 명령의 시작은 그 명령이 도는 동안 두고, 사람이 거절한 명령의 시작은 그 묶음이 끝나거나 차례가 끊기면 버린다', () => {
  const s = setup([{ id: 'a' }, { id: 'b' }, { id: 'c' }]);
  const before = (command: string, use: string, agent?: string, input: object = {}) =>
    s.hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command, ...input }, tool_use_id: use, ...(agent ? { agent_id: agent } : {}) }, 'command');
  const after = (event: string, use: string, agent?: string, extra: object = {}) =>
    s.hook({ hook_event_name: event, tool_name: 'Bash', tool_input: { command: 'x' }, tool_use_id: use, ...(agent ? { agent_id: agent } : {}), ...extra }, 'after');
  const batch = (uses: string[], agent?: string) =>
    s.hook({
      hook_event_name: 'PostToolBatch',
      tool_calls: [...uses.map(u => ({ tool_name: 'Bash', tool_input: { command: 'x' }, tool_use_id: u, tool_response: 'r' })), { tool_name: 'Read', tool_input: { file_path: '/x' }, tool_use_id: 'read1', tool_response: 'r' }],
      ...(agent ? { agent_id: agent } : {}),
    }, 'after');
  const byOf = (id: string) => readPlan(s.dir, 'w1')!.nodes.find(n => n.id === id)!.by?.agent;
  at(1);
  s.hook({ hook_event_name: 'UserPromptSubmit' });
  s.sub.start('ag1');
  // 시간이 넘어(또는 사람이 Ctrl+B로) 뒤로 옮겨진 반복문: PostToolUse가 오지만(일의 id가 붙는다) 명령은 아직 돈다
  before('for w in w1; do pnpm test; muwi node b start --work $w; done', 'tu1', 'ag1');
  after('PostToolUse', 'tu1', 'ag1', { tool_response: { stdout: '', backgroundTaskId: 'bash-1' } });
  batch(['tu1'], 'ag1');
  assert.deepEqual(starting(s.dir, 'lead'), ['w1/b']);
  assert.ok(markNode(s.dir, 'w1', 'b', 'doing', undefined, 'lead', ENV));
  assert.equal(byOf('b'), 'ag1');
  // 사람이 권한 확인에서 거절한 서브에이전트의 시작: 끝을 알리는 훅 없이 그 묶음이 끝난다
  before('muwi node a start', 'tu2', 'ag1');
  batch(['tu2'], 'ag1');
  assert.deepEqual(starting(s.dir, 'lead'), []);
  // 세션 자신의 시작을 거절해 차례가 끊겼다. 뒤에서 돌게 띄운 명령의 것은 둔다
  before('muwi node a start', 'tu3');
  before('sleep 9 && muwi node c start', 'tu4', undefined, { run_in_background: true });
  after('PostToolUse', 'tu4', undefined, { tool_input: { command: 'x', run_in_background: true }, tool_response: { backgroundTaskId: 'bash-4' } });
  s.hook({ hook_event_name: 'Interrupt', source: 'user', reason: 'permission_denied' }, 'after');
  assert.deepEqual(starting(s.dir, 'lead'), ['w1/c:self']);
  // 그 노드를 서브에이전트가 시작하면 그 서브에이전트의 것이다
  before('muwi node a start', 'tu5', 'ag1');
  assert.ok(markNode(s.dir, 'w1', 'a', 'doing', undefined, 'lead', ENV));
  assert.equal(byOf('a'), 'ag1');
  after('PostToolUse', 'tu5', 'ag1');
  // 뒤로 간 세션 자신의 명령: 차례 끝에 도구가 알려 주는 도는 일 목록에 있으면 두고, 없으면(시작에 닿기 전에 끝났다) 버린다
  const task = (id: string, type: string) => ({ id, type, status: 'running', description: 'd' });
  s.hook({ hook_event_name: 'Stop', background_tasks: [task('bash-4', 'shell'), task('ag1', 'subagent')] });
  assert.deepEqual(starting(s.dir, 'lead'), ['w1/c:self']);
  s.hook({ hook_event_name: 'Stop', background_tasks: [task('ag1', 'subagent')] });
  assert.deepEqual(starting(s.dir, 'lead'), []);
  assert.deepEqual(runningAgents(s.dir, 'lead'), ['ag1']);
});

test('뒤에서 돌게 부른 명령을 사람이 거절했으면(띄운 뒤의 훅이 없다) 그 시작은 묶음 끝·끊김·차례 끝에 버린다. 뒤에 서브에이전트가 같은 노드를 시작하면 그 서브에이전트의 것이다', () => {
  for (const end of ['PostToolBatch', 'Interrupt', 'Stop']) {
    const s = setup([{ id: 'rev' }]);
    at(1);
    s.hook({ hook_event_name: 'UserPromptSubmit' });
    s.hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'muwi node rev start && pnpm e2e', run_in_background: true }, tool_use_id: 'toolu_bg' }, 'command');
    assert.deepEqual(starting(s.dir, 'lead'), ['w1/rev:self'], end);
    if (end === 'PostToolBatch') s.hook({ hook_event_name: 'PostToolBatch', tool_calls: [{ tool_name: 'Bash', tool_input: { command: 'x' }, tool_use_id: 'toolu_bg' }] }, 'after');
    else if (end === 'Interrupt') s.hook({ hook_event_name: 'Interrupt', source: 'user', reason: 'permission_denied' }, 'after');
    else s.hook({ hook_event_name: 'Stop' });
    assert.deepEqual(starting(s.dir, 'lead'), [], end);
    s.sub.start('agR');
    s.sub.runs('agR', 'muwi node rev start');
    assert.ok(markNode(s.dir, 'w1', 'rev', 'doing', undefined, 'lead', ENV));
    assert.equal(readPlan(s.dir, 'w1')!.nodes[0].by?.agent, 'agR', end);
  }
});

test('서브에이전트가 셸에서 떼어 낸(&, nohup) 명령의 시작은 도구 호출이 끝나도 그 서브에이전트의 것이다 (부모 세션을 그 작업에 붙이지 않는다)', () => {
  assert.deepEqual(
    ['x &', 'nohup x', 'setsid -f x', 'a & b', '(muwi node a start) &', 'x; disown', 'x&'].map(detachedIn),
    [true, true, true, true, true, true, true],
  );
  assert.deepEqual(
    ['a && b', 'x 2>&1', 'x &> log', 'x >&2', 'a |& b', 'muwi node a start', 'nohupx', 'echo nohup-ish'].map(detachedIn),
    [false, false, false, false, false, false, false, false],
  );
  const s = setup([{ id: 'a' }]);
  writePlan(s.dir, { work: 'w2', createdAt: new Date(T0).toISOString(), updatedAt: new Date(T0).toISOString(), nodes: [{ id: 'e2e', title: 'e2e', after: [], status: 'todo' }] });
  at(1); s.hook({ hook_event_name: 'UserPromptSubmit' }); s.node('a', 'doing', 'lead');
  s.sub.start('agB');
  const command = 'nohup sh -c "pnpm build && muwi node e2e start --work w2 && pnpm e2e" > e2e.log 2>&1 &';
  const call = { tool_name: 'Bash', tool_input: { command }, tool_use_id: 'tuB', agent_id: 'agB' };
  s.hook({ hook_event_name: 'PreToolUse', ...call }, 'command');
  s.hook({ hook_event_name: 'PostToolUse', ...call, tool_response: { stdout: '' } }, 'after');
  s.hook({ hook_event_name: 'PostToolBatch', tool_calls: [{ ...call, agent_id: undefined }], agent_id: 'agB' }, 'after');
  assert.deepEqual(starting(s.dir, 'lead'), ['w2/e2e']);
  // 빌드가 끝난 뒤 실행된 시작은 그 서브에이전트의 것이다
  assert.equal(fromSubagent(s.dir, 'w2', 'e2e', 'lead'), true);
  assert.ok(markNode(s.dir, 'w2', 'e2e', 'doing', undefined, 'lead', ENV));
  assert.equal(readPlan(s.dir, 'w2')!.nodes[0].by?.agent, 'agB');
  // 쓰지 않은 것은 그 서브에이전트가 끝날 때 지운다
  s.hook({ hook_event_name: 'PreToolUse', ...call, tool_use_id: 'tuC' }, 'command');
  s.hook({ hook_event_name: 'PostToolUse', ...call, tool_use_id: 'tuC' }, 'after');
  assert.deepEqual(starting(s.dir, 'lead'), ['w2/e2e']);
  s.sub.stop('agB');
  assert.deepEqual(starting(s.dir, 'lead'), []);
  // 세션 자신의 것과 떼어 내지 않은 서브에이전트의 것은 명령이 끝나면 지운다
  s.sub.start('agC');
  s.hook({ hook_event_name: 'PreToolUse', ...call, tool_input: { command: 'false && muwi node e2e start --work w2' }, tool_use_id: 'tuD', agent_id: 'agC' }, 'command');
  s.hook({ hook_event_name: 'PreToolUse', ...call, tool_use_id: 'tuE', agent_id: undefined }, 'command');
  s.hook({ hook_event_name: 'PostToolUseFailure', ...call, tool_use_id: 'tuD', agent_id: 'agC' }, 'after');
  s.hook({ hook_event_name: 'PostToolUse', ...call, tool_use_id: 'tuE', agent_id: undefined }, 'after');
  assert.deepEqual(starting(s.dir, 'lead'), []);
});

test('세션 자신의 시작 명령이 아직 실행되지 않았는데 서브에이전트가 같은 노드를 시작하면, 세션의 것으로 적되 그 서브에이전트를 후보로 함께 적는다 (도운 쪽으로 보인다)', () => {
  const s = setup([{ id: 'review', run: 'subagent' }]);
  at(1);
  s.hook({ hook_event_name: 'UserPromptSubmit' });
  s.hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'pnpm test && muwi node review start' }, tool_use_id: 'tuS' }, 'command');
  s.sub.start('A');
  s.hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'muwi node review start' }, tool_use_id: 'tuA', agent_id: 'A' }, 'command');
  assert.ok(markNode(s.dir, 'w1', 'review', 'doing', undefined, 'lead', ENV));
  const start = readEvents(s.dir, 'w1').filter(e => e.type === 'node' && e.status === 'doing').at(-1) as { agent?: string; maybe?: string[] };
  assert.deepEqual([start.agent, start.maybe], [undefined, ['A']]);
  at(2); s.hook({ hook_event_name: 'Stop', background_tasks: [{ id: 'A', type: 'subagent', status: 'running', description: 'r' }] });
  assert.deepEqual([s.of('review').quiet, s.of('review').subLive, s.of('review').who?.agents.map(x => x.id)], [undefined, true, ['A']]);
  at(3); s.sub.stop('A');
  assert.equal(s.of('review').quiet, 'stopped');
});

test('서브에이전트가 떼어 낸 명령은 뒤 명령이 실패해도(0이 아닌 값으로 끝나도) 떼어 낸 시작의 항목을 그 서브에이전트가 끝날 때까지 둔다. 뒤에서 돌게 부른 명령이 뜨지 못했으면 지운다', () => {
  const s = setup([{ id: 'a' }]);
  writePlan(s.dir, { work: 'w2', createdAt: new Date(T0).toISOString(), updatedAt: new Date(T0).toISOString(), nodes: [{ id: 'x', title: 'x', after: [], status: 'todo' }] });
  at(1); s.hook({ hook_event_name: 'UserPromptSubmit' }); s.node('a', 'doing', 'lead');
  s.sub.start('agD');
  const call = { tool_name: 'Bash', tool_input: { command: "nohup sh -c 'sleep 5; muwi node x start --work w2' >/dev/null 2>&1 & false" }, tool_use_id: 'tuF', agent_id: 'agD' };
  s.hook({ hook_event_name: 'PreToolUse', ...call }, 'command');
  s.hook({ hook_event_name: 'PostToolUseFailure', ...call, error: 'exit 1' }, 'after');
  assert.deepEqual(starting(s.dir, 'lead'), ['w2/x']);
  assert.ok(markNode(s.dir, 'w2', 'x', 'doing', undefined, 'lead', ENV));
  assert.equal(readPlan(s.dir, 'w2')!.nodes[0].by?.agent, 'agD');
  s.sub.stop('agD');
  // 뒤에서 돌게 부른 명령의 실패는 뜨지 못한 것이다
  s.sub.start('agE');
  const bg = { tool_name: 'Bash', tool_input: { command: 'muwi node x start --work w2', run_in_background: true }, tool_use_id: 'tuG', agent_id: 'agE' };
  s.hook({ hook_event_name: 'PreToolUse', ...bg }, 'command');
  s.hook({ hook_event_name: 'PostToolUseFailure', ...bg, error: 'failed' }, 'after');
  assert.deepEqual(starting(s.dir, 'lead'), []);
});

test('서브에이전트가 적는 계획(muwi plan --work X)은 맡긴 세션을 X에 붙이지 않는다. 같은 명령에서 작업 없이 시작한 그 서브에이전트의 노드는 X의 것이다', () => {
  const s = setup([{ id: 'a' }]);
  clock.now = () => new Date();
  s.hook({ hook_event_name: 'UserPromptSubmit' });
  s.node('a', 'doing', 'lead');
  s.sub.start('ag1');
  const json = JSON.stringify({ title: 'w2', nodes: [{ id: 'x', title: 'x' }] });
  const muwi = (args: string[]) => spawnSync(process.execPath, [CLI, ...args], { env: { PATH: process.env.PATH ?? '', HOME: s.dir, MUWI_DIR: s.dir, MUWI_SESSION: 'lead' }, encoding: 'utf8' });
  s.hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: `muwi plan --work w2 --request r '${json}' && muwi node x start` }, tool_use_id: 'tuP', agent_id: 'ag1' }, 'command');
  const planned = muwi(['plan', '--work', 'w2', '--request', 'r', json]);
  assert.equal(planned.status, 0, planned.stderr);
  assert.equal(readSession(s.dir, 'lead')!.work, 'w1');
  const started = muwi(['node', 'x', 'start']);
  assert.equal(started.status, 0, started.stderr);
  assert.equal(readPlan(s.dir, 'w2')!.nodes[0].by?.agent, 'ag1');
  assert.equal(readSession(s.dir, 'lead')!.work, 'w1');
  // 세션이 하던 노드는 서브에이전트가 도는 동안 멈춤이 아니다 (다른 작업으로 간 것도 아니다)
  s.hook({ hook_event_name: 'Stop', background_tasks: [{ id: 'ag1', type: 'subagent', status: 'running', description: 'r' }] });
  assert.deepEqual([s.of('a').quiet, s.of('a').subLive], [undefined, true]);
  // 세션 자신의 계획은 세션을 붙인다
  s.hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: `muwi plan --work w3 --request r '${json}'` }, tool_use_id: 'tuQ' }, 'command');
  assert.equal(muwi(['plan', '--work', 'w3', '--request', 'r', json]).status, 0);
  assert.equal(readSession(s.dir, 'lead')!.work, 'w3');
  // 훅이 서브에이전트를 알려 주지 않는 도구에서는 --sub로 밝힌다
  assert.equal(muwi(['plan', '--work', 'w4', '--request', 'r', '--sub', json]).status, 0);
  assert.equal(readSession(s.dir, 'lead')!.work, 'w3');
});

test('teammate가 쉬면(TeammateIdle) 끝난 것으로 적고, 다시 일하면 그 소식에서 곧바로 다시 뜬 것으로 적는다', () => {
  const s = setup([{ id: 'x' }]);
  at(1);
  s.node('x', 'doing', 'lead');
  s.sub.start('mate-1');
  s.hook({ hook_event_name: 'TeammateIdle', agent_id: 'mate-1', agent_type: 'general-purpose', teammate_name: 'mate', team_name: 'session-x' });
  assert.deepEqual(runningAgents(s.dir, 'lead'), []);
  const stops = () => readEvents(s.dir, 'w1').filter(e => e.type === 'agent' && e.what === 'stop').length;
  assert.equal(stops(), 1);
  at(2);
  s.sub.runs('mate-1', 'ls');
  assert.deepEqual(runningAgents(s.dir, 'lead'), ['mate-1']);
  // 누구인지 모르는 쉬기는 무시한다
  s.hook({ hook_event_name: 'TeammateIdle', teammate_name: 'mate', team_name: 'session-x' });
  assert.deepEqual(runningAgents(s.dir, 'lead'), ['mate-1']);
});

test('같은 노드를 시작하겠다고 남긴 서브에이전트들은 모두 그 노드를 하는 쪽이다: 세션이 하던 다른 노드를 도운 쪽으로 보이지 않는다', () => {
  const s = setup([{ id: 'a' }, { id: 'review', run: 'subagent' }]);
  at(1);
  s.hook({ hook_event_name: 'UserPromptSubmit' });
  s.node('a', 'doing', 'lead');
  for (const ag of ['ag1', 'ag2', 'ag3']) {
    s.sub.start(ag);
    s.sub.runs(ag, 'muwi node review start --sub');
  }
  assert.ok(markNode(s.dir, 'w1', 'review', 'doing', undefined, 'lead', ENV, { sub: true }));
  assert.deepEqual(s.of('a').who?.agents.map(x => x.id) ?? [], []);
  const nodes = Object.fromEntries(Object.entries(readSession(s.dir, 'lead')!.agents ?? {}).map(([k, v]) => [k, `${v.node}:${v.own}`]));
  assert.deepEqual(nodes, { ag1: 'review:true', ag2: 'review:true', ag3: 'review:true' });
});

test('세션 자신의 작업 없는 시작은 같은 id를 다른 작업에서 시작하겠다고 계획한 서브에이전트가 있어도 세션이 붙은 작업의 세션 시작이다. 계획한 서브에이전트가 여럿이면 먼저 남긴 쪽의 작업이다', () => {
  const s = setup([{ id: 'impl' }]);
  clock.now = () => new Date();
  s.hook({ hook_event_name: 'UserPromptSubmit' });
  for (const w of ['x', 'y']) writePlan(s.dir, { work: w, createdAt: nowIso(), updatedAt: nowIso(), nodes: [{ id: 'impl', title: 'impl', after: [], status: 'todo' }] });
  const muwi = (args: string[]) => spawnSync(process.execPath, [CLI, ...args], { env: { PATH: process.env.PATH ?? '', HOME: s.dir, MUWI_DIR: s.dir, MUWI_SESSION: 'lead' }, encoding: 'utf8' });
  const json = JSON.stringify({ nodes: [{ id: 'impl', title: 'impl' }] });
  const by = (w: string) => { const n = readPlan(s.dir, w)!.nodes[0]; return `${n.status}:${n.by?.agent ?? 'lead'}`; };
  s.sub.start('A1');
  s.hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: `muwi plan --work x '${json}' && pnpm install && muwi node impl start` }, tool_use_id: 'tuA', agent_id: 'A1' }, 'command');
  // A1의 pnpm install이 도는 동안 세션 자신이 시작한다
  s.hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'muwi node impl start' }, tool_use_id: 'tuS' }, 'command');
  const own = muwi(['node', 'impl', 'start']);
  assert.equal(own.status, 0, own.stderr);
  assert.deepEqual([by('w1'), by('x')], ['doing:lead', 'todo:lead']);
  // 서브에이전트 둘이 각자 계획을 적고 같은 id를 시작한다: 먼저 남긴 쪽(A1, x)부터
  s.sub.start('A2');
  s.hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: `muwi plan --work y '${json}' && muwi node impl start` }, tool_use_id: 'tuB', agent_id: 'A2' }, 'command');
  assert.equal(muwi(['node', 'impl', 'start']).status, 0);
  assert.equal(muwi(['node', 'impl', 'start']).status, 0);
  assert.deepEqual([by('w1'), by('x'), by('y')], ['doing:lead', 'doing:A1', 'doing:A2']);
});

test('서브에이전트가 적은 계획: 출력이 다음 명령에 --work를 붙이라고 안내하고, 계획 기록에 sub를 적어 그 작업을 맡은 세션이 다른 작업으로 간 것으로 보지 않는다', () => {
  const s = setup([{ id: 'a' }]);
  clock.now = () => new Date();
  s.hook({ hook_event_name: 'UserPromptSubmit' });
  s.sub.start('A1');
  const json = JSON.stringify({ nodes: [{ id: 'impl', title: 'impl' }] });
  s.hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: `muwi plan --work z '${json}'` }, tool_use_id: 'tuZ', agent_id: 'A1' }, 'command');
  const r = spawnSync(process.execPath, [CLI, 'plan', '--work', 'z', json], { env: { PATH: process.env.PATH ?? '', HOME: s.dir, MUWI_DIR: s.dir, MUWI_SESSION: 'lead' }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /muwi node <id> start --sub --work z/);
  assert.match(r.stdout, /늘 --work z를 붙이고, 시작에는 --sub도 붙여요/);
  assert.equal(readSession(s.dir, 'lead')!.work, 'w1');
  assert.equal(readEvents(s.dir, 'z').find(e => e.type === 'plan')?.sub, 'A1');
  assert.equal(loadView(s.dir, 'z', ENV)!.movedTo, undefined);
});

test('세션이 시작한 회차를 서브에이전트가 이어 시작했다가 끝내지 않고 끝났으면, 세션이 다른 작업으로 간 뒤 그 작업의 서브에이전트가 돌아도 멈춤이다', () => {
  const s = setup([{ id: 'a' }]);
  at(1);
  s.hook({ hook_event_name: 'UserPromptSubmit' });
  s.node('a', 'doing', 'lead');
  s.sub.start('A1');
  s.sub.runs('A1', 'muwi node a start --sub');
  assert.ok(markNode(s.dir, 'w1', 'a', 'doing', undefined, 'lead', ENV, { sub: true }));
  s.sub.stop('A1');
  // 세션이 새 일로 w2에 붙고, w2의 서브에이전트를 뒤에서 돌리며 차례를 끝낸다
  writePlan(s.dir, { work: 'w2', createdAt: new Date(T0).toISOString(), updatedAt: new Date(T0).toISOString(), nodes: [{ id: 'x', title: 'x', after: [], status: 'todo' }] });
  attach(s.dir, 'lead', 'w2', ENV);
  s.sub.start('A2');
  s.hook({ hook_event_name: 'Stop', background_tasks: [{ id: 'A2', type: 'subagent', status: 'running', description: 'r' }] });
  assert.deepEqual([s.of('a').subLive, s.of('a').quiet], [undefined, 'stopped']);
});

test('훅이 서브에이전트를 알려 주는 도구에서 항목 없이 --sub로 밝힌 시작(훅이 읽지 못한 꼴)은 그 세션에서 도는 서브에이전트를 후보로 적는다: 그중 하나라도 돌면 멈춤이 아니다', () => {
  const s = setup([{ id: 'x' }]);
  at(1);
  s.hook({ hook_event_name: 'UserPromptSubmit' });
  s.sub.start('A1');
  assert.ok(markNode(s.dir, 'w1', 'x', 'doing', undefined, 'lead', ENV, { sub: true }));
  const start = readEvents(s.dir, 'w1').findLast(e => e.type === 'node' && e.status === 'doing') as { agent?: string; maybe?: string[]; declared?: boolean };
  assert.deepEqual([start.agent?.startsWith('sub-'), start.declared, start.maybe], [true, true, ['A1']]);
  // 그 서브에이전트를 이 노드의 것으로 옮기지는 않는다
  assert.equal(readSession(s.dir, 'lead')!.agents?.A1?.own, undefined);
  s.hook({ hook_event_name: 'Stop', background_tasks: [{ id: 'A1', type: 'subagent', status: 'running', description: 'r' }] });
  assert.deepEqual([s.of('x').subLive, s.of('x').quiet], [true, undefined]);
  s.sub.stop('A1');
  assert.equal(s.of('x').quiet, 'stopped');
});

test('사람이 세션의 차례를 끊으면(Interrupt) 차례를 마친 것으로 적는다', () => {
  const s = setup([{ id: 'a' }]);
  at(1);
  s.hook({ hook_event_name: 'UserPromptSubmit' });
  assert.equal(readSession(s.dir, 'lead')!.turn, 'working');
  s.hook({ hook_event_name: 'Interrupt', source: 'user', reason: 'stop' }, 'after');
  assert.equal(readSession(s.dir, 'lead')!.turn, 'done');
});

test('쥔 번호 없이 남은 잠금을 한 번 기다려 넘어갔으면, 같은 프로세스는 같은 잠금을 다시 기다리지 않는다 (다른 잠금이 되면 다시 기다린다)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muwi-lock-'));
  const lock = path.join(dir, '.x.lock');
  fs.mkdirSync(lock);
  const run = () => {
    const t = Date.now();
    withLock(dir, () => {}, { name: '.x.lock', orRun: true, wait: 300, stale: 60_000 });
    return Date.now() - t;
  };
  assert.ok(run() >= 280);
  assert.ok(run() < 150);
  fs.rmdirSync(lock);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  fs.mkdirSync(lock);
  assert.ok(run() >= 280);
});

test('서브에이전트가 같은 명령에서 계획한 작업 없이 시작하면, 세션 자신이 작업을 주고 남긴 같은 id의 시작이 있어도(--sub로 밝혀도) 그 계획한 작업이다. 작업 없이 남긴 세션 자신의 시작이 있으면 세션이 붙은 작업에 적고 그 서브에이전트를 후보로 적는다', () => {
  const json = JSON.stringify({ nodes: [{ id: 'review', title: 'review' }] });
  const run = (own: string, sub: boolean) => {
    const s = setup([{ id: 'review' }]);
    clock.now = () => new Date();
    s.hook({ hook_event_name: 'UserPromptSubmit' });
    writePlan(s.dir, { work: 'w9', createdAt: nowIso(), updatedAt: nowIso(), nodes: [{ id: 'review', title: 'review', after: [], status: 'todo' }] });
    const muwi = (args: string[]) => spawnSync(process.execPath, [CLI, ...args], { env: { PATH: process.env.PATH ?? '', HOME: s.dir, MUWI_DIR: s.dir, MUWI_SESSION: 'lead' }, encoding: 'utf8' });
    // 세션의 시작은 앞 명령이 오래 걸려 아직 실행되지 않았다
    s.hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: `pnpm test && ${own}` }, tool_use_id: 'tuS' }, 'command');
    s.sub.start('A1');
    s.hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: `muwi plan --work w3 '${json}' && muwi node review start${sub ? ' --sub' : ''}` }, tool_use_id: 'tuA', agent_id: 'A1' }, 'command');
    assert.equal(muwi(['plan', '--work', 'w3', json]).status, 0);
    const r = muwi(['node', 'review', 'start', ...(sub ? ['--sub'] : [])]);
    assert.equal(r.status, 0, r.stderr);
    const by = (w: string) => {
      const n = readPlan(s.dir, w)!.nodes[0];
      const start = readEvents(s.dir, w).findLast(e => e.type === 'node' && e.status === 'doing') as { maybe?: string[] } | undefined;
      return `${n.status}:${n.by?.agent ?? (n.by ? 'lead' : '-')}${start?.maybe ? `?${start.maybe.join(',')}` : ''}`;
    };
    return [by('w1'), by('w3'), by('w9')].join(' ');
  };
  assert.equal(run('muwi node review start --work w9', false), 'todo:- doing:A1 todo:-');
  assert.equal(run('muwi node review start --work w1', false), 'todo:- doing:A1 todo:-');
  assert.equal(run('muwi node review start --work w1', true), 'todo:- doing:A1 todo:-');
  assert.equal(run('MUWI_WORK=w1 muwi node review start', false), 'todo:- doing:A1 todo:-');
  // 작업 없이 남긴 세션 자신의 시작: 이 명령이 그것일 수 있다
  assert.equal(run('muwi node review start', false), 'doing:lead?A1 todo:- todo:-');
  // 서브에이전트라고 밝혔으면 세션의 것이 아니다
  assert.equal(run('muwi node review start', true), 'todo:- doing:A1 todo:-');
});

test('서브에이전트가 계획을 적은 작업은 하는 노드가 없어도 마지막으로 적은 그 서브에이전트가 돌면 작업 중이다 (세션은 그 작업에 붙지 않는다)', () => {
  const s = setup([{ id: 'a' }]);
  clock.now = () => new Date();
  s.hook({ hook_event_name: 'UserPromptSubmit' });
  s.node('a', 'doing', 'lead');
  s.sub.start('A1');
  const muwi = (args: string[]) => spawnSync(process.execPath, [CLI, ...args], { env: { PATH: process.env.PATH ?? '', HOME: s.dir, MUWI_DIR: s.dir, MUWI_SESSION: 'lead' }, encoding: 'utf8' });
  const json = JSON.stringify({ nodes: [{ id: 'x', title: 'x' }, { id: 'y', title: 'y', after: ['x'] }] });
  const st = () => {
    const v = loadView(s.dir, 'w2', ENV)!;
    return `${v.state}/${v.between}/${v.subLive ?? false}`;
  };
  s.hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: `muwi plan --work w2 '${json}'` }, tool_use_id: 'tuP', agent_id: 'A1' }, 'command');
  assert.equal(muwi(['plan', '--work', 'w2', json]).status, 0);
  assert.equal(readEvents(s.dir, 'w2').find(e => e.type === 'plan')?.sub, 'A1');
  // 계획을 적고 첫 노드를 시작하기 전
  assert.equal(st(), 'doing/working/true');
  s.hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'muwi node x start --work w2' }, tool_use_id: 'tuX', agent_id: 'A1' }, 'command');
  assert.equal(muwi(['node', 'x', 'start', '--work', 'w2']).status, 0);
  assert.equal(muwi(['node', 'x', 'done', 'ok', '--work', 'w2']).status, 0);
  // 노드를 끝내고 다음 노드를 시작하기 전
  assert.equal(st(), 'doing/working/true');
  assert.equal(readSession(s.dir, 'lead')!.work, 'w1');
  s.sub.stop('A1');
  assert.equal(st(), 'stalled/gone/false');
});

test('늦게 처리된 끊김(Interrupt)은 그 훅 프로세스가 뜬 뒤에 시작한 차례를 덮지 않고, 그 차례가 남긴 시작도 버리지 않는다', () => {
  const s = setup([{ id: 'a' }]);
  // 새 말의 훅이 끊김의 훅 프로세스가 뜬 뒤에 처리됐다
  clock.now = () => new Date(Date.now() + 60_000);
  s.hook({ hook_event_name: 'UserPromptSubmit' });
  s.hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'muwi node a start' }, tool_use_id: 'tu1' }, 'command');
  s.hook({ hook_event_name: 'Interrupt', source: 'user', reason: 'stop' }, 'after');
  assert.equal(readSession(s.dir, 'lead')!.turn, 'working');
  assert.deepEqual(starting(s.dir, 'lead'), ['w1/a:self']);
  // 그 차례를 끊었으면 차례를 마친 것이다
  s.hook({ hook_event_name: 'Stop' });
  at(1);
  s.hook({ hook_event_name: 'UserPromptSubmit' });
  s.hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'muwi node a start' }, tool_use_id: 'tu2' }, 'command');
  s.hook({ hook_event_name: 'Interrupt', source: 'user', reason: 'stop' }, 'after');
  assert.equal(readSession(s.dir, 'lead')!.turn, 'done');
  assert.deepEqual(starting(s.dir, 'lead'), []);
});

test('끊김(Interrupt)이 세션을 읽은 뒤 쓰기 전에 새 말의 훅이 차례를 적으면, 그 차례를 덮지 않는다 (새 차례인지는 잠근 채 본다)', () => {
  const s = setup([{ id: 'a' }]);
  at(1);
  s.hook({ hook_event_name: 'UserPromptSubmit' });
  // 끊김의 훅이 세션 파일을 쓰려는 사이(잠그기 전에 터미널 연결에 묻는 동안)에 새 말의 훅이 새 차례를 적는다
  let once = true;
  const fake: Terminals = {
    name: 'fake',
    place: () => {
      if (once) {
        once = false;
        touchSession(s.dir, 'lead', { turn: 'working', turnAt: new Date(Date.now() + 60_000).toISOString() }, ENV);
        addStarting(s.dir, 'lead', [{ work: 'w1', node: 'a' }]);
      }
      return null;
    },
  };
  setTerminals(fake);
  try {
    s.hook({ hook_event_name: 'Interrupt', source: 'user', reason: 'stop' }, 'after');
  } finally {
    setTerminals(null);
  }
  assert.equal(once, false);
  assert.equal(readSession(s.dir, 'lead')!.turn, 'working');
  assert.deepEqual(starting(s.dir, 'lead'), ['w1/a:self']);
});

test('세션의 차례가 끊기면(Interrupt) 함께 끊긴 서브에이전트를 대화 기록으로 알아보고 끝난 것으로 적는다', () => {
  const s = setup([{ id: 'main' }]);
  const talks = fs.mkdtempSync(path.join(os.tmpdir(), 'muwi-transcript-'));
  const transcript = path.join(talks, 'lead.jsonl');
  fs.writeFileSync(transcript, '{}\n');
  fs.mkdirSync(path.join(talks, 'lead', 'subagents'), { recursive: true });
  const line = (text: string) => JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } });
  const log = (agent: string, ...lines: string[]) => fs.writeFileSync(path.join(talks, 'lead', 'subagents', `agent-${agent}.jsonl`), lines.join('\n') + '\n');
  at(1);
  s.hook({ hook_event_name: 'UserPromptSubmit' });
  s.node('main', 'doing', 'lead');
  s.sub.start('agEsc');
  s.sub.start('agRun');
  log('agEsc', line('일해 줘'), line('[Request interrupted by user]'));
  log('agRun', line('일해 줘'));
  at(2);
  s.hook({ hook_event_name: 'Interrupt', source: 'user', reason: 'stop', transcript_path: transcript }, 'after');
  assert.deepEqual(runningAgents(s.dir, 'lead'), ['agRun']);
  assert.equal(readSession(s.dir, 'lead')!.turn, 'done');
});

test('항목 없이 --sub로 밝힌 시작의 짐작 후보는 그 서브에이전트가 도운 다른 노드에서 빠지지 않는다', () => {
  const s = setup([{ id: 'a' }, { id: 'x' }]);
  at(1);
  s.hook({ hook_event_name: 'UserPromptSubmit' });
  s.node('a', 'doing', 'lead');
  s.sub.start('A1');
  at(2);
  assert.ok(markNode(s.dir, 'w1', 'x', 'doing', undefined, 'lead', ENV, { sub: true }));
  assert.deepEqual(s.of('a').who?.agents.map(x => x.id), ['A1']);
});

test('일의 id를 모르는 뒤로 간 명령의 표시는 그 명령이 남긴 항목이 없어지면 차례 끝에 치운다', () => {
  const s = setup([{ id: 'a' }]);
  at(1);
  s.hook({ hook_event_name: 'UserPromptSubmit' });
  s.hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'sleep 9; muwi node a start', run_in_background: true }, tool_use_id: 'tuB' }, 'command');
  s.hook({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'x', run_in_background: true }, tool_use_id: 'tuB', tool_response: { stdout: '' } }, 'after');
  const marker = path.join(s.dir, '.subagents', 'lead', '.starting', '.bg-tuB');
  assert.equal(fs.existsSync(marker), true);
  // 시작이 실행되기 전에는 둔다
  s.hook({ hook_event_name: 'Stop', background_tasks: [] });
  assert.equal(fs.existsSync(marker), true);
  assert.deepEqual(starting(s.dir, 'lead'), ['w1/a:self']);
  assert.ok(markNode(s.dir, 'w1', 'a', 'doing', undefined, 'lead', ENV));
  s.hook({ hook_event_name: 'Stop', background_tasks: [] });
  assert.equal(fs.existsSync(marker), false);
});

test('here-string의 낱말은 인자가 아니고, 셸이 펼치는 중괄호는 명령을 보고 알 수 없는 값이다 (작업을 모르는 시작)', () => {
  assert.deepEqual(nodeStartsIn('xargs -n1 muwi node check start --work <<< "a b"'), [{ node: 'check', anyWork: true }]);
  assert.deepEqual(nodeStartsIn('for w in t-{a,b}; do muwi node check start --work $w; done'), [{ node: 'check', anyWork: true }]);
  assert.deepEqual(nodeStartsIn('for i in {1..3}; do muwi node check start --work w-$i; done'), [{ node: 'check', anyWork: true }]);
  assert.deepEqual(nodeStartsIn('muwi node check start --work t-{a,b}'), [{ node: 'check', anyWork: true }]);
  // here-string 뒤의 명령은 그대로 읽는다
  assert.deepEqual(nodeStartsIn('cat <<< "x" && muwi node check start --work w'), [{ node: 'check', work: 'w' }]);
});

test('닫히지 않은 중괄호 뒤에 쉼표가 많은 긴 값도 빨리 읽는다 (중괄호 펼침을 보는 데 길이의 제곱이 걸리지 않는다)', () => {
  const long = `R='if ok { ${'a, '.repeat(60_000)}' && muwi node a start --work w`;
  const started = performance.now();
  assert.deepEqual(nodeStartsIn(long), [{ node: 'a', work: 'w' }]);
  assert.ok(performance.now() - started < 500, `${Math.round(performance.now() - started)}ms`);
  // 짝이 맞는 중괄호 안의 쉼표·..만 펼침이다
  assert.deepEqual(nodeStartsIn('for w in a{b,c}; do muwi node a start --work $w; done'), [{ node: 'a', anyWork: true }]);
});

test('경로로 쓴 거쳐 실행하는 명령(/usr/bin/env)도 읽고, 셸의 낱말은 경로로 쓰면 그 낱말이 아니다', () => {
  assert.deepEqual(nodeStartsIn('/usr/bin/env muwi node a start --work W'), [{ node: 'a', work: 'W' }]);
  assert.deepEqual(nodeStartsIn('/usr/bin/env MUWI_WORK=W /usr/bin/nohup muwi node a start'), [{ node: 'a', work: 'W' }]);
  assert.deepEqual(nodeStartsIn('ls | /usr/bin/xargs -I % muwi node a start --work %'), [{ node: 'a', anyWork: true }]);
  assert.deepEqual(nodeStartsIn('/x/do muwi node a start --work W'), []);
  assert.deepEqual(nodeStartsIn('/x/printenv muwi node a start --work W'), []);
});

test('서브에이전트 둘이 각자 다른 작업에 같은 id를 계획하고 작업 없이 시작하면, 먼저 남긴 쪽의 작업에 적고 다른 쪽을 후보로 함께 적는다', () => {
  const s = setup([{ id: 'x' }]);
  clock.now = () => new Date();
  for (const w of ['v1', 'v2']) writePlan(s.dir, { work: w, createdAt: nowIso(), updatedAt: nowIso(), nodes: [{ id: 'impl', title: 'impl', after: [], status: 'todo' }] });
  s.hook({ hook_event_name: 'UserPromptSubmit' });
  s.sub.start('X');
  s.sub.start('Y');
  addStarting(s.dir, 'lead', [{ agent: 'X', work: 'v1', node: 'impl', planned: true }]);
  addStarting(s.dir, 'lead', [{ agent: 'Y', work: 'v2', node: 'impl', planned: true }]);
  // Y의 시작만 실행됐다 (X의 시작은 아직 권한 확인을 기다린다): 누구의 것인지 모른다
  const r = spawnSync(process.execPath, [CLI, 'node', 'impl', 'start'], { env: { PATH: process.env.PATH ?? '', HOME: s.dir, MUWI_DIR: s.dir, MUWI_SESSION: 'lead' }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const start = readEvents(s.dir, 'v1').findLast(e => e.type === 'node' && e.status === 'doing') as { agent?: string; maybe?: string[] };
  assert.deepEqual([start.agent, start.maybe], ['X', ['Y']]);
  // X가 끝나도 Y가 도는 동안은 멈춤이 아니다
  s.sub.stop('X');
  s.hook({ hook_event_name: 'Stop', background_tasks: [{ id: 'Y', type: 'subagent', status: 'running', description: 'r' }] });
  const impl = () => loadView(s.dir, 'v1', ENV)!.nodes.find(n => n.id === 'impl')!;
  assert.deepEqual([impl().quiet, impl().subLive], [undefined, true]);
  s.sub.stop('Y');
  assert.equal(impl().quiet, 'stopped');
});

test('다른 서브에이전트의 항목을 가져간 시작은, 훅이 읽지 못한 꼴로 muwi 시작일 수 있는 명령을 실행하는 서브에이전트를 후보로 함께 적는다', () => {
  const s = setup([{ id: 'rev' }, { id: 'fresh' }]);
  at(1);
  s.hook({ hook_event_name: 'UserPromptSubmit' });
  s.sub.start('X');
  s.sub.start('Y');
  // X가 시작을 남기고 권한 확인을 기다리는 사이, Y가 훅이 읽지 못하는 꼴로 같은 노드를 시작한다
  s.sub.runs('X', 'muwi node rev start --sub --work w1');
  s.sub.runs('Y', `eval 'muwi node rev start --sub --work w1'`);
  at(2);
  assert.ok(markNode(s.dir, 'w1', 'rev', 'doing', undefined, 'lead', ENV, { sub: true }));
  const rev = readEvents(s.dir, 'w1').findLast(e => e.type === 'node' && e.node === 'rev' && e.status === 'doing') as { agent?: string; maybe?: string[] };
  assert.deepEqual([rev.agent, rev.maybe], ['X', ['Y']]);
  s.sub.stop('X');
  s.hook({ hook_event_name: 'Stop', background_tasks: [{ id: 'Y', type: 'subagent', status: 'running', description: 'r' }] });
  assert.deepEqual([s.of('rev').quiet, s.of('rev').subLive], [undefined, true]);
  // 방금 남긴 항목을 가져간 시작(그 항목을 남긴 명령이다)은 후보를 적지 않는다
  s.sub.runs('Y', 'muwi node fresh start --sub --work w1');
  assert.ok(markNode(s.dir, 'w1', 'fresh', 'doing', undefined, 'lead', ENV, { sub: true }));
  const fresh = readEvents(s.dir, 'w1').findLast(e => e.type === 'node' && e.node === 'fresh' && e.status === 'doing') as { agent?: string; maybe?: string[] };
  assert.deepEqual([fresh.agent, fresh.maybe], ['Y', undefined]);
});

test('앞 명령이 느리거나 권한 확인을 오래 기다려 늦게 실행된 서브에이전트의 시작은 그 서브에이전트의 것으로만 적는다 (상관없는 서브에이전트를 후보로 붙이지 않는다)', () => {
  const s = setup([{ id: 'a' }, { id: 'b', run: 'subagent' }]);
  at(1);
  s.hook({ hook_event_name: 'UserPromptSubmit' });
  s.node('a', 'doing', 'lead');
  s.sub.start('agA');
  s.sub.start('agB');
  s.sub.runs('agA', 'sleep 600 && muwi node b start --work w1');
  // 다른 서브에이전트는 muwi 시작이 아닌 명령을 실행한다
  s.sub.runs('agB', 'cd ~/work/muwi && node scripts/start.mjs');
  at(11);
  assert.ok(markNode(s.dir, 'w1', 'b', 'doing', undefined, 'lead', ENV));
  const b = readEvents(s.dir, 'w1').findLast(e => e.type === 'node' && e.node === 'b' && e.status === 'doing') as { agent?: string; maybe?: string[] };
  assert.deepEqual([b.agent, b.maybe], ['agA', undefined]);
  // agA가 b를 끝내지 않고 끝나면 agB가 돌아도 b는 멈춤이다
  s.sub.stop('agA');
  s.hook({ hook_event_name: 'Stop', background_tasks: [{ id: 'agB', type: 'subagent', status: 'running', description: 'r' }] });
  assert.equal(s.of('b').quiet, 'stopped');
});

test('muwi 시작일 수 있는 명령을 가린다: muwi 뒤에 낱말 node와 start (경로 뒤의 파일 이름은 아니다)', () => {
  for (const c of [`eval 'muwi node rev start --sub'`, `bash <<'EOF'\nmuwi node rev start\nEOF`, 'npm exec -- muwi node a start', `sh -c "muwi node a \\"start\\""`]) assert.equal(mayStart(c), true, c);
  for (const c of ['cd ~/work/muwi && node scripts/start.mjs', 'ls ~/muwi node_modules/.bin/start', 'muwi node a done x', 'echo muwi', 'node start']) assert.equal(mayStart(c), false, c);
  // 글로 넘겨 실행하거나, 거쳐 실행하거나, 값을 읽지 못하는 시작 (records.md의 읽지 못하는 꼴)
  for (const c of [
    `echo 'muwi node a start' | sh`, 'cat <<EOF | bash\nmuwi node a start\nEOF', `sh <<< 'muwi node a start'`, 'sh -s <<EOF\nmuwi node a start\nEOF',
    'x`muwi node a start`', 'echo "`muwi node a start`"', 'muwi node "$N" start', 'muwi node "check-$w" start --work w1',
    'find . -name x -exec muwi node {} start \\;', 'xargs -I % muwi node % start', 'npx -y muwi@latest node a start',
    `python3 -c "import subprocess; subprocess.run(['muwi', 'node', 'a', 'start'])"`, 'sudo -u me muwi node "$N" start',
  ]) assert.equal(mayStart(c), true, c);
  // 글을 읽거나 내보내기만 하는 명령에 든 것, heredoc 본문, 주석, muwi에 준 글은 시작이 아니다
  for (const c of [
    'echo "muwi node a start"', 'grep -rn "muwi node a start" docs', '# muwi node a start', 'cat <<EOF > n.md\nmuwi node a start\nEOF',
    'git commit -m "muwi node a start"', `printf 'muwi node a start\\n'`, 'echo muwi node a start', 'gh pr create --body "Run muwi node a start"',
    `rg 'muwi node \\w+ start' src`, `git commit -m "$(cat <<'EOF'\nfix: muwi node a start\nEOF\n)"`, 'muwi tell "use muwi node a start"',
    'muwi node a done "next: muwi node b start"', `cat > /tmp/x.sh <<'EOF'\nmuwi node a start --work w2\nEOF`, `echo 'muwi node a start' >> notes.md`,
    `jq '.cmd = "muwi node a start"' f.json`, `sed -i 's/muwi node a start/x/' f`, `git commit -m 'x' -m "muwi node a start"`, 'echo "$(echo muwi node a start)"',
    'grep "muwi node a start" docs && node scripts/build.mjs',
  ]) assert.equal(mayStart(c), false, c);
  const long = `muwi ${'x '.repeat(200_000)}`;
  const started = performance.now();
  assert.equal(mayStart(long), false);
  assert.ok(performance.now() - started < 300);
});

test('뜬 것을 놓친 서브에이전트를 셸 명령 없는 도구 묶음의 끝(PostToolBatch)에서도 알아본다', () => {
  const s = setup([{ id: 'a' }]);
  at(1);
  s.hook({ hook_event_name: 'UserPromptSubmit' });
  s.hook({ hook_event_name: 'PostToolBatch', tool_calls: [{ tool_name: 'Grep', tool_use_id: 'g1' }], agent_id: 'agZ' }, 'after');
  assert.deepEqual(runningAgents(s.dir, 'lead'), ['agZ']);
  // 셸 명령이 든 묶음도 그 서브에이전트의 소식이다
  s.hook({ hook_event_name: 'PostToolBatch', tool_calls: [{ tool_name: 'Bash', tool_use_id: 'b1' }], agent_id: 'agW' }, 'after');
  assert.deepEqual(runningAgents(s.dir, 'lead').sort(), ['agW', 'agZ']);
  // 방금 끝난 서브에이전트의 늦은 묶음으로는 되살리지 않는다
  s.sub.stop('agZ');
  s.hook({ hook_event_name: 'PostToolBatch', tool_calls: [{ tool_name: 'Grep', tool_use_id: 'g2' }], agent_id: 'agZ' }, 'after');
  assert.deepEqual(runningAgents(s.dir, 'lead'), ['agW']);
});

test('같은 노드를 시작한 서브에이전트 여럿(리뷰어)은 모두 그 노드의 서브에이전트로 나온다. 짐작한 후보는 아니다', () => {
  const s = setup([{ id: 'review', run: 'subagent' }, { id: 'x' }]);
  at(1);
  s.hook({ hook_event_name: 'UserPromptSubmit' });
  for (const r of ['r1', 'r2', 'r3']) {
    s.sub.start(r);
    s.sub.runs(r, 'muwi node review start --work w1');
  }
  for (let i = 0; i < 3; i++) assert.ok(markNode(s.dir, 'w1', 'review', 'doing', undefined, 'lead', ENV));
  assert.deepEqual(s.of('review').who?.agents.filter(a => a.own).map(a => a.id).sort(), ['r1', 'r2', 'r3']);
  // 항목 없이 --sub로 밝힌 시작의 후보(그때 돌던 서브에이전트 전부)는 그 노드의 것으로 보이지 않는다
  assert.ok(markNode(s.dir, 'w1', 'x', 'doing', undefined, 'lead', ENV, { sub: true }));
  assert.equal(s.of('x').who?.agents.filter(a => a.own).length, 1);
});

test('서브에이전트의 시작이 권한 확인을 기다리는 사이 세션이 작업을 읽을 수 없는 반복문으로 같은 노드를 시작하면, 그 시작은 세션의 것일 수도 있다: 세션의 서브에이전트가 도는 동안 멈춤이 아니다', () => {
  for (const loop of ['for w in $(cat works.txt); do muwi node check start --work "$w"; done', 'muwi node check start --work "$(cat work.txt)"']) {
    const s = setup([{ id: 'a' }, { id: 'check' }]);
    at(1);
    s.hook({ hook_event_name: 'UserPromptSubmit' });
    s.node('a', 'doing', 'lead');
    s.sub.start('S1');
    s.sub.start('S2');
    // S1의 시작은 권한 확인을 기다린다. 그사이 세션 자신이 작업을 명령으로 알 수 없게 같은 노드를 시작한다
    s.sub.runs('S1', 'muwi node check start --work w1');
    s.hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: loop } }, 'command');
    at(2);
    assert.ok(markNode(s.dir, 'w1', 'check', 'doing', undefined, 'lead', ENV));
    const e = readEvents(s.dir, 'w1').findLast(x => x.type === 'node' && x.node === 'check' && x.status === 'doing') as { agent?: string; maybeSession?: boolean };
    assert.deepEqual([e.agent, e.maybeSession], ['S1', true], loop);
    // S1의 명령은 거절되고 S1은 그 노드를 끝내지 않고 끝난다. 세션은 S2를 기다리며 차례를 끝낸다
    at(3);
    s.sub.stop('S1');
    s.hook({ hook_event_name: 'Stop', background_tasks: [{ id: 'S2', type: 'subagent', status: 'running', description: 'r' }] });
    assert.deepEqual([s.of('check').quiet, s.of('check').subLive], [undefined, true], loop);
    assert.deepEqual([s.of('a').quiet, s.of('a').subLive], [undefined, true], loop);
    // S2도 끝나면 둘 다 멈춤이다
    at(4);
    s.sub.stop('S2');
    assert.deepEqual([s.of('check').quiet, s.of('a').quiet], ['stopped', 'stopped'], loop);
  }
  // --sub로 밝힌 시작은 세션을 후보로 적지 않는다
  const s = setup([{ id: 'check', run: 'subagent' }]);
  at(1);
  s.hook({ hook_event_name: 'UserPromptSubmit' });
  s.sub.start('S1');
  s.sub.runs('S1', 'muwi node check start --sub --work w1');
  s.hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'for w in $(cat works.txt); do muwi node check start --work "$w"; done' } }, 'command');
  assert.ok(markNode(s.dir, 'w1', 'check', 'doing', undefined, 'lead', ENV, { sub: true }));
  const e = readEvents(s.dir, 'w1').findLast(x => x.type === 'node' && x.node === 'check' && x.status === 'doing') as { agent?: string; maybeSession?: boolean };
  assert.deepEqual([e.agent, e.maybeSession], ['S1', undefined]);
});

test('다른 훅이 SubagentStop을 막아 계속 일하는 서브에이전트의 시작은, 끝으로 적힌 뒤에 남긴 항목으로 그 서브에이전트의 것으로 적는다 (세션의 것으로 보지 않는다)', () => {
  const s = setup([{ id: 'a' }, { id: 'z', run: 'subagent' }, { id: 'y', run: 'subagent' }, { id: 'old' }]);
  at(1);
  s.hook({ hook_event_name: 'UserPromptSubmit' });
  s.node('a', 'doing', 'lead');
  s.sub.start('A1');
  s.sub.runs('A1', 'muwi node z start --work w1');
  assert.ok(markNode(s.dir, 'w1', 'z', 'doing', undefined, 'lead', ENV));
  // 끝나기 전에 남긴 시작(권한 확인을 기다리다 거절된다)은 끝과 함께 버린다
  s.sub.runs('A1', 'muwi node old start --work w1');
  // muwi의 SubagentStop 훅은 끝으로 적는다. 다른 훅이 막아서 A1은 계속 일한다
  at(2);
  s.sub.stop('A1');
  at(3);
  s.sub.runs('A1', 'muwi node z done ok --work w1 && muwi node y start --work w1');
  assert.equal(fromSubagent(s.dir, 'w1', 'y', 'lead'), true);
  assert.ok(markNode(s.dir, 'w1', 'y', 'doing', undefined, 'lead', ENV));
  const y = readEvents(s.dir, 'w1').findLast(e => e.type === 'node' && e.node === 'y' && e.status === 'doing') as { agent?: string };
  assert.equal(y.agent, 'A1');
  // 끝나기 전에 남긴 시작은 쓰지 않는다: 그 노드를 세션이 시작하면 세션의 것이다
  assert.equal(fromSubagent(s.dir, 'w1', 'old', 'lead'), false);
  assert.ok(markNode(s.dir, 'w1', 'old', 'doing', undefined, 'lead', ENV));
  const old = readEvents(s.dir, 'w1').findLast(e => e.type === 'node' && e.node === 'old' && e.status === 'doing') as { agent?: string };
  assert.equal(old.agent, undefined);
});

test('세션이 셸에서 떼어 낸(&) 자기 시작이 권한 확인을 기다리는 서브에이전트의 항목을 가져가면, 세션도 후보로 적는다: 세션의 서브에이전트가 도는 동안 멈춤이 아니다', () => {
  const s = setup([{ id: 'a' }, { id: 'b' }]);
  at(1);
  s.hook({ hook_event_name: 'UserPromptSubmit' });
  s.node('a', 'doing', 'lead');
  s.sub.start('A1');
  s.sub.start('B1');
  // 세션이 떼어 낸 시작: 도구 호출은 곧 끝나고, 명령은 뒤에서 30초 뒤에 시작한다
  const command = '(sleep 30; muwi node b start) &';
  s.hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, tool_use_id: 'tuD' }, 'command');
  s.hook({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command }, tool_use_id: 'tuD', tool_response: { stdout: '' } }, 'after');
  // A1의 같은 노드 시작은 권한 확인을 기다린다
  s.sub.runs('A1', 'muwi node b start --work w1');
  at(2);
  assert.ok(markNode(s.dir, 'w1', 'b', 'doing', undefined, 'lead', ENV));
  const e = readEvents(s.dir, 'w1').findLast(x => x.type === 'node' && x.node === 'b' && x.status === 'doing') as { agent?: string; maybeSession?: boolean };
  assert.deepEqual([e.agent, e.maybeSession], ['A1', true]);
  // A1은 거절되고 끝난다. 세션은 B1을 기다리며 차례를 끝낸다
  at(3);
  s.sub.stop('A1');
  s.hook({ hook_event_name: 'Stop', background_tasks: [{ id: 'B1', type: 'subagent', status: 'running', description: 'r' }] });
  assert.deepEqual([s.of('b').quiet, s.of('b').subLive], [undefined, true]);
  // 떼어 내지 않은 세션 자신의 명령은 끝나면 흔적을 남기지 않는다
  const t = setup([{ id: 'c' }]);
  at(1);
  t.hook({ hook_event_name: 'UserPromptSubmit' });
  t.sub.start('A2');
  t.hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'muwi node c start' }, tool_use_id: 'tuE' }, 'command');
  t.hook({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'muwi node c start' }, tool_use_id: 'tuE', tool_response: { stdout: '' } }, 'after');
  t.sub.runs('A2', 'muwi node c start --work w1');
  assert.ok(markNode(t.dir, 'w1', 'c', 'doing', undefined, 'lead', ENV));
  const c = readEvents(t.dir, 'w1').findLast(x => x.type === 'node' && x.node === 'c' && x.status === 'doing') as { agent?: string; maybeSession?: boolean };
  assert.deepEqual([c.agent, c.maybeSession], ['A2', undefined]);
});

test('세션의 차례가 끊길 때(Interrupt) 버린 세션 자신의 시작도 세션을 후보로 남긴다 (끊기며 뒤로 보내진 셸이 그 시작을 실행할 수 있다)', () => {
  const s = setup([{ id: 'b' }]);
  at(1);
  s.hook({ hook_event_name: 'UserPromptSubmit' });
  s.sub.start('A1');
  s.sub.start('B1');
  s.hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'pnpm e2e && muwi node b start' }, tool_use_id: 'tuI' }, 'command');
  s.hook({ hook_event_name: 'Interrupt', source: 'user', reason: 'stop' }, 'after');
  s.sub.runs('A1', 'muwi node b start --work w1');
  at(2);
  assert.ok(markNode(s.dir, 'w1', 'b', 'doing', undefined, 'lead', ENV));
  const e = readEvents(s.dir, 'w1').findLast(x => x.type === 'node' && x.node === 'b' && x.status === 'doing') as { agent?: string; maybeSession?: boolean };
  assert.deepEqual([e.agent, e.maybeSession], ['A1', true]);
});

test('사람이 권한 확인에서 거절해 끊긴 차례(Interrupt의 reason이 permission_denied)는 세션을 후보로 남기지 않는다: 그 시작은 실행되지 않았다', () => {
  const s = setup([{ id: 'b' }]);
  at(1);
  s.hook({ hook_event_name: 'UserPromptSubmit' });
  s.sub.start('A1');
  s.sub.start('B1');
  s.hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'muwi node b start' }, tool_use_id: 'tuR' }, 'command');
  s.hook({ hook_event_name: 'Interrupt', source: 'system', reason: 'permission_denied' }, 'after');
  assert.deepEqual(starting(s.dir, 'lead'), []);
  s.sub.runs('A1', 'muwi node b start --work w1');
  at(2);
  assert.ok(markNode(s.dir, 'w1', 'b', 'doing', undefined, 'lead', ENV));
  const e = readEvents(s.dir, 'w1').findLast(x => x.type === 'node' && x.node === 'b' && x.status === 'doing') as { agent?: string; maybeSession?: boolean };
  assert.deepEqual([e.agent, e.maybeSession], ['A1', undefined]);
  // A1이 노드를 끝내지 않고 끝나면, 세션이 B1을 기다려도 멈춤이다
  at(3);
  s.sub.stop('A1');
  s.hook({ hook_event_name: 'Stop', background_tasks: [{ id: 'B1', type: 'subagent', status: 'running', description: 'r' }] });
  assert.equal(s.of('b').quiet, 'stopped');
});

test('세션 자신이 읽지 못하는 꼴로 노드를 시작하다가 서브에이전트가 남긴 항목을 쓰면, 세션도 후보로 적는다: 세션의 서브에이전트가 도는 동안 멈춤이 아니다', () => {
  for (const command of [`eval 'muwi node x start'`, 'out=`muwi node x start`', 'npx -y muwi@latest node x start', `bash <<< 'muwi node x start'`]) {
    const s = setup([{ id: 'a' }, { id: 'x' }]);
    at(1);
    s.hook({ hook_event_name: 'UserPromptSubmit' });
    s.node('a', 'doing', 'lead');
    s.sub.start('agA');
    s.sub.start('agB');
    // agA의 시작은 권한 확인을 기다린다. 그사이 세션 자신이 같은 노드를 읽지 못하는 꼴로 시작한다
    s.sub.runs('agA', 'muwi node x start --work w1');
    s.hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, tool_use_id: 'tuU' }, 'command');
    at(2);
    assert.ok(markNode(s.dir, 'w1', 'x', 'doing', undefined, 'lead', ENV));
    const e = readEvents(s.dir, 'w1').findLast(y => y.type === 'node' && y.node === 'x' && y.status === 'doing') as { agent?: string; maybeSession?: boolean };
    assert.deepEqual([e.agent, e.maybeSession], ['agA', true], command);
    // 세션의 명령이 끝나면 적어 둔 것을 버린다
    s.hook({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command }, tool_use_id: 'tuU', tool_response: { stdout: '' } }, 'after');
    assert.deepEqual(starting(s.dir, 'lead'), [], command);
    // agA의 명령은 거절되고 agA는 끝난다. 세션은 agB를 기다리며 차례를 끝낸다
    at(3);
    s.sub.stop('agA');
    s.hook({ hook_event_name: 'Stop', background_tasks: [{ id: 'agB', type: 'subagent', status: 'running', description: 'r' }] });
    assert.deepEqual([s.of('x').quiet, s.of('x').subLive], [undefined, true], command);
  }
  // 세션이 읽을 수 있는 명령만 실행하면 서브에이전트의 시작에 세션을 후보로 적지 않는다
  const s = setup([{ id: 'x' }]);
  at(1);
  s.hook({ hook_event_name: 'UserPromptSubmit' });
  s.sub.start('agA');
  s.sub.runs('agA', 'muwi node x start --work w1');
  s.hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'pnpm test' }, tool_use_id: 'tuV' }, 'command');
  assert.ok(markNode(s.dir, 'w1', 'x', 'doing', undefined, 'lead', ENV));
  const e = readEvents(s.dir, 'w1').findLast(y => y.type === 'node' && y.node === 'x' && y.status === 'doing') as { agent?: string; maybeSession?: boolean };
  assert.deepEqual([e.agent, e.maybeSession], ['agA', undefined]);
});

test('세션이 다른 작업의 노드를 시작하는 명령이 권한 확인을 기다리는 사이 서브에이전트가 같은 노드를 시작하면, 누구의 시작인지 몰라 세션을 그 작업으로 옮기지 않는다', () => {
  const s = setup([{ id: 'n' }]);
  clock.now = () => new Date();
  const stamp = new Date().toISOString();
  writePlan(s.dir, { work: 'w2', createdAt: stamp, updatedAt: stamp, nodes: [{ id: 'x', title: 'x', after: [], status: 'todo' }] });
  s.hook({ hook_event_name: 'UserPromptSubmit' });
  s.node('n', 'doing', 'lead');
  s.sub.start('agA');
  const muwi = (args: string[]) => spawnSync(process.execPath, [CLI, ...args], { env: { PATH: process.env.PATH ?? '', HOME: s.dir, MUWI_DIR: s.dir, MUWI_SESSION: 'lead' }, encoding: 'utf8' });
  // 세션의 시작은 권한 확인을 기다린다. 그사이 agA가 같은 노드를 시작한다 (세션의 항목을 쓴다)
  s.hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'muwi node x start --work w2' }, tool_use_id: 'tuS' }, 'command');
  s.sub.runs('agA', 'muwi node x start --work w2');
  const r = muwi(['node', 'x', 'start', '--work', 'w2']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readSession(s.dir, 'lead')!.work, 'w1');
  assert.match(r.stdout, /w2에 붙이지 않았어요/);
  assert.doesNotMatch(r.stderr, /끝나지 않은 노드가 남았어요/);
  // 세션의 다음 명령은 하던 작업에 적힌다
  const d = muwi(['node', 'n', 'done', 'ok']);
  assert.equal(d.status, 0, d.stderr);
  // agA가 끝난 뒤 하나뿐인 세션 자신의 시작이면 그 작업에 붙는다
  s.sub.stop('agA');
  s.hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'muwi node x start --work w2' }, tool_use_id: 'tuT' }, 'command');
  assert.equal(muwi(['node', 'x', 'start', '--work', 'w2']).status, 0);
  assert.equal(readSession(s.dir, 'lead')!.work, 'w2');
});

test('서브에이전트가 읽지 못하는 꼴로 --sub 없이 다른 작업의 노드를 시작해도, 세션을 그 작업으로 옮기지 않고 그 서브에이전트를 후보로 적는다', () => {
  const s = setup([{ id: 'a' }]);
  clock.now = () => new Date();
  const stamp = new Date().toISOString();
  writePlan(s.dir, { work: 'w2', createdAt: stamp, updatedAt: stamp, nodes: [{ id: 'x', title: 'x', after: [], status: 'todo' }] });
  s.hook({ hook_event_name: 'UserPromptSubmit' });
  s.node('a', 'doing', 'lead');
  s.sub.start('ag1');
  s.hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: `eval 'muwi node x start --work w2'` }, tool_use_id: 'tuE', agent_id: 'ag1' }, 'command');
  const muwi = (args: string[]) => spawnSync(process.execPath, [CLI, ...args], { env: { PATH: process.env.PATH ?? '', HOME: s.dir, MUWI_DIR: s.dir, MUWI_SESSION: 'lead' }, encoding: 'utf8' });
  const r = muwi(['node', 'x', 'start', '--work', 'w2']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readSession(s.dir, 'lead')!.work, 'w1');
  assert.match(r.stdout, /w2에 붙이지 않았어요/);
  const e = readEvents(s.dir, 'w2').findLast(x => x.type === 'node' && x.node === 'x' && x.status === 'doing') as { agent?: string; maybe?: string[] };
  assert.deepEqual([e.agent, e.maybe], [undefined, ['ag1']]);
  // 세션이 ag1을 기다리며 차례를 끝내도 하던 노드는 멈춤이 아니다
  s.hook({ hook_event_name: 'Stop', background_tasks: [{ id: 'ag1', type: 'subagent', status: 'running', description: 'r' }] });
  assert.deepEqual([s.of('a').quiet, s.of('a').subLive], [undefined, true]);
});

test('파일 이름에 쓸 수 없는 글자가 든 서브에이전트를 차례 끝의 목록으로 끝낼 때도, 그 서브에이전트가 맡은 작업에 끝을 적고 남긴 시작을 버린다', () => {
  const s = setup([{ id: 'a' }]);
  writePlan(s.dir, { work: 'w2', createdAt: new Date(T0).toISOString(), updatedAt: new Date(T0).toISOString(), nodes: [{ id: 'y', title: 'y', after: [], status: 'todo' }, { id: 'z', title: 'z', after: ['y'], status: 'todo' }] });
  at(1);
  s.hook({ hook_event_name: 'UserPromptSubmit' });
  s.node('a', 'doing', 'lead');
  const id = 'ag/1:x';
  s.sub.start(id);
  s.sub.runs(id, 'muwi node y start --work w2');
  assert.ok(markNode(s.dir, 'w2', 'y', 'doing', undefined, 'lead', ENV));
  // 다음 시작을 남긴 채(실행되지 않았다) 끝난다
  s.sub.runs(id, 'muwi node z start --work w2');
  at(2);
  s.hook({ hook_event_name: 'Stop', background_tasks: [] });
  const stops = (work: string) => readEvents(s.dir, work).filter(e => e.type === 'agent' && (e as { what: string }).what === 'stop').length;
  assert.deepEqual([stops('w2'), stops('w1')], [1, 0]);
  const folder = path.join(s.dir, '.subagents', 'lead', '.starting');
  assert.deepEqual(fs.readdirSync(folder).filter(n => !n.startsWith('.')), []);
});

test('시작의 후보인 서브에이전트가 자기가 시작한 다른 노드를 하는 중이면, 그 서브에이전트의 기록을 이 노드로 옮기지 않는다 (skill 읽기와 끝은 그 노드에 붙는다)', () => {
  const s = setup([{ id: 'x' }]);
  writePlan(s.dir, { work: 'w2', createdAt: new Date(T0).toISOString(), updatedAt: new Date(T0).toISOString(), nodes: [{ id: 'y', title: 'y', after: [], status: 'todo' }] });
  at(1);
  s.hook({ hook_event_name: 'UserPromptSubmit' });
  s.sub.start('ag1');
  s.sub.runs('ag1', 'muwi node y start --work w2');
  assert.ok(markNode(s.dir, 'w2', 'y', 'doing', undefined, 'lead', ENV));
  // ag1이 w1의 x도 시작하겠다고 남기고 권한 확인을 기다린다. 그사이 세션이 x를 시작한다
  s.sub.runs('ag1', 'muwi node x start --work w1');
  s.hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'muwi node x start' }, tool_use_id: 'tuX' }, 'command');
  assert.ok(markNode(s.dir, 'w1', 'x', 'doing', undefined, 'lead', ENV));
  const e = readEvents(s.dir, 'w1').findLast(y => y.type === 'node' && y.node === 'x' && y.status === 'doing') as { agent?: string; maybe?: string[] };
  assert.deepEqual([e.agent, e.maybe], [undefined, ['ag1']]);
  assert.deepEqual(readSession(s.dir, 'lead')!.agents?.ag1, { work: 'w2', node: 'y', attempt: 1, own: true });
  // y를 끝낸 뒤의 후보는 이 노드로 옮긴다
  assert.ok(markNode(s.dir, 'w2', 'y', 'done', 'ok', 'lead', ENV, { sub: true }));
  s.sub.runs('ag1', 'muwi node x start --work w1');
  s.hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'muwi node x start' }, tool_use_id: 'tuX2' }, 'command');
  assert.ok(markNode(s.dir, 'w1', 'x', 'doing', undefined, 'lead', ENV));
  assert.deepEqual(readSession(s.dir, 'lead')!.agents?.ag1, { work: 'w1', node: 'x', attempt: 1, own: true });
});

test('TaskStop으로 멈춘 서브에이전트가 멈춘 뒤에 늦게 남긴 시작은 믿지 않는다 (다른 훅이 SubagentStop을 막아 계속 일하는 것과 다르다)', () => {
  const s = setup([{ id: 'x' }]);
  at(1);
  s.hook({ hook_event_name: 'UserPromptSubmit' });
  s.sub.start('ag1');
  s.hook({ hook_event_name: 'PostToolUse', tool_name: 'TaskStop', tool_input: { task_id: 'ag1' }, tool_response: {} });
  // 멈추기 직전에 부른 명령의 훅이 늦게 처리된다
  at(2);
  s.sub.runs('ag1', 'muwi node x start --work w1');
  assert.deepEqual(starting(s.dir, 'lead'), []);
  // 뒤이어 온 끝 훅(SubagentStop)도 멈춘 것을 지우지 않는다
  s.sub.stop('ag1');
  at(3);
  s.sub.runs('ag1', 'muwi node x start --work w1');
  assert.deepEqual(starting(s.dir, 'lead'), []);
});

test('meta.json에 taskKind가 적힌 에이전트(teammate 말고 모르는 종류도)는 끝났다고 적히지 않았으면 차례 끝의 목록에 없어도 끝내지 않는다', () => {
  const s = setup([{ id: 'x' }]);
  const talks = fs.mkdtempSync(path.join(os.tmpdir(), 'muwi-transcript-'));
  const transcript = path.join(talks, 'lead.jsonl');
  fs.writeFileSync(transcript, '{}\n');
  const metas = path.join(talks, 'lead', 'subagents');
  fs.mkdirSync(metas, { recursive: true });
  fs.writeFileSync(path.join(metas, 'agent-flow-1.meta.json'), JSON.stringify({ agentType: 'step', taskKind: 'workflow_agent' }));
  fs.writeFileSync(path.join(metas, 'agent-sub-1.meta.json'), JSON.stringify({ agentType: 'general-purpose' }));
  at(1);
  s.node('x', 'doing', 'lead');
  s.sub.start('flow-1');
  s.sub.start('sub-1');
  s.hook({ hook_event_name: 'Stop', transcript_path: transcript, background_tasks: [] });
  assert.deepEqual(runningAgents(s.dir, 'lead'), ['flow-1']);
});

test('"곧 시작한다"에서 읽은 계획한 작업도 작업 이름을 검사한다 (쓸 수 없는 이름이면 세션이 붙은 작업)', () => {
  const s = setup([{ id: 'a' }]);
  clock.now = () => new Date();
  writePlan(s.dir, { work: 'w2', createdAt: nowIso(), updatedAt: nowIso(), nodes: [{ id: 'a', title: 'a', after: [], status: 'todo' }] });
  attach(s.dir, 'lead', 'w2', ENV);
  s.hook({ hook_event_name: 'UserPromptSubmit' });
  s.sub.start('A1');
  addStarting(s.dir, 'lead', [{ agent: 'A1', work: 'x/../w1', node: 'a', planned: true }]);
  const r = spawnSync(process.execPath, [CLI, 'node', 'a', 'start'], { env: { PATH: process.env.PATH ?? '', HOME: s.dir, MUWI_DIR: s.dir, MUWI_SESSION: 'lead' }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /\(w2, /);
});

test('차례 끝의 목록에 넣지 않는 teammate는 끝났다고 적히지 않았으면 차례 끝에 끝내지 않는다. 목록에 있는 서브에이전트는 오래된 표시도 새로 한다', () => {
  const s = setup([{ id: 'x' }]);
  const talks = fs.mkdtempSync(path.join(os.tmpdir(), 'muwi-transcript-'));
  const transcript = path.join(talks, 'lead.jsonl');
  fs.writeFileSync(transcript, '{}\n');
  const metas = path.join(talks, 'lead', 'subagents');
  fs.mkdirSync(metas, { recursive: true });
  fs.writeFileSync(path.join(metas, 'agent-mate-1.meta.json'), JSON.stringify({ agentType: 'mate', spawnDepth: 0, taskKind: 'in_process_teammate', teamName: 'session-x' }));
  fs.writeFileSync(path.join(metas, 'agent-sub-1.meta.json'), JSON.stringify({ agentType: 'general-purpose', spawnDepth: 0, finished: true }));
  const stop = (...listed: string[]) => s.hook({ hook_event_name: 'Stop', transcript_path: transcript, background_tasks: listed.map(id => ({ id, type: 'subagent', status: 'running', description: id })) });
  at(1);
  s.node('x', 'doing', 'lead');
  s.sub.start('mate-1');
  s.sub.start('sub-1');
  s.sub.start('long-1');
  // 셸·읽기 없이 12시간 넘게 돈 서브에이전트: 표시는 믿지 않게 됐지만 Claude Code가 돈다고 알려 준다
  const old = new Date(Date.now() - 13 * 3600_000);
  fs.utimesSync(path.join(s.dir, '.subagents', 'lead', 'long-1'), old, old);
  // teammate는 끝내지 않지만 시각을 새로 하지 않는다 (조용히 끝난 teammate가 12시간 소식이 없으면 끝난 것으로 보이게)
  const quiet = new Date(Date.now() - 11 * 3600_000);
  fs.utimesSync(path.join(s.dir, '.subagents', 'lead', 'mate-1'), quiet, quiet);
  stop('task-of-mate', 'long-1');
  assert.deepEqual(runningAgents(s.dir, 'lead').sort(), ['long-1', 'mate-1']);
  assert.equal(Math.round(fs.statSync(path.join(s.dir, '.subagents', 'lead', 'mate-1')).mtimeMs / 1000), Math.round(quiet.getTime() / 1000));
  assert.ok(Date.now() - fs.statSync(path.join(s.dir, '.subagents', 'lead', 'long-1')).mtimeMs < 60_000);
  // 끝났다고 적힌 teammate는 끝낸다
  fs.writeFileSync(path.join(metas, 'agent-mate-1.meta.json'), JSON.stringify({ agentType: 'mate', taskKind: 'in_process_teammate', finished: true }));
  stop('long-1');
  assert.deepEqual(runningAgents(s.dir, 'lead'), ['long-1']);
});

test('세션이 차례를 마칠 때 도구가 알려 준 뒤에서 도는 일 목록에 없는 서브에이전트는 끝난 것으로 적고(끝은 한 번), 끝난 서브에이전트의 명령 훅이 늦게 와도 되살리지 않는다', () => {
  const s = setup([{ id: 'a' }]);
  at(1);
  s.node('a', 'doing', 'lead');
  s.sub.start('ag1');
  s.sub.start('ag2');
  s.hook({ hook_event_name: 'Stop', background_tasks: [{ id: 'ag2', type: 'subagent', status: 'running', description: 'r' }] });
  assert.deepEqual(runningAgents(s.dir, 'lead'), ['ag2']);
  // 목록을 알려 주지 않는 판이면 그대로 둔다
  s.hook({ hook_event_name: 'Stop' });
  assert.deepEqual(runningAgents(s.dir, 'lead'), ['ag2']);
  // 늦게 온 끝은 두 번 적지 않는다
  s.sub.stop('ag1');
  const stops = () => readEvents(s.dir, 'w1').filter(e => e.type === 'agent' && e.what === 'stop').map(e => (e as { agent?: string }).agent);
  assert.deepEqual(stops(), ['ag1']);
  // 멈춘 서브에이전트의 끊긴 명령이 늦게 알려 와도(명령이 끝난 뒤의 훅) 돈다고 다시 적지 않는다
  s.hook({ hook_event_name: 'PostToolUseFailure', tool_name: 'Bash', tool_input: { command: 'x' }, tool_use_id: 'tu9', agent_id: 'ag1', is_interrupt: true }, 'after');
  s.hook({ hook_event_name: 'PostToolBatch', tool_calls: [{ tool_name: 'Bash', tool_input: { command: 'x' }, tool_use_id: 'tu9' }], agent_id: 'ag1' }, 'after');
  assert.deepEqual(runningAgents(s.dir, 'lead'), ['ag2']);
  assert.deepEqual(stops(), ['ag1']);
});

test('뒤에서 도는 서브에이전트가 앞에서 띄운 서브에이전트(중첩)는 차례 끝의 목록에 없어도 부모가 돌고 끝나지 않았으면 돈다', () => {
  const s = setup([{ id: 'main' }, { id: 'x', after: ['main'] }]);
  const talks = fs.mkdtempSync(path.join(os.tmpdir(), 'muwi-transcript-'));
  const transcript = path.join(talks, 'lead.jsonl');
  fs.writeFileSync(transcript, '{}\n');
  const metas = path.join(talks, 'lead', 'subagents');
  fs.mkdirSync(metas, { recursive: true });
  const meta = (agent: string, o: Record<string, unknown>) => fs.writeFileSync(path.join(metas, `agent-${agent}.meta.json`), JSON.stringify({ agentType: 'general-purpose', ...o }));
  const stop = (...listed: string[]) => s.hook({ hook_event_name: 'Stop', transcript_path: transcript, background_tasks: listed.map(id => ({ id, type: 'subagent', status: 'running', description: id })) });
  const stops = () => readEvents(s.dir, 'w1').filter(e => e.type === 'agent' && e.what === 'stop').map(e => (e as { agent?: string }).agent);
  at(1); s.node('main', 'doing', 'lead');
  s.sub.start('agA'); meta('agA', { spawnDepth: 1, requestShape: 'background' });
  stop('agA');
  // A가 점검 서브에이전트 B를 앞에서 띄우고, B가 x를 시작한다. B 안의 C는 B가 앞에서 띄웠다
  s.sub.start('agB'); meta('agB', { parentAgentId: 'agA', spawnDepth: 2, requestShape: 'foreground' });
  s.sub.start('agC'); meta('agC', { parentAgentId: 'agB', spawnDepth: 3, requestShape: 'foreground' });
  // 부모가 목록에 없는 중첩 서브에이전트(부모가 이미 끝났다)는 끝난 것이다
  s.sub.start('agD'); meta('agD', { parentAgentId: 'agGone', spawnDepth: 2 });
  s.sub.runs('agB', 'muwi node x start --sub --work w1');
  assert.ok(markNode(s.dir, 'w1', 'x', 'doing', undefined, 'lead', ENV, { sub: true }));
  at(2); s.hook({ hook_event_name: 'UserPromptSubmit', transcript_path: transcript });
  stop('agA');
  assert.deepEqual(runningAgents(s.dir, 'lead').sort(), ['agA', 'agB', 'agC']);
  assert.deepEqual(stops(), ['agD']);
  assert.deepEqual([s.of('x').agent, s.of('x').subLive, s.of('x').quiet], ['agB', true, undefined]);
  // 끝난 것으로 적힌 서브에이전트(finished)는 부모가 돌아도 끝났다
  meta('agC', { parentAgentId: 'agB', spawnDepth: 3, finished: true });
  at(3); stop('agA');
  assert.deepEqual(runningAgents(s.dir, 'lead').sort(), ['agA', 'agB']);
  // 부모가 끝나면 그 안에서 앞에서 뜬 서브에이전트도 끝났다
  at(4); stop();
  assert.deepEqual(runningAgents(s.dir, 'lead'), []);
  assert.deepEqual(stops().sort(), ['agA', 'agB', 'agC', 'agD']);
});

test('차례 끝의 목록에 있는 서브에이전트는 표시 시각을 새로 한다 (셸·읽기 없이 오래 도는 서브에이전트)', () => {
  const s = setup([{ id: 'main' }]);
  at(1); s.node('main', 'doing', 'lead');
  s.sub.start('agLong');
  const file = path.join(s.dir, '.subagents', 'lead', 'agLong');
  const old = new Date(Date.now() - 11 * 3_600_000);
  fs.utimesSync(file, old, old);
  s.hook({ hook_event_name: 'Stop', background_tasks: [{ id: 'agLong', type: 'subagent', status: 'running', description: 'r' }] });
  assert.ok(Date.now() - fs.statSync(file).mtimeMs < 60_000);
});

test('세션이 시작한 노드를 서브에이전트가 같은 회차로 이어 시작했어도, 그 서브에이전트가 끝난 뒤 세션이 띄운 다른 서브에이전트가 돌면 멈춤이 아니다', () => {
  const s = setup([{ id: 'b' }]);
  at(1); s.node('b', 'doing', 'lead');
  s.sub.start('R1'); s.sub.start('R2');
  s.sub.runs('R1', 'muwi node b start --sub --work w1');
  assert.ok(markNode(s.dir, 'w1', 'b', 'doing', undefined, 'lead', ENV, { sub: true }));
  at(2); s.hook({ hook_event_name: 'Stop' });
  s.sub.stop('R1');
  assert.deepEqual([s.of('b').agent, s.of('b').subLive, s.of('b').quiet], ['R1', true, undefined]);
  s.sub.stop('R2');
  assert.deepEqual([s.of('b').subLive, s.of('b').quiet], [undefined, 'stopped']);
});

test('서브에이전트가 시작했던 노드를 세션이 직접 이어 시작하면 세션의 명령이다 (세션이 그 작업에 붙는다)', () => {
  const s = setup([{ id: 'a' }]);
  writePlan(s.dir, { work: 'w2', createdAt: '', updatedAt: '', nodes: [{ id: 'x', title: 'x', after: [], status: 'todo' }] });
  at(1); s.node('a', 'doing', 'lead');
  s.sub.start('agA');
  s.sub.runs('agA', 'muwi node x start --sub --work w2');
  assert.ok(markNode(s.dir, 'w2', 'x', 'doing', undefined, 'lead', ENV, { sub: true }));
  s.sub.stop('agA');
  assert.equal(readPlan(s.dir, 'w2')!.nodes[0].by?.agent, 'agA');
  // 세션이 이어받는다
  s.hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'muwi node x start --work w2' }, tool_use_id: 'tu-take' }, 'command');
  assert.equal(fromSubagent(s.dir, 'w2', 'x', 'lead'), false);
  // 훅이 적어 두지 않은 명령은 앞 회차를 시작한 쪽을 본다 (서브에이전트가 맡은 노드의 상태를 적는다)
  assert.deepEqual(starting(s.dir, 'lead'), ['w2/x:self']);
  markNode(s.dir, 'w2', 'x', 'doing', undefined, 'lead', ENV);
  assert.equal(readPlan(s.dir, 'w2')!.nodes[0].by?.agent, undefined);
});

test('명령의 끝을 알려 주는 도구에서 세션 자신의 시작은 권한 확인을 오래 기다려도 버리지 않는다 (끝을 알려 주지 않으면 10분)', () => {
  const s = setup([{ id: 'b' }, { id: 'c' }]);
  at(0);
  s.hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'muwi node b start' }, tool_use_id: 'tu-wait' }, 'command');
  addStarting(s.dir, 'lead', [{ work: 'w1', node: 'c' }]);
  s.sub.start('agA');
  s.sub.runs('agA', 'muwi node b start --work w1');
  at(11);
  assert.deepEqual(starting(s.dir, 'lead'), ['w1/b:self', 'w1/b']);
  assert.ok(markNode(s.dir, 'w1', 'b', 'doing', undefined, 'lead', ENV));
  assert.equal(readPlan(s.dir, 'w1')!.nodes.find(n => n.id === 'b')!.by?.agent, undefined);
});

test('TaskStop을 서브에이전트의 이름으로 불렀거나 서브에이전트가 불렀어도 결과의 id로 끝을 적는다', () => {
  const s = setup([{ id: 'a' }]);
  at(1); s.node('a', 'doing', 'lead');
  s.sub.start('a1b2c3'); s.sub.start('agP'); s.sub.start('agK');
  s.hook({ hook_event_name: 'PostToolUse', tool_name: 'TaskStop', tool_input: { task_id: 'reviewer-1' }, tool_response: { task_id: 'a1b2c3', message: 'stopped' } });
  s.hook({ hook_event_name: 'PostToolUse', tool_name: 'TaskStop', tool_input: { task_id: 'agK' }, agent_id: 'agP' });
  assert.deepEqual(runningAgents(s.dir, 'lead'), ['agP']);
});

test('tool.sh claude after: 세션 id에 JSON으로 이스케이프된 글자가 있으면 muwi에 넘긴다 (글자로 읽은 id가 틀릴 수 있다)', SH, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muwi-esc-'));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'muwi-esc-root-'));
  fs.mkdirSync(path.join(root, 'hooks'));
  fs.mkdirSync(path.join(root, 'bin'));
  fs.copyFileSync(path.resolve(import.meta.dirname, '../hooks/tool.sh'), path.join(root, 'hooks', 'tool.sh'));
  const called = path.join(root, 'called');
  fs.writeFileSync(path.join(root, 'bin', 'muwi'), `#!/bin/sh\ncat >/dev/null\necho x >> "${called}"\n`, { mode: 0o755 });
  const passes = (payload: string) => {
    fs.rmSync(called, { force: true });
    spawnSync('sh', [path.join(root, 'hooks', 'tool.sh'), 'claude', 'after'], { input: payload, encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: dir, MUWI_DIR: dir, MUWI_SESSION: '' } });
    return fs.existsSync(called);
  };
  assert.equal(passes('{"session_id":"plain","hook_event_name":"PostToolUseFailure","tool_name":"Bash","tool_use_id":"tu1"}'), false);
  assert.equal(passes('{"session_id":"s\\"q","hook_event_name":"PostToolUseFailure","tool_name":"Bash","tool_use_id":"tu1"}'), true);
});
