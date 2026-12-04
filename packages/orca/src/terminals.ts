// Orca 터미널 연결: 코어의 터미널 연결 규격(@muwi/core/plugins의 Terminals)을 Orca의 CLI(orca)로 채운다.
//   이 터미널의 주소   $ORCA_TERMINAL_HANDLE (term_로 시작한다), 칸은 $ORCA_PANE_KEY
//   터미널 목록        orca terminal list (connected인 것) + orca agent list (에이전트의 상태. 칸 키로 잇는다)
//   띄우기             옆·아래: orca terminal split, 새 탭이나 놓지 않을 때: orca terminal create
//   보내기·읽기·닫기   orca terminal send, read --screen, close
// Orca는 띄운 터미널을 나중에 옮길 수 없다. 그래서 놓을 곳을 띄우면서 정하고(placed), arrange는 없다.
// 무엇을 띄울지, 세션이 닫혔는지는 코어가 정한다. 여기서는 Orca에 전하고 답을 옮길 뿐이다.
import fs from 'node:fs';
import type { AgentState, Spot, TerminalState, Terminals } from '@muwi/core/plugins';
import { commandLine, orca } from './orca.ts';

/** Orca의 에이전트 상태 → 코어의 상태. waiting도 사람을 기다리는 것이다 (에이전트에 따라 둘 중 하나가 나온다) */
const AGENT: Record<string, AgentState> = { working: 'working', blocked: 'blocked', waiting: 'blocked', done: 'done' };

/** 옆: 좌우로 나눈다 (horizontal), 아래: 위아래로 나눈다 (vertical) */
const DIRECTION: Partial<Record<Spot, string>> = { beside: 'horizontal', below: 'vertical' };

const ADDRESS = /^term_[\w-]+$/;

/** 터미널 목록을 이만큼까지 받는다 */
const LIST_LIMIT = '100000';

/** 새 탭을 열 작업 공간: 부른 터미널의 작업 공간, 그 폴더를 아는 작업 공간, 지금 보이는 작업 공간 순서로 해 본다 */
function workspaces(cwd: string, env: NodeJS.ProcessEnv): string[] {
  return [env.ORCA_WORKTREE_ID ? `id:${env.ORCA_WORKTREE_ID}` : '', `path:${cwd}`, 'active'].filter(Boolean);
}

const str = (v: unknown) => (typeof v === 'string' && v ? v : null);

/**
 * Orca에 새 터미널을 열게 하고 그 주소를 돌려준다. command: 그 터미널의 셸에 칠 명령.
 * Orca는 셸에 명령을 쳐 넣고 바로 돌아온다: 돌아왔을 때 프로그램은 아직 돌지 않을 수 있다 (running: false)
 */
function launchWith(command: string, o: Parameters<NonNullable<Terminals['launch']>>[0], env: NodeJS.ProcessEnv): { terminal: string; name: string; placed: boolean; running: false } {
  // 부른 터미널 옆이나 아래: 그 칸을 나눈다. 새 칸에 키보드가 간다 (Orca에서 되돌릴 방법이 없다)
  const direction = o.spot ? DIRECTION[o.spot] : undefined;
  if (direction && o.near && ADDRESS.test(o.near)) {
    const r = orca(['terminal', 'split', '--terminal', o.near, '--direction', direction, '--command', command, '--keep-open'], env, 60_000);
    if (!r.ok) throw new Error(r.error);
    const terminal = str(r.result?.split?.handle) ?? str(r.result?.terminal?.handle);
    if (!terminal) throw new Error('Orca가 새 칸의 주소를 알려 주지 않았어요');
    return { terminal, name: o.name, placed: true, running: false };
  }
  // 새 탭: 키보드는 옮기지 않는다. 놓을 곳이 없어도 Orca는 터미널을 탭으로 연다
  let last = '';
  for (const where of workspaces(o.cwd, env)) {
    const r = orca(['terminal', 'create', '--worktree', where, '--title', o.name, '--command', command, '--keep-open'], env, 60_000);
    if (!r.ok) {
      last = r.error;
      // 그 작업 공간을 Orca가 모르면 다음 것으로. 다른 실패는 그대로 알린다
      if (r.code === 'selector_not_found' || r.code === 'selector_ambiguous' || r.code === 'invalid_argument') continue;
      throw new Error(r.error);
    }
    const terminal = str(r.result?.terminal?.handle);
    if (!terminal) throw new Error('Orca가 새 터미널의 주소를 알려 주지 않았어요');
    return { terminal, name: o.name, placed: o.spot === 'tab', running: false };
  }
  throw new Error(last || 'Orca에서 터미널을 열 작업 공간을 찾지 못했어요');
}

const orcaTerminals: Terminals = {
  name: 'Orca',
  package: '@muwi/orca',
  place(env) {
    return env.ORCA_TERMINAL_HANDLE ? { terminal: env.ORCA_TERMINAL_HANDLE, ...(env.ORCA_PANE_KEY ? { pane: env.ORCA_PANE_KEY } : {}) } : null;
  },
  owns: terminal => ADDRESS.test(terminal),
  list(env) {
    // Orca는 기본 200개까지 준다. 넉넉히 묻는다
    const listed = orca(['terminal', 'list', '--limit', LIST_LIMIT], env, 5000);
    if (!listed.ok) return null;
    // 그래도 잘렸으면 빠진 터미널이 닫혔는지 모른다. 모른다고 한다
    if (listed.result?.truncated) return null;
    const terminals: Record<string, unknown>[] = Array.isArray(listed.result?.terminals) ? listed.result.terminals : [];
    // 에이전트 상태는 Orca의 훅이 알려 준 만큼만 있다. 묻지 못하면 상태 없이 터미널만 준다
    const agents = orca(['agent', 'list'], env, 5000);
    const states = new Map<string, AgentState>();
    if (agents.ok && Array.isArray(agents.result?.agents)) {
      for (const a of agents.result.agents as Record<string, unknown>[]) {
        const state = AGENT[String(a.state)];
        if (!state) continue;
        for (const key of [str(a.terminalHandle), str(a.handle), str(a.terminalId), str(a.paneKey)]) if (key) states.set(key, state);
      }
    }
    return terminals
      .filter(t => str(t.handle) && t.connected !== false)
      .map(t => {
        const handle = String(t.handle);
        const pane = str(t.tabId) && str(t.leafId) ? `${t.tabId}:${t.leafId}` : null;
        const agent = states.get(handle) ?? (pane ? states.get(pane) : undefined);
        // 상태를 모르는 터미널은 에이전트가 도는지 모른다 (Orca는 에이전트가 처음 알려 오기 전에는 목록에 없다). none이라고 하지 않는다
        return agent ? { terminal: handle, agent } : { terminal: handle };
      }) satisfies TerminalState[];
  },
  launch(o, env) {
    const { command, file } = commandLine(o.cwd, o.argv, o.env);
    try {
      return launchWith(command, o, env);
    } catch (e) {
      // 터미널을 열지 못했다: 실행되지 않을 스크립트를 지운다 (열렸으면 스크립트가 스스로 지운다)
      fs.rmSync(file, { force: true });
      throw e;
    }
  },
  send: (terminal, text, env) => orca(['terminal', 'send', '--terminal', terminal, '--text', text, '--enter'], env).ok,
  read(terminal, env) {
    const r = orca(['terminal', 'read', '--terminal', terminal, '--screen'], env, 10_000);
    if (!r.ok) return null;
    const tail = r.result?.terminal?.tail;
    return Array.isArray(tail) ? tail.join('\n') : null;
  },
  close: (terminal, env) => orca(['terminal', 'close', '--terminal', terminal], env, 10_000).ok,
};

export default orcaTerminals;
