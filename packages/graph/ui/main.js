// muwi 그래프 칸 (Herdr 앱 mod).
// Orca에서도 이 파일을 그대로 돌린다: @muwi/orca-app이 gpui-kit·gpui-base·herdr 모듈을 Orca 플러그인 화면 위에 흉내 낸다 (packages/orca-app/app/muwi).
// AI가 적은 작업 계획과 진행 기록을 `muwi board`로 읽어 그린다. 기록도 세션도 바꾸지 않는다.
//   작업 목록: 급한 순서로 묶는다 (응답 대기가 위, 끝났는데 아직 안 본 작업은 "새 결과"). 사이드바에서는 Herdr의 Agents 칸 위에 놓여 작업만 보여 준다.
//             Agents 칸이 없는 자리(그래프 칸 안의 목록, 예전 배치)에서는 계획 없이 일하는 세션도 같이 보여 준다
//   그래프: 고른 작업의 계획 그대로. 카드와 선의 좌표는 `muwi board`가 ELK로 계산해서 준다. 기록이 바뀌면 전체를 다시 그린다.
//   타임라인: 큰 그래프 아래에 펼치는 실제로 일어난 일 (일한 쪽마다 한 줄, 계획이 바뀐 때)
//     관제탑: 끝나지 않은 작업·고정한 작업·보는 중을 탭과 상관없이 늘 큰 그래프 여럿과 맨 아래 지도 줄로 그린다 (자리 규칙은 lanes.js)
//   기록: 고른 노드의 기록 (맡은 세션, 걸린 시간, 읽은 skill, 문제 표시) 또는 작업의 기록 (계획이 바뀐 이유)
// 끌어서 옮기고, cmd/ctrl+스크롤로 확대한다. 지금 일어나는 곳(작업 중, 응답 대기)이 보이게 따라간다.
// 키보드가 있는 터미널이 바뀌면 그 터미널의 세션이 하는 작업이 보는 중이 된다 (나오는 작업은 그대로, 자리 순서만 바뀐다).
import { View, div, svg, image, PathBuilder } from "gpui-kit";
import { Input, InputState, v_flex, h_flex } from "gpui-base";
import { earlyChip, earlyLine, fitChips, redoChip, redoLine, skippedEdge } from "./cards.js";
import { cmdUnsafe, newTitle, refOf, unconfiguredTool } from "./refs.js";
import { LANE, justShelved, laneTargets, layoutLanes, togglePin } from "./lanes.js";
import { claimSeen, seenWorks, talksOf } from "./seen.js";
import { inBox, keepHover, markUnder, markWidth, MIN_BAR, STEP, timelineLayout } from "./timeline.js";
import {
  exec, home, theme, watchFolder, checking, shared, setShared, agents, panes, terminals, focused, updates, run, notify,
  layout as shownLayout, props as blockProps, window as appWindow, settings,
} from "herdr";
// 앱에 따라 없는 기능(공간 목록, Dock 배지 등)은 이름으로 가져오지 않는다: 그 앱이나 옛 판에는 없어서 칸이 뜨지 않는다
import * as host from "herdr";
const spaces = () => (typeof host.spaces === "function" ? host.spaces() : []);

const SELECTED = "muwi.selected";
/**
 * 이 칸이 읽을 수 있는 muwi board 출력의 형식 판 (코어의 BOARD_VERSION과 같다). 더 새 형식은 뜻이 바뀌었을 수 있어 그리지 않고 알린다
 * (muwi 명령만 새 판이다: 칸을 다시 넣지 않았다, 웹 보기 서버가 옛 판에 남았다). 옛 형식은 지금처럼 읽는다
 */
const BOARD_FORMAT = 2;
/** 사람이(또는 따라가기가) 작업을 고른 때. 다른 칸이 계획 없는 세션의 빈 화면을 풀 때 본다 */
const PICKED = "muwi.picked";
/**
 * 작업이나 노드를 눌러 그 작업을 한 대화의 터미널로 옮겨 간 때. 그 대화가 지금은 다른 작업에 붙어 있어도
 * 키보드를 따라가는 그래프 칸들이 그 작업으로 바꾸지 않고 누른 작업을 그대로 보여 주게 한다 { terminal, at }
 */
const JUMP = "muwi.jump";
/** 고정한 작업들 (고정한 순서). 모든 칸이 같이 쓰고 앱을 다시 켜도 남는다 */
const PINS = "muwi.pins";
/** 새 결과를 본 것으로 적기 시작한 칸이 있는 작업들 { 작업: 맡은 때 }. 칸이 여럿이어도(사이드바 목록, 그래프 칸) 한 칸만 적는다 (seen.js의 claimSeen) */
const SEEN = "muwi.seen";
const PLACE_NAME = { top: "Top", bottom: "Bottom", right: "Right" };
/** 큰 그래프 아래 타임라인 머리줄의 높이. 배치에 넘기는 크기를 잴 때 뺀다 */
const TIMELINE_HEAD = 24;
/** 펼친 타임라인의 가장 큰 높이: 큰 그래프 자리의 이 비율, 그리고 이 픽셀. 넘치는 줄은 안에서 세로로 넘긴다 (시간 축과 계획 바뀜 줄은 그대로) */
const TIMELINE_SHARE = 0.4, TIMELINE_MAX = 220;
/**
 * 펼친 타임라인 몸통에서 일한 쪽 줄들 말고 늘 차지하는 높이 (위아래 여백, 시간 축, 계획 바뀜 줄),
 * 사람이 끌어서 정할 수 있는 가장 작은 몸통 높이, 끌어 키워도 그래프에 남기는 높이
 */
const TL_BODY = 56, TL_MIN_H = 88, TL_GRAPH_MIN = 100;
/** 펼친 타임라인의 좌우 여백, 줄 이름의 너비, 줄 이름과 시간 축 사이. 시간 축의 너비를 셀 때도 쓴다 */
const TL_PAD = 12, TL_LABEL = 60, TL_GAP = 8;
/** 지도 줄의 높이: 펼쳤을 때(지도 한 줄)와 접었을 때. 큰 그래프 줄 수를 셀 때 뺀다 */
const STRIP_OPEN = 120, STRIP_FOLDED = 25;
/** 오른쪽 기록 칸의 가장 좁은 너비 */
const DETAIL_MIN = 220;

/**
 * Herdr 화면 배율(설정의 zoom). 칸 안에 놓는 길이(left·w 같은 것)는 이 배율이 곱해져 그려지는데,
 * 크기 변화(on_size_change)와 마우스 위치는 화면에 보이는 픽셀로 온다. 보이는 픽셀을 이 배율로 나눠야 같은 단위가 된다.
 * 나누지 않으면 배율이 0.9일 때 칸을 10% 좁게 알아서, 오른쪽·아래 끝에 걸친 노드를 칸 밖으로 보고 그리지 않는다
 */
function uiZoom() {
  try {
    const z = Number(settings()?.zoom);
    return Number.isFinite(z) && z > 0 ? z : 1;
  } catch {
    return 1;
  }
}
/** 보이는 픽셀로 잰 크기를 칸 안에 놓는 길이의 단위로 바꾼다 */
const unzoom = (s) => {
  const z = uiZoom();
  return { width: s.width / z, height: s.height / z };
};
/** 그래프 하나를 그리는 곳의 크기 (배율을 뺐다). 아직 모르면 null */
const laneSize = (lane) => (lane?.px ? unzoom(lane.px) : null);
/** 이 칸이 기억해 둔 값 (브라우저 저장소). 못 읽으면 null */
function remembered(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function remember(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // 기억하지 못하면 이번에만 그렇게 그린다
  }
}
const SPIN = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
/** 작업 n개 (영어 단수·복수) */
const tasks = (n) => `${n} task${n === 1 ? "" : "s"}`;
/** n개를 가리키는 말 (it·them) */
const them = (n) => (n === 1 ? "it" : "them");
/**
 * 보관함 일: muwi 명령, 한 줄 결과에서 실제로 바뀐 작업을 알아보는 말, 알림, 되돌리기.
 * done은 muwi 명령이 터미널에 내는 한국어 결과에서 찾는 말이라 화면에 나오지 않고, core의 출력과 같아야 한다 (cli.ts).
 * 끝 → 보관 → 삭제 순서다. 삭제는 작업 폴더를 통째로 휴지통에 옮기고 30일 동안 되살릴 수 있다
 */
const SHELF = {
  archive: { done: "보관했어요", busy: "Archiving…", fail: "Couldn't archive", text: (n) => `Archived ${tasks(n)}. Find ${them(n)} under "Archived" at the bottom of the list.`, undo: "unarchive" },
  unarchive: { done: "목록으로 꺼냈어요", busy: "Unarchiving…", fail: "Couldn't unarchive", text: (n) => `Moved ${tasks(n)} back to the list.`, undo: "archive" },
  delete: { done: "지웠어요", busy: "Deleting…", fail: "Couldn't delete", text: (n) => `Deleted ${tasks(n)}. You can restore ${n === 1 ? "it" : "them"} within 30 days.`, undo: "restore" },
  restore: { done: "되살렸어요", busy: "Restoring…", fail: "Couldn't restore", text: (n) => `Restored ${tasks(n)}. Find ${them(n)} under "Archived" at the bottom.`, undo: "delete" },
};
/** 상태 점. 치워 둔 작업(aside)은 속이 빈 원이다: 남은 것이 있지만 지금 할 일은 아니다 */
function stateDot(state, color, size) {
  const dot = div().flex_none().size(size).rounded_full();
  return state === "aside" ? dot.border(1.5).border_color(color) : dot.bg(color);
}

let badgeShown;
/**
 * 앱 아이콘(macOS Dock)의 배지에 나를 기다리는 작업(Needs you) 수를 띄운다. 그래프 칸을 보지 않아도, 다른 앱에 가 있어도 보인다.
 * 칸이 여럿이어도 같은 수를 적으니 마지막 것이 이겨도 같다. 바뀔 때만 적는다. 배지가 없는 앱(웹 보기, Orca)에서는 하지 않는다
 */
function showBadge(data) {
  if (typeof host.setBadge !== "function" || checking()) return;
  const n = (data.works ?? []).filter((w) => w.state === "waiting" && !w.archived).length;
  const text = n > 0 ? String(n) : null;
  if (text === badgeShown) return;
  badgeShown = text;
  host.setBadge(text);
}

/**
 * 결정을 기다린다고 적혔지만 사람이 이미 답해서 세션이 다시 일하는 노드(answered)는 하는 중으로 그린다.
 * 기록은 AI가 다음 start를 적을 때 풀리지만, 그사이(대화 요약 등으로 몇 초~몇 분) 사람에게 Needs you로 보이지 않게
 */
function resumeAnswered(data) {
  const fix = (n) => {
    if (n?.answered && n.status === "waiting") n.status = "doing";
  };
  for (const g of [...(data.graphs ?? []), data.selected].filter(Boolean)) for (const n of g.nodes ?? []) fix(n);
  for (const w of data.works ?? []) for (const n of w.active ?? []) fix(n);
}

const STATE_NAME = { waiting: "Needs you", blocked: "Blocked", doing: "In progress", aside: "Set aside", stalled: "Stalled", done: "Done" };
/**
 * 하는 노드가 없는 작업(앞 노드를 끝내고 다음 노드를 아직 시작하지 않음)은 그 작업의 세션이 하는 일로 보여 준다 (muwi의 between).
 * 다음 노드를 준비하면 작업 중, 세션이 멈췄으면 응답 대기(사람이 말해야 움직인다), 맡은 세션이 없으면 멈춤
 */
const BETWEEN_STATE = { working: "doing", asking: "waiting", stopped: "waiting", gone: "stalled", unknown: "doing" };
const BETWEEN_NAME = { working: "Preparing next node", asking: "Session needs input", stopped: "Session stopped", gone: "No session assigned" };
const STATUS_NAME = { todo: "To do", doing: "In progress", waiting: "Needs you", blocked: "Blocked", done: "Done" };
const AGENT_NAME = { working: "Session working", blocked: "Session needs input", done: "Session stopped", idle: "Session stopped" };
/**
 * 하는 중이라고 적힌 노드를 하던 세션이 일을 멈춘 모습 (muwi의 quiet).
 * 노드의 상태는 AI가 적은 것이라, 세션이 멈추면(사용 한도, 권한 확인, 말을 끝냄) 적어 줄 쪽이 없어 계속 작업 중으로 남는다.
 * 그래서 Herdr가 알려 주는 그 세션의 지금 상태로 다시 본다: 입력을 기다리면 asking, 멈춰서 다음 말을 기다리면 stopped.
 * 둘 다 사람이 말해야 다시 움직이므로 응답 대기로 보여 준다. 도구가 무엇이든 Herdr가 아는 세션이면 된다
 */
const quietOf = (status) => (!status || status === "working" ? null : status === "blocked" ? "asking" : "stopped");
const QUIET_NAME = { asking: "Session needs input", stopped: "Session stopped" };
/**
 * 백그라운드에서 도는 일을 기다리는 노드(muwi node <id> bg)의 글: 무엇을 기다리는지와 기다린 시간.
 * 세션이 말을 멈춰도 멈춘 것이 아니다 (끝나면 세션이 알아서 이어 간다). 오래된 표시가 눈에 띄게 시간을 붙인다
 */
const bgText = (bg, now) => `Background wait · ${bg.note} · for ${dur(Math.max(0, now - Date.parse(bg.at)))}`;
/**
 * 백그라운드 기다림인 노드와, 서브에이전트를 기다리는 노드(subLive: 그 노드를 하는 서브에이전트나, 세션이 직접 하는 노드면 그 세션이 띄운 서브에이전트가 아직 돈다)는
 * 세션이 멈춘 것(stopped)을 멈춘 것으로 보지 않는다.
 * 서브에이전트를 뒤에서 돌리는 세션은 차례를 끝내고 기다리므로 앱이 멈춤으로 알려 줄 수 있다. 입력을 기다리는 것(asking)은 사람이 필요한 일이라 그대로
 */
const bgQuiet = (n, q) => ((n.bg || n.subLive) && q === "stopped" ? null : q);
/** 세션(터미널)이 일을 멈춘 것을 처음 본 때. 멈춘 노드의 작업 시간을 거기서 세운다. 칸을 다시 그려도 남도록 칸 밖에 둔다 */
const QUIET_SINCE = new Map();
const RUN_NAME = { me: "Self", subagent: "Subagent", session: "New session" };
/** 멈추기 전의 노드 상태 (was in progress) */
const WAS_NAME = { doing: "was in progress", waiting: "was waiting for you", blocked: "was blocked", todo: "was to do", done: "was done" };
const wasIn = (status) => WAS_NAME[status] ?? `was ${status}`;
/** 세션 상태의 급한 정도 (Herdr의 Agents 칸과 같은 순서) */
const AGENT_RANK = { blocked: 3, working: 2, done: 1, idle: 0 };
/** Herdr가 직접 내는 레이아웃. muwi layout은 이걸 복제해서 바꾼다 */
const SHIPPED = ["main", "terminals", "win98"];

/** 에이전트가 제목 앞에 붙이는 상태 글자를 뗀다 (Herdr의 Agents 칸과 같은 규칙) */
const clean = (s) => (s ?? "").replace(/^[^\p{L}\p{N}\p{Ps}\p{Pi}]+/u, "").replace(/^\[ [!.] \] /, "").trim();

/** 프로그램 아이콘 (Herdr의 프로그램 표) */
function programIcon(p, size, color) {
  if (!p?.icon) return null;
  return p.tint ? svg(p.icon).size(size).flex_none().text_color(color) : image(p.icon).w(size).h(size).flex_none();
}

/**
 * muwi 명령을 실행한다 (muwi setup이 ~/.local/bin에 넣은 것).
 * Windows에서는 muwi.cmd를 cmd.exe로 실행한다. sh 스크립트는 Windows에서 바로 실행되지 않는다
 */
function runMuwi(args, options) {
  return exec(...muwiArgv(args), options);
}

/** muwi 명령을 실행할 프로그램과 인자 (새 탭의 터미널에서 실행할 때도 쓴다) */
function muwiArgv(args) {
  if (appWindow()?.platform === "windows") return ["cmd.exe", ["/d", "/c", `${home()}\\.local\\bin\\muwi.cmd`, ...args]];
  return [`${home()}/.local/bin/muwi`, args];
}

/** 나중에 알리라고 한 새 판 (그 판은 다시 알리지 않는다). 브라우저 저장소를 못 쓰면 이번에만 닫는다 */
const LATER_KEY = "muwi.update.later";
function laterVersion() {
  try { return localStorage.getItem(LATER_KEY); } catch { return null; }
}
function setLaterVersion(v) {
  try { localStorage.setItem(LATER_KEY, v); } catch { /* 이번에만 닫는다 */ }
}

/** 레이아웃 나무에서 id로 칸을 찾는다 */
function findNode(node, id) {
  if (!node || typeof node !== "object") return null;
  if (node.id === id) return node;
  for (const child of node.children ?? []) {
    const found = findNode(child, id);
    if (found) return found;
  }
  return null;
}

/** 레이아웃 나무에 조건에 맞는 칸이 있는가 */
function anyNode(node, match) {
  if (!node || typeof node !== "object") return false;
  if (match(node)) return true;
  return (node.children ?? []).some((child) => anyNode(child, match));
}

function ago(iso, now) {
  if (!iso) return "";
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

/** 걸린 시간: 1h 1m 1s. 진행 중인 노드는 초마다 늘어나므로 반올림하지 않고 버린다 */
function dur(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  if (h > 0) return `${h}h ${m}m ${sec}s`;
  if (m > 0) return `${m}m ${sec}s`;
  return `${sec}s`;
}

function clock(iso) {
  const d = new Date(iso);
  const p = (n) => String(n).padStart(2, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** #rrggbb에 투명도(0~1)를 붙인다 */
/** Herdr의 공간 색 이름이 표시에서 보이는 색 (Herdr의 Spaces 목록과 같은 값) */
const SPACE_MARK = { ansi6: "#22a99a", ansi3: "#e3814f", ansi4: "#5b8def", ansi5: "#8b7cf6", ansi2: "#3fae6a", ansi1: "#d9649a" };
/** 공간 표시의 글자: 이름이 이모지로 시작하면 그 이모지, 아니면 첫 글자 (Herdr의 Spaces 목록과 같은 규칙) */
function spaceAvatar(name) {
  return /^\p{Extended_Pictographic}\uFE0F?/u.exec(name)?.[0] ?? ([...name][0]?.toUpperCase() ?? "?");
}
/** 프로젝트 이름표의 기본 색들 (밝은 배경과 어두운 배경 둘 다에서 읽히는 중간 밝기) */
const PROJECT_COLORS = ["#e5737b", "#5b9cf0", "#d9a441", "#5fb37a", "#b67be0", "#3fb3c2", "#e08a4f"];
function tint(c, a) {
  if (typeof c !== "string" || c.length !== 7) return c;
  return c + Math.round(a * 255).toString(16).padStart(2, "0");
}

/** 꺾이는 점들을 둥근 모서리로 잇는다 */
function roundPath(b, pts, r) {
  b = b.move_to(pts[0][0], pts[0][1]);
  for (let i = 1; i < pts.length - 1; i++) {
    const [px, py] = pts[i - 1], [cx, cy] = pts[i], [nx, ny] = pts[i + 1];
    const d1 = Math.hypot(cx - px, cy - py) || 1, d2 = Math.hypot(nx - cx, ny - cy) || 1;
    const rr = Math.min(r, d1 / 2, d2 / 2);
    b = b.line_to(cx + ((px - cx) / d1) * rr, cy + ((py - cy) / d1) * rr)
      .curve_to(cx + ((nx - cx) / d2) * rr, cy + ((ny - cy) / d2) * rr, cx, cy);
  }
  const [lx, ly] = pts[pts.length - 1];
  return b.line_to(lx, ly);
}

/** 이어 하기 버튼을 누른 뒤 이만큼은 다시 누르지 못하게 한다 (반응이 없어 보여 여러 번 눌러 탭이 여럿 뜨지 않게) */
const OPENING_MS = 3000;
/** Claude 세션 id 모양. 이 모양이면 claude --resume <id>로 그 대화를 다시 열 수 있다 */
const CLAUDE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAMPLE_CLOSED = "0f0e0d0c-0b0a-4909-8807-060504030201";

/** herdr-app check가 그래프를 그리는 코드까지 확인할 수 있게 하는 작은 견본 */
const SAMPLE = (() => {
  const node = (id, title, status, x, extra = {}) => ({
    id, title, after: [], status, attempts: status === "todo" ? 0 : 1, spentMs: 65000, skills: [], flags: [], tries: [], spawns: [], seen: true, instant: false, ...extra,
  });
  // 견본은 화면의 모든 갈래를 한 번씩 지나가게 만든다 (herdr-app check가 이걸로 그려 본다):
  // 다시 한 노드(뒤 노드에서 돌아온 것과 앞 회차의 결과), 나중에 넣은 노드, 서브에이전트가 도운 회차, 훅이 보지 못한 회차,
  // 한꺼번에 적은 회차, 새 세션에 맡긴 노드, 빠진 노드, 타임라인, 앞 노드(spec)가 끝나기 전에 시작한 노드(impl)와 그 점선
  const who = { kind: "me", session: "s1", agents: [{ id: "a1", kind: "Explore" }] };
  const at = (m) => `2026-01-01T00:${String(m).padStart(2, "0")}:00.000Z`;
  const tries = [
    { n: 1, startedAt: at(2), endedAt: at(3), spentMs: 60000, status: "done", note: "처음 결과", who: { kind: "me", session: "s1", agents: [] }, skills: [], seen: false, instant: false },
    { n: 2, startedAt: at(5), endedAt: at(6), spentMs: 1000, status: "blocked", note: "막힘", who: { kind: "subagent", session: "s1", agents: [{ id: "a2", own: true }] }, skills: [], seen: true, instant: true, why: "견본 근거" },
    { n: 3, startedAt: at(8), spentMs: 5000, status: "doing", who, seen: true, instant: false, why: "검토에서 걸림",
      skills: [{ skill: "team-rules", state: "read", count: 2, via: "file", agent: true, guess: true }, { skill: "spec-reader", state: "loaded", count: 0, via: "tool" }] },
  ];
  const nodes = [
    node("read", "티켓·기획 읽기", "done", 28, { attempts: 2, note: "요구사항 2건", skills: [{ skill: "spec-reader", state: "read", count: 1, via: "tool" }],
      redo: [{ attempt: 2, prev: "요구사항 1건" }] }),
    node("spec", "스펙 확인", "doing", 28, { session: "s1", who: { kind: "subagent", session: "s1", agents: [{ id: "a3", own: true }] } }),
    node("impl", "구현", "doing", 308, { after: ["read", "spec"], early: true, session: "s1", attempts: 3, who, tries, skills: tries[2].skills, run: "session", show: "pane", offPlan: true,
      redo: [{ attempt: 2, prev: "처음 결과" }, { attempt: 3, from: "review", fromTitle: "검토", reason: "검토에서 걸림" }],
      spawn: { at: at(0), terminal: "t9", task: "견본으로 맡긴 말" }, spawns: [{ at: at(0), terminal: "t9", task: "견본으로 맡긴 말" }] }),
    node("review", "검토", "done", 588, { after: ["impl"], added: true, note: "꼭 고칠 것 1" }),
    node("pr", "PR 올리기", "waiting", 868, { after: ["review"], note: "PR 올릴까요?", seen: false, closed: true, session: SAMPLE_CLOSED, flags: [{ at: at(0), text: "견본" }] }),
  ];
  const segment = (node, title, attempt, lane, kind, start, end, extra = {}) => ({ node, title, attempt, lane, kind, start: at(start), end: end === null ? null : at(end), ...extra });
  const timeline = {
    segments: [
      segment("read", "티켓·기획 읽기", 1, "s1", "doing", 0, 1, { note: "요구사항 1건", done: true }),
      segment("lint", "lint", 1, "s1", "doing", 1, 2, { gone: true }),
      segment("read", "티켓·기획 읽기", 2, "s1", "doing", 2, 2, { note: "요구사항 2건", done: true, instant: true }),
      segment("impl", "구현", 1, "s1", "doing", 2, 3, { note: "처음 결과", done: true }),
      segment("impl", "구현", 2, "a2", "blocked", 5, 6, { note: "막힘", why: "견본 근거" }),
      segment("review", "검토", 1, SAMPLE_CLOSED, "doing", 6, 7, { note: "꼭 고칠 것 1", done: true }),
      segment("impl", "구현", 3, "s1", "doing", 8, null, { why: "검토에서 걸림" }),
      // 같은 쪽이 구현하는 동안 물어 둔 질문 (겹치는 막대는 층을 나눠 쌓는다), 물은 뒤 바로 끝냈다
      segment("read", "티켓·기획 읽기", 2, "s1", "waiting", 8, 9, { note: "범위는?", result: "둘 다 읽음" }),
      // 닫힌 세션의 응답 대기는 닫힌 때에 끝난다
      segment("pr", "PR 올리기", 1, SAMPLE_CLOSED, "waiting", 7, 9, { note: "PR 올릴까요?", cut: "closed" }),
    ],
    lanes: [{ key: "s1", sub: false, name: "세션" }, { key: SAMPLE_CLOSED, sub: false, name: "세션 2" }, { key: "a2", sub: true, name: "서브 1" }],
    marks: [{ at: at(4), by: "human", why: "견본", added: ["review"], removed: ["lint"], changed: ["impl"] }],
  };
  const work = {
    work: "sample", title: "견본 작업", request: "견본", state: "waiting", updatedAt: "2026-01-01T00:00:00.000Z",
    counts: { total: 5, todo: 0, doing: 2, waiting: 1, blocked: 0, done: 2 },
  };
  return {
    works: [
      { ...work, project: "shop-web", past: false, active: [{ id: "pr", title: "PR 올리기", status: "waiting", note: "PR 올릴까요?" }] },
      { ...work, work: "stalled", project: "shop-web", title: "멈춘 작업", state: "stalled", past: false, active: [{ id: "x", title: "하던 일", status: "doing", closed: true }] },
      { ...work, work: "moved", title: "다른 작업으로 넘어간 작업", state: "aside", between: "gone", movedTo: "sample", past: false, active: [{ id: "z", title: "하던 일", status: "doing", moved: "sample" }] },
      { ...work, work: "fresh", title: "새 결과 작업", state: "done", unread: true, past: false, active: [] },
      { ...work, work: "between", title: "다음 노드를 준비하는 작업", state: "doing", between: "working", past: false, active: [] },
      { ...work, work: "quiet", title: "세션이 멈춘 작업", state: "waiting", quiet: "stopped", past: false, active: [{ id: "y", title: "하던 일", status: "doing", quiet: "stopped" }] },
      { ...work, work: "bg", title: "백그라운드 작업을 기다리는 작업", state: "doing", past: false, active: [{ id: "e2e", title: "전체 e2e", status: "doing", bg: { note: "e2e 네 호스트", at: at(3) } }] },
      { ...work, work: "old", title: "지난 작업", state: "done", past: true, active: [] },
      { ...work, work: "finished", title: "끝난 작업", state: "done", past: false, active: [] },
      { ...work, work: "shelved", title: "보관한 작업", state: "done", archived: true, past: false, active: [] },
      // 봇이 넘긴 작업은 봇 아래에 모인다
      { ...work, work: "handed-ask", project: "shop-web", title: "봇이 넘긴 작업 (응답 대기)", state: "waiting", bot: "dispatch", past: false, active: [{ id: "branch", title: "브랜치 정하기", status: "waiting", note: "어느 브랜치에서 딸까요?" }] },
      { ...work, work: "handed-run", project: "shop-api", title: "봇이 넘긴 작업 (작업 중)", state: "doing", bot: "dispatch", past: false, active: [{ id: "impl", title: "구현", status: "doing" }] },
    ],
    projects: [{ name: "shop-web", root: "/work/shop-web", short: "SW" }, { name: "shop-api", root: "/work/shop-api", short: "SA", color: "#5fb37a" }],
    bots: [{ name: "dispatch", about: "요청을 나눠 새 세션에 넘긴다", terminal: "t1", works: ["handed-new", "handed-ask", "handed-run"],
      starting: [{ work: "handed-new", at: "2026-01-01T00:00:00.000Z", task: "견본으로 넘긴 말", terminal: "t1" }] },
      { name: "review", about: "PR 리뷰 요청을 받아 넘긴다", works: [] }],
    errors: [],
    // herdr-app check는 견본으로 새 판 배너까지 그려 본다
    update: { current: "0.9.0", latest: "0.10.0", url: "https://github.com/Ssoon-m/muwi/releases/tag/v0.10.0" },
    sessions: [{ key: "s1", terminal: "t1", work: "sample", seenAt: "2026-01-01T00:00:00.000Z" }],
    owners: { t1: "s1" },
    suggest: false,
    selected: {
      ...work, nodes, outside: [], compacts: [], flags: [], lead: "s1", helpers: { sessions: 1, subagents: 2 },
      edges: [{ from: "read", to: "impl" }, { from: "spec", to: "impl" }, { from: "impl", to: "review" }, { from: "review", to: "pr" }],
      gone: [{ at: at(4), id: "lint", title: "lint", status: "doing", why: "견본" }],
      changes: [{ at: at(4), by: "human", why: "견본", first: false, added: ["review"], removed: ["lint"], changed: ["impl"] }],
      sessions: { s1: { label: "t1", tool: "claude", terminal: "t1" }, [SAMPLE_CLOSED]: { label: "t2", tool: "claude", terminal: "t2", cwd: "/tmp/sample repo" } },
      resumable: [SAMPLE_CLOSED], exists: { "/tmp/sample repo": true },
      timeline,
      // 다시 한 노드(read, impl)의 카드는 셋째 줄만큼 높다. spec은 read 아래에 둔다
      layout: {
        width: 1120, height: 212,
        nodes: nodes.filter((n) => n.id !== "spec").map((n, i) => ({ id: n.id, x: 28 + i * 280, y: 28, w: 224, h: n.redo ? 78 : 62 }))
          .concat([{ id: "spec", x: 28, y: 122, w: 224, h: 62 }]),
        edges: [
          { key: "read|impl", from: "read", to: "impl", points: [[252, 67], [308, 67]] },
          { key: "spec|impl", from: "spec", to: "impl", points: [[252, 153], [280, 153], [280, 83], [308, 83]] },
          { key: "impl|review", from: "impl", to: "review", points: [[532, 67], [588, 59]] },
          { key: "review|pr", from: "review", to: "pr", points: [[812, 59], [868, 59]] },
        ],
      },
    },
  };
})();

/**
 * 자리마다 다른 모양으로 쓴다 (레이아웃이나 pane의 props.variant)
 *   full (기본): 작업 목록 + 그래프 + 기록. muwi open으로 터미널 아래에 연 칸
 *   list:        작업 목록만 (사이드바의 Agents 칸 위. muwi layout이 넣는다. props.sessions가 false면 세션은 그리지 않는다)
 *   graph:       그래프와 기록만 (터미널 아래. 목록은 사이드바에서 고른다)
 * 고른 작업은 shared 상태로 칸끼리 나눠 쓴다. props.work를 주면 그 작업에 고정한다.
 */
export default class Muwi extends View {
  init(_props, cx) {
    this.data = null;
    this.error = null;
    this.selected = null;
    this.node = null;
    /** 기록 칸에서 보는 탭: work(시킨 말·계획이 바뀐 기록) 또는 node(고른 노드) */
    this.tab = "work";
    /** 좁은 칸(기록이 그래프 아래)에서 기록을 폈는가. 넓은 칸은 늘 펴 둔다 */
    this.drawer = false;
    /** 칸 전체 크기, 보이는 픽셀. 쓸 때는 배율을 뺀 size를 쓴다 */
    this.sizePx = { width: 900, height: 400 };
    this.loading = false;
    this.again = false;
    this.watching = false;
    this.lastLoad = 0;
    /** 그래프마다 옮기기·확대 상태 (작업 → { pan, zoom, press, px(그리는 곳), areaPx(그래프와 타임라인 자리), focusKey }). 나눠 그린 그래프는 저마다 움직인다 */
    this.lanes = new Map();
    /** 타임라인을 펼친 큰 그래프들 (작업). 그래프마다 따로 열고 닫는다 */
    this.timelineOpen = new Set();
    /** 마우스를 올린 타임라인의 ◆ ({ work, at(그 표시의 첫 변경 시각), frame(마지막으로 그린 때) }). 그때를 지나는 세로선을 그 동안만 긋는다 (timeline.js keepHover) */
    this.markHover = null;
    /** 그린 횟수. ◆에 올린 마우스가 아직 유효한지(그 타임라인을 바로 앞에도 그렸는지) 보는 데 쓴다 */
    this.frame = 0;
    /** 그래프 배치에 넘기는 크기(그래프 하나를 그리는 곳, 타임라인을 접었을 때), 보이는 픽셀. 쓸 때는 배율을 뺀 canvasSize를 쓴다 */
    this.fitPx = null;
    /** 기록 칸과 머리줄에 나오는 작업 (큰 그래프를 눌러 고름). 없으면 보는 중인 작업. 칸마다 따로다 */
    this.picked = null;
    /** 기록 칸에 나오는 작업 (마지막으로 그린 것) */
    this.mainWork = null;
    /** 자동으로 채운 큰 그래프 자리 (lanes.js의 arrange가 돌려준 것. 다음에 그대로 넘겨 자리를 지킨다) */
    this.autoSlots = [];
    /** 그래프 칸에 나올 작업들 (마지막으로 그린 것). 읽을 때 이 작업들의 그래프를 함께 읽는다 */
    this.laneTargets = [];
    /** 마지막으로 읽을 때 그래프를 달라고 한 작업들 (못 읽은 작업을 계속 조르지 않게) */
    this.asked = new Set();
    /** 큰 그래프들이 놓이는 곳의 크기, 보이는 픽셀 */
    this.lanesPx = null;
    /** 보는 방식(split 나눠 보기, focus 크게 보기)과 지도 줄을 접었는가. 칸마다 기억한다 */
    this.laneMode = remembered("laneMode") === "focus" ? "focus" : "split";
    this.stripFolded = remembered("stripFolded") === "1";
    /** 넓은 칸의 오른쪽 기록 칸(작업 · 노드)을 접었는가. 접으면 얇은 띠만 남고 그래프가 그만큼 넓어진다 */
    this.detailFolded = remembered("detailFolded") === "1";
    /** 여러 작업을 나눠 그리는 중인가 (마지막으로 그린 것) */
    this.lanesOn = false;
    /** 마지막으로 그릴 때 보는 중이던 작업. 바뀌면 큰 그래프를 눌러 고른 것을 푼다 */
    this.lastWant = undefined;
    this.stale = false;
    this.showPast = false;
    /** 보관한 작업 묶음을 펼쳤는가, 마우스가 올라간 작업 줄 (보관 버튼을 보여 준다), 보관하거나 꺼내는 중 */
    this.showShelf = false;
    this.hoverRow = null;
    this.shelving = false;
    /** 목록 아래의 알림: 보관·꺼내기의 결과와 되돌리기, 못 했을 때의 까닭. 잠시 뒤에 사라진다 */
    this.shelfToast = null;
    this.toastSeq = 0;
    /** 복사 칩을 눌러 방금 복사한 글 ({text, id}). 잠깐 "복사했어요"로 보인다 */
    this.copied = null;
    this.copySeq = 0;
    /** 작업 제목을 고치는 중 ({work, where, current, state, busy, next, error, left}). where: 기록 칸 머리(record), 맨 위 제목 줄(head), 목록 줄(row)의 ✎ */
    this.renaming = null;
    /** 방금 바꾼 작업 제목 ({work, title, at}). 다시 읽어 올 때까지 옛 제목이 번쩍 보이지 않게 이걸 보여 준다 */
    this.renamed = null;
    /** 입력칸을 떠난 뒤에 실패한 제목 바꾸기 ({work, text, at}). 이 칸의 머리줄, 기록 칸 머리, 목록 줄에 15초 동안 나온다 */
    this.renameError = null;
    /** 마우스가 맨 위 제목 줄 위에 있다 (✎를 보여 준다) */
    this.hoverHead = false;
    /** 접어 둔 묶음 (작업 목록의 "응답 대기" 같은 것) */
    this.folded = new Set();
    /** 키보드가 있는 터미널과 그 작업. 바뀔 때만 따라간다 (사람이 고른 것을 덮어쓰지 않게) */
    this.followKey = null;
    this.followTo = null;
    /** 키보드가 있는 터미널의 세션이 계획 없이 일하는 중이다 */
    this.planless = false;
    /** 계획 없는 세션을 보게 된 때의 PICKED. 그 뒤 누가 작업을 고르면 빈 화면을 푼다 */
    this.planlessSince = 0;
    /** 화면 바꾸기 안내 */
    this.applying = false;
    this.bannerNote = null;
    this.bannerClosed = false;
    /** muwi 새 판 안내를 이번에 닫았다 (나중에) */
    this.updateClosed = false;
    /** 그래프 칸의 자리를 바꾸는 중 */
    this.moving = false;
    /** 그래프를 위→아래로 그렸는가 (마지막으로 읽은 것) */
    this.loadedDown = null;
    /** 마지막으로 읽을 때 넘긴 그래프 칸 크기. 칸이 크게 바뀌면 그 크기에 맞춰 다시 배치한다 */
    this.loadedFit = null;
    /** 읽어 둔 작업의 그래프 (작업 → 마지막으로 읽은 것). 탭을 옮기면 이것을 바로 보여 주고 새로 읽는 것은 뒤에서 한다 */
    this.views = new Map();
    /** 본 것으로 적고 있는 작업 (새 결과). 못 적었으면 이 칸이 다시 켜질 때까지 다시 하지 않는다 */
    this.viewing = new Set();
    /** 오른쪽 기록 칸의 너비. 경계를 끌어서 바꾸고, 바꾼 너비를 기억한다 */
    this.detailW = (() => {
      try {
        const w = Number(localStorage.getItem("detailW"));
        return w >= DETAIL_MIN && w <= 900 ? w : 300;
      } catch {
        return 300;
      }
    })();
    this.resizing = null;
    /**
     * 펼친 타임라인 몸통의 높이. 위쪽 경계를 끌어서 정하고 기억한다 (모든 큰 그래프가 같이 쓴다).
     * null이면 저절로: 줄 수만큼, 큰 그래프 자리의 40%(넘어도 220)까지. 경계를 두 번 누르면 저절로 돌아간다
     */
    this.timelineH = (() => {
      try {
        const raw = localStorage.getItem("timelineH");
        const h = raw === null ? NaN : Number(raw);
        return Number.isFinite(h) && h >= TL_MIN_H ? h : null;
      } catch {
        return null;
      }
    })();
    /** 타임라인 경계를 끄는 중: { work, y(누른 곳), h(누를 때의 몸통 높이), max, moved } */
    this.tlResizing = null;
    /**
     * 타임라인 높이를 마지막으로 바꾼 때. 그 직후에 그리는 곳의 크기가 바뀌면 타임라인 때문이므로 사람이 옮기고 키워 둔 그래프를 지킨다.
     * 크기 변화는 다음 그리기에서야 알려지므로, 마지막으로 움직이고 바로 놓으면 그때는 이미 끌기가 끝나 있다 (tlResizing만으로는 가를 수 없다)
     */
    this.tlChangedAt = 0;
    /** 방금 놓은 끌기가 높이를 바꿨다 (그 누르기를 두 번 누르기로 세지 않는다) */
    this.tlMoved = false;
    /** 작업마다 마지막으로 그린 타임라인 몸통의 높이 (끌기 시작할 때 쓴다) */
    this.tlShown = new Map();
    if (checking()) {
      this.data = SAMPLE;
      // 나눠 그리는 코드를 점검할 때 큰 그래프와 작은 지도에 그릴 견본 그래프
      for (const w of SAMPLE.works) this.views.set(w.work, { ...SAMPLE.selected, work: w.work, title: w.title, state: w.state });
      this.node = "impl";
      this.tab = "node";
      // check는 노드 탭으로 시작하므로 작업 탭 머리를 노드 탭 아래에 따로 그려 본다 (detail).
      // 제목을 고치는 자리마다 견본 상태를 그려 본다 (editAt): 기록 칸 머리는 입력칸과 실패 이유·저장 중, 맨 위 제목 줄은 입력칸과 실패 이유,
      // 목록 줄은 입력칸과 실패 이유·저장 중. 둘째 작업은 ✎와 복사한 칩, 넷째는 떠난 뒤의 실패 (기록 칸 머리와 목록 줄)
      const [a, b, c, d, e] = SAMPLE.works;
      const field = (w, where, extra) => ({ work: w.work, where, current: w.title, state: InputState.new({ value: w.title, placeholder: "Task title" }), busy: false, next: null, error: null, left: false, ...extra });
      const saving = (w, where) => ({ work: w.work, where, current: w.title, busy: true, next: "바꾸는 중인 제목", error: null, left: false });
      this.checkEdits = [
        field(a, "record", { error: "Couldn't rename: 견본" }),
        saving(c, "record"),
        field(SAMPLE.selected, "head", { error: "Couldn't rename: 견본" }),
        field(b, "row", { error: "Couldn't rename: 견본" }),
        saving(e, "row"),
        saving(c, "head"),
      ];
      this.copied = { text: b.work, id: 0 };
      this.renameError = { work: d.work, text: "Couldn't rename to \"견본\": 견본", at: 0 };
      // 타임라인까지 그려 본다
      for (const w of SAMPLE.works) this.timelineOpen.add(w.work);
      // herdr-app check는 견본으로 보관함과 알림 줄까지 그려 본다
      this.showShelf = true;
      this.shelfToast = { id: 0, text: SHELF.delete.text(1), undo: { works: ["finished"], action: "restore" } };
      return;
    }
    this.load(cx);
    this.watch(cx);
    // 다른 칸에서 작업을 바꿨으면 바로, 아니면 15초마다 다시 읽는다 (걸린 시간 갱신, 폴더 감시가 안 될 때 대비).
    // 다시 읽을 때만 화면을 다시 그린다
    cx.timer.every(1000, (cx) => {
      this.seenHere(cx);
      if (this.stale || Date.now() - this.lastLoad > 15000) {
        this.stale = false;
        this.load(cx);
      } else if (this.ticking() || (this.opening && Date.now() - this.opening.at < OPENING_MS + 1000)) {
        cx.notify(); // 진행 중인 노드의 작업 시간을 초마다 늘리고, "Opening…"을 제때 푼다
      }
    });
    // 키보드가 다른 터미널로 옮겨 가면 곧바로 그 작업으로 바꾼다 (그리는 중에는 공유 상태를 바꾸지 않는다).
    // 사이드바 목록과 그래프 칸은 따로 돈다. 다른 칸이 먼저 골랐어도 이 칸은 이 칸대로 바로 읽는다
    cx.timer.every(50, (cx) => {
      if (this.followTo) {
        const work = this.followTo;
        this.followTo = null;
        if (work !== this.wanted()) this.select(work, cx);
        else this.load(cx);
      } else if (this.stale && !this.loading) {
        this.stale = false;
        this.load(cx);
      }
    });
  }

  variant() {
    const v = (blockProps() ?? {}).variant;
    return v === "list" || v === "graph" ? v : "full";
  }

  /**
   * 사이드바 목록이 muwi 작업만 보여 주는가 (props.sessions가 false).
   * muwi layout이 Herdr의 Agents 칸을 그대로 두고 그 위에 넣은 칸이다. 세션은 Agents 칸이 보여 주므로 여기서는 그리지 않는다.
   * 예전 배치(Agents 칸 자리를 바꿔 넣은 칸)는 Agents 칸이 없어서 작업에 붙지 않은 세션도 이 목록이 보여 준다
   */
  worksOnly() {
    return (blockProps() ?? {}).sessions === false;
  }

  /** 칸 전체 크기. 칸 안에 놓는 길이와 같은 단위다 (Herdr 배율을 뺐다) */
  get size() {
    return unzoom(this.sizePx);
  }

  /** 그래프 하나를 그리는 곳의 크기 (배치에 넘긴다). 칸 안에 놓는 길이와 같은 단위다. 아직 모르면 null */
  get canvasSize() {
    return this.fitPx ? unzoom(this.fitPx) : null;
  }

  /**
   * 그래프를 위→아래로 그릴까: 그리는 곳이 세로로 길 때.
   * 그리는 곳을 아직 재지 못했으면(처음 읽을 때) 오른쪽에 둔 그래프 칸만 세로로 길다고 본다 (재고 나서 다르면 다시 읽는다)
   */
  wantsDown() {
    const s = this.canvasSize;
    if (!s) return this.graphAtNow() === "right";
    return s.height > s.width * 1.15;
  }

  /** 그래프 하나의 옮기기·확대 상태 */
  laneOf(work) {
    let lane = this.lanes.get(work);
    if (lane) {
      this.lanes.delete(work);
      this.lanes.set(work, lane);
    } else {
      lane = { pan: { x: 0, y: 0 }, zoom: 1, press: null, px: null, areaPx: null, focusKey: null };
      this.lanes.set(work, lane);
      if (this.lanes.size > 80) this.lanes.delete(this.lanes.keys().next().value);
    }
    return lane;
  }

  /** 고정한 작업들 (고정한 순서) */
  pinList() {
    const v = checking() ? null : shared(PINS);
    return Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];
  }

  /** 고정을 켜고 끈다. 새로 고정하면 고정 묶음의 맨 뒤. 모든 칸이 같이 쓴다 */
  togglePinOf(work, cx) {
    if (!checking()) setShared(PINS, togglePin(this.pinList(), work));
    cx.notify();
  }

  /** 보는 방식을 바꾼다 (split 나눠 보기, focus 크게 보기) */
  setLaneMode(mode, cx) {
    this.laneMode = mode;
    remember("laneMode", mode);
    cx.notify();
  }

  /** 큰 그래프를 눌렀다: 자리는 그대로 두고 기록 칸과 머리줄만 그 작업으로 */
  pick(work, cx) {
    if (work === (this.picked ?? this.viewingNow())) return;
    this.picked = work === this.viewingNow() ? null : work;
    this.pickedAt = shared(PICKED) ?? 0;
    this.node = null;
    this.tab = "work";
    this.stale = true;
    cx?.notify();
  }

  pinned() {
    const w = (blockProps() ?? {}).work;
    return typeof w === "string" && w ? w : null;
  }

  runsDir() {
    return `${home()}/.muwi`;
  }

  /**
   * 보는 중인 작업: 작업을 정해 연 칸 → 칸끼리 나눠 쓰는 선택 → 이 칸의 선택.
   * 나눠 쓰는 선택을 일부러 비웠으면(보는 중인 작업을 보관함) 칸마다 예전 선택으로 돌아가지 않고 비운다
   */
  wanted() {
    const s = shared(SELECTED);
    return this.pinned() ?? (s === null ? null : s ?? this.selected ?? null);
  }

  /** 지금 보는 중인 작업. 키보드가 있는 세션이 계획 없이 일하면 없다 */
  viewingNow() {
    return this.planless ? null : this.wanted();
  }

  watch(cx) {
    cx.spawn(async (cx) => {
      try {
        this.watching = true;
        for (;;) {
          await watchFolder(this.runsDir());
          this.load(cx);
        }
      } catch {
        this.watching = false;
      }
    });
  }

  load(cx) {
    if (this.loading) {
      this.again = true;
      return;
    }
    this.loading = true;
    this.stale = false; // 지금 고른 작업을 읽으므로 따로 다시 읽을 것이 없다
    cx.spawn(async (cx) => {
      try {
        const want = this.wanted();
        // 기록 칸에 나올 작업(고른 작업, 없으면 보는 중)을 먼저, 그다음 그래프 칸에 나눠 그릴 작업들 (그래프를 한 번에 받는다)
        const main = this.picked ?? want;
        const asked = [...new Set([main, ...this.laneTargets].filter(Boolean))];
        const args = ["board", ...asked.flatMap((w) => ["--work", String(w)])];
        // 세로로 긴 칸이면 위→아래로 그린다
        const down = this.wantsDown();
        if (down) args.push("--down");
        // 그래프 칸 크기를 넘긴다. 한 줄로는 너무 작아지는 긴 그래프를 칸 비율에 맞춰 여러 줄로 접고,
        // 반대 방향이 칸에 훨씬 크게 들어가는 그래프(좁은 칸에 갈래가 많은 계획)는 반대 방향으로 그린다
        const s = this.canvasSize;
        const fit = s && this.variant() !== "list" ? { w: Math.round(s.width), h: Math.round(s.height) } : null;
        if (fit) args.push("--fit", `${fit.w}x${fit.h}`);
        // 이 앱의 터미널 하나: 다른 앱도 함께 쓰면 muwi board가 다른 앱의 터미널 상태만 준다 (이 앱의 터미널은 칸이 바로 본다)
        // 옛 판이라 --here를 거절했으면 10분 동안은 붙이지 않는다 (그사이 muwi를 올렸으면 다시 붙는다)
        const old = this.oldBoard && Date.now() - this.oldBoard < 600_000;
        const mine = old ? null : ((terminals() ?? [])[0]?.address ?? panes().find((p) => p.terminal)?.terminal);
        let r = await runMuwi(mine ? [...args, "--here", mine] : args, { timeout: 20000 });
        // 옛 판의 muwi는 --here를 모른다 (두 패키지의 판이 어긋났을 때). 빼고 다시 읽는다
        if (mine && r.code === 2 && r.stderr.includes("--here")) {
          this.oldBoard = Date.now();
          r = await runMuwi(args, { timeout: 20000 });
        }
        // 흉내 모듈(웹 보기)은 실행 결과에 그 화면에 맞는 안내를 붙여 준다 (실패: hint, 더 새 형식: newerHint)
        if (r.code !== 0) throw Object.assign(new Error(r.stderr.trim() || `muwi exited with code ${r.code}`), typeof r.hint === "string" ? { hint: r.hint } : {});
        const data = JSON.parse(r.stdout);
        if (typeof data.version === "number" && data.version > BOARD_FORMAT) {
          throw Object.assign(new Error(`muwi is newer than this view (records format ${data.version}, this view reads up to ${BOARD_FORMAT}).`), typeof r.newerHint === "string" ? { hint: r.newerHint } : {});
        }
        resumeAnswered(data);
        showBadge(data);
        // 고른 작업이 없어졌으면 보는 중으로, 보는 중인 작업이 없어졌으면 보는 중을 비운다.
        // 읽는 사이 사람이 다른 작업을 골랐으면(보는 중이 바뀜) 그 선택을 지우지 않는다
        if (main && !data.selected && data.works.length) {
          if (this.picked) this.picked = null;
          else if (this.wanted() === want) {
            this.selected = null;
            if (!this.pinned()) setShared(SELECTED, null);
          }
          this.again = true;
        }
        // 보는 중이거나 고른 작업이 방금 보관됐다: 보는 중을 비우고 고른 것을 푼다 (그래프 칸에 나오지 않는 작업이다).
        // 보관한 작업을 목록에서 일부러 눌러 보면 그대로 보여 준다
        const shelved = (id) => justShelved(this.data?.works, data.works, id);
        if (shelved(this.picked)) {
          this.picked = null;
          this.again = true;
        }
        if (!this.pinned() && shelved(want) && this.wanted() === want) {
          this.selected = null;
          this.picked = null;
          setShared(SELECTED, null);
          this.again = true;
        }
        // 방금 보관한 작업은 그래프 칸에서 빠진다. 화면을 다시 그리기 전에 다시 읽어도 그 작업을 또 읽지 않게 지금 뺀다
        // 그 작업을 그래프로 받았으면 그리지 않으므로 곧 다시 읽는다
        if (this.laneTargets.some(shelved)) {
          this.laneTargets = this.laneTargets.filter((w) => !shelved(w));
          this.again = true;
        }
        // 없어진 작업은 고정에서 뺀다 (같은 이름으로 새로 만든 작업이 처음부터 고정돼 나오지 않게)
        const pins = this.pinList();
        const gone = pins.filter((id) => !data.works.some((w) => w.work === id) && !(data.errors ?? []).some((e) => e.work === id));
        if (gone.length && !checking()) setShared(PINS, pins.filter((id) => !gone.includes(id)));
        this.data = data;
        this.asked = new Set(asked);
        for (const g of data.graphs ?? (data.selected ? [data.selected] : [])) {
          this.views.delete(g.work); // 최근 것을 뒤로 (오래된 것부터 버린다)
          this.views.set(g.work, g);
        }
        while (this.views.size > Math.max(40, asked.length + 10)) this.views.delete(this.views.keys().next().value);
        this.error = null;
        this.loadedDown = down;
        this.loadedFit = fit;
        // 칸 크기를 알기 전에 읽었으면(그래프 칸이 막 켜졌을 때) 크기를 안 지금 한 번 더 읽는다.
        // 그러지 않으면 새 기록이 생길 때까지 칸 크기를 모르고 한 배치(긴 그래프를 접지 않은 한 줄)로 남는다
        if (!fit && this.canvasSize && this.variant() !== "list") this.stale = true;
        // 끝났는데 아직 안 본 작업을 사람이 골라 보고 있으면(목록에서 눌렀거나, 그 작업의 터미널로 와서 따라왔으면) 본 것으로 적는다.
        // 아무도 고르지 않아 맨 위 작업을 보여 줄 때는 적지 않는다 (새 결과는 목록 위쪽에 오므로, 보지 않았는데 지워질 수 있다)
        const sel = data.selected;
        const chosen = this.picked ?? want;
        // 칸이 보이지 않으면(창을 내렸다, 브라우저의 숨은 탭) 사람이 본 것이 아니다: 다시 보일 때 읽으며 적는다
        if (sel?.unread && chosen && sel.work === chosen && this.variant() !== "list" && !checking() && appWindow()?.visible !== false) this.markViewed(sel.work, cx);
        // 그 작업의 터미널에 키보드가 있으면 그래프 칸이 무엇을 보여 주든 본 것으로 적는다 (목록 칸도)
        this.seenHere(cx);
        if (this.node && !data.selected?.nodes.some((n) => n.id === this.node)) {
          this.node = null;
          this.tab = "work";
        }
      } catch (e) {
        this.error = String(e?.message ?? e);
        // 흉내 모듈(웹 보기)이 그 실패에 맞는 안내를 붙여 줄 수 있다
        this.errorHint = typeof e?.hint === "string" ? e.hint : null;
      } finally {
        this.loading = false;
        this.lastLoad = Date.now();
        cx.notify();
        if (this.again) {
          this.again = false;
          this.load(cx);
        }
      }
    });
  }

  /** 작업 줄의 오른쪽 글 */
  rowMeta(w, now) {
    const ms = this.workSpent(w, now);
    const time = ms > 0 ? dur(ms) : null;
    if (w.state === "done") return [time, ago(w.updatedAt, now)].filter(Boolean).join(" · ");
    return [`${w.counts.done}/${w.counts.total}`, time].filter(Boolean).join(" · ");
  }

  /**
   * 시간이 흐르는 노드가 있는가: 지금 보는 작업이나 목록의 작업에 (하던 세션이 닫힌 노드는 멈춰 있다).
   * 펼친 타임라인에 이어지는 구간(응답 대기·막힘도)이 있어도 그 막대가 초마다 늘어나야 한다
   */
  ticking() {
    const going = (n) => n.status === "doing" && !n.closed && !n.moved;
    if ((this.data?.selected?.nodes ?? []).some(going) || (this.data?.works ?? []).some((w) => (w.active ?? []).some(going))) return true;
    return [...this.timelineOpen].some((work) => (this.views.get(work)?.timeline?.segments ?? []).some((s) => s.end === null));
  }

  /**
   * 작업에 든 작업 시간: 노드들이 작업한 시간을 겹침 없이 더한 것 (muwi가 읽은 때까지).
   * 지금 작업 중인 노드가 있으면 그 뒤로 흐른 시간을 더해 초마다 늘린다. 다 멈췄거나 기다리는 중이면 늘지 않는다
   */
  workSpent(w, now) {
    const nodes = w.nodes ?? w.active ?? [];
    const running = nodes.some((n) => n.status === "doing" && !n.closed && !n.moved && !bgQuiet(n, this.quietIn(w.nodes ? this.ownTerminal(w, n) : n.terminal, n.quiet)));
    return this.spent(w.spentMs ?? 0, running, now);
  }

  /**
   * 작업 시간. muwi가 읽은 때까지의 시간이라, 진행 중이면 그 뒤로 흐른 시간을 더한다.
   * running: 노드면 진행 중이고 세션이 열려 있을 때, 회차면 그 회차가 아직 열려 있을 때
   */
  spent(ms, running, now) {
    return running ? ms + Math.max(0, now - (this.data?.now ?? now)) : ms;
  }

  /** 세션이 일을 멈춘 것을 처음 본 때를 적어 둔다. 다시 일하면 지운다 */
  noteQuiet(live, now) {
    const seen = new Set();
    for (const a of live) {
      seen.add(a.address);
      if (!quietOf(a.status)) QUIET_SINCE.delete(a.address);
      else if (!QUIET_SINCE.has(a.address)) QUIET_SINCE.set(a.address, now);
    }
    for (const k of [...QUIET_SINCE.keys()]) if (!seen.has(k)) QUIET_SINCE.delete(k);
  }

  /** 멈춘 노드의 작업 시간: 세션이 멈춘 것을 처음 본 때까지만 센다. 그 뒤로는 늘지 않는다 */
  spentQuiet(ms, terminal) {
    const at = QUIET_SINCE.get(terminal);
    const read = this.data?.now;
    return at === undefined || read === undefined ? ms : Math.max(0, ms + at - read);
  }

  /** 그 터미널의 세션이 지금 일을 멈췄는가. known: muwi가 읽은 때의 값 (Herdr가 그 터미널을 모를 때 쓴다) */
  quietIn(terminal, known) {
    const a = terminal && !checking() ? agents().find((x) => x.address === terminal) : null;
    return a ? quietOf(a.status) : known ?? null;
  }

  /**
   * 하는 중이라고 적힌 노드가 실제로는 멈춰 있는가 (세션이 닫혔거나 다른 작업으로 간 노드는 따로 보여 준다).
   * 백그라운드에서 도는 일을 기다리는 노드는 세션이 말을 멈춰도 멈춘 것이 아니다 (입력을 기다리는 것은 그대로)
   */
  nodeQuiet(view, n) {
    return n.status === "doing" && !n.closed && !n.moved ? bgQuiet(n, this.quietIn(this.ownTerminal(view, n), n.quiet)) : null;
  }

  /**
   * 그 노드에 지금 상태를 붙일 터미널: 그 노드의 세션이 그 터미널을 지금 쓰는 세션일 때만 (core와 같게).
   * 같은 터미널로 적힌 다른 세션(/fork 복사본 등)이 그 터미널을 쓰면 null이라 muwi가 읽은 값을 쓴다. 목록(active)의 터미널은 core가 이미 그렇게 준다
   */
  ownTerminal(view, n) {
    const terminal = this.terminalOf(view, n);
    const owner = terminal ? this.data?.owners?.[terminal] : null;
    return owner && n.session && owner !== n.session ? null : terminal;
  }

  select(work, cx) {
    this.selected = work;
    // 사람이 작업을 골랐다 (또는 따라간 터미널에 작업이 있다). 계획 없는 세션의 빈 화면 대신 그 작업을 보여 준다
    this.planless = false;
    this.picked = null;
    this.laneOf(work).focusKey = null;
    this.node = null;
    this.tab = "work";
    if (!this.pinned()) {
      setShared(SELECTED, work);
      setShared(PICKED, Date.now());
    }
    this.load(cx);
  }

  /**
   * 터미널 → 그 터미널에서 지금 도는 세션이 붙어 있는 작업 (계획이 없으면 undefined).
   * muwi board가 알려 준 그 터미널의 지금 세션(owners: 닫히지 않은 세션 중 그 터미널에서 가장 최근에 기록한 세션)을 쓰고,
   * 없으면 그 터미널에서 가장 최근에 본 세션을 쓴다
   */
  links() {
    const sessions = this.data?.sessions ?? [];
    const map = new Map();
    for (const s of sessions) if (!map.has(s.terminal)) map.set(s.terminal, s.work); // 최근 것이 먼저 온다
    for (const [terminal, key] of Object.entries(this.data?.owners ?? {})) map.set(terminal, sessions.find((x) => x.key === key)?.work);
    return map;
  }

  /** 작업의 제목 (목록에 없으면 작업 이름) */
  titleOf(work) {
    return (this.data?.works ?? []).find((w) => w.work === work)?.title ?? work;
  }

  /** 그 터미널에서 지금 도는 세션 (muwi board의 owners). 모르면 null */
  ownerOf(terminal) {
    return this.data?.owners?.[terminal] ?? null;
  }

  /**
   * 키보드가 있는 터미널이 바뀌었거나 그 터미널의 세션이 새 작업에 붙었으면 그 작업을 보여 준다.
   * 같은 터미널에 머무는 동안에는 사람이 고른 작업을 덮어쓰지 않는다
   */
  follow(links) {
    if (!this.data || checking()) return;
    const term = focused()?.terminal ?? null;
    if (!term) return; // 그래프 칸 같은 mod 칸에 키보드가 있다
    // 보는 중을 정하는 터미널. 키보드가 그래프 칸으로 가도 보는 중이 남듯이 "같은 터미널"도 이 터미널로 정한다.
    // 고정해 둬서 작업을 따라가지 않을 때도 "같은 터미널" 표시는 따라간다
    this.lastTerm = term;
    if (this.pinned()) return;
    const work = links.get(term);
    const known = Boolean(work) && (this.data.works ?? []).some((w) => w.work === work);
    // 에이전트가 떴는지도 함께 본다. 새 탭은 셸로 시작해서 그 뒤에 claude가 뜨므로, 뜨는 순간 다시 따져야
    // "그래프 없음"으로 바뀐다 (터미널이 바뀔 때만 따지면 전에 보던 작업이 그대로 남는다)
    const agent = agents().some((a) => a.address === term);
    const key = `${term}|${known ? work : ""}|${agent ? "agent" : ""}`;
    if (key === this.followKey) return;
    this.followKey = key;
    // 작업이나 노드를 눌러 그 일을 한 대화로 옮겨 왔다: 누른 작업을 그대로 보여 준다
    const jumped = shared(JUMP);
    if (jumped?.terminal === term && Date.now() - (jumped.at ?? 0) < 5000) return;
    this.planless = !known && agent;
    this.planlessSince = shared(PICKED) ?? 0;
    // 키보드가 작업이 있는 터미널이나 계획 없는 세션으로 갔다: 큰 그래프를 눌러 고른 것은 풀린다
    if (known || this.planless) this.picked = null;
    if (known) {
      const showing = this.data?.selected?.work;
      if (showing !== work) {
        // 다른 작업으로 간다: 고른 노드는 그 작업의 것이 아니다 (같은 id의 노드가 있어도 다른 노드다). 지금 일어나는 곳으로 다시 맞춘다
        this.node = null;
        this.laneOf(work).focusKey = null;
        this.tab = "work";
        // 전에 본 작업이면 기억해 둔 그래프를 바로 보여 준다. 새로 읽는 것은 타이머가 곧바로 한다
        this.showCached(work);
      }
      // 같은 작업을 하는 다른 터미널로 옮겼을 뿐이면 다시 읽을 것이 없다
      if (showing !== work || work !== this.wanted()) this.followTo = work;
    }
  }

  /** 기억해 둔 그 작업의 그래프를 바로 보여 준다 (그리는 중에 불러도 된다: 이 칸의 상태만 바꾼다) */
  showCached(work) {
    const cached = this.views.get(work);
    if (cached && this.data && this.data.selected?.work !== work) this.data = { ...this.data, selected: cached };
  }

  /** 그 터미널로 간다. pane에 있으면 그 pane으로, pane 없이 떠 있으면 그 자리에서 들여다본다 */
  go(terminal) {
    if (!terminal || checking()) return;
    if (panes().some((p) => p.terminal === terminal)) run("pane.focus", { terminal });
    else if (this.here(terminal)) run("terminal.peek", { terminal });
    // 다른 앱(Herdr와 Orca를 함께 쓸 때)의 터미널이다. 이 앱에서는 그리로 갈 수 없다
    else if (this.elsewhere(terminal)) notify({ title: "That session runs in another app", body: "Its terminal isn't in this window. Switch to the app it runs in.", level: "info" });
    // 누르는 사이에 터미널이 닫혔다. 앱의 오류(terminal.peek failed) 대신 무슨 일인지 알린다
    else notify({ title: "That session's terminal is closed", body: "You can pick it up from \"To continue\" in the details pane.", level: "info" });
  }

  /**
   * 그 노드를 한 대화의 터미널로 갈 수 있는가. 누르면 그 일을 한 대화로 간다: 그 대화가 아직 그 터미널에 열려 있으면 간다.
   * { go: 터미널 } 또는 { why: 갈 수 없는 이유, closed }. 아직 아무도 하지 않은 노드면 null
   */
  nodeTerminal(view, n) {
    const terminal = this.terminalOf(view, n);
    if (!terminal) return null;
    if (!this.alive(terminal)) return { why: "The terminal is closed", closed: terminal };
    // 띄우는 중인 새 세션은 아직 그 터미널의 세션으로 적히기 전이다
    if (n.status === "todo" && n.spawn?.terminal === terminal) return { go: terminal };
    // 그 노드를 한 대화가 아직 그 터미널에 있으면 간다 (그 뒤에 다른 작업을 했어도 그 대화는 이 노드를 기억한다).
    // 그 터미널의 세션을 모르면 그 대화로 본다
    const owner = checking() ? null : this.ownerOf(terminal);
    if (!owner || owner === n.session) return { go: terminal };
    return { why: "Another conversation is running in that terminal now" };
  }

  /** 그 노드를 한 세션의 터미널로 간다 (카드를 두 번 눌렀을 때). 갈 수 없으면 왜 안 가는지 알린다 */
  goNode(view, n) {
    const to = this.nodeTerminal(view, n);
    if (!to) return;
    if (to.go) return this.jump(to.go);
    if (to.closed) return this.go(to.closed); // 닫혔으면 go가 알린다
    notify({ title: "Can't go to that node's terminal", body: to.why, level: "info" });
  }

  /** 그 터미널이 아직 떠 있는가. 세션을 끝내거나 터미널을 닫으면 없어져서 그리로 갈 수 없다 */
  alive(terminal) {
    if (!terminal) return false;
    if (checking()) return true; // herdr-app check는 견본으로 버튼까지 그려 본다
    return this.here(terminal) || this.elsewhere(terminal);
  }

  /** 이 앱에 떠 있는 터미널인가 */
  here(terminal) {
    return panes().some((p) => p.terminal === terminal) || (terminals() ?? []).some((x) => x.address === terminal);
  }

  /**
   * 다른 앱의 터미널이 살아 있는가. 터미널 연결이 여럿이면(Herdr와 Orca를 함께 쓸 때) muwi board가 그래프에 나오는 다른 앱의 터미널 상태를 준다
   * (이 앱의 터미널은 주지 않는다: --here). 코어가 닫혔다고 확인한 것만 닫힌 것으로 본다 (그 앱이 꺼져 있어 모르면 살아 있는 것으로 둔다)
   */
  elsewhere(terminal) {
    const state = this.data?.terminalStates?.[terminal];
    return Boolean(state) && state !== "closed";
  }

  colors(t) {
    // 응답 대기는 보라, 막힘은 빨강 (막힘이 더 나쁜 일이라 경고색을 쓴다). 테마에 보라(ansi5)가 없으면 둘 다 경고색
    // 치워 둠(aside)은 남긴 질문이 있을 수 있어 응답 대기와 같은 보라지만, 속이 빈 원으로 그려 지금 답할 일이 아님을 보인다 (stateDot)
    return { todo: t.input, doing: t.working, waiting: t.ansi5 ?? t.blocked, blocked: t.blocked, done: t.done, aside: t.ansi5 ?? t.muted, stalled: t.muted };
  }

  render(_cx) {
    this.frame += 1;
    const t = theme();
    const now = Date.now();
    const variant = this.variant();
    const links = this.links();
    const live = checking() ? [] : agents();
    this.noteQuiet(live, now);
    // 하는 노드가 없는 작업은 그 작업의 세션이 지금 하는 일로, 하는 노드가 있어도 그 세션이 일을 멈췄으면 멈춘 것으로 보여 준다
    const works = (this.data?.works ?? []).map((w) => this.shownView(w, links, live));
    // 키보드가 다른 터미널로 옮겨 갔으면 그 터미널의 작업으로
    this.follow(links);
    // 다른 칸에서 작업을 바꿨으면 따라간다
    const want = this.wanted();
    let loaded = this.data?.selected ?? null;
    // 다른 칸에서 작업을 바꿨다: 기억해 둔 그 작업의 그래프를 바로 보여 주고, 새로 읽는 것은 타이머가 곧바로 한다.
    // 키보드를 따라 다른 작업으로 가는 중이면(followTo) 그 작업이 맞다. 공유 선택은 타이머가 곧 바꾼다
    // 보는 중이 바뀌었거나(목록·다른 칸·보관으로) 다른 칸에서 작업을 골랐으면 이 칸에서 큰 그래프를 눌러 고른 것은 풀린다.
    // 무엇을 읽을지 정하기 전에 푼다 (그래야 바뀐 작업을 바로 읽는다)
    if (this.picked && (want !== this.lastWant || (shared(PICKED) ?? 0) !== this.pickedAt)) this.picked = null;
    this.lastWant = want;
    const target = this.followTo ?? this.picked ?? want;
    if (!checking() && target && loaded && loaded.work !== target && !this.loading) {
      this.stale = true;
      this.showCached(target);
      loaded = this.data?.selected ?? null;
    }
    // 다른 칸(사이드바 목록)에서 작업을 골랐으면 빈 화면을 풀고 그 작업을 보여 준다
    if (this.planless && (shared(PICKED) ?? 0) !== this.planlessSince) this.planless = false;
    // 키보드가 있는 세션이 계획 없이 일한다: 다른 작업의 그래프를 띄우면 그 세션이 그 일을 하는 것처럼 보이므로 비워서 보여 준다.
    // 목록에서 작업을 고르면 다시 그 작업을 보여 준다
    // 기록 칸과 머리줄에 나올 작업: 큰 그래프를 눌러 고른 작업, 없으면 보는 중 (읽어 둔 그래프).
    // 키보드가 있는 세션이 계획 없이 일하면 보는 중이 없다: 다른 작업을 띄우면 그 세션이 그 일을 하는 것처럼 보이므로
    // 그래프 칸은 관제탑: 끝나지 않은 작업·고정·보는 중을 늘 나눠 그리는 화면으로 그린다 (하나이거나 없어도)
    const plan = this.lanePlan(works, want, variant);
    this.lanesOn = Boolean(plan);
    const pickedView = this.picked ? this.views.get(this.picked) : null;
    // 나눠 그릴 때 보는 중이 없으면(아직 아무도 고르지 않음, 보는 중을 보관함) 첫 작업을 고른 것처럼 그리지 않는다
    // 읽어 둔 그래프가 보관한 작업인데 보는 중도 고른 작업도 아니면(방금 보관함) 그리지 않고, 기억해 둔 보는 중의 그래프를 그린다. 다음 읽기가 곧 바꾼다
    const fresh = loaded && (!loaded.archived || [want, this.picked, this.followTo].includes(loaded.work));
    const usable = fresh ? loaded : (want ? this.views.get(want) ?? null : null);
    const main = pickedView ?? (this.planless || (plan && !plan.viewing) ? null : usable);
    const view = main ? this.shownView(main, links, live) : null;
    this.mainWork = view?.work ?? null;
    // 목록에서 고른 표시: 보는 중인 작업. 보는 중을 일부러 비웠으면(보는 중인 작업을 보관함) 아무것도 칠하지 않는다
    const listed = this.planless || (!this.pinned() && shared(SELECTED) === null) ? null : (want ?? usable?.work ?? null);
    // 점검(herdr-app check)에서는 화면은 그래프 하나 그대로 두고, 나눠 그리는 코드(큰 그래프·지도 줄·고정 단추)도 한 번 만들어 본다. 그리지는 않는다
    if (checking() && view && variant !== "list") {
      // 고정 셋에 자리는 둘이라 넘친 고정이 지도 줄로 간다 (지도 줄과 작은 지도까지 만든다)
      const sample = works.filter((w) => !w.archived && !w.past).map((w) => w.work);
      this.lanesBox(t, { targets: sample, viewing: view.work, pins: sample.filter((w) => w !== view.work).slice(0, 3) }, links, live, now, works);
      this.modeControl(t);
      this.idleNote(t);
      this.detailRail(t);
    }
    const root = v_flex().id("root").size_full().min_h(0).text_color(t.foreground).text_size(12)
      .on_size_change((size, cx) => {
        if (Math.abs(size.width - this.sizePx.width) > 1 || Math.abs(size.height - this.sizePx.height) > 1) {
          this.sizePx = { width: size.width, height: size.height };
          cx.notify();
        }
      })
      // 오른쪽 기록 칸의 경계를 끄는 중이면 너비를 바꾼다. 그래프 칸이 너무 좁아지지 않게 막는다
      .on_mouse_move((e, cx) => {
        // 타임라인 위쪽 경계를 끄는 중이면 몸통 높이를 바꾼다 (위로 끌면 커진다). 그래프에 TL_GRAPH_MIN은 남긴다
        const r = this.tlResizing;
        if (r) {
          // 누르기만 하고 손이 조금 떨린 것은 끈 것으로 보지 않는다 (저절로 맞추던 높이가 그대로 굳지 않게)
          if (!r.moved && Math.abs(r.y - e.position.y) < 3) return;
          const h = Math.round(Math.max(TL_MIN_H, Math.min(r.max, r.h + (r.y - e.position.y) / uiZoom())));
          if (h !== this.timelineH) {
            this.timelineH = h;
            this.tlChangedAt = Date.now();
            r.moved = true;
            cx.notify();
          }
          return;
        }
        if (!this.resizing) return;
        const max = Math.max(DETAIL_MIN, Math.min(900, this.size.width - 360));
        const w = Math.round(Math.max(DETAIL_MIN, Math.min(max, this.resizing.w + (this.resizing.x - e.position.x) / uiZoom())));
        if (w !== this.detailW) {
          this.detailW = w;
          cx.notify();
        }
      })
      // 놓으면 경계의 강조색을 지우도록 다시 그린다
      .on_mouse_up("left", (_e, cx) => { if (this.endResize()) cx.notify(); })
      .on_hover((hovered, cx) => { if (!hovered && this.endResize()) cx.notify(); });

    // 그래프만 그리는 칸은 목록이 필요 없다
    const groups = this.data && variant !== "graph" ? this.groups(t, works, links) : [];
    const hasRows = groups.length > 0 || works.length > 0;

    if (variant === "list") {
      // 사이드바를 좁혀 아이콘만 보이게 했을 때 (Herdr의 Agents 칸과 같은 기준)
      const compact = this.size.width < 160;
      return root.bg(t.chrome).border_t(1).border_color(t.border)
        .when(!compact, (el) => el.child(this.listHead(t, works, true)))
        .when(Boolean(this.error), (el) => el.child(this.problem(t)))
        .when(!this.error && this.data !== null && !hasRows, (el) => el.child(this.empty(t)))
        .when(hasRows, (el) => el.child(this.list(t, works, groups, listed, now, true, compact)));
    }

    // 기록 칸 자리: 칸이 넓거나 가로로 길면 그래프 오른쪽, 좁고 세로로 길면 그래프 아래
    const wide = this.size.width >= 1040 || (this.size.width >= 640 && this.size.width >= this.size.height * 1.3);
    // 그래프가 너무 좁아지지 않게 칸 크기에 맞춰 줄여 그린다 (기억한 너비는 그대로)
    const detailW = Math.max(DETAIL_MIN, Math.min(this.detailW, this.size.width - 360));
    const drawerH = Math.round(Math.min(240, Math.max(140, this.size.height * 0.3)));
    const showList = variant === "full" && this.size.width >= 720 && !this.pinned();
    const body = h_flex().flex_1().min_h(0)
      .when(showList, (el) => el.child(
        v_flex().w(236).flex_none().h_full().min_h(0).bg(t.chrome).border_r(1).border_color(t.border)
          .child(this.listHead(t, works, false))
          .child(this.list(t, works, groups, listed, now, true, false))))
      .child(v_flex().flex_1().min_w(0).h_full().min_h(0)
        .when(!showList && variant === "full" && works.length > 1 && !this.pinned(), (el) => el.child(this.chips(t, works, listed, links)))
        .child(plan ? this.lanesBox(t, plan, links, live, now, works)
          : view ? this.canvas(t, view, now) : this.planless && works.length > 0 ? this.planlessNote(t) : div().flex_1())
        .when(Boolean(view) && !wide, (el) => el.child(
          div().flex_none().h(this.drawer ? 36 + drawerH : 36).border_t(1).border_color(t.border).bg(t.surface)
            .child(this.detailPane(t, view, now, true)))))
      .when(Boolean(view) && wide && this.detailFolded, (el) => el.child(this.detailRail(t)))
      .when(Boolean(view) && wide && !this.detailFolded, (el) => el
        // 경계: 끌어서 오른쪽 기록 칸의 너비를 바꾼다
        .child(div().id("detail-edge").w(6).ml(-3).mr(-3).flex_none().h_full().cursor_col_resize()
          .when(Boolean(this.resizing), (el2) => el2.bg(t.accent))
          .when(!this.resizing, (el2) => el2.hover((s) => s.bg(t.border)))
          .on_mouse_down("left", (e, cx) => {
            cx.stop_propagation();
            this.resizing = { x: e.position.x, w: detailW };
            cx.notify();
          }))
        .child(div().w(detailW).flex_none().h_full().min_h(0).border_l(1).border_color(t.border).bg(t.surface).child(this.detailPane(t, view, now, false))));

    const banner = this.banner(t, variant);
    return root.bg(t.canvas)
      .child(this.head(t, view, works, now, plan?.targets.length ? this.modeControl(t) : null))
      .when(Boolean(banner), (el) => el.child(banner))
      .when(Boolean(this.error), (el) => el.child(this.problem(t)))
      .when(!this.error && this.data !== null && works.length === 0, (el) => el.child(this.empty(t)))
      .when(!this.error && this.data === null, (el) => el.child(div().p(16).text_color(t.dim).child("Loading…")))
      .when(works.length > 0, (el) => el.child(body));
  }

  /**
   * 그래프 칸(관제탑)에 그릴 작업들 (lanes.js의 laneTargets). 작업이 하나이거나 없어도 같은 화면으로 그린다:
   * 끝나지 않은 작업은 어느 탭에 있든 늘 나오고, 키보드를 옮기면 보는 중과 자리 순서만 바뀐다.
   * 목록 칸, 작업을 정해 연 칸, 점검(herdr-app check)에서는 나누지 않는다
   */
  lanePlan(works, want, variant) {
    if (variant === "list" || this.pinned() || checking()) {
      this.laneTargets = [];
      return null;
    }
    const wanted = want ? works.find((w) => w.work === want) : null;
    const pins = this.pinList();
    const viewing = !this.planless && wanted ? want : null;
    const targets = laneTargets(works, { pins, viewing, picked: this.picked, auto: this.autoSlots });
    this.laneTargets = targets;
    // 그래프를 아직 읽지 않은 작업이 있으면 곧 읽는다 (읽어 달라고 했는데 못 읽은 작업은 다시 조르지 않는다)
    if (!this.error && targets.some((w) => !this.views.has(w) && !this.asked.has(w))) this.stale = true;
    return { targets, viewing, pins };
  }

  /** 보는 방식 고르기: 나눠 보기 · 크게 보기 (아이콘, 마우스를 올리면 이름) */
  modeControl(t) {
    const opt = (mode, tip) => {
      const on = this.laneMode === mode;
      return div().id(`mode-${mode}`).h(20).w(26).flex().items_center().justify_center().rounded(5)
        .bg(on ? t.selected : t.chrome).tooltip(tip)
        .when(!on, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.setLaneMode(mode, cx)))
        .child(svg(`mods/muwi/${mode}.svg`).size(14).text_color(on ? t.foreground : t.dim));
    };
    return h_flex().id("lane-mode").flex_none().gap(2).p(2).items_center().rounded(7).border_1().border_color(t.border).bg(t.chrome)
      .child(opt("split", "Split view")).child(opt("focus", "Focus view"));
  }

  /** 고정 단추 (📌). 누르면 고정하거나 푼다. 그 줄·지도를 누른 것으로 치지 않는다 */
  pinButton(t, work, pinned, id, size = 16) {
    return div().id(id).flex_none().size(size).flex().items_center().justify_center().rounded(4).cursor_pointer()
      .hover((s) => s.bg(t.hover)).tooltip(pinned ? "Unpin" : "Pin: keeps this task large in the graph pane")
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { cx.stop_propagation(); this.togglePinOf(work, cx); })
      .child(svg(`mods/muwi/${pinned ? "pin-on" : "pin"}.svg`).size(size - 5).text_color(pinned ? t.accent : t.dim));
  }

  /**
   * 나눠 그린 그래프 칸: 위는 큰 그래프들, 맨 아래는 지도 줄.
   *   나눠 보기: 칸 너비로 한 줄의 수, 높이로 줄 수를 정해 그만큼 큰 그래프로 (고정 → 보는 중 → 자동, lanes.js의 arrange)
   *   크게 보기: 기록 칸에 나오는 작업 하나만 크게. 자동 자리는 다시 정하지 않는다 (나눠 보기로 돌아오면 전과 같다)
   * 큰 그래프에 못 들어간 작업은 지도 줄에 (lanes.js의 stripOrder)
   */
  lanesBox(t, plan, links, live, now, works) {
    // 나올 작업이 없다: 계획 없는 세션에 있으면 그 안내를, 아니면 나올 작업이 없다고 알린다.
    // 자동 자리도 비운다 (모두 보관했다가 되돌려도 끝난 작업이 큰 그래프로 돌아오지 않는다. 다른 작업이 있을 때와 같다)
    if (plan.targets.length === 0) {
      this.autoSlots = [];
      return this.planless ? this.planlessNote(t) : this.idleNote(t);
    }
    const c = this.colors(t);
    const rowOf = (id) => works.find((w) => w.work === id);
    const area = this.lanesPx ? unzoom(this.lanesPx) : this.size;
    const focus = this.laneMode === "focus";
    const lead = plan.targets.includes(this.mainWork) ? this.mainWork : plan.viewing ?? plan.targets[0];
    const { grid, shown, auto, below } = layoutLanes({
      area, targets: plan.targets, rowOf, pins: plan.pins, viewing: plan.viewing, picked: this.picked, auto: this.autoSlots,
      focus, lead, strip: this.stripFolded ? STRIP_FOLDED : STRIP_OPEN,
    });
    this.autoSlots = auto;
    // 큰 그래프: 한 줄에 cols개씩. 마지막 줄이 덜 차도 그래프 너비는 같다
    const per = Math.max(1, Math.min(grid.cols, shown.length));
    const lines = [];
    for (let i = 0; i < shown.length; i += per) lines.push(shown.slice(i, i + per));
    // 보는 중을 정한 터미널(키보드가 마지막으로 있던 터미널)의 지금 세션. 그 세션이 한 작업이 여럿이면 보는 중은 하나(지금 붙어 있는 작업)이고,
    // 나머지에는 "같은 터미널"을 붙인다
    const here = this.lastTerm ? this.ownerOf(this.lastTerm) : null;
    const head = { viewing: plan.viewing, pins: plan.pins, split: !focus, here };
    const big = v_flex().id("lanes").flex_1().min_w(0).min_h(0).gap(LANE.gap).p(LANE.pad)
      .children(lines.map((line, n) => h_flex().id(`lane-line-${n}`).flex_1().min_w(0).min_h(0).items_stretch().gap(LANE.gap)
        .children(line.map((work) => this.laneBox(t, work, links, live, now, head, rowOf(work))))
        .children(Array.from({ length: per - line.length }, (_, k) => div().id(`lane-pad-${n}-${k}`).flex_1()))));
    return v_flex().id("lanes-area").flex_1().min_w(0).min_h(0)
      .on_size_change((px, cx) => {
        const old = this.lanesPx;
        if (!old || Math.abs(old.width - px.width) > 1 || Math.abs(old.height - px.height) > 1) {
          this.lanesPx = { width: px.width, height: px.height };
          cx.notify();
        }
      })
      .child(big)
      .when(below.length > 0, (el) => el.child(this.strip(t, below, rowOf, links, live, area, plan.pins, c)));
  }

  /** 큰 그래프 하나: 머리줄과 그래프. 고른 그래프는 테두리가 굵고, 지금·전체·확대 단추가 그 그래프에만 있다 */
  laneBox(t, work, links, live, now, head, row) {
    const raw = this.views.get(work);
    const v = raw ? this.shownView(raw, links, live) : null;
    const on = work === this.mainWork;
    return v_flex().id(`lane-${work}`).flex_1().min_w(0).min_h(0).rounded(8).overflow_hidden()
      .border(on ? 2 : 1).border_color(on ? t.accent : t.border)
      // 그래프를 아직 읽지 않았으면 머리줄은 목록의 줄로 그린다
      // 점검(herdr-app check)에서는 터미널로 이동 단추도 견본으로 그려 본다
      .child(this.laneHead(t, work, v ?? row, on, now, head, checking() ? { terminal: "check", name: "견본" } : row ? this.talkOf(row, links) : null,
        Boolean(head.here) && (row?.talks ?? []).includes(head.here)))
      .when(Boolean(v?.nodes?.length), (el) => el.child(this.laneSummary(t, work, v, checking() ? { terminal: "check", name: "견본" } : row ? this.talkOf(row, links) : null)))
      .child(v ? this.canvas(t, v, now, on) : div().flex_1().p(12).text_size(11).text_color(t.dim)
        .child(this.asked.has(work) && !this.loading ? "Couldn't load the graph" : "Loading…"));
  }

  /**
   * 큰 그래프의 머리줄: 상태 점, 제목, 단계·시간, 보는 중, 터미널로 이동, 고정, 보기 바꾸기.
   * 누르면 그 작업을 고른다 (자리는 그대로). 두 번 누르면 그 작업으로 크게 보기 ↔ 나눠 보기.
   * talk: 그 작업을 한 대화가 열려 있는 터미널 (talkOf). 있으면 터미널로 이동 단추를 둔다.
   * same: 키보드가 있는 터미널의 세션이 한 작업이다 (보는 중이 아니면 "같은 터미널"을 붙인다)
   */
  laneHead(t, work, v, on, now, head, talk, same = false) {
    const c = this.colors(t);
    const color = v ? (c[v.state] ?? t.muted) : t.muted;
    const viewing = work === head.viewing;
    const pinned = head.pins.includes(work);
    const flip = (cx) => {
      this.pick(work);
      this.setLaneMode(head.split ? "focus" : "split", cx);
    };
    return h_flex().id(`lane-head-${work}`).flex_none().h(28).px(10).gap(6).items_center()
      .border_b(1).border_color(t.border).bg(on ? tint(t.accent, 0.1) : t.chrome).cursor_pointer()
      .on_click((e, cx) => ((e?.click_count ?? 1) >= 2 ? flip(cx) : this.pick(work, cx)))
      .child(stateDot(v?.state, color, 8))
      .child(div().flex_1().min_w(0).truncate().text_size(11.5).font_semibold().text_color(on ? t.foreground : t.muted).child(v ? this.shownTitle(v) : work))
      .child(div().flex_none().text_size(10.5).text_color(t.dim).child(v ? this.rowMeta(v, now) : ""))
      // 보는 중인 작업에는 "보는 중"을 붙인다. 고정하지 않아도 늘 크게 보이지만, 📌도 같이 둔다:
      // 다른 작업을 보러 가기 전에 지금 보는 작업을 고정해 두면 그 자리에 남는다
      .when(viewing, (el) => el.child(div().flex_none().h(18).px(6).flex().items_center().rounded(5).text_size(10)
        .bg(tint(t.accent, 0.14)).text_color(t.accent).child("Viewing")))
      // 보는 중은 아니지만 키보드가 있는 터미널의 세션이 한 작업 (한 대화에서 여러 일을 시켰다). 보는 중보다 흐리게
      .when(!viewing && same, (el) => el.child(div().id(`lane-same-${work}`).flex_none().h(18).px(6).flex().items_center().rounded(5).text_size(10)
        .border_1().border_color(tint(t.accent, 0.35)).text_color(tint(t.accent, 0.8)).tooltip("The session in your current terminal worked on this task.")
        .child("Same terminal")))
      // 터미널로 이동: 목록의 줄을 누를 때와 같다 (그 작업이 보는 중이 되고, 그 대화의 터미널로 간다. 다른 탭이어도)
      .when(Boolean(talk), (el) => el.child(div().id(`lane-go-${work}`).flex_none().size(20).flex().items_center().justify_center().rounded(5)
        .cursor_pointer().hover((s) => s.bg(t.hover)).tooltip(`Go to terminal (${talk.name})`)
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => {
          cx.stop_propagation();
          this.select(work, cx);
          this.jump(talk.terminal);
        })
        .child(svg("mods/muwi/terminal.svg").size(13).text_color(t.muted))))
      .child(this.pinButton(t, work, pinned, `lane-pin-${work}`, 20))
      .child(div().id(`lane-flip-${work}`).flex_none().size(20).flex().items_center().justify_center().rounded(5)
        .hover((s) => s.bg(t.hover)).tooltip(head.split ? "Focus view: show only this task's graph, large" : "Split view: show the graphs of several tasks side by side")
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => { cx.stop_propagation(); flip(cx); })
        .child(svg(`mods/muwi/${head.split ? "focus" : "split"}.svg`).size(13).text_color(t.muted)));
  }

  /**
   * 큰 그래프 머리줄 아래의 요약 띠. 그래프를 읽지 않아도 "지금 뭐 하고, 다음은 뭐고, 나한테 묻는 게 있나"를 한 줄로 답한다.
   *   - 결정을 기다리면(답하지 않은 waiting) 그 질문을 잘리지 않게 다 보여 주고, 그 대화의 터미널로 가는 단추를 둔다
   *   - 막혔으면 막힌 이유를 같은 자리에 보여 준다
   *   - 그 밖에는 NOW(하는 노드)와 NEXT(남은 노드, 계획 순서로 셋까지)를 한 줄로. 끝난 작업에는 띠가 없다
   */
  laneSummary(t, work, v, talk) {
    const c = this.colors(t);
    const nodes = v.nodes ?? [];
    const ask = nodes.find((n) => n.status === "waiting" && !n.answered && !n.closed && !n.moved);
    const stuck = !ask && nodes.find((n) => n.status === "blocked" && !n.closed);
    const label = (text, color) => div().flex_none().text_size(9.5).font_semibold().text_color(color).child(text);
    // 치워 둔 작업에 남긴 질문: 지금 답할 대화는 없지만 잃어버리지 않게 보여 주고, 여기서 바로 보관한다
    const left = !ask && !stuck && v.state === "aside" && nodes.find((n) => n.status === "waiting" && n.moved);
    if (left) {
      return h_flex().id(`lane-sum-${work}`).flex_none().px(10).py(6).gap(8).items_start()
        .border_b(1).border_color(t.border).bg(tint(c.aside, 0.06))
        .child(label("LEFT OPEN", tint(c.aside, 0.8)))
        .child(div().flex_1().min_w(0).text_size(11.5).text_color(t.muted)
          .child(`${left.note || left.title} · conversation moved to ${this.titleOf(left.moved)}`))
        .when(!v.archived, (el) => el.child(div().id(`lane-sum-shelve-${work}`).flex_none().h(20).px(8).flex().items_center().rounded(5)
          .border_1().border_color(t.border).text_size(10.5).text_color(t.muted).cursor_pointer()
          .hover((st) => st.text_color(t.foreground).bg(t.hover))
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => { cx.stop_propagation(); this.shelfAct("archive", [work], cx); })
          .child("Archive")));
    }
    if (ask || stuck) {
      const n = ask ?? stuck;
      // 그 질문을 한 세션의 터미널로 간다 (작업에 세션이 여럿이면 다른 세션의 터미널일 수 있다)
      const own = n.session ? v.sessions?.[n.session] : null;
      if (own?.terminal) talk = { terminal: own.terminal, name: own.label ?? talk?.name ?? own.terminal };
      const color = ask ? c.waiting : c.blocked;
      return h_flex().id(`lane-sum-${work}`).flex_none().px(10).py(6).gap(8).items_start()
        .border_b(1).border_color(tint(color, 0.5)).bg(tint(color, 0.12))
        .child(label(ask ? "ASKS YOU" : "BLOCKED", color))
        .child(div().flex_1().min_w(0).text_size(11.5).text_color(t.foreground)
          .child(`${n.note || n.title}`))
        .when(Boolean(ask && talk), (el) => el.child(div().id(`lane-sum-go-${work}`).flex_none().h(20).px(8).flex().items_center().rounded(5)
          .bg(color).text_color(t.background).text_size(10.5).font_semibold().cursor_pointer()
          .tooltip(`Go to terminal (${talk.name})`)
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => {
            cx.stop_propagation();
            this.select(work, cx);
            this.jump(talk.terminal);
          })
          .child("Answer in terminal")));
    }
    const now = nodes.filter((n) => (n.status === "doing" || n.answered) && !n.closed);
    const next = nodes.filter((n) => n.status === "todo").slice(0, 3).map((n) => n.title);
    const more = nodes.filter((n) => n.status === "todo").length - next.length;
    // 보여 줄 것이 없다 (끝난 작업, 남은 노드가 모두 닫힌 세션의 것): 띠를 그리지 않는다
    if (!now.length && !next.length) return div();
    return h_flex().id(`lane-sum-${work}`).flex_none().h(24).px(10).gap(8).items_center()
      .border_b(1).border_color(t.border).bg(t.chrome)
      .when(now.length > 0, (el) => el
        .child(label("NOW", c.doing))
        .child(div().flex_shrink_0().max_w(320).truncate().text_size(11).text_color(t.foreground)
          .child(now.map((n) => n.title).join(" · ") + (now.some((n) => n.answered) ? " (answered, resuming)" : ""))))
      .when(next.length > 0, (el) => el
        .child(label("NEXT", t.dim))
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.muted)
          .child(next.join(" → ") + (more > 0 ? ` +${more}` : ""))));
  }

  /** 지도 줄: 큰 그래프에 못 들어간 작업의 작은 지도들. 머리를 누르면 접는다 (접으면 상태 색 점만) */
  strip(t, below, rowOf, links, live, area, pins, c) {
    const n = below.length;
    const W = Math.max(140, Math.min(200, Math.floor((area.width - LANE.pad * 2 - LANE.gap * n) / n)));
    const H = Math.round(W * 0.32);
    const urgent = below.filter((id) => rowOf(id)?.state === "waiting" || rowOf(id)?.state === "blocked").length;
    return v_flex().id("strip").flex_none().border_t(1).border_color(t.border).bg(t.chrome)
      .child(h_flex().id("strip-head").flex_none().h(24).px(8).gap(8).items_center().cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => {
          this.stripFolded = !this.stripFolded;
          remember("stripFolded", this.stripFolded ? "1" : "0");
          cx.notify();
        })
        .child(div().flex_none().w(10).text_size(10.5).text_color(t.muted).child(this.stripFolded ? "▸" : "▾"))
        .child(div().flex_none().text_size(10.5).text_color(t.muted).child(`${n} more`))
        .when(urgent > 0, (el) => el.child(div().flex_none().text_size(10.5).text_color(c.waiting).child(`· Needs you/Blocked ${urgent}`)))
        .when(this.stripFolded, (el) => el.child(h_flex().flex_1().min_w(0).gap(4).items_center().overflow_hidden()
          .children(below.map((id) => div().flex_none().size(8).rounded_full().bg(c[rowOf(id)?.state] ?? t.muted))))))
      .when(!this.stripFolded, (el) => el.child(h_flex().id("minimaps").flex_none().px(LANE.pad).pb(LANE.pad).gap(LANE.gap).items_start()
        .overflow_x_scrollbar()
        .children(below.map((id) => this.minimap(t, id, rowOf, links, live, pins, W, H, c)))));
  }

  /** 작은 지도: 그래프 모양을 줄여 노드를 상태 색으로 그린다. 누르면 그 작업을 본다 (큰 그래프로 올라온다. 터미널로는 가지 않는다) */
  minimap(t, id, rowOf, links, live, pins, W, H, c) {
    const raw = this.views.get(id);
    const v = raw ? this.shownView(raw, links, live) : rowOf(id);
    const color = v ? (c[v.state] ?? t.muted) : t.muted;
    const hot = v?.state === "waiting" || v?.state === "blocked";
    const pinned = pins.includes(id);
    const L = raw?.layout;
    const parts = [];
    if (L?.width) {
      const z = Math.min((W - 14) / L.width, (H - 12) / L.height);
      const ox = (W - L.width * z) / 2, oy = (H - L.height * z) / 2;
      const byId = Object.fromEntries(raw.nodes.map((n) => [n.id, n]));
      for (const e of L.edges) {
        const path = roundPath(PathBuilder.stroke(1), e.points.map(([x, y]) => [ox + x * z, oy + y * z]), 3).build();
        parts.push(window.paint_path(path, t.input).absolute().left(0).top(0).w(W).h(H));
      }
      for (const q of L.nodes) {
        const n = byId[q.id];
        const going = n && !n.closed && !n.moved && (n.status === "doing" || n.status === "waiting" || n.status === "blocked");
        const col = !n ? t.border : n.closed || n.moved ? t.muted : (c[n.status] ?? t.border);
        parts.push(div().absolute().left(ox + q.x * z).top(oy + q.y * z).w(Math.max(4, q.w * z)).h(Math.max(3, q.h * z)).rounded(2)
          .bg(n?.status === "todo" ? t.raised : tint(col, going ? 0.95 : 0.5)).border(going ? 1 : 0.5).border_color(going ? col : t.border));
      }
    }
    return v_flex().id(`mini-${id}`).flex_none().w(W + 2).rounded(6).overflow_hidden().bg(t.surface)
      .border(hot || pinned ? 1.5 : 1).border_color(hot ? tint(color, 0.85) : pinned ? tint(t.accent, 0.7) : t.border)
      .cursor_pointer().hover((s) => s.border_color(t.accent))
      .on_click((_e, cx) => this.select(id, cx))
      .child(h_flex().flex_none().h(22).px(7).gap(5).items_center().border_b(1).border_color(t.border)
        .child(div().flex_none().size(7).rounded_full().bg(color))
        .child(div().flex_1().min_w(0).truncate().text_size(10.5).text_color(hot ? t.foreground : t.muted).child(v?.title ?? id))
        .child(div().flex_none().text_size(10).text_color(hot ? color : t.dim)
          .child(v ? [hot ? STATE_NAME[v.state] : null, `${v.counts.done}/${v.counts.total}`].filter(Boolean).join(" · ") : ""))
        .child(this.pinButton(t, id, pinned, `mini-pin-${id}`)))
      .child(div().relative().w(W).h(H).bg(t.canvas).children(parts));
  }

  pill(t, text, color) {
    return h_flex().h(18).px(7).flex_none().items_center().rounded(9).bg(tint(color, 0.16)).border_1().border_color(tint(color, 0.55))
      .text_size(10.5).font_medium().text_color(color).child(text);
  }

  /**
   * 기록 칸 맨 위 (작업 탭): 이 칸이 어느 작업의 기록인지. 관제탑처럼 그래프가 여럿 떠 있어도 고른 그래프가 보인다.
   * 작업 제목과 ✎(사람이 제목을 바꾼다. muwi title), 작업 이름 복사 칩, 상태.
   * 작업 제목은 사람이 보는 이름표라 바꿔도 AI의 일과 상관없다 (AI는 작업 이름과 시킨 말, 노드 제목으로 일한다)
   */
  workHead(t, view, c) {
    const r = this.editAt(view.work, "record");
    const failed = this.renameError?.work === view.work ? this.renameError : null;
    return v_flex().gap(4)
      .child(r && !r.busy
        // 바깥 누름은 입력칸과 그 아래 글을 함께 본다 (아래 글을 눌러도 닫히지 않게)
        ? this.closeOutside(v_flex().id(`record-edit-${view.work}`).gap(3), r)
          .child(this.renameField(r, 12.5, null, false))
          .child(div().text_size(10).text_color(r.error ? t.blocked : t.dim)
            .child(r.error ?? "Enter to rename, Esc to cancel. This name is only for the graph pane; the AI's work is unchanged."))
        : this.watchBusy(h_flex().id(`record-title-${view.work}`).gap(6).items_start(), r)
          .child(div().flex_1().min_w(0).text_size(13).font_semibold().text_color(r ? t.dim : t.foreground).child(r ? r.next : this.shownTitle(view)))
          .when(!r, (el) => el.child(this.renameButton(t, view, "record", 18))))
      .when(Boolean(failed), (el) => el.child(h_flex().gap(6).items_start().text_size(10)
        .child(div().flex_1().min_w(0).text_color(t.blocked).child(failed.text))
        .child(div().id(`rename-error-${view.work}`).flex_none().px(4).text_color(t.dim).cursor_pointer()
          .hover((s) => s.text_color(t.foreground)).tooltip("Close")
          .on_click((_e, cx) => { this.renameError = null; cx.notify(); })
          .child("×"))))
      .child(h_flex().gap(6).items_center()
        .child(this.refChip(t, refOf(view.work)))
        .child(this.pill(t, STATE_NAME[view.state] ?? view.state, c[view.state] ?? t.muted)));
  }

  /**
   * 그 자리(where)에서 고치는 중인 작업 제목. 입력칸은 한 번에 한 곳에만 뜬다.
   * check는 자리마다 견본 상태(입력칸·실패 이유·저장 중)를 그려 본다
   */
  editAt(work, where) {
    const r = this.renaming;
    if (r?.work === work && r.where === where) return r;
    return checking() ? (this.checkEdits ?? []).find((x) => x.work === work && x.where === where) ?? null : null;
  }

  /**
   * 제목 입력칸. Esc는 입력칸이 쓰지 않아 감싼 곳으로 올라온다 (여기서 멈춘다. Herdr로 올라가지 않게).
   * 바깥을 누르면 그만둔다 (muwi 칸은 포커스를 받지 않는 곳이 많아 blur만으로는 닫히지 않는다).
   * 입력칸을 누른 것이 목록 줄 누르기(터미널로 가기)로 올라가지 않게 막는다. h: 입력칸 높이 (줄 높이에 맞출 때)
   */
  renameField(r, size, h = null, outside = true) {
    return div().id(`rename-field-${r.where}-${r.work}`).w_full().min_w(0)
      .map((el) => (outside ? this.closeOutside(el, r) : el))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => cx.stop_propagation())
      .on_key_down((e, cx) => {
        if (e.key !== "escape") return;
        cx.stop_propagation();
        this.endRename(cx);
      })
      .child(Input.new(r.state).w_full().text_size(size).when(h !== null, (el) => el.h(h)));
  }

  /** 이 요소 바깥을 누르면 제목 고치기를 그만둔다 (바꾸는 중이면 끝날 때까지 둔다) */
  closeOutside(el, r) {
    return el.on_mouse_down_out((_e, cx) => { if (this.renaming === r && !r.busy) this.endRename(cx); });
  }

  /** 바꾸는 중에 다른 곳을 누르면, 결과(실패)를 입력칸이 아니라 이 칸의 머리줄·기록 칸 머리·목록 줄에 띄운다 */
  watchBusy(el, r) {
    return r?.busy ? el.on_mouse_down_out(() => { r.left = true; }) : el;
  }

  /** ✎: 누르면 그 자리의 작업 제목이 입력칸이 된다. 누름이 줄 누르기(터미널로 가기)로 올라가지 않는다 */
  renameButton(t, target, where, size = 16) {
    return div().id(`rename-${where}-${target.work}`).flex_none().h(size).px(4).flex().items_center().justify_center().rounded(4)
      .text_size(11).text_color(t.dim).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
      .tooltip("Rename task")
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { cx.stop_propagation(); this.startRename(target, where, cx); })
      .child("✎");
  }

  /** 작업 제목: 방금 ✎로 바꿨으면 다시 읽어 올 때까지 바꾼 제목 (옛 제목이 번쩍 보이지 않게) */
  shownTitle(view) {
    const r = this.renamed;
    if (r?.work === view.work && view.title !== r.title && Date.now() - r.at < 10000) return r.title;
    return view.title ?? view.work;
  }

  /** 노드 탭 맨 위: 어느 작업의 노드인지 (작업 제목 ›). 누르면 작업 탭으로 간다. 긴 제목은 줄이고 ›는 남긴다 */
  crumb(t, view) {
    return h_flex().id(`crumb-${view.work}`).min_w(0).gap(4).text_size(10.5).text_color(t.dim).cursor_pointer()
      .hover((s) => s.text_color(t.foreground))
      .on_click((_e, cx) => { this.tab = "work"; cx.notify(); })
      .child(div().min_w(0).truncate().child(this.shownTitle(view)))
      .child(div().flex_none().child("›"));
  }

  /**
   * 복사 칩: 누르면 작업 이름(또는 작업/노드)을 복사한다. 사람이 AI에게 이 작업·노드를 물을 때 붙여 넣는다 (AI는 muwi show로 찾는다).
   * 보이는 글과 복사하는 글이 같다. 노드 칩은 노드 id를 진하게, 앞의 작업 이름을 흐리게 쓴다
   */
  refChip(t, ref) {
    const done = this.copied?.text === ref.text;
    return h_flex().id(`ref-${ref.text}`).min_w(0).h(18).px(6).gap(4).items_center().rounded(4)
      .border_1().border_color(done ? tint(t.accent, 0.6) : t.border).text_size(10.5).cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .tooltip("Click to copy. Paste it when you ask the AI about this.")
      .on_click((_e, cx) => this.copyRef(ref.text, cx))
      .child(div().flex_none().text_color(done ? t.accent : t.dim).child(done ? "✓" : "⧉"))
      .child(done
        ? div().flex_none().text_color(t.accent).child("Copied")
        // 노드 칩은 앞의 작업 이름을 줄이고 노드 id를 남긴다. 작업 칩은 작업 이름을 줄인다 (좁은 기록 칸에서 상태를 가리지 않게)
        : h_flex().min_w(0)
          .when(Boolean(ref.dim), (el) => el.child(div().min_w(0).truncate().text_color(t.dim).child(ref.dim)))
          .child(div().min_w(0).text_color(t.foreground).map((el) => (ref.dim ? el.flex_none() : el.truncate())).child(ref.strong)));
  }

  /** 복사하고, 칩을 잠깐 "복사했어요"로 바꾼다 */
  copyRef(text, cx) {
    cx.write_to_clipboard(text);
    const id = ++this.copySeq;
    this.copied = { text, id };
    cx.notify();
    cx.spawn(async (cx) => {
      await cx.sleep(1500);
      if (this.copied?.id === id) {
        this.copied = null;
        cx.notify();
      }
    });
  }

  /**
   * ✎: 작업 제목을 그 자리(where)에서 고친다. Enter로 바꾸고(muwi title), Esc나 바깥을 누르면 그만둔다.
   * target: 작업 (work, title). 기록 칸 머리와 맨 위 제목 줄은 작업의 기록, 목록 줄은 목록의 작업
   */
  startRename(target, where, cx) {
    this.endRename(cx);
    // 방금 바꾸고 아직 다시 읽기 전이면 바꾼 제목에서 시작한다 (옛 제목이 나오지 않게)
    const fresh = this.renamed?.work === target.work && Date.now() - this.renamed.at < 10000 ? this.renamed.title : null;
    const current = fresh ?? target.title;
    const value = current ?? "";
    const state = InputState.new({ value, placeholder: "Task title" });
    const r = { work: target.work, where, current, state, busy: false, next: null, error: null, left: false };
    if (this.renameError?.work === target.work) this.renameError = null;
    state.on("submit", (_e, cx) => this.saveRename(r, cx));
    // 바깥을 누르면 그만둔다 (바꾸는 중이면 끝날 때까지 둔다)
    state.on("blur", (_e, cx) => { if (this.renaming === r && !r.busy) this.endRename(cx); });
    this.renaming = r;
    state.focus();
    state.set_selected_range({ start: 0, end: value.length });
    cx.notify();
  }

  /** 제목 고치기를 그만둔다. 입력칸의 상태는 그 이벤트가 끝난 뒤에 놓는다 */
  endRename(cx) {
    const r = this.renaming;
    if (!r) return;
    this.renaming = null;
    cx.notify();
    cx.spawn(async () => r.state.release());
  }

  /** 입력칸의 제목으로 바꾼다. 비었거나 그대로면 닫기만 한다. 안 되면 입력칸을 둔 채 이유를 보여 준다 */
  saveRename(r, cx) {
    if (this.renaming !== r || r.busy) return;
    const next = newTitle(r.state.value(), r.current);
    if (!next) return this.endRename(cx);
    // Windows는 muwi.cmd를 cmd.exe로 돌려서, 빈칸 없는 제목의 & | < > ^ % ! "를 cmd가 명령으로 읽을 수 있다
    if (appWindow()?.platform === "windows" && cmdUnsafe(next)) {
      r.error = "On Windows, titles can't contain & | < > ^ % ! \". Rename it with muwi title in a terminal.";
      cx.notify();
      return;
    }
    r.busy = true;
    r.next = next;
    r.error = null;
    cx.notify();
    cx.spawn(async (cx) => {
      // 제목은 -- 뒤에 둔다 (-로 시작하는 제목을 옵션으로 읽지 않게)
      const res = await runMuwi(["title", r.work, "--", next], { timeout: 10000 }).catch((e) => ({ code: 1, stderr: String(e?.message ?? e) }));
      r.busy = false;
      const here = this.renaming === r && !r.left;
      if (res?.code !== 0) {
        const why = (res?.stderr || res?.stdout || "").trim().split("\n")[0] || `muwi exited with code ${res?.code}`;
        if (here) {
          // 입력칸을 다시 그리고 키보드를 돌려준다
          r.error = `Couldn't rename: ${why}`;
          r.state.focus();
          cx.notify();
          return;
        }
        // 그 사이에 다른 곳으로 갔으면 이 칸의 머리줄, 기록 칸 머리, 목록 줄에 15초 동안 띄운다
        const failed = { work: r.work, text: `Couldn't rename to "${next}": ${why}`, at: Date.now() };
        this.renameError = failed;
        cx.spawn(async (cx) => {
          await cx.sleep(15000);
          if (this.renameError === failed) {
            this.renameError = null;
            cx.notify();
          }
        });
      } else {
        this.renamed = { work: r.work, title: next, at: Date.now() };
        this.stale = true;
      }
      if (this.renaming === r) this.endRename(cx);
      else cx.notify();
    });
  }

  head(t, view, works, now, toggle = null) {
    const c = this.colors(t);
    // 이 작업을 한 대화가 열려 있는가. 열려 있으면 목록에서 누를 때 그리로 가고, 닫혔으면 새 대화로 이어 갈 수 있다
    const talk = view ? this.talkOf(view, this.links()) : null;
    const continuable = view && !talk && !checking() && this.folderOk(view, view.cwd);
    const place = this.placeControl(t);
    // 맨 위 제목 줄에서 고치는 중인 제목 (실패하면 둘째 줄에 이유)
    const edit = view ? this.editAt(view.work, "head") : null;
    const headErr = edit?.error ?? (view && this.renameError?.work === view.work ? this.renameError.text : null);
    const unconfigured = !view && this.planless ? this.planlessTool() : null;
    const legend = (text, color) => h_flex().gap(5).items_center()
      .child(div().size(8).rounded_full().bg(color))
      .child(div().text_size(10.5).text_color(t.dim).child(text));
    return h_flex().id("head").flex_none().h(44).px(16).gap(10).items_center().border_b(1).border_color(t.border).bg(t.chrome)
      .child(v_flex().flex_1().min_w(0).gap(1)
        // 제목: 마우스를 올리면 ✎가 나오고, 누르면 그 자리에서 고친다 (목록 줄, 기록 칸 머리와 같다)
        .child(h_flex().id("head-title").gap(8).items_center()
          .on_hover((over, cx) => { if (over !== this.hoverHead) { this.hoverHead = over; cx.notify(); } })
          .map((el) => (edit && !edit.busy
            ? el.child(div().flex_1().min_w(0).max_w(560).child(this.renameField(edit, 13, 24)))
            : this.watchBusy(el, edit)
              .child(div().min_w(0).truncate().text_size(13).font_semibold().text_color(edit ? t.dim : t.foreground)
                .child(edit ? edit.next : view ? this.shownTitle(view) : unconfigured ? `muwi isn't set up for ${unconfigured.name}` : this.planless ? "Session without a plan" : "Task graph"))))
          .when(Boolean(view), (el) => el.child(this.pill(t, STATE_NAME[view.state] ?? view.state, c[view.state] ?? t.muted)))
          // ✎는 상태 배지 뒤에 둔다 (마우스를 올릴 때 배지가 밀리지 않게)
          .when(Boolean(view) && !edit && (this.hoverHead || checking()), (el) => el.child(this.renameButton(t, view, "head", 18))))
        .child(h_flex().min_w(0).gap(6).items_center().text_size(10.5)
          .child(div().id("head-meta").min_w(0).truncate().text_color(headErr ? t.blocked : t.dim).when(Boolean(headErr), (el) => el.tooltip(headErr)).child(headErr ? headErr :
            // 지금 보는 터미널의 세션은 계획 없이 일하거나 커넥터가 아직 깔리지 않은 도구다
            !view && unconfigured ? `Run muwi setup --tool ${unconfigured.id}, then start a new ${unconfigured.name} session`
              : !view && this.planless ? "The session in your current terminal is working without a plan"
              : view ? [`${view.work} · ${view.counts.done}/${view.counts.total} done`,
                // 작업 시간: 노드들이 작업한 시간의 합. 끝난 작업은 끝난 때도 같이
                this.workSpent(view, now) > 0 ? `Worked ${dur(this.workSpent(view, now))}` : null,
                view.state === "done" ? ago(view.updatedAt, now) : null,
                view.helpers?.sessions ? `${view.helpers.sessions} new session${view.helpers.sessions === 1 ? "" : "s"}` : null,
                view.helpers?.subagents ? `${view.helpers.subagents} subagent${view.helpers.subagents === 1 ? "" : "s"}` : null,
                talk ? `Conversation: ${talk.name} · open` : "Conversation: closed"].filter(Boolean).join(" · ") : tasks(works.length)))
          // 대화가 닫혔으면 새 대화가 muwi 기록을 읽고 이어 가게 연다 (그 작업을 하던 폴더에서)
          .when(Boolean(continuable) && Boolean(view.launcher), (el) => el.child(div().id("head-continue").flex_none().text_color(t.accent).cursor_pointer()
            .hover((s) => s.text_color(t.foreground))
            .on_click((_e, cx) => { this.openTerminal("head-continue", this.launchWith(view.launcher, `${view.work} 작업 이어서 해줘`), view.cwd, view.work); cx.notify(); })
            .child("Continue in a new conversation ›")))))
      .when(Boolean(view) && this.size.width >= 860, (el) => el.child(h_flex().flex_none().gap(12)
        .child(legend(STATE_NAME.doing, c.doing)).child(legend(STATE_NAME.waiting, c.waiting)).child(legend(STATE_NAME.blocked, c.blocked)).child(legend(STATE_NAME.done, c.done))))
      .when(Boolean(toggle), (el) => el.child(toggle))
      .when(Boolean(place), (el) => el.child(place));
  }

  /**
   * 지금 그래프 칸의 자리. muwi layout이 만든 화면의 그래프 칸이 아니면 null (옮길 수 없다).
   * muwi layout은 그래프 칸에 모양(variant)을 늘 적는다: 사이드바 목록이 있으면 graph, 없으면 full.
   * muwi open으로 터미널 옆에 연 칸은 모양을 적지 않으므로 여기서 걸러진다
   */
  graphAtNow() {
    const v = (blockProps() ?? {}).variant;
    if (checking() || (v !== "graph" && v !== "full")) return null;
    // 이 칸이 muwi layout이 만든 묶음 안에 있어야 한다 (묶음 밖에 따로 둔 그래프 칸은 옮길 수 없다)
    const split = findNode(shownLayout(), "muwi-split");
    if (!split?.children?.some((c) => c?.id === "muwi-graph")) return null;
    return split.type === "row" ? "right" : split.children[0]?.id === "muwi-graph" ? "top" : "bottom";
  }

  /**
   * 그래프 칸의 자리 고르기: 위 · 아래 · 오른쪽. muwi layout이 만든 화면의 그래프 칸에만 둔다.
   * 누르면 지금 레이아웃에서 그래프 칸만 그 자리로 옮긴다 (muwi layout --graph, 레이아웃은 그대로라 번쩍이지 않는다)
   */
  placeControl(t) {
    const now = this.graphAtNow();
    if (!now) return null;
    // 좁은 칸(오른쪽에 둔 그래프 칸)에서는 머리 글자만 쓴다. 제목 자리를 남긴다 (마우스를 올리면 이름)
    const short = this.size.width < 560;
    const opt = (where) => {
      const on = now === where;
      return div().id(`at-${where}`).h(20).px(short ? 6 : 7).flex().items_center().rounded(5).text_size(10.5)
        .bg(on ? t.selected : t.chrome).text_color(on ? t.foreground : t.dim)
        .when(short, (el) => el.tooltip(PLACE_NAME[where]))
        .when(!on, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => this.moveGraph(where, cx)))
        .child(short ? PLACE_NAME[where][0] : PLACE_NAME[where]);
    };
    // 옮기는 동안은 단추 대신 "Moving…"만 (단추를 더 누를 수 없고, 머리줄이 넘치지 않게)
    return h_flex().id("place").flex_none().gap(2).p(2).items_center().rounded(7).border_1().border_color(t.border).bg(t.chrome)
      .when(this.moving, (el) => el.child(div().h(20).px(5).flex().items_center().text_size(10.5).text_color(t.dim).child("Moving…")))
      .when(!this.moving, (el) => el.child(opt("top")).child(opt("bottom")).child(opt("right")));
  }

  /** 경계 끌기를 끝내고 너비(타임라인이면 높이)를 기억한다. 끌던 것이 있었으면 true */
  endResize() {
    const tl = this.tlResizing;
    const was = Boolean(tl || this.resizing);
    if (tl) {
      this.tlResizing = null;
      this.tlMoved = tl.moved;
      if (tl.moved) {
        try {
          localStorage.setItem("timelineH", String(this.timelineH));
        } catch {
          // 기억하지 못해도 이번에는 그 높이로 그린다
        }
      }
    }
    if (!this.resizing) return was;
    this.resizing = null;
    try {
      localStorage.setItem("detailW", String(this.detailW));
    } catch {
      // 기억하지 못해도 이번에는 그 너비로 그린다
    }
    return was;
  }

  /** 그래프 칸을 다른 자리로 옮긴다. 레이아웃을 다시 만들면 이 칸은 새로 뜬다 */
  moveGraph(where, cx) {
    if (this.moving) return;
    this.moving = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const r = await runMuwi(["layout", "--graph", where], { timeout: 60000 });
        if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim() || `muwi layout exited with code ${r.code}`);
      } catch (e) {
        notify({ title: "Couldn't move the graph pane", body: String(e?.message ?? e), level: "error" });
      } finally {
        this.moving = false;
        cx.notify();
      }
    });
  }

  listHead(t, works, sidebar) {
    const waiting = works.filter((w) => w.state === "waiting").length;
    const running = works.filter((w) => w.state === "doing").length;
    // 사이드바에서는 Herdr의 Agents 칸 머리와 같은 자리에 맞춘다
    return h_flex().px(sidebar ? 16 : 14).h(sidebar ? 41 : 36).when(sidebar, (el) => el.pt(14).pb(5)).flex_none().items_center().gap(6)
      // Agents 칸과 나란히 있으면 어느 쪽이 muwi인지 보이게 이름을 쓴다
      .child(div().flex_1().text_size(11.5).font_medium().text_color(t.dim).child(sidebar && this.worksOnly() ? "muwi" : "Tasks"))
      .when(running > 0, (el) => el.child(h_flex().gap(3).items_center().text_size(10.5).text_color(t.working)
        .child(div().frames(SPIN, 90)).child(String(running))))
      .when(waiting > 0, (el) => el.child(
        h_flex().h(18).px(6).flex_none().items_center().rounded(5).bg(this.colors(t).waiting).text_size(10.5).font_semibold()
          .text_color(t.background).child(`⏸ ${waiting}`)));
  }

  problem(t) {
    return v_flex().p(14).gap(6).text_size(12)
      .child(div().text_color(t.blocked).font_semibold().child("Couldn't read muwi records"))
      .child(div().text_color(t.muted).child(this.error ?? ""))
      .child(div().text_color(t.dim).child(this.errorHint ?? "Run muwi setup in a terminal. It installs ~/.local/bin/muwi (muwi.cmd on Windows), which this pane uses, and saves the pane layout again."));
  }

  /**
   * 하던 세션의 터미널이 닫힌 노드를 이어서 하는 버튼. 누르면 그 세션이 일하던 폴더에서 새 탭으로 열린다:
   *   하던 대화 다시 열기: 그 도구의 이어 가기 명령 (Claude Code면 claude --resume <세션 id>). 하던 대화 내용이 그대로 남아 있다
   *   새 대화로 이어 가기: "<작업> 작업의 <노드> 노드 이어서 해줘"로 새 대화를 연다. muwi 기록(계획·결과)을 읽고 이어 간다
   * 맡긴 세션이 기록을 남기기 전에 닫혔으면 세션 정보가 없으니 그 세션을 띄운 폴더(worktree일 수 있다)에서 새 대화로 연다
   */
  resumeHints(t, view, n) {
    const key = n.session ?? null;
    const s = key ? view.sessions?.[key] : null;
    const unstarted = !key && Boolean(n.spawn);
    // 그 세션이 일하던 폴더. 없어졌으면(worktree를 지웠다) 작업 폴더에서 연다. 없는 폴더에서는 터미널이 뜨지 않는다
    const want = s?.cwd ?? (unstarted ? n.spawn.cwd : null) ?? null;
    const folder = [want, view.cwd].find((p) => this.folderOk(view, p)) ?? null;
    const moved = want && !this.folderOk(view, want) ? want : null;
    // 띄우는 명령과 다시 여는 명령은 muwi가 그 세션의 도구에 맞게 알려 준다 (Claude Code, Codex …)
    // 어느 도구로 띄울지 모르면(기록에 도구가 없다) 새 대화 버튼을 내지 않는다. 기본 도구는 없다
    const tool = (key && view.launch?.[key]) || view.launcher || null;
    const again = key ? view.resume?.[key] : null;
    const buttons = [];
    // 대화가 남아 있고 그 폴더가 그대로일 때만 다시 열 수 있다 (아니면 "No conversation found" 같은 말로 끝난다)
    if (again && !moved) {
      buttons.push(this.openRow(t, `resume-${n.id}`, "Reopen conversation", "The earlier conversation is still there as it was.", again, folder, n.id));
    }
    if (n.status !== "done" && tool) {
      buttons.push(this.openRow(t, `continue-${n.id}`, "Continue in a new conversation", unstarted ? "Reads the muwi record (plan and handoff message) and continues." : "Reads the muwi record (plan and results) and continues.",
        this.launchWith(tool, `${view.work} 작업의 ${n.id} 노드 이어서 해줘`), folder, n.id));
    }
    if (!buttons.length) return { rows: [], choices: 0 };
    const note = (text) => div().text_size(10.5).text_color(t.dim).child(text);
    const rows = [
      ...(unstarted ? [note("The assigned session closed before it started.")] : []),
      ...buttons,
      ...(moved ? [note(`The original folder (${this.shortPath(moved)}) is gone, so it opens in a new tab in ${folder ? this.shortPath(folder) : "the default folder"}.`)]
        : folder ? [note(`Opens in a new tab in ${this.shortPath(folder)}.`)] : []),
    ];
    return { rows, choices: buttons.length };
  }

  /** 그 폴더가 아직 있는가. muwi board가 알려 준 것을 쓰고, 모르면 있다고 본다 */
  folderOk(view, p) {
    return Boolean(p) && view.exists?.[p] !== false;
  }

  /** 누르면 그 폴더에서 새 탭으로 여는 버튼과, 그 아래 무엇이 열리는지 한 줄 */
  openRow(t, id, text, about, argv, folder, name) {
    const busy = this.opening?.id === id && Date.now() - this.opening.at < OPENING_MS;
    return v_flex().gap(3)
      .child(h_flex().child(h_flex().id(`open-${id}`).h(26).px(10).flex_none().items_center().rounded(6).bg(t.raised).border_1().border_color(t.border)
        .text_size(11.5).text_color(busy ? t.dim : t.foreground)
        .when(!busy, (el) => el.cursor_pointer().hover((st) => st.bg(t.hover)))
        .on_click((_e, cx) => { this.openTerminal(id, argv, folder, name); cx.notify(); })
        .child(busy ? "Opening…" : text)))
      .child(div().text_size(10.5).text_color(t.dim).child(about));
  }

  /** 첫 말과 함께 새 대화를 띄우는 명령. muwi가 그 도구의 모양으로 알려 준 것에 첫 말을 넣는다 (첫 말을 못 받는 도구는 명령만) */
  launchWith(template, prompt) {
    return template.map((part) => (part === "{prompt}" ? prompt : part));
  }

  /** 새 탭에서 명령을 연다 (그 세션이 일하던 폴더에서). 연달아 눌러도 한 번만 연다 */
  openTerminal(id, argv, folder, name) {
    if (checking()) return;
    if (this.opening?.id === id && Date.now() - this.opening.at < OPENING_MS) return;
    this.opening = { id, at: Date.now() };
    run("terminal.open", { argv, ...(folder ? { folder } : {}), ...(name ? { name } : {}) });
  }

  /** 홈 폴더는 ~로 줄여 보여 준다 */
  shortPath(p) {
    const h = checking() ? "" : home();
    return h && p.startsWith(h) ? `~${p.slice(h.length)}` : p;
  }

  /** If the focused planless terminal runs a known AI tool not yet in setup.json, return that tool. */
  planlessTool() {
    if (!this.planless || checking() || !this.data) return null;
    const term = this.lastTerm ?? focused()?.terminal ?? null;
    if (!term) return null;
    const agent = agents().find((a) => a.address === term);
    return unconfiguredTool(agent, this.data.tools, this.data.setupTools);
  }

  /** 키보드가 있는 세션이 계획 없이 일할 때 그래프 자리 */
  planlessNote(t) {
    const tool = this.planlessTool();
    if (tool) {
      const btn = (id, label, args, primary) => h_flex().id(id).h(26).px(12).flex_none().items_center().rounded(6)
        .bg(primary ? t.accent : t.raised).border_1().border_color(primary ? t.accent : t.border)
        .text_size(11.5).font_medium().text_color(primary ? t.background : t.muted).cursor_pointer()
        .when(!primary, (el) => el.hover((s) => s.bg(t.hover).text_color(t.foreground)))
        .on_click(() => { const [program, argv] = muwiArgv(args); this.openTerminal(id, [program, ...argv], null, "muwi setup"); })
        .child(label);
      return v_flex().flex_1().min_h(0).items_center().justify_center().gap(8).p(16)
        .child(div().text_size(13).text_color(t.foreground).font_medium().child(`muwi isn't set up for ${tool.name} yet`))
        .child(div().text_size(11).text_color(t.dim).child(`Connect ${tool.name} once, then start a new session so its plan appears here.`))
        .child(h_flex().gap(8).mt(4)
          .child(btn("setup-tool", `Set up ${tool.name}`, ["setup", "--tool", tool.id], true))
          .child(btn("setup-all", "Set up all tools", ["setup", "--all"], false)));
    }
    return v_flex().flex_1().min_h(0).items_center().justify_center().gap(6).p(16)
      .child(div().text_size(13).text_color(t.muted).child("No graph"))
      .child(div().text_size(11).text_color(t.dim).child("The session in your current terminal is working without a plan: answering a question or doing a one-step job."))
      .child(div().text_size(11).text_color(t.dim).child("Give it a multi-step job and its plan appears here. Pick another task from the list."));
  }

  /** 그래프 칸에 나올 작업이 없을 때 (끝나지 않은 작업도, 고정한 작업도, 보는 중도 없다) */
  idleNote(t) {
    return v_flex().flex_1().min_h(0).items_center().justify_center().gap(6).p(16)
      .child(div().text_size(13).text_color(t.muted).child("No tasks to show in the graph pane"))
      .child(div().text_size(11).text_color(t.dim).child("Tasks that aren't done appear here, from any tab. Click a done or archived task in the list to view it."));
  }

  empty(t) {
    return v_flex().p(16).gap(6)
      .child(div().text_color(t.muted).child("No tasks recorded yet."))
      .child(div().text_color(t.dim).text_size(11).child("Give an agent a job and the plan it makes appears here."));
  }

  /**
   * 하는 노드가 없는 작업(between)을 그 작업에 지금 붙어 있는 세션이 하는 일로 다시 본다.
   * muwi가 읽어 올 때도 나눠 오지만, 세션 상태는 그 사이에도 바뀌므로 Herdr가 알려 주는 지금 상태를 쓴다.
   * 이 앱의 터미널에서 그 작업의 세션을 찾지 못하면(Herdr 밖에서 도는 세션, T3 Code 스레드, 터미널이 없는 웹 보기) muwi가 기록으로 정한 것을 그대로 쓴다
   */
  shownView(w, links, live) {
    if (!w) return w;
    if (!w.between) return this.shownQuiet(w);
    const mine = live.filter((a) => links.get(a.address) === w.work);
    if (!mine.length) return w;
    // 세션이 말을 멈췄어도 뒤에서 도는 서브에이전트를 기다리면(subLive) 작업 중이다
    const between = mine.some((a) => a.status === "working") ? "working"
      : mine.some((a) => a.status === "blocked") ? "asking"
      : w.subLive ? "working"
      : "stopped";
    const state = BETWEEN_STATE[between];
    // 맡은 세션이 생겼으면 다른 작업으로 갔다는 표시(movedTo)는 지난 것이다
    return between === w.between && state === w.state ? w : { ...w, between, state, movedTo: undefined };
  }

  /**
   * 하는 노드를 하던 세션이 모두 일을 멈췄으면 응답 대기로, 다시 일하면 작업 중으로 (muwi가 읽은 뒤에 바뀐 것을 따라간다).
   * 하나라도 일하고 있거나 알 수 없으면 작업 중이다. AI가 적은 응답 대기·막힘은 그대로 둔다
   */
  shownQuiet(w) {
    if (w.state !== "doing" && !w.quiet) return w;
    const doing = (w.nodes ?? w.active ?? []).filter((n) => n.status === "doing" && !n.closed && !n.moved);
    const each = doing.map((n) => bgQuiet(n, this.quietIn(w.nodes ? this.ownTerminal(w, n) : n.terminal, n.quiet)));
    const quiet = !each.length || each.some((q) => !q) ? undefined : each.includes("asking") ? "asking" : "stopped";
    const state = quiet ? "waiting" : "doing";
    return state === w.state && quiet === w.quiet ? w : { ...w, state, quiet };
  }

  workMark(t, w, c, ask = false) {
    // 그 작업을 하는 세션이 입력을 기다린다 (권한 확인 같은 것). 사람이 가 봐야 한다
    if (ask) return div().w(14).flex_none().text_color(c.waiting).font_semibold().child("!");
    // 보관한 작업이 다시 작업 중이 되면(닫힌 세션을 다시 열었는데 아직 새 기록이 없다) 새 기록에서 보관이 풀리기 전까지 흐리게 돈다
    if (w.state === "doing") return div().w(14).flex_none().text_color(w.archived ? t.dim : c.doing).frames(SPIN, 90);
    const mark = { waiting: "⏸", blocked: "✗", aside: "○", stalled: "◌", done: "✓" }[w.state] ?? "•";
    // 보관한 작업은 사람이 치운 것이라 색을 뺀다. 모양으로 끝·멈춤은 보이고, 새 결과 점은 찍지 않는다
    if (w.archived) return div().w(14).flex_none().text_color(t.dim).child(mark);
    // 새 결과: 끝났는데 아직 안 봤다 (읽지 않은 메시지처럼 점으로)
    if (w.unread) return div().w(14).flex_none().text_color(t.accent).child("●");
    return div().w(14).flex_none().text_color(c[w.state] ?? t.muted).child(mark);
  }

  /**
   * 작업 목록의 묶음. 급한 순서: 응답 대기 → 막힘 → 새 결과 → 작업 중 → 멈춤 → 열린 세션 → 끝.
   * 하는 노드가 없는 작업은 그 작업의 세션이 하는 일로 묶는다 (shownView).
   * 새 결과: 모두 끝났는데 사람이 아직 보지 않은 작업. 그 작업을 골라 그래프로 보면 "끝"으로 내려간다.
   * Agents 칸이 따로 없는 자리면(worksOnly가 아니면) 계획 없이 일하는 세션(작업에 붙지 않은 에이전트)도 넣는다. 그래서 Agents 칸이 없어도 모든 세션이 보인다.
   * 세션이 입력을 기다리면(권한 확인 같은 것) 그 작업이나 세션을 "응답 대기"로 올린다
   */
  groups(t, works, links) {
    const c = this.colors(t);
    // 보관한 작업은 맨 아래 "보관"에만 둔다
    const current = works.filter((w) => !w.past && !w.archived);
    const open = new Set(current.filter((w) => w.state !== "done").map((w) => w.work));
    const byWork = new Map();
    const free = [];
    // Agents 칸이 따로 있으면(worksOnly) 작업에 붙지 않은 세션은 그리지 않는다. 작업을 하는 세션은 그 작업 줄의 표시(입력을 기다림)에 쓴다
    const solo = !this.worksOnly();
    for (const a of checking() ? [] : agents()) {
      const work = links.get(a.address);
      // 끝나지 않은 작업을 하는 세션은 그 작업 줄에 들어간다. 나머지(작업을 끝냈거나 계획 없이 일하는 세션)는 "열린 세션"에
      if (work && open.has(work)) byWork.set(work, [...(byWork.get(work) ?? []), a]);
      else if (solo) free.push(a);
    }
    const bucket = { need: [], blocked: [], fresh: [], doing: [], aside: [], stalled: [], free: [], done: [] };
    // 봇이 넘긴 작업(muwi bot hand)은 상태별 묶음(Needs you 포함)이 아니라 그 봇 아래에만 모은다. 봇 안에서도 사람이 볼 일이 위다
    const byBot = new Map();
    const needOf = new Map();
    const place = (item) => (item.kind === "starting" ? 3.5 : item.w.state === "waiting" || item.ask ? 0
      : item.w.state === "blocked" ? 1 : item.w.unread ? 2 : item.w.state === "aside" ? 3.8 : item.w.state === "stalled" ? 4 : item.w.state === "done" ? 5 : 3);
    for (const w of current) {
      const mine = byWork.get(w.work) ?? [];
      const item = { kind: "work", w, agents: mine, ask: mine.some((a) => a.status === "blocked") };
      if (w.bot && (w.state === "waiting" || item.ask)) needOf.set(w.bot, (needOf.get(w.bot) ?? 0) + 1);
      if (w.bot) {
        if (!byBot.has(w.bot)) byBot.set(w.bot, []);
        byBot.get(w.bot).push(item);
        continue;
      }
      if (w.state === "waiting" || item.ask) bucket.need.push(item);
      else if (w.unread) bucket.fresh.push(item);
      else (bucket[w.state] ?? bucket.doing).push(item);
    }
    const rank = (a) => AGENT_RANK[a.status] ?? 0;
    for (const a of free.sort((x, y) => rank(y) - rank(x) || (y.seq ?? 0) - (x.seq ?? 0))) {
      (a.status === "blocked" ? bucket.need : bucket.free).push({ kind: "agent", a });
    }
    // 넘겼는데 새 세션이 아직 계획을 적지 않은 작업은 "뜨는 중" 줄로 (board의 bots[].starting)
    for (const b of this.data?.bots ?? []) {
      for (const s of b.starting ?? []) {
        if (!byBot.has(b.name)) byBot.set(b.name, []);
        byBot.get(b.name).push({ kind: "starting", s, bot: b.name });
      }
    }
    // 봇은 넘긴 작업이 없어도, 봇 세션이 꺼져 있어도 늘 머리줄을 그린다 (Open으로 가거나 Start로 띄운다)
    for (const b of [...(this.data?.bots ?? []), ...[...needOf.keys()].map((name) => ({ name }))]) {
      if (!byBot.has(b.name)) byBot.set(b.name, []);
    }
    const bots = [...byBot.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([name, items]) => {
      items.sort((x, y) => place(x) - place(y));
      const need = needOf.get(name) ?? 0;
      const doing = items.filter((x) => place(x) === 3 || place(x) === 3.5).length;
      const bot = (this.data?.bots ?? []).find((b) => b.name === name);
      return { id: `bot-${name}`, bot: name, label: name, color: t.accent, items, need, doing, terminal: bot?.terminal, about: bot?.about };
    });
    return [
      ...bots,
      { id: "need", label: STATE_NAME.waiting, color: c.waiting, items: bucket.need },
      { id: "blocked", label: STATE_NAME.blocked, color: c.blocked, items: bucket.blocked },
      { id: "fresh", label: "New", color: t.accent, items: bucket.fresh },
      { id: "doing", label: STATE_NAME.doing, color: c.doing, items: bucket.doing },
      { id: "aside", label: STATE_NAME.aside, color: c.aside, items: bucket.aside },
      { id: "stalled", label: STATE_NAME.stalled, color: t.muted, items: bucket.stalled },
      { id: "free", label: "Open sessions", color: t.dim, items: bucket.free },
      { id: "done", label: STATE_NAME.done, color: c.done, items: bucket.done },
    ].filter((g) => g.bot || g.items.length > 0);
  }

  /**
   * 작업 목록: 묶음 머리와 줄들. 끝났거나 멈춘 채로 오래된 작업(past)은 맨 아래에 "지난 작업 N개"로 접어 둔다.
   * 사람이 보관한 작업(muwi archive)은 그 아래 "보관 N개"로 접어 둔다. 보관한 작업만 지울 수 있다 (끝 → 보관 → 삭제, 휴지통 30일).
   * compact: 사이드바를 좁혀 아이콘만 보일 때
   */
  list(t, works, groups, selected, now, fill, compact) {
    const c = this.colors(t);
    const box = fill ? v_flex().flex_1().min_h(0) : v_flex().flex_none();
    const outer = fill ? v_flex().flex_1().min_h(0) : v_flex().flex_none();
    const row = (item) => (item.kind === "work" ? this.workRow(t, c, item, selected, now, compact)
      : item.kind === "starting" ? this.startingRow(t, c, item.s, compact) : this.agentRow(t, item.a, compact));
    const past = works.filter((w) => w.past);
    const shelf = works.filter((w) => w.archived);
    // 접어 둔 작업을 보고 있으면 펼쳐 둔다
    const open = this.showPast || past.some((w) => w.work === selected);
    // 보관함은 사람이 펼칠 때만 연다 (모두 보관한 뒤에 수십 줄이 한꺼번에 펼쳐지지 않게). 어디로 갔는지는 알림이 알려 준다
    const openShelf = this.showShelf;
    return outer.child(box.id("works").overflow_y_scrollbar().px(compact ? 4 : 8).pb(8).gap(1)
      .children(groups.flatMap((g) => [
        // 봇은 한 장의 카드로: 머리줄, 입력칸, 그 아래로 넘긴 작업들이 봇 표시에서 내려오는 선에 매달린다
        ...(g.bot && !compact ? [this.botCard(t, g, row)] : [
          ...(compact ? [] : [this.groupHead(t, g)]),
          ...(this.folded.has(g.id) && !compact ? [] : g.items.map(row)),
        ]),
      ]))
      .when(past.length > 0 && !compact, (el) => el
        .child(h_flex().id("past-toggle").px(8).py(6).mt(4).gap(8).items_center().rounded(7).cursor_pointer()
          .hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => { this.showPast = !open; cx.notify(); })
          .child(div().w(14).flex_none().text_size(10).text_color(t.dim).child(open ? "▾" : "▸"))
          .child(div().flex_1().text_size(11).text_color(t.dim).child(`Older ${past.length}`)))
        .when(open, (el2) => el2.children(past.map((w) => row({ kind: "work", w, agents: [], ask: false })))))
      .when(shelf.length > 0 && !compact, (el) => el
        // 보관함은 사람이 치운 작업이라 위 목록과 선으로 나눈다 (위에 아무것도 없으면 나눌 것이 없다)
        .when(groups.length > 0 || past.length > 0, (el2) => el2.child(div().id("shelf-rule").flex_none().h(1).mx(8).mt(6).bg(t.border)))
        .child(h_flex().id("shelf-toggle").px(8).py(6).mt(2).gap(8).items_center().rounded(7).cursor_pointer()
          .hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => { this.showShelf = !openShelf; cx.notify(); })
          .child(div().w(14).flex_none().text_size(10).text_color(t.dim).child(openShelf ? "▾" : "▸"))
          .child(div().flex_1().text_size(11).text_color(t.dim).child(`Archived ${shelf.length}`))
          // 보관한 작업을 한 번에 지운다 (펼쳤을 때만. 무엇을 지우는지 보이게)
          .when(openShelf, (el2) => el2.child(div().id("delete-shelf").flex_none().px(7).py(2).rounded(5).text_size(10.5).text_color(t.dim).cursor_pointer()
            .hover((s) => s.text_color(t.blocked).bg(t.hover))
            .tooltip(shelf.length === 1 ? "Deletes the archived task, folder included. You can restore it within 30 days." : `Deletes all ${shelf.length} archived tasks, folders included. You can restore them within 30 days.`)
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_click((_e, cx) => { cx.stop_propagation(); this.shelfAct("delete", ["--archived"], cx); })
            .child(this.shelving === "delete" ? SHELF.delete.busy : "Delete all"))))
        .when(openShelf, (el2) => el2.children(shelf.map((w) => row({ kind: "work", w, agents: [], ask: false }))))))
      // 알림은 스크롤 밖, 목록 아래에 붙인다 (목록이 길어도 보인다)
      .when(Boolean(this.shelfToast) && !compact, (el) => el.child(this.toastBar(t)));
  }

  /** 목록 아래의 알림 줄: 결과, 되돌리기, 닫기 */
  toastBar(t) {
    const n = this.shelfToast;
    return h_flex().id("shelf-toast").flex_none().mx(8).mb(8).px(10).py(7).gap(8).items_center().rounded(7)
      .bg(t.surface).border_1().border_color(n.error ? t.blocked : t.border).text_size(11)
      .child(div().flex_1().min_w(0).text_color(n.error ? t.blocked : t.foreground).child(n.text))
      .when(Boolean(n.undo), (el) => el.child(div().id("shelf-undo").flex_none().px(6).py(2).rounded(5).font_medium().text_color(t.accent).cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => { const u = n.undo; this.shelfToast = null; this.shelfAct(u.action, u.works, cx); })
        .child("Undo")))
      .child(div().id("shelf-toast-close").flex_none().px(4).text_color(t.dim).cursor_pointer()
        .hover((s) => s.text_color(t.foreground))
        .tooltip("Close")
        .on_click((_e, cx) => { this.shelfToast = null; cx.notify(); })
        .child("×"));
  }

  /** 작업을 보관하거나(on) 꺼낸다 (muwi archive·unarchive). args: 작업 이름들, 또는 ["--done"] (끝난 작업 모두) */
  shelve(args, on, cx) {
    this.shelfAct(on ? "archive" : "unarchive", args, cx);
  }

  /**
   * 보관함 일을 한다 (SHELF: 보관, 꺼내기, 삭제, 되살리기). 기록을 바꾸는 것은 muwi 명령이 하고, 이 칸은 다시 읽을 뿐이다.
   * 결과를 알림으로 띄우고, 실제로 바뀐 작업만 되돌릴 수 있게 한다.
   * args: 작업 이름들, 또는 ["--done"] (끝난 작업 모두 보관), ["--archived"] (보관한 작업 모두 삭제)
   */
  shelfAct(action, args, cx) {
    if (this.shelving) return;
    const a = SHELF[action];
    this.shelving = action;
    cx.notify();
    cx.spawn(async (cx) => {
      const r = await runMuwi([action, ...args], { timeout: 10000 }).catch((e) => ({ code: 1, stderr: String(e?.message ?? e) }));
      this.shelving = null;
      this.stale = true;
      // muwi가 실제로 바꾼 작업들. 되돌리기는 이 작업들만 되돌린다 (여럿 중 일부가 안 됐어도 된 것은 되돌릴 수 있다)
      const moved = (r?.stdout ?? "").split("\n").map((l) => l.startsWith(" ") ? null : l.match(new RegExp(`^(.+?): ${a.done}`))?.[1]).filter(Boolean);
      const undo = moved.length ? { undo: { works: moved, action: a.undo } } : {};
      let toast;
      if (r?.code !== 0) {
        const why = `${a.fail}: ${(r?.stderr || r?.stdout || "").trim().split("\n")[0]}`;
        toast = { text: moved.length ? `${a.text(moved.length)} ${why}` : why, error: true, ...undo };
      } else {
        // 바뀐 작업이 없다: muwi가 낸 첫 줄(왜 그런지, 한국어)을 붙인다
        const said = (r.stdout ?? "").trim().split("\n")[0];
        toast = moved.length ? { text: a.text(moved.length), ...undo } : { text: said ? `Nothing changed: ${said}` : "Nothing changed." };
      }
      const id = ++this.toastSeq;
      this.shelfToast = { ...toast, id };
      cx.notify();
      // 잠시 뒤에 사라진다. 그 사이에 다른 알림이 떴으면 그대로 둔다
      // 지운 것은 되돌릴 틈을 더 준다 (그 뒤에도 30일 동안 muwi restore로 되살린다)
      await cx.sleep(toast.error ? 10000 : action === "delete" ? 15000 : 6000);
      if (this.shelfToast?.id === id) {
        this.shelfToast = null;
        cx.notify();
      }
    });
  }

  /**
   * 끝났거나 멈춘 작업 줄의 버튼: 보관 (보관한 작업은 꺼내기). 마우스를 올린 줄과 고른 줄에 보인다.
   * 아래 줄 오른쪽의 시간 자리에 바꿔 넣는다 (Gmail의 보관 버튼처럼). 제목과 글을 가리지 않고, 줄 높이도 그대로다
   * (버튼은 테두리까지 아래 줄 글 한 줄보다 낮다). 고른 작업의 시간은 그래프 위 머리줄에 나온다
   */
  shelveButton(t, w, selected) {
    const button = (id, label, tip, act, danger) => div().id(id).flex_none().px(7).line_height("14px").rounded(4).text_size(10.5).text_color(t.muted).cursor_pointer()
      .bg(selected ? t.selected : t.hover).border_1().border_color(t.border)
      .hover((s) => s.text_color(danger ? t.blocked : t.foreground).bg(t.surface))
      .tooltip(tip)
      // 줄을 누른 것으로 치지 않는다 (그 작업을 고르지 않는다)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { cx.stop_propagation(); this.shelfAct(act, [w.work], cx); })
      .child(label);
    if (!w.archived) return button(`shelve-${w.work}`, "Archive", "Removes it from the list. Its records stay, and it comes back if work starts again.", "archive");
    // 보관한 작업: 꺼내기와 삭제 (끝 → 보관 → 삭제)
    return h_flex().flex_none().gap(4).items_center()
      .child(button(`shelve-${w.work}`, "Unarchive", "Moves it back to the list.", "unarchive"))
      .child(button(`delete-${w.work}`, "Delete", "Deletes the task folder (its records and files). You can restore it within 30 days.", "delete", true));
  }

  /** 묶음 머리. 누르면 접는다 */
  /**
   * 봇 머리줄 (두 줄): 봇 표시, 이름(마우스를 올리면 맡은 일)과 지금 상태 한 줄 (사람을 기다리는 수 · 작업 중인 수),
   * 봇 세션이 떠 있으면 Open(그 터미널로), 꺼져 있으면 Start(새 탭에서 띄운다). 누르면 접는다
   */
  botHead(t, g) {
    const c = this.colors(t);
    const open = !this.folded.has(g.id);
    const live = this.alive(g.terminal);
    const chip = (id, label, tip, go) => div().id(id).flex_none().px(9).h(24).flex().items_center().rounded(6).text_size(11)
      .bg(t.raised).border_1().border_color(t.border).text_color(t.muted).cursor_pointer()
      .hover((s) => s.text_color(t.foreground).bg(t.hover))
      .tooltip(tip)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { cx.stop_propagation(); go(cx); })
      .child(label);
    const parts = [];
    if (g.need > 0) parts.push(div().flex_none().whitespace_nowrap().text_color(c.waiting).font_medium().child(`${g.need} need${g.need === 1 ? "s" : ""} you`));
    if (g.doing > 0) parts.push(div().flex_none().whitespace_nowrap().text_color(c.doing).child(`${g.doing} in progress`));
    if (!parts.length) parts.push(div().flex_none().text_color(t.dim).child(live ? "Waiting for a request" : "Not running"));
    const line = h_flex().min_w(0).overflow_hidden().gap(6).items_center().text_size(11)
      .children(parts.flatMap((p, i) => (i ? [div().text_color(t.dim).child("·"), p] : [p])));
    return h_flex().id(`sec-${g.id}`).px(8).pt(10).pb(6).flex_none().gap(10).items_center().cursor_pointer()
      .on_click((_e, cx) => { open ? this.folded.add(g.id) : this.folded.delete(g.id); cx.notify(); })
      .child(div().w(30).h(30).flex_none().flex().items_center().justify_center().rounded(8)
        .bg(tint(t.accent, 0.18)).border_1().border_color(tint(t.accent, 0.5))
        .text_size(14).font_medium().text_color(t.accent).child(g.bot.slice(0, 1).toUpperCase()))
      .child(v_flex().flex_1().min_w(0).gap(2)
        .child(div().id(`sec-label-${g.id}`).truncate().text_size(13).font_medium().text_color(t.foreground).when(Boolean(g.about), (el) => el.tooltip(g.about)).child(g.label))
        .child(line))
      .child(live
        ? chip(`bot-open-${g.bot}`, "Open", this.canPeek() ? "Open the bot's session over this tab" : "Go to the bot's session", (cx) => this.showBot(g.terminal, cx))
        : chip(`bot-start-${g.bot}`, this.botStarting === g.bot ? "Starting…" : "Start", "Start the bot's session and open it over this tab", (cx) => this.startBot(g.bot, cx)))
      .child(div().w(10).flex_none().text_size(10).text_color(t.dim).child(open ? "▾" : "▸"));
  }

  groupHead(t, g) {
    if (g.bot) return this.botHead(t, g);
    const open = !this.folded.has(g.id);
    return h_flex().id(`sec-${g.id}`).px(8).pt(8).h(28).flex_none().gap(6).items_center().text_size(11).font_medium().cursor_pointer()
      .hover((s) => s.text_color(t.foreground))
      .on_click((_e, cx) => { open ? this.folded.add(g.id) : this.folded.delete(g.id); cx.notify(); })
      .child(div().id(`sec-label-${g.id}`).flex_none().text_color(g.color).child(g.label))
      .child(div().text_color(t.dim).child(String(g.items.length)))
      .child(div().flex_1())
      // 끝난 작업을 한 번에 보관한다
      .when(g.id === "done", (el) => el.child(div().id("shelve-done").flex_none().px(7).py(2).rounded(5).text_size(10.5).font_normal().text_color(t.dim).cursor_pointer()
        .hover((s) => s.text_color(t.foreground).bg(t.hover))
        .tooltip(g.items.length === 1 ? "Archives the done task. It leaves the list, but its records stay; you can undo." : `Archives all ${g.items.length} done tasks. They leave the list, but their records stay; you can undo.`)
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => { cx.stop_propagation(); this.shelve(["--done"], true, cx); })
        .child(this.shelving === "archive" ? SHELF.archive.busy : "Archive all")))
      .when(!open, (el) => el.child(div().text_size(10).text_color(t.dim).child("▸")));
  }

  /**
   * 작업을 고른다 (목록의 줄, 좁은 칸의 칩). 누르면 그 작업을 한 대화로 간다. 닫혔으면 그래프만:
   * 그 작업의 그래프를 보여 주고, 그 작업을 한 대화가 아직 열려 있으면 그 터미널로 간다 (끝난 작업이어도,
   * 그 대화가 그 뒤에 다른 작업을 했어도. 그 대화는 이 작업을 기억한다). 그래프는 누른 작업 그대로 둔다
   */
  openWork(w, cx) {
    this.select(w.work, cx);
    const talk = this.talkOf(w, this.links());
    if (talk) this.jump(talk.terminal);
  }

  /** 그 터미널로 간다. 키보드를 따라가는 그래프 칸들이 그 대화의 다른 작업으로 바꾸지 않게 알린다 */
  jump(terminal) {
    if (!terminal) return;
    if (!checking()) setShared(JUMP, { terminal, at: Date.now() });
    this.go(terminal);
  }

  /**
   * 그 작업을 한 대화가 지금 열려 있는 터미널. 그 작업에 지금 붙어 있는 대화 → 계획을 낸 대화 → 나머지 순.
   * 열려 있다 = 그 터미널의 지금 세션(muwi board의 owners)이 그 대화이고 에이전트가 돌고 있다 (/clear나 새로 띄운 대화는 다른 세션이다)
   */
  talkOf(w, links) {
    if (!w || checking()) return null;
    const keys = talksOf(w);
    if (!keys.length) return null;
    const running = agents();
    const live = new Set(running.map((a) => a.address));
    const open = (terminals() ?? []).filter((x) => live.has(x.address) && keys.includes(this.ownerOf(x.address)));
    if (!open.length) return null;
    const rank = (x) => (links.get(x.address) === w.work ? 0 : 1000) + keys.indexOf(this.ownerOf(x.address));
    const best = open.sort((a, b) => rank(a) - rank(b))[0];
    const a = running.find((y) => y.address === best.address);
    return { terminal: best.address, name: a?.space_name || a?.tab_name || best.address };
  }

  /**
   * 작업 한 줄: 제목 / 지금 눈여겨볼 노드.
   * 누르면 그 작업의 그래프를 보여 주고, 그 작업을 한 대화가 열려 있으면 그 터미널로 간다 (그래프 위 머리줄에 대화가 열렸는지 나온다)
   */
  workRow(t, c, item, selected, now, compact) {
    const w = item.w;
    const on = w.work === selected;
    const click = (_e, cx) => {
      // 제목을 바꾸는 중에 줄을 눌러 터미널로 가면 떠난 것으로 친다 (실패해도 키보드를 입력칸으로 가져오지 않는다)
      if (this.renaming?.busy) this.renaming.left = true;
      this.openWork(w, cx);
    };
    if (compact) {
      return h_flex().id(`work-${w.work}`).h(26).flex_none().items_center().justify_center().rounded(6)
        .bg(on ? t.selected : t.chrome).hover((s) => s.bg(on ? t.selected : t.hover)).cursor_pointer()
        .on_click(click)
        .child(this.workMark(t, w, c, item.ask));
    }
    const first = w.active.find((n) => n.status === "waiting" && !n.closed) ?? w.active.find((n) => n.status === "blocked" && !n.closed) ?? w.active[0];
    const line = item.ask ? QUIET_NAME.asking : w.state === "done" ? "All nodes done"
      // 하던 세션이 살아서 다른 작업으로 넘어갔다: 어디로 갔는지 (같은 대화에서 새 일을 시켰다)
      : w.movedTo ? `Set aside · moved to ${this.titleOf(w.movedTo)}`
      // 하는 노드가 여럿이면(나란히 맡긴 점검들) 첫 노드와 나머지 수
      : first ? `${first.title}${w.active.length > 1 ? ` +${w.active.length - 1} more` : ""}${first.closed ? " · Session closed" : first.moved ? " · Moved to another task" : w.quiet === "asking" ? ` · ${QUIET_NAME.asking}` : first.bg ? ` · ${bgText(first.bg, now)}` : w.quiet ? ` · ${QUIET_NAME[w.quiet]}` : first.note ? ` · ${first.note}` : ""}`
      // 하는 노드가 없다 (몇 단계째인지는 오른쪽에 나온다)
      : (w.between && BETWEEN_NAME[w.between]) || "Between nodes";
    // 끝났거나 멈춘 작업(과 보관한 작업)은 마우스를 올리면 보관(꺼내기) 버튼이 나온다.
    // 고정한 작업은 📌가 붙고, 마우스를 올리면 어느 작업이든 고정 단추가 나온다 (그래프 칸에서 큰 그래프로 먼저 보인다)
    const shelvable = w.archived || w.state === "done" || w.state === "stalled" || w.state === "aside";
    const hovered = this.hoverRow === w.work;
    const button = shelvable && (hovered || on);
    const pinned = this.pinList().includes(w.work);
    // 목록 줄에서 고치는 중인 제목. 실패 이유(떠난 뒤의 실패는 15초 동안)는 둘째 줄에
    const edit = this.editAt(w.work, "row");
    const lost = this.renameError?.work === w.work ? this.renameError.text : null;
    const err = edit?.error ?? lost;
    // 보관한 작업은 제목과 둘째 줄도 흐리게 (위 목록의 끝난 작업과 구분된다). 고른 줄은 굵기로 보인다
    const shelved = Boolean(w.archived);
    const loud = on || (w.unread && !shelved);
    return h_flex().id(`work-${w.work}`).px(8).py(6).gap(8).items_center().rounded(7)
      .bg(on ? t.selected : t.chrome).hover((s) => s.bg(on ? t.selected : t.hover)).cursor_pointer()
      .on_click(click)
      .on_hover((over, cx) => {
        const next = over ? w.work : this.hoverRow === w.work ? null : this.hoverRow;
        if (next !== this.hoverRow) { this.hoverRow = next; cx.notify(); }
      })
      .child(this.workMark(t, w, c, item.ask))
      .child(v_flex().flex_1().min_w(0).gap(1)
        .child(edit && !edit.busy
          ? this.renameField(edit, 12, 22)
          : h_flex().gap(6).items_center().min_w(0)
            .child(this.watchBusy(div().id(`row-title-${w.work}`), edit).flex_1().min_w(0).truncate().text_size(12)
              .text_color(edit || shelved ? t.dim : loud ? t.foreground : t.muted).when(loud, (el) => el.font_medium())
              .child(edit ? edit.next : this.shownTitle(w)))
            .when(Boolean(w.project || w.cwd), (el) => el.child(this.projectBadge(t, w, shelved))))
        .child(h_flex().gap(6).items_center().text_size(10.5)
          // 실패 이유는 한 줄로 잘리므로 마우스를 올리면 다 보인다
          .child(div().id(`row-line-${w.work}`).flex_1().min_w(0).truncate().text_color(err ? t.blocked : shelved ? t.dim : item.ask ? c.waiting : w.state === "aside" ? t.muted : c[w.state] ?? t.dim)
            .when(Boolean(err), (el) => el.tooltip(err)).child(err ?? line))
          // 마우스를 올리면 ✎와 📌 (✎를 누르면 첫째 줄이 입력칸이 된다. 줄 누르기는 일어나지 않는다)
          .when((hovered || checking()) && !edit, (el) => el.child(this.renameButton(t, w, "row")))
          .when(pinned || hovered, (el) => el.child(this.pinButton(t, w.work, pinned, `row-pin-${w.work}`)))
          // 오른쪽: 몇 단계째인지와 작업 시간 (노드들이 작업한 시간의 합. 작업 중이면 초마다 늘어난다). 끝난 작업은 작업 시간과 끝난 때.
          // 마우스를 올린 줄과 고른 줄에서는 그 자리에 보관 버튼
          .child(button ? this.shelveButton(t, w, on) : div().flex_none().text_color(t.dim).child(this.rowMeta(w, now)))));
  }

  /** 봇 카드: 머리줄과 입력칸, 넘긴 작업들. 작업 줄은 봇 표시 아래로 내려오는 선 오른쪽에 들여 놓아 봇에 딸린 일로 보인다 */
  botCard(t, g, row) {
    const open = !this.folded.has(g.id);
    return v_flex().id(`bot-card-${g.bot}`).mt(6).mb(4).pb(open ? 6 : 0).rounded(10)
      .bg(tint(t.accent, 0.05)).border_1().border_color(tint(t.accent, 0.22))
      .child(this.botHead(t, g))
      .when(open, (el) => el
        .child(this.botAsk(t, g))
        .when(g.items.length > 0, (el2) => el2.child(v_flex().id(`bot-items-${g.bot}`).ml(22).pl(6).mr(4).gap(1)
          .border_l(2).border_color(tint(t.accent, 0.35))
          .children(g.items.map(row))))
        .when(g.items.length === 0, (el2) => el2.child(div().ml(30).pt(2).text_size(11).text_color(t.dim).child("Nothing handed off yet"))));
  }

  /** 터미널을 지금 탭 위에 띄울 수 있는가 (공간 목록을 주는 앱에서만) */
  canPeek() {
    return !checking() && spaces().length > 0;
  }

  /**
   * 봇 세션을 지금 탭 위에 띄운다 (Herdr의 terminal.peek: 닫으면 하던 탭 그대로, keep을 누르면 탭이 된다).
   * 탭에 놓여 있으면 먼저 탭에서 치운다 (세션은 그대로 돈다. peek은 놓이지 않은 터미널만 띄운다). 띄울 수 없으면 그 터미널로 간다
   */
  showBot(terminal, cx) {
    if (!terminal) return;
    if (!this.canPeek()) return this.jump(terminal);
    if (!panes().some((p) => p.terminal === terminal)) return run("terminal.peek", { terminal });
    run("terminal.park", { terminal });
    cx.spawn(async (cx) => {
      await cx.sleep(500);
      run("terminal.peek", { terminal });
    });
  }

  /** 꺼진 봇을 뒤에서 띄우고(muwi bot start) 그 위에 띄운다 */
  startBot(name, cx) {
    if (this.botStarting || checking()) return;
    this.botStarting = name;
    cx.notify();
    cx.spawn(async (cx) => {
      const r = await runMuwi(["bot", "start", name], { timeout: 30000 }).catch((e) => ({ code: 1, stderr: String(e?.message ?? e) }));
      this.botStarting = null;
      const terminal = /\((t[0-9a-z]+|[^()\s]+\/t[0-9a-z]+)\)/.exec(r?.stdout ?? "")?.[1];
      if (r?.code === 0 && terminal) {
        // 막 띄운 터미널이 앱에 보일 때까지 조금 기다린다
        await cx.sleep(800);
        this.showBot(terminal, cx);
      } else {
        this.botNote = { bot: name, error: true, text: `Couldn't start: ${(r?.stderr || r?.stdout || "").trim().split("\n")[0]}` };
      }
      cx.notify();
    });
  }

  /**
   * 봇 머리줄 아래의 입력칸. 누르면 입력칸이 열리고(상태는 그릴 때가 아니라 누를 때 만든다), Enter로 그 봇에게 말한다
   * (muwi bot ask: 떠 있으면 보내고, 꺼져 있으면 그 말로 띄운다). Esc나 바깥을 누르면 닫는다.
   * 보낸 뒤 잠깐 "Sent"를 보인다. 실패하면 말을 둔 채 이유를 보인다
   */
  botAsk(t, g) {
    const b = this.botAsking?.bot === g.bot ? this.botAsking : null;
    const line = this.botNote?.bot === g.bot ? this.botNote : null;
    const field = b
      ? div().id(`bot-ask-field-${g.bot}`).w_full().min_w(0)
        .on_mouse_down_out((_e, cx) => { if (this.botAsking === b && !b.busy) this.endBotAsk(cx); })
        .on_key_down((e, cx) => { if (e.key !== "escape") return; cx.stop_propagation(); this.endBotAsk(cx); })
        .child(Input.new(b.state).w_full().text_size(11.5).h(26))
      : div().id(`bot-ask-open-${g.bot}`).h(26).px(8).flex().items_center().rounded(6).bg(t.raised).border_1().border_color(t.border)
        .text_size(11.5).text_color(t.dim).cursor_pointer().hover((s) => s.text_color(t.muted))
        .on_click((_e, cx) => this.startBotAsk(g.bot, cx))
        .child(`Ask ${g.bot}…`);
    return v_flex().id(`bot-ask-${g.bot}`).px(8).pb(4).gap(2)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => cx.stop_propagation())
      .child(field)
      .when(Boolean(line), (el) => el.child(div().truncate().text_size(10.5).text_color(line.error ? this.colors(t).blocked : t.dim).child(line.text)));
  }

  startBotAsk(bot, cx) {
    this.endBotAsk(cx);
    const state = InputState.new({ value: "", placeholder: `Ask ${bot}…` });
    const b = { bot, state, busy: false };
    state.on("submit", (_e, cx) => this.sendToBot(b, cx));
    this.botAsking = b;
    state.focus();
    cx.notify();
  }

  endBotAsk(cx) {
    const b = this.botAsking;
    if (!b) return;
    this.botAsking = null;
    cx.notify();
    cx.spawn(async () => b.state.release());
  }

  sendToBot(b, cx) {
    const text = b.state.value().trim();
    if (!text || b.busy || checking()) return;
    const name = b.bot;
    if (appWindow()?.platform === "windows" && cmdUnsafe(text)) {
      this.botNote = { bot: name, error: true, text: 'On Windows, this box can\'t send & | < > ^ % ! ". Say it in the bot\'s tab.' };
      cx.notify();
      return;
    }
    b.busy = true;
    this.botNote = { bot: name, text: "Sending…" };
    cx.notify();
    cx.spawn(async (cx) => {
      const r = await runMuwi(["bot", "ask", name, "--", text], { timeout: 30000 }).catch((e) => ({ code: 1, stderr: String(e?.message ?? e) }));
      b.busy = false;
      let note;
      if (r?.code === 0) {
        note = { bot: name, text: (r.stdout || "").includes("띄우고") ? `Started ${name} with it` : `Sent to ${name}` };
        if (this.botAsking === b) this.endBotAsk(cx);
        // 봇의 답이 보이게 봇 세션을 지금 탭 위에 띄운다
        const terminal = /\((t[0-9a-z]+|[^()\s]+\/t[0-9a-z]+)\)/.exec(r.stdout ?? "")?.[1];
        if (terminal) this.showBot(terminal, cx);
      } else {
        note = { bot: name, error: true, text: `Couldn't send: ${(r?.stderr || r?.stdout || "").trim().split("\n")[0] || `muwi exited with code ${r?.code}`}` };
      }
      this.botNote = note;
      cx.notify();
      if (note.error) return;
      await cx.sleep(4000);
      if (this.botNote === note) { this.botNote = null; cx.notify(); }
    });
  }

  /**
   * 작업이 속한 멀티플렉서의 공간 (Herdr의 Spaces). 공간의 저장소는 그 공간의 첫 터미널이 지금 있는 폴더의 저장소다 (Herdr도 그렇게 본다).
   * 그 저장소가 작업의 저장소와 같은 공간 중 앞의 것. 공간의 이름과 처음 만든 폴더(folder)는 사람이 바꾸거나 지금과 달라서 보지 않는다.
   * 첫 터미널이 홈 폴더에 있는 공간(~)은 저장소가 없다
   */
  spaceOf(w) {
    if (checking() || !w.project) return null;
    const list = spaces().filter((s) => !s.machine);
    return list.find((s) => this.repoOfSpace(s) === w.project) ?? null;
  }

  /** 공간의 첫 탭의 첫 터미널이 지금 있는 폴더가 어느 저장소인지 (muwi board의 projects: 뿌리나 알려진 작업 폴더가 그 폴더를 품는 것 중 가장 깊은 것) */
  repoOfSpace(s) {
    const tab = s.tabs?.[0]?.id;
    const cwd = tab ? panes().find((p) => p.tab === tab && p.terminal && p.cwd)?.cwd : null;
    if (!cwd || cwd === home()) return null;
    const inside = (folder, path) => path === folder || path.startsWith(folder.endsWith("/") ? folder : `${folder}/`);
    let best = null;
    for (const p of this.data?.projects ?? []) {
      for (const f of [p.root, ...(p.folders ?? [])]) {
        if (inside(f, cwd) && (!best || f.length > best.depth)) best = { name: p.name, depth: f.length };
      }
    }
    return best?.name ?? null;
  }

  /**
   * 작업 줄의 이름표. 작업이 Herdr의 공간에 속하면 그 공간의 표시와 같게 (공간 이름의 첫 글자, 공간의 색: Spaces 목록과 같은 규칙).
   * 아니면 저장소 이름표 (muwi board의 projects: 두 글자, 사람이 정한 색이나 이름으로 고른 색). 둘 다 없으면 그리지 않는다
   */
  projectBadge(t, w, dim) {
    const space = this.spaceOf(w);
    if (space) {
      const color = (shared("space.colors") ?? {})[space.id] ?? "ansi6";
      const fill = color.startsWith("#") ? color : (SPACE_MARK[color] ?? t[color] ?? SPACE_MARK.ansi6);
      return h_flex().id(`space-badge-${w.work}`).size(17).flex_none().rounded(5).items_center().justify_center()
        .bg(dim ? tint(fill, 0.45) : fill).text_size(10).font_bold().text_color("#ffffff")
        .tooltip(`${space.name} space`)
        .child(spaceAvatar(space.name));
    }
    if (!w.project) return div();
    const name = w.project;
    const p = (this.data?.projects ?? []).find((x) => x.name === name);
    const short = p?.short ?? name.slice(0, 2).toUpperCase();
    let hash = 0;
    for (const ch of name) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
    const col = p?.color ?? PROJECT_COLORS[hash % PROJECT_COLORS.length];
    return div().id(`project-${w.work}`).flex_none().h(17).px(5).flex().items_center().rounded(4)
      .bg(tint(col, dim ? 0.08 : 0.16)).text_size(9.5).font_medium().text_color(dim ? t.dim : col)
      .tooltip(p?.root ? `${name} · ${this.shortPath(p.root)}` : name)
      .child(short);
  }

  /**
   * 봇 머리줄 아래의 입력칸. 누르면 입력칸이 열리고(상태는 그릴 때가 아니라 누를 때 만든다), Enter로 그 봇에게 말한다
   * (muwi bot ask: 떠 있으면 보내고, 꺼져 있으면 그 말로 띄운다). Esc나 바깥을 누르면 닫는다.
   * 보낸 뒤 잠깐 "Sent"를 보인다. 실패하면 말을 둔 채 이유를 보인다
   */
  botAsk(t, g) {
    const b = this.botAsking?.bot === g.bot ? this.botAsking : null;
    const line = this.botNote?.bot === g.bot ? this.botNote : null;
    const field = b
      ? div().id(`bot-ask-field-${g.bot}`).w_full().min_w(0)
        .on_mouse_down_out((_e, cx) => { if (this.botAsking === b && !b.busy) this.endBotAsk(cx); })
        .on_key_down((e, cx) => { if (e.key !== "escape") return; cx.stop_propagation(); this.endBotAsk(cx); })
        .child(Input.new(b.state).w_full().text_size(11.5).h(26))
      : div().id(`bot-ask-open-${g.bot}`).h(26).px(8).flex().items_center().rounded(6).bg(t.raised).border_1().border_color(t.border)
        .text_size(11.5).text_color(t.dim).cursor_pointer().hover((s) => s.text_color(t.muted))
        .on_click((_e, cx) => this.startBotAsk(g.bot, cx))
        .child(`Ask ${g.bot}…`);
    return v_flex().id(`bot-ask-${g.bot}`).px(8).pb(4).gap(2)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => cx.stop_propagation())
      .child(field)
      .when(Boolean(line), (el) => el.child(div().truncate().text_size(10.5).text_color(line.error ? this.colors(t).blocked : t.dim).child(line.text)));
  }

  startBotAsk(bot, cx) {
    this.endBotAsk(cx);
    const state = InputState.new({ value: "", placeholder: `Ask ${bot}…` });
    const b = { bot, state, busy: false };
    state.on("submit", (_e, cx) => this.sendToBot(b, cx));
    this.botAsking = b;
    state.focus();
    cx.notify();
  }

  endBotAsk(cx) {
    const b = this.botAsking;
    if (!b) return;
    this.botAsking = null;
    cx.notify();
    cx.spawn(async () => b.state.release());
  }

  sendToBot(b, cx) {
    const text = b.state.value().trim();
    if (!text || b.busy || checking()) return;
    const name = b.bot;
    if (appWindow()?.platform === "windows" && cmdUnsafe(text)) {
      this.botNote = { bot: name, error: true, text: 'On Windows, this box can\'t send & | < > ^ % ! ". Say it in the bot\'s tab.' };
      cx.notify();
      return;
    }
    b.busy = true;
    this.botNote = { bot: name, text: "Sending…" };
    cx.notify();
    cx.spawn(async (cx) => {
      const r = await runMuwi(["bot", "ask", name, "--", text], { timeout: 30000 }).catch((e) => ({ code: 1, stderr: String(e?.message ?? e) }));
      b.busy = false;
      let note;
      if (r?.code === 0) {
        note = { bot: name, text: (r.stdout || "").includes("띄우고") ? `Started ${name} with it` : `Sent to ${name}` };
        if (this.botAsking === b) this.endBotAsk(cx);
      } else {
        note = { bot: name, error: true, text: `Couldn't send: ${(r?.stderr || r?.stdout || "").trim().split("\n")[0] || `muwi exited with code ${r?.code}`}` };
      }
      this.botNote = note;
      cx.notify();
      if (note.error) return;
      await cx.sleep(4000);
      if (this.botNote === note) { this.botNote = null; cx.notify(); }
    });
  }

  /** 봇이 넘겼는데 새 세션이 아직 계획을 적지 않은 작업 한 줄. 누르면 그 새 세션의 터미널로 간다 */
  startingRow(t, c, s, compact) {
    const mark = div().w(14).flex_none().text_size(11).text_color(c.doing).child(SPIN[Math.floor(Date.now() / 120) % SPIN.length]);
    const go = (_e, cx) => { cx.stop_propagation(); this.jump(s.terminal); };
    if (compact) {
      return h_flex().id(`starting-${s.work}`).h(26).flex_none().items_center().justify_center().rounded(6).bg(t.chrome).hover((st) => st.bg(t.hover)).cursor_pointer()
        .on_click(go).child(mark);
    }
    return h_flex().id(`starting-${s.work}`).px(8).py(6).gap(8).items_center().rounded(7).bg(t.chrome).hover((st) => st.bg(t.hover)).cursor_pointer()
      .tooltip(s.task)
      .on_click(go)
      .child(mark)
      .child(v_flex().flex_1().min_w(0).gap(1)
        .child(div().truncate().text_size(12).text_color(t.muted).child(s.work))
        .child(div().truncate().text_size(10.5).text_color(t.dim).child(this.alive(s.terminal) ? "Starting · no plan yet" : "Session closed before writing a plan")));
  }

  /** 계획 없이 일하는 세션 한 줄 (Herdr의 Agents 칸과 같은 모양). 누르면 그 터미널로 간다 */
  agentRow(t, a, compact) {
    const click = () => run("pane.focus", { pane: a.pane });
    if (compact) {
      return h_flex().id(`ag-${a.address}`).h(26).flex_none().items_center().justify_center().rounded(6)
        .bg(a.focused ? t.selected : t.chrome).hover((s) => s.bg(a.focused ? t.selected : t.hover)).cursor_pointer()
        .on_click(click)
        .child(this.agentStatus(t, a));
    }
    const pic = programIcon(a.program, 14, t.foreground);
    const name = a.space_name || a.tab_name || a.address;
    const title = clean(a.title);
    const more = title && title !== name && title !== a.program?.name ? title : null;
    const quiet = a.status === "idle" && !a.focused;
    return h_flex().id(`ag-${a.address}`).px(8).h(30).flex_none().gap(8).items_center().rounded(7)
      .bg(a.focused ? t.selected : t.chrome).hover((s) => s.bg(a.focused ? t.selected : t.hover)).cursor_pointer()
      .on_click(click)
      .child(h_flex().w(14).flex_none().items_center().justify_center().when(Boolean(pic), (el) => el.child(pic)))
      .child(h_flex().flex_1().min_w(0).gap(5).items_center().text_size(12)
        .child(div().min_w(0).max_w(more ? 110 : 220).truncate().text_color(quiet ? t.muted : t.foreground).child(name))
        .when(Boolean(more), (el) => el.child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(`· ${more}`))))
      .child(this.sessionMark(t, a, `ag-ses-${a.address}`));
  }

  /** 줄 오른쪽의 세션 표시. 마우스를 올리면 뜻을 알려 준다 (표시 모양은 Herdr의 Agents 칸과 같다) */
  sessionMark(t, a, id) {
    const what = { working: "Session working", blocked: "Session needs input", done: "Session idle (waiting for your next message)", idle: "Session idle (waiting for your next message)" }[a.status] ?? "Session open";
    return h_flex().id(id).flex_none().items_center().tooltip(`${what} · Click to go to its terminal`).child(this.agentStatus(t, a));
  }

  /** 세션 상태 표시 (Herdr의 Agents 칸과 같은 모양): 일하는 중은 도는 원, 입력을 기다리면 !, 쉬는 중은 빈 원 */
  agentStatus(t, a) {
    if (a.status === "working") return svg("mods/workspace-chrome/spinner.svg").size(12).mx(1).flex_none().text_color(t.working).spin(900);
    if (a.status === "blocked") {
      // 입력을 기다리는 세션은 응답 대기와 같은 색
      const ask = this.colors(t).waiting;
      return div().size(14).flex_none().rounded(4).bg(tint(ask, 0.15)).text_size(10.5).font_bold().text_color(ask)
        .flex().items_center().justify_center().child("!");
    }
    if (a.status === "idle") return div().size(7).mx(3).flex_none().rounded(4).border(1.5).border_color(t.idle ?? t.dim);
    return div().size(7).mx(3).flex_none().rounded(4).bg(a.status === "done" ? t.done ?? t.dim : t.dim);
  }

  /**
   * 그래프 칸 위쪽의 한 줄 안내.
   *   터미널 아래에 따로 연 칸(full)인데 화면에 muwi 칸이 없으면: 사이드바와 터미널 아래에 고정하자고 (muwi config layout off면 묻지 않는다)
   *   muwi layout으로 만든 화면인데 Herdr가 업데이트됐으면: 새 모양에 맞추자고
   */
  banner(t, variant) {
    if (!this.data) return null;
    let text = null, act = null, later = null, more = null;
    // 화면에 대한 안내(Herdr 업데이트, 칸 배치)가 먼저다. 화면이 어긋나는 문제라서. 닫으면 muwi 새 판 안내가 뜬다
    const tree = checking() || this.bannerClosed ? null : shownLayout();
    const has = tree ? anyNode(tree, (n) => n?.content?.mod === "muwi") : true;
    if (checking() || this.bannerClosed) {
      // 견본과 닫은 뒤에는 화면 안내를 보지 않는다
    } else if (!has && variant === "full" && this.data.suggest) {
      const at = { top: "above the terminal", right: "to the right of the terminal" }[this.data.graphAt] ?? "below the terminal";
      text = `You can put the task list above the Agents panel in the sidebar and keep the graph ${at}. Your current layout is kept.`;
      act = { label: "Switch layout", run: (cx) => this.applyLayout(cx, true) };
      later = { label: "Don't ask again", run: (cx) => this.stopAsking(cx) };
    } else if (has && /^muwi(-\d+)?$/.test(String(shared("layout") ?? ""))) {
      // muwi layout으로 만든 화면이다. 다시 맞출 일이 있는지 본다
      const was = tree?.cloned_from?.version;
      const now = updates()?.app?.version;
      const later0 = { label: "Later", run: (cx) => { this.bannerClosed = true; cx.notify(); } };
      // 옛 판의 배치라 맞추면 사이드바도 바뀐다 (Agents 칸이 돌아온다)
      const oldSide = this.data.oldPlace === shared("layout");
      if (SHIPPED.includes(tree?.cloned_from?.name) && was && now && was !== now) {
        text = `Herdr was updated (${was} → ${now}). You can update the muwi layout to match.${oldSide ? " The sidebar gets Herdr's Agents panel back, and the muwi panel above it shows tasks only." : ""}`;
        act = { label: "Update layout", run: (cx) => this.applyLayout(cx, false) };
        later = later0;
      } else if (anyNode(tree, (n) => n?.id === "muwi-graph") && !anyNode(tree, (n) => n?.id === "muwi-split")) {
        // 옛 배치: 그래프 칸 높이를 바꿀 수 없다
        text = "The muwi layout has improved. Update it to resize the graph by dragging the border between the terminal and the graph.";
        act = { label: "Update layout", run: (cx) => this.applyLayout(cx, false) };
        later = later0;
      } else if (oldSide && anyNode(tree, (n) => n?.content?.mod === "muwi" && n?.content?.props?.variant === "list" && n?.content?.props?.sessions !== false)) {
        // 옛 배치: 작업 목록이 Agents 칸 자리를 차지하고 세션까지 보여 준다
        text = "The muwi layout has changed. Update it to get Herdr's Agents panel back; the muwi panel above it shows tasks only.";
        act = { label: "Update layout", run: (cx) => this.applyLayout(cx, false) };
        later = later0;
      }
    }
    // muwi 새 판: [업데이트]는 새 탭에서 muwi update를 돌린다 (진행과 오류가 보이게). [나중에]는 그 판만 다시 알리지 않는다
    const update = this.data.update;
    if (!text && update?.latest && !this.updateClosed && laterVersion() !== update.latest) {
      text = `muwi ${update.latest} is out (you have ${update.current}). Updating also brings hooks, the graph pane, and connectors up to date.`;
      act = { label: "Update", run: () => { const [program, args] = muwiArgv(["update"]); this.openTerminal("muwi-update", [program, ...args], null, "muwi update"); } };
      more = update.url ? { label: "What's new", run: (cx) => cx.open_url(update.url) } : null;
      later = { label: "Later", run: (cx) => { setLaterVersion(update.latest); this.updateClosed = true; cx.notify(); } };
    }
    if (!text) return null;
    const button = (id, b, primary) => h_flex().id(id).h(24).px(10).flex_none().items_center().rounded(6)
      .bg(primary ? t.accent : t.raised).border_1().border_color(primary ? t.accent : t.border)
      .text_size(11).font_medium().text_color(primary ? t.background : t.muted).cursor_pointer()
      .when(!primary, (el) => el.hover((s) => s.bg(t.hover).text_color(t.foreground)))
      .on_click((_e, cx) => b.run(cx))
      .child(b.label);
    return h_flex().flex_none().px(14).py(7).gap(10).items_center().bg(t.surface).border_b(1).border_color(t.border)
      .child(div().flex_1().min_w(0).text_size(11.5).text_color(this.bannerNote && !this.applying ? t.blocked : t.foreground).child(this.bannerNote ?? text))
      .when(!this.applying, (el) => el.child(button("banner-act", act, true))
        .when(Boolean(more), (el2) => el2.child(button("banner-more", more, false)))
        .child(button("banner-later", later, false)));
  }

  /** muwi layout을 실행한다. 터미널 아래에 따로 연 칸이면 바꾼 뒤 그 칸을 닫는다 (같은 그래프가 두 번 보이지 않게) */
  applyLayout(cx, closeMe) {
    if (this.applying) return;
    this.applying = true;
    this.bannerNote = "Updating layout…";
    const me = closeMe ? panes().find((p) => p.mod === "muwi" && p.focused)?.pane ?? null : null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const r = await runMuwi(["layout"], { timeout: 60000 });
        if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim() || `muwi layout exited with code ${r.code}`);
        this.applying = false;
        this.bannerNote = null;
        this.bannerClosed = true;
        cx.notify();
        if (me) run("pane.close", { pane: me });
      } catch (e) {
        this.applying = false;
        this.bannerNote = `Couldn't update the layout: ${String(e?.message ?? e)}`;
        cx.notify();
      }
    });
  }

  /** 다시 묻지 않는다 (muwi config layout off) */
  stopAsking(cx) {
    this.bannerClosed = true;
    if (this.data) this.data.suggest = false;
    cx.notify();
    cx.spawn(async () => {
      try {
        await runMuwi(["config", "layout", "off"], { timeout: 20000 });
      } catch {
        // 적지 못해도 이 칸에서는 다시 묻지 않는다
      }
    });
  }

  /** 좁을 때는 목록 대신 한 줄로 */
  chips(t, works, selected, links) {
    const c = this.colors(t);
    return h_flex().id("chips").flex_none().h(34).px(10).gap(6).items_center().overflow_x_hidden().border_b(1).border_color(t.border)
      .children([...works.filter((w) => !w.past && !w.archived), ...works.filter((w) => w.past)].slice(0, 8).map((w) => {
        const on = w.work === selected;
        return h_flex().id(`chip-${w.work}`).h(22).px(8).gap(5).flex_none().items_center().rounded(11)
          .bg(on ? t.selected : t.surface).border_1().border_color(on ? t.accent : t.border).cursor_pointer()
          .hover((s) => s.bg(t.hover))
          // 목록의 줄과 같다: 그 작업에 붙어 있는 세션이 있으면 그 터미널로 같이 간다
          .on_click((_e, cx) => this.openWork(w, cx))
          .child(div().size(7).rounded_full().bg(c[w.state] ?? t.muted))
          .child(div().text_size(11).text_color(on ? t.foreground : t.muted).child(w.work));
      }));
  }

  /** 노드를 맡은 세션의 지금 상태 (Herdr가 아는 것). 터미널을 모르면 null */
  /** 이 노드를 하는 세션의 Herdr 터미널 주소. 맡긴 세션이 아직 뜨는 중이면 띄운 터미널 */
  terminalOf(view, n) {
    return (n.session ? view.sessions?.[n.session]?.terminal : null) ?? (n.status === "todo" ? n.spawn?.terminal : null) ?? null;
  }

  /**
   * 카드 오른쪽 위의 표시: 누가 하는가. 대화가 직접 하면 비워 둔다.
   * planned: 아직 시작 전이고 계획에 그렇게 적혀 있다 (흐리게 그린다)
   */
  tagOf(n) {
    if (n.who) {
      if (n.who.kind === "session") return { text: "Session", planned: false };
      const subs = n.who.agents.length;
      if (n.who.kind === "subagent") return { text: subs > 1 ? `Sub ×${subs}` : "Sub", planned: false };
      // 세션이 직접 했고, 그동안 뜬 서브에이전트가 도왔다
      if (subs > 0) return { text: subs > 1 ? `+Sub ×${subs}` : "+Sub", planned: false };
      return null;
    }
    if (n.status !== "todo") return null;
    if (n.spawn || n.run === "session") return { text: "Session", planned: true };
    if (n.run === "subagent") return { text: "Sub", planned: true };
    return null;
  }

  agentOf(view, n) {
    const terminal = this.terminalOf(view, n);
    if (!terminal) return null;
    return agents().find((a) => a.address === terminal) ?? null;
  }

  statusIcon(t, n, color, size, quiet = null) {
    const circle = () => div().size(size).flex_none().rounded_full().flex().items_center().justify_center();
    // 하던 세션이 닫혔거나 다른 작업으로 갔다: 돌지 않는 빈 원으로. 끝난 것도 하는 중도 아니다
    if (n.closed || n.moved) return circle().border(1.5).border_color(t.muted).text_size(size * 0.62).font_semibold().text_color(t.muted).child("–");
    // 하던 세션이 일을 멈췄다: 돌지 않는다. 입력을 기다리면 응답 대기와 같은 "!", 멈췄으면 멈춤 표시(막대 둘)
    if (n.status === "doing" && quiet === "asking") return circle().bg(color).text_size(size * 0.62).font_semibold().text_color(t.background).child("!");
    if (n.status === "doing" && quiet) {
      const bar = () => div().w(size * 0.13).h(size * 0.4).rounded(1).bg(color);
      return circle().border(1.5).border_color(color).gap(size * 0.13).child(bar()).child(bar());
    }
    if (n.status === "doing") {
      return div().size(size).flex_none().relative()
        .child(div().absolute().left(0).top(0).size(size).rounded_full().border(2).border_color(tint(color, 0.28)))
        .child(svg("mods/muwi/arc.svg").absolute().left(0).top(0).size(size).text_color(color).spin(900));
    }
    if (n.status === "waiting") return circle().bg(color).text_size(size * 0.62).font_semibold().text_color(t.background).child("!");
    if (n.status === "blocked") return circle().bg(color).text_size(size * 0.62).font_semibold().text_color(t.background).child("×");
    if (n.status === "done") return circle().bg(color).text_size(size * 0.62).font_semibold().text_color(t.background).child("✓");
    return circle().border(1.5).border_color(t.input);
  }

  /** 카드 둘째 줄: 상태에 따라 가장 궁금한 것 하나 */
  metaOf(view, n, now) {
    const stopped = this.nodeQuiet(view, n);
    const ms = stopped ? this.spentQuiet(n.spentMs, this.terminalOf(view, n)) : this.spent(n.spentMs, n.status === "doing" && !n.closed && !n.moved, now);
    const times = n.spentMs > 0 ? dur(ms) : null;
    if (n.closed) return ["Session closed", times, n.status !== "doing" ? n.note : null].filter(Boolean).join(" · ");
    if (n.moved) return ["Moved to another task", times].filter(Boolean).join(" · ");
    if (n.status === "waiting" || n.status === "blocked") return n.note ?? STATUS_NAME[n.status];
    if (n.status === "doing") {
      // 입력을 기다리면(권한 확인 등) 그것이 먼저다. 백그라운드 기다림이어도 사람이 필요하다
      return [n.who?.kind === "subagent" ? RUN_NAME.subagent : null, times, stopped === "asking" ? QUIET_NAME.asking : n.bg ? bgText(n.bg, now) : stopped ? QUIET_NAME[stopped] : null].filter(Boolean).join(" · ") || STATUS_NAME.doing;
    }
    if (n.status === "done") return [times, n.note].filter(Boolean).join(" · ");
    // 시작했다가 앞에 먼저 할 노드가 끼어들어 잠시 멈췄다
    if (n.paused) return ["Paused", times].filter(Boolean).join(" · ");
    if (n.spawn) {
      // 맡긴 세션이 일을 시작하기 전에 터미널이 닫혔다. 더 기다려도 뜨지 않는다
      if (!this.alive(n.spawn.terminal)) return "Assigned session closed";
      // 폴더 신뢰 확인이나 권한 확인에서 멈춰 있으면 그렇게 보여 준다. 사람이 그 칸에서 답해야 한다
      const agent = this.agentOf(view, n);
      return agent?.status === "blocked" ? AGENT_NAME.blocked : "New session starting";
    }
    return "";
  }

  /**
   * 새 결과를 그 작업의 터미널에서 봤으면 본 것으로 적는다 (seen.js의 seenWorks): Herdr 창이 앞에 있고 보이며,
   * 키보드가 있는 터미널(terminal.show로 바꿔 보여 주는 중이면 보이는 터미널)의 지금 세션이 그 작업을 한 대화다.
   * 한 터미널에서 지켜보는 동안 작업이 끝나면 새 결과에 머물지 않고 곧바로 "끝"으로 간다. 다른 창에 가 있는 동안 끝났으면
   * Herdr 창으로 돌아와 그 터미널에 있을 때 적는다. 그래프 칸이 무엇을 보여 주는지와 상관없다 (목록 칸도 한다).
   * 1초마다 모든 칸에서 도므로 새 결과가 없거나 그 터미널의 세션을 모르면 바로 끝낸다
   */
  seenHere(cx) {
    if (checking() || !this.data) return;
    const works = this.data.works ?? [];
    if (!works.some((w) => w.unread && !w.archived)) return;
    const win = appWindow();
    const f = focused();
    const terminal = f?.shown ?? f?.terminal ?? null;
    const owner = terminal ? this.ownerOf(terminal) : null;
    if (!owner) return;
    const front = Boolean(win?.active) && win?.visible !== false;
    const agent = agents().some((a) => a.address === terminal);
    for (const work of seenWorks({ works, front, terminal, owner, agent })) this.markViewed(work, cx);
  }

  /** 새 결과를 본 것으로 적는다. 적고 나면 다시 읽어 목록에서 "끝"으로 내린다 */
  markViewed(work, cx) {
    if (this.viewing.has(work)) return;
    // 다른 칸이 방금 이 작업을 적기 시작했으면 그 칸에 맡긴다 (같은 기록을 두 번 남기지 않게. 작업마다 따로 맡는다)
    const claim = claimSeen(shared(SEEN), work, Date.now());
    if (!claim.ok) return;
    setShared(SEEN, claim.claims);
    this.viewing.add(work);
    cx.spawn(async (cx) => {
      const r = await runMuwi(["viewed", "--work", work], { timeout: 10000 }).catch(() => null);
      if (r?.code !== 0) return; // 못 적었으면(옛 muwi 명령 등) 다시 시도하지 않는다
      this.viewing.delete(work);
      this.stale = true;
      cx.notify();
    });
  }

  centerOn(view, lane) {
    const s = laneSize(lane);
    const L = view.layout;
    if (!s || !L.width) return;
    // 그래프가 칸에 다 들어오면 가운데에. 터미널 아래처럼 낮은 칸은 글자가 읽히는 만큼(0.7배)까지 줄여서 담는다
    const floor = this.variant() === "graph" ? 0.7 : 0.9;
    const fit = Math.min(1, s.width / L.width, s.height / L.height);
    if (fit >= floor) {
      lane.zoom = fit;
      lane.pan = { x: (s.width - L.width * fit) / 2, y: Math.max(0, (s.height - L.height * fit) / 2) };
      return;
    }
    // 다 담기지 않으면 높이를 읽히는 만큼만 줄이고, 볼 노드를 가운데에 둔다
    const z = Math.max(floor, Math.min(1, s.height / L.height));
    lane.zoom = z;
    const ids = this.focusIds(view);
    const boxes = L.nodes.filter((p) => ids.includes(p.id));
    if (!boxes.length) return;
    const x1 = Math.min(...boxes.map((p) => p.x)), x2 = Math.max(...boxes.map((p) => p.x + p.w));
    const y1 = Math.min(...boxes.map((p) => p.y)), y2 = Math.max(...boxes.map((p) => p.y + p.h));
    const clamp = (v, size, full) => (full <= size ? (size - full) / 2 : Math.min(0, Math.max(size - full, v)));
    lane.pan = {
      x: clamp(s.width / 2 - ((x1 + x2) / 2) * z, s.width, L.width * z),
      y: clamp(s.height / 2 - ((y1 + y2) / 2) * z, s.height, L.height * z),
    };
  }

  /**
   * 그래프가 칸에 다 담기지 않을 때 보여 줄 노드:
   * 지금 일어나는 노드 → (시작 전이면) 처음 노드 → (다 끝났으면) 흐름의 끝 노드 → 다음에 할 노드
   */
  focusIds(view) {
    const live = view.nodes.filter((n) => n.status === "doing" || n.status === "waiting" || n.status === "blocked").map((n) => n.id);
    if (live.length) return live;
    const done = new Set(view.nodes.filter((n) => n.status === "done").map((n) => n.id));
    if (done.size === 0) return view.nodes.filter((n) => !(n.after ?? []).length).map((n) => n.id);
    if (done.size === view.nodes.length) {
      const before = new Set(view.nodes.flatMap((n) => n.after ?? []));
      return view.nodes.filter((n) => !before.has(n.id)).map((n) => n.id);
    }
    // 하는 노드가 없다: 앞 노드가 다 끝났는데 아직 시작하지 않은 노드
    const next = view.nodes.filter((n) => n.status === "todo" && (n.after ?? []).every((a) => done.has(a))).map((n) => n.id);
    return next.length ? next : view.nodes.map((n) => n.id);
  }

  fit(view, lane) {
    const s = laneSize(lane);
    const L = view.layout;
    if (!s || !L.width) return;
    lane.zoom = Math.max(0.3, Math.min(1.2, s.width / L.width, s.height / L.height));
    lane.pan = { x: (s.width - L.width * lane.zoom) / 2, y: Math.max(0, (s.height - L.height * lane.zoom) / 2) };
  }

  zoomBy(f, point, L, lane) {
    const next = Math.max(0.3, Math.min(1.6, lane.zoom * f));
    const wx = (point.x - lane.pan.x) / lane.zoom, wy = (point.y - lane.pan.y) / lane.zoom;
    lane.zoom = next;
    lane.pan = { x: point.x - wx * next, y: point.y - wy * next };
    this.clampPan(L, lane);
  }

  /**
   * 그래프가 칸 밖으로 밀려나지 않게, 옮길 수 있는 범위를 그래프 크기로 막는다.
   * 그래프가 칸보다 작은 쪽은 칸 안에서 옮기고 가장자리에 닿으면 멈춘다(끌면 움직인다).
   * 큰 쪽은 그래프 끝이 칸 끝에 닿을 때까지만 옮긴다. 처음 보여 줄 때 가운데에 두는 것은 centerOn이 한다
   */
  clampPan(L, lane) {
    const s = laneSize(lane);
    if (!s || !L?.width) return;
    const z = lane.zoom;
    const edge = 12;
    // a: 그래프 왼쪽(위쪽) 끝이 칸 가장자리에 닿는 곳, b: 오른쪽(아래쪽) 끝이 닿는 곳. 작은 그래프는 a < b, 큰 그래프는 b < a
    const axis = (v, size, full) => {
      const a = edge, b = size - full - edge;
      return Math.min(Math.max(a, b), Math.max(Math.min(a, b), v));
    };
    lane.pan = { x: axis(lane.pan.x, s.width, L.width * z), y: axis(lane.pan.y, s.height, L.height * z) };
  }

  /** 큰 그래프 하나: 그래프와, 그 아래에 접었다 펴는 타임라인 (그래프마다 따로 연다) */
  canvas(t, view, now, withControls = true) {
    const open = this.timelineOpen.has(view.work);
    const count = view.timeline?.segments?.length ?? 0;
    const lane = this.laneOf(view.work);
    const dragging = this.tlResizing?.work === view.work;
    const edge = open && count > 0;
    return v_flex().id(`canvas-area-${view.work}`).flex_1().min_w(0).min_h(0)
      .on_size_change((px, cx) => this.areaResized(lane, px, cx))
      .child(this.graph(t, view, now, withControls))
      // 펼친 타임라인의 위쪽 경계: 끌어서 높이를 바꾸고, 두 번 누르면 저절로(줄 수만큼) 돌아간다
      // 그래프 쪽에만 걸친다 (머리줄에 걸치면 그 아래 절반을 누른 것이 타임라인 접기가 된다).
      // 보이는 경계선도 이 요소가 그린다 (머리줄의 윗선이면 그 선을 누른 것이 접기가 된다)
      .when(edge, (el) => el.child(div().id(`timeline-edge-${view.work}`).flex_none().h(6).mt(-6).border_b(1).border_color(t.border).cursor_row_resize()
        .when(dragging, (e2) => e2.bg(t.accent))
        .when(!dragging, (e2) => e2.hover((st) => st.bg(t.border)))
        .tooltip("Drag to resize the timeline. Double-click to fit it to its rows.")
        .on_mouse_down("left", (e, cx) => {
          cx.stop_propagation();
          const area = lane?.areaPx ? unzoom(lane.areaPx) : null;
          const max = area ? Math.max(TL_MIN_H, area.height - TIMELINE_HEAD - TL_GRAPH_MIN) : 600;
          this.tlResizing = { work: view.work, y: e.position.y, h: this.tlShown.get(view.work) ?? TL_MIN_H, max, moved: false };
          cx.notify();
        })
        .on_click((e, cx) => {
          // 끌어서 높이를 바꾼 누르기는 두 번 누르기로 세지 않는다 (놓기를 먼저 받든 누르기를 먼저 받든)
          const moved = Boolean(this.tlResizing?.moved || this.tlMoved);
          this.tlMoved = false;
          if (moved || (e?.click_count ?? 1) < 2) return;
          this.tlResizing = null;
          this.timelineH = null;
          this.tlChangedAt = Date.now();
          try {
            localStorage.removeItem("timelineH");
          } catch {
            // 기억을 지우지 못해도 이번에는 저절로 그린다
          }
          cx.notify();
        })))
      .child(h_flex().id(`timeline-head-${view.work}`).flex_none().h(TIMELINE_HEAD).px(10).gap(6).items_center().when(!edge, (el) => el.border_t(1).border_color(t.border)).bg(t.surface)
        .cursor_pointer().hover((st) => st.bg(t.hover))
        .on_click((_e, cx) => {
          if (open) this.timelineOpen.delete(view.work);
          else this.timelineOpen.add(view.work);
          cx.notify();
        })
        .child(div().text_size(10.5).text_color(t.muted).child(open ? "▾ Timeline" : "▸ Timeline"))
        .when(!open, (el) => el.child(div().text_size(10).text_color(t.dim).child(count ? `${count} event${count === 1 ? "" : "s"} recorded` : "Nothing has happened yet"))))
      .when(open, (el) => el.child(this.timeline(t, view, now, lane)));
  }

  /**
   * 큰 그래프 자리(그래프와 타임라인)의 크기가 바뀌었다. 배치에 넘기는 크기는 타임라인을 접었을 때의 그래프 크기(자리에서 머리줄을 뺀 것)로 잰다.
   * 타임라인을 펼쳤는지와 관계없이 같은 크기가 나오므로 나눠 그린 그래프들이 서로 다른 크기로 번갈아 덮어쓰지 않고, 칸 크기를 바꾸면 펼친 채로도 다시 배치한다
   */
  areaResized(lane, px, cx) {
    const differs = (a, b) => !a || Math.abs(a.width - b.width) > 1 || Math.abs(a.height - b.height) > 1;
    const fit = { width: px.width, height: Math.max(0, px.height - TIMELINE_HEAD * uiZoom()) };
    // 이 자리의 크기가 그대로여도 배치에 넘긴 크기와 다르면 맞춘다 (나눠 그리다 그래프 하나로 돌아왔을 때)
    const refit = differs(this.fitPx, fit);
    if (!differs(lane.areaPx, px) && !refit) return;
    lane.areaPx = { width: px.width, height: px.height };
    if (refit) {
      // 배치에 넘기는 크기: 그래프 하나를 그리는 곳 (나눠 그린 큰 그래프는 크기가 같다)
      this.fitPx = fit;
      // 칸이 가로로 길다가 세로로 길어졌으면(또는 반대) 흐름 방향을 바꿔 다시 읽는다
      if (this.loadedDown !== null && this.wantsDown() !== this.loadedDown) this.stale = true;
      // 칸 크기를 모른 채 읽었거나 크기가 크게 바뀌었으면, 그 크기에 맞춰 다시 배치한다 (긴 그래프를 접는 줄 수가 달라진다)
      const f = this.loadedFit, s = this.canvasSize;
      if (this.data?.selected && (!f || Math.abs(s.width - f.w) > f.w * 0.15 || Math.abs(s.height - f.h) > f.h * 0.15)) this.stale = true;
    }
    cx.notify();
  }

  /**
   * 타임라인: 시간 축, 계획이 바뀐 때(◆), 일한 쪽마다 한 줄의 막대 (timeline.js). 한 줄에서 겹치는 막대는 층을 나눠 쌓는다.
   * ◆에 마우스를 올린 동안만 그때를 지나는 세로선을 모든 줄에 긋는다. 늘 그으면 쉬고 있는 줄에도 무언가 한 것처럼 보인다.
   * 저절로는 큰 그래프 자리의 40%(넘어도 220)까지만 높아지고, 위쪽 경계를 끌면 그 높이로 그린다 (this.timelineH).
   * 넘치는 줄은 안에서 세로로 넘긴다. 시간 축과 계획 바뀜 줄은 위에 그대로 둔다.
   * 막대를 누르면 그 노드를 고른다 (카드를 누른 것과 같다). 고른 노드의 막대는 진하게 그린다
   */
  timeline(t, view, now, lane) {
    const c = this.colors(t);
    // 시간 축의 너비: 큰 그래프 자리에서 좌우 여백, 줄 이름, 그 사이를 뺀 것. 겹치는 ◆를 합치고 막대를 놓는 데 쓴다
    const area = lane?.areaPx ? unzoom(lane.areaPx) : null;
    const T = timelineLayout(view.timeline, now, area ? area.width - 2 * TL_PAD - TL_LABEL - TL_GAP : null);
    if (!T) return div().flex_none().bg(t.surface).px(TL_PAD).pb(10).text_size(11).text_color(t.dim).child("Nothing has happened yet");
    // 마우스를 올린 ◆: 다시 그리며 그 표시가 사라졌거나 이 타임라인을 바로 앞에 그리지 않았으면 놓는다 (keepHover)
    const hovered = keepHover(this.markHover, { work: view.work, frame: this.frame, groups: T.marks });
    if (this.markHover?.work === view.work) {
      if (hovered) this.markHover.frame = this.frame;
      else this.markHover = null;
    }
    const guides = () => (hovered?.items ?? []).map((m) => div().absolute().top(0).bottom(0).left(m.left).w(1).bg(tint(t.accent, 0.6)));
    const bar = (x) => {
      // 빠진 노드와 다른 쪽에 넘긴 구간은 흐리게 (지금 하는 일이 아니다)
      const faint = x.gone || Boolean(x.handed);
      const color = faint ? t.muted : c[x.tone];
      const picked = !x.gone && this.node === x.node && view.work === this.mainWork;
      const range = `${clock(x.start)} ~ ${x.end ? clock(x.end) : "now"} · ${dur(x.to - x.from)}`;
      const cut = x.cut === "closed" ? "Session closed" : x.cut === "moved" ? "Moved to another task" : null;
      const tip = [
        x.label, range, cut, x.result ? `Result: ${x.result}` : null, x.why ? `Why: ${x.why}` : null, x.instant ? "Start and end were recorded at once" : null,
      ].filter(Boolean).join("\n");
      // 짧은 막대는 글 없이, 가장 작은 너비(MIN_BAR)는 지켜 그린다 (얇은 선으로 그리면 막대로 보이지 않는다)
      const fill = faint ? 0.12 : picked ? 0.45 : 0.24;
      return div().id(`timeline-bar-${view.work}-${x.i}`).absolute().top(4 + x.row * STEP).h(24).left(x.left).w(x.width).min_w(MIN_BAR).rounded(x.small ? 3 : 4).overflow_hidden()
        .bg(tint(color, fill)).border(picked ? 1.5 : 1).border_color(tint(color, faint && !picked ? 0.4 : picked ? 1 : 0.75))
        .px(x.small ? 0 : 5).flex().items_center().cursor_pointer()
        .tooltip(tip)
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => {
          this.pick(view.work);
          if (!x.gone) {
            this.node = x.node;
            this.tab = "node";
            this.drawer = true;
          }
          cx.notify();
        })
        .when(!x.small, (el) => el.child(div().truncate().text_size(10.5).text_color(faint ? t.muted : t.foreground).child(x.label)));
    };
    // 겹치는 막대가 있는 줄은 층 수만큼 높다. 줄 이름은 첫 층에 둔다
    const row = (l) => h_flex().flex_none().h(l.height).items_start().gap(TL_GAP)
      .child(h_flex().w(TL_LABEL).h(32).flex_none().items_center().text_size(10.5).text_color(t.muted).child(l.name))
      .child(div().relative().flex_1().min_w(0).h(l.height).children([...guides(), ...l.bars.filter((x) => !x.small).map(bar), ...l.bars.filter((x) => x.small).map(bar)]));
    const plan = h_flex().h(22).items_center().gap(TL_GAP)
      .child(div().w(TL_LABEL).flex_none().text_size(10).text_color(t.dim).child("Plan"))
      .child(div().id(`timeline-plan-${view.work}`).relative().flex_1().min_w(0).h(22)
        // 마우스 밑의 ◆는 이 줄이 정한다: 줄에서 마우스가 움직이면 그 밑의 ◆를, 줄을 떠나면 놓는다.
        // ◆마다 따로 들으면 ◆가 다시 그려지거나(합쳐지거나 자리가 바뀜) 붙어 있을 때 떠났다는 알림이 빠지거나 엇갈린다
        .on_mouse_move((e, cx) => {
          const g = e.bounds ? markUnder(T.marks, e.position, e.bounds, T.track, uiZoom()) : null;
          const at = g ? g.items[0].at : null;
          const mine = this.markHover?.work === view.work ? this.markHover.at : null;
          if (at === mine) return;
          this.markHover = g ? { work: view.work, at, frame: this.frame } : null;
          cx.notify();
        })
        .on_hover((on, cx) => {
          if (on || this.markHover?.work !== view.work) return;
          this.markHover = null;
          cx.notify();
        })
        // 줄이 마우스 밑에서 옮겨 가면(키보드로 터미널을 옮겨 그래프 자리가 바뀜) 줄은 떠났다는 알림을 받지 못한다.
        // ◆에 올린 동안은 창 어디서든 마우스가 움직일 때 이 줄 밖이면 놓는다
        .when(Boolean(hovered), (el) => el.on_window_mouse_move((e, cx) => {
          if (this.markHover?.work !== view.work || !e.bounds || inBox(e.position, e.bounds)) return;
          this.markHover = null;
          cx.notify();
        }))
        .children(T.marks.map((g) => {
        // 가까워서 하나로 합친 표시는 바뀐 일을 시간 순서로 모두 보여 준다
        const tip = g.items.map((m) => [
          `Plan changed · ${m.by === "human" ? "Human" : "AI"} · ${clock(m.at)}`,
          `Reason: ${m.why ?? "none"}`,
          m.added.length ? `Added: ${m.added.join(", ")}` : null,
          m.removed.length ? `Removed: ${m.removed.join(", ")}` : null,
          m.changed.length ? `Changed: ${m.changed.join(", ")}` : null,
        ].filter(Boolean).join("\n")).join("\n\n");
        const first = g.items[0].at;
        // 너비는 합칠 때 어림한 너비 그대로 (그래야 옆 표시와 겹치지 않는다)
        return div().id(`timeline-mark-${view.work}-${Date.parse(first)}`).absolute().top(2).left(g.left).w(markWidth(g.items)).h(18).flex().items_center().justify_center().rounded(4)
          .bg(tint(t.accent, hovered === g ? 0.3 : 0.14)).border(1).border_color(tint(t.accent, 0.5)).text_size(10).text_color(t.accent)
          .tooltip(tip)
          .child(g.text);
      })));
    // 오른쪽 끝: 이어지는 구간이 있으면 지금, 없으면 마지막 기록의 시각
    const axis = h_flex().h(18).items_center().gap(TL_GAP)
      .child(div().w(TL_LABEL).flex_none().text_size(10).text_color(t.dim).child(dur(T.span)))
      .child(div().relative().flex_1().min_w(0).h(18).children([
        ...T.ticks.map((k) => div().absolute().top(2).left(k.left).text_size(9.5).text_color(t.dim).child(clock(new Date(k.at).toISOString()))),
        div().absolute().top(2).right(0).text_size(9.5).text_color(t.dim).child(T.end.open ? "now" : clock(new Date(T.end.at).toISOString())),
      ]));
    // 펼친 타임라인의 높이: 위아래 여백과 시간 축·계획 바뀜 줄(TL_BODY)을 뺀 만큼 일한 쪽 줄들을 보이고 나머지는 넘긴다.
    // 사람이 경계를 끌어 정했으면 그 높이 그대로 (줄이 적으면 아래가 빈다. 그래프에 TL_GRAPH_MIN은 남긴다),
    // 아니면 줄 수만큼 큰 그래프 자리의 40%(넘어도 220)까지
    const content = T.lanes.reduce((sum, l) => sum + l.height, 0) + 2 * Math.max(0, T.lanes.length - 1);
    let rowsH;
    if (this.timelineH !== null) {
      const max = area ? Math.max(TL_MIN_H, area.height - TIMELINE_HEAD - TL_GRAPH_MIN) : this.timelineH;
      rowsH = Math.max(32, Math.min(this.timelineH, max) - TL_BODY);
    } else {
      const cap = Math.min(TIMELINE_MAX, area ? area.height * TIMELINE_SHARE : TIMELINE_MAX);
      rowsH = Math.min(content, Math.max(32, cap - TL_BODY));
    }
    this.tlShown.set(view.work, rowsH + TL_BODY);
    return v_flex().flex_none().min_w(0).bg(t.surface).pt(2).px(TL_PAD).pb(10).gap(2)
      .child(axis).child(plan)
      .child(v_flex().id(`timeline-rows-${view.work}`).flex_none().h(rowsH).min_w(0).gap(2)
        .when(content > rowsH, (el) => el.overflow_y_scrollbar())
        .children(T.lanes.map(row)));
  }

  graph(t, view, now, withControls = true) {
    const lane = this.laneOf(view.work);
    // 그래프 하나일 때 처음 그리는 작업은 같은 자리에서 잰 크기로 바로 맞춘다 (다음 프레임까지 왼쪽 위에 붙어 나오지 않게)
    const size = laneSize(lane) ?? (this.lanesOn ? null : this.canvasSize);
    const L = view.layout;
    const c = this.colors(t);
    // 카드는 노드 하나에 하나 (계획 그대로)
    const byId = Object.fromEntries(view.nodes.map((n) => [n.id, n]));

    // 작업이 바뀌거나, 지금 일어나는 곳이 바뀌거나, 계획의 모양이 바뀌면 다시 맞춘다
    const live = view.nodes.filter((n) => n.status === "doing" || n.status === "waiting" || n.status === "blocked").map((n) => n.id).join(",");
    // Herdr 배율을 바꿔도 다시 맞춘다 (칸 크기를 재는 단위가 바뀐다)
    const focus = `${view.work}|${live}|${L.width}x${L.height}|${L.nodes.length}|${uiZoom()}`;
    if (size && lane.focusKey !== focus) {
      lane.focusKey = focus;
      this.centerOn(view, lane);
    }
    const z = lane.zoom;
    const X = (x) => lane.pan.x + x * z, Y = (y) => lane.pan.y + y * z;
    const cw = size?.width ?? 900, ch = size?.height ?? 300;

    // 선: 끝난 노드에서 나가는 선은 진하게, 나머지는 옅게. 끝에 화살촉.
    // 앞 노드가 끝나기 전에 시작한 노드로, 아직 끝나지 않은 앞 노드에서 들어오는 선은 점선 (앞 노드를 기다리지 않았다)
    const paths = [], dots = [];
    for (const e of L.edges) {
      const passed = byId[e.from]?.status === "done";
      const skipped = skippedEdge(e, byId);
      const color = passed ? tint(c.done, 0.8) : t.input;
      const pts = e.points.map(([x, y]) => [X(x), Y(y)]);
      const [ex, ey] = pts[pts.length - 1], [qx, qy] = pts[pts.length - 2];
      const len = Math.hypot(ex - qx, ey - qy) || 1;
      const ux = (ex - qx) / len, uy = (ey - qy) / len;
      const ah = 6.5 * z, aw = 3.6 * z;
      const body = [...pts.slice(0, -1), [ex - ux * ah * 0.7, ey - uy * ah * 0.7]];
      const stroke = PathBuilder.stroke((passed ? 1.8 : 1.3) * Math.max(0.8, z));
      paths.push({ path: roundPath(skipped ? stroke.dash_array([5 * z, 4 * z]) : stroke, body, 8 * z).build(), color });
      paths.push({
        path: PathBuilder.fill().add_polygon([[ex - ux * ah - uy * aw, ey - uy * ah + ux * aw], [ex, ey], [ex - ux * ah + uy * aw, ey - uy * ah - ux * aw]], true).build(),
        color,
      });
      dots.push({ x: pts[0][0], y: pts[0][1], color: passed ? color : t.muted });
    }

    // 이 작업에 나온 도구가 둘 이상이면 카드마다 그 노드를 한 도구를 적는다
    const toolsUsed = new Set(Object.values(view.sessions ?? {}).map((x) => x.tool).filter((x) => x && x !== "unknown"));
    const madeBy = (n) => {
      const tool = toolsUsed.size > 1 && n.session ? view.sessions?.[n.session]?.tool : null;
      return tool && tool !== "unknown" ? String(view.toolNames?.[tool] ?? tool).split(" ")[0] : null;
    };
    const glows = [], cards = [];
    for (const p of L.nodes) {
      const n = byId[p.id];
      if (!n) continue;
      const x = X(p.x), y = Y(p.y), w = p.w * z, h = p.h * z;
      if (x > cw || y > ch || x + w < 0 || y + h < 0) continue; // 화면 밖은 그리지 않는다
      // 하던 세션이 닫힌 노드는 눈에 띄게 그리지 않는다. 지금 일어나는 일이 아니다
      // 하는 중이라고 적혀 있어도 그 세션이 일을 멈췄으면 응답 대기처럼 그린다 (돌지 않고, 색도 응답 대기 색)
      const quiet = this.nodeQuiet(view, n);
      const color = n.closed || n.moved ? t.muted : quiet ? c.waiting : c[n.status];
      // 다른 작업으로 간 세션이 남긴 노드는 지금 일어나는 일이 아니다
      const active = !n.closed && !n.moved && (n.status === "doing" || n.status === "waiting" || n.status === "blocked");
      const picked = this.node === n.id && view.work === this.mainWork;
      if (active) {
        const moving = n.status === "doing" && !quiet;
        glows.push(div().absolute().left(x - 6 * z).top(y - 6 * z).w(w + 12 * z).h(h + 12 * z).rounded(12 * z).bg(color)
          .loop("opacity", { from: 0.05, to: moving ? 0.2 : 0.28, period: moving ? 1200 : 1800 }));
      }
      const read = n.skills.filter((s) => s.state === "read").length;
      const meta = this.metaOf(view, n, now);
      const tag = this.tagOf(n);
      const again = redoChip(n);
      const third = redoLine(n);
      const early = earlyChip(n);
      const made = madeBy(n);
      // 제목 줄의 칩 (중요한 순서). 제목이 보일 만큼 남기고 들어가지 않는 칩은 "+N" 하나로 합친다 (cards.js의 fitChips).
      // "+N"은 합친 칩 중 가장 중요한 흐리지 않은 칩의 색이다 (앞당겨 시작이 합쳐져도 강조색으로 보인다)
      // 제목 줄의 폭: 카드 폭에서 좌우 여백(22), 상태 아이콘(17), 아이콘 옆 간격(9)을 뺀 것
      const chips = fitChips([
        // 다시 한 노드는 눈에 띄게: 여기서 뭔가 걸렸다는 신호다 ("두 번 함", "다시 하는 중")
        again && { text: again, tone: t.accent, faint: false },
        // 앞 노드가 끝나기 전에 시작한 노드 (들어오는 점선과 함께 본다. 왜 그런지는 기록 칸에)
        early && { text: early, tone: t.accent, faint: false },
        tag && { text: tag.text, tone: t.muted, faint: tag.planned },
        // 여러 도구가 같이 한 작업이면 이 노드를 어느 도구가 했는지 (리뷰는 Codex, 구현은 Claude처럼)
        made && { text: made, tone: t.accent, faint: true },
        // 첫 계획 뒤에 넣은 노드
        n.added && { text: "Added", tone: t.accent, faint: true },
      ].filter(Boolean), p.w - 48, n.title);
      const chip = (text, tone, faint) => div().flex_none().px(4.5 * z).rounded(4 * z).border(1).border_color(tint(tone, faint ? 0.3 : 0.6))
        .text_size(9.5 * z).text_color(faint ? tint(tone, 0.7) : tone).child(text);
      cards.push(h_flex().id(`node-${n.id}`).absolute().left(x).top(y).w(w).h(h).px(11 * z).gap(9 * z).items_center().rounded(8 * z)
        .bg(active ? tint(color, 0.12) : t.raised)
        .border(active || picked ? 1.5 : 1)
        .border_color(picked ? t.accent : active ? tint(color, 0.9) : n.status === "done" ? t.input : t.border)
        .cursor_pointer()
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        // 누르면 그 노드의 기록을 본다. 두 번 누르면 그 노드를 하는 세션의 터미널로 간다.
        // 작업의 기록은 위의 "작업" 탭이나 그래프의 빈 곳을 눌러서 본다 (다시 눌러 고르기를 풀지 않는다: 두 번 누르기와 겹친다)
        .on_click((e, cx) => {
          this.pick(view.work);
          this.node = n.id;
          this.tab = "node";
          this.drawer = true;
          if ((e?.click_count ?? 1) >= 2) this.goNode(view, n);
          cx.notify();
        })
        .child(this.statusIcon(t, n, color, 17 * z, quiet))
        .child(v_flex().flex_1().min_w(0).gap(2 * z)
          .child(h_flex().gap(5 * z).items_center()
            .child(div().flex_1().min_w(0).truncate().text_size(12.5 * z).text_color(n.status === "todo" ? t.muted : t.foreground)
              .when(active, (el) => el.font_semibold()).child(n.title))
            // 합친 칩("+N")은 마우스를 올리면 무엇을 합쳤는지 보여 준다
            .children(chips.map((x) => (x.more ? chip(x.text, x.tone ?? t.muted, x.faint).id(`chips-${n.id}`).tooltip(x.hidden.join(" · ")) : chip(x.text, x.tone, x.faint)))))
          .child(h_flex().gap(6 * z).items_center().text_size(10.5 * z)
            .child(div().flex_1().min_w(0).truncate().text_color(active ? color : t.dim).child(meta || " "))
            .when(n.flags.length > 0, (el) => el.child(div().flex_none().text_color(t.blocked).child("⚑")))
            .when(read > 0, (el) => el.child(div().flex_none().text_color(t.dim).child(`skill ${read}`))))
          // 다시 한 노드: 어디서 왜 돌아왔는지, 또는 앞 회차의 결과 (layout이 이 줄만큼 높게 놓는다)
          .when(Boolean(third), (el) => el.child(div().truncate().text_size(10.5 * z).text_color(third.back ? c.waiting : t.muted).child(third.text)))));
    }
    const ports = dots.map((d) => div().absolute().left(d.x - 3 * z).top(d.y - 3 * z).size(6 * z)
      .rounded_full().bg(d.color).border(1.5).border_color(t.canvas));

    const button = (id, label, act) => h_flex().id(id).h(26).px(9).items_center().rounded(6).bg(t.surface).border_1().border_color(t.border)
      .text_size(11).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)).cursor_pointer()
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { act(); cx.notify(); })
      .child(label);
    const controls = h_flex().absolute().right(12).bottom(12).gap(6)
      .child(button("c-now", "◎ Now", () => { this.centerOn(view, lane); }))
      .child(button("c-fit", "⤢ Fit", () => { this.fit(view, lane); }))
      .child(button("c-out", "−", () => { this.zoomBy(1 / 1.2, { x: cw / 2, y: ch / 2 }, L, lane); }))
      .child(button("c-in", "+", () => { this.zoomBy(1.2, { x: cw / 2, y: ch / 2 }, L, lane); }));

    const layer = paths.map((q) => window.paint_path(q.path, q.color).absolute().left(0).top(0).w(cw).h(ch));
    // 작업마다 다른 요소로 그린다: 그래프 하나인 채로 다른 작업으로 바꿔도 그 작업의 그리는 곳 크기를 처음부터 받는다
    return div().id(`canvas-${view.work}`).relative().flex_1().min_h(0).overflow_hidden().bg(t.canvas)
      .on_size_change((px, cx) => {
        // 그리는 곳의 크기 (가운데 맞추기, 옮기기). 배치에 넘기는 크기는 큰 그래프 자리로 잰다 (areaResized)
        const old = lane.px;
        if (!old || Math.abs(old.width - px.width) > 1 || Math.abs(old.height - px.height) > 1) {
          lane.px = { width: px.width, height: px.height };
          // 크기가 바뀌면 다시 맞춘다. 타임라인 높이 때문에 바뀐 것이면(끄는 중이거나 방금 바꿨으면) 사람이 옮기고 키워 둔 것을 지키고 칸 안에만 둔다
          if (this.tlResizing || Date.now() - this.tlChangedAt < 1000) this.clampPan(L, lane);
          else lane.focusKey = null;
          cx.notify();
        }
      })
      .when(Boolean(lane.press), (el) => el.cursor_grabbing())
      .when(!lane.press, (el) => el.cursor_grab())
      .on_mouse_down("left", (e, cx) => { lane.press = { x: e.position.x, y: e.position.y, px: lane.pan.x, py: lane.pan.y, moved: false }; cx.notify(); })
      .on_mouse_move((e, cx) => {
        if (!lane.press) return;
        if (Math.abs(e.position.x - lane.press.x) + Math.abs(e.position.y - lane.press.y) > 3) lane.press.moved = true;
        // 마우스는 보이는 픽셀로 온다. 배율로 나눠야 그래프가 커서를 그대로 따라온다
        const k = uiZoom();
        lane.pan = { x: lane.press.px + (e.position.x - lane.press.x) / k, y: lane.press.py + (e.position.y - lane.press.y) / k };
        this.clampPan(L, lane);
        cx.notify();
      })
      .on_mouse_up("left", (_e, cx) => {
        // 끌지 않고 빈 곳을 눌렀다: 다른 큰 그래프면 그 작업을 고르고, 고른 그래프면 고른 노드를 풀고 작업 기록을 보여 준다
        if (lane.press && !lane.press.moved) {
          if (view.work !== this.mainWork) this.pick(view.work);
          else if (this.node || this.tab !== "work") {
            this.node = null;
            this.tab = "work";
          }
        }
        lane.press = null;
        cx.notify();
      })
      .on_hover((hovered, cx) => { if (!hovered && lane.press) { lane.press = null; cx.notify(); } })
      .on_scroll_wheel((e, cx) => {
        if (e.modifiers.platform || e.modifiers.control) {
          const k = uiZoom();
          const local = e.local_position ? { x: e.local_position.x / k, y: e.local_position.y / k } : { x: cw / 2, y: ch / 2 };
          // 휠을 위로 굴리면 확대, 아래로 굴리면 축소 (브라우저·지도와 같은 방향)
          this.zoomBy(Math.exp(Math.max(-60, Math.min(60, e.delta.y)) * 0.004), local, L, lane);
        } else {
          const k = uiZoom();
          lane.pan = { x: lane.pan.x + e.delta.x / k, y: lane.pan.y + e.delta.y / k };
          this.clampPan(L, lane);
        }
        cx.notify();
      })
      .children([...layer, ...glows, ...cards, ...ports, ...(withControls ? [controls] : [])]);
  }

  /**
   * 기록 칸: 위에 "작업 · 노드" 탭, 그 아래에 고른 탭의 기록.
   * 넓은 칸은 그래프 오른쪽에 늘 펴 두고, 좁거나 세로로 긴 칸은 그래프 아래에 탭만 두었다가 누르면 편다
   */
  detailPane(t, view, now, foldable) {
    const open = !foldable || this.drawer;
    const tab = (id, text) => {
      const on = open && this.tab === id;
      return div().id(`tab-${id}`).h(22).px(10).flex().items_center().rounded(5).text_size(11)
        .bg(on ? t.selected : t.chrome).text_color(on ? t.foreground : t.dim)
        .cursor_pointer().hover((s) => s.bg(on ? t.selected : t.hover).text_color(t.foreground))
        .on_click((_e, cx) => {
          // 좁은 칸에서 보고 있는 탭을 다시 누르면 접는다
          if (foldable && on) this.drawer = false;
          else {
            this.tab = id;
            this.drawer = true;
          }
          cx.notify();
        })
        .child(text);
    };
    const strip = h_flex().id("detail-tabs").flex_none().h(36).px(10).gap(8).items_center()
      .when(open, (el) => el.border_b(1).border_color(t.border))
      .child(h_flex().flex_none().gap(2).p(2).items_center().rounded(7).border_1().border_color(t.border).bg(t.chrome)
        .child(tab("work", "Task"))
        .child(tab("node", "Node")))
      .child(div().flex_1())
      .when(foldable, (el) => el.child(div().id("detail-fold").h(22).px(8).flex().items_center().rounded(5)
        .text_size(10.5).text_color(t.dim).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_click((_e, cx) => { this.drawer = !open; cx.notify(); })
        .child(open ? "Hide ▾" : "Show ▴")))
      // 넓은 칸의 오른쪽 기록 칸은 옆으로 접는다 (그래프가 그만큼 넓어진다)
      .when(!foldable, (el) => el.child(div().id("detail-hide").h(22).px(8).flex().items_center().rounded(5)
        .text_size(10.5).text_color(t.dim).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
        .tooltip("Hides the details pane to give the graph more room.")
        .on_click((_e, cx) => this.setDetailFolded(true, cx))
        .child("Hide ▸")));
    return v_flex().size_full().min_h(0)
      .child(strip)
      .when(open, (el) => el.child(div().flex_1().min_h(0).child(this.detail(t, view, now))));
  }

  /** 접은 기록 칸: 오른쪽 끝의 얇은 띠. 누르면 편다 */
  detailRail(t) {
    return v_flex().id("detail-rail").w(28).flex_none().h_full().pt(8).items_center().border_l(1).border_color(t.border).bg(t.surface)
      .cursor_pointer().hover((s) => s.bg(t.hover)).tooltip("Shows the details pane (Task · Node).")
      .on_click((_e, cx) => this.setDetailFolded(false, cx))
      .child(div().text_size(11).text_color(t.dim).child("◂"));
  }

  /** 기록 칸을 접거나 편다. 칸마다 따로이고, Herdr 앱을 다시 켜면 마지막으로 고른 대로 시작한다 */
  setDetailFolded(folded, cx) {
    this.detailFolded = folded;
    remember("detailFolded", folded ? "1" : "0");
    cx.notify();
  }

  /** 기록: 작업 탭이면 시킨 말과 계획이 바뀐 기록, 노드 탭이면 고른 노드 */
  detail(t, view, now) {
    const c = this.colors(t);
    const n = this.tab === "node" && this.node ? view.nodes.find((x) => x.id === this.node) : null;
    const label = (text) => div().text_size(10).font_semibold().text_color(t.dim).child(text);
    const line = (text, color) => div().text_size(11.5).text_color(color ?? t.muted).child(text);
    const box = v_flex().id("detail").size_full().min_h(0).overflow_y_scrollbar().p(14).gap(10);

    if (this.tab === "node" && !n) return box.child(this.crumb(t, view)).child(line("Click a node in the graph to see its record.", t.dim));
    if (!n) {
      const changes = view.changes.filter((ch) => !ch.first).slice(-6).reverse();
      const loose = view.flags.filter((f) => !f.node);
      return box
        .child(this.workHead(t, view, c))
        .when(Boolean(view.request), (el) => el.child(v_flex().gap(3).child(label("Request")).child(line(view.request, t.foreground))))
        .child(v_flex().gap(4).child(label("Plan changes"))
          .when(changes.length === 0, (el) => el.child(line("Still the original plan", t.dim)))
          .children(changes.map((ch) => v_flex().gap(1)
            .child(h_flex().gap(6).text_size(10.5)
              .child(div().text_color(t.dim).child(clock(ch.at)))
              .child(div().text_color(ch.by === "human" ? t.accent : t.dim).child(ch.by === "human" ? "Human" : "AI"))
              .child(div().flex_1().min_w(0).truncate().text_color(t.muted)
                .child([...ch.added.map((id) => `+${id}`), ...ch.removed.map((id) => `−${id}`), ...ch.changed.map((id) => `~${id}`)].join(" "))))
            .child(line(ch.why ?? "(no reason given)")))))
        .when((view.gone ?? []).length > 0, (el) => el.child(v_flex().gap(3).child(label("Removed nodes"))
          .children(view.gone.map((g) => line(`${g.title} (${STATUS_NAME[g.status] ?? g.status}) · ${g.why ?? "no reason given"}`)))))
        .when(view.outside.length > 0, (el) => el.child(v_flex().gap(3).child(label("Skills read outside nodes"))
          .child(line([...new Set(view.outside.map((s) => s.skill))].join(", ")))))
        .when(loose.length > 0, (el) => el.child(v_flex().gap(3).child(label("Flags"))
          .children(loose.map((f) => line(`⚑ ${f.text}`, t.blocked)))))
        .when(view.state === "stalled" || view.state === "aside", (el) => el.child(v_flex().gap(8).child(label(view.movedTo ? "To continue or clean up" : "To continue"))
          .child(div().text_size(10.5).text_color(t.dim).child(view.movedTo
            ? `The conversation moved on to another task (${this.titleOf(view.movedTo)}) and set this one aside. If the remaining nodes are already done or won't be done, archive this task. You can also ask that conversation to come back to it.`
            : view.between === "gone" ? "No session is assigned to this task." : "All sessions on this task have closed."))
          // 다른 작업으로 넘어가 남은 작업은 대개 손볼 일이 없다: 여기서 바로 보관한다 (목록 줄의 보관과 같다)
          .when(Boolean(view.movedTo) && !view.archived, (el2) => el2.child(h_flex().child(div().id(`stalled-shelve-${view.work}`).flex_none().px(8).py(3).rounded(5)
            .border_1().border_color(t.border).text_size(11).text_color(t.muted).cursor_pointer()
            .hover((s) => s.text_color(t.foreground).bg(t.hover))
            .on_click((_e, cx) => this.shelfAct("archive", [view.work], cx))
            .child("Archive"))))
          .when(Boolean(view.launcher), (el2) => el2.child(this.openRow(t, "continue-work", "Continue in a new conversation", "Reads the muwi record (plan and results) and continues from the stalled node.", this.launchWith(view.launcher, `${view.work} 작업 이어서 해줘`),
            this.folderOk(view, view.cwd) ? view.cwd : null, view.work)))
          .when(Boolean(view.cwd), (el2) => el2.child(div().text_size(10.5).text_color(t.dim).child(this.folderOk(view, view.cwd)
            ? `Opens in a new tab in ${this.shortPath(view.cwd)}.` : `The task folder (${this.shortPath(view.cwd)}) is gone, so it opens in a new tab in the default folder.`)))));
    }

    const quiet = this.nodeQuiet(view, n);
    const color = n.closed || n.moved ? t.muted : quiet ? c.waiting : c[n.status];
    const agent = this.agentOf(view, n);
    const terminal = this.terminalOf(view, n);
    const to = this.nodeTerminal(view, n);
    const sessionName = (key, model) => {
      const i = key ? view.sessions?.[key] : null;
      // 어느 도구의 어떤 모델인지 (모델은 그 도구의 훅이 알려 줄 때만)
      const made = [i?.tool && i.tool !== "unknown" ? (view.toolNames?.[i.tool] ?? i.tool) : null, model ?? i?.model].filter(Boolean).join(" · ");
      return `${i?.label ?? ""}${made ? ` (${made})` : ""}`;
    };
    /** 회차를 누가 했는지 한 줄 */
    const whoOf = (who) => {
      const count = (list) => {
        const kinds = [...new Set(list.map((a) => a.kind).filter(Boolean))].join(", ");
        return `${list.length} subagent${list.length === 1 ? "" : "s"}${kinds ? ` (${kinds})` : ""}`;
      };
      const own = who.agents.filter((a) => a.own);
      const helped = who.agents.filter((a) => !a.own);
      if (who.kind === "subagent") return own.length ? count(own) : `${count(helped)} · started by session ${view.sessions?.[who.session]?.label ?? ""}`;
      // 이 회차를 시작할 때의 모델 (노드마다 적힌 것). 없으면 그 세션의 지금 모델
      const base = who.kind === "session" ? `New session ${sessionName(who.session, who.model)}` : `Session ${sessionName(who.session, who.model)}`;
      return [base, own.length ? ` + ${count(own)}` : "", helped.length ? `, helped by ${count(helped)}` : ""].join("");
    };
    // 실제로 한 쪽. 시작 전이면 뜨는 중인 세션
    const whoText = n.who ? whoOf(n.who) : n.spawn ? `New session ${n.spawn.terminal} · ${this.alive(n.spawn.terminal) ? "starting" : "closed before it started"}` : null;
    const plannedText = n.run ? `Planned: ${RUN_NAME[n.run] ?? n.run}${n.show ? `, ${n.show}` : ""}` : null;
    /**
     * 한 회차(또는 한 번만 한 노드)의 읽은 skill.
     * "읽은 skill이 없어요"는 훅이 보고 있었는데 읽지 않았을 때만 쓴다. 보지 못했으면 그렇게 적는다.
     */
    const skillRows = (x) => {
      const read = x.skills.filter((s) => s.state === "read");
      const loaded = x.skills.filter((s) => s.state === "loaded");
      const rows = [];
      if (x.seen === false) rows.push(line("Couldn't see which skills were read (hooks didn't run in this session)", t.blocked));
      else if (read.length === 0) rows.push(line(x.instant ? "Start and end were recorded at once, so there's no record of the work in between" : "No skills were read while working", t.dim));
      for (const s of read) {
        rows.push(h_flex().gap(6).items_start()
          .child(div().size(6).mt(5).flex_none().rounded_full().bg(t.done))
          .child(line(`${s.skill}${s.count > 1 ? ` ×${s.count}` : ""}${s.via === "file" ? " (read the file directly)" : ""}${s.agent ? " · read by a subagent" : ""}${s.guess ? " · uncertain" : ""}`, t.foreground).flex_1().min_w(0)));
      }
      if (loaded.length > 0) {
        rows.push(div().pt(2).text_size(10).text_color(t.dim).child("Already loaded (the same session read it earlier)"));
        for (const s of loaded) {
          rows.push(h_flex().gap(6).items_start()
            .child(div().size(6).mt(5).flex_none().rounded_full().border(1).border_color(t.muted))
            .child(line(s.skill).flex_1().min_w(0)));
        }
      }
      return rows;
    };
    const tries = n.tries ?? [];
    const running = n.status === "doing" && !n.closed && !n.moved && !quiet;
    // 앞당겨 시작했으면 끝나지 않은 앞 노드 (카드의 "앞당겨 시작"과 점선의 까닭)
    const early = earlyLine(n, Object.fromEntries(view.nodes.map((x) => [x.id, x])));
    // 하던 세션의 터미널이 닫혔으면 그 세션에 맞춰 이어 하는 방법을 보여 준다
    const resume = n.closed || (terminal && !this.alive(terminal)) ? this.resumeHints(t, view, n) : { rows: [], choices: 0 };
    const times = [
      n.startedAt ? `Started ${clock(n.startedAt)}` : null,
      n.spentMs > 0 ? `Worked ${dur(quiet ? this.spentQuiet(n.spentMs, terminal) : this.spent(n.spentMs, running, now))}` : null,
      n.attempts > 1 ? `Attempt ${n.attempts}` : null,
    ].filter(Boolean).join(" · ");
    return box
      .child(v_flex().gap(4)
        .child(this.crumb(t, view))
        .child(div().text_size(13).font_semibold().child(n.title))
        .child(h_flex().gap(6).items_center()
          .child(this.pill(t, n.closed ? `${STATE_NAME.stalled} · ${wasIn(n.status)}` : n.moved ? `${STATE_NAME.aside} · ${wasIn(n.status)}` : quiet ? `${QUIET_NAME[quiet]} · ${wasIn(n.status)}` : n.bg && n.status === "doing" ? "Background wait" : STATUS_NAME[n.status], n.status === "todo" ? t.muted : color))
          // 노드 제목은 AI가 할 일을 적은 것이라 바꾸지 않는다. AI에게 물을 때는 이 칩(작업/노드)으로 가리킨다
          .child(this.refChip(t, refOf(view.work, n.id)))))
      .when(checking(), (el) => el.children(SAMPLE.works.slice(0, 4).map((w) => this.workHead(t, this.views.get(w.work) ?? { ...view, work: w.work, title: w.title }, c)))
        // 머리줄의 ✎와 저장 중도 그려 본다 (견본의 머리줄은 고치는 중이라 ✎가 없다)
        .child(this.head(t, this.views.get(SAMPLE.works[1].work), SAMPLE.works, now))
        .child(this.head(t, this.views.get(SAMPLE.works[2].work), SAMPLE.works, now)))
      .when(Boolean(n.closed), (el) => el.child(v_flex().gap(3).child(label("Session closed"))
        .child(line("The session working on this node has closed. There's no way to tell if the work finished. Ways to continue are below."))))
      .when(Boolean(n.bg) && n.status === "doing" && !n.closed && !n.moved, (el) => el.child(v_flex().gap(3).child(label("Background wait"))
        .child(line(`${n.bg.note} · for ${dur(Math.max(0, now - Date.parse(n.bg.at)))}. The session is waiting for a job it started to finish. When it's done, the session continues on its own.`))))
      .when(Boolean(n.moved), (el) => el.child(v_flex().gap(3).child(label("Moved to another task"))
        .child(line(`The session working on this node moved on to another task (${this.titleOf(n.moved)}). If this work is already done, ask that session to update the record.`))))
      .when(Boolean(n.note), (el) => el.child(v_flex().gap(3)
        .child(label({ waiting: "Waiting for", blocked: "Why blocked", done: "Result" }[n.status] ?? "Note"))
        .child(line(n.note, n.status === "done" ? t.foreground : color))))
      .when(Boolean(early), (el) => el.child(v_flex().gap(3).child(label("Started early")).child(line(early))))
      .when(Boolean(times), (el) => el.child(v_flex().gap(3).child(label("Time")).child(line(times))))
      .when(Boolean(whoText || plannedText), (el) => el.child(v_flex().gap(4).child(label("Who"))
        // 글이 길면 줄을 바꾸고, 버튼은 그 아래에 둔다 (칸이 좁아도 잘리지 않게)
        .when(Boolean(whoText), (el) => el.child(line(`${whoText}${agent ? ` · ${AGENT_NAME[agent.status] ?? agent.status}` : ""}`, t.foreground)))
        // 그 세션이 아직 이 작업에 붙어 있을 때만 갈 수 있다 (그래프와 터미널은 늘 같은 작업을 가리킨다). 못 가면 버튼 대신 이유를 적는다
        .when(Boolean(whoText && to?.go), (el) => el.child(h_flex().child(
          h_flex().id(`go-${n.id}`).h(20).px(7).flex_none().items_center().rounded(5).bg(t.raised).border_1().border_color(t.border)
            .text_size(10.5).text_color(t.muted).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
            // pane이 있으면 그 pane으로 가고, pane 없이 떠 있는 세션이면 그 자리에서 들여다본다
            .on_click(() => this.jump(to.go))
            .child("Go to terminal"))))
        .when(Boolean(whoText && to?.why), (el) => el.child(line(to.why, t.dim)))
        // 계획과 다른 쪽이 했으면 실제로 한 쪽을 나란히 적는다 (잘못이 아니라 사실이다)
        .when(Boolean(plannedText), (el) => el.child(line(
          n.offPlan && n.who ? `${plannedText} · Actual: ${RUN_NAME[n.who.kind] ?? n.who.kind}`
            : n.runUnknown ? `${plannedText} · Hooks didn't run in this session, so it couldn't be checked against the plan` : plannedText,
          n.offPlan ? t.muted : t.dim)))
        // 한 번만 한 노드의 근거 (다시 한 노드는 회차별 기록에)
        .when(tries.length === 1 && Boolean(tries[0].why), (el) => el.child(line(`Why: ${tries[0]?.why}`, t.muted)))))
      .when(resume.choices > 0, (el) => el.child(v_flex().gap(8).child(label(n.status === "done" ? "To reopen that conversation" : resume.choices > 1 ? "To continue (pick one)" : "To continue")).children(resume.rows)))
      .child(v_flex().gap(4).child(label(tries.length > 1 ? "Attempts" : "Skills read"))
        .when(n.attempts === 0, (el) => el.child(line("Not started yet", t.dim)))
        .children(tries.length > 1
          ? tries.map((x) => v_flex().gap(3).pt(2)
            .child(h_flex().gap(6).items_center()
              .child(div().flex_none().px(5).rounded(4).border(1).border_color(tint(t.accent, 0.6)).text_size(10).text_color(t.accent).child(`Attempt ${x.n}`))
              .child(div().flex_1().min_w(0).truncate().text_size(10.5).text_color(t.dim)
                .child([x.startedAt ? clock(x.startedAt) : null, x.spentMs > 0 ? dur(this.spent(x.spentMs, running && x === tries[tries.length - 1], now)) : null, x.who ? whoOf(x.who) : null].filter(Boolean).join(" · "))))
            .when(Boolean(x.why), (el) => el.child(line(`Why: ${x.why}`, t.muted)))
            .children(skillRows(x))
            .when(Boolean(x.note), (el) => el.child(line(`${{ waiting: "Waited for", blocked: "Why blocked", done: "Result" }[x.status] ?? "Note"}: ${x.note}`))))
          : n.attempts > 0 ? skillRows(n) : []))
      .when(Boolean(n.spawn?.task), (el) => el.child(v_flex().gap(3).child(label("Handoff message")).child(line(n.spawn.task))))
      .when(n.flags.length > 0, (el) => el.child(v_flex().gap(3).child(label("Flags"))
        .children(n.flags.map((f) => line(`⚑ ${f.text} (${ago(f.at, now)})`, t.blocked)))));
  }
}
