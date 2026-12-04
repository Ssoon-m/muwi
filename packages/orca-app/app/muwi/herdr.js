// Herdr 앱의 herdr 모듈을 Orca 플러그인 패널 위에 흉내 낸다. 그래프 칸(main.js)은 이 파일을 herdr로 불러 쓴다 (setup이 import를 바꿔 넣는다).
// Herdr의 동기 함수(agents, focused 같은 것)는 워커(worker.mjs)가 보내 준 마지막 상태를 돌려준다. 상태가 바뀌면 onChange로 칸을 다시 그린다.
// Orca에 없는 것(레이아웃, 앱 업데이트, 칸 배치)은 없는 것으로 답한다. 그래프 칸은 그때 그 기능을 그리지 않는다.
const orca = globalThis.orca;

/** 워커가 보낸 상태. home·platform·check는 처음 한 번, 나머지는 바뀔 때마다 온다 */
const state = { home: "", platform: "macos", check: false, agents: [], panes: [], terminals: [], focused: null };
/** 모든 패널이 같이 쓰는 값 (Orca 플러그인 저장소, 다시 켜도 남는다). 저장소는 null과 없음을 가르지 못해서 { v }로 싸 둔다 */
const sharedValues = new Map();
const SHARED = "shared.";
const listeners = new Set();
/** watchFolder로 기다리는 호출들. 워커가 ~/.muwi가 바뀌었다고 알리면 풀린다 */
let waiting = [];
let colors = null;

const changed = () => {
  for (const f of listeners) {
    try {
      f();
    } catch (e) {
      console.error(e);
    }
  }
};

/** 상태가 바뀌면 부른다 (boot.js가 칸을 다시 그린다) */
export function onChange(f) {
  listeners.add(f);
}

const request = (name, input, options) => orca.plugin.request(name, input, options);
const visible = () => document.visibilityState === "visible";

/** 워커에서 첫 상태와 저장해 둔 공유 값을 받는다. 칸을 띄우기 전에 부른다 */
export async function ready() {
  Object.assign(state, await request("hello", { visible: visible() }));
  for (const key of await orca.storage.keys()) {
    if (key.startsWith(SHARED)) sharedValues.set(key.slice(SHARED.length), (await orca.storage.get(key))?.v);
  }
  orca.storage.onDidChange(async ({ key }) => {
    if (!key.startsWith(SHARED)) return;
    const v = (await orca.storage.get(key))?.v;
    const name = key.slice(SHARED.length);
    if (sharedValues.get(name) === v) return;
    sharedValues.set(name, v);
    changed();
  });
  orca.plugin.on("state", (s) => {
    Object.assign(state, s);
    changed();
  });
  orca.plugin.on("changed", (paths) => {
    const now = waiting;
    waiting = [];
    for (const resolve of now) resolve(Array.isArray(paths) ? paths : []);
  });
  orca.on("theme", () => {
    colors = null;
    changed();
  });
  // 워커는 패널이 보이는 동안만 키보드가 있는 터미널을 묻는다 (orca를 부르는 값이 크다). 보이는지와 아직 열려 있는지를 알린다
  const ping = () => request("ping", { visible: visible() }).catch(() => {});
  document.addEventListener("visibilitychange", ping);
  setInterval(ping, 4000);
}

/** 프로그램을 실행한다. 워커가 muwi 명령만 실행한다 (~/.local/bin/muwi) */
export function exec(command, args = [], options = {}) {
  const timeout = Math.min(Math.max(Number(options.timeout) || 30_000, 1000), 600_000);
  return request("exec", { command, args, cwd: options.cwd ?? null, timeout }, { timeoutMs: Math.min(timeout + 5000, 120_000) });
}

export const home = () => state.home;
/** herdr-app check로 불렀는가. Orca에서는 워커가 견본으로 그리라고 했을 때 (~/.muwi/.orca-plugin-check 파일) */
export const checking = () => Boolean(state.check);

export function shared(key) {
  return sharedValues.get(key);
}

export function setShared(key, value) {
  sharedValues.set(key, value);
  orca.storage.set(SHARED + key, { v: value ?? null }).catch((e) => console.error(e));
  changed();
  return null;
}

/** 에이전트가 도는 터미널들 (Herdr의 AgentInfo 모양) */
export const agents = () => state.agents;
/** 화면에 놓인 터미널 칸들. Orca의 터미널은 모두 탭의 칸이다 */
export const panes = () => state.panes;
export const terminals = () => state.terminals;
/** 키보드가 있는 터미널 (Orca가 알려 주지 않아서 워커가 탭마다 고른 칸으로 짐작한다) */
export const focused = () => state.focused;

/** Herdr 앱의 새 판 알림. Orca에는 없다 */
export const updates = () => null;
/** Herdr 앱의 화면 배치. Orca의 패널은 오른쪽 사이드바에만 놓여서 배치를 바꿀 것이 없다 */
export const layout = () => null;
/** 칸에 준 값. Orca 패널은 목록과 그래프를 한 칸에 그린다 (variant: full) */
export const props = () => ({});
/** Orca 창이 앞에 있는지는 알 수 없다. 패널이 보이면 앞에 있는 것으로 본다 */
export const window = () => ({ platform: state.platform, active: visible(), visible: visible() });
export const settings = () => ({ zoom: 1 });

/** 기다리다가 ~/.muwi 아래가 바뀌면 바뀐 경로들로 풀린다 */
export function watchFolder(_path) {
  let resolve;
  const p = new Promise((r) => {
    resolve = r;
    waiting.push(r);
  });
  p.cancel = () => {
    waiting = waiting.filter((r) => r !== resolve);
    resolve([]);
  };
  return p;
}

/** 칸이 부르는 Herdr 동작: pane.focus, terminal.peek (그 터미널로 간다), terminal.open (새 탭에 연다) */
export function run(name, args = {}) {
  request("run", { name, args }).catch((e) => {
    console.error(e);
    notify({ title: "muwi couldn't do that in Orca", body: String(e?.message ?? e), level: "error" });
  });
  return null;
}

export function notify(n) {
  orca.host.call("notifications.show", { title: String(n?.title ?? ""), ...(n?.body ? { body: String(n.body) } : {}) }).catch(() => {});
  return "";
}

/**
 * Herdr 테마의 색 이름 → Orca 테마. 그래프 칸은 색에 투명도를 붙여 쓰므로(tint) 모두 #rrggbb로 돌려준다.
 * Orca가 주지 않는 색(강조, 상태 색)은 밝은 테마와 어두운 테마에 맞춰 정해 둔다
 */
export function theme() {
  if (colors) return colors;
  const css = getComputedStyle(document.documentElement);
  const read = (name, fallback) => hex(css.getPropertyValue(name).trim() || fallback);
  const dark = document.documentElement.classList.contains("dark") || (!document.documentElement.classList.contains("light") && luminance(read("--orca-background", "#ffffff")) < 0.4);
  const background = read("--orca-background", dark ? "#1e1e1e" : "#ffffff");
  const foreground = read("--orca-foreground", dark ? "#e6e6e6" : "#1f1f1f");
  const muted = read("--orca-muted-foreground", mix(foreground, background, 0.3));
  const fixed = dark
    ? { accent: "#4c8dff", working: "#d29922", blocked: "#f0605a", done: "#3fb950", ansi5: "#b083f0" }
    : { accent: "#2563eb", working: "#b07d00", blocked: "#d1242f", done: "#1a7f37", ansi5: "#8250df" };
  colors = {
    foreground,
    background,
    canvas: background,
    surface: read("--orca-card", background),
    raised: read("--orca-popover", mix(background, foreground, 0.06)),
    chrome: read("--orca-secondary", mix(background, foreground, 0.05)),
    border: read("--orca-border", mix(background, foreground, 0.16)),
    input: read("--orca-input", mix(background, foreground, 0.2)),
    hover: read("--orca-accent", mix(background, foreground, 0.1)),
    selected: mix(read("--orca-accent", mix(background, foreground, 0.1)), fixed.accent, 0.18),
    muted,
    dim: mix(muted, background, 0.35),
    idle: muted,
    ...fixed,
    blocked: read("--orca-destructive", fixed.blocked),
  };
  return colors;
}

/** 어떤 CSS 색이든 #rrggbb로 (Orca 테마는 oklch 같은 것으로 올 수 있다) */
function hex(color) {
  const c = document.createElement("canvas");
  c.width = c.height = 1;
  const g = c.getContext("2d");
  g.fillStyle = "#000000";
  g.fillStyle = color;
  g.fillRect(0, 0, 1, 1);
  const [r, gr, b] = g.getImageData(0, 0, 1, 1).data;
  return `#${[r, gr, b].map((x) => x.toString(16).padStart(2, "0")).join("")}`;
}

const rgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
/** a에서 b 쪽으로 t만큼 섞은 색 */
function mix(a, b, t) {
  const x = rgb(a), y = rgb(b);
  return `#${x.map((v, i) => Math.round(v + (y[i] - v) * t).toString(16).padStart(2, "0")).join("")}`;
}
const luminance = (h) => {
  const [r, g, b] = rgb(h).map((v) => v / 255);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
