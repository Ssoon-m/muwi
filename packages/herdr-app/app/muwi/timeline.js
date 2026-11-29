// 큰 그래프 아래 타임라인: 실제로 일어난 일 (muwi board가 주는 timeline. core의 flow.ts).
// 그래프는 계획 그대로이고, 실제로 일한 순서와 쪽은 여기에 나온다. 여기서는 놓을 자리와 글만 계산한다.

const CIRCLED = ["", "①", "②", "③", "④", "⑤", "⑥", "⑦", "⑧", "⑨", "⑩"];
export const circled = (n) => CIRCLED[n] ?? `(${n})`;

/** 이보다 짧은 막대(전체 시간에 대한 비율)는 얇은 선으로 그린다 */
const THIN = 0.004;

/** 줄의 높이: 막대 한 층(BAR)과 층 사이(STEP). 한 줄은 위아래로 4씩 띄운다 */
export const BAR = 24, STEP = 28;
/** 일한 쪽 한 줄의 높이: 층 수만큼 */
export const laneHeight = (rows) => 8 + Math.max(1, rows) * STEP - (STEP - BAR);

/**
 * 한 줄 안에서 시간이 겹치는 막대를 층으로 나눈다 (시작 순서로, 앞 막대가 이미 끝난 첫 층에 놓는다).
 * 막대마다 row(0부터)를 붙이고 층 수를 준다. 한 쪽이 노드 하나를 기다리면서 다른 노드를 하면 두 막대가 겹친다
 */
export function stackRows(bars) {
  const ends = [];
  const rowOf = new Map();
  for (const x of [...bars].sort((a, b) => a.from - b.from)) {
    let row = ends.findIndex((end) => end <= x.from);
    if (row < 0) row = ends.length;
    ends[row] = Math.max(x.to, x.from);
    rowOf.set(x, row);
  }
  return { bars: bars.map((x) => ({ ...x, row: rowOf.get(x) })), rows: Math.max(1, ends.length) };
}

/**
 * 시간 축에 놓을 막대와 계획이 바뀐 표시. now: 아직 이어지는 구간을 늘릴 지금 (ms). 일어난 일이 없으면 null.
 * left·width는 전체 시간에 대한 백분율 문자열이다.
 * 줄(lanes): rows(층 수), height(줄 높이). 겹치는 막대는 층을 나눠 쌓는다 (stackRows)
 * 막대: tone(그릴 색: done·doing·waiting·blocked), label(막대에 쓸 글), thin(얇은 선으로 그린다), i(구간의 순번), row(층), 그 구간(segment)의 값.
 * 닫힌 세션이나 다른 작업으로 간 세션의 구간(cut)은 core가 끝낸 때까지만 그린다
 */
export function timelineLayout(timeline, now) {
  const segs = (timeline?.segments ?? []).map((x, i) => ({ ...x, i, from: Date.parse(x.start), to: x.end ? Date.parse(x.end) : now }));
  if (!segs.length) return null;
  const marks = (timeline.marks ?? []).map((m) => ({ ...m, from: Date.parse(m.at) }));
  const t0 = Math.min(...segs.map((x) => x.from), ...marks.map((m) => m.from));
  const span = Math.max(1000, ...segs.map((x) => x.to - t0), ...marks.map((m) => m.from - t0));
  const share = (ms) => `${Math.max(0, Math.min(100, (ms / span) * 100)).toFixed(3)}%`;
  // 여러 번 한 노드는 막대마다 몇 번째인지 붙인다
  const several = new Set(segs.filter((x) => x.attempt > 1).map((x) => x.node));
  const bar = (x) => {
    const head = x.kind === "waiting" ? `응답 대기 · ${x.title}` : x.kind === "blocked" ? `막힘 · ${x.title}` : `${x.title}${several.has(x.node) ? circled(x.attempt) : ""}`;
    return {
      ...x,
      left: share(x.from - t0),
      width: share(x.to - x.from),
      thin: Boolean(x.instant) || x.to - x.from < span * THIN,
      tone: x.kind === "doing" ? (x.done ? "done" : "doing") : x.kind,
      label: `${head}${x.gone ? " · 빠짐" : ""}${x.note ? ` · ${x.note}` : ""}`,
    };
  };
  return {
    start: t0,
    span,
    lanes: (timeline.lanes ?? []).map((l) => {
      const { bars, rows } = stackRows(segs.filter((x) => x.lane === l.key).map(bar));
      return { ...l, bars, rows, height: laneHeight(rows) };
    }),
    marks: marks.map((m) => ({ ...m, left: share(m.from - t0) })),
    ticks: [0, 0.25, 0.5, 0.75].map((f) => ({ at: t0 + span * f, left: share(span * f) })),
    // 시간 축의 오른쪽 끝. open: 이어지는 구간이 있어 지금까지 늘어난다 (없으면 마지막 기록의 시각)
    end: { at: t0 + span, open: segs.some((x) => !x.end) },
  };
}
