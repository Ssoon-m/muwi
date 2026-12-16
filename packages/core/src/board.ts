// muwi board: 보기(그래프 칸 등)가 읽는 기록 한 벌 (JSON).
//   작업 목록, 고른 작업의 노드와 기록, 그래프 좌표, 이어 하기에 쓸 사실, 최근 세션과 그 터미널, 보기가 더한 값.
//   --work를 여러 번 주면 그 작업들의 그래프를 모두 준다 (graphs. 한 칸에 여러 작업을 나눠 그리는 보기가 쓴다).
//   새 판이 나왔으면 그것도 (update. 보기가 배너로 알린다. 업데이트는 muwi update가 한다).
// 보기는 이것만 읽고 그린다. 기록을 바꾸지 않는다 (휴지통에서 30일 지난 작업과, 7일 넘게 남은 서브에이전트 표시만 치운다).
import path from 'node:path';
import { TOOLS } from './connectors/tools.ts';
import { projectsOf } from './project.ts';
import { boardBots, botOfWorks } from './bot.ts';
import { ROOT } from './events.ts';
import { str, type Args, out } from './kit.ts';
import { terminalOwners } from './live.ts';
import { connectors, liveTerminals, ownerOf, pluginPackages, sharingLists, views } from './plugins.ts';
import { resumeFacts } from './resume.ts';
import { pruneAgents, recentSessions } from './session.ts';
import { readInstall } from './setup.ts';
import { clock, readJson } from './store.ts';
import { purgeTrash } from './trash.ts';
import { newerKnown, releaseUrl } from './update.ts';
import { PAST_DAYS, loadBoard, loadView, type WorkView } from './view.ts';
// 그래프 배치(ELK)는 무거워서 board를 그릴 때만 불러온다 (훅은 이 파일을 자주 불러온다)
import type { Fit, Flow } from './layout.ts';

/** board의 모양이 바뀌면 올린다. 보기는 모르는 판이면 다시 깔라고 알린다 */
export const BOARD_VERSION = 2;

/** prefer: 칸 모양으로 정한 흐름 방향. fit(칸 크기)을 알면 칸에 훨씬 크게 들어가는 쪽으로 바꿀 수 있다. 실제로 쓴 방향을 flow로 돌려준다 */
async function withLayout(v: WorkView, prefer: Flow = 'right', fit?: Fit) {
  const { layoutFor, layoutProblems } = await import('./layout.ts');
  // 그래프는 계획 그대로: 카드는 노드 하나에 하나, 선은 계획의 선. 다시 한 노드는 셋째 줄만큼 높게 놓는다
  const nodes = v.nodes.map(n => ({ id: n.id, ...(n.redo?.length ? { tall: true } : {}) }));
  const { layout, flow } = await layoutFor({ nodes, edges: v.edges }, prefer, fit);
  return { ...v, layout, flow, layoutProblems: layoutProblems(layout, flow) };
}

/**
 * 그래프에 나오는 다른 앱의 터미널들이 살아 있는지 (alive · closed · unknown). 터미널 연결이 여럿일 때만 준다 (Herdr와 Orca를 함께 쓸 때).
 * 보기는 자기 앱의 터미널만 볼 수 있어서, 다른 앱의 터미널은 이것으로 닫혔는지 안다. 연결이 하나면 보기가 보는 것과 같아서 묻지 않는다.
 * here: 보기가 보는 터미널 하나. 그 터미널을 맡은 연결의 터미널은 뺀다 (보기가 바로 본다. 이 값은 다음에 읽을 때까지 늦다)
 * all: 보기가 볼 수 있는 터미널이 없다 (웹 보기, muwi board --terminals). 연결이 하나여도 준다
 */
function terminalStates(graphs: WorkView[], env: NodeJS.ProcessEnv, here?: string, all = false): Record<string, 'alive' | 'closed' | 'unknown'> | undefined {
  if (connectors().length < (all ? 1 : 2)) return undefined;
  const mine = here ? ownerOf(here) : null;
  const wanted = new Set<string>();
  const add = (t: string | undefined) => {
    if (t && !(mine && ownerOf(t) === mine)) wanted.add(t);
  };
  for (const g of graphs) {
    for (const s of Object.values(g.sessions ?? {})) add(s?.terminal);
    for (const n of g.nodes) add(n.spawn?.terminal);
  }
  if (!wanted.size) return {};
  const live = liveTerminals(env, wanted);
  return Object.fromEntries([...wanted].map(t => [t, !live?.knows(t) ? 'unknown' : live.get(t) ? 'alive' : 'closed']));
}

export function cmdBoard(a: Args, dir: string) {
  return sharingLists(() => board(a, dir));
}

async function board(a: Args, dir: string) {
  // 작업 시간을 센 때. 보기는 진행 중인 노드에 이 뒤로 흐른 시간을 더해 초마다 늘린다
  const now = clock.now().getTime();
  // 휴지통에서 30일 지난 작업을 비운다 (보기가 자주 부르므로 따로 비우는 때를 두지 않아도 된다). 못 비워도 목록은 보여 준다
  try {
    purgeTrash(dir);
  } catch {
    // 다음에 다시 비운다
  }
  // 끝도 세션 끝도 오지 않은 서브에이전트 표시를 치운다 (그 세션이 닫힌 뒤에는 그래프가 보지 않지만 쌓이지 않게)
  pruneAgents(dir);
  const board = loadBoard(dir);
  // 봇이 넘긴 작업에는 그 봇의 이름을 붙인다 (보기가 봇 아래에 묶는다)
  const owner = botOfWorks(dir);
  for (const w of board.works) {
    const bot = owner.get(w.work);
    if (bot) w.bot = bot;
  }
  const bots = boardBots(dir, owner, clock.now().getTime());
  // 작업마다 어느 저장소의 일인지 붙인다 (보기가 작업 줄에 이름표로 그린다)
  const found = projectsOf(dir, board.works.map(w => w.work));
  for (const w of board.works) {
    const p = found.of.get(w.work);
    if (p) w.project = p;
    const cwd = found.cwdOf.get(w.work);
    if (cwd) w.cwd = cwd;
  }
  const projects = found.projects;
  // --work를 여러 번 주면 그 작업들을 모두 그린다. 첫 작업이 고른 작업이다.
  // 고른 작업이 없으면 맨 위 작업을 보여 준다. 접어 둔 지난 작업보다 지금 작업이 먼저이고, 보관한 작업은 고르지 않는다 (모두 보관했으면 고른 작업이 없다)
  const asked = [...new Set(a.multi.work ?? [])];
  const pick = asked[0] ?? (board.works.find(w => !w.past && !w.archived) ?? board.works.find(w => !w.archived))?.work;
  // --down: 칸이 세로로 길면 위→아래로 그린다. --fit WxH: 칸의 크기. 반대 방향이 칸에 훨씬 크게 들어가면 그 방향으로 그린다.
  // 여러 작업을 그릴 때는 모두 같은 칸 크기로 배치한다 (나눠 그리는 칸은 크기가 같다)
  const m = /^(\d+)x(\d+)$/.exec(str(a, 'fit') ?? '');
  const fit = m ? { w: Number(m[1]), h: Number(m[2]) } : undefined;
  // 닫힌 세션을 이어 하는 데 쓸 것(폴더가 있는가, 대화를 다시 열 수 있는가)도 함께 넘긴다
  const drawn = async (work: string) => {
    const v = loadView(dir, work);
    return v ? { ...(await withLayout(v, a.flags.down ? 'down' : 'right', fit)), ...resumeFacts(v) } : null;
  };
  const selected = pick ? await drawn(pick) : null;
  const graphs = selected ? [selected] : [];
  for (const work of asked.slice(1)) {
    const g = await drawn(work);
    if (g) graphs.push(g);
  }
  // 보기가 터미널과 작업을 잇는 데 쓴다 (지금 보는 터미널의 작업 따라가기, 계획 없는 세션 가려내기)
  const sessions = recentSessions(dir, Date.now() - PAST_DAYS * 86_400_000);
  // 터미널마다 지금 그 터미널을 쓰는 세션 (닫히지 않은 세션 중 그 터미널에서 가장 최근에 기록한 세션, live.ts)
  const owners = terminalOwners(dir);
  // 보기가 더한 값 (그 보기만 읽는다)
  const extra = Object.assign({}, ...views().map(v => v.board?.(dir) ?? {}));
  // 새 판: 캐시만 본다 (보기가 자주 부르므로 npm에는 하루 한 번 따로 묻는다)
  const current = readJson<{ version?: string }>(path.join(ROOT, 'package.json'))?.version ?? '';
  const newer = newerKnown({ current, root: ROOT, plugins: pluginPackages() });
  const update = newer ? { current: newer.current, latest: newer.latest, url: releaseUrl(newer.latest) } : undefined;
  const states = terminalStates(graphs, process.env, str(a, 'here'), a.flags.terminals === true);
  // Expose configured and known AI tools so views can tell an unconfigured agent apart from a planless session
  let setupTools: string[] | undefined;
  try {
    const install = readInstall(dir);
    if (install) setupTools = Object.keys(install.tools ?? {});
  } catch {
    // malformed setup.json shouldn't block board output
  }
  const tools = TOOLS.map(t => ({ id: t.id, name: t.name, command: t.command }));
  out(JSON.stringify({ version: BOARD_VERSION, dir, now, ...board, ...(bots.length ? { bots } : {}), ...(projects.length ? { projects } : {}), sessions, owners, ...(states ? { terminalStates: states } : {}), ...(setupTools ? { setupTools } : {}), tools, ...extra, ...(update ? { update } : {}), selected, ...(asked.length > 1 ? { graphs } : {}) }));
}
