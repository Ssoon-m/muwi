// 코어에 붙는 두 가지: 터미널 연결과 보기. 코어는 그것이 무엇인지(어느 멀티플렉서, 어느 앱인지) 모른다.
//   터미널 연결: 세션들이 도는 멀티플렉서와 이야기한다. 멀티플렉서만 할 수 있는 동작(이 터미널의 주소, 터미널 목록, 띄우기, 글 보내기,
//     화면 읽기, 닫기, 놓기)만 맡는다. 무엇을 띄울지, 무엇을 적을지, 세션이 닫혔는지는 코어가 정한다.
//     여럿 붙을 수 있다 (Herdr와 Orca를 함께 쓰는 컴퓨터). 이 프로세스가 도는 터미널은 그 터미널을 아는 연결이,
//     이미 있는 터미널에 대한 동작은 그 주소를 자기 것이라고 하는 연결(owns)이 맡는다.
//   보기: 기록을 그려 보여 주는 곳 (그래프 칸 같은 것). 코어의 기록을 읽고 muwi 명령을 부를 뿐 기록을 바꾸지 않는다. 여럿 붙을 수 있다.
// 둘 다 없어도 코어는 돈다: 계획과 진행 기록, muwi show·status는 그대로 되고, 세션 상태는 훅이 알려 준 만큼만 안다.
// 어디서 불러오는지: $MUWI_TERMINALS(모듈 경로), $MUWI_VIEWS(모듈 경로들, 경로 구분자로 잇는다), 없으면 muwi setup이 setup.json에 적어 둔 경로.
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { readJson } from './store.ts';

/** 터미널에서 도는 에이전트의 상태. none: 터미널은 있는데 에이전트가 돌지 않는다 (셸만 남았다) */
export type AgentState = 'working' | 'blocked' | 'done' | 'idle' | 'none';

/** 살아 있는 터미널 하나. agent를 모르면 없다 (그 터미널은 살아 있는 것으로 본다) */
export type TerminalState = { terminal: string; agent?: AgentState };

/** 새 터미널을 놓을 곳: 부른 터미널 옆, 아래, 새 탭 */
export type Spot = 'beside' | 'below' | 'tab';

export type Terminals = {
  /** 사람이 읽을 이름. 코어는 이 이름으로 동작을 가르지 않는다 */
  name: string;
  /** 이 모듈이 든 npm 패키지 이름. 업데이트 알림에 쓴다 */
  package?: string;
  /** 이 프로세스가 도는 터미널. 멀티플렉서 밖이면 null. pane: 터미널을 담은 칸 (멀티플렉서가 칸과 터미널을 따로 다룰 때) */
  place(env: NodeJS.ProcessEnv): { terminal: string; pane?: string } | null;
  /**
   * 그 터미널 주소가 이 연결의 것인가 (주소의 모양으로 안다). 연결이 여럿 붙었을 때 이미 있는 터미널에 대한 동작을 누가 맡을지 정한다.
   * 없으면 모른다: 다른 연결이 자기 것이라고 하지 않은 주소를 차례로 맡아 본다
   */
  owns?(terminal: string): boolean;
  /** 지금 살아 있는 터미널들. 물어보지 못했으면 null (그때는 아무 세션도 닫혔다고 하지 않는다) */
  list?(env: NodeJS.ProcessEnv): TerminalState[] | null;
  /**
   * 새 터미널에서 argv를 실행한다. env는 그 프로그램에 넘길 환경 변수다 (맡은 작업과 노드).
   * 띄운 터미널의 주소를 돌려준다 (name: 멀티플렉서에 맞게 고친 이름, delivered: argv에 담은 첫 말이 전달되지 않은 걸 알면 false,
   * running: 돌아왔을 때 프로그램이 아직 돌지 않을 수 있으면 false. 셸에 명령을 쳐 넣는 멀티플렉서가 그렇다. 그때 코어는 첫 말을 바로 보내지 않는다 (셸이 명령으로 받는다)).
   * spot·near: 놓을 곳이 정해졌으면 준다. 띄운 뒤에 옮길 수 없는 멀티플렉서는 띄우면서 놓고 placed: true를 돌려준다 (그때는 arrange를 부르지 않는다).
   * 띄우지 못했으면 이유를 담아 던진다
   */
  launch?(
    o: { cwd: string; name: string; argv: string[]; env: Record<string, string>; spot?: Spot; near?: string | null },
    env: NodeJS.ProcessEnv,
  ): { terminal: string; name?: string; delivered?: boolean; placed?: boolean; running?: boolean };
  /** 그 터미널에 글을 붙여 넣고 Enter를 누른다 */
  send?(terminal: string, text: string, env: NodeJS.ProcessEnv): boolean;
  /** 그 터미널의 화면과 지난 출력. 읽지 못했으면 null */
  read?(terminal: string, env: NodeJS.ProcessEnv): string | null;
  /** 그 터미널의 프로그램을 끝내고 터미널을 치운다 */
  close?(terminal: string, env: NodeJS.ProcessEnv): boolean;
  /** 그 터미널을 near(부른 터미널) 옆·아래나 새 탭에 놓는다. 키보드는 원래 있던 곳에 둔다 */
  arrange?(terminal: string, spot: Spot, near: string | null, env: NodeJS.ProcessEnv): { ok: boolean; error?: string };
};

/** 보기가 setup에서 넣은 것. setup.json에 적어 두고, 뺄 때 그대로 돌려준다 */
export type ViewInstall = Record<string, string>;

export type View = {
  /** 사람이 읽을 이름 */
  name: string;
  /** 이 모듈이 든 npm 패키지 이름. 업데이트 알림에 쓴다 */
  package?: string;
  /** 보기가 더하는 명령 (muwi layout 같은 것). argv는 명령 이름 뒤의 인자 그대로 */
  commands?: Record<string, (argv: string[], dir: string) => void | Promise<void>>;
  /** muwi --help에 덧붙일 사용법 */
  help?: string;
  /** 켜고 끄는 설정 (muwi config <이름> on|off) */
  config?: Record<string, { default: boolean; about: string }>;
  /** muwi board의 출력에 더할 것 (이 보기가 읽을 값) */
  board?(dir: string): Record<string, unknown>;
  /** muwi setup: 넣을 것을 넣고 넣은 것을 돌려준다. report: 사람이 muwi setup을 실행했다 (점검하고 알린다) */
  setup?(o: { root: string; dir: string; env: NodeJS.ProcessEnv; log: (line: string) => void; report?: boolean }): ViewInstall | null;
  /** muwi setup --remove: setup이 넣은 것을 뺀다 */
  remove?(installed: ViewInstall, o: { dir: string; log: (line: string) => void }): void;
  /**
   * setup.json에 이 보기가 적혀 있지 않아도 setup --remove에서 remove를 부른다 (installed는 빈 값).
   * 이 보기가 없던 판에서 올리고 setup을 다시 하지 않았어도 뺄 것이 있는 보기 (웹 보기: 뒤에서 도는 서버)
   */
  removeAlways?: boolean;
  /**
   * 이 보기와 함께 붙일 보기 모듈의 경로들 (Herdr·Orca 앱 보기가 웹 보기를 붙인다). 이 보기를 불러올 때마다 바로 뒤에 불러오므로
   * 어느 명령(패키지의 muwi, ~/.local/bin/muwi, 훅)으로 불러도 함께 붙고, setup이 함께 적는다
   */
  companions?: string[];
};

/** 불러오지 못한 모듈과 그 까닭 */
export type PluginFailure = { from: string; reason: string };

/** 붙은 것이 없을 때의 터미널 연결: 아무것도 모른다 */
const NO_TERMINALS: Terminals = { name: '', place: () => null };

let connectorsNow: { terminals: Terminals; from: string | null }[] = [];
let terminalsNow: Terminals = NO_TERMINALS;
let viewsNow: { view: View; from: string | null }[] = [];
let failures: PluginFailure[] = [];

/** 지금 붙은 터미널 연결. 여럿이면 그 터미널을 아는 연결에 맡기는 하나로 묶는다. 없으면 아무것도 모르는 연결 */
export const terminals = (): Terminals => terminalsNow;
/** 터미널 연결이 붙어 있는가 */
export const hasTerminals = (): boolean => connectorsNow.length > 0;
/** 붙은 터미널 연결들 (붙은 순서) */
export const connectors = (): Terminals[] => connectorsNow.map(c => c.terminals);
/** 그 주소를 자기 것이라고 하는 연결. 없으면 null */
export const ownerOf = (terminal: string): Terminals | null => connectors().find(t => t.owns?.(terminal)) ?? null;
/** 지금 붙은 보기들 */
export const views = (): View[] => viewsNow.map(v => v.view);
/** 붙은 보기와 터미널 연결이 든 npm 패키지 이름 (보기 먼저). 사람이 어느 패키지를 깔았는지 알 때 쓴다 */
export const pluginPackages = (): (string | undefined)[] => [...views().map(v => v.package), ...connectors().map(t => t.package)];
/** 불러온 경로들 (muwi setup이 setup.json에 적는다). 코드로 정한 것은 빠진다 */
export const pluginPaths = (): { terminals: string[]; views: string[] } => {
  const e = pluginEntries();
  return { terminals: e.terminals.map(t => t.path), views: e.views.map(v => v.path) };
};
/** 불러온 경로와 그 모듈이 든 npm 패키지 이름. muwi setup이 적어 두고, 다음 setup이 옮겨진 경로를 알아본다 */
export type PluginEntry = { path: string; package?: string };
export const pluginEntries = (): { terminals: PluginEntry[]; views: PluginEntry[] } => {
  const entry = (from: string | null, pkg: string | undefined): PluginEntry[] => (from ? [{ path: from, ...(pkg ? { package: pkg } : {}) }] : []);
  return {
    terminals: connectorsNow.flatMap(c => entry(c.from, c.terminals.package)),
    views: viewsNow.flatMap(v => entry(v.from, v.view.package)),
  };
};
/** 적어 둔 모듈 중 불러오지 못한 것 */
export const pluginFailures = (): PluginFailure[] => failures;

/** 터미널 연결을 정한다 (시험, 패키지의 입구). 여럿을 주면 함께 붙는다 */
export function setTerminals(t: Terminals | Terminals[] | null, from: string | (string | null)[] | null = null) {
  const list = t === null ? [] : Array.isArray(t) ? t : [t];
  const froms = Array.isArray(from) ? from : [from];
  connectorsNow = list.map((terminals, i) => ({ terminals, from: froms[i] ?? null }));
  terminalsNow = combine(connectors());
}

/** 보기를 정한다 (시험) */
export function setViews(list: View[], from: (string | null)[] = []) {
  viewsNow = list.map((view, i) => ({ view, from: from[i] ?? null }));
}

/**
 * 붙은 연결들을 하나로 묶는다. 하나면 그대로 쓴다.
 *   이 프로세스의 터미널(place)과 띄우기(launch): 이 프로세스가 도는 터미널을 아는 연결
 *   이미 있는 터미널에 대한 동작(send, read, close, arrange): 그 주소를 자기 것이라고 하는 연결, 없으면 차례로 해 본다
 *   목록(list): 물어본 연결들의 목록을 합친다. 어느 연결에도 묻지 못했으면 null
 */
export function combine(list: Terminals[]): Terminals {
  if (!list.length) return NO_TERMINALS;
  if (list.length === 1) return list[0];
  const tryEach = <R>(terminal: string, call: (t: Terminals) => R | undefined, ok: (r: R | undefined) => boolean): R | undefined => {
    let last: R | undefined;
    for (const t of ownersOf(list, terminal)) {
      last = call(t);
      if (ok(last)) return last;
    }
    return last;
  };
  const here = (env: NodeJS.ProcessEnv) => {
    const claims = list.filter(t => t.place(env));
    if (claims.length < 2) return claims[0] ?? null;
    // 둘 이상이 여기를 안다: 한 앱이 다른 앱의 터미널에서 띄워져 그 앱의 변수를 물려받았다 (Herdr 터미널에서 orca 명령으로 Orca를 켰다 같은 것).
    // 물려받은 쪽의 터미널은 이미 닫혔기 쉽다. 그 연결의 목록에 살아 있는 쪽을 고른다. 모두 살아 있으면 어느 쪽이 안쪽인지 모르므로 붙은 순서대로
    const alive = claims.filter(t => {
      const got = listOf(t, env);
      return got === null || got.some(s => s.terminal === t.place(env)!.terminal);
    });
    return alive[0] ?? claims[0];
  };
  return {
    name: list.map(t => t.name).join(', '),
    place: env => here(env)?.place(env) ?? null,
    owns: terminal => list.some(t => t.owns?.(terminal)),
    list(env) {
      const got = list.map(t => t.list?.(env) ?? null).filter((l): l is TerminalState[] => l !== null);
      return got.length ? got.flat() : null;
    },
    ...(list.some(t => t.launch)
      ? {
          launch(o, env) {
            const t = [here(env), ...list].find(x => x?.launch);
            return t!.launch!(o, env);
          },
        }
      : {}),
    send: (terminal, text, env) => tryEach(terminal, t => t.send?.(terminal, text, env), r => r === true) ?? false,
    read: (terminal, env) => tryEach(terminal, t => t.read?.(terminal, env), r => typeof r === 'string') ?? null,
    close: (terminal, env) => tryEach(terminal, t => t.close?.(terminal, env), r => r === true) ?? false,
    arrange: (terminal, spot, near, env) =>
      tryEach(terminal, t => t.arrange?.(terminal, spot, near, env), r => Boolean(r?.ok)) ?? { ok: false, error: '그 터미널을 놓을 수 있는 연결이 없어요' },
  };
}

/**
 * 그 터미널을 맡을 연결들: 자기 것이라고 하는 연결. 없으면 주소를 가리지 않는 연결들(owns가 없다),
 * 그것도 없으면 모두 차례로 (주소 대신 이름으로 적힌 터미널 같은 것) (붙은 순서)
 */
function ownersOf(list: Terminals[], terminal: string): Terminals[] {
  const owner = list.find(t => t.owns?.(terminal));
  if (owner) return [owner];
  const open = list.filter(t => !t.owns);
  return open.length ? open : list;
}

/** sharingLists 동안 연결마다 받은 목록 */
let shared: Map<Terminals, TerminalState[] | null> | null = null;

function listOf(t: Terminals, env: NodeJS.ProcessEnv): TerminalState[] | null {
  if (shared?.has(t)) return shared.get(t)!;
  const got = t.list?.(env) ?? null;
  shared?.set(t, got);
  return got;
}

/**
 * fn 동안 연결마다 터미널 목록을 한 번만 묻고 같이 쓴다. muwi board는 그래프마다 세션 상태를 묻고 터미널 상태를 또 묻는다.
 * 멀티플렉서를 부르는 값이 크다 (Orca CLI는 한 번에 0.15초쯤). 한 명령이 끝나면 버린다
 */
export async function sharingLists<T>(fn: () => Promise<T>): Promise<T> {
  // 이미 나누고 있으면 그 목록을 같이 쓴다 (안에서 다시 불러도 바깥 것을 지우지 않는다)
  if (shared) return fn();
  shared = new Map();
  try {
    return await fn();
  } finally {
    shared = null;
  }
}

/**
 * 살아 있는 터미널들. 그 터미널을 맡은 연결에 묻지 못했으면 그 터미널은 모른다(knows가 false).
 * wanted: 알고 싶은 터미널들. 주면 그 터미널을 맡은 연결에만 묻는다 (멀티플렉서를 부르는 값이 크다. Herdr 터미널만 물을 때 Orca를 부르지 않는다).
 * 아무 연결에도 묻지 못했으면 null (그때는 아무 세션도 닫혔다고 하지 않는다)
 */
export function liveTerminals(
  env: NodeJS.ProcessEnv = process.env,
  wanted?: Iterable<string>,
): { get(terminal: string): TerminalState | undefined; knows(terminal: string): boolean } | null {
  const list = connectors();
  if (!list.length) return null;
  const need = wanted === undefined ? new Set(list) : new Set([...wanted].flatMap(w => ownersOf(list, w)));
  const asked = list.filter(t => need.has(t)).map(t => ({ t, got: listOf(t, env) }));
  if (!asked.length || asked.every(a => a.got === null)) return null;
  const all = new Map(asked.flatMap(a => a.got ?? []).map(s => [s.terminal, s]));
  return {
    get: terminal => all.get(terminal),
    // 맡은 연결에 모두 물었고 모두 답했으면 안다
    knows: terminal => ownersOf(list, terminal).every(o => asked.some(a => a.t === o && a.got !== null)),
  };
}

/** setup.json에 적힌 것. terminals는 예전 판이 경로만(하나면 문자열로) 적던 것일 수 있다 */
type Saved = { terminals?: string | (string | PluginEntry)[]; views?: PluginEntry[] };

/** 경로 목록: 환경 변수(경로 구분자로 잇는다)나 setup.json의 값 */
const specList = (v: string | (string | PluginEntry)[] | undefined): string[] =>
  (Array.isArray(v) ? v.map(x => (typeof x === 'string' ? x : x?.path)) : (v ?? '').split(path.delimiter)).filter((x): x is string => Boolean(x));

/**
 * 터미널 연결과 보기를 불러온다. 불러오지 못한 것은 건너뛰고 까닭을 pluginFailures()에 남긴다.
 * 훅과 muwi setup이 이것 때문에 실패하면 안 된다
 */
export async function loadPlugins(dir: string, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  failures = [];
  let saved: Saved | null = null;
  const file = path.join(dir, 'setup.json');
  try {
    saved = readJson<Saved>(file);
  } catch (e: any) {
    // setup.json이 깨졌다 (muwi setup을 다시 하면 새로 적는다)
    failures.push({ from: file, reason: firstLine(e).replace(`: ${file}`, '') });
  }
  // 환경 변수로 준 것(그 패키지의 muwi 명령이 자기 연결과 보기를 준다)을 먼저, setup.json에 적힌 것을 뒤에 붙인다.
  // 같은 패키지의 것이 이미 붙었으면 적힌 것은 건너뛴다 (업데이트로 경로가 바뀌어도 둘이 되지 않는다)
  const termSpecs = [...specList(env.MUWI_TERMINALS), ...specList(saved?.terminals)];
  const terms: { terminals: Terminals; from: string }[] = [];
  // 한 경로는 한 번만 해 본다 (환경 변수와 setup.json에 같은 경로가 있다. 불러오지 못한 까닭도 한 번만 남는다)
  const tried = new Set<string>();
  for (const spec of termSpecs) {
    if (tried.has(path.resolve(spec))) continue;
    tried.add(path.resolve(spec));
    const got = await importModule(spec, m => typeof m?.place === 'function');
    if (got.ok && !terms.some(t => samePlugin(t.terminals, got.value as Terminals))) terms.push({ terminals: got.value as Terminals, from: got.file });
  }
  if (termSpecs.length) setTerminals(terms.map(t => t.terminals), terms.map(t => t.from));
  const viewSpecs = [...specList(env.MUWI_VIEWS), ...(saved?.views ?? []).map(v => v.path)];
  const loaded: { view: View; from: string | null }[] = [];
  for (let i = 0; i < viewSpecs.length; i++) {
    const spec = viewSpecs[i];
    if (tried.has(path.resolve(spec))) continue;
    tried.add(path.resolve(spec));
    const got = await importModule(spec, m => typeof m?.name === 'string');
    if (!got.ok || loaded.some(v => samePlugin(v.view, got.value as View))) continue;
    const view = got.value as View;
    loaded.push({ view, from: got.file });
    // 함께 붙일 보기는 바로 뒤에 불러온다 (setup.json에 적혀 있지 않아도 붙는다. 이미 붙은 패키지의 것은 위에서 건너뛴다)
    const extra = Array.isArray(view.companions) ? view.companions.filter((x): x is string => typeof x === 'string' && Boolean(x)) : [];
    viewSpecs.splice(i + 1, 0, ...extra);
  }
  if (viewSpecs.length) viewsNow = loaded;
}

/** 같은 패키지의 연결이나 보기인가 (패키지 이름이 없으면 이름으로) */
const samePlugin = (a: { name: string; package?: string }, b: { name: string; package?: string }) =>
  a.package || b.package ? a.package === b.package : a.name === b.name;

async function importModule(spec: string, ok: (m: any) => boolean): Promise<{ ok: true; value: unknown; file: string } | { ok: false }> {
  const file = path.resolve(spec);
  try {
    const m = await import(pathToFileURL(file).href);
    const value = m.default;
    if (value && ok(value)) return { ok: true, value, file };
    failures.push({ from: file, reason: '규격에 맞는 모듈을 내보내지 않아요 (export default)' });
  } catch (e: any) {
    // 패키지를 지웠거나 옮겼다 (muwi setup을 다시 하면 새 경로를 적는다)
    failures.push({ from: file, reason: firstLine(e) });
  }
  return { ok: false };
}

const firstLine = (e: any) => String(e?.message ?? e).split('\n')[0];
