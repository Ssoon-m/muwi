// 큰 그래프 아래 타임라인: 실제로 일어난 일 (muwi board가 주는 timeline. core의 flow.ts).
// 그래프는 계획 그대로이고, 실제로 일한 순서와 쪽은 여기에 나온다. 여기서는 놓을 자리와 글만 계산한다.

const CIRCLED = ["", "①", "②", "③", "④", "⑤", "⑥", "⑦", "⑧", "⑨", "⑩"];
export const circled = (n) => CIRCLED[n] ?? `(${n})`;

/** 이보다 좁은 막대(px)는 글을 담지 못하니 글 없이 색을 채운 작은 막대로 그린다 */
const SMALL_PX = 32;
/** 막대의 가장 작은 너비(px). 아주 짧은 구간도 이만큼은 그린다 */
export const MIN_BAR = 8;

/** 계획이 바뀐 표시(◆) 사이의 가장 작은 틈(px) */
const MARK_GAP = 4;
/** 시간 축의 너비를 모를 때(처음 그릴 때) 어림하는 너비(px) */
const TRACK_GUESS = 600;

/** 줄의 높이: 막대 한 층(BAR)과 층 사이(STEP). 한 줄은 위아래로 4씩 띄운다 */
export const BAR = 24, STEP = 28;
/** 일한 쪽 한 줄의 높이: 층 수만큼 */
export const laneHeight = (rows) => 8 + Math.max(1, rows) * STEP - (STEP - BAR);

/**
 * 한 줄 안에서 겹치는 막대를 층으로 나눈다 (시작 순서로, 앞 막대가 이미 끝난 첫 층에 놓는다). 화면의 자리(px0, px1)가 있으면 그것으로, 없으면 시간(from, to)으로 본다.
 * 막대마다 row(0부터)를 붙이고 층 수를 준다. 한 쪽이 노드 하나를 기다리면서 다른 노드를 하면 두 막대가 겹친다
 */
export function stackRows(bars) {
  const ends = [];
  const rowOf = new Map();
  // 화면의 자리(px0~px1)가 있으면 그것으로 겹침을 본다. 아주 짧은 구간도 가장 작은 너비만큼 자리를 차지한다
  const from = (x) => x.px0 ?? x.from, to = (x) => x.px1 ?? x.to;
  for (const x of [...bars].sort((a, b) => from(a) - from(b))) {
    let row = ends.findIndex((end) => end <= from(x));
    if (row < 0) row = ends.length;
    ends[row] = Math.max(to(x), from(x));
    rowOf.set(x, row);
  }
  return { bars: bars.map((x) => ({ ...x, row: rowOf.get(x) })), rows: Math.max(1, ends.length) };
}

/**
 * 시간 축에 놓을 막대와 계획이 바뀐 표시. now: 아직 이어지는 구간을 늘릴 지금 (ms). 일어난 일이 없으면 null.
 * left·width는 시간 축의 너비에 대한 백분율 문자열이다. trackPx: 시간 축의 너비(px). 모르면(null) 어림한다.
 * 줄(lanes): rows(층 수), height(줄 높이). 화면에서 겹치는 막대는 층을 나눠 쌓는다 (stackRows)
 * 막대: tone(그릴 색: done·doing·waiting·blocked), label(막대에 쓸 글), small(글 없이 작은 막대로 그린다), i(구간의 순번), row(층), 그 구간(segment)의 값.
 * 막대는 가장 작은 너비(MIN_BAR)만큼은 그리고, 오른쪽 끝을 넘지 않게 안으로 들인다.
 * 닫힌 세션이나 다른 작업으로 간 세션의 구간(cut)은 core가 끝낸 때까지만 그린다
 * 계획이 바뀐 표시(marks)는 화면에서 겹치면 하나로 합친다 (groupMarks)
 */
export function timelineLayout(timeline, now, trackPx) {
  const segs = (timeline?.segments ?? []).map((x, i) => ({ ...x, i, from: Date.parse(x.start), to: x.end ? Date.parse(x.end) : now }));
  if (!segs.length) return null;
  const marks = (timeline.marks ?? []).map((m) => ({ ...m, from: Date.parse(m.at) }));
  const t0 = Math.min(...segs.map((x) => x.from), ...marks.map((m) => m.from));
  const span = Math.max(1000, ...segs.map((x) => x.to - t0), ...marks.map((m) => m.from - t0));
  const share = (ms) => `${Math.max(0, Math.min(100, (ms / span) * 100)).toFixed(3)}%`;
  const track = trackPx == null ? TRACK_GUESS : Math.max(1, trackPx);
  const px = (ms) => (ms / span) * track;
  const pct = (x) => `${Math.max(0, Math.min(100, (x / track) * 100)).toFixed(3)}%`;
  // 여러 번 한 노드는 막대마다 몇 번째인지 붙인다
  const several = new Set(segs.filter((x) => x.attempt > 1).map((x) => x.node));
  const bar = (x) => {
    const head = x.kind === "waiting" ? `응답 대기 · ${x.title}` : x.kind === "blocked" ? `막힘 · ${x.title}` : `${x.title}${several.has(x.node) ? circled(x.attempt) : ""}`;
    const w = px(x.to - x.from), shown = Math.max(w, MIN_BAR);
    const px0 = Math.max(0, Math.min(px(x.from - t0), track - shown));
    return {
      ...x,
      left: pct(px0),
      width: pct(w),
      px0,
      px1: px0 + shown,
      small: Boolean(x.instant) || w < SMALL_PX,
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
    marks: groupMarks(marks.map((m) => ({ ...m, f: (m.from - t0) / span, left: share(m.from - t0) })), track),
    ticks: [0, 0.25, 0.5, 0.75].map((f) => ({ at: t0 + span * f, left: share(span * f) })),
    // 시간 축의 오른쪽 끝. open: 이어지는 구간이 있어 지금까지 늘어난다 (없으면 마지막 기록의 시각)
    end: { at: t0 + span, open: segs.some((x) => !x.end) },
  };
}

/** 계획이 바뀐 표시의 글: ◆와 넣은·뺀 노드의 수 (합친 표시는 더한 수) */
export function markText(items) {
  const added = items.reduce((n, m) => n + m.added.length, 0);
  const removed = items.reduce((n, m) => n + m.removed.length, 0);
  return ["◆", added ? `+${added}` : null, removed ? `−${removed}` : null].filter(Boolean).join(" ");
}

/** 표시 하나의 너비(px)를 글로 어림한다: 좌우 여백 10, 테두리 2, 글자마다 6.5 (10px 글씨) */
export const markWidth = (items) => 12 + [...markText(items)].length * 6.5;

/**
 * 계획이 바뀐 표시를 시간 순서로 놓으면서, 앞 표시와 겹칠 만큼 가까우면 앞 표시에 합친다.
 * 오른쪽 끝을 넘는 표시는 안으로 들이고, 그 때문에 앞 표시와 겹치면 또 합친다.
 * marks: f(시간 축에서의 비율 0~1)와 left(그 시각의 자리)가 붙은 표시. trackPx: 시간 축의 너비(px).
 * 표시마다 items(합친 표시들, 시간 순서), text(글), left(놓을 자리, 백분율 문자열)를 준다. 그때를 지나는 세로선은 items의 left에 긋는다
 */
export function groupMarks(marks, trackPx) {
  const out = [];
  const fit = (g) => { g.x = Math.max(0, Math.min(g.x, trackPx - markWidth(g.items))); };
  const apart = (a, b) => b.x >= a.x + markWidth(a.items) + MARK_GAP;
  for (const m of [...marks].sort((a, b) => a.from - b.from)) {
    const g = { x: m.f * trackPx, items: [m] };
    fit(g);
    out.push(g);
    while (out.length > 1 && !apart(out.at(-2), out.at(-1))) {
      const last = out.pop(), prev = out.at(-1);
      prev.items.push(...last.items);
      fit(prev);
    }
  }
  return out.map((g) => ({ items: g.items, text: markText(g.items), left: `${((g.x / trackPx) * 100).toFixed(3)}%` }));
}

/** 마우스를 올린 표시: 그 시각(at)의 변경이 든 표시. 가까운 표시와 합쳐져도 따라간다. 없으면 null */
export const markAt = (groups, at) => groups.find((g) => g.items.some((m) => m.at === at)) ?? null;
