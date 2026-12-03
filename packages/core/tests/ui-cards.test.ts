// 카드에 붙는 다시 한 일의 표시 (core/ui/cards.js. Herdr와 Orca의 그래프 칸이 함께 쓴다). 화면 없이 계산만 본다
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TITLE_MIN, chipWidth, earlyChip, earlyLine, fitChips, redoChip, redoLine, skippedEdge, titleRoom, unfinishedBefore } from '../ui/cards.js';

test('회차 칩: 한 번만 한 노드에는 없다. 끝났으면 몇 번 했는지, 하는 중이면 다시 하는 중, 응답 대기·막힘·잠시 멈춤은 몇 회차인지', () => {
  assert.equal(redoChip({ attempts: 1, status: 'done' }), null);
  assert.equal(redoChip({ attempts: 0, status: 'todo' }), null);
  assert.equal(redoChip({ attempts: 2, status: 'done' }), '2 attempts');
  assert.equal(redoChip({ attempts: 5, status: 'done' }), '5 attempts');
  assert.equal(redoChip({ attempts: 6, status: 'done' }), '6 attempts');
  assert.equal(redoChip({ attempts: 3, status: 'doing' }), 'Redoing');
  assert.equal(redoChip({ attempts: 2, status: 'blocked' }), 'Attempt 2');
  assert.equal(redoChip({ attempts: 2, status: 'waiting' }), 'Attempt 2');
});

test('셋째 줄: 지금 회차가 뒤 노드에서 돌아왔으면 어디서 왜, 아니면 앞 회차의 결과', () => {
  assert.equal(redoLine({ attempts: 1 }), null);
  const back = { redo: [{ attempt: 2, prev: '처음 결과' }, { attempt: 3, from: 'review', fromTitle: '검토', reason: '꼭 고칠 것 2' }] };
  assert.deepEqual(redoLine(back), { text: '↩ Back from 검토 · 꼭 고칠 것 2', back: true });
  assert.deepEqual(redoLine({ redo: [{ attempt: 2, from: 'review', fromTitle: '검토' }] }), { text: '↩ Back from 검토', back: true });
  assert.deepEqual(redoLine({ redo: [{ attempt: 2, prev: '처음 결과' }] }), { text: 'Attempt 1: 처음 결과', back: false });
  assert.deepEqual(redoLine({ redo: [{ attempt: 3 }] }), { text: 'Attempt 2: no result', back: false });
});

test('앞당겨 시작: core가 준 early인 노드만 칩이 붙고, 끝나지 않은 앞 노드에서 들어오는 선만 점선이다', () => {
  const byId = Object.fromEntries([
    { id: 'ci', title: 'CI', after: [], status: 'done' },
    { id: 'rr', title: 'rr', after: ['ci'], status: 'doing' },
    { id: 'tsr', title: 'tsr', after: ['rr'], status: 'doing', early: true },
    { id: 'verify', title: '리뷰', after: ['tsr', 'ci'], status: 'waiting', early: true },
    { id: 'pr', title: 'PR', after: ['verify'], status: 'todo' },
  ].map(n => [n.id, n]));
  assert.equal(earlyChip(byId.tsr), 'Early');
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
  assert.equal(earlyLine(byId.tsr, byId), 'Started before the previous node finished: rr');
  assert.equal(earlyLine(byId.both, byId), 'Started before the previous nodes finished: rr, ci');
  assert.equal(earlyLine(byId.check, byId), 'Started before the previous node finished: 구현');
  assert.equal(earlyLine(byId.late, byId), null);
});

test('앞당겨 시작: 앞 노드가 그래프에 없으면(손으로 고친 계획) 칩만 있고 점선과 기록 칸 줄은 없다', () => {
  const byId = { tsr: { id: 'tsr', title: 'tsr', after: ['ghost'], status: 'doing', early: true } };
  assert.equal(earlyChip(byId.tsr), 'Early');
  assert.deepEqual(unfinishedBefore(byId.tsr, byId), []);
  assert.equal(skippedEdge({ from: 'ghost', to: 'tsr' }, byId), false);
  assert.equal(earlyLine(byId.tsr, byId), null);
});

test('제목 줄의 칩: 제목 자리를 남기고(제목이 짧으면 제목 길이만큼), 들어가지 않는 칩은 중요한 순서 뒤에서부터 "+N" 하나로 합친다', () => {
  const ROW = 224 - 48; // 카드 폭에서 여백·아이콘·간격을 뺀 제목 줄
  const LONG = '리뷰 반영해서 다시 확인하기';
  const redo = { text: 'Redoing', tone: 'accent', faint: false };
  const early = { text: 'Early', tone: 'accent', faint: false };
  const sub = { text: '+Sub', tone: 'muted', faint: false };
  const planned = { text: 'Sub', tone: 'muted', faint: true };
  const added = { text: 'Added', tone: 'accent', faint: true };
  const texts = (list: any[]) => list.map(c => c.text);
  // 칩 하나, 둘이 들어가면 그대로
  assert.deepEqual(texts(fitChips([early], ROW, LONG)), ['Early']);
  // 제목이 길어도 앞당겨 시작과 칩 하나는 같이 들어간다 (+N에 묻히지 않게)
  assert.deepEqual(texts(fitChips([early, sub], ROW, LONG)), ['Early', '+Sub']);
  assert.deepEqual(texts(fitChips([{ text: '2 attempts' }, planned], ROW, LONG)), ['2 attempts', 'Sub']);
  // 제목이 길면 다시 하는 중만 두고 나머지를 합친다. "+N"은 합친 칩 중 가장 앞의 흐리지 않은 칩(앞당겨 시작)의 색이다
  const crowded = fitChips([redo, early, sub], ROW, LONG);
  assert.deepEqual(crowded, [redo, { text: '+2', more: true, hidden: ['Early', '+Sub'], tone: 'accent', faint: false }]);
  // 합친 칩이 모두 흐리면 "+N"도 흐리다 (색은 그리는 쪽이 고른다)
  const codex = { text: 'Codex', tone: 'accent', faint: true };
  assert.deepEqual(fitChips([redo, planned, added, codex], ROW, LONG).at(-1), { text: '+3', more: true, hidden: ['Sub', 'Added', 'Codex'], faint: true });
  // 제목이 짧으면(tsr) 그만큼 칩 자리가 늘어 다시 하는 중과 앞당겨 시작이 같이 나온다
  assert.ok(titleRoom('tsr') < TITLE_MIN);
  assert.deepEqual(texts(fitChips([redo, early], ROW, 'tsr')), ['Redoing', 'Early']);
  // 제목이 길어도 다시 하는 중과 앞당겨 시작(Early)은 같이 들어간다
  assert.deepEqual(texts(fitChips([redo, early], ROW, LONG)), ['Redoing', 'Early']);
  // 제목을 주지 않으면 TITLE_MIN만큼 남긴다
  assert.deepEqual(texts(fitChips([redo, early, sub], ROW)), ['Redoing', '+2']);
  // 어느 경우든 제목 자리(titleRoom) 넘게 남는다
  for (const [list, title] of [[[redo, early, sub], LONG], [[early, { text: 'Sub ×3' }, { text: 'Codex' }, added], LONG], [[redo, early, sub], 'tsr'], [[redo, early, sub], '구현']] as const) {
    const shown = fitChips([...list], ROW, title);
    const used = shown.reduce((sum, c) => sum + chipWidth(c.text) + 5, 0);
    assert.ok(ROW - used >= titleRoom(title), `${texts(shown).join(',')}: ${ROW - used}`);
  }
  // 칩이 없으면 없다
  assert.deepEqual(fitChips([], ROW, LONG), []);
});
