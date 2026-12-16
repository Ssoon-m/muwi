// 계획과 사건 기록을 합쳐 보여 줄 모양을 만든다 (보기의 그래프, muwi show, 문제 진단이 모두 이걸 읽는다).
//   노드마다: 회차별로 누가 했는지, 얼마나 걸렸는지, 하는 동안 읽은 skill
//   작업마다: 계획이 바뀐 이유들, 빠진 노드, 문제 표시, 노드 밖에서 읽은 skill
// 사건에는 어느 노드의 몇 번째 회차인지가 적혀 있다. 여기서는 적힌 대로 모으기만 한다.
// 시각을 맞춰 보며 짐작하지 않는다. 확실하지 않게 적힌 것(guess)과 관찰하지 못한 것(seen: false)은 그대로 드러낸다.
import type { Event, NodeEdit, NodeShape, NodeStatus, Plan, PlanNode, ShowIn } from './store.ts';
import { clock, listWorks, readEvents, readPlan, resultsSince } from './store.ts';
import { addedOf, redosOf, timelineOf, type Redo, type Timeline } from './flow.ts';
import { sessionStates, terminalOwners } from './live.ts';
import { agentName, readSession, runningAgents, sessionLabel } from './session.ts';

export type SkillUse = {
  skill: string;
  /** read: 이 회차를 하는 동안 읽었다. loaded: 이 회차를 한 세션이 그 전에 읽어서 내용을 갖고 있다 */
  state: 'read' | 'loaded';
  /** 이 회차에서 읽은 횟수 (loaded면 0) */
  count: number;
  /** tool: Skill 도구로 불렀다. file: SKILL.md 파일을 직접 열었다 */
  via: 'tool' | 'file';
  /** 서브에이전트만 읽었다. 그 내용은 서브에이전트가 끝나면 세션에 남지 않는다 */
  agent?: boolean;
  /** 읽을 때 같은 쪽이 노드 여러 개를 하고 있어서, 이 노드의 것인지 확실하지 않다 */
  guess?: boolean;
};

/** 회차를 한 쪽. 기록에 적힌 것이다 */
export type Actor = {
  /** me: 대화가 직접 했다. session: muwi run으로 뜬 새 세션이 했다. subagent: 서브에이전트가 했다 */
  kind: 'me' | 'session' | 'subagent';
  session?: string;
  /** 이 회차를 시작할 때 그 세션이 쓰던 모델. 서브에이전트가 한 회차에는 없다 */
  model?: string;
  /** 이 회차에 있었던 서브에이전트. own: 노드를 직접 시작했다. 아니면 그 세션이 이 노드를 하는 동안 떠서 도왔다 */
  agents: { id: string; kind?: string; own?: boolean }[];
};

/** 노드를 한 번 한 것. 끝냈거나 막혔던 노드를 다시 시작하면 다음 회차가 된다 */
export type Try = {
  n: number;
  startedAt?: string;
  endedAt?: string;
  /** 작업 중이던 시간 (ms). 사람을 기다린 시간은 넣지 않는다 */
  spentMs: number;
  /** 이 회차의 마지막 상태와 그때 남긴 한 줄 */
  status: NodeStatus;
  note?: string;
  who?: Actor;
  skills: SkillUse[];
  /** 훅이 이 회차를 한 세션을 보고 있었나. false면 읽은 skill을 관찰하지 못한 것이다 ("없음"이 아니라 "모름") */
  seen: boolean;
  /** 시작을 적지 않았거나 시작과 끝을 한꺼번에 적었다. 하는 동안의 기록이 없다 */
  instant: boolean;
  /** 계획과 다르게 진행한 판단의 근거 (muwi node --why). 이 회차에 여러 번 적었으면 마지막 것 */
  why?: string;
  /**
   * 이 회차를 끝낸 세션. 끝났고, 시작한 세션(who)과 다를 때만 있다 (다른 세션이 끝을 적었다).
   * 끝을 적은 사건에는 서브에이전트가 적혀 있지 않아서 세션끼리만 비교한다
   */
  closer?: string;
};

export type Spawn = { at: string; /** 띄운 것의 이름표 */ id?: string; terminal: string; name?: string; show?: ShowIn; /** 그 세션에 맡긴 말 */ task?: string; /** 새 세션을 띄운 폴더 */ cwd?: string };

/** 노드. who·skills·seen·instant는 가장 최근 회차의 것이고, 회차별 기록은 tries에 있다 */
export type NodeView = PlanNode & {
  /** 몇 번째 하는 중인가. 끝낸 노드를 다시 시작하면 올라간다 */
  attempts: number;
  tries: Try[];
  startedAt?: string;
  endedAt?: string;
  /** 작업 중이던 시간의 합 (ms). 사람을 기다린 시간은 넣지 않는다 */
  spentMs: number;
  /** 지금 상태가 된 시각 */
  since?: string;
  /** 마지막으로 이 노드를 한 세션 */
  session?: string;
  /**
   * 지금 회차를 마지막으로 시작한 서브에이전트. 세션이 직접 시작했으면 없다 (서브에이전트가 도왔어도).
   * 다른 작업으로 간 세션이 남긴 노드인지(moved, 옮길 때의 안내)는 이것으로 가른다
   */
  agent?: string;
  who?: Actor;
  /** 끝난 노드가 계획에 적은 것(run)과 다르게 진행됐다 */
  offPlan?: boolean;
  /**
   * 계획에 적은 것과 기록이 다르지만, 그 회차를 훅이 보지 못해서 정말 다르게 했는지 알 수 없다.
   * 훅이 없으면 서브에이전트가 실행한 muwi 명령도 세션이 직접 한 것처럼 적힌다
   */
  runUnknown?: boolean;
  seen: boolean;
  instant: boolean;
  /** 끝나지 않았는데 이 노드를 하던 세션이 닫혔다. 하다가 멈춘 것이다 (끝났는지는 알 수 없다) */
  closed?: boolean;
  /** 하는 중이라고 적혀 있는데 이 노드를 하던 세션이 일을 멈췄다. 그래프는 돌지 않는 것으로 그린다 */
  quiet?: Quiet;
  /**
   * 결정을 기다린다고 적힌 노드인데(waiting) 그 뒤에 사람이 답해서 세션이 다시 일한다. AI가 다음 start를 적기 전이다
   * (답을 받고 대화를 요약하거나 다른 일을 먼저 하면 몇 초~몇 분 걸린다). 사람을 기다리지 않으니 Needs you로 세지 않는다
   */
  answered?: boolean;
  /**
   * 서브에이전트를 기다리는 노드다 (훅이 뜬 것을 봤고 끝난 것은 보지 못했다): 서브에이전트가 직접 시작한 노드는 그 서브에이전트가,
   * 세션이 직접 하는 노드는 그 세션이 띄운 서브에이전트가 하나라도 (어느 작업의 노드를 맡았든) 아직 돈다.
   * 서브에이전트를 뒤에서 돌리는 세션은 차례를 끝내고 기다리므로, 세션이 말을 멈췄어도 이 노드는 멈춘 것이 아니다
   */
  subLive?: boolean;
  /**
   * 하는 중이라고 적혀 있는데 이 노드를 직접 하던 세션이 살아서 다른 작업에 붙어 있다: 그 작업.
   * 같은 대화에서 새 일을 시켜 세션이 넘어가면 남긴 노드를 적어 줄 쪽이 없다. 하는 중으로 세지 않는다
   */
  moved?: string;
  /** 시작했다가 잠시 멈췄다 (앞에 먼저 할 노드가 끼어드는 등). 다시 시작하면 같은 회차로 이어진다 */
  paused?: boolean;
  /** 앞 노드가 끝나기 전에 시작했다 (계획보다 순서를 앞당겼다) */
  early?: boolean;
  /** 다시 한 회차들 (2회차부터): 어디서 돌아왔는지, 또는 앞 회차의 결과 (flow.ts) */
  redo?: Redo[];
  /** 첫 계획 뒤에 넣은 노드다 */
  added?: boolean;
  /** 이 노드를 맡기려고 띄운 새 세션들 (muwi run). spawn은 가장 최근 것 */
  spawn?: Spawn;
  spawns: Spawn[];
  skills: SkillUse[];
  flags: { at: string; text: string }[];
};

/** 계획이 바뀐 한 번. shapes: 생긴 노드의 모양, edits: 바뀐 노드의 바뀐 필드 (전과 뒤) */
export type Change = { at: string; by: 'ai' | 'human'; why?: string; first: boolean; added: string[]; removed: string[]; changed: string[]; shapes: NodeShape[]; edits: NodeEdit[] };
/** stalled: 끝나지 않은 노드가 있는데 그 노드를 하던 세션이 모두 닫혔거나 다른 작업으로 갔다 */
/**
 * aside: 이 작업을 하던 대화가 끝내지 않은 채 다른 작업으로 넘어갔다 (같은 대화에서 다른 작업의 계획을 적었다). 아무도 이 작업을 하지 않는다.
 * 사람이 대화를 돌린 것이라 끊긴 것(stalled: 세션이 닫혔다)과 다르다. 남긴 질문(결정 대기)이 있어도 지금 답할 대화가 없으니 Needs you로 세지 않는다.
 * 다시 노드를 시작하면 풀리고, 보관할 수 있다
 */
export type WorkState = 'waiting' | 'blocked' | 'doing' | 'aside' | 'stalled' | 'done';
/**
 * 하는 노드가 없는 작업(앞 노드를 끝내고 다음 노드를 아직 시작하지 않음)에서, 그 작업에 붙어 있는 세션이 하는 일.
 * working: 다음 노드를 준비하고 있다(작업 중), asking: 세션이 입력을 기다린다(응답 대기), stopped: 세션이 노드를 남긴 채 멈췄다(응답 대기),
 * gone: 이 작업을 맡은 세션이 없다(멈춤. 닫혔거나 다른 작업으로 갔다. 다른 작업으로 갔으면 movedTo), unknown: 세션이 무얼 하는지 알 수 없다(훅도 터미널 연결도 알려 주지 않았다. 작업 중으로 본다)
 */
export type Between = 'working' | 'asking' | 'stopped' | 'gone' | 'unknown';
/**
 * 하는 중이라고 적힌 노드를 하던 세션이 일을 멈춘 모습. 노드의 상태는 AI가 적은 것이라, 세션이 멈추면(사용 한도, 권한 확인, 말을 끝냄) 적어 줄 쪽이 없어 계속 작업 중으로 남는다.
 * 그래서 세션이 지금 무얼 하는지는 훅과 터미널 연결이 알려 준 것으로 본다 (live.ts).
 * asking: 세션이 입력을 기다린다, stopped: 세션이 멈춰서 다음 말을 기다린다. 둘 다 사람이 말해야 다시 움직인다 (응답 대기)
 */
export type Quiet = 'asking' | 'stopped';
/** 알려 준 세션 상태가 일을 멈춘 것이면 어떻게 멈췄는지. 일하는 중이거나 모르면 없다 */
export const quietOf = (status?: string): Quiet | undefined => (!status || status === 'working' ? undefined : status === 'blocked' ? 'asking' : 'stopped');
const BETWEEN_STATE: Record<Between, WorkState> = { working: 'doing', asking: 'waiting', stopped: 'waiting', gone: 'stalled', unknown: 'doing' };

export type SessionInfo = {
  label: string;
  tool: string;
  terminal?: string;
  pane?: string;
  /** 이 세션이 마지막으로 무언가를 적은 시각 */
  seenAt?: string;
  /** 이 세션이 일하던 폴더. 세션이 닫혔을 때 이어서 하는 방법을 보여 주는 데 쓴다 */
  cwd?: string;
  /** 그 세션이 쓰는 모델 (도구의 훅이 알려 줄 때) */
  model?: string;
  /** 그 도구가 붙인 대화 id (터미널을 세션으로 본 도구) */
  native?: string;
  /** 이 세션이 지금 붙어 있는 작업 */
  work?: string;
  /** 훅이나 터미널 연결이 알려 준 지금 상태: working(일하는 중), blocked(입력을 기다림), done·idle(멈춰서 다음 말을 기다림). 모르면 없다 */
  status?: string;
  /** 사람이 마지막으로 말을 건 시각 (훅이 적은 차례가 working으로 시작한 때). 결정 대기에 답했는지 보는 데 쓴다 */
  promptAt?: string;
  /** 이 세션에서 지금 도는 서브에이전트들 (훅이 뜬 것을 봤고 끝난 것은 보지 못했다. 표시 파일 이름) */
  agents?: string[];
};

export type WorkView = {
  work: string;
  title?: string;
  request?: string;
  cwd?: string;
  createdAt: string;
  updatedAt: string;
  /**
   * waiting: 사람의 응답을 기다리는 노드가 있다 > blocked: 막힌 노드가 있다 > doing > stalled: 하던 세션이 닫혀 멈췄다 > done: 모두 끝.
   * 하는 노드가 없으면 그 작업에 붙어 있는 세션이 하는 일로 정한다 (between).
   * 하는 노드가 있어도 그 세션들이 모두 일을 멈췄으면 응답 대기다 (quiet)
   */
  state: WorkState;
  /** 하는 노드를 하던 세션들이 모두 일을 멈춰서 응답 대기가 됐다. 하나라도 입력을 기다리면 asking */
  quiet?: Quiet;
  /** 하는 노드가 없을 때(앞 노드를 끝내고 다음 노드를 아직 시작하지 않음), 그 작업에 붙어 있는 세션이 하는 일 */
  between?: Between;
  /** 하는 노드가 없을 때, 그 작업에 붙어 있는 세션이 뒤에서 도는 서브에이전트를 기다린다 (세션이 말을 멈췄어도 멈춘 것이 아니다) */
  subLive?: boolean;
  /**
   * 맡은 세션이 없는(gone) 작업에서, 이 작업을 직접 하던 세션이 살아서 다른 작업에 붙어 있으면 그 작업.
   * 같은 대화에서 새 일을 시키면 세션은 새 작업으로 넘어가고, 남긴 노드는 그대로 남는다. 어디로 갔는지 보여 준다
   */
  movedTo?: string;
  /** 새 결과: 모두 끝났는데 사람이 아직 보지 않았다 (끝난 뒤에 viewed 기록이 없다) */
  unread?: boolean;
  /** 보관: 사람이 목록에서 치웠다 (muwi archive). 그 뒤에 작업에 무슨 일이 생기면(다시 시작) 목록으로 돌아온다 */
  archived?: boolean;
  /**
   * 이 작업에 든 작업 시간 (ms): 노드들이 작업 중이던 시간을 더한 것. 나란히 한 노드는 겹친 시간을 한 번만 센다.
   * 노드의 시간과 같은 기준이라 사람을 기다린 시간과 세션이 닫힌 뒤의 시간은 들어가지 않는다
   */
  spentMs: number;
  nodes: NodeView[];
  /** 계획의 선 */
  edges: { from: string; to: string }[];
  /** 실제로 일어난 일: 노드마다 작업 중·응답 대기·막힘이 이어진 구간, 일한 쪽의 줄, 계획이 바뀐 때 (flow.ts) */
  timeline: Timeline;
  changes: Change[];
  /** 계획에서 빠진 노드. 빠진 뒤에도 무엇이었는지 볼 수 있게 남긴다 */
  gone: { at: string; id: string; title: string; status: NodeStatus; why?: string }[];
  flags: { at: string; node?: string; text: string }[];
  /** 어느 노드도 하고 있지 않을 때 읽은 skill (계획을 짜는 동안 등) */
  outside: { at: string; session: string | null; skill: string; via: 'tool' | 'file'; agent?: boolean }[];
  /** 대화가 요약된 시각들 */
  compacts: { at: string; session: string | null }[];
  sessions: Record<string, SessionInfo>;
  /** 계획을 처음 낸 세션 */
  lead: string | null;
  /** 같이 일한 새 세션(muwi run으로 뜬 것)과 서브에이전트의 수 */
  helpers: { sessions: number; subagents: number };
  counts: Record<NodeStatus, number> & { total: number };
};

/** maybe: 이 시작이 그쪽의 것일 수도 있는 다른 서브에이전트 (같은 노드를 시작하겠다고 남긴 서브에이전트가 여럿이었다) */
/** declared: 후보(maybe)가 짐작이다 (항목 없이 --sub로 밝힌 시작의 후보는 그때 돌던 서브에이전트 전부다) */
/** maybeSession: 서브에이전트의 것으로 적은 시작이 세션 자신의 것일 수도 있다 */
type Doer = { session: string | null; agent?: string; maybe?: string[]; maybeSession?: true; declared?: true; model?: string };
type Draft = {
  n: number;
  startedAt?: string;
  endedAt?: string;
  spent: number;
  openFrom: number | null;
  status: NodeStatus;
  note?: string;
  why?: string;
  /** 이 회차를 시작한 쪽들. 마지막이 지금(또는 끝까지) 한 쪽이다 */
  doers: Doer[];
  /** 마지막으로 상태를 바꾼 세션 (시작 말고). 시작을 적지 않고 끝낸 회차는 끝낸 세션이 한 것으로 본다 */
  closer?: string;
  seen: boolean;
  /** main: 세션이 직접 읽은 적이 있다. sure: 확실하게 이 노드의 것으로 적힌 읽기가 있다 */
  reads: Map<string, { count: number; via: 'tool' | 'file'; main: boolean; sure: boolean }>;
  helpers: Set<string>;
};

const ms = (iso: string) => Date.parse(iso);
/** 시작과 끝 사이가 이보다 짧고 그 사이에 적힌 것이 없으면 "한꺼번에 적었다"고 본다 */
const INSTANT_MS = 3000;

/**
 * closed: 닫힌 세션과 그 세션을 마지막으로 본 시각 (live.ts). 주지 않으면 모두 살아 있는 것으로 본다.
 */
/** resultsFrom: 이 시각 뒤에 끝난 작업만 새 결과로 센다 (resultsSince). 주지 않으면 새 결과를 세지 않는다 */
export function buildView(plan: Plan, events: Event[], sessions: Record<string, SessionInfo> = {}, now: number = clock.now().getTime(), closed: Map<string, number> = new Map(), resultsFrom?: string): WorkView {
  const byId = new Map(plan.nodes.map(n => [n.id, n]));
  const drafts = new Map<string, Draft[]>();
  const since = new Map<string, string>();
  const prev = new Map<string, NodeStatus>();
  /** 서브에이전트의 종류 (Explore 등) */
  const kinds = new Map<string, string>();
  const seenAgents = new Set<string>();
  /** 노드를 직접 시작한 서브에이전트 */
  const owners = new Set<string>();
  /** muwi run으로 떠서 맡은 노드에 붙은 세션 */
  const joined = new Set<string>();
  const spawns = new Map<string, Spawn[]>();
  const outside: WorkView['outside'] = [];
  const skillEvents = events.filter((e): e is Event & { type: 'skill' } => e.type === 'skill');
  /** 노드가 작업 중이던 구간들. 작업의 작업 시간은 이 구간들을 겹침 없이 더한 것이다 */
  const spans: [number, number][] = [];
  /** 세션이 이 작업을 떠난 마지막 시각(session left), 이 작업에 마지막으로 적은 시각 */
  const leftAt = new Map<string, number>();
  const wroteAt = new Map<string, number>();

  const find = (node?: string, n?: number) => (node && n ? drafts.get(node)?.find(d => d.n === n) : undefined);

  for (const e of events) {
    if (e.session) (e.type === 'session' && e.what === 'left' ? leftAt : wroteAt).set(e.session, ms(e.at));
    if (e.type === 'node') {
      if (!byId.has(e.node)) continue;
      const list = drafts.get(e.node) ?? [];
      drafts.set(e.node, list);
      const n = e.attempt ?? list[list.length - 1]?.n ?? 1;
      let d = list.find(x => x.n === n);
      if (!d) {
        d = { n, spent: 0, openFrom: null, status: e.status, doers: [], seen: false, reads: new Map(), helpers: new Set() };
        list.push(d);
        list.sort((a, b) => a.n - b.n);
      }
      if ((prev.get(e.node) ?? 'todo') !== e.status) since.set(e.node, e.at);
      prev.set(e.node, e.status);
      d.status = e.status;
      if (e.why) d.why = e.why;
      if (e.note) d.note = e.note;
      else if (e.status === 'doing' || e.status === 'todo') delete d.note;
      if (e.status === 'doing') {
        d.startedAt ??= e.at;
        delete d.endedAt;
        if (d.openFrom === null) d.openFrom = ms(e.at);
        const last = d.doers[d.doers.length - 1];
        if (!last || last.session !== e.session || last.agent !== e.agent) d.doers.push({ session: e.session, ...(e.agent ? { agent: e.agent } : {}), ...(e.maybe?.length ? { maybe: [...e.maybe] } : {}), ...(e.maybeSession ? { maybeSession: true as const } : {}), ...(e.declared ? { declared: true as const } : {}), ...(e.model ? { model: e.model } : {}) });
        else {
          // 같은 쪽이 다시 시작하면서 모델이 바뀌었으면 마지막 것
          if (e.model) last.model = e.model;
          if (e.maybe?.length) last.maybe = [...new Set([...(last.maybe ?? []), ...e.maybe])];
          if (e.maybeSession) last.maybeSession = true;
        }
        if (e.agent) {
          owners.add(e.agent);
          seenAgents.add(e.agent);
          // 같은 노드를 시작하겠다고 남긴 다른 서브에이전트(후보)도 이 노드를 하는 쪽이다.
          // 항목 없이 --sub로 밝힌 시작의 후보(그때 돌던 서브에이전트 전부. declared)는 짐작이라 넣지 않는다 (그 서브에이전트들이 도운 다른 노드에서 빠지지 않게)
          if (!e.declared) for (const m of e.maybe ?? []) owners.add(m);
        }
        d.seen = Boolean(e.seen);
      } else {
        if (d.openFrom !== null) {
          d.spent += Math.max(0, ms(e.at) - d.openFrom);
          spans.push([d.openFrom, Math.max(d.openFrom, ms(e.at))]);
          d.openFrom = null;
        }
        if (e.status === 'done' || e.status === 'blocked') d.endedAt = e.at;
        if (e.session) d.closer = e.session;
      }
    } else if (e.type === 'skill') {
      if (e.carried) continue;
      const d = find(e.node, e.attempt);
      if (!d) {
        outside.push({ at: e.at, session: e.session, skill: e.skill, via: e.via, ...(e.agent ? { agent: true } : {}) });
        continue;
      }
      const cur = d.reads.get(e.skill);
      d.reads.set(e.skill, {
        count: (cur?.count ?? 0) + 1,
        via: cur?.via === 'tool' ? 'tool' : e.via,
        main: Boolean(cur?.main) || !e.agent,
        sure: Boolean(cur?.sure) || !e.guess,
      });
    } else if (e.type === 'agent') {
      seenAgents.add(e.agent);
      if (e.kind) kinds.set(e.agent, e.kind);
      // 늦게 본 서브에이전트(late)는 언제 떴는지 몰라서 그 노드를 도왔다고 하지 않는다 (그 서브에이전트가 읽은 skill은 확실하지 않다고 붙는다).
      // 세션이 노드 여럿을 동시에 하는 중에 뜬 서브에이전트(guess)는 제때 뜬 것이라 센다
      if (e.what === 'start' && !e.late) find(e.node, e.attempt)?.helpers.add(e.agent);
    } else if (e.type === 'join') {
      if (e.session) joined.add(e.session);
    } else if (e.type === 'spawn') {
      spawns.set(e.node, [...(spawns.get(e.node) ?? []), { at: e.at, ...(e.id ? { id: e.id } : {}), terminal: e.terminal, ...(e.name ? { name: e.name } : {}), ...(e.show ? { show: e.show } : {}), ...(e.task ? { task: e.task } : {}), ...(e.cwd ? { cwd: e.cwd } : {}) }]);
    }
  }

  /** muwi run으로 뜬 세션인가: 붙은 기록이 있거나, 그 노드를 맡기려고 띄운 터미널에서 도는 세션이다 */
  const spawnedFor = (session: string | null | undefined, node: string) => {
    if (!session) return false;
    if (joined.has(session)) return true;
    const terminal = sessions[session]?.terminal;
    return Boolean(terminal && (spawns.get(node) ?? []).some(s => s.terminal === terminal));
  };

  const flags = events.filter((e): e is Event & { type: 'flag' } => e.type === 'flag');

  const redos = redosOf(plan, events);
  const added = addedOf(plan, events);
  const nodes: NodeView[] = plan.nodes.map(n => {
    const list = drafts.get(n.id) ?? [];
    const tries: Try[] = list.map((d, i) => {
      // 계획에서 작업 중이 아닌 노드는 열린 구간이 남아 있어도 닫는다 (기록이 한 줄 빠졌을 때)
      const running = d.openFrom !== null && n.status === 'doing' && i === list.length - 1;
      const owner: Doer | undefined = d.doers[d.doers.length - 1] ?? (d.closer ? { session: d.closer } : undefined);
      // 끝낸 세션이 시작한 세션과 다르다: 다른 세션이 끝을 적었다
      const closer = d.status === 'done' && d.closer && owner && d.closer !== owner.session ? d.closer : undefined;
      // 하던 세션이 닫혔으면 시간은 그 세션을 마지막으로 본 때까지만 센다. 닫힌 뒤로도 계속 늘어나지 않게.
      // 이 회차를 직접 시작한 세션이 다른 작업으로 갔으면(moved) 이 작업을 떠난 때까지만 센다 (떠난 기록이 없으면 이 작업에 마지막으로 적은 때)
      const starter = d.doers[d.doers.length - 1];
      const away = running && starter?.session && !starter.agent && !closed.has(starter.session) && sessions[starter.session]?.work && sessions[starter.session].work !== plan.work;
      const until =
        running && owner?.session && closed.has(owner.session) ? Math.min(now, Math.max(d.openFrom!, closed.get(owner.session)!))
        : away ? Math.min(now, Math.max(d.openFrom!, leftAt.get(starter.session!) ?? wroteAt.get(starter.session!) ?? now))
        : now;
      const spentMs = d.spent + (running ? Math.max(0, until - d.openFrom!) : 0);
      if (running) spans.push([d.openFrom!, Math.max(d.openFrom!, until)]);
      // 서브에이전트가 시작한 회차의 후보(같은 노드를 시작하겠다고 남긴 다른 서브에이전트. 리뷰어 여럿)도 이 노드를 하는 쪽이다. 짐작한 후보는 넣지 않는다
      const own = [...new Set(d.doers.flatMap(x => (x.agent ? [x.agent, ...(x.declared ? [] : (x.maybe ?? []))] : [])))];
      // 세션 자신의 시작으로 적었지만 그 서브에이전트의 시작이었을 수도 있다(maybe): 도운 쪽으로 보인다
      const helped = [...new Set([...d.helpers, ...d.doers.flatMap(x => (x.agent ? [] : (x.maybe ?? [])))])].filter(id => !owners.has(id));
      let who: Actor | undefined;
      if (owner) {
        // 서브에이전트가 직접 시작했으면 서브에이전트의 것. 세션이 시작해 놓고 서브에이전트를 띄운 경우는,
        // 계획에 서브에이전트로 하기로 적어 둔 노드일 때만 서브에이전트가 한 것으로 본다. 그 밖에는 도운 것이다
        const kind: Actor['kind'] =
          owner.agent ? 'subagent'
          : spawnedFor(owner.session, n.id) ? 'session'
          : n.run === 'subagent' && helped.length ? 'subagent'
          : 'me';
        who = {
          kind,
          ...(owner.session ? { session: owner.session } : {}),
          ...(owner.model ? { model: owner.model } : {}),
          agents: [
            ...own.map(id => ({ id, ...(kinds.get(id) ? { kind: kinds.get(id) } : {}), own: true })),
            ...helped.map(id => ({ id, ...(kinds.get(id) ? { kind: kinds.get(id) } : {}) })),
          ],
        };
      }
      // 이 회차를 한 세션이 시작하기 전에 읽어 둔 skill. 서브에이전트는 빈 상태에서 시작하므로 붙이지 않고,
      // 서브에이전트가 읽은 것은 세션이 읽어 둔 것으로 치지 않는다
      const loaded = new Map<string, 'tool' | 'file'>();
      const from = d.startedAt ?? d.endedAt;
      if (owner?.session && who?.kind !== 'subagent' && from) {
        for (const e of skillEvents) {
          if (e.agent || e.session !== owner.session || ms(e.at) >= ms(from)) continue;
          if (!d.reads.get(e.skill)?.main && !loaded.has(e.skill)) loaded.set(e.skill, e.via);
        }
      }
      const skills: SkillUse[] = [
        ...[...d.reads].map(([skill, r]) => ({ skill, state: 'read' as const, count: r.count, via: r.via, ...(r.main ? {} : { agent: true }), ...(r.sure ? {} : { guess: true }) })),
        ...[...loaded].filter(([skill]) => !d.reads.has(skill)).map(([skill, via]) => ({ skill, state: 'loaded' as const, count: 0, via })),
      ];
      const quick = Boolean(d.startedAt && d.endedAt && ms(d.endedAt) - ms(d.startedAt) < INSTANT_MS && d.reads.size === 0 && d.helpers.size === 0);
      return {
        n: d.n,
        ...(d.startedAt ? { startedAt: d.startedAt } : {}),
        ...(d.endedAt ? { endedAt: d.endedAt } : {}),
        spentMs,
        status: d.status,
        ...(d.note ? { note: d.note } : {}),
        ...(who ? { who } : {}),
        skills,
        seen: d.seen || d.reads.size > 0,
        instant: !d.startedAt || quick,
        ...(d.why ? { why: d.why } : {}),
        ...(closer ? { closer } : {}),
      };
    });
    const last = tries[tries.length - 1];
    const mine = spawns.get(n.id) ?? [];
    const view: NodeView = {
      ...n,
      attempts: n.attempt ?? last?.n ?? 0,
      tries,
      spentMs: tries.reduce((sum, t) => sum + t.spentMs, 0),
      seen: last?.seen ?? false,
      instant: last?.instant ?? false,
      spawns: mine,
      skills: last?.skills ?? [],
      flags: flags.filter(f => f.node === n.id).map(f => ({ at: f.at, text: f.text })),
    };
    const started = tries.find(t => t.startedAt)?.startedAt;
    const changedAt = since.get(n.id);
    if (started) view.startedAt = started;
    if (last?.endedAt && n.status === 'done') view.endedAt = last.endedAt;
    if (changedAt) view.since = changedAt;
    if (last?.who?.session) view.session = last.who.session;
    if (last?.who) view.who = last.who;
    // 계획과 달랐는지는 끝난 뒤에만 본다. 하는 중에는 서브에이전트가 아직 뜨지 않았을 수 있다.
    // 훅이 보지 못한 회차는 누가 했는지 알 수 없으므로 다르다고 하지 않는다
    if (n.run && last?.who && n.status === 'done' && n.run !== last.who.kind) {
      if (last.seen) view.offPlan = true;
      else view.runUnknown = true;
    }
    if ((n.status === 'doing' || n.status === 'waiting' || n.status === 'blocked') && last?.who?.session && closed.has(last.who.session)) view.closed = true;
    // 하는 중인데 이 노드를 직접 하던 세션이 다른 작업에 붙어 있다 (같은 대화에서 새 일로 넘어갔다).
    // 지금 회차를 마지막으로 시작한 쪽이 서브에이전트면 보지 않는다 (서브에이전트의 명령은 세션이 붙은 작업을 바꾸지 않으므로 세션이 다른 작업에 있어도 서브에이전트는 이 노드를 하고 있을 수 있다).
    // 세션이 시작해 두고 서브에이전트를 띄워 도운 노드는 세션의 것이다. 기다리는 노드와 막힌 노드는 사람에게 묻는 것이라 그대로 둔다
    const doer = list[list.length - 1]?.doers.at(-1);
    if (doer?.agent) view.agent = doer.agent;
    const away = n.status === 'doing' && !view.closed && doer?.session && !doer.agent ? sessions[doer.session]?.work : undefined;
    if (away && away !== plan.work) view.moved = away;
    // 서브에이전트가 하는 노드도 그 세션의 상태로 본다. 다른 작업으로 간 세션의 상태는 그 작업의 것이다.
    // 다만 그 노드를 하는 서브에이전트가 아직 끝나지 않았으면(훅이 뜬 것만 봤다. 세션의 표시 파일, session.ts의 markAgent) 세션이 말을 멈췄어도 멈춘 것이 아니다:
    // 서브에이전트를 뒤에서 돌리는 세션은 차례를 끝내고 기다린다. 터미널이 없는 세션(Orca의 채팅 세션 등)은 훅이 적은 차례(done)만 알고,
    // 터미널이 있어도 그 앱이 기다리는 세션을 멈춤으로 알려 줄 수 있다. 훅이 서브에이전트를 보지 못한 도구(--sub로 밝힌 것)는 알 수 없으니 그대로다.
    // 백그라운드에서 도는 일을 기다리는 노드(muwi node <id> bg)도 세션이 말을 멈춰도 멈춘 것이 아니다. 끝나면 세션이 알아서 이어 간다.
    // 입력을 기다리는 것(권한 확인 등)은 사람이 필요한 일이라 그대로 보여 준다
    // 세션이 직접 하는 노드도 같다: 그 세션이 띄운 서브에이전트가 하나라도 아직 돌면 세션은 그것을 기다린다 (어느 작업의 노드를 맡았든).
    // 차례를 끝낸 세션에 남은 서브에이전트는 뒤에서 도는 것이고(앞에서 도는 서브에이전트가 있으면 차례가 끝나지 않는다), 끝나면 세션이 알아서 이어 간다.
    // 어느 노드를 돕는지는 따지지 않는다: 뜰 때 하던 노드로 짐작한 것이 틀릴 수 있다 (노드 여럿, 이어 시킨 서브에이전트)
    // 서브에이전트 여럿이 같은 회차를 시작했으면(같은 노드를 나눠 맡은 리뷰어들) 그중 하나라도 돌면 멈춘 것이 아니다
    // 세션이 직접 시작한 회차는 서브에이전트가 같은 회차를 이어 시작했어도 그 세션의 것이기도 하다: 그 세션이 띄운 서브에이전트가 하나라도 돌면 멈춘 것이 아니다
    // 지금 그 노드를 하는 세션(마지막으로 시작한 쪽의 세션)의 것만 본다: 같은 회차를 다른 세션이 이어받았으면, 넘겨준 세션(다른 일을 하거나 닫혔다)의
    // 서브에이전트는 이 노드를 기다리게 하지 않는다. 서브에이전트는 띄운 세션과 세션 id가 같아서 리뷰어 여럿, 세션이 시작한 회차를 서브에이전트가 이어 시작한 경우는 그대로다
    const cur = last?.who?.session;
    const doers = (list[list.length - 1]?.doers ?? []).filter(x => cur && x.session === cur);
    const running = cur ? (sessions[cur]?.agents ?? []) : [];
    // 그 노드를 시작한 서브에이전트가 돈다. 누구의 시작인지 모르는 후보(maybe)가 돌아도 그렇다
    const ownLive = doers.some(x => x.agent && [x.agent, ...(x.maybe ?? [])].some(a => running.includes(agentName(a))));
    // 세션이 직접 시작한 회차(세션 자신의 것일 수도 있는 서브에이전트의 시작도): 그 세션의 서브에이전트가 하나라도 돈다. 그 세션이 다른 작업에 붙어 있으면 그 작업의 일이다
    // (마지막으로 시작한 쪽이 서브에이전트여도: 그 서브에이전트가 이 노드를 끝내지 않고 끝난 뒤 세션이 다른 작업으로 갔으면 이 노드는 멈췄다)
    const elsewhere = Boolean(cur && sessions[cur]?.work && sessions[cur].work !== plan.work);
    const helperLive = !view.moved && !elsewhere && doers.some(x => !x.agent || x.maybeSession) && running.length > 0;
    const subLive = n.status === 'doing' && !view.closed && (ownLive || helperLive);
    if (subLive) view.subLive = true;
    const said = n.status === 'doing' && !view.closed && !view.moved && last?.who?.session ? quietOf(sessions[last.who.session]?.status) : undefined;
    const quiet = (n.bg || subLive) && said === 'stopped' ? undefined : said;
    if (quiet) view.quiet = quiet;
    if (n.status === 'waiting' && !view.closed && answeredAfter(n.id, plan.work, events, sessions)) view.answered = true;
    // 묻고 나서 그 대화가 답을 받기 전에 다른 작업으로 갔다: 이 질문을 기다리는 대화가 없다 (작업은 aside)
    if (n.status === 'waiting' && !view.closed && !view.answered) {
      const asker = waitSession(n.id, events);
      const there = asker ? sessions[asker]?.work : undefined;
      if (there && there !== plan.work) view.moved = there;
    }
    if (n.status === 'todo' && (n.attempt ?? 0) > 0) view.paused = true;
    if ((n.status === 'doing' || n.status === 'waiting') && (n.after ?? []).some(p => plan.nodes.find(x => x.id === p)?.status !== 'done')) view.early = true;
    if (mine.length) view.spawn = mine[mine.length - 1];
    if (redos.has(n.id)) view.redo = redos.get(n.id);
    if (added.has(n.id)) view.added = true;
    return view;
  });

  const counts = { total: nodes.length, todo: 0, doing: 0, waiting: 0, blocked: 0, done: 0 };
  for (const n of nodes) counts[n.status] += 1;
  // 작업의 상태는 살아 있는 세션이 하는 노드로 정한다. 닫힌 세션이 남긴 "응답 대기"가 목록 맨 위에 붙어 있지 않게.
  // 다른 작업으로 간 세션이 남긴 "작업 중"도 세지 않는다
  const alive = (status: NodeStatus) => nodes.some(n => n.status === status && !n.closed && !n.moved && !n.answered);
  // 하는 노드를 하던 세션이 모두 일을 멈췄으면 응답 대기다. 하나라도 일하고 있거나 알 수 없으면 작업 중으로 둔다
  const doing = nodes.filter(n => (n.status === 'doing' || n.answered) && !n.closed && !n.moved);
  const quiet: Quiet | undefined =
    alive('waiting') || alive('blocked') || !doing.length || doing.some(n => !n.quiet) ? undefined
    : doing.some(n => n.quiet === 'asking') ? 'asking' : 'stopped';
  const base: WorkState | null =
    alive('waiting') ? 'waiting'
    : alive('blocked') ? 'blocked'
    : alive('doing') || doing.length ? (quiet ? 'waiting' : 'doing')
    : nodes.some(n => n.closed) ? 'stalled'
    : counts.total > 0 && counts.done === counts.total ? 'done'
    : null;
  // 하는 노드가 없다: 앞 노드를 끝내고 다음 노드를 아직 시작하지 않았다. 그 작업에 붙어 있는 세션이 지금 하는 일로 정한다
  const attached = base ? undefined : betweenOf(plan.work, sessions, closed);
  // 서브에이전트가 계획을 적은 작업에는 세션이 붙지 않는다: 붙은 세션이 없어도 마지막으로 이 작업에 적은 서브에이전트가 아직 돌면 작업 중이다
  // (노드를 끝내고 다음 노드를 시작하기 전, 계획을 적고 첫 노드를 시작하기 전)
  const handRuns = attached === 'gone' && lastHandRuns(events, sessions, closed);
  const between: Between | undefined = handRuns ? 'working' : attached;
  // 그 작업에 붙어 있는 세션이 뒤에서 도는 서브에이전트를 기다린다: 보기가 세션 상태를 새로 볼 때(멈춤) 이것을 보고 작업 중으로 둔다
  const subLive = handRuns || (between ? Object.entries(sessions).some(([key, s]) => s.work === plan.work && !closed.has(key) && s.agents?.length) : false);
  // 맡은 세션이 없다: 이 작업을 직접 한 세션(계획이나 노드를 서브에이전트 없이 적은 세션) 중 가장 늦게 적은, 살아 있는 세션이 다른 작업에 붙어 있으면 그리로 간 것이다.
  // 다른 작업의 세션이 서브에이전트로 노드 하나를 도운 것은 따르지 않는다
  const movedTo = between === 'gone' ? movedOf(plan.work, events, sessions, closed) : undefined;
  // 대화가 다른 작업으로 넘어갔으면 끊긴 것(stalled)이 아니라 치워 둔 것(aside)이다
  const state: WorkState = base ?? (movedTo ? 'aside' : BETWEEN_STATE[between!]);

  // 새 결과: 마지막 노드가 끝난 뒤로 사람이 보지 않았다. 이 기능이 생기기 전에 끝난 작업은 본 것으로 친다
  let unread = false;
  if (state === 'done' && resultsFrom) {
    const finishedAt = events.filter(e => e.type === 'node' && e.status === 'done').at(-1)?.at;
    const viewedAt = events.filter(e => e.type === 'viewed').at(-1)?.at;
    unread = Boolean(finishedAt && finishedAt >= resultsFrom && (!viewedAt || viewedAt < finishedAt));
  }

  // 보관: 마지막 보관·꺼내기가 보관이고, 그 뒤로 작업에 일어난 일이 없다 (본 것과 문제 표시는 작업에 일어난 일이 아니다)
  const shelf = events.filter(e => SHELF.has(e.type)).at(-1);
  const archived = shelf?.type === 'archive' && !events.some(e => e.at > shelf.at && !SHELF.has(e.type) && !NOTES.has(e.type) && !isLeft(e));

  const planEvents = events.filter((e): e is Event & { type: 'plan' } => e.type === 'plan');
  // 보관하고 꺼낸 것은 작업이 바뀐 때로 치지 않는다 (끝난 때와 오래된 작업 접기가 그대로다)
  const real = events.filter(e => !SHELF.has(e.type) && !isLeft(e));
  const lastAt = real.length ? real[real.length - 1].at : plan.updatedAt;
  return {
    work: plan.work,
    title: plan.title,
    request: plan.request,
    cwd: plan.cwd,
    createdAt: plan.createdAt,
    updatedAt: lastAt > plan.updatedAt ? lastAt : plan.updatedAt,
    state,
    ...(between ? { between } : {}),
    ...(subLive ? { subLive: true } : {}),
    ...(movedTo ? { movedTo } : {}),
    ...(quiet ? { quiet } : {}),
    ...(unread ? { unread: true } : {}),
    ...(archived ? { archived: true } : {}),
    spentMs: unionMs(spans),
    nodes,
    edges: plan.nodes.flatMap(n => n.after.filter(a => byId.has(a)).map(a => ({ from: a, to: n.id }))),
    // 닫힌 세션과 다른 작업으로 간 세션이 남긴 열린 구간은 거기서 끝낸다 (타임라인에서 지금까지 늘어나지 않게)
    timeline: timelineOf(plan, events, { closed, moved: new Set(nodes.filter(n => n.moved).map(n => n.id)) }),
    changes: planEvents.map(e => ({ at: e.at, by: e.by, why: e.why, first: Boolean(e.first), added: e.added, removed: e.removed, changed: e.changed, shapes: e.shapes ?? [], edits: e.edits ?? [] })),
    // 뺀 노드의 id는 다시 쓰지 않는다 (muwi add·plan이 받지 않는다). 그래서 빠진 노드는 계획에 다시 나오지 않는다
    // 지금 계획에 있는 노드는 빼지 않는다 (같은 id를 다시 쓰는 것을 막기 전에 만든 작업)
    gone: planEvents.flatMap(e => (e.gone ?? []).filter(g => !byId.has(g.id)).map(g => ({ at: e.at, id: g.id, title: g.title, status: g.status, ...(e.why ? { why: e.why } : {}) }))),
    flags: flags.map(f => ({ at: f.at, node: f.node, text: f.text })),
    outside,
    compacts: events.filter(e => e.type === 'session' && e.what === 'compact').map(e => ({ at: e.at, session: e.session })),
    sessions,
    lead: planEvents[0]?.session ?? null,
    helpers: {
      sessions: new Set(nodes.flatMap(n => n.tries).map(t => (t.who?.kind === 'session' ? t.who.session : undefined)).filter(Boolean)).size,
      subagents: seenAgents.size,
    },
    counts,
  };
}

/**
 * 사건 기록만으로 노드마다 지금 상태와 회차를 다시 만든다 (계획에서 빠진 노드는 없다).
 * plan.json의 status·attempt는 이것과 같아야 한다. 노드의 상태는 markNode가 같은 잠금 안에서 plan.json과 사건(node)에 함께 적고,
 * 노드가 생기고 빠지는 것은 savePlan이 plan.json과 사건(plan)에 함께 적는다. plan.json은 지금 상태를 빨리 읽으려는 것이고 이력은 사건 기록에 있다
 */
export function replayNodes(events: Event[]): Map<string, { status: NodeStatus; attempt?: number }> {
  const nodes = new Map<string, { status: NodeStatus; attempt?: number }>();
  for (const e of events) {
    if (e.type === 'plan') {
      for (const id of e.added) if (!nodes.has(id)) nodes.set(id, { status: 'todo' });
      for (const id of e.removed) nodes.delete(id);
    } else if (e.type === 'node' && nodes.has(e.node)) {
      nodes.set(e.node, { status: e.status, ...(e.attempt ? { attempt: e.attempt } : {}) });
    }
  }
  return nodes;
}

/** 구간들을 겹침 없이 더한 길이 (ms). 나란히 한 노드의 시간을 두 번 세지 않는다 */
export function unionMs(spans: [number, number][]): number {
  let total = 0, end = -Infinity;
  for (const [from, to] of [...spans].sort((a, b) => a[0] - b[0])) {
    if (to <= end) continue;
    total += to - Math.max(from, end);
    end = to;
  }
  return total;
}

/** 하는 노드가 없는 작업에서, 그 작업에 지금 붙어 있는 (닫히지 않은) 세션이 하는 일 */
/**
 * 기다린다고 적은 뒤 사람이 답했나: 기다림을 적은 세션에 사람이 그 뒤에 말을 걸었고(새 차례), 그 세션이 지금도 이 작업에서 일한다.
 * - 기다림을 적은 그 차례는 답이 아니다: 질문을 띄우는 중이거나 같은 차례에서 다른 일을 이어 하는 중이다 (터미널은 그동안에도 working이다)
 * - 세션이 다른 작업으로 갔으면 답한 것이 아니다 ("B 먼저 해"): 이 작업은 여전히 사람을 기다린다
 * - 지금 세션이 입력을 기다리거나(blocked) 멈췄으면 답을 받고 일하는 중이 아니다
 * 질문 창(AskUserQuestion)으로 받은 답은 새 차례가 아니라서 여기서 알 수 없다: AI가 다음 start를 적을 때까지 그대로 기다림으로 둔다 (보여 주는 쪽으로 틀린다)
 */
/** 노드의 마지막 기록이 기다림이면 그 기록 */
function lastWait(node: string, events: Event[]): Event | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e.type !== 'node' || e.node !== node) continue;
    return e.status === 'waiting' ? e : undefined;
  }
  return undefined;
}

/** 기다림을 적은 세션 */
const waitSession = (node: string, events: Event[]): string | undefined => lastWait(node, events)?.session;

function answeredAfter(node: string, work: string, events: Event[], sessions: Record<string, SessionInfo>): boolean {
  const wait = lastWait(node, events);
  const s = wait?.session ? sessions[wait.session] : undefined;
  if (!wait || !s?.promptAt || Date.parse(s.promptAt) <= Date.parse(wait.at)) return false;
  if (s.work && s.work !== work) return false;
  return !s.status || s.status === 'working';
}

function betweenOf(work: string, sessions: Record<string, SessionInfo>, closed: Map<string, number>): Between {
  const mine = Object.entries(sessions).filter(([key, s]) => s.work === work && !closed.has(key)).map(([, s]) => s);
  if (!mine.length) return 'gone';
  if (mine.some(s => s.status === 'working')) return 'working';
  if (mine.some(s => s.status === 'blocked')) return 'asking';
  // 차례를 끝낸 세션이 뒤에서 도는 서브에이전트를 기다린다 (노드를 끝내고 다음 일을 맡겼다). 끝나면 세션이 알아서 이어 간다
  if (mine.some(s => s.agents?.length)) return 'working';
  if (mine.some(s => s.status)) return 'stopped';
  return 'unknown';
}

/**
 * 이 작업에 마지막으로 적은 서브에이전트가 그 세션에서 아직 도는가 (그 세션은 닫히지 않았다). 서브에이전트가 적은 계획(sub에 그 id)과
 * 서브에이전트가 시작한 회차의 기록(시작의 agent와 후보 maybe)을 본다. 세션이 직접 한 회차의 기록이 마지막이면 아니다.
 * 서브에이전트라고만 밝힌 계획(sub가 true)과 그 밖의 계획 바꾸기(muwi add 등. 누가 했는지 모른다)는 보지 않는다
 */
function lastHandRuns(events: Event[], sessions: Record<string, SessionInfo>, closed: Map<string, number>): boolean {
  const starters = new Map<string, string[]>();
  let hands: string[] = [];
  let session: string | undefined;
  for (const e of events) {
    if (!e.session) continue;
    if (e.type === 'plan') {
      if (typeof e.sub !== 'string') continue;
      hands = [e.sub];
    } else if (e.type === 'node') {
      const attempt = `${e.node}#${e.attempt ?? 1}`;
      if (e.status === 'doing') starters.set(attempt, e.agent ? [e.agent, ...(e.maybe ?? [])] : []);
      hands = starters.get(attempt) ?? [];
    } else continue;
    session = e.session;
  }
  const running = session && !closed.has(session) ? (sessions[session]?.agents ?? []) : [];
  return hands.some(a => running.includes(agentName(a)));
}

/** 이 작업을 직접 한 세션 중 가장 늦게 적은, 살아 있는 세션이 지금 붙어 있는 다른 작업. 없으면 undefined */
function movedOf(work: string, events: Event[], sessions: Record<string, SessionInfo>, closed: Map<string, number>): string | undefined {
  // 직접 한 세션: 계획을 적었거나, 서브에이전트 없이 회차를 시작했다. 서브에이전트는 시작할 때만 표시(agent)가 붙으므로
  // 끝·응답 대기·막힘 줄은 그 회차를 누가 시작했는지로 가른다 (다른 작업의 세션이 서브에이전트로 도운 노드를 그 세션이 한 것으로 보지 않게)
  const byAgent = new Map<string, boolean>();
  const last = new Map<string, number>();
  events.forEach((e, i) => {
    if (!e.session) return;
    // 서브에이전트가 적은 계획은 세션이 직접 한 일이 아니다 (세션은 그 작업에 붙지 않았다)
    if (e.type === 'plan') return void (e.sub ? undefined : last.set(e.session, i));
    if (e.type !== 'node') return;
    const attempt = `${e.node}#${e.attempt ?? 1}`;
    if (e.status === 'doing') byAgent.set(attempt, Boolean(e.agent));
    if (e.status === 'doing' ? !e.agent : !byAgent.get(attempt)) last.set(e.session, i);
  });
  return [...last]
    .filter(([key]) => !closed.has(key) && sessions[key]?.work && sessions[key].work !== work)
    .sort((a, b) => b[1] - a[1])
    .map(([key]) => sessions[key].work)[0];
}

/** 이 작업을 한 대화들: 계획을 낸 대화 먼저, 나머지는 최근에 본 순 */
function talksOf(v: WorkView): string[] {
  const rest = Object.entries(v.sessions).filter(([k]) => k !== v.lead).sort((a, b) => (b[1].seenAt ?? '').localeCompare(a[1].seenAt ?? '')).map(([k]) => k);
  return v.lead ? [v.lead, ...rest] : rest;
}

/** 사건 기록에 나온 세션들의 정보를 세션 파일에서 읽는다 */
export function sessionsOf(dir: string, events: Event[]): Record<string, SessionInfo> {
  const out: Record<string, SessionInfo> = {};
  for (const e of events) {
    const key = e.session;
    if (!key || out[key]) continue;
    const s = readSession(dir, key);
    out[key] = {
      label: sessionLabel(s, key),
      tool: s?.tool ?? 'unknown',
      ...(s?.terminal ? { terminal: s.terminal } : {}),
      ...(s?.pane ? { pane: s.pane } : {}),
      ...(s?.seenAt ? { seenAt: s.seenAt } : {}),
      ...(s?.cwd ? { cwd: s.cwd } : {}),
      ...(s?.model ? { model: s.model } : {}),
      ...(s?.native ? { native: s.native } : {}),
      ...(s?.work ? { work: s.work } : {}),
      ...(s?.turn === 'working' && s.turnAt ? { promptAt: s.turnAt } : {}),
    };
    const running = runningAgents(dir, key);
    if (running.length) out[key].agents = running;
  }
  return out;
}

export function loadView(dir: string, work: string, env: NodeJS.ProcessEnv = process.env): WorkView | null {
  const plan = readPlan(dir, work);
  if (!plan) return null;
  const events = readEvents(dir, work);
  const sessions = sessionsOf(dir, events);
  // 끝나지 않은 노드가 있을 때만 본다: 세션이 닫혔는지, 살아 있으면 지금 무얼 하는지. 다 끝난 작업은 볼 것이 없다
  const open = plan.nodes.some(n => n.status !== 'done');
  const live = open ? sessionStates(dir, Object.keys(sessions), env) : { closed: new Map<string, number>(), status: new Map<string, string>() };
  for (const [key, status] of live.status) if (sessions[key]) sessions[key].status = status;
  return buildView(plan, events, sessions, clock.now().getTime(), live.closed, resultsSince(dir));
}

const ORDER: Record<WorkState, number> = { waiting: 0, blocked: 1, doing: 2, aside: 3, stalled: 4, done: 5 };
/** 보관하고 꺼낸 사건 */
const SHELF: ReadonlySet<string> = new Set(['archive', 'unarchive']);
/** 사람이 남긴 표시: 작업에 일어난 일이 아니라서 보관한 작업을 목록으로 되돌리지 않는다 */
const NOTES: ReadonlySet<string> = new Set(['viewed', 'flag']);
/** 세션이 이 작업을 떠났다. 작업에 일어난 일이 아니다 (보관한 작업을 꺼내지 않고, 작업이 바뀐 때로 치지 않는다) */
const isLeft = (e: Event) => e.type === 'session' && e.what === 'left';

/** 이만큼 지나도록 바뀐 것이 없으면 "지난 작업"으로 접는다. 지우지는 않는다 */
export const PAST_DAYS = 7;

export type WorkSummary = Pick<WorkView, 'work' | 'title' | 'request' | 'state' | 'between' | 'subLive' | 'movedTo' | 'quiet' | 'unread' | 'archived' | 'createdAt' | 'updatedAt' | 'counts' | 'spentMs'> & {
  /** 이 작업을 한 대화(세션)들: 계획을 낸 대화 먼저, 나머지는 최근에 본 순. 보기가 누를 때 그 대화로 간다 */
  talks?: string[];
  /** 이 작업의 저장소 이름 (muwi board가 계획의 폴더로 찾아 붙인다) */
  project?: string;
  /** 계획을 적은 세션의 폴더 (muwi board가 붙인다. 보기가 멀티플렉서의 공간과 짝짓는 데 쓴다) */
  cwd?: string;
  /**
   * 지금 눈여겨볼 노드들: 사람을 기다리는 것, 막힌 것, 하는 중인 것. closed: 그 노드를 하던 세션이 닫혔다.
   * quiet: 그 노드를 하던 세션이 일을 멈췄다. moved: 그 노드를 하던 세션이 간 다른 작업.
   * terminal: 그 세션의 터미널 (보기가 지금 상태를 다시 볼 때 쓴다)
   */
  active: { id: string; title: string; status: NodeStatus; note?: string; bg?: { note: string; at: string }; closed?: boolean; quiet?: Quiet; answered?: boolean; subLive?: boolean; moved?: string; terminal?: string }[];
  /** 지난 작업: 끝났거나 멈춘 채로 오래됐다. 목록에서 접어 둔다 */
  past: boolean;
  /** 이 작업으로 갈 때 열 터미널 (터미널 연결이 알려 준 주소). 모르면 없다 */
  terminal?: string;
  /** 이 작업을 넘긴 봇 (muwi bot hand). muwi board만 채운다 */
  bot?: string;
};

const URGENT: Partial<Record<NodeStatus, number>> = { waiting: 0, blocked: 1, doing: 2 };

/**
 * 이 작업으로 갈 때 열 터미널: 사람을 기다리는 노드 → 막힌 노드 → 하는 노드를 하는 세션,
 * 그런 노드가 없으면 계획을 낸 세션, 그다음 가장 최근에 본 세션. 세션이 닫힌 노드는 건너뛴다
 */
export function terminalOf(v: Pick<WorkView, 'nodes' | 'sessions' | 'lead'>): string | undefined {
  const live = v.nodes
    .filter(n => URGENT[n.status] !== undefined && !n.closed && n.session)
    .sort((a, b) => URGENT[a.status]! - URGENT[b.status]!);
  for (const n of live) {
    const t = v.sessions[n.session!]?.terminal;
    if (t) return t;
  }
  const lead = v.lead ? v.sessions[v.lead]?.terminal : undefined;
  if (lead) return lead;
  return Object.values(v.sessions)
    .filter(s => s.terminal)
    .sort((a, b) => (b.seenAt ?? '').localeCompare(a.seenAt ?? ''))[0]?.terminal;
}

/** 모든 작업을 급한 순서로: 응답 대기 → 막힘 → 새 결과(끝났는데 안 봄) → 작업 중 → 멈춤 → 끝. 같은 상태면 최근 것이 위 */
export function loadBoard(dir: string, env: NodeJS.ProcessEnv = process.env): { works: WorkSummary[]; errors: { work: string; message: string }[] } {
  const works: WorkSummary[] = [];
  const errors: { work: string; message: string }[] = [];
  const now = clock.now().getTime();
  // 터미널마다 지금 그 터미널을 쓰는 세션. 목록의 노드에 터미널을 붙이는 것은 그 세션의 노드일 때만이다 (보기가 그 터미널의 상태를 그 노드에 붙인다)
  const owners = terminalOwners(dir);
  for (const work of listWorks(dir)) {
    try {
      const v = loadView(dir, work, env);
      if (!v) continue;
      // 살아 있는 세션이 하고 있는 작업은 오래돼도 접지 않는다
      // 세션이 무얼 하는지 모르는 작업도 오래 그대로면 접는다
      const still = v.state === 'done' || v.state === 'stalled' || v.state === 'aside' || v.between === 'unknown';
      const terminal = terminalOf(v);
      works.push({
        work: v.work,
        title: v.title,
        request: v.request,
        state: v.state,
        ...(v.between ? { between: v.between } : {}),
        ...(v.subLive ? { subLive: true } : {}),
        ...(v.movedTo ? { movedTo: v.movedTo } : {}),
        ...(v.quiet ? { quiet: v.quiet } : {}),
        talks: talksOf(v),
        ...(v.unread ? { unread: true } : {}),
        ...(v.archived ? { archived: true } : {}),
        // 만든 때: 보기가 작업을 늘 같은 순서로 늘어놓을 때 쓴다 (그래프 칸의 지도 줄)
        createdAt: v.createdAt,
        updatedAt: v.updatedAt,
        counts: v.counts,
        spentMs: v.spentMs,
        active: v.nodes
          .filter(n => n.status === 'waiting' || n.status === 'blocked' || n.status === 'doing')
          .map(n => {
            const at = n.session ? v.sessions[n.session]?.terminal : undefined;
            return {
              id: n.id, title: n.title, status: n.status, ...(n.note ? { note: n.note } : {}), ...(n.bg ? { bg: n.bg } : {}), ...(n.closed ? { closed: true } : {}),
              ...(n.quiet ? { quiet: n.quiet } : {}), ...(n.answered ? { answered: true } : {}), ...(n.subLive ? { subLive: true } : {}), ...(n.moved ? { moved: n.moved } : {}),
              ...((n.status === 'doing' || n.answered) && !n.closed && !n.moved && at && (!owners[at] || owners[at] === n.session) ? { terminal: at } : {}),
            };
          }),
        // 아직 안 본 결과는 오래돼도 접지 않는다
        // 보관한 작업은 지난 작업으로 접지 않고 보관함에 둔다
        past: still && !v.unread && !v.archived && now - Date.parse(v.updatedAt) > PAST_DAYS * 86_400_000,
        ...(terminal ? { terminal } : {}),
      });
    } catch (e: any) {
      errors.push({ work, message: e?.message ?? String(e) });
    }
  }
  // 새 결과는 막힘 다음, 작업 중보다 위 (사람이 볼 일이다)
  const rank = (w: WorkSummary) => (w.unread ? ORDER.blocked + 0.5 : ORDER[w.state]);
  works.sort((a, b) => rank(a) - rank(b) || (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
  return { works, errors };
}
