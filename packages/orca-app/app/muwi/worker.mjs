// muwi 그래프 칸의 워커 (Orca가 띄우는 Node 프로세스). 패널(index.html)은 네트워크도 파일도 못 쓰므로 여기서 한다.
//   muwi 명령 실행      패널의 exec 요청. ~/.local/bin/muwi만 실행한다 (muwi setup이 넣은 것)
//   기록 폴더 감시      ~/.muwi가 바뀌면 패널에 changed를 보낸다
//   터미널·키보드·에이전트  패널이 보이는 동안 orca terminal list --include-visual-layouts로 탭마다 고른 칸을 읽어
//                      키보드가 있는 터미널을 짐작하고(Orca가 알려 주지 않는다), 에이전트 상태는 Orca의 이벤트와 orca agent list로 안다
//   Herdr 동작          pane.focus·terminal.peek → 그 터미널로 간다, terminal.open → 새 탭에 연다
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const HOME = os.homedir();
const WIN = process.platform === "win32";
/** muwi setup이 넣은 muwi 명령. 패널이 실행해 달라는 것은 이것뿐이다 */
const MUWI = WIN ? path.join(HOME, ".local", "bin", "muwi.cmd") : path.join(HOME, ".local", "bin", "muwi");
const RUNS = path.join(HOME, ".muwi");
/** 이 파일이 있으면 패널이 견본 자료로 그린다 (그래프 칸을 고칠 때 화면을 확인하는 용도. herdr-app check와 같다) */
const CHECK = path.join(RUNS, ".orca-plugin-check");
/** 패널이 보이는 동안 키보드 위치를 묻는 간격, 에이전트 목록을 다시 받는 간격 */
const FOCUS_MS = 2000;
const AGENTS_MS = 10_000;
/** 패널이 이만큼 알리지 않으면 닫혔거나 가려진 것으로 본다 */
const PANEL_GONE_MS = 12_000;
/** orca terminal list로 받을 터미널 수 (Orca는 기본 200개까지 준다) */
const LIST_LIMIT = "100000";

/**
 * Orca의 CLI. 이 워커를 띄운 Orca 앱에 든 것을 먼저 쓴다 (Orca는 워커에 ORCA_CLI_*를 넘기지 않는다. 워커는 Orca 앱의 실행 파일로 돈다).
 * Orca가 앱에 넣는 CLI: macOS Resources/bin/orca, Linux resources/bin/orca-ide, Windows resources\bin\orca.exe.
 * Linux의 맨 orca는 GNOME의 화면 낭독기일 수 있어 부르지 않는다
 */
export function orcaCandidates(env = process.env, execPath = process.execPath, platform = process.platform) {
  const p = platform === "win32" ? path.win32 : path.posix;
  const list = [];
  if (env.MUWI_ORCA) list.push(env.MUWI_ORCA);
  if (env.ORCA_CLI_COMMAND) list.push(env.ORCA_CLI_COMMAND);
  if (env.ORCA_CLI_BIN_DIR) list.push(p.join(env.ORCA_CLI_BIN_DIR, "orca"));
  // macOS: …/Orca.app/Contents/MacOS/Orca → …/Orca.app/Contents/Resources/bin/orca
  if (platform === "darwin" && /\.app\/Contents\/MacOS\//.test(execPath)) list.push(p.resolve(p.dirname(execPath), "..", "Resources", "bin", "orca"));
  // Linux·Windows: <설치 폴더>/orca(.exe) 옆의 resources/bin
  if (platform === "linux") list.push(p.join(p.dirname(execPath), "resources", "bin", "orca-ide"));
  if (platform === "win32") list.push(p.join(p.dirname(execPath), "resources", "bin", "orca.exe"));
  if (platform === "darwin") list.push("/Applications/Orca.app/Contents/Resources/bin/orca", p.join(HOME, "Applications", "Orca.app", "Contents", "Resources", "bin", "orca"));
  list.push(platform === "linux" ? "orca-ide" : "orca");
  return [...new Set(list)];
}

/** Windows의 cmd.exe: PATH에서 찾지 않고 시스템의 것을 쓴다 */
const COMSPEC = process.env.ComSpec || path.win32.join(process.env.SystemRoot || "C:\\Windows", "System32", "cmd.exe");

/**
 * 패널이 실행해 달라는 것이 muwi 명령이면 실제로 실행할 프로그램, 아니면 null. 패널이 실행해 달라는 것은 muwi뿐이다.
 * Windows는 cmd.exe /d /c muwi.cmd …로 온다. 그때 cmd.exe는 시스템의 것(ComSpec)을 쓰고,
 * cmd가 명령으로 읽을 글자(& | < > ^ % ! " 줄바꿈)가 든 인자는 받지 않는다 (그래프 칸도 거르지만 막는 곳은 여기다)
 */
export function muwiProgram(command, args, { muwi = MUWI, win = WIN, comspec = COMSPEC } = {}) {
  if (command === muwi) return command;
  if (!win) return null;
  const cmd = /^cmd(\.exe)?$/i.test(command) || command.toLowerCase() === comspec.toLowerCase();
  if (!cmd || args[0] !== "/d" || args[1] !== "/c" || args[2] !== muwi) return null;
  if (args.slice(3).some((a) => /[&|<>^%!"\r\n]/.test(a))) return null;
  return comspec;
}

/** 셸이 한 낱말로 읽게 감싼다. 줄바꿈 같은 제어 문자가 있으면 $'…'로 (bash, zsh) */
export function shellQuote(s) {
  if (s && /^[\w@%+=:,./-]+$/.test(s)) return s;
  if (/[\x00-\x1f\x7f]/.test(s)) {
    const body = s.replace(/\\/g, "\\\\").replace(/'/g, "\\'").replace(/\n/g, "\\n").replace(/\r/g, "\\r").replace(/\t/g, "\\t")
      .replace(/[\x00-\x1f\x7f!]/g, (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, "0")}`);
    return `$'${body}'`;
  }
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** sh 스크립트 안에서 한 낱말로 읽게 감싼다. 작은따옴표 안은 줄바꿈도 그대로다 */
const shWord = (s) => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * 새 터미널의 셸에 칠 명령: 그 폴더에서 프로그램을 실행한다. 프로그램이 끝나면 터미널도 닫힌다 (Herdr의 terminal.open처럼).
 * 셸은 사람의 로그인 셸(zsh, bash, fish…)이라 따옴표 규칙이 다르다. 할 일은 sh 스크립트 파일로 적고(실행되자마자 스스로 지운다)
 * 셸에는 그 파일을 sh로 실행하는 짧은 명령만 친다 (@muwi/orca의 commandLine과 같다). Windows의 Orca 터미널에는 sh가 없다
 */
export function commandLine(argv, folder, { dir = os.tmpdir(), win = WIN } = {}) {
  if (win) throw Object.assign(new Error("Opening a session in a new Orca terminal needs sh, which Windows terminals don't have"), { code: "not_supported" });
  const file = path.join(dir, `muwi-open-${crypto.randomUUID()}.sh`);
  const missing = `muwi: couldn't find ${argv[0]}. It must be a command on PATH (shell functions and aliases can't run here)`;
  const script = [
    "#!/bin/sh",
    'rm -f -- "$0"',
    ...(folder ? [`cd ${shWord(folder)} || exec "\${SHELL:-/bin/sh}"`] : []),
    // 프로그램을 못 찾으면 까닭을 보이고 셸을 띄워 둔다 (터미널이 바로 닫히지 않게)
    `command -v ${shWord(argv[0])} >/dev/null 2>&1 || { printf '%s\\n' ${shWord(missing)} >&2; exec "\${SHELL:-/bin/sh}"; }`,
    `exec ${argv.map(shWord).join(" ")}`,
    "",
  ].join("\n");
  fs.writeFileSync(file, script, { mode: 0o600 });
  return { command: `exec sh ${shellQuote(file)}`, file };
}

/** 레이아웃 트리에서 터미널 칸들 (handle이 있는 것) */
function leaves(node, out = []) {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    for (const x of node) leaves(x, out);
    return out;
  }
  if (typeof node.handle === "string") out.push(node);
  for (const [k, v] of Object.entries(node)) if (k !== "handle" && v && typeof v === "object") leaves(v, out);
  return out;
}

/** 레이아웃 트리에서 탭 묶음(group)들 */
function groups(node, out = []) {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    for (const x of node) groups(x, out);
    return out;
  }
  if (node.type === "group" && Array.isArray(node.tabs)) out.push(node);
  for (const v of Object.values(node)) if (v && typeof v === "object") groups(v, out);
  return out;
}

/**
 * 키보드가 있을 터미널을 짐작한다. Orca는 작업 공간마다, 탭 묶음마다 고른 탭이 있고, 탭마다 고른 칸이 있다.
 *   작업 공간: 지금 보이는 작업 공간 (Orca가 알려 준 것: 그 작업 공간의 터미널들과 id). 모르면 레이아웃이 하나일 때 그것.
 *     id는 identity:·folder: 모양일 수 있어 레이아웃의 worktreeId와 다를 수 있다. 그래서 터미널로 먼저 찾는다
 *   탭 묶음: 하나면 그것, 여럿이면 고른 칸이 가장 최근에 바뀐 묶음 (before: 지난번에 본 묶음마다의 고른 칸)
 * 고른 칸이 터미널이 아니면(편집기, 브라우저) null
 */
export function focusFrom(layouts, workspace, before = new Map()) {
  const list = Array.isArray(layouts) ? layouts : [];
  const ws = typeof workspace === "string" ? { id: workspace, terminals: [] } : workspace ?? null;
  const handles = new Set(ws?.terminals ?? []);
  const byTerminals = handles.size ? list.find((l) => leaves(l.root).some((p) => handles.has(p.handle))) : null;
  const byId = ws?.id ? list.find((l) => l.worktreeId === ws.id || String(l.worktreeId).startsWith(`${ws.id}::`)) : null;
  const shown = byTerminals ?? byId ?? (list.length === 1 ? list[0] : null);
  const picks = new Map();
  for (const l of list) {
    for (const g of groups(l.root)) {
      const tab = g.tabs.find((t) => t.tabId === g.activeTabId);
      picks.set(g.groupId, `${tab?.tabId ?? ""}:${tab?.activeLeafId ?? ""}`);
    }
  }
  if (!shown) return { focused: null, picks };
  const gs = groups(shown.root);
  const moved = gs.filter((g) => before.has(g.groupId) && before.get(g.groupId) !== picks.get(g.groupId));
  const g = gs.length === 1 ? gs[0] : moved[0] ?? gs.find((x) => x.groupId === before.get("last")) ?? gs[0];
  if (!g) return { focused: null, picks };
  picks.set("last", g.groupId);
  const tab = g.tabs.find((t) => t.tabId === g.activeTabId);
  const leaf = leaves(tab?.panes).find((p) => p.leafId === tab?.activeLeafId) ?? leaves(tab?.panes).find((p) => p.active);
  if (!leaf) return { focused: null, picks };
  return {
    focused: { space: shown.worktreeId, tab: tab.tabId, pane: `${tab.tabId}:${leaf.leafId}`, terminal: leaf.handle, shown: null, agent: null, cwd: shown.worktreePath ?? null, selection: null },
    picks,
  };
}

/**
 * 새 터미널을 열 작업 공간들 (앞에서부터 해 본다):
 *   1. 경로가 그 폴더와 같은 이 컴퓨터의 작업 공간 (터미널 목록으로 안다), 그다음 path:<폴더> (Orca는 경로가 같은 작업 공간만 찾는다)
 *   2. 그 폴더를 담은 작업 공간 (안쪽부터: 저장소 안에 worktree가 있으면 worktree가 먼저)
 *   3. 지금 보이는 작업 공간, 터미널이 있는 작업 공간들
 * orca의 --worktree active는 화면의 작업 공간이 아니라 부른 프로세스의 폴더를 담은 작업 공간이라 워커(폴더 /)에서는 쓸 수 없다.
 * 원격(SSH) 작업 공간은 빼고 이 컴퓨터의 것만 쓴다: 새 터미널이 실행할 스크립트는 이 컴퓨터에 있다.
 * path:는 원격 작업 공간을 잡을 수 있다. 원격 작업 공간이 그 폴더를 담거나 같은데 이 컴퓨터 쪽에는 담은 작업 공간이 안 보이면 path:로는 찾지 않는다
 * (터미널 목록에는 터미널이 있는 작업 공간만 나와서, 그 안에 터미널 없는 원격 worktree가 있을 수 있다)
 */
export function openPlaces(folder, shown, terminals) {
  const list = (terminals ?? []).filter((t) => typeof t?.worktreeId === "string" && t.worktreeId);
  const isRemote = (t) => Boolean(t.executionHostId) && t.executionHostId !== "local";
  const remote = new Set(list.filter(isRemote).map((t) => t.worktreeId));
  const local = list.filter((t) => !isRemote(t));
  // Orca처럼 비교한다: NFC로 맞추고 겹친 /를 줄이고 끝 /를 뗀다 (macOS 폴더 고르기 창은 한글 이름을 NFD로 줄 수 있다)
  const trim = (p) => {
    const n = p.normalize("NFC").replace(/\/{2,}/g, "/");
    return n.length > 1 ? n.replace(/\/+$/, "") : n;
  };
  const at = folder ? trim(folder) : null;
  const rootOf = (t) => (typeof t.worktreePath === "string" && t.worktreePath ? trim(t.worktreePath) : null);
  const within = (t) => rootOf(t) && rootOf(t) !== at && at.startsWith(rootOf(t) === "/" ? "/" : `${rootOf(t)}/`);
  const same = at ? local.filter((t) => rootOf(t) === at).map((t) => t.worktreeId) : [];
  const holding = at ? local.filter(within).sort((a, b) => rootOf(b).length - rootOf(a).length).map((t) => t.worktreeId) : [];
  // 경로가 같은 원격 작업 공간이 보이면 늘, 담은 원격 작업 공간만 보이면 이 컴퓨터 쪽에 담은 것이 안 보일 때 path:를 건너뛴다
  const remoteSame = at && list.some((t) => isRemote(t) && rootOf(t) === at);
  const remoteHolds = at && list.some((t) => isRemote(t) && within(t));
  const byPath = at && !remoteSame && !(remoteHolds && !same.length && !holding.length) ? [`path:${folder}`] : [];
  const rest = [shown, ...local.map((t) => t.worktreeId)].filter((x) => typeof x === "string" && x && !remote.has(x));
  return [...new Set([...same.map((id) => `id:${id}`), ...byPath, ...[...holding, ...rest].map((id) => `id:${id}`)])];
}

/** Orca의 에이전트 상태 → Herdr의 상태 (waiting도 사람을 기다린다) */
const STATUS = { working: "working", blocked: "blocked", waiting: "blocked", done: "done" };

/**
 * 워커가 패널에 보내는 상태 (Herdr의 agents·panes·terminals·focused 모양).
 * terminals: orca terminal list의 붙어 있는 터미널, agents: 칸 키(paneKey) → { state, title, agent }
 */
export function hostState(terminals, agentsByPane, focused) {
  const live = terminals.filter((t) => typeof t.handle === "string" && t.connected !== false);
  const paneOf = (t) => `${t.tabId}:${t.leafId}`;
  const program = (name) => ({ key: name ?? "agent", name: name ?? "Agent", icon: null, tint: false, tile: null, color: null, shell: false, agent: true });
  /** 에이전트가 돌지 않는 칸: 셸 */
  const SHELL = { key: "shell", name: "Shell", icon: null, tint: false, tile: null, color: null, shell: true, agent: false };
  const agentOf = (t) => agentsByPane.get(paneOf(t)) ?? agentsByPane.get(t.handle);
  const agents = [];
  live.forEach((t, seq) => {
    const a = agentOf(t);
    if (!a || !STATUS[a.state]) return;
    agents.push({
      address: t.handle,
      pane: paneOf(t),
      space: t.worktreeId ?? "",
      space_name: path.basename(t.worktreePath ?? "") || (t.worktreePath ?? ""),
      tab: t.tabId ?? "",
      tab_index: 0,
      tab_name: t.title ?? "",
      status: STATUS[a.state],
      app: null,
      program: program(a.agent),
      title: a.title ?? t.title ?? "",
      pane_name: null,
      seq,
      pinned: false,
      focused: focused?.terminal === t.handle,
    });
  });
  const panes = live.map((t) => ({
    pane: paneOf(t),
    terminal: t.handle,
    tab: t.tabId ?? "",
    title: t.title ?? "",
    name: null,
    cwd: t.worktreePath ?? null,
    branch: t.branch || null,
    status: STATUS[agentOf(t)?.state] ?? null,
    app: null,
    program: agentOf(t) ? program(agentOf(t).agent) : SHELL,
    focused: focused?.terminal === t.handle,
    zoomed: false,
    movable: false,
  }));
  const terms = live.map((t, seq) => ({ address: t.handle, seq, title: t.title ?? "", cwd: t.worktreePath ?? null, selection: null }));
  return { agents, panes, terminals: terms, focused: focused ? { ...focused, agent: agents.find((a) => a.address === focused.terminal)?.address ?? null } : null };
}

/** @param {import('orca/worker').OrcaWorkerApi} orca */
export default async function activate(orca) {
  let bin = null;
  /** orca <args> --json. 답의 result, 실패면 던진다 */
  const orcaCli = async (args, timeout = 15_000) => {
    const tries = bin ? [bin] : orcaCandidates();
    for (const b of tries) {
      let out;
      try {
        out = await run(b, [...args, "--json"], { timeout });
      } catch (e) {
        if (e?.code === "ENOENT") continue;
        if (typeof e?.status !== "number") throw e;
        // 실패해도 --json이면 까닭을 JSON으로 준다
        out = { stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
      }
      bin = b;
      let j;
      try {
        j = JSON.parse(out.stdout);
      } catch {
        throw new Error((out.stderr || out.stdout || "orca failed").trim());
      }
      if (j?.ok) return j.result ?? {};
      throw Object.assign(new Error(j?.error?.message ?? "orca failed"), { code: j?.error?.code });
    }
    throw Object.assign(new Error("orca command not found"), { code: "not_found" });
  };

  let panelAt = 0;
  let panelVisible = false;
  /** 지금 보이는 작업 공간: { id, terminals: 그 작업 공간의 터미널 handle들 }. 모르면 null */
  let workspace = null;
  const workspaceOf = (context) => (context ? { id: context.workspaceId ?? null, terminals: (context.terminals ?? []).map((t) => t.id) } : null);
  let picks = new Map();
  /** 칸 키나 터미널 → 에이전트 상태 */
  const agentsByPane = new Map();
  let lastSent = "";
  let polling = false;

  const post = (state) => {
    const text = JSON.stringify(state);
    if (text === lastSent) return;
    lastSent = text;
    orca.panels.post("state", state);
  };

  const refreshAgents = async () => {
    try {
      const r = await orcaCli(["agent", "list"]);
      const seen = new Set();
      for (const a of r.agents ?? []) {
        const key = a.paneKey ?? a.terminalHandle ?? a.handle ?? a.terminalId;
        if (!key) continue;
        seen.add(key);
        agentsByPane.set(key, { state: a.state, title: a.title ?? null, agent: a.agent ?? null });
      }
      for (const key of [...agentsByPane.keys()]) if (!seen.has(key)) agentsByPane.delete(key);
    } catch (e) {
      orca.log(`agent list: ${e?.message ?? e}`);
    }
  };

  /** 터미널들과 키보드가 있을 터미널을 Herdr 모양으로 */
  const look = async () => {
    // 보이는 작업 공간을 다시 묻는다 (Orca 안의 호출이라 싸다). 그사이 생긴 터미널도 들어온다
    const context = await orca.host.call("workspace.readContext").catch(() => undefined);
    if (context !== undefined) workspace = workspaceOf(context);
    const r = await orcaCli(["terminal", "list", "--include-visual-layouts", "--limit", LIST_LIMIT]);
    const got = focusFrom(r.visualLayouts, workspace, picks);
    picks = got.picks;
    return hostState(r.terminals ?? [], agentsByPane, got.focused);
  };

  const poll = async () => {
    if (polling) return;
    if (!panelVisible || Date.now() - panelAt > PANEL_GONE_MS) return;
    polling = true;
    try {
      post(await look());
    } catch (e) {
      orca.log(`terminal list: ${e?.message ?? e}`);
    } finally {
      polling = false;
    }
  };

  setInterval(poll, FOCUS_MS);
  setInterval(() => {
    if (panelVisible && Date.now() - panelAt < PANEL_GONE_MS) refreshAgents().then(poll);
  }, AGENTS_MS);

  orca.events.on("agent.status.changed", (e) => {
    agentsByPane.set(e.paneKey, { state: e.state, title: e.title ?? null, agent: agentsByPane.get(e.paneKey)?.agent ?? null });
    if (e.terminalId) agentsByPane.set(e.terminalId, agentsByPane.get(e.paneKey));
    poll();
  });
  orca.events.on("workspace.changed", (e) => {
    workspace = workspaceOf(e?.context);
    poll();
  });

  // 기록 폴더 감시. 한꺼번에 바뀌는 것(여러 파일)은 모아서 한 번 알린다
  let timer = null;
  let batch = new Set();
  try {
    fs.mkdirSync(RUNS, { recursive: true });
    fs.watch(RUNS, { recursive: true }, (_type, file) => {
      if (file) batch.add(path.join(RUNS, String(file)));
      clearTimeout(timer);
      timer = setTimeout(() => {
        const paths = [...batch];
        batch = new Set();
        orca.panels.post("changed", paths);
      }, 150);
    });
  } catch (e) {
    orca.log(`watch ${RUNS}: ${e?.message ?? e}`);
  }

  orca.panels.handle("hello", async (input) => {
    panelAt = Date.now();
    panelVisible = Boolean(input?.visible ?? true);
    await refreshAgents();
    let state = { agents: [], panes: [], terminals: [], focused: null };
    try {
      state = await look();
    } catch (e) {
      orca.log(`terminal list: ${e?.message ?? e}`);
    }
    lastSent = JSON.stringify(state);
    return { home: HOME, platform: WIN ? "windows" : process.platform === "darwin" ? "macos" : "linux", check: fs.existsSync(CHECK), ...state };
  });

  orca.panels.handle("ping", (input) => {
    const wasHidden = !panelVisible || Date.now() - panelAt > PANEL_GONE_MS;
    panelAt = Date.now();
    panelVisible = Boolean(input?.visible);
    if (wasHidden && panelVisible) refreshAgents().then(poll);
    return null;
  });

  orca.panels.handle("exec", async (input) => {
    const command = String(input?.command ?? "");
    const args = Array.isArray(input?.args) ? input.args.map(String) : [];
    const program = muwiProgram(command, args);
    if (!program) throw Object.assign(new Error(`only ${MUWI} runs from the task graph`), { code: "not_permitted" });
    try {
      // Orca는 워커에 자기 CLI를 알려 주지 않는다. 워커가 찾아 둔 것을 muwi에 넘긴다 (muwi board가 Orca 터미널을 묻는다)
      const env = bin ? { ...process.env, MUWI_ORCA: bin } : process.env;
      const r = await run(program, args, { timeout: Number(input?.timeout) || 30_000, cwd: input?.cwd || undefined, env });
      return { code: 0, stdout: r.stdout, stderr: r.stderr };
    } catch (e) {
      if (typeof e?.status === "number") return { code: e.status, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
      throw Object.assign(new Error(e?.message ?? String(e)), { code: "action_failed" });
    }
  });

  orca.panels.handle("run", async (input) => {
    const name = String(input?.name ?? "");
    const args = input?.args ?? {};
    if (name === "pane.focus" || name === "terminal.peek") {
      // 칸 키(tab:leaf)로 왔으면 그 칸의 터미널을 찾는다
      let terminal = args.terminal ?? null;
      if (!terminal && args.pane) {
        const r = await orcaCli(["terminal", "list", "--limit", LIST_LIMIT]);
        terminal = (r.terminals ?? []).find((t) => `${t.tabId}:${t.leafId}` === args.pane)?.handle ?? null;
      }
      if (!terminal) return { focused: false };
      const r = await orca.host.call("terminal.focus", { terminalId: terminal });
      setTimeout(poll, 300);
      return r;
    }
    if (name === "terminal.open") {
      const argv = Array.isArray(args.argv) ? args.argv.map(String) : [];
      if (!argv.length) throw Object.assign(new Error("nothing to run"), { code: "invalid_params" });
      const folder = typeof args.folder === "string" && args.folder ? args.folder : null;
      const title = typeof args.name === "string" && args.name ? args.name : argv[0];
      const now = await orcaCli(["terminal", "list", "--include-visual-layouts", "--limit", LIST_LIMIT]).catch(() => ({}));
      const shown = focusFrom(now.visualLayouts, workspace, picks).focused?.space ?? null;
      let last = Object.assign(new Error("Orca has no open workspace to put the terminal in"), { code: "not_found" });
      const { command, file } = commandLine(argv, folder);
      try {
        for (const where of openPlaces(folder, shown, now.terminals)) {
          try {
            const r = await orcaCli(["terminal", "create", "--worktree", where, "--title", title, "--command", command, "--focus"], 60_000);
            setTimeout(poll, 500);
            return { terminal: r.terminal?.handle ?? null };
          } catch (e) {
            last = e;
            // 그 폴더를 담은 작업 공간이 없으면 다음 곳에 연다 (명령이 그 폴더로 옮겨 간다)
            if (e?.code !== "selector_not_found" && e?.code !== "selector_ambiguous" && e?.code !== "invalid_argument") throw e;
          }
        }
        throw last;
      } catch (e) {
        // 터미널을 열지 못했다: 실행되지 않을 스크립트를 지운다 (열렸으면 스크립트가 스스로 지운다)
        fs.rmSync(file, { force: true });
        throw e;
      }
    }
    // Herdr에만 있는 동작 (pane.close 같은 것): Orca에서는 할 것이 없다
    return null;
  });

  orca.commands.register("muwi.open", async () => {
    try {
      const r = await orcaCli(["plugin", "list"]);
      const me = (r.plugins ?? []).find((p) => p.id === "muwi" || String(p.key ?? p.pluginKey ?? "").endsWith(".muwi"));
      await orcaCli(["plugin", "open", me?.key ?? me?.pluginKey ?? "local.muwi", "--panel", "graph"]);
    } catch (e) {
      orca.log(`open: ${e?.message ?? e}`);
    }
    return null;
  });
}

/** 프로그램을 실행하고 출력을 받는다. 0이 아닌 코드로 끝나면 status·stdout·stderr를 담아 던진다 */
function run(command, args, { timeout, cwd, env = process.env } = {}) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout, cwd, maxBuffer: 8 * 1024 * 1024, env, windowsHide: true, encoding: "utf8" }, (err, stdout, stderr) => {
      if (err) {
        if (typeof err.code === "number") return reject(Object.assign(err, { status: err.code, stdout, stderr }));
        return reject(err);
      }
      resolve({ stdout, stderr });
    });
  });
}
