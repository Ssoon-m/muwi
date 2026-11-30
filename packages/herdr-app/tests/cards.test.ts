// 카드에 붙는 다시 한 일의 표시 (app/muwi/cards.js). 화면 없이 계산만 본다
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TITLE_MIN, chipWidth, earlyChip, earlyLine, fitChips, redoChip, redoLine, skippedEdge, subjectOf, unfinishedBefore } from '../app/muwi/cards.js';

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

test('앞당겨 시작: 조사는 제목 끝의 괄호·따옴표·마침표를 떼고 받침으로 고른다', () => {
  assert.equal(subjectOf('구현·시험 (그래프 표시 + muwi move + 지침)'), '이');
  assert.equal(subjectOf('PR 올리기 (승인 받고, 머지 없음)'), '이');
  assert.equal(subjectOf('e2e 확인 (rr)'), '이');
  assert.equal(subjectOf('리뷰 (codex)'), '가');
  assert.equal(subjectOf('"검토". '), '가');
  assert.equal(subjectOf('빌드 (ci) '), '가');
  // 읽을 글자가 없으면 둘 다 적는다
  assert.equal(subjectOf('(…)'), '이(가)');
  assert.equal(subjectOf('🚀'), '이(가)');
  const byId = Object.fromEntries([
    { id: 'rr', title: 'e2e 확인 (rr)', after: [], status: 'doing' },
    { id: 'tsr', title: 'tsr', after: ['rr'], status: 'doing', early: true },
  ].map(n => [n.id, n]));
  assert.equal(earlyLine(byId.tsr, byId), '앞 노드 e2e 확인 (rr)이 끝나기 전에 시작했어요');
});

test('앞당겨 시작: 앞 노드가 그래프에 없으면(손으로 고친 계획) 칩만 있고 점선과 기록 칸 줄은 없다', () => {
  const byId = { tsr: { id: 'tsr', title: 'tsr', after: ['ghost'], status: 'doing', early: true } };
  assert.equal(earlyChip(byId.tsr), '앞당겨 시작');
  assert.deepEqual(unfinishedBefore(byId.tsr, byId), []);
  assert.equal(skippedEdge({ from: 'ghost', to: 'tsr' }, byId), false);
  assert.equal(earlyLine(byId.tsr, byId), null);
});

test('제목 줄의 칩: 제목이 TITLE_MIN만큼 보이게 남기고, 들어가지 않는 칩은 중요한 순서 뒤에서부터 "+N" 하나로 합친다', () => {
  const ROW = 224 - 48; // 카드 폭에서 여백·아이콘·간격을 뺀 제목 줄
  const chips = (...texts: string[]) => texts.map(text => ({ text }));
  const texts = (list: any[]) => list.map(c => c.text);
  // 칩 하나, 둘이 들어가면 그대로
  assert.deepEqual(texts(fitChips(chips('앞당겨 시작'), ROW)), ['앞당겨 시작']);
  assert.deepEqual(texts(fitChips(chips('두 번 함', '서브'), ROW)), ['두 번 함', '서브']);
  // 다시 하는 중 + 앞당겨 시작 + 서브: 첫 칩만 두고 나머지를 합친다. 합친 칩은 무엇을 합쳤는지 갖는다
  const crowded = fitChips(chips('다시 하는 중', '앞당겨 시작', '+서브'), ROW);
  assert.deepEqual(texts(crowded), ['다시 하는 중', '+2']);
  assert.deepEqual(crowded[1], { text: '+2', more: true, hidden: ['앞당겨 시작', '+서브'] });
  // 어느 경우든 제목 폭이 TITLE_MIN 넘게 남는다
  for (const list of [crowded, fitChips(chips('앞당겨 시작', '서브 ×3', 'Codex', '추가됨'), ROW)]) {
    const used = list.reduce((sum, c) => sum + chipWidth(c.text) + 5, 0);
    assert.ok(ROW - used >= TITLE_MIN, `${texts(list).join(',')}: ${ROW - used}`);
  }
  // 칩이 없으면 없다
  assert.deepEqual(fitChips([], ROW), []);
});
