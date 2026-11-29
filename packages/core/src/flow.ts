// 실제로 일어난 일. 그래프는 계획 그대로 그린다 (카드는 노드 하나에 하나, 선은 계획의 after).
// 실제로 일한 순서와 다시 한 일은 여기서 따로 만들어 카드의 표시와 타임라인으로 잇는다.
//   타임라인: 노드마다 작업 중·응답 대기·막힘이 이어진 구간, 그 구간을 한 쪽(세션이나 서브에이전트)의 줄, 계획이 바뀐 때.
//     열린 구간은 그 세션이 닫혔거나 다른 작업으로 갔으면 거기서 끝낸다 (지금까지 늘리지 않는다)
//   다시 한 회차: 바로 전의 노드 기록이 계획상 뒤 노드의 끝·막힘·응답 대기면 그 노드에서 돌아온 것이고, 아니면(이 노드의 기록이면) 앞 회차의 결과를 보여 준다
//   나중에 넣은 노드: 첫 계획 뒤에 생겨 지금도 계획에 있는 노드
// 기록에 적힌 대로 모으기만 한다. 시각을 맞춰 짐작하지 않는다.
import type { Event, Plan } from './store.ts';

/** 노드 하나가 작업 중·응답 대기·막힘으로 이어진 한 구간 */
export type Segment = {
  node: string;
  /** 지금 계획의 제목. 계획에서 빠진 노드는 뺄 때의 제목 */
  title: string;
  attempt: number;
  /** 한 쪽: 서브에이전트가 시작했으면 그 서브에이전트, 아니면 세션. 응답 대기·막힘은 하던 쪽에 이어 둔다 */
  lane: string;
  kind: 'doing' | 'waiting' | 'blocked';
  start: string;
  /** 아직 이어지고 있으면 null */
  end: string | null;
  /** 응답 대기·막힘은 그때 남긴 말(질문, 막힌 이유), 끝내며 닫힌 작업 중 구간은 결과 */
  note?: string;
  /** 응답 대기·막힘 바로 뒤에 노드를 끝냈을 때의 결과 (note는 질문 그대로 둔다) */
  result?: string;
  /** 시작할 때 남긴 근거 (muwi node --why) */
  why?: string;
  /** 노드를 끝내며 닫혔다 */
  done?: true;
  /** 지금 계획에 없는 노드 */
  gone?: true;
  /** 시작을 적지 않고 끝을 적었다. 하는 동안의 기록이 없다 (start와 end가 같다) */
  instant?: true;
  /**
   * 열린 채 끝낸 구간: 그 세션이 닫혔다(closed. 닫힌 때에 끝낸다), 그 세션이 다른 작업으로 갔다(moved. 이 작업을 떠난 때에 끝낸다.
   * 떠난 기록이 없으면 이 작업에 마지막으로 적은 때)
   */
  cut?: 'closed' | 'moved';
};
/** 타임라인의 한 줄: 일한 쪽. 세션 먼저, 처음 나온 순서로 */
export type Lane = { key: string; sub: boolean; name: string };
/** 계획이 바뀐 때 (첫 계획은 넣지 않는다) */
export type PlanMark = { at: string; by: 'ai' | 'human'; why?: string; added: string[]; removed: string[]; changed: string[] };
export type Timeline = { segments: Segment[]; lanes: Lane[]; marks: PlanMark[] };

/**
 * 다시 한 회차 (2회차부터). 그 회차를 시작하기 바로 전의 노드 기록이 계획상 이 노드 뒤 노드의 끝·막힘·응답 대기면 거기서 돌아온 것이다:
 * from, fromTitle, reason(그 회차의 근거, 없으면 돌아온 노드가 남긴 말). 아니면(바로 전 기록이 이 노드의 것이어도) prev(앞 회차의 결과)
 */
export type Redo = { attempt: number; from: string; fromTitle: string; reason?: string } | { attempt: number; prev?: string };

/** 노드 id → 제목. 계획에서 빠진 노드는 뺄 때의 제목 */
function titlesOf(plan: Plan, events: Event[]): Map<string, string> {
  const titles = new Map<string, string>();
  for (const e of events) {
    if (e.type !== 'plan') continue;
    for (const s of [...(e.shapes ?? []), ...(e.gone ?? [])]) titles.set(s.id, s.title);
  }
  for (const n of plan.nodes) titles.set(n.id, n.title);
  return titles;
}

const laneOf = (e: Event) => e.agent ?? e.session ?? '';

/**
 * 세션이 지금 어떤지 (buildView가 준다). closed: 닫힌 세션과 닫힌 때(ms), moved: 하던 세션이 다른 작업으로 간 노드.
 * 주지 않으면 모두 살아 있는 것으로 보고 열린 구간을 열어 둔다
 */
export type TimelineLive = { closed?: Map<string, number>; moved?: Set<string> };

export function timelineOf(plan: Plan, events: Event[], live: TimelineLive = {}): Timeline {
  const titles = titlesOf(plan, events);
  const present = new Set(plan.nodes.map(n => n.id));
  const segments: Segment[] = [];
  const marks: PlanMark[] = [];
  const open = new Map<string, Segment>();
  /** 구간을 연 기록의 세션 (서브에이전트의 줄도 그 서브에이전트를 띄운 세션이 있다) */
  const owner = new Map<Segment, string>();
  const attempts = new Map<string, number>();
  /** 회차마다 시작한 쪽의 줄. 서브에이전트 표시는 시작 줄에만 붙으므로 응답 대기·막힘·끝 줄은 이것으로 줄을 정한다 */
  const starter = new Map<string, string>();
  const laneAt = (e: Event, attempt: number) => (e.type === 'node' && e.status === 'doing' ? laneOf(e) : starter.get(`${e.type === 'node' ? e.node : ''}#${attempt}`) ?? laneOf(e));
  /** 끝낸 노드의 마지막 구간. 끝낸 노드에 끝을 다시 적으면(결과나 근거를 고침) 새 구간을 만들지 않고 이 구간을 고친다 */
  const finished = new Map<string, Segment>();
  const close = (node: string, at: string) => {
    const s = open.get(node);
    if (!s) return;
    s.end = at;
    segments.push(s);
    open.delete(node);
  };
  for (const e of events) {
    if (e.type === 'plan') {
      if (!e.first) marks.push({ at: e.at, by: e.by, ...(e.why ? { why: e.why } : {}), added: e.added, removed: e.removed, changed: e.changed });
      for (const id of e.removed) close(id, e.at);
      continue;
    }
    if (e.type !== 'node') continue;
    const cur = open.get(e.node);
    const attempt = e.attempt ?? attempts.get(e.node) ?? 1;
    attempts.set(e.node, attempt);
    const again = finished.get(e.node);
    finished.delete(e.node);
    if (again && e.status === 'done') {
      if (e.note) again[again.kind === 'doing' ? 'note' : 'result'] = e.note;
      if (e.why) again.why = e.why;
      finished.set(e.node, again);
      continue;
    }
    if (e.status === 'doing' || e.status === 'waiting' || e.status === 'blocked') {
      const fresh = e.status === 'doing' || !cur;
      const lane = fresh ? laneAt(e, attempt) : cur.lane;
      if (e.status === 'doing') starter.set(`${e.node}#${attempt}`, lane);
      if (cur && cur.kind === e.status && cur.lane === lane && cur.attempt === attempt) {
        // 같은 노드에서 다시 물었으면(응답 대기 둘째 질문) 마지막 말을 쓴다
        if (e.note) cur.note = e.note;
        if (e.why) cur.why = e.why;
        continue;
      }
      close(e.node, e.at);
      const seg: Segment = {
        node: e.node, title: '', attempt, lane, kind: e.status, start: e.at, end: null,
        ...(e.status !== 'doing' && e.note ? { note: e.note } : {}),
        ...(e.why ? { why: e.why } : {}),
      };
      open.set(e.node, seg);
      if (e.session) owner.set(seg, e.session);
    } else if (cur) {
      // 작업 중 구간만 결과를 note로 받고 끝낸 구간이 된다. 응답 대기·막힘은 질문을 남기고 결과를 따로 붙인다
      if (e.status === 'done' && cur.kind === 'doing') {
        if (e.note) cur.note = e.note;
        cur.done = true;
      } else if (e.status === 'done' && e.note) cur.result = e.note;
      if (e.status === 'done') finished.set(e.node, cur);
      close(e.node, e.at);
    } else if (e.status === 'done') {
      const seg: Segment = {
        node: e.node, title: '', attempt, lane: laneAt(e, attempt), kind: 'doing', start: e.at, end: e.at,
        ...(e.note ? { note: e.note } : {}), ...(e.why ? { why: e.why } : {}), done: true, instant: true,
      };
      segments.push(seg);
      finished.set(e.node, seg);
    }
  }
  // 아직 열린 구간: 그 세션이 닫혔으면 닫힌 때에, 다른 작업으로 갔으면 이 작업을 떠난 때(떠난 기록이 없으면 이 작업에 마지막으로 적은 때)에 끝낸다
  for (const s of open.values()) {
    const session = owner.get(s);
    const shut = session ? live.closed?.get(session) : undefined;
    if (shut !== undefined) {
      s.end = new Date(Math.max(Date.parse(s.start), shut)).toISOString();
      s.cut = 'closed';
    } else if (session && live.moved?.has(s.node)) {
      const mine = events.filter(e => e.session === session);
      const last = mine.filter(e => e.type === 'session' && e.what === 'left').at(-1)?.at ?? mine.at(-1)?.at;
      s.end = last && last > s.start ? last : s.start;
      s.cut = 'moved';
    }
    segments.push(s);
  }
  segments.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0));
  const subs = new Set(events.filter(e => e.type === 'node' && e.agent).map(e => e.agent!));
  const mains: string[] = [], helpers: string[] = [];
  for (const s of segments) {
    s.title = titles.get(s.node) ?? s.node;
    if (!present.has(s.node)) s.gone = true;
    const list = subs.has(s.lane) ? helpers : mains;
    if (!list.includes(s.lane)) list.push(s.lane);
  }
  const lanes: Lane[] = [
    ...mains.map((key, i) => ({ key, sub: false, name: i ? `세션 ${i + 1}` : '세션' })),
    ...helpers.map((key, i) => ({ key, sub: true, name: `서브 ${i + 1}` })),
  ];
  return { segments, lanes, marks };
}

/** 노드마다 다시 한 회차들 (계획에 있는 노드만) */
export function redosOf(plan: Plan, events: Event[]): Map<string, Redo[]> {
  const titles = titlesOf(plan, events);
  const after = new Map(plan.nodes.map(n => [n.id, n.after]));
  /** x가 계획상 top 뒤에 오는가: x에서 앞 노드 쪽으로 올라가 top에 닿는다 */
  const below = (top: string, x: string) => {
    const seen = new Set<string>();
    const stack = [...(after.get(x) ?? [])];
    while (stack.length) {
      const y = stack.pop()!;
      if (y === top) return true;
      if (seen.has(y)) continue;
      seen.add(y);
      stack.push(...(after.get(y) ?? []));
    }
    return false;
  };
  /** 노드#회차 → 그 회차의 마지막 결과(남긴 말)와 근거 */
  const notes = new Map<string, string | undefined>();
  const whys = new Map<string, string>();
  const latest = new Map<string, number>();
  const starts: { node: string; attempt: number; back?: { node: string; note?: string } }[] = [];
  /** 바로 전의 노드 기록 */
  let last: (Event & { type: 'node' }) | null = null;
  for (const e of events) {
    if (e.type !== 'node') continue;
    const n = e.attempt ?? latest.get(e.node) ?? 1;
    if (n > (latest.get(e.node) ?? 0)) {
      latest.set(e.node, n);
      if (n >= 2 && after.has(e.node)) {
        // 바로 전의 노드 기록만 본다: 계획상 뒤 노드가 끝났거나 막혔거나 물었으면 거기서 돌아왔다.
        // 더 앞에서 끝난 뒤 노드는 탓하지 않는다 (그 사이 다른 노드를 했거나, 이 노드를 이미 다시 했다)
        const p = last;
        const back = p && p.node !== e.node && (p.status === 'done' || p.status === 'blocked' || p.status === 'waiting') && below(e.node, p.node)
          ? { node: p.node, ...(p.note ? { note: p.note } : {}) } : undefined;
        starts.push({ node: e.node, attempt: n, ...(back ? { back } : {}) });
      }
    }
    const key = `${e.node}#${n}`;
    if (e.note) notes.set(key, e.note);
    else if (e.status === 'doing' || e.status === 'todo') notes.delete(key);
    if (e.why) whys.set(key, e.why);
    last = e;
  }
  const out = new Map<string, Redo[]>();
  for (const s of starts) {
    const reason = whys.get(`${s.node}#${s.attempt}`) ?? s.back?.note;
    const prev = notes.get(`${s.node}#${s.attempt - 1}`);
    const redo: Redo = s.back
      ? { attempt: s.attempt, from: s.back.node, fromTitle: titles.get(s.back.node) ?? s.back.node, ...(reason ? { reason } : {}) }
      : { attempt: s.attempt, ...(prev ? { prev } : {}) };
    out.set(s.node, [...(out.get(s.node) ?? []), redo]);
  }
  return out;
}

/** 첫 계획 뒤에 넣어서 지금도 계획에 있는 노드 */
export function addedOf(plan: Plan, events: Event[]): Set<string> {
  const added = new Set<string>();
  for (const e of events) {
    if (e.type !== 'plan' || e.first) continue;
    for (const id of e.added) added.add(id);
    for (const id of e.removed) added.delete(id);
  }
  const present = new Set(plan.nodes.map(n => n.id));
  return new Set([...added].filter(id => present.has(id)));
}
