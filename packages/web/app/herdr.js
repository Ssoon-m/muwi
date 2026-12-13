// Herdr 앱의 herdr 모듈을 브라우저 위에 흉내 낸다. 그래프 칸(main.js)은 이 파일을 herdr로 불러 쓴다 (서버가 import를 바꿔 내놓는다).
// 웹 보기에는 터미널이 없다: 터미널, 키보드 위치, 에이전트는 없는 것으로 답한다. 터미널이 살아 있는지는 muwi board가 알려 준다 (--terminals).
// 서버(src/server.ts)는 muwi 명령을 실행하고, 기록 폴더가 바뀌면 알린다. 부를 때는 주소에 붙은 토큰을 같이 보낸다.
const params = new URL(location.href).searchParams;
const token = params.get("t") ?? "";
/** ?sample을 붙이면 견본으로 그린다 (Herdr의 herdr-app check와 같다. 화면을 확인할 때 쓴다) */
const sample = params.has("sample");

const state = { home: "", platform: "macos", version: "" };
/** 이 페이지 파일을 내놓은 서버의 판 (서버가 index.html에 적는다. 적을 때 다듬는다: cleanVersion) */
const pageVersion = document.querySelector('meta[name="muwi-version"]')?.getAttribute("content") || "";
/** 서버가 페이지에 판을 적을 때처럼 다듬는다 (server.ts의 withVersion) */
const cleanVersion = (v) => String(v).replace(/[^A-Za-z0-9.+-]/g, "");
/** 서버의 판이 달라 다시 불러온 횟수 (이 탭에서). 다시 불러와도 다르면 그만한다 (끝없이 다시 불러오지 않게) */
const VERSION_RELOADS = "muwi.versionReloads";
const versionReloads = (value) => {
  try {
    if (value === undefined) return Number(sessionStorage.getItem(VERSION_RELOADS) ?? 0);
    if (value === null) sessionStorage.removeItem(VERSION_RELOADS);
    else sessionStorage.setItem(VERSION_RELOADS, String(value));
  } catch {
    // 저장소를 쓸 수 없으면 센 것으로 본다: 다시 불러오지 않는다
    return Infinity;
  }
  return 0;
};
const SHARED = "muwi.shared.";
const listeners = new Set();
/** watchFolder로 기다리는 호출들. 서버가 기록이 바뀌었다고 알리면 풀린다 */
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

/** 서버가 HTTP 오류로 답했을 때 붙이는 안내. 서버가 준 안내가 있으면 그것을 쓴다 */
const HTTP_HINTS = {
  // 토큰이 맞지 않는다
  403: "Run muwi web --status in a terminal and open the address it prints.",
  // ~/.local/bin/muwi가 setup이 넣은 파일이 아니라 서버가 끝났다
  409: "Run muwi setup, then muwi web, in a terminal.",
  // muwi 명령 파일을 잠깐 읽지 못했다 (Windows에서 백신이 잡았다)
  503: "Try again in a moment. The list reads again by itself.",
};
const HTTP_HINT = "If this stays, run muwi web --status in a terminal, or muwi web stop and then muwi web.";

/**
 * 서버를 부른다. 실패하면 그래프 칸이 보여 줄 안내(hint)를 붙인다: 칸의 기본 안내는 Herdr 앱의 것이다 (setup으로 칸 배치를 다시 적는다)
 */
async function api(path, body) {
  let r;
  try {
    r = await fetch(path, {
      method: body === undefined ? "GET" : "POST",
      headers: { "x-muwi-token": token, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch (e) {
    // 서버가 답하지 않는다 (다시 뜨거나 새 판으로 옮기는 중이거나, 꺼졌다)
    throw Object.assign(new Error("muwi web isn't answering. It may be restarting."), {
      cause: e,
      hint: "The page reads again by itself. If this stays, run muwi web in a terminal.",
    });
  }
  const j = await r.json().catch(() => undefined);
  // 200인데 JSON이 아니다: muwi web이 아닌 것이 그 주소에서 답했다 (서버가 꺼진 사이 다른 프로그램이 그 포트를 받았다). 기록을 읽지 못한 것으로 보이지 않게 알린다
  if (r.ok && (j === null || typeof j !== "object")) {
    throw Object.assign(new Error("muwi web isn't answering at this address. Another program may be using its port."), {
      hint: "The page reads again by itself. If this stays, run muwi web --status in a terminal.",
    });
  }
  if (!r.ok) {
    throw Object.assign(new Error(j?.error ?? `muwi web answered ${r.status}`), {
      status: r.status,
      hint: typeof j?.hint === "string" ? j.hint : HTTP_HINTS[r.status] ?? HTTP_HINT,
    });
  }
  return j;
}

/**
 * 첫 상태를 받는다. 페이지 파일을 받은 뒤 서버가 새 판으로 옮기거나 다시 뜨는 몇 초 사이면(연결 실패, 5xx) 잠시 뒤 다시 해 본다 (1분쯤까지).
 * 서버가 떠 있지 않을 때 연 페이지는 이 코드까지 오지 못한다 (브라우저의 연결 오류 화면이다. muwi web 뒤에 다시 불러온다).
 * 토큰이 틀렸거나 막힌 것(4xx)은 바로 알린다
 */
async function hello() {
  for (let i = 0; ; i++) {
    try {
      return await api("/api/hello");
    } catch (e) {
      if ((e?.status && e.status < 500) || i >= 25) throw e;
      await new Promise((resolve) => setTimeout(resolve, Math.min(500 * 2 ** i, 3000)));
    }
  }
}

/** Reload the page once the server reports a different version, capped at 3 tries per tab to avoid reload loops. */
function reloadForVersion() {
  const n = versionReloads();
  if (n >= 3) return false;
  versionReloads(n + 1);
  location.reload();
  return true;
}

/** 서버에서 첫 상태를 받고 알림을 듣는다. 칸을 띄우기 전에 부른다 */
export async function ready() {
  if (sample) {
    state.platform = /Win/i.test(navigator.platform) ? "windows" : /Mac/i.test(navigator.platform) ? "macos" : "linux";
  } else {
    Object.assign(state, await hello());
    // 페이지 파일은 옛 서버에서 받았는데 처음 답한 것이 새 서버다: 새 판의 페이지로 다시 불러온다 (세 번까지)
    if (pageVersion && state.version && cleanVersion(state.version) !== pageVersion) {
      if (reloadForVersion()) await new Promise(() => {});
    } else versionReloads(null);
    const wake = () => {
      const now = waiting;
      waiting = [];
      for (const resolve of now) resolve([]);
    };
    // 기록이 바뀌었다는 알림을 듣는다. 보이지 않는 탭은 연결을 닫는다: 브라우저는 한 주소에 연결을 6개까지만 열어서,
    // 탭마다 알림을 잡고 있으면 탭이 많을 때 기록을 읽지 못한다. 다시 보이면 붙고(붙으면 다시 읽는다), 그동안은 15초마다 다시 읽는 것으로 넘어간다
    let events = null;
    /** 페이지를 열며 처음 붙는 것: 방금 읽었으므로 다시 읽지 않는다 (가려진 채로 열렸으면 처음 보일 때 읽는다) */
    let first = document.visibilityState !== "hidden";
    /** 닫힌 알림 연결에 다시 붙기를 기다리는 것과, 이어서 실패한 횟수 */
    let again = null;
    let tries = 0;
    const listen = () => {
      if (events) return;
      clearTimeout(again);
      again = null;
      const mine = new EventSource(`/api/events?t=${encodeURIComponent(token)}`);
      events = mine;
      mine.addEventListener("changed", wake);
      // 브라우저는 연결이 끊기면 스스로 다시 붙지만, 200이 아니거나 알림이 아닌 답을 받으면 연결을 닫고 다시 붙지 않는다
      // (서버가 꺼진 사이 다른 프로그램이나 다른 기록 폴더의 서버가 그 포트에서 답했다). 닫혔으면 보이는 동안 잠시 뒤 새로 붙는다 (점점 늘려 15초까지)
      mine.addEventListener("error", () => {
        if (mine !== events || mine.readyState !== EventSource.CLOSED) return;
        events = null;
        if (document.visibilityState === "hidden") return;
        again = setTimeout(listen, Math.min(1000 * 2 ** tries++, 15_000));
      });
      // 붙었다 (다시 보이거나 서버가 다시 떴다): 그동안 바뀐 기록을 다시 읽는다. 서버가 새 판이면 페이지도 새 판으로 다시 불러온다
      // 처음 붙을 때도 판을 본다: 페이지 파일은 옛 서버에서 받고 처음 붙은 것은 옮겨 뜬 새 서버일 수 있다 (그때는 다시 읽지 않는다)
      mine.addEventListener("open", async () => {
        tries = 0;
        const opening = first;
        first = false;
        const now = await api("/api/hello").catch(() => null);
        if (now?.version && now.version !== state.version) {
          if (reloadForVersion()) return;
        }
        if (!opening) wake();
      });
    };
    const leave = () => {
      clearTimeout(again);
      again = null;
      events?.close();
      events = null;
      // 처음 붙기 전에 가렸어도, 다시 보이면 그동안 바뀐 기록과 서버의 판을 본다
      first = false;
    };
    document.addEventListener("visibilitychange", () => (document.visibilityState === "hidden" ? leave() : listen()));
    if (document.visibilityState !== "hidden") listen();
  }
  // 다른 탭(같은 주소)에서 바꾼 공유 값 (보는 중인 작업, 고정)
  addEventListener("storage", (e) => {
    if (e.key?.startsWith(SHARED)) changed();
  });
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
    colors = null;
    changed();
  });
  document.addEventListener("visibilitychange", changed);
  addEventListener("focus", changed);
  addEventListener("blur", changed);
}

/**
 * 그래프 칸이 muwi 명령의 실패나 읽을 수 없는 출력을 보여 줄 때의 안내. 칸의 기본 안내는 Herdr 칸의 것이다 (setup으로 칸 배치를 다시 적는다)
 */
const EXEC_HINT = "Run muwi status in a terminal to see the same error, and muwi setup if muwi itself doesn't run there.";
/** muwi가 이 페이지보다 새 기록 형식을 줄 때의 안내: muwi는 새 판인데 이 페이지의 서버는 옛 판에 남았다 */
const NEWER_HINT = "muwi was updated, but this page's server still runs the previous version. Run muwi web in a terminal to restart it, and this page reloads automatically.";

/** 프로그램을 실행한다. 서버는 muwi 명령만 실행한다 (~/.local/bin/muwi) */
export async function exec(command, args = [], options = {}) {
  const timeout = Math.min(Math.max(Number(options.timeout) || 30_000, 1000), 600_000);
  return { ...(await api("/api/exec", { command, args, timeout })), hint: EXEC_HINT, newerHint: NEWER_HINT };
}

export const home = () => state.home;
export const checking = () => sample;

export function shared(key) {
  try {
    const raw = localStorage.getItem(SHARED + key);
    return raw === null ? undefined : JSON.parse(raw);
  } catch {
    return undefined;
  }
}

export function setShared(key, value) {
  try {
    if (value === undefined || value === null) localStorage.removeItem(SHARED + key);
    else localStorage.setItem(SHARED + key, JSON.stringify(value));
  } catch {
    // 저장하지 못하면 이 탭에서만 그때그때 고른다
  }
  changed();
  return null;
}

/** 웹 보기에는 터미널이 없다 */
export const agents = () => [];
export const panes = () => [];
export const terminals = () => [];
export const focused = () => null;
/** Herdr 앱의 새 판 알림, 화면 배치, 칸에 준 값. 웹 보기에는 없다 (그래프 칸은 목록과 그래프를 한 칸에 그린다: variant full) */
export const updates = () => null;
export const layout = () => null;
export const props = () => ({});
export const window = () => ({ platform: state.platform, active: document.hasFocus(), visible: document.visibilityState === "visible" });
export const settings = () => ({ zoom: 1 });

/** 기다리다가 기록 폴더 아래가 바뀌면 풀린다 (바뀐 경로는 알려 주지 않는다: 그래프 칸은 다시 읽기만 한다) */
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

/** 셸이 한 낱말로 읽게 감싼다 */
const quote = (s) => (/^[\w@%+=:,./~-]+$/.test(s) ? s : `'${String(s).replace(/'/g, `'\\''`)}'`);
/** Windows 명령 프롬프트(cmd)가 한 낱말로 읽게 감싼다 */
const quoteCmd = (s) => (/^[\w@+=:,./\\~-]+$/.test(s) ? s : `"${String(s).replace(/"/g, '""')}"`);

/** 터미널에 붙여 넣을 한 줄. Windows는 명령 프롬프트(cmd)의 줄로 만든다 */
function commandLine(folder, argv) {
  if (state.platform === "windows") return [folder ? `cd /d ${quoteCmd(folder)} &&` : null, ...argv.map(quoteCmd)].filter(Boolean).join(" ");
  return [folder ? `cd ${quote(folder)} &&` : null, ...argv.map(quote)].filter(Boolean).join(" ");
}

/**
 * 칸이 부르는 Herdr 동작. 웹 보기는 터미널을 열거나 옮길 수 없다:
 * 새 탭에서 명령을 열라는 것(이어 하기, 업데이트)은 그 명령을 복사해 두고 터미널에 붙여 넣으라고 알린다. 터미널로 가라는 것은 갈 수 없다고 알린다
 */
export function run(name, args = {}) {
  if (name === "terminal.open" && Array.isArray(args.argv)) {
    const line = commandLine(args.folder, args.argv);
    const tell = (copied) =>
      notify({
        title: copied ? "Copied the command" : "Run this in a terminal",
        // Windows는 명령 프롬프트(cmd)의 줄이다 (PowerShell에서는 cd /d와 &&가 안 된다)
        body: copied ? `The web view can't open terminals. Paste it into ${state.platform === "windows" ? "Command Prompt (cmd)" : "a terminal"}:\n${line}` : line,
        level: "info",
      });
    navigator.clipboard?.writeText(line).then(() => tell(true), () => tell(false)) ?? tell(false);
  } else if (name === "pane.focus" || name === "terminal.peek") {
    notify({ title: "The web view can't switch terminals", body: "Go to that session in the app it runs in (Herdr, Orca or your terminal).", level: "info" });
  }
  return null;
}

let toastTimer = null;
/** 페이지 아래에 잠깐 알린다 */
export function notify(n) {
  const box = document.getElementById("toast");
  if (!box) return "";
  const title = document.createElement("b");
  title.textContent = String(n?.title ?? "");
  box.replaceChildren(title, ...(n?.body ? [document.createTextNode(String(n.body))] : []));
  box.classList.add("shown");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => box.classList.remove("shown"), n?.body && String(n.body).length > 80 ? 9000 : 5000);
  return "";
}

/**
 * Herdr 테마의 색 이름 → 브라우저의 밝은·어두운 모드. 그래프 칸은 색에 투명도를 붙여 쓰므로(tint) 모두 #rrggbb로 준다.
 * 배경·글·테두리는 index.html의 --orca-* 변수와 같은 값이다
 */
export function theme() {
  if (colors) return colors;
  const dark = matchMedia("(prefers-color-scheme: dark)").matches;
  const base = dark
    ? { background: "#1b1d22", foreground: "#e6e8eb", border: "#30343b", input: "#3b4048", raised: "#23262c", muted: "#9aa1ab" }
    : { background: "#ffffff", foreground: "#1f2328", border: "#d8dde3", input: "#c9ced6", raised: "#ffffff", muted: "#636c76" };
  const fixed = dark
    ? { accent: "#4c8dff", working: "#d29922", blocked: "#f0605a", done: "#3fb950", ansi5: "#b083f0" }
    : { accent: "#2563eb", working: "#b07d00", blocked: "#d1242f", done: "#1a7f37", ansi5: "#8250df" };
  const hover = mix(base.background, base.foreground, 0.08);
  colors = {
    foreground: base.foreground,
    background: base.background,
    canvas: base.background,
    surface: mix(base.background, base.foreground, dark ? 0.03 : 0.015),
    raised: base.raised,
    chrome: mix(base.background, base.foreground, 0.05),
    border: base.border,
    input: base.input,
    hover,
    selected: mix(hover, fixed.accent, 0.18),
    muted: base.muted,
    dim: mix(base.muted, base.background, 0.35),
    idle: base.muted,
    ...fixed,
  };
  return colors;
}

const rgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
/** a에서 b 쪽으로 t만큼 섞은 색 */
function mix(a, b, t) {
  const x = rgb(a), y = rgb(b);
  return `#${x.map((v, i) => Math.round(v + (y[i] - v) * t).toString(16).padStart(2, "0")).join("")}`;
}
