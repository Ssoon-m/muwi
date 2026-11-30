import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addNode, carryStatus, diffPlan, moveNode, parsePlan, removeNode } from '../src/plan.ts';
import type { Plan } from '../src/store.ts';

const plan = (nodes: Plan['nodes']): Plan => ({ work: 'w', createdAt: '', updatedAt: '', nodes });

test('계획: 올바른 모양이면 받아들이고 after를 목록으로 맞춘다', () => {
  const { plan: p, problems } = parsePlan({ title: ' 제목 ', nodes: [{ id: 'a', title: 'A' }, { id: 'b', title: 'B', after: 'a' }] });
  assert.deepEqual(problems, []);
  assert.equal(p!.title, '제목');
  assert.deepEqual(p!.nodes, [{ id: 'a', title: 'A', after: [] }, { id: 'b', title: 'B', after: ['a'] }]);
});

test('계획: 모양이 틀리면 무엇이 틀렸는지 알려 준다', () => {
  const problems = (raw: unknown) => parsePlan(raw).problems.join('\n');
  assert.match(problems(null), /JSON/);
  assert.match(problems({ nodes: [] }), /비어/);
  assert.match(problems({ nodes: [{ id: 'a', title: 'A' }, { id: 'a', title: 'B' }] }), /겹쳐/);
  assert.match(problems({ nodes: [{ id: 'a', title: '' }] }), /title/);
  assert.match(problems({ nodes: [{ id: 'a b', title: 'A' }] }), /id는/);
  assert.match(problems({ nodes: [{ id: 'a', title: 'A', after: ['x'] }] }), /없는 노드/);
  assert.match(problems({ nodes: [{ id: 'a', title: 'A', after: ['a'] }] }), /자기 자신/);
});

test('계획: 돌고 도는 선은 받지 않는다 (다시 하는 일은 회차로 적는다)', () => {
  const { plan: p, problems } = parsePlan({ nodes: [{ id: 'a', title: 'A', after: ['c'] }, { id: 'b', title: 'B', after: ['a'] }, { id: 'c', title: 'C', after: ['b'] }] });
  assert.equal(p, undefined);
  assert.match(problems[0], /돌고 돌아요/);
});

test('계획 비교: 생긴 노드, 없어진 노드, 제목이나 순서가 바뀐 노드를 찾는다', () => {
  const old = plan([
    { id: 'a', title: 'A', after: [], status: 'done' },
    { id: 'b', title: 'B', after: ['a'], status: 'doing' },
    { id: 'c', title: 'C', after: ['b'], status: 'todo' },
  ]);
  const next = [
    { id: 'a', title: 'A', after: [] },
    { id: 'b', title: 'B 고침', after: ['a'] },
    { id: 'd', title: 'D', after: ['b'] },
  ];
  assert.deepEqual(diffPlan(old.nodes, next), { added: ['d'], removed: ['c'], changed: ['b'] });
  // 같은 id면 하던 상태를 잇고, 새 노드는 아직
  assert.deepEqual(carryStatus(old.nodes, next).map(n => n.status), ['done', 'doing', 'todo']);
});

test('노드 끼워 넣기: before를 주면 그 사이에 들어가고 목록에서도 그 자리에 온다', () => {
  const old = plan([
    { id: 'impl', title: '구현', after: [], status: 'done' },
    { id: 'check', title: '확인', after: ['impl'], status: 'todo' },
    { id: 'pr', title: 'PR', after: ['check'], status: 'todo' },
  ]);
  const next = addNode(old, { id: 'lint', title: 'lint', after: ['impl'] }, 'check');
  assert.deepEqual(next.nodes.map(n => n.id), ['impl', 'lint', 'check', 'pr']);
  assert.deepEqual(next.nodes.find(n => n.id === 'check')!.after, ['lint']);
  assert.deepEqual(parsePlan(next).problems, []);
  // before가 없으면 after 노드 바로 뒤에 온다
  assert.deepEqual(addNode(old, { id: 'docs', title: '문서', after: ['impl'] }).nodes.map(n => n.id), ['impl', 'docs', 'check', 'pr']);
});

test('노드 빼기: 다음 노드는 빠진 노드의 앞 노드로 잇는다', () => {
  const old = plan([
    { id: 'impl', title: '구현', after: [], status: 'done' },
    { id: 'check', title: '확인', after: ['impl'], status: 'todo' },
    { id: 'pr', title: 'PR', after: ['check'], status: 'todo' },
  ]);
  const next = removeNode(old, 'check');
  assert.deepEqual(next.nodes, [{ id: 'impl', title: '구현', after: [] }, { id: 'pr', title: 'PR', after: ['impl'] }]);
});

test('노드 옮기기: 앞 노드를 바꾸고, 빠지는 앞 노드는 바로 뒤 노드들에 더해 순서를 지킨다', () => {
  const old = plan([
    { id: 'ci', title: 'CI', after: [], status: 'done' },
    { id: 'rr', title: 'RR', after: ['ci'], status: 'doing' },
    { id: 'tsr', title: 'TSR', after: ['rr'], status: 'doing', attempt: 2 },
    { id: 'verify', title: '리뷰', after: ['tsr'], status: 'doing' },
  ]);
  // ci → rr → tsr → verify에서 tsr을 ci 뒤로: ci → rr, tsr (나란히) → verify
  const next = moveNode(old, 'tsr', ['ci']);
  assert.deepEqual(next.nodes.map(n => `${n.id}←${n.after.join(',')}`), ['ci←', 'rr←ci', 'tsr←ci', 'verify←rr,tsr']);
  assert.deepEqual(parsePlan(next).problems, []);
  // 상태·회차는 그대로 잇는다
  assert.deepEqual(carryStatus(old.nodes, next.nodes).map(n => `${n.id}:${n.status}:${n.attempt ?? ''}`), ['ci:done:', 'rr:doing:', 'tsr:doing:2', 'verify:doing:']);
  // 뒤 노드가 바뀐 계획에서 이미 다른 길로 빠진 앞 노드 뒤에 있으면 더하지 않는다: tsr을 rr 뒤의 lint 뒤로 옮기면 verify는 tsr을 거쳐 rr 뒤에 있다
  const lint = plan([...old.nodes, { id: 'lint', title: 'lint', after: ['rr'], status: 'todo' }]);
  assert.deepEqual(moveNode(lint, 'tsr', ['lint']).nodes.find(n => n.id === 'verify')!.after, ['tsr']);
  // 빠지는 앞 노드가 없으면(앞 노드를 더하기만) 뒤 노드는 그대로다
  assert.deepEqual(moveNode(old, 'verify', ['tsr', 'rr']).nodes.find(n => n.id === 'verify')!.after, ['tsr', 'rr']);
});

test('노드 옮기기: 목록의 자리를 흐름대로 맞추고, 순환은 parsePlan이 막는다', () => {
  const old = plan([
    { id: 'a', title: 'A', after: [], status: 'done' },
    { id: 'b', title: 'B', after: ['a'], status: 'todo' },
    { id: 'c', title: 'C', after: ['a'], status: 'todo' },
    { id: 'd', title: 'D', after: ['c'], status: 'todo' },
  ]);
  // b를 d 뒤로 옮기면 목록에서도 d 뒤에 온다 (앞 노드가 늘 먼저)
  assert.deepEqual(moveNode(old, 'b', ['d']).nodes.map(n => n.id), ['a', 'c', 'd', 'b']);
  // 이미 흐름대로면 목록은 그대로다
  assert.deepEqual(moveNode(old, 'd', ['a']).nodes.map(n => n.id), ['a', 'b', 'c', 'd']);
  // 뒤 노드 뒤로 옮기면 선이 돌고 돈다
  assert.match(parsePlan(moveNode(old, 'c', ['d'])).problems[0], /돌고 돌아요/);
});

test('노드 옮기기: 뒤 노드가 서로 앞뒤면 앞의 것에만 선을 더한다 (목록이 흐름과 다르게 적혀 있어도 같다)', () => {
  const nodes: Plan['nodes'] = [
    { id: 'x', title: 'X', after: [], status: 'done' },
    { id: 'b', title: 'B', after: [], status: 'done' },
    { id: 'c', title: 'C', after: ['b'], status: 'todo' },
    { id: 'd', title: 'D', after: ['c'], status: 'todo' },
    { id: 'e', title: 'E', after: ['c', 'd'], status: 'todo' },
  ];
  const shapeOf = (p: ReturnType<typeof moveNode>) => Object.fromEntries(p.nodes.map(n => [n.id, n.after.join(',')]));
  // c를 x 뒤로 옮기면 c에서 빠진 b는 d에만 더한다. e는 d를 거쳐 b 뒤에 있다
  const flow = moveNode(plan(nodes), 'c', ['x']);
  assert.deepEqual(shapeOf(flow), { x: '', b: '', c: 'x', d: 'b,c', e: 'c,d' });
  // e를 d보다 먼저 적은 목록도 같은 선이 되고, 목록 순서는 그대로다
  const shuffled = [nodes[0], nodes[1], nodes[2], nodes[4], nodes[3]];
  const moved = moveNode(plan(shuffled), 'c', ['x']);
  assert.deepEqual(shapeOf(moved), shapeOf(flow));
  assert.deepEqual(moved.nodes.map(n => n.id), ['x', 'b', 'c', 'e', 'd']);
});

test('노드 옮기기: 앞 노드가 그대로면 계획을 그대로 돌려주고, 흐름과 다르게 적힌 목록의 순서는 바꾸지 않는다', () => {
  const nodes: Plan['nodes'] = [
    { id: 'b', title: 'B', after: ['a'], status: 'todo' },
    { id: 'a', title: 'A', after: [], status: 'done' },
    { id: 'c', title: 'C', after: ['b'], status: 'todo' },
    { id: 'z', title: 'Z', after: ['a'], status: 'todo' },
  ];
  assert.deepEqual(moveNode(plan(nodes), 'b', ['a']).nodes.map(n => n.id), ['b', 'a', 'c', 'z']);
  // 실제로 옮겨도 흐름과 다르게 적힌 목록은 순서를 그대로 둔다 (옮긴 노드와 상관없는 순서까지 바꾸지 않는다)
  const moved = moveNode(plan(nodes), 'c', ['z']);
  assert.deepEqual(moved.nodes.map(n => `${n.id}←${n.after.join(',')}`), ['b←a', 'a←', 'c←z', 'z←a']);
});
