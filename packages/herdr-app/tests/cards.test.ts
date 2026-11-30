// 카드에 붙는 다시 한 일의 표시 (app/muwi/cards.js). 화면 없이 계산만 본다
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { earlyChip, earlyLine, redoChip, redoLine, skippedEdge, unfinishedBefore } from '../app/muwi/cards.js';

test('회차 칩: 한 번만 한 노드에는 없다. 끝났으면 몇 번 했는지, 하는 중이면 다시 하는 중, 응답 대기·막힘·잠시 멈춤은 몇 회차인지', () => {
  assert.equal(redoChip({ attempts: 1, status: 'done' }), null);
  assert.equal(redoChip({ attempts: 0, status: 'todo' }), null);
  assert.equal(redoChip({ attempts: 2, status: 'done' }), '두 번 함');
  assert.equal(redoChip({ attempts: 5, status: 'done' }), '다섯 번 함');
  assert.equal(redoChip({ attempts: 6, status: 'done' }), '6번 함');
  assert.equal(redoChip({ attempts: 3, status: 'doing' }), '다시 하는 중');
  assert.equal(redoChip({ attempts: 2, status: 'blocked' }), '2회차');
  assert.equal(redoChip({ attempts: 2, status: 'waiting' }), '2회차');
});

test('셋째 줄: 지금 회차가 뒤 노드에서 돌아왔으면 어디서 왜, 아니면 앞 회차의 결과', () => {
  assert.equal(redoLine({ attempts: 1 }), null);
  const back = { redo: [{ attempt: 2, prev: '처음 결과' }, { attempt: 3, from: 'review', fromTitle: '검토', reason: '꼭 고칠 것 2' }] };
  assert.deepEqual(redoLine(back), { text: '↩ 검토에서 돌아옴 · 꼭 고칠 것 2', back: true });
  assert.deepEqual(redoLine({ redo: [{ attempt: 2, from: 'review', fromTitle: '검토' }] }), { text: '↩ 검토에서 돌아옴', back: true });
  assert.deepEqual(redoLine({ redo: [{ attempt: 2, prev: '처음 결과' }] }), { text: '1번째: 처음 결과', back: false });
  assert.deepEqual(redoLine({ redo: [{ attempt: 3 }] }), { text: '2번째: 결과 없음', back: false });
});

test('앞당겨 시작: core가 준 early인 노드만 칩이 붙고, 끝나지 않은 앞 노드에서 들어오는 선만 점선이다', () => {
  const byId = Object.fromEntries([
    { id: 'ci', title: 'CI', after: [], status: 'done' },
    { id: 'rr', title: 'rr', after: ['ci'], status: 'doing' },
    { id: 'tsr', title: 'tsr', after: ['rr'], status: 'doing', early: true },
    { id: 'verify', title: '리뷰', after: ['tsr', 'ci'], status: 'waiting', early: true },
    { id: 'pr', title: 'PR', after: ['verify'], status: 'todo' },
  ].map(n => [n.id, n]));
  assert.equal(earlyChip(byId.tsr), '앞당겨 시작');
  assert.equal(earlyChip(byId.rr), null);
  assert.equal(earlyChip(byId.pr), null);
  assert.deepEqual(unfinishedBefore(byId.verify, byId), ['tsr']);
  assert.deepEqual(unfinishedBefore(byId.rr, byId), []);
  const dashed = [['ci', 'rr'], ['rr', 'tsr'], ['tsr', 'verify'], ['ci', 'verify'], ['verify', 'pr']]
    .filter(([from, to]) => skippedEdge({ from, to }, byId)).map(([from, to]) => `${from}→${to}`);
  // 끝난 ci에서 오는 선, 앞당기지 않은 노드(rr, 아직 시작 전인 pr)로 가는 선은 실선이다
  assert.deepEqual(dashed, ['rr→tsr', 'tsr→verify']);
});

test('앞당겨 시작: 기록 칸의 한 줄은 끝나지 않은 앞 노드를 제목으로 적는다', () => {
  const byId = Object.fromEntries([
    { id: 'rr', title: 'rr', after: [], status: 'doing' },
    { id: 'ci', title: 'ci', after: [], status: 'waiting' },
    { id: 'impl', title: '구현', after: [], status: 'blocked' },
    { id: 'tsr', title: 'tsr', after: ['rr'], status: 'doing', early: true },
    { id: 'both', title: 'both', after: ['rr', 'ci'], status: 'doing', early: true },
    { id: 'check', title: '확인', after: ['impl'], status: 'waiting', early: true },
    { id: 'late', title: 'late', after: ['rr'], status: 'doing' },
  ].map(n => [n.id, n]));
  assert.equal(earlyLine(byId.tsr, byId), '앞 노드 rr이 끝나기 전에 시작했어요');
  assert.equal(earlyLine(byId.both, byId), '앞 노드 rr, ci가 끝나기 전에 시작했어요');
  assert.equal(earlyLine(byId.check, byId), '앞 노드 구현이 끝나기 전에 시작했어요');
  assert.equal(earlyLine(byId.late, byId), null);
});
