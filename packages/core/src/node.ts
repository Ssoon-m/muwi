// 노드의 상태를 적는다. muwi node 명령과, 맡긴 새 세션이 떴을 때의 훅이 같이 쓴다.
// 시작할 때 "몇 번째 회차인지"와 "누가 하는지"를 계획에 적어 둔다. 훅이 읽은 skill을 기록할 때 이것을 보고 노드를 같이 적는다.
import crypto from 'node:crypto';
import { markAgent, readSession, startingKey, touchSession, type Session } from './session.ts';
import { appendEvent, clock, nowIso, readEvents, readPlan, withLock, workDir, writePlan } from './store.ts';
import type { NodeStatus, Plan, PlanNode } from './store.ts';

/** 서브에이전트가 "곧 시작한다"고 훅이 적어 둔 것을 얼마 동안 믿을지 */
const STARTING_MS = 120_000;

/**
 * 훅이 적어 둔, 이 노드를 "곧 시작한다"는 항목의 이름과 그 서브에이전트 (도구의 훅이 서브에이전트를 알려 줄 때만 있다).
 * 오래된 항목은 서브에이전트를 믿지 않는다 (이름은 돌려준다: 시작하면서 치운다).
 * 훅은 명령을 보고 작업을 짐작한다 (--work를 변수로 줬다 등은 알 수 없다). 이 작업의 것이 없으면 같은 노드 id로 적힌 새 항목이 하나뿐일 때 그것으로 본다
 */
function startingFor(session: Session | null | undefined, work: string, id: string): { name: string; agent?: string } | undefined {
  const all = session?.starting ?? {};
  const fresh = (name: string) => clock.now().getTime() - Date.parse(all[name].at) < STARTING_MS;
  let name: string | undefined = startingKey(work, id);
  if (!all[name]) {
    const same = Object.keys(all).filter(k => k.endsWith(`/${id}`) && fresh(k));
    name = same.length === 1 ? same[0] : undefined;
  }
  return name ? { name, ...(fresh(name) ? { agent: all[name].agent } : {}) } : undefined;
}

const startingAgent = (dir: string, key: string | null, work: string, id: string) => (key ? startingFor(readSession(dir, key), work, id)?.agent : undefined);

/**
 * 이 명령을 서브에이전트가 실행했는가. 서브에이전트는 세션 id가 부모와 같아서 명령만으로는 구분할 수 없다.
 *   - 스스로 밝혔다 (muwi node <id> start --sub). 어떤 도구에서든 된다
 *   - 훅이 방금 알려 줬다 (서브에이전트를 알려 주는 도구)
 *   - 서브에이전트가 맡은 노드의 상태를 적는다
 * 서브에이전트의 명령은 부모 세션이 붙은 작업을 바꾸지 않고, 부모에게 갈 말(바뀐 지침)을 받지 않는다
 */
export function fromSubagent(dir: string, work: string, id: string, key: string | null, sub = false): boolean {
  if (sub || startingAgent(dir, key, work, id)) return true;
  const by = readPlan(dir, work)?.nodes.find(n => n.id === id)?.by;
  return Boolean(by?.agent && by.session === key);
}

/**
 * 지금 회차를 시작한 이 세션의 서브에이전트. 하는 중이면 계획에 적혀 있고(by), 기다리거나 멈춘 뒤에는 지워졌으므로
 * 이 회차의 마지막 시작 기록에서 읽는다. 세션이 직접 시작했거나 다른 세션이 시작했으면 없다
 */
function attemptAgent(dir: string, work: string, node: PlanNode, key: string | null): string | undefined {
  if (node.by) return node.by.session === key ? node.by.agent : undefined;
  const attempt = node.attempt ?? 1;
  const last = readEvents(dir, work).findLast(e => e.type === 'node' && e.node === node.id && e.status === 'doing');
  return last?.type === 'node' && last.session === key && (last.attempt ?? 1) === attempt ? last.agent : undefined;
}

/**
 * 노드의 상태를 바꾸고 사건 기록에 한 줄 남긴다. 작업이나 노드가 없으면 null.
 * 순서는 보지 않는다. 앞 노드가 끝나지 않아도 시작할 수 있고, 그렇게 시작했다고 따로 말하지 않는다
 * (그래프는 계획 그대로, 실제로 한 순서는 타임라인에 나온다).
 *
 * 회차: 처음 시작하거나, 끝냈거나 막혔던 노드를 다시 시작하면 새 회차다.
 * 기다리다 이어 하거나, 잠시 멈췄다(pause) 다시 하거나, 하는 중에 다른 쪽이 이어받는 것은 같은 회차다.
 */
export function markNode(dir: string, work: string, id: string, status: NodeStatus, note: string | undefined, key: string | null, env: NodeJS.ProcessEnv = process.env, o: { sub?: boolean; why?: string } = {}): Plan | null {
  // 서브에이전트가 시작하는 것이면 훅이 방금 그 서브에이전트를 적어 뒀다 (명령에서는 세션 id가 같아 구분할 수 없다).
  // 훅이 알려 주지 않는 도구에서는 서브에이전트가 스스로 밝힌다 (--sub). 그때는 이름을 지어 준다
  const session = key ? readSession(dir, key) : null;
  const pending = status === 'doing' ? startingFor(session, work, id) : undefined;
  const hooked = pending?.agent;
  const declared = status === 'doing' && o.sub && !hooked;

  const plan = withLock(workDir(dir, work), () => {
    const plan = readPlan(dir, work);
    const node = plan?.nodes.find(n => n.id === id);
    if (!plan || !node) return null;
    const at = nowIso();
    const before = node.status;
    // 기다리다 이어 하거나, 잠시 멈췄던 노드(시작한 적이 있는데 아직으로 돌아간 노드)를 다시 하거나, 하는 중에 다시 적는 것은 같은 회차다
    const resume = status === 'doing' && (before === 'waiting' || before === 'doing' || (before === 'todo' && (node.attempt ?? 0) > 0));
    // 서브에이전트가 같은 회차를 이어 시작하면(근거를 붙여 다시 적기, 기다리다 이어 하기) 그 회차를 시작한 서브에이전트로 적는다. 새 이름을 짓지 않는다
    const previous = declared && resume ? attemptAgent(dir, work, node, key) : undefined;
    const agent = hooked ?? (declared ? previous ?? `sub-${crypto.randomBytes(4).toString('hex')}` : undefined);
    const same = before === status && (node.note ?? undefined) === (status === 'doing' ? undefined : note);
    node.status = status;
    // 백그라운드 기다림은 그 노드의 다음 기록에서 풀린다 (이어 하든, 끝내든, 묻든)
    delete node.bg;
    if (status === 'doing' || status === 'todo') delete node.note;
    else if (note) node.note = note;
    else delete node.note;
    if (status === 'doing') {
      // 시작을 적지 않고 끝냈거나 막혔던 노드는 회차가 적혀 있지 않지만 한 번 한 것이다 (그 기록은 1회차로 읽는다). 다시 하면 2회차다
      const done = node.attempt ?? (before === 'done' || before === 'blocked' ? 1 : 0);
      node.attempt = resume ? (node.attempt ?? 1) : done + 1;
      node.by = { session: key, ...(agent ? { agent } : {}), at };
    } else delete node.by;
    plan.updatedAt = at;
    writePlan(dir, plan);
    // 같은 상태를 다시 적어도 사건은 남긴다. 다른 쪽이 이어받은 것일 수 있고, 판단의 근거(why)를 덧붙인 것일 수 있다
    if (!same || status === 'doing' || o.why) {
      appendEvent(dir, work, {
        type: 'node', node: id, status,
        ...(node.note ? { note: node.note } : {}),
        ...(node.attempt ? { attempt: node.attempt } : {}),
        ...(o.why ? { why: o.why } : {}),
        // 시작할 때의 모델을 노드에 적어 둔다. 세션이 도중에 모델을 바꿔도 앞에서 한 노드의 기록은 그대로 남는다.
        // 서브에이전트는 세션과 다른 모델을 쓸 수 있어서 세션의 모델로 적지 않는다
        ...(status === 'doing' ? { ...(agent ? { agent } : {}), ...(declared ? { declared: true } : {}), seen: Boolean(session?.hooked), ...(!agent && session?.model ? { model: session.model } : {}) } : {}),
      }, key, at);
    }
    return plan;
  });

  // 서브에이전트가 직접 시작했으면 그 서브에이전트의 노드로 적어 둔다. 그 뒤에 읽는 skill이 이 노드에 붙는다
  if (plan && key && pending) {
    const node = plan.nodes.find(n => n.id === id);
    // 지금 값에서 이 노드의 것만 지운다 (그사이 다른 서브에이전트가 적은 것을 덮지 않게)
    touchSession(dir, key, old => {
      const starting = { ...(old?.starting ?? {}) };
      delete starting[pending.name];
      const agents = hooked && node ? { ...(old?.agents ?? {}), [hooked]: { work, node: id, attempt: node.attempt ?? 1, own: true } } : undefined;
      return { starting, ...(agents ? { agents } : {}) };
    }, env);
    // 노드를 시작했으니 그 서브에이전트는 돌고 있다. 뜬 것을 놓쳤을 수 있어서(muwi를 업데이트하기 전에 떴다 등) 여기서도 적는다
    if (hooked && node) markAgent(dir, key, hooked, true);
  }
  return plan;
}

/**
 * 하는 중인 노드에 "백그라운드에서 도는 일을 기다림"을 적는다 (muwi node <id> bg "<기다리는 것>").
 * 세션이 백그라운드 작업(e2e, 빌드)을 띄워 두고 말을 마쳐도 그 노드는 멈춘 것이 아니다. 끝나면 세션이 알아서 이어 간다.
 * 그 노드에 다음 기록(start, done, wait, block, pause)이 오면 풀린다 (markNode). 노드가 없으면 'missing', 하는 중이 아니면 'idle'
 */
export function markBg(dir: string, work: string, id: string, note: string, key: string | null): Plan | 'missing' | 'idle' {
  return withLock(workDir(dir, work), () => {
    const plan = readPlan(dir, work);
    const node = plan?.nodes.find(n => n.id === id);
    if (!plan || !node) return 'missing';
    if (node.status !== 'doing') return 'idle';
    const at = nowIso();
    node.bg = { note, at };
    plan.updatedAt = at;
    writePlan(dir, plan);
    appendEvent(dir, work, { type: 'bg', node: id, note, ...(node.attempt ? { attempt: node.attempt } : {}) }, key, at);
    return plan;
  });
}
