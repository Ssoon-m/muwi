import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addedOf, redosOf, timelineOf } from '../src/flow.ts';
import type { Event, NodeStatus, Plan } from '../src/store.ts';
import { buildView, type SessionInfo } from '../src/view.ts';

// 계획: [id, 앞 노드들]. 기록: 한 줄에 1분씩 (줄 순서가 일어난 순서다)
const plan = (nodes: [string, string[]][]): Plan =>
  ({ work: 'w', nodes: nodes.map(([id, after]) => ({ id, title: id.toUpperCase(), after, status: 'todo' })) }) as unknown as Plan;
type Line = [string, NodeStatus, { attempt?: number; note?: string; why?: string; agent?: string; session?: string }?];
const at = (i: number) => new Date(Date.UTC(2026, 10, 26, 0, i)).toISOString();
const node = ([id, status, o = {}]: Line, i: number): Event =>
  ({ at: at(i), session: o.session ?? 's1', type: 'node', node: id, status, ...(o.attempt ? { attempt: o.attempt } : {}), ...(o.note ? { note: o.note } : {}), ...(o.why ? { why: o.why } : {}), ...(o.agent ? { agent: o.agent } : {}) }) as Event;
const events = (lines: (Line | Event)[]): Event[] => lines.map((l, i) => (Array.isArray(l) ? node(l, i) : { ...l, at: at(i) }));
const replan = (o: { added?: string[]; removed?: string[]; first?: boolean; why?: string; gone?: { id: string; title: string }[] }): Event =>
  ({ at: '', session: 's1', type: 'plan', by: 'ai', added: o.added ?? [], removed: o.removed ?? [], changed: [], ...(o.first ? { first: true } : {}), ...(o.why ? { why: o.why } : {}),
    ...(o.gone ? { gone: o.gone.map(g => ({ ...g, after: [], status: 'todo' })) } : {}) }) as Event;

test('타임라인: 작업 중·응답 대기·막힘이 이어진 구간마다 하나. 끝내며 닫힌 구간에는 결과가 붙고, 열린 구간은 end가 null', () => {
  const p = plan([['read', []], ['impl', ['read']]]);
  const t = timelineOf(p, events([
    ['read', 'doing'], ['read', 'done', { note: '요구사항 2건' }],
    ['impl', 'doing', { why: '먼저 해도 된다' }], ['impl', 'waiting', { note: '어느 쪽으로?' }], ['impl', 'doing'],
  ]));
  assert.deepEqual(t.segments.map(s => [s.node, s.kind, s.start, s.end, s.note, s.done, s.why]), [
    ['read', 'doing', at(0), at(1), '요구사항 2건', true, undefined],
    ['impl', 'doing', at(2), at(3), undefined, undefined, '먼저 해도 된다'],
    ['impl', 'waiting', at(3), at(4), '어느 쪽으로?', undefined, undefined],
    ['impl', 'doing', at(4), null, undefined, undefined, undefined],
  ]);
  assert.deepEqual(t.segments.map(s => s.title), ['READ', 'IMPL', 'IMPL', 'IMPL']);
  assert.deepEqual(t.lanes, [{ key: 's1', sub: false, name: '세션' }]);
});

test('타임라인: 서브에이전트가 시작한 구간은 그 서브에이전트의 줄에. 응답 대기는 하던 쪽의 줄에 이어 둔다. 세션은 먼저, 처음 나온 순서로', () => {
  const p = plan([['a', []], ['b', []], ['c', []]]);
  const t = timelineOf(p, events([
    ['a', 'doing', { agent: 'x1' }], ['b', 'doing', { session: 's2' }], ['a', 'waiting', { note: '물어봄' }], ['c', 'doing'], ['a', 'done'],
  ]));
  assert.deepEqual(t.segments.map(s => `${s.node}:${s.kind}@${s.lane}`), ['a:doing@x1', 'b:doing@s2', 'a:waiting@x1', 'c:doing@s1']);
  assert.deepEqual(t.lanes.map(l => [l.key, l.name, l.sub]), [['s2', '세션', false], ['s1', '세션 2', false], ['x1', '서브 1', true]]);
});

test('타임라인: 같은 노드에서 다시 물으면 마지막 질문을 쓴다. 서브에이전트가 시작한 회차의 응답 대기는 잠시 멈췄다가 물어도 그 서브에이전트 줄에', () => {
  const p = plan([['a', []]]);
  const asked = timelineOf(p, events([['a', 'doing'], ['a', 'waiting', { note: 'PR 올릴까요?' }], ['a', 'waiting', { note: 'base는?' }]]));
  assert.deepEqual(asked.segments.map(s => [s.kind, s.note]), [['doing', undefined], ['waiting', 'base는?']]);
  // 서브에이전트 표시(agent)는 시작 줄에만 붙는다: 잠시 멈춘 뒤의 응답 대기도 시작한 서브에이전트의 줄에 둔다
  const sub = timelineOf(p, events([['a', 'doing', { agent: 'x1' }], ['a', 'todo'], ['a', 'waiting', { note: '물어봄' }]]));
  assert.deepEqual(sub.segments.map(s => `${s.kind}@${s.lane}`), ['doing@x1', 'waiting@x1']);
});

test('타임라인: 다른 세션이 이어받으면 구간을 나눈다. 잠시 멈추면 닫는다. 시작 없이 끝을 적으면 길이 없는 구간(instant)', () => {
  const p = plan([['a', []], ['b', []]]);
  const t = timelineOf(p, events([['a', 'doing'], ['a', 'doing', { session: 's2' }], ['a', 'todo'], ['b', 'done', { note: '한꺼번에' }]]));
  assert.deepEqual(t.segments.map(s => [s.node, s.lane, s.start, s.end, s.instant]), [
    ['a', 's1', at(0), at(1), undefined], ['a', 's2', at(1), at(2), undefined], ['b', 's1', at(3), at(3), true],
  ]);
});

test('타임라인: 계획이 바뀐 때(첫 계획 빼고). 빠진 노드의 구간은 그때 닫히고 뺄 때의 제목과 gone이 붙는다', () => {
  const p = plan([['a', []], ['c', ['a']]]);
  const t = timelineOf(p, events([
    replan({ first: true, added: ['a', 'b'] }),
    ['b', 'doing'],
    replan({ added: ['c'], removed: ['b'], why: '필요 없음', gone: [{ id: 'b', title: '뺀 일' }] }),
    ['a', 'doing'],
  ]));
  assert.deepEqual(t.marks, [{ at: at(2), by: 'ai', why: '필요 없음', added: ['c'], removed: ['b'], changed: [] }]);
  assert.deepEqual(t.segments.map(s => [s.node, s.title, s.end, s.gone]), [['b', '뺀 일', at(2), true], ['a', 'A', null, undefined]]);
});

test('타임라인: 응답 대기·막힘 바로 뒤에 끝내면 질문(막힌 이유)은 그대로 두고 결과는 따로(result). 작업 중 구간만 결과가 note이고 done', () => {
  const p = plan([['a', []], ['b', []]]);
  const t = timelineOf(p, events([
    ['a', 'doing'], ['a', 'waiting', { note: '어느 쪽으로?' }], ['a', 'done', { note: '왼쪽으로 함' }],
    ['b', 'doing'], ['b', 'blocked', { note: '권한 없음' }], ['b', 'done'],
  ]));
  assert.deepEqual(t.segments.map(s => [s.node, s.kind, s.end, s.note, s.result, s.done]), [
    ['a', 'doing', at(1), undefined, undefined, undefined],
    ['a', 'waiting', at(2), '어느 쪽으로?', '왼쪽으로 함', undefined],
    ['b', 'doing', at(4), undefined, undefined, undefined],
    ['b', 'blocked', at(5), '권한 없음', undefined, undefined],
  ]);
});

test('타임라인: 열린 구간은 그 세션이 닫혔으면 닫힌 때에, 다른 작업으로 갔으면 이 작업의 마지막 기록에서 끝낸다(cut). 살아 있는 세션의 구간은 열어 둔다', () => {
  const p = plan([['a', []], ['b', []], ['c', []]]);
  const evs = events([
    ['a', 'doing', { session: 's1' }], ['b', 'doing', { session: 's2', agent: 'x1' }], ['c', 'doing', { session: 's3' }],
    ['b', 'waiting', { session: 's2', note: '물어봄' }], ['a', 'todo', { session: 's9' }], ['a', 'doing', { session: 's1' }],
    ['c', 'doing', { session: 's3', why: '다시 봄' }],
  ]);
  const closedAt = Date.parse(at(10));
  const t = timelineOf(p, evs, { closed: new Map([['s2', closedAt]]), moved: new Set(['a']) });
  assert.deepEqual(t.segments.map(s => [s.node, s.kind, s.lane, s.end, s.cut]), [
    ['a', 'doing', 's1', at(4), undefined],
    ['b', 'doing', 'x1', at(3), undefined],
    ['c', 'doing', 's3', null, undefined],
    ['b', 'waiting', 'x1', at(10), 'closed'],
    // a는 다른 작업으로 간 세션(s1)이 하던 노드다: s1이 이 작업에 마지막으로 적은 때(5)에 끝낸다
    ['a', 'doing', 's1', at(5), 'moved'],
  ]);
});

test('타임라인: 다른 작업으로 간 세션의 구간은 그 세션이 이 작업을 떠난 때에 끝낸다. 떠난 뒤에 --work로 정리한 기록까지 늘리지 않는다', () => {
  const p = plan([['a', []], ['b', []], ['c', []]]);
  const evs = events([
    ['a', 'doing', { session: 's1' }], ['b', 'doing', { session: 's2' }],
    { type: 'session', what: 'left', to: 'other', session: 's1' } as Event,
    ['b', 'done', { session: 's2' }], ['c', 'done', { session: 's1', note: '정리' }],
  ]);
  const t = timelineOf(p, evs, { moved: new Set(['a']) });
  assert.deepEqual(t.segments.filter(s => s.node === 'a').map(s => [s.end, s.cut]), [[at(2), 'moved']]);
});

test('타임라인: 끝낸 노드에 끝을 다시 적으면(결과·근거를 고침) 새 구간을 만들지 않고 앞 구간을 고친다', () => {
  const p = plan([['a', []], ['b', []], ['c', []]]);
  const t = timelineOf(p, events([
    ['a', 'doing'], ['a', 'done', { note: '처음 결과' }], ['a', 'done', { note: '고친 결과' }], ['a', 'done', { why: '빠뜨린 근거' }],
    ['b', 'doing'], ['b', 'waiting', { note: '물어봄' }], ['b', 'done', { note: '답대로' }], ['b', 'done', { note: '답대로 고침' }],
    ['c', 'done', { note: '한꺼번에' }], ['c', 'done', { note: '한꺼번에 고침' }],
  ]));
  assert.deepEqual(t.segments.map(s => [s.node, s.kind, s.note, s.result, s.why, s.done]), [
    ['a', 'doing', '고친 결과', undefined, '빠뜨린 근거', true],
    ['b', 'doing', undefined, undefined, undefined, undefined],
    ['b', 'waiting', '물어봄', '답대로 고침', undefined, undefined],
    ['c', 'doing', '한꺼번에 고침', undefined, undefined, true],
  ]);
  // 다시 시작하면 새 구간이다
  const again = timelineOf(p, events([['a', 'doing'], ['a', 'done', { note: '1' }], ['a', 'doing', { attempt: 2 }], ['a', 'done', { attempt: 2, note: '2' }]]));
  assert.deepEqual(again.segments.map(s => [s.attempt, s.note]), [[1, '1'], [2, '2']]);
});

test('타임라인: buildView는 닫힌 세션과 다른 작업으로 간 세션의 열린 구간을 끝낸다', () => {
  const p = plan([['a', []], ['b', []]]);
  p.nodes[0].status = 'doing';
  p.nodes[1].status = 'waiting';
  const evs = events([['a', 'doing', { session: 's1' }], ['b', 'doing', { session: 's2' }], ['b', 'waiting', { session: 's2', note: '물어봄' }]]);
  const info = (work: string) => ({ label: '', tool: 'claude', work }) as SessionInfo;
  const v = buildView(p, evs, { s1: info('other'), s2: info('w') }, Date.parse(at(30)), new Map([['s2', Date.parse(at(20))]]));
  assert.deepEqual(v.timeline.segments.map(s => [s.node, s.kind, s.end, s.cut]), [
    ['a', 'doing', at(0), 'moved'], ['b', 'doing', at(2), undefined], ['b', 'waiting', at(20), 'closed'],
  ]);
});

test('다시 한 회차: 계획상 뒤 노드를 끝내자마자 다시 시작했으면 그 노드에서 돌아왔다. 근거가 없으면 돌아온 노드의 결과', () => {
  const p = plan([['impl', []], ['review', ['impl']], ['pr', ['review']]]);
  const r = redosOf(p, events([
    ['impl', 'doing'], ['impl', 'done', { note: '구현함' }],
    ['review', 'doing'], ['review', 'done', { note: '꼭 고칠 것 2' }],
    ['impl', 'doing', { attempt: 2 }], ['impl', 'done', { attempt: 2, note: '고침' }],
    ['review', 'doing', { attempt: 2, why: '고친 것만 다시 본다' }], ['review', 'done', { attempt: 2 }],
    ['impl', 'doing', { attempt: 3, why: 'CI가 깨졌다' }],
  ]));
  assert.deepEqual(r.get('impl'), [
    { attempt: 2, from: 'review', fromTitle: 'REVIEW', reason: '꼭 고칠 것 2' },
    { attempt: 3, from: 'review', fromTitle: 'REVIEW', reason: 'CI가 깨졌다' },
  ]);
  // review는 앞 노드(impl)를 끝낸 뒤 다시 했다: 돌아온 게 아니라 앞 회차의 결과를 보여 준다
  assert.deepEqual(r.get('review'), [{ attempt: 2, prev: '꼭 고칠 것 2' }]);
  assert.equal(r.has('pr'), false);
});

test('다시 한 회차: 바로 다시 했거나 계획상 뒤가 아닌 노드 다음에 했으면 앞 회차의 결과. 막혀 끝났으면 막힌 이유', () => {
  const p = plan([['a', []], ['b', []]]);
  const r = redosOf(p, events([['a', 'doing'], ['a', 'blocked', { note: '권한 없음' }], ['b', 'doing'], ['b', 'done'], ['a', 'doing', { attempt: 2 }]]));
  assert.deepEqual(r.get('a'), [{ attempt: 2, prev: '권한 없음' }]);
});

test('다시 한 회차: 다시 시작하기 바로 전의 노드 기록만 본다. 그것이 계획상 뒤 노드의 끝·막힘·응답 대기면 거기서 돌아왔다', () => {
  // a 뒤에 b와 c. b는 끝났지만 a로 돌아온 까닭은 바로 전에 막힌 c다
  const p = plan([['a', []], ['b', ['a']], ['c', ['a']]]);
  const r = redosOf(p, events([
    ['a', 'doing'], ['a', 'done'], ['b', 'doing'], ['b', 'done', { note: 'docs' }], ['c', 'doing'], ['c', 'blocked', { note: 'a is wrong' }],
    ['a', 'doing', { attempt: 2 }],
  ]));
  assert.deepEqual(r.get('a'), [{ attempt: 2, from: 'c', fromTitle: 'C', reason: 'a is wrong' }]);
  // 바로 전 기록이 뒤 노드의 시작이면 돌아온 것이 아니다 (앞서 끝낸 뒤 노드를 탓하지 않는다)
  const q = redosOf(p, events([
    ['a', 'doing'], ['a', 'done', { note: '처음 것' }], ['b', 'doing'], ['b', 'done'], ['c', 'doing'], ['a', 'doing', { attempt: 2 }],
  ]));
  assert.deepEqual(q.get('a'), [{ attempt: 2, prev: '처음 것' }]);
  // 응답 대기에서 돌아와도 그 노드에서 돌아온 것이다
  const w = redosOf(p, events([['a', 'doing'], ['a', 'done'], ['b', 'doing'], ['b', 'waiting', { note: 'a를 다시 할까요?' }], ['a', 'doing', { attempt: 2 }]]));
  assert.deepEqual(w.get('a'), [{ attempt: 2, from: 'b', fromTitle: 'B', reason: 'a를 다시 할까요?' }]);
});

test('다시 한 회차: 이미 돌아온 까닭을 다음 회차에 다시 탓하지 않는다. 바로 전 기록이 이 노드의 것이면 앞 회차의 결과', () => {
  const p = plan([['impl', []], ['review', ['impl']]]);
  const r = redosOf(p, events([
    ['impl', 'doing'], ['impl', 'done', { note: 'i1' }], ['review', 'doing'], ['review', 'blocked', { note: 'bug' }],
    ['impl', 'doing', { attempt: 2 }], ['impl', 'done', { attempt: 2, note: 'i2' }], ['impl', 'doing', { attempt: 3 }],
  ]));
  assert.deepEqual(r.get('impl'), [{ attempt: 2, from: 'review', fromTitle: 'REVIEW', reason: 'bug' }, { attempt: 3, prev: 'i2' }]);
});

test('나중에 넣은 노드: 첫 계획 뒤에 생겨 지금도 계획에 있는 노드', () => {
  const p = plan([['a', []], ['c', ['a']]]);
  const added = addedOf(p, events([replan({ first: true, added: ['a'] }), replan({ added: ['b', 'c'] }), replan({ removed: ['b'] })]));
  assert.deepEqual([...added], ['c']);
});
