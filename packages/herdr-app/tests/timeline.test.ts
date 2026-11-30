// 큰 그래프 아래 타임라인의 자리와 글 (app/muwi/timeline.js). 화면 없이 계산만 본다
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { groupMarks, laneHeight, markAt, markText, markWidth, MIN_BAR, stackRows, timelineLayout } from '../app/muwi/timeline.js';

const at = (m: number) => `2026-01-01T00:${String(m).padStart(2, '0')}:00.000Z`;
const seg = (node: string, attempt: number, lane: string, kind: string, start: number, end: number | null, extra = {}) =>
  ({ node, title: node.toUpperCase(), attempt, lane, kind, start: at(start), end: end === null ? null : at(end), ...extra });

test('막대: 전체 시간에 대한 자리와 너비, 색, 글. 여러 번 한 노드는 몇 번째인지, 응답 대기는 그렇게 적는다. 짧은 막대는 글 없이 작게', () => {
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
  assert.deepEqual(main.bars.map((b: any) => [b.label, b.left, b.width, b.tone, b.small]), [
    ['IMPL① · 구현함', '0.000%', '25.000%', 'done', false],
    ['IMPL②', '50.000%', '50.000%', 'doing', false],
    ['OLD · 빠짐', '37.500%', '0.000%', 'done', true],
  ]);
  assert.deepEqual(sub.bars.map((b: any) => [b.label, b.tone, b.i]), [['응답 대기 · ASK', 'waiting', 2]]);
  assert.deepEqual(T.marks.map((g: any) => [g.left, g.text, g.items.map((m: any) => m.left)]), [['25.000%', '◆ +1', ['25.000%']]]);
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

test('계획이 바뀐 표시: 화면에서 겹칠 만큼 가까우면 하나로 합치고 수를 더한다. 세로선은 저마다의 시각에 긋는다', () => {
  const mark = (f: number, added: string[], removed: string[] = [], changed: string[] = []) =>
    ({ f, from: f * 1000, left: `${(f * 100).toFixed(3)}%`, added, removed, changed });
  const w = markWidth([mark(0, ['a'])]);
  assert.equal(w, 12 + 4 * 6.5);
  // 600px에서 0.5와 0.52는 12px 떨어져 겹친다 → 합친다. 0.8은 따로
  const G = groupMarks([mark(0.8, ['c']), mark(0.5, ['a']), mark(0.52, ['b'], ['x'])], 600);
  assert.deepEqual(G.map((g: any) => [g.left, g.text, g.items.map((m: any) => m.left)]), [
    ['50.000%', '◆ +2 −1', ['50.000%', '52.000%']],
    ['80.000%', '◆ +1', ['80.000%']],
  ]);
  // 표시 너비와 틈(4)만큼 떨어지면 합치지 않는다
  const apart = groupMarks([mark(0, ['a']), mark((w + 4) / 600, ['b'])], 600);
  assert.equal(apart.length, 2);
  // 노드 수가 바뀌지 않은 변경은 ◆만
  assert.equal(markText([mark(0.1, [], [], ['impl'])]), '◆');
});

test('계획이 바뀐 표시: 오른쪽 끝을 넘으면 안으로 들이고, 그래서 앞 표시와 겹치면 합친다', () => {
  const mark = (f: number) => ({ f, from: f * 1000, left: `${(f * 100).toFixed(3)}%`, added: ['n'], removed: [], changed: [] });
  const w = markWidth([mark(0)]);
  const [end] = groupMarks([mark(1)], 600);
  assert.equal(end.left, `${(((600 - w) / 600) * 100).toFixed(3)}%`);
  // 끝 표시를 안으로 들이면(600-w) 0.9(540px)의 표시와 겹친다 → 합친다. 합친 표시는 앞 표시의 자리에 그대로 들어간다
  const G = groupMarks([mark(0.9), mark(1)], 600);
  assert.deepEqual(G.map((g: any) => [g.left, g.text, g.items.length]), [['90.000%', '◆ +2', 2]]);
  // 합쳐서 글이 길어져 끝을 넘으면 그만큼 안으로 들인다
  const many = Array.from({ length: 10 }, () => mark(1));
  const [wide] = groupMarks([mark(0.99), ...many], 600);
  assert.equal(wide.text, '◆ +11');
  assert.equal(wide.left, `${(((600 - markWidth(wide.items)) / 600) * 100).toFixed(3)}%`);
});

test('계획이 바뀐 표시: 앞 표시들과 줄줄이 겹치면 한 번에 합친다 (끝에서 안으로 들인 표시가 앞 표시를 다시 덮을 때)', () => {
  const mark = (x: number) => ({ f: x / 600, from: x, at: `t${x}`, left: '', added: ['n'], removed: [], changed: [] });
  // 520 / 562에 9개 / 600(끝 → 안으로) — 끝 표시가 들어오며 562의 표시가 넓어져 다시 안으로 들고, 520과 겹친다
  const G = groupMarks([mark(520), ...Array.from({ length: 9 }, () => mark(562)), mark(600)], 600);
  assert.deepEqual(G.map((g: any) => [g.text, g.left]), [['◆ +11', `${((520 / 600) * 100).toFixed(3)}%`]]);
});

test('timelineLayout은 시간 축의 너비로 ◆를 합친다. 모르면(null) 어림하고, 0 이하면 1px로 본다', () => {
  const lanes = [{ key: 's1', sub: false, name: '세션' }];
  const segments = [seg('a', 1, 's1', 'doing', 0, 50, { done: true })];
  const marks = [{ at: at(30), by: 'ai', added: ['b'], removed: [], changed: [] }, { at: at(31), by: 'ai', added: ['c'], removed: [], changed: [] }];
  // 50분 중 1분 차이: 4000px에서는 80px 떨어져 따로, 600px(어림)에서는 12px, 300px에서는 6px라 겹쳐 하나
  assert.equal(timelineLayout({ segments, lanes, marks }, 0, 4000).marks.length, 2);
  assert.equal(timelineLayout({ segments, lanes, marks }, 0, null).marks.length, 1);
  assert.equal(timelineLayout({ segments, lanes, marks }, 0, 300).marks.length, 1);
  for (const w of [0, -40]) {
    const T = timelineLayout({ segments, lanes, marks }, 0, w);
    assert.deepEqual(T.marks.map((g: any) => [g.text, g.left]), [['◆ +2', '0.000%']]);
  }
});

test('짧은 막대: 글을 담지 못할 만큼 좁으면(시작과 끝을 한꺼번에 적지 않았어도) 작은 막대. 화면에서 겹치면 층을 나누고, 오른쪽 끝을 넘지 않는다', () => {
  const lanes = [{ key: 's1', sub: false, name: '세션' }];
  const T = timelineLayout({
    segments: [
      seg('long', 1, 's1', 'doing', 0, 10, { done: true }),
      seg('short', 1, 's1', 'doing', 10, 11, { done: true }),
      // 몇 초 차이로 한꺼번에 적은 두 노드: 시간은 겹치지 않지만 화면에서는 가장 작은 너비만큼 겹친다
      { ...seg('x', 1, 's1', 'doing', 30, 30, { done: true, instant: true }), start: '2026-01-01T00:30:00.000Z', end: '2026-01-01T00:30:00.000Z' },
      { ...seg('y', 1, 's1', 'doing', 30, 30, { done: true, instant: true }), start: '2026-01-01T00:30:05.000Z', end: '2026-01-01T00:30:05.000Z' },
      // 마지막 기록: 한꺼번에 적은 노드가 시간 축의 끝에 놓인다
      seg('last', 1, 's1', 'doing', 50, 50, { done: true, instant: true }),
    ],
    lanes,
    marks: [],
  }, 0, 500);
  const by = Object.fromEntries(T.lanes[0].bars.map((b: any) => [b.node, b]));
  // 50분에 500px: 10분은 100px(글), 1분은 10px(작은 막대)
  assert.deepEqual([by.long.small, by.short.small], [false, true]);
  assert.deepEqual([by.x.row, by.y.row], [0, 1]);
  assert.equal(by.last.left, `${(((500 - MIN_BAR) / 500) * 100).toFixed(3)}%`);
});

test('마우스를 올린 표시는 그 변경의 시각으로 찾는다. 가까운 표시와 합쳐져도 따라가고, 없으면 null', () => {
  const mark = (x: number, at: string) => ({ f: x / 600, from: x, at, left: '', added: ['n'], removed: [], changed: [] });
  const apart = groupMarks([mark(100, 'a'), mark(300, 'b')], 600);
  assert.equal(markAt(apart, 'b'), apart[1]);
  // 너비가 줄어 두 표시가 합쳐졌다: b에 올려 둔 마우스는 합친 표시를 가리킨다
  const merged = groupMarks([mark(100, 'a'), mark(300, 'b')].map((m) => ({ ...m, f: m.f / 10 })), 600);
  assert.equal(merged.length, 1);
  assert.equal(markAt(merged, 'b'), merged[0]);
  assert.equal(markAt(merged, 'gone'), null);
});
