// 큰 그래프 아래 타임라인의 자리와 글 (app/muwi/timeline.js). 화면 없이 계산만 본다
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { laneHeight, stackRows, timelineLayout } from '../app/muwi/timeline.js';

const at = (m: number) => `2026-01-01T00:${String(m).padStart(2, '0')}:00.000Z`;
const seg = (node: string, attempt: number, lane: string, kind: string, start: number, end: number | null, extra = {}) =>
  ({ node, title: node.toUpperCase(), attempt, lane, kind, start: at(start), end: end === null ? null : at(end), ...extra });

test('막대: 전체 시간에 대한 자리와 너비, 색, 글. 여러 번 한 노드는 몇 번째인지, 응답 대기는 그렇게 적는다', () => {
  const T = timelineLayout({
    segments: [
      seg('impl', 1, 's1', 'doing', 0, 2, { done: true, note: '구현함' }),
      seg('impl', 2, 's1', 'doing', 4, null),
      seg('ask', 1, 'x1', 'waiting', 2, 3),
      seg('old', 1, 's1', 'doing', 3, 3, { done: true, instant: true, gone: true }),
    ],
    lanes: [{ key: 's1', sub: false, name: '세션' }, { key: 'x1', sub: true, name: '서브 1' }],
    marks: [{ at: at(2), by: 'ai', added: ['ask'], removed: [], changed: [] }],
  }, Date.parse(at(8)));
  assert.equal(T.span, 8 * 60_000);
  const [main, sub] = T.lanes;
  assert.deepEqual(main.bars.map((b: any) => [b.label, b.left, b.width, b.tone, b.thin]), [
    ['IMPL① · 구현함', '0.000%', '25.000%', 'done', false],
    ['IMPL②', '50.000%', '50.000%', 'doing', false],
    ['OLD · 빠짐', '37.500%', '0.000%', 'done', true],
  ]);
  assert.deepEqual(sub.bars.map((b: any) => [b.label, b.tone, b.i]), [['응답 대기 · ASK', 'waiting', 2]]);
  assert.deepEqual(T.marks.map((m: any) => m.left), ['25.000%']);
  assert.equal(T.ticks.length, 4);
});

test('한 줄 안에서 시간이 겹치는 막대는 층을 나눠 쌓는다. 앞 막대가 끝난 첫 층에 놓고, 줄은 층 수만큼 높다', () => {
  // 세션 하나가 a를 사람에게 물어 둔 채 b를 하고, b를 끝낸 뒤 c를 했다. 열린 a의 응답 대기는 지금까지 이어진다
  const T = timelineLayout({
    segments: [
      seg('a', 1, 's1', 'doing', 0, 2),
      seg('a', 1, 's1', 'waiting', 2, null, { note: '어느 쪽으로?' }),
      seg('b', 1, 's1', 'doing', 3, 5, { done: true }),
      seg('c', 1, 's1', 'doing', 5, 6, { done: true }),
      seg('d', 1, 's1', 'doing', 5, 5, { done: true, instant: true }),
    ],
    lanes: [{ key: 's1', sub: false, name: '세션' }, { key: 'x1', sub: true, name: '서브 1' }],
    marks: [],
  }, Date.parse(at(8)));
  const [main, empty] = T.lanes;
  assert.deepEqual(main.bars.map((b: any) => [b.node, b.kind, b.row]), [['a', 'doing', 0], ['a', 'waiting', 0], ['b', 'doing', 1], ['c', 'doing', 1], ['d', 'doing', 2]]);
  assert.deepEqual([main.rows, main.height], [3, laneHeight(3)]);
  assert.deepEqual([empty.rows, empty.height], [1, 32]);
  // 겹치지 않으면 한 층 (끝난 때에 시작하는 막대도 같은 층)
  const flat = stackRows([{ from: 0, to: 2 }, { from: 2, to: 3 }, { from: 5, to: 5 }]);
  assert.deepEqual([flat.bars.map((b: any) => b.row), flat.rows], [[0, 0, 0], 1]);
});

test('시간 축의 오른쪽 끝: 이어지는 구간이 있으면 지금까지(open), 없으면 마지막 기록의 시각', () => {
  const lanes = [{ key: 's1', sub: false, name: '세션' }];
  const going = timelineLayout({ segments: [seg('a', 1, 's1', 'doing', 0, 2), seg('a', 1, 's1', 'waiting', 2, null)], lanes, marks: [] }, Date.parse(at(9)));
  assert.deepEqual(going.end, { at: Date.parse(at(9)), open: true });
  const over = timelineLayout({ segments: [seg('a', 1, 's1', 'doing', 0, 3, { done: true }), seg('b', 1, 's1', 'doing', 3, 5, { cut: 'moved', end: at(5) })], lanes, marks: [] }, Date.parse(at(9)));
  assert.deepEqual(over.end, { at: Date.parse(at(5)), open: false });
});

test('일어난 일이 없으면 null', () => {
  assert.equal(timelineLayout({ segments: [], lanes: [], marks: [] }, 0), null);
  assert.equal(timelineLayout(undefined, 0), null);
});
