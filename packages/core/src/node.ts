// 노드의 상태를 적는다. muwi node 명령과, 맡긴 새 세션이 떴을 때의 훅이 같이 쓴다.
// 시작할 때 "몇 번째 회차인지"와 "누가 하는지"를 계획에 적어 둔다. 훅이 읽은 skill을 기록할 때 이것을 보고 노드를 같이 적는다.
import crypto from 'node:crypto';
import { ANY_WORK, PLAN_NODE, UNREAD_NODE, pendingStarts, readSession, runningAgents, selfMaybe, takeStarting, touchSession, type PendingStart } from './session.ts';
import { appendEvent, nowIso, readEvents, readPlan, withLock, workDir, writePlan } from './store.ts';
import type { NodeStatus, Plan, PlanNode } from './store.ts';

/**
 * 이 시작이 쓸 수 있는 "곧 시작한다" 항목들, 쓸 순서대로 (훅이 명령을 실행하기 전에 적어 둔 것, session.ts의 addStarting).
 * 이 작업의 그 노드 항목을 먼저 쓰고, 없으면 작업을 모르고 적은 항목(*: 반복문으로 여러 작업의 노드를 시작한다)을 쓴다.
 * 같은 자리에서는 세션 자신의 항목을 먼저 쓴다 (서브에이전트가 남긴 항목이 있어도 세션 자신의 명령은 세션의 것이다).
 * 다만 서브에이전트라고 밝혔으면(--sub) 서브에이전트의 항목만 본다. 같은 쪽의 항목이 여럿이면 먼저 적은 것부터 쓴다
 * (서브에이전트 여럿이 같은 노드를 시작한다)
 */
function startingFor(list: PendingStart[], work: string, id: string, sub: boolean): PendingStart[] {
  const at = (w: string) => list.filter(s => s.work === w && s.node === id);
  const order = (l: PendingStart[]) => (sub ? l.filter(s => s.agent) : [...l.filter(s => !s.agent), ...l.filter(s => s.agent)]);
  return [...order(at(work)), ...order(at(ANY_WORK))];
}

/**
 * 이 명령을 서브에이전트가 실행했는가. 서브에이전트는 세션 id가 부모와 같아서 명령만으로는 구분할 수 없다.
 *   - 스스로 밝혔다 (muwi node <id> start --sub). 어떤 도구에서든 된다
 *   - 훅이 방금 알려 줬다 (서브에이전트를 알려 주는 도구)
 *   - 서브에이전트가 맡은 노드의 상태를 적는다
 * 서브에이전트의 명령은 부모 세션이 붙은 작업을 바꾸지 않고, 부모에게 갈 말(바뀐 지침)을 받지 않는다
 */
export function fromSubagent(dir: string, work: string, id: string, key: string | null, sub = false, start = true): boolean {
  if (sub) return true;
  // 이 시작을 훅이 적어 뒀으면 그것이 누구의 명령인지 안다 (세션 자신의 것이면, 앞 회차를 서브에이전트가 시작했어도 세션이 이어받는 것이다).
  // 시작이 아니면(끝내기, 기다리기) 보지 않는다: 같은 노드를 시작하겠다고 남긴 서브에이전트의 항목이 남아 있어도 세션 자신이 끝낸 것을 서브에이전트의 것으로 읽지 않게
  const pending = key && start ? startingFor(pendingStarts(dir, key), work, id, false)[0] : undefined;
  if (pending) return Boolean(pending.agent);
  const by = readPlan(dir, work)?.nodes.find(n => n.id === id)?.by;
  return Boolean(by?.agent && by.session === key);
}

/**
 * 이 계획(muwi plan --work <작업>)을 서브에이전트가 적는가: 훅이 방금 그 서브에이전트의 명령으로 적어 뒀으면 그 서브에이전트의 id,
 * 그런 항목 없이 스스로 밝혔으면(--sub) true, 세션 자신의 계획이면 false.
 * 서브에이전트가 적는 계획은 세션을 그 작업에 붙이지 않는다. 같은 자리에서는 세션 자신의 항목을 먼저 본다 (--sub면 서브에이전트의 항목만). 쓴 항목은 가져간다
 */
export function planFromSubagent(dir: string, work: string, key: string | null, sub = false): string | boolean {
  const first = key ? startingFor(pendingStarts(dir, key), work, PLAN_NODE, sub)[0] : undefined;
  if (first && first.work !== ANY_WORK) takeStarting(first.file);
  return first?.agent ?? sub;
}

/**
 * 작업을 주지 않은 시작이 쓸 작업: 서브에이전트가 같은 명령의 앞 muwi plan --work X로 정한 작업 (그 계획은 세션을 X에 붙이지 않는다).
 * 세션 자신도 그 노드를 작업 없이 시작하겠다고 남겼으면(이 명령이 계획 없이 갈 작업 fallback, 곧 세션이 붙은 작업이나 *에) 이 명령이 누구의 것인지 모른다:
 * 작업을 주지 않고 fallback으로 가고(세션 자신의 시작은 세션이 붙은 작업이다), 그 서브에이전트들을 그 시작의 후보(maybe)로 준다.
 * 세션 자신의 항목이라도 작업을 준 것(named)과 다른 작업의 것은 세지 않는다: 그 명령의 muwi는 이 명령이 아니다. 서브에이전트라고 밝혔으면(--sub) 세션의 항목을 보지 않는다.
 * 계획한 항목이 여러 작업에 있으면(서브에이전트 여럿이 각자 계획을 적고 같은 id를 시작한다) 이 명령이 누구의 것인지 모른다: 먼저 남긴 것을 쓰고,
 * 다른 서브에이전트들을 그 시작의 후보로 준다 (그중 하나라도 돌면 그 노드를 멈춤으로 보지 않는다)
 */
export function plannedWork(dir: string, id: string, key: string | null, o: { sub?: boolean; fallback?: string } = {}): { work?: string; maybe: string[] } {
  if (!key) return { maybe: [] };
  const list = pendingStarts(dir, key).filter(s => s.node === id);
  const planned = list.filter(s => s.planned && s.agent && s.work !== ANY_WORK);
  if (!planned.length) return { maybe: [] };
  const own = !o.sub && list.some(s => !s.agent && !s.named && (s.work === ANY_WORK || s.work === o.fallback));
  if (own) return { maybe: [...new Set(planned.map(s => s.agent!))] };
  const first = planned[0];
  return { work: first.work, maybe: [...new Set(planned.flatMap(s => (s.agent !== first.agent ? [s.agent!] : [])))] };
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

/** 그 서브에이전트가 자기가 시작한 다른 노드(rec)를 아직 하는 중인가 */
function doingElsewhere(dir: string, agent: string, rec: { work: string; node: string; own: boolean } | undefined, work: string, id: string): boolean {
  if (!rec?.own || (rec.work === work && rec.node === id)) return false;
  const other = readPlan(dir, rec.work)?.nodes.find(n => n.id === rec.node);
  return other?.status === 'doing' && other.by?.agent === agent;
}

/**
 * 노드의 상태를 바꾸고 사건 기록에 한 줄 남긴다. 작업이나 노드가 없으면 null.
 * 순서는 보지 않는다. 앞 노드가 끝나지 않아도 시작할 수 있고, 그렇게 시작했다고 따로 말하지 않는다
 * (그래프는 계획 그대로, 실제로 한 순서는 타임라인에 나온다).
 *
 * 회차: 처음 시작하거나, 끝냈거나 막혔던 노드를 다시 시작하면 새 회차다.
 * 기다리다 이어 하거나, 잠시 멈췄다(pause) 다시 하거나, 하는 중에 다른 쪽이 이어받는 것은 같은 회차다.
 */
export function markNode(dir: string, work: string, id: string, status: NodeStatus, note: string | undefined, key: string | null, env: NodeJS.ProcessEnv = process.env, o: { sub?: boolean; why?: string; maybe?: string[]; took?: { entry?: boolean; agent?: string; unsure?: boolean } } = {}): Plan | null {
  // 서브에이전트가 시작하는 것이면 훅이 방금 그 서브에이전트를 적어 뒀다 (명령에서는 세션 id가 같아 구분할 수 없다).
  // 훅이 알려 주지 않는 도구에서는 서브에이전트가 스스로 밝힌다 (--sub). 그때는 이름을 지어 준다.
  // 항목은 가져간다(지운다): 같은 노드를 둘이 동시에 시작해도 하나씩 가진다. 작업을 모르고 적은 항목(*)은 반복문의 다음 시작도 쓰므로 두고 쓴다
  const session = key ? readSession(dir, key) : null;
  const all = status === 'doing' && key ? pendingStarts(dir, key) : [];
  const candidates = status === 'doing' && key ? startingFor(all, work, id, Boolean(o.sub)) : [];
  // 같은 노드를 시작하겠다고 남긴 서브에이전트가 여럿이면 이 명령이 그중 누구의 것인지 모른다 (명령은 남긴 순서대로 실행되지 않는다:
  // 앞의 것이 권한 확인을 기다리거나 앞 명령이 오래 걸린다). 먼저 남긴 쪽의 것으로 적고, 나머지도 함께 적어 둔다 (그중 하나라도 돌면 멈춤이 아니다).
  // 그때는 항목을 가져가지 않는다: 남의 항목을 가져가면 그쪽의 시작이 항목 없이 세션의 것으로 적힌다. 이 명령의 항목은 명령이 끝나면 훅이 버리고,
  // 남은 쪽의 명령이 실행될 때는 항목이 그쪽 것 하나뿐이라 그쪽의 것으로 적는다
  // 여럿인지는 첫 항목과 같은 자리(그 작업, 또는 *)의 항목으로 본다: 그 작업을 밝힌 항목이 하나면 그것을 쓴다 (* 항목은 가져가지 않는다)
  const first = candidates[0];
  const unsure = Boolean(first?.agent) && new Set(candidates.flatMap(s => (s.agent && s.work === first.work ? [s.agent] : []))).size > 1;
  const pending = unsure ? first : candidates.find(s => s.work === ANY_WORK || takeStarting(s.file));
  const hooked = pending?.agent;
  // 세션 자신의 항목을 썼는데 같은 자리에 서브에이전트의 항목도 있으면, 이 명령이 그 서브에이전트의 것이었을 수 있다
  // (세션 자신의 시작 명령은 앞 명령이 오래 걸리거나 권한 확인을 기다려 아직 실행되지 않았다). 세션의 것으로 적고 그 서브에이전트들을 함께 적어 둔다
  const maybe = hooked
    ? [...new Set(candidates.flatMap(s => (s.agent && s.agent !== hooked ? [s.agent] : [])))]
    : pending ? [...new Set(candidates.flatMap(s => (s.agent && s.work === pending.work ? [s.agent] : [])))] : [];
  // 쓴 항목이 없는데, 훅이 읽지 못한 꼴로 muwi 시작일 수 있는 명령을 지금 실행하는 서브에이전트가 있다 (세션 자신의 그런 명령은 없다):
  // 이 시작은 그 서브에이전트의 것일 수 있다 (eval '…'로 시작하며 --sub를 빠뜨렸다). 세션의 것으로 적고 그 서브에이전트들을 후보로 함께 적는다
  const unreadOnly = status === 'doing' && !pending && !o.sub && !all.some(s => s.node === UNREAD_NODE && !s.agent)
    ? [...new Set(all.flatMap(s => (s.node === UNREAD_NODE && s.agent ? [s.agent] : [])))]
    : [];
  // 부른 쪽에 실제로 쓴 항목을 알린다 (muwi node … start가 세션을 그 작업에 붙일지 이것으로 가른다).
  // unsure: 세션 자신의 항목을 썼는데 같은 자리에 서브에이전트의 항목도 있거나, 쓴 항목 없이 읽지 못한 서브에이전트의 명령이 돈다 (누구의 시작인지 모른다)
  if (o.took) {
    o.took.entry = Boolean(pending);
    o.took.agent = hooked;
    o.took.unsure = (!hooked && maybe.length > 0) || unreadOnly.length > 0;
  }
  // 서브에이전트의 항목을 썼는데 같은 노드에 세션 자신의 항목(그 작업이나 *)도 있으면, 이 명령이 세션 자신의 것이었을 수 있다
  // (서브에이전트의 시작 명령이 권한 확인을 기다리는 사이 세션이 작업을 명령으로 알 수 없는 반복문으로 같은 노드를 시작했다).
  // 서브에이전트의 것으로 적고 세션도 후보라고 적어 둔다: 그 세션이 띄운 서브에이전트가 하나라도 돌면 멈춤이 아니다 (--sub로 밝혔으면 세션의 항목을 보지 않는다).
  // 세션 자신의 항목을 이미 버렸어도(셸에서 떼어 낸 명령, 끊긴 차례) 그 시작이 나중에 실행될 수 있으면 같다 (keepSelfMaybe).
  // 세션 자신이 muwi 시작처럼 보이는데 읽지 못한 명령을 지금 실행해도 같다 (eval '…' 등. 세션의 UNREAD_NODE 항목)
  const maybeSession = Boolean(hooked) && !o.sub && (candidates.some(s => !s.agent) || all.some(s => s.node === UNREAD_NODE && !s.agent) || (Boolean(key) && selfMaybe(dir, key!, work, id)));
  const declared = status === 'doing' && o.sub && !hooked;
  // 훅이 서브에이전트를 알려 주는 도구인데 이 시작의 항목이 없다 (훅이 읽지 못하는 꼴의 명령, 12시간 넘게 기다린 시작): 이름을 지어 적고,
  // 그 세션에서 도는 서브에이전트를 후보로 함께 적는다 (그중 하나라도 돌면 멈춤이 아니다). 그 서브에이전트들을 이 노드의 것으로 옮기지는 않는다
  const guessed = declared && key && session?.hooked ? runningAgents(dir, key) : [];
  // 항목을 쓴 시작인데, 훅이 읽지 못한 꼴로 muwi 시작일 수 있는 명령을 지금 실행하는 다른 서브에이전트가 있다 (eval '…' 등. UNREAD_NODE):
  // 이 명령이 그쪽의 것이고 항목을 남긴 쪽의 명령은 아직 권한 확인을 기다릴 수 있다. 항목대로 적고 그 서브에이전트들을 후보로 함께 적는다
  const unread = pending ? [...new Set(all.flatMap(s => (s.node === UNREAD_NODE && s.agent && s.agent !== hooked ? [s.agent] : [])))] : [];

  // 부른 쪽이 준 후보(o.maybe): 다른 작업에 같은 id를 계획하고 작업 없이 시작하겠다고 남긴 서브에이전트 (plannedWork). 이 노드의 것으로 옮기지는 않는다
  const maybes = [...new Set([...maybe, ...guessed, ...unread, ...unreadOnly, ...(status === 'doing' ? (o.maybe ?? []) : [])])];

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
        ...(status === 'doing' ? { ...(agent ? { agent } : {}), ...(maybes.length ? { maybe: maybes } : {}), ...(maybeSession ? { maybeSession: true } : {}), ...(declared ? { declared: true } : {}), seen: Boolean(session?.hooked), ...(!agent && session?.model ? { model: session.model } : {}) } : {}),
      }, key, at);
    }
    return plan;
  });

  // 서브에이전트가 직접 시작했으면 그 서브에이전트의 노드로 적어 둔다. 그 뒤에 읽는 skill이 이 노드에 붙고, 그 서브에이전트가 끝나면 끝을 이 작업에 적는다.
  // 돈다는 표시는 여기서 만들지 않는다: 명령을 실행하기 전에 훅이 이미 적었고, 그사이 끝났으면(멈췄다) 되살리지 않는다
  // 이 시작의 후보(maybe)인 서브에이전트도 이 노드의 것으로 옮긴다: 같은 노드를 시작하겠다고 남겼으므로 세션이 하던 다른 노드를 도운 것이 아니다.
  // 다만 그 후보가 자기가 시작한 다른 노드를 아직 하는 중이면 옮기지 않는다 (그 서브에이전트의 skill 읽기와 끝은 그 노드에 붙는다)
  const node = plan?.nodes.find(n => n.id === id);
  if (key && node && (hooked || (status === 'doing' && maybe.length))) {
    touchSession(dir, key, old => {
      const agents = { ...(old?.agents ?? {}) };
      const mark = { work, node: id, attempt: node.attempt ?? 1, own: true };
      if (hooked) agents[hooked] = mark;
      for (const a of maybe) if (a !== hooked && !doingElsewhere(dir, a, old?.agents?.[a], work, id)) agents[a] = mark;
      return { agents };
    }, env);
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
