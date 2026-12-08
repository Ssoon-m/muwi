// GPUI 흉내: Herdr 앱의 gpui-kit·gpui-base 모듈에서 그래프 칸(main.js)이 쓰는 것을 HTML(DOM) 위에 다시 만든다.
// Orca 패널(@muwi/orca-app)과 웹 보기(@muwi/web)가 쓴다. 색과 글꼴은 --orca-* CSS 변수를 읽고, 없으면 기본값을 쓴다 (웹 보기는 그 변수를 스스로 채운다).
// main.js는 고치지 않고 그대로 돈다 (forDom이 main.js의 import를 이 파일로 바꿔 넣는다).
//   요소: div·h_flex·v_flex·svg·image·Input, window.paint_path. 이어 부르는 메서드가 스타일과 처리기를 모은다
//   배치: GPUI(Taffy)에 맞춘다. div는 block, h_flex는 가로 flex(세로 가운데), v_flex는 세로 flex. 숫자는 px.
//         모든 요소가 relative라 absolute 자식은 바로 위 요소에 붙는다. 크기는 테두리까지 (border-box). 글 모양(색, 크기, 굵기)은 자식이 물려받는다
//   그리기: notify()를 한 프레임에 한 번으로 모아 render()를 부르고, 새 요소 나무를 지난번 DOM에 맞춘다 (id가 있으면 id로, 없으면 자리로).
//           DOM이 그대로 남아서 1초마다 다시 그려도 스크롤, 마우스 올림, 입력칸의 키보드와 선택이 남는다
//   이벤트: GPUI처럼 안쪽 요소부터 바깥으로 처리기를 부르고 cx.stop_propagation()에서 멈춘다.
//           누름(mouse down)이 막힌 곳 바깥의 요소는 그 누름으로 on_click을 받지 않는다 (GPUI는 누를 때 클릭을 기억해 둔다)
// 화면과 상관없는 계산(길이, 스타일, 경로, 키 이름, 자식 맞추기)은 Node에서도 불러 시험한다 (tests/gpui.test.ts). DOM은 그릴 때만 만진다.

const SVGNS = "http://www.w3.org/2000/svg";
const BUTTONS = ["left", "middle", "right", "back", "forward"];

// ─── 값 ───────────────────────────────────────────────────────────────────────

const round = (n) => Math.round(n * 1000) / 1000;

/** 길이: 숫자는 px, 글(50%, auto, 10px)은 그대로. 숫자가 아니면(NaN) null (그 스타일을 두지 않는다) */
export function length(v) {
  if (typeof v === "number") return Number.isFinite(v) ? `${round(v)}px` : null;
  if (v === null || v === undefined) return null;
  return String(v);
}

/** 그림 파일: mods/muwi/pin.svg → ./pin.svg (플러그인 폴더에 한데 놓인다). 주소나 절대 경로는 그대로 */
export function asset(path) {
  const p = String(path ?? "");
  if (/^[a-z]+:|^\//i.test(p)) return p;
  return `./${p.split("/").pop()}`;
}

const KEYS = {
  Escape: "escape", Enter: "enter", Tab: "tab", Backspace: "backspace", Delete: "delete", " ": "space",
  ArrowUp: "up", ArrowDown: "down", ArrowLeft: "left", ArrowRight: "right", Home: "home", End: "end", PageUp: "pageup", PageDown: "pagedown",
};

/** DOM의 키 이름 → GPUI의 키 이름 (Escape → escape, ArrowUp → up, A → a) */
export function keyName(key) {
  return KEYS[key] ?? String(key ?? "").toLowerCase();
}

/** GPUI가 키 묶음을 쓰는 모양: ctrl-alt-shift-cmd-키 (cmd는 어느 OS든 cmd) */
export function keystroke(key, m) {
  return [m.control && "ctrl", m.alt && "alt", m.shift && "shift", m.platform && "cmd", m.function && "fn", keyName(key)].filter(Boolean).join("-");
}

/**
 * 새 자식들이 다시 쓸 옛 자식(DOM)의 자리. GPUI의 요소 이름(id)과 같다:
 * id가 있는 자식은 같은 종류·같은 id의 옛 자식을, 없는 자식은 id 없는 옛 자식 중 같은 종류를 앞에서부터 쓴다.
 * old·next: [{ kind, key }] (key: id, 없으면 null). 다시 쓸 것이 없으면 -1
 */
export function matchChildren(old, next) {
  const keyed = new Map(), loose = new Map();
  old.forEach((o, i) => {
    if (o.key !== null && o.key !== undefined) {
      const k = `${o.kind}\n${o.key}`;
      if (!keyed.has(k)) keyed.set(k, i);
    } else {
      let q = loose.get(o.kind);
      if (!q) loose.set(o.kind, (q = { list: [], at: 0 }));
      q.list.push(i);
    }
  });
  return next.map((x) => {
    if (x.key !== null && x.key !== undefined) {
      const k = `${x.kind}\n${x.key}`;
      const i = keyed.get(k);
      if (i === undefined) return -1;
      keyed.delete(k);
      return i;
    }
    const q = loose.get(x.kind);
    return q && q.at < q.list.length ? q.list[q.at++] : -1;
  });
}

// ─── 스타일 메서드 ────────────────────────────────────────────────────────────

/** 값을 받는 길이 메서드 → CSS 속성들 */
const LENGTHS = {
  w: ["width"], h: ["height"], size: ["width", "height"],
  min_w: ["min-width"], min_h: ["min-height"], min_size: ["min-width", "min-height"],
  max_w: ["max-width"], max_h: ["max-height"], max_size: ["max-width", "max-height"],
  left: ["left"], top: ["top"], right: ["right"], bottom: ["bottom"], inset: ["left", "top", "right", "bottom"],
  p: ["padding-top", "padding-right", "padding-bottom", "padding-left"], px: ["padding-left", "padding-right"], py: ["padding-top", "padding-bottom"],
  pt: ["padding-top"], pb: ["padding-bottom"], pl: ["padding-left"], pr: ["padding-right"],
  m: ["margin-top", "margin-right", "margin-bottom", "margin-left"], mx: ["margin-left", "margin-right"], my: ["margin-top", "margin-bottom"],
  mt: ["margin-top"], mb: ["margin-bottom"], ml: ["margin-left"], mr: ["margin-right"],
  gap: ["row-gap", "column-gap"], gap_x: ["column-gap"], gap_y: ["row-gap"],
  flex_basis: ["flex-basis"],
  border: ["border-top-width", "border-right-width", "border-bottom-width", "border-left-width"],
  border_t: ["border-top-width"], border_b: ["border-bottom-width"], border_l: ["border-left-width"], border_r: ["border-right-width"],
  border_x: ["border-left-width", "border-right-width"], border_y: ["border-top-width", "border-bottom-width"],
  rounded: ["border-top-left-radius", "border-top-right-radius", "border-bottom-right-radius", "border-bottom-left-radius"],
  rounded_t: ["border-top-left-radius", "border-top-right-radius"], rounded_b: ["border-bottom-left-radius", "border-bottom-right-radius"],
  rounded_l: ["border-top-left-radius", "border-bottom-left-radius"], rounded_r: ["border-top-right-radius", "border-bottom-right-radius"],
  rounded_tl: ["border-top-left-radius"], rounded_tr: ["border-top-right-radius"], rounded_bl: ["border-bottom-left-radius"], rounded_br: ["border-bottom-right-radius"],
  text_size: ["font-size"],
};

/** 값을 받는 그 밖의 메서드 */
const VALUES = {
  bg: (v) => ({ "background-color": String(v) }),
  text_color: (v) => ({ color: String(v) }),
  border_color: (v) => ({ "border-color": String(v) }),
  // 맨 숫자는 배수 (1.45), 글은 길이 ("14px")
  line_height: (v) => ({ "line-height": String(v) }),
  font_weight: (v) => ({ "font-weight": String(v) }),
  font_family: (v) => ({ "font-family": String(v) }),
  opacity: (v) => ({ opacity: String(v) }),
  flex_grow: (v = 1) => ({ "flex-grow": String(v) }),
  flex_shrink: (v = 1) => ({ "flex-shrink": String(v) }),
};

const ROUND = (r) => ({ "border-top-left-radius": r, "border-top-right-radius": r, "border-bottom-right-radius": r, "border-bottom-left-radius": r });
const BORDER = (w) => ({ "border-top-width": w, "border-right-width": w, "border-bottom-width": w, "border-left-width": w });
const SCROLL_LOOK = { "scrollbar-width": "thin", "scrollbar-color": "color-mix(in srgb, currentColor 28%, transparent) transparent" };

/** 값 없는 메서드 → CSS (GPUI가 쓰는 Tailwind 이름) */
const FIXED = {
  flex: { display: "flex" }, block: { display: "block" }, hidden: { display: "none" }, grid: { display: "grid" },
  flex_row: { "flex-direction": "row" }, flex_col: { "flex-direction": "column" },
  flex_row_reverse: { "flex-direction": "row-reverse" }, flex_col_reverse: { "flex-direction": "column-reverse" },
  flex_wrap: { "flex-wrap": "wrap" }, flex_nowrap: { "flex-wrap": "nowrap" }, flex_wrap_reverse: { "flex-wrap": "wrap-reverse" },
  flex_1: { "flex-grow": "1", "flex-shrink": "1", "flex-basis": "0%" },
  flex_auto: { "flex-grow": "1", "flex-shrink": "1", "flex-basis": "auto" },
  flex_initial: { "flex-grow": "0", "flex-shrink": "1", "flex-basis": "auto" },
  flex_none: { "flex-grow": "0", "flex-shrink": "0" },
  flex_shrink_0: { "flex-shrink": "0" }, flex_grow_0: { "flex-grow": "0" },
  items_start: { "align-items": "flex-start" }, items_center: { "align-items": "center" }, items_end: { "align-items": "flex-end" },
  items_baseline: { "align-items": "baseline" }, items_stretch: { "align-items": "stretch" },
  justify_start: { "justify-content": "flex-start" }, justify_center: { "justify-content": "center" }, justify_end: { "justify-content": "flex-end" },
  justify_between: { "justify-content": "space-between" }, justify_around: { "justify-content": "space-around" }, justify_evenly: { "justify-content": "space-evenly" },
  content_start: { "align-content": "flex-start" }, content_center: { "align-content": "center" }, content_end: { "align-content": "flex-end" },
  content_between: { "align-content": "space-between" }, content_stretch: { "align-content": "stretch" },
  self_start: { "align-self": "flex-start" }, self_center: { "align-self": "center" }, self_end: { "align-self": "flex-end" }, self_stretch: { "align-self": "stretch" },
  relative: { position: "relative" }, absolute: { position: "absolute" },
  overflow_hidden: { "overflow-x": "hidden", "overflow-y": "hidden" }, overflow_x_hidden: { "overflow-x": "hidden" }, overflow_y_hidden: { "overflow-y": "hidden" },
  overflow_visible: { "overflow-x": "visible", "overflow-y": "visible" },
  overflow_scroll: { "overflow-x": "auto", "overflow-y": "auto" }, overflow_scrollbar: { "overflow-x": "auto", "overflow-y": "auto", ...SCROLL_LOOK },
  w_full: { width: "100%" }, h_full: { height: "100%" }, size_full: { width: "100%", height: "100%" },
  w_auto: { width: "auto" }, h_auto: { height: "auto" }, w_0: { width: "0px" }, h_0: { height: "0px" },
  // 글: 넘치면 … (한 줄)
  truncate: { "overflow-x": "hidden", "overflow-y": "hidden", "white-space": "nowrap", "text-overflow": "ellipsis" },
  text_ellipsis: { "text-overflow": "ellipsis" }, whitespace_nowrap: { "white-space": "nowrap" }, whitespace_normal: { "white-space": "pre-line" },
  font_thin: { "font-weight": "100" }, font_extralight: { "font-weight": "200" }, font_light: { "font-weight": "300" }, font_normal: { "font-weight": "400" },
  font_medium: { "font-weight": "500" }, font_semibold: { "font-weight": "600" }, font_bold: { "font-weight": "700" }, font_extrabold: { "font-weight": "800" }, font_black: { "font-weight": "900" },
  italic: { "font-style": "italic" }, not_italic: { "font-style": "normal" },
  underline: { "text-decoration-line": "underline" }, line_through: { "text-decoration-line": "line-through" }, no_underline: { "text-decoration-line": "none" },
  text_left: { "text-align": "left" }, text_center: { "text-align": "center" }, text_right: { "text-align": "right" },
  text_xs: { "font-size": "12px" }, text_sm: { "font-size": "14px" }, text_base: { "font-size": "16px" }, text_lg: { "font-size": "18px" }, text_xl: { "font-size": "20px" }, text_2xl: { "font-size": "24px" },
  rounded_none: ROUND("0px"), rounded_xs: ROUND("1px"), rounded_sm: ROUND("2px"), rounded_md: ROUND("6px"), rounded_lg: ROUND("8px"),
  rounded_xl: ROUND("12px"), rounded_2xl: ROUND("16px"), rounded_3xl: ROUND("24px"), rounded_full: ROUND("9999px"),
  border_0: BORDER("0px"), border_1: BORDER("1px"), border_2: BORDER("2px"), border_4: BORDER("4px"), border_8: BORDER("8px"),
  border_t_1: { "border-top-width": "1px" }, border_b_1: { "border-bottom-width": "1px" }, border_l_1: { "border-left-width": "1px" }, border_r_1: { "border-right-width": "1px" },
  border_dashed: { "border-style": "dashed" },
  cursor_default: { cursor: "default" }, cursor_pointer: { cursor: "pointer" }, cursor_text: { cursor: "text" }, cursor_move: { cursor: "move" },
  cursor_grab: { cursor: "grab" }, cursor_grabbing: { cursor: "grabbing" }, cursor_not_allowed: { cursor: "not-allowed" }, cursor_crosshair: { cursor: "crosshair" },
  cursor_col_resize: { cursor: "col-resize" }, cursor_row_resize: { cursor: "row-resize" }, cursor_ew_resize: { cursor: "ew-resize" }, cursor_ns_resize: { cursor: "ns-resize" },
  cursor_context_menu: { cursor: "context-menu" }, cursor_copy: { cursor: "copy" }, cursor_help: { cursor: "help" }, cursor_wait: { cursor: "wait" },
  shadow_none: { "box-shadow": "none" }, shadow_sm: { "box-shadow": "0 1px 2px #0000000d" }, shadow_md: { "box-shadow": "0 4px 6px -1px #0000001a, 0 2px 4px -2px #0000001a" },
  shadow_lg: { "box-shadow": "0 10px 15px -3px #0000001a, 0 4px 6px -4px #0000001a" }, shadow_xl: { "box-shadow": "0 20px 25px -5px #0000001a, 0 8px 10px -6px #0000001a" },
  invisible: { visibility: "hidden" }, visible: { visibility: "visible" },
};

// ─── 요소 ────────────────────────────────────────────────────────────────────

/**
 * 요소 하나의 설명. 메서드가 스타일(CSS 속성 → 값), 자식, 처리기를 모은다. 그리기가 이것을 DOM에 맞춘다.
 * kind: div · icon(svg 그림, 글 색으로 칠한다) · img · path(paint_path) · input
 */
class El {
  // 필드는 선언으로 둔다 (아래 모르는 메서드를 받는 원형을 거치지 않고 바로 만든다)
  kind;
  style = {};
  kids = [];
  key = null;
  on = null;
  hoverStyle = null;
  activeStyle = null;
  tip = null;
  frameList = null;
  spinMs = 0;
  loops = null;
  src = null;
  paint = null;
  state = null;
  label = null;
  constructor(kind) {
    this.kind = kind;
  }

  /** 이 요소의 이름. 다시 그려도 같은 DOM을 쓴다 (형제 사이에서) */
  id(name) {
    this.key = name === null || name === undefined ? null : String(name);
    return this;
  }
  child(x) {
    pushKid(this.kids, x);
    return this;
  }
  children(xs) {
    if (xs) for (const x of xs) pushKid(this.kids, x);
    return this;
  }
  when(cond, branch) {
    return cond ? branch(this) ?? this : this;
  }
  when_some(value, branch) {
    return value !== null && value !== undefined ? branch(this, value) ?? this : this;
  }
  when_else(cond, yes, no) {
    return (cond ? yes(this) : no(this)) ?? this;
  }
  map(transform) {
    return transform(this);
  }
  /** 마우스를 올린 동안의 스타일. 떼어 놓은 요소에 모아 받는다 */
  hover(declare) {
    const h = new El("div");
    declare(h);
    this.hoverStyle = { ...this.hoverStyle, ...h.style };
    return this;
  }
  /** 누르고 있는 동안의 스타일 */
  active(declare) {
    const h = new El("div");
    declare(h);
    this.activeStyle = { ...this.activeStyle, ...h.style };
    return this;
  }
  tooltip(text) {
    this.tip = text === null || text === undefined || text === "" ? null : String(text);
    return this;
  }
  accessibility_label(text) {
    this.label = String(text);
    return this;
  }
  /** 글을 차례로 바꿔 보인다 (도는 표시). 칸을 다시 그리지 않고 돈다 */
  frames(list, ms) {
    this.frameList = { list: [...list].map(String), ms: Math.max(16, Number(ms) || 16) };
    return this;
  }
  /** ms마다 한 바퀴 돈다 */
  spin(ms) {
    this.spinMs = Math.max(100, Number(ms) || 100);
    return this;
  }
  /** from과 to 사이를 period마다 오간다 (맥박) */
  loop(property, policy) {
    (this.loops ??= []).push({ property: String(property), from: Number(policy?.from ?? 0), to: Number(policy?.to ?? 1), period: Math.max(100, Number(policy?.period ?? 1000)) });
    return this;
  }
  transition() {
    return this;
  }
  spring() {
    return this;
  }

  on_click(f) {
    return this.listen("click", f);
  }
  on_mouse_down(button, f) {
    return this.listen(`down:${button}`, f);
  }
  on_mouse_up(button, f) {
    return this.listen(`up:${button}`, f);
  }
  on_window_mouse_up(button, f) {
    return this.listen(`wup:${button}`, f);
  }
  on_mouse_move(f) {
    return this.listen("move", f);
  }
  on_window_mouse_move(f) {
    return this.listen("wmove", f);
  }
  on_mouse_down_out(f) {
    return this.listen("out", f);
  }
  on_hover(f) {
    return this.listen("hover", f);
  }
  on_scroll_wheel(f) {
    return this.listen("wheel", f);
  }
  on_key_down(f) {
    return this.listen("keydown", f);
  }
  on_key_up(f) {
    return this.listen("keyup", f);
  }
  on_size_change(f) {
    return this.listen("size", f);
  }
  /** 처리기를 단다. 같은 종류를 여러 번 달면 단 순서대로 모두 부른다 */
  listen(type, f) {
    if (typeof f !== "function") return this;
    const on = (this.on ??= {});
    (on[type] ??= []).push(f);
    return this;
  }

  overflow_x_scroll() {
    return this.scrollOn("x", false);
  }
  overflow_y_scroll() {
    return this.scrollOn("y", false);
  }
  overflow_x_scrollbar() {
    return this.scrollOn("x", true);
  }
  overflow_y_scrollbar() {
    return this.scrollOn("y", true);
  }
  /** 한 축으로 넘긴다. 다른 축은 정하지 않았으면 자른다 (CSS는 한 축만 넘기면 다른 축에도 스크롤 막대를 낸다) */
  scrollOn(axis, bar) {
    const other = axis === "x" ? "overflow-y" : "overflow-x";
    this.style[`overflow-${axis}`] = "auto";
    if (!this.style[other] || this.style[other] === "visible") this.style[other] = "hidden";
    if (bar) Object.assign(this.style, SCROLL_LOOK);
    return this;
  }
  // 포커스·키 문맥·탭 순서는 이 칸에서 쓰지 않는다
  track_focus() {
    return this;
  }
  key_context() {
    return this;
  }
  tab_index() {
    return this;
  }
  tab_stop() {
    return this;
  }
}

for (const [name, props] of Object.entries(LENGTHS)) {
  El.prototype[name] = function (v) {
    const x = length(v);
    if (x !== null) for (const p of props) this.style[p] = x;
    return this;
  };
}
for (const [name, make] of Object.entries(VALUES)) {
  El.prototype[name] = function (...args) {
    Object.assign(this.style, make(...args));
    return this;
  };
}
for (const [name, css] of Object.entries(FIXED)) {
  El.prototype[name] = function () {
    Object.assign(this.style, css);
    return this;
  };
}

// 여기 없는 메서드(GPUI의 다른 스타일)는 칸이 멈추지 않게 아무것도 하지 않고, 한 번만 알린다
const warned = new Set();
Object.setPrototypeOf(El.prototype, new Proxy(Object.create(Object.prototype), {
  get(target, prop, receiver) {
    if (typeof prop !== "string" || prop in Object.prototype || prop === "then" || prop === "toJSON") return Reflect.get(target, prop, receiver);
    return function () {
      if (!warned.has(prop)) {
        warned.add(prop);
        console.warn(`gpui.js: .${prop}() is not emulated; ignored`);
      }
      return this;
    };
  },
}));

function pushKid(kids, x) {
  if (x === null || x === undefined) return;
  if (x instanceof El || typeof x === "string") kids.push(x);
  else if (typeof x === "number" || typeof x === "boolean") kids.push(String(x));
  else if (typeof x?.[Symbol.iterator] === "function") for (const y of x) pushKid(kids, y);
  else kids.push(String(x));
}

/** 아무 배치도 없는 요소 (GPUI의 기본: block) */
export function div() {
  return new El("div");
}

/** 가로 줄: flex, 세로 가운데 (gpui-base의 h_flex) */
export function h_flex() {
  const el = new El("div");
  Object.assign(el.style, { display: "flex", "flex-direction": "row", "align-items": "center" });
  return el;
}

/** 세로 줄 (gpui-base의 v_flex) */
export function v_flex() {
  const el = new El("div");
  Object.assign(el.style, { display: "flex", "flex-direction": "column" });
  return el;
}

/** 아이콘: 그림의 모양을 글 색으로 칠한다 (GPUI의 svg처럼 둘레 글 색을 물려받는다) */
export function svg(path) {
  const el = new El("icon");
  const url = `url("${asset(path)}")`;
  el.style["mask-image"] = url;
  el.style["-webkit-mask-image"] = url;
  return el;
}

/** 그림 그대로 */
export function image(path) {
  const el = new El("img");
  el.src = asset(path);
  return el;
}

// ─── 경로 (PathBuilder, window.paint_path) ───────────────────────────────────

const coord = (v) => {
  const x = typeof v === "number" ? v : parseFloat(v);
  return Number.isFinite(x) ? Math.round(x * 100) / 100 : 0;
};

class PathMaker {
  constructor(mode, width) {
    this.mode = mode;
    this.width = width;
    this.parts = [];
    this.dash = null;
  }
  move_to(x, y) {
    this.parts.push(`M${coord(x)} ${coord(y)}`);
    return this;
  }
  line_to(x, y) {
    this.parts.push(`L${coord(x)} ${coord(y)}`);
    return this;
  }
  /** 2차 곡선 (GPUI의 curve_to: 끝점, 조절점 순서) */
  curve_to(tx, ty, cx, cy) {
    this.parts.push(`Q${coord(cx)} ${coord(cy)} ${coord(tx)} ${coord(ty)}`);
    return this;
  }
  cubic_bezier_to(tx, ty, ax, ay, bx, by) {
    this.parts.push(`C${coord(ax)} ${coord(ay)} ${coord(bx)} ${coord(by)} ${coord(tx)} ${coord(ty)}`);
    return this;
  }
  arc_to(rx, ry, rotation, large, sweep, tx, ty) {
    this.parts.push(`A${coord(rx)} ${coord(ry)} ${coord(rotation)} ${large ? 1 : 0} ${sweep ? 1 : 0} ${coord(tx)} ${coord(ty)}`);
    return this;
  }
  add_polygon(points, closed = true) {
    const pts = [...points];
    if (!pts.length) return this;
    this.parts.push(pts.map(([x, y], i) => `${i ? "L" : "M"}${coord(x)} ${coord(y)}`).join(" ") + (closed ? " Z" : ""));
    return this;
  }
  close() {
    this.parts.push("Z");
    return this;
  }
  dash_array(values) {
    this.dash = [...values].map(coord);
    return this;
  }
  build() {
    return Object.freeze({ mode: this.mode, width: this.width, d: this.parts.join(" "), dash: this.dash });
  }
}

export const PathBuilder = {
  fill: () => new PathMaker("fill", 0),
  stroke: (width) => new PathMaker("stroke", coord(width)),
};

/** 경로를 칠한다 (Window::paint_path). 받은 요소를 .absolute().left(0).top(0).w(W).h(H)로 놓으면 그 상자에 SVG로 그린다 */
export function paint_path(path, background) {
  const el = new El("path");
  el.paint = { path, color: typeof background === "string" ? background : "#000000" };
  return el;
}
// main.js는 window.paint_path로 부른다 (브라우저에서 window는 globalThis)
globalThis.paint_path = paint_path;

// ─── 입력칸 (InputState, Input) ──────────────────────────────────────────────

/** 키보드를 줄 입력칸들. 입력칸이 DOM에 놓인 뒤(그린 뒤)에 준다 */
const wantFocus = new Set();

class TextState {
  constructor(options = {}) {
    this.text = String(options?.value ?? "");
    this.placeholder = String(options?.placeholder ?? "");
    this.sel = null;
    this.node = null;
    this.masked = false;
    this.released = false;
    this.listeners = new Map();
  }
  value() {
    return this.text;
  }
  content() {
    return { text: this.text, tokens: [] };
  }
  tokens() {
    return [];
  }
  set_value(next) {
    this.text = typeof next === "string" ? next : String(next?.text ?? "");
    if (this.node && this.node.value !== this.text) this.node.value = this.text;
  }
  replace(text) {
    const r = this.selected_range();
    this.set_value(this.text.slice(0, r.start) + text + this.text.slice(r.end));
    const at = r.start + String(text).length;
    this.set_selected_range({ start: at, end: at });
  }
  /** 고른 범위. 입력칸이 아직 키보드를 받기 전이면 기억해 두었다가 키보드를 줄 때 놓는다 */
  set_selected_range(range) {
    this.sel = { start: range.start, end: range.end };
    const n = this.node;
    if (n?.isConnected && document.activeElement === n) n.setSelectionRange(range.start, range.end);
  }
  selected_range() {
    const n = this.node;
    if (n?.isConnected && document.activeElement === n) return { start: n.selectionStart ?? 0, end: n.selectionEnd ?? 0 };
    return this.sel ?? { start: this.text.length, end: this.text.length };
  }
  on(event, handler) {
    if (typeof handler !== "function") return false;
    const list = this.listeners.get(event) ?? [];
    list.push(handler);
    this.listeners.set(event, list);
    return true;
  }
  emit(event, payload) {
    if (this.released) return;
    const cx = contextFor({ stopped: false });
    for (const f of this.listeners.get(event) ?? []) call(f, payload, cx);
  }
  focus() {
    if (this.released) return;
    wantFocus.add(this);
    giveFocus();
  }
  blur() {
    if (this.node && document.activeElement === this.node) this.node.blur();
  }
  set_masked(masked) {
    this.masked = Boolean(masked);
    if (this.node) this.node.type = this.masked ? "password" : "text";
  }
  set_loading() {}
  set_step() {}
  set_min() {}
  set_max() {}
  release() {
    this.released = true;
    this.listeners.clear();
    wantFocus.delete(this);
    return true;
  }
}

export const InputState = { new: (options) => new TextState(options) };

function makeInput(state) {
  const el = new El("input");
  el.state = state ?? null;
  return el;
}

/** 입력칸의 틀. Input.new(state)와 Input(state) 둘 다 된다 */
export const Input = Object.assign((state) => makeInput(state), { new: makeInput });

/** 키보드를 기다리는 입력칸이 DOM에 놓였으면 키보드를 주고, 기억해 둔 선택을 놓는다 */
function giveFocus() {
  if (typeof document === "undefined") return;
  for (const s of wantFocus) {
    if (s.released) {
      wantFocus.delete(s);
      continue;
    }
    const n = s.node;
    if (!n?.isConnected || n.__state !== s) continue;
    wantFocus.delete(s);
    n.focus({ preventScroll: true });
    if (s.sel) n.setSelectionRange(s.sel.start, s.sel.end);
  }
}

// ─── View, cx ────────────────────────────────────────────────────────────────

/** 칸의 바탕 클래스. init(props, cx)는 한 번, render(cx)는 cx.notify()로 다시 그릴 때마다 */
export class View {
  constructor(props) {
    this.props = props;
  }
}

/** 이 패널에 올린 칸 (패널 하나에 하나) */
let app = null;

function call(f, ...args) {
  try {
    return f(...args);
  } catch (e) {
    console.error(e);
    return undefined;
  }
}

const timer = {
  /** handler를 ms 뒤에 한 번 */
  after(ms, handler) {
    let done = false;
    const id = setTimeout(() => {
      done = true;
      call(handler, ASYNC);
    }, Math.max(0, Number(ms) || 0));
    return { cancel: () => { clearTimeout(id); done = true; }, is_done: () => done };
  },
  /** handler를 ms마다. 간격은 앞 호출이 끝난 때부터 잰다 (늦어지면 쌓지 않고 밀린다) */
  every(ms, handler) {
    let stopped = false, id = 0;
    const wait = Math.max(1, Number(ms) || 1);
    const tick = () => {
      if (stopped) return;
      call(handler, ASYNC);
      if (!stopped) id = setTimeout(tick, wait);
    };
    id = setTimeout(tick, wait);
    return { cancel: () => { stopped = true; clearTimeout(id); }, is_done: () => stopped };
  },
};

/** body(cx)를 지금 이벤트가 끝난 뒤에 돌린다 (GPUI의 spawn이 앞 실행기에 맡기듯). 실패는 알린다 */
function spawn(body) {
  let done = false;
  queueMicrotask(() => {
    Promise.resolve()
      .then(() => body(ASYNC))
      .catch((e) => console.error(e))
      .finally(() => { done = true; });
  });
  return { cancel() {}, is_done: () => done };
}

function writeClipboard(text) {
  const s = String(text ?? "");
  const fallback = () => {
    const ta = document.createElement("textarea");
    ta.value = s;
    ta.style.cssText = "position:fixed;left:-9999px;top:0;opacity:0";
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand("copy");
    } catch {
      // 못 했으면 그만둔다
    }
    ta.remove();
  };
  try {
    if (navigator.clipboard?.writeText) navigator.clipboard.writeText(s).catch(fallback);
    else fallback();
  } catch {
    fallback();
  }
}

/** 주소를 기본 브라우저로 연다 (Orca 패널은 네트워크를 쓰지 못해서 Orca가 연다. 웹 보기는 새 탭으로) */
function openUrl(url) {
  const host = globalThis.orca?.host;
  if (host?.call) host.call("shell.openExternal", { url: String(url) }).catch((e) => console.error(e));
  else globalThis.open?.(String(url), "_blank", "noopener");
}

/** 처리기에 주는 cx. d: 이벤트 한 번의 상태 ({ stopped }), 없으면 이벤트가 아닌 곳 (spawn, timer, init) */
function contextFor(d) {
  return {
    notify: () => schedule(),
    stop_propagation() {
      if (d) d.stopped = true;
    },
    propagate() {
      if (d) d.stopped = false;
    },
    phase: () => (d ? "event" : "task"),
    spawn,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, Number(ms) || 0))),
    timer,
    write_to_clipboard: writeClipboard,
    read_from_clipboard: () => undefined,
    open_url: openUrl,
    theme: () => ({}),
    bind_keys: () => 0,
    focus_handle: () => ({ focus() {}, is_focused: () => false, release: () => true }),
  };
}

/** init, spawn, timer가 받는 cx (await를 넘어 써도 된다) */
const ASYNC = contextFor(null);

/** render가 받는 cx. GPUI는 그리는 중에 notify를 부르면 던지지만, 여기서는 알리고 다음 프레임에 다시 그린다 */
const RENDER_CX = { ...ASYNC, notify: () => { console.warn("gpui.js: cx.notify() during render"); schedule(); } };

// ─── 그리기 ──────────────────────────────────────────────────────────────────

const BASE_CSS = `
.g{box-sizing:border-box;position:relative;border:0 solid transparent;margin:0;padding:0;user-select:none;-webkit-user-select:none;pointer-events:none}
.gx{pointer-events:auto}
img.g{display:block;-webkit-user-drag:none}
.gi{background-color:currentColor;-webkit-mask-repeat:no-repeat;mask-repeat:no-repeat;-webkit-mask-position:center;mask-position:center;-webkit-mask-size:contain;mask-size:contain}
svg.gp{display:block;overflow:visible;pointer-events:none}
input.gt{display:block;font:inherit;color:inherit;line-height:normal;height:2.2em;padding:0 8px;border:1px solid var(--orca-input,#8886);border-radius:6px;background:var(--orca-background,transparent);outline:none;min-width:0;user-select:text;-webkit-user-select:text}
input.gt:focus{border-color:var(--orca-ring,#4c8dff);box-shadow:0 0 0 2px color-mix(in srgb,var(--orca-ring,#4c8dff) 22%,transparent)}
input.gt::placeholder{color:var(--orca-muted-foreground,#8889)}
.groot{line-height:1.618;white-space:pre-line;overflow-wrap:break-word}
@keyframes gpui-spin{to{transform:rotate(360deg)}}
.gpui-tip{position:fixed;z-index:2147483647;pointer-events:none;max-width:min(360px,calc(100vw - 16px));padding:5px 8px;border-radius:6px;border:1px solid var(--orca-border,#8884);background:var(--orca-popover,var(--orca-background,#1f1f1f));color:var(--orca-popover-foreground,var(--orca-foreground,#e6e6e6));font-size:11px;line-height:1.45;white-space:pre-wrap;overflow-wrap:break-word;box-shadow:0 4px 14px #0000002e}
`;
const BASE_CLASS = { div: "g", icon: "g gi", img: "g", path: "g gp", input: "g gt gx" };
/** 마우스가 닿는 처리기 (이것이 있는 요소만 마우스를 받는다) */
const POINTER = /^(click|hover|move|wheel|down:|up:)/;

/**
 * GPUI는 처리기·마우스 올림 스타일·커서·말풍선·스크롤이 있는 요소만 마우스를 받는다 (hitbox). 나머지는 마우스가 지나간다.
 * 그래서 겹친 요소 중 뒤에 그린 요소가 아무것도 안 하면 앞 요소가 누름을 받는다 (기록 칸 경계처럼 음수 여백으로 겹친 것)
 */
function interactive(d) {
  if (d.hoverStyle || d.activeStyle || d.tip || d.style.cursor) return true;
  if (d.style["overflow-x"] === "auto" || d.style["overflow-y"] === "auto") return true;
  if (d.on) for (const k in d.on) if (POINTER.test(k)) return true;
  return false;
}

/** 마우스 올림·누름 스타일과 맥박 애니메이션의 CSS 규칙. 같은 스타일은 한 규칙을 같이 쓴다 */
let sheet = null;
const rules = new Map();

function ensureSheet() {
  if (sheet) return;
  const base = document.createElement("style");
  base.id = "gpui-base";
  base.textContent = BASE_CSS;
  const dynamic = document.createElement("style");
  dynamic.id = "gpui-rules";
  document.head.append(base, dynamic);
  sheet = dynamic.sheet;
}

function ruleClass(style, pseudo) {
  const body = Object.entries(style).map(([k, v]) => `${k}:${v}!important`).join(";");
  const key = `${pseudo}{${body}}`;
  let name = rules.get(key);
  if (!name) {
    name = `g${pseudo === ":hover" ? "h" : "a"}${rules.size}`;
    sheet.insertRule(`.${name}${pseudo}{${body}}`, sheet.cssRules.length);
    rules.set(key, name);
  }
  return name;
}

/** 맥박(loop)의 애니메이션. 투명도만 오간다 (main.js가 쓰는 것) */
function loopAnimation(l) {
  if (l.property !== "opacity") return null;
  const key = `@loop opacity ${l.from} ${l.to}`;
  let name = rules.get(key);
  if (!name) {
    name = `gl${rules.size}`;
    sheet.insertRule(`@keyframes ${name}{0%,100%{opacity:${l.from}}50%{opacity:${l.to}}}`, sheet.cssRules.length);
    rules.set(key, name);
  }
  return `${name} ${l.period}ms ease-in-out infinite`;
}

/** 다시 그릴 때까지 살아 있는 DOM 중 따로 챙길 것들. 그린 뒤 DOM에서 빠진 것은 놓는다 */
const sized = new Set();
const outside = new Set();
const windowMoves = new Set();
const windowUps = new Set();
const spinners = new Set();
let resizeObserver = null;

function createNode(kind) {
  let n;
  if (kind === "path") {
    n = document.createElementNS(SVGNS, "svg");
    n.appendChild(document.createElementNS(SVGNS, "path"));
  } else if (kind === "img") {
    n = document.createElement("img");
    n.draggable = false;
    n.alt = "";
  } else if (kind === "input") {
    n = document.createElement("input");
    n.type = "text";
    n.spellcheck = false;
    n.autocomplete = "off";
    bindInput(n);
  } else {
    n = document.createElement("div");
  }
  n.__kind = kind;
  n.__st = {};
  n.__cls = "";
  return n;
}

function bindInput(n) {
  n.addEventListener("input", () => {
    const s = n.__state;
    if (!s || s.released) return;
    s.text = n.value;
    s.emit("change", {});
  });
  n.addEventListener("keydown", (e) => {
    const s = n.__state;
    // 한글처럼 조합 중인 Enter는 글자를 마무리하는 것이라 보내지 않는다
    if (!s || e.key !== "Enter" || e.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    s.text = n.value;
    s.emit("submit", { shift: e.shiftKey, secondary: e.metaKey || e.ctrlKey });
  });
  n.addEventListener("focus", () => n.__state?.emit("focus", {}));
  n.addEventListener("blur", () => n.__state?.emit("blur", {}));
}

function setStyle(n, st) {
  const prev = n.__st;
  const style = n.style;
  for (const k in prev) if (!(k in st)) style.removeProperty(k);
  for (const k in st) if (prev[k] !== st[k]) style.setProperty(k, st[k]);
  n.__st = st;
}

function setAttr(n, name, value) {
  if (value === null || value === undefined) {
    if (n.hasAttribute(name)) n.removeAttribute(name);
  } else if (n.getAttribute(name) !== value) n.setAttribute(name, value);
}

/** 설명 d에 맞춰 DOM n을 고친다. 종류가 다르거나 없으면 새로 만든다. 고친(만든) DOM을 돌려준다 */
function patch(n, d) {
  if (!n || n.__kind !== d.kind) n = createNode(d.kind);
  n.__key = d.key;

  let cls = BASE_CLASS[d.kind];
  if (d.kind !== "input" && interactive(d)) cls += " gx";
  if (d.hoverStyle) cls += ` ${ruleClass(d.hoverStyle, ":hover")}`;
  if (d.activeStyle) cls += ` ${ruleClass(d.activeStyle, ":active")}`;
  if (cls !== n.__cls) {
    n.setAttribute("class", cls);
    n.__cls = cls;
  }

  let st = d.style;
  if (d.spinMs || d.loops) {
    const anims = [d.spinMs ? `gpui-spin ${d.spinMs}ms linear infinite` : null, ...(d.loops ?? []).map(loopAnimation)].filter(Boolean);
    if (anims.length) st = { ...st, animation: anims.join(", ") };
  }
  setStyle(n, st);

  const had = n.__h;
  n.__h = d.on;
  if (d.on) register(n, d.on, had);
  n.__tip = d.tip;
  if (d.kind !== "path") setAttr(n, "aria-label", d.label);

  if (d.kind === "img") {
    if (n.__src !== d.src) {
      n.src = d.src;
      n.__src = d.src;
    }
  } else if (d.kind === "path") {
    paintPath(n, d.paint);
  } else if (d.kind === "input") {
    bindState(n, d.state);
  }

  if (d.frameList) {
    n.__frames = d.frameList;
    spinners.add(n);
    tickFrame(n, Date.now());
  } else {
    if (n.__frames) {
      n.__frames = null;
      n.__frame = undefined;
      spinners.delete(n);
    }
    if (d.kind === "div" || d.kind === "icon") reconcile(n, d.kids);
  }
  return n;
}

function paintPath(n, paint) {
  const el = n.firstChild;
  const p = paint?.path ?? { mode: "fill", d: "", width: 0, dash: null };
  const color = paint?.color ?? "#000000";
  setAttr(el, "d", p.d || null);
  const want = p.mode === "stroke"
    ? { fill: "none", stroke: color, "stroke-width": `${p.width}`, "stroke-dasharray": p.dash?.length ? p.dash.join(" ") : "none", "stroke-linejoin": "round" }
    : { fill: color, stroke: "none" };
  el.__st ??= {};
  setStyle(el, want);
}

function bindState(n, s) {
  if (n.__state === s) return;
  n.__state = s;
  if (!s) return;
  s.node = n;
  if (n.value !== s.text) n.value = s.text;
  n.placeholder = s.placeholder;
  n.type = s.masked ? "password" : "text";
}

/** 처리기에 따라 따로 챙길 DOM을 적는다 (크기 변화, 바깥 누름, 창의 마우스, 마우스 올림) */
function register(n, on, had) {
  if (on.size) {
    resizeObserver ??= new ResizeObserver(onResize);
    if (!n.__observed) {
      n.__observed = true;
      sized.add(n);
      resizeObserver.observe(n);
    } else if (!had?.size) {
      // 처리기가 새로 붙었다: 처음 크기를 다시 알린다
      n.__size = null;
      resizeObserver.unobserve(n);
      resizeObserver.observe(n);
    }
  }
  if (on.out) outside.add(n);
  if (on.wmove) windowMoves.add(n);
  for (const k in on) {
    if (k.startsWith("wup:")) {
      windowUps.add(n);
      break;
    }
  }
  if (on.hover && !n.__hoverBound) {
    n.__hoverBound = true;
    n.addEventListener("mouseenter", () => fireHover(n, true));
    n.addEventListener("mouseleave", () => fireHover(n, false));
  }
}

function fireHover(n, over) {
  const fs = n.__h?.hover;
  if (!fs) return;
  const cx = contextFor({ stopped: false });
  for (const f of fs) call(f, over, cx);
}

/** 크기 변화: 처음 크기와 바뀐 크기를 알린다 (테두리까지 잰 CSS 픽셀) */
function onResize(entries) {
  for (const e of entries) {
    const n = e.target;
    const fs = n.__h?.size;
    if (!fs || !n.isConnected) continue;
    const box = e.borderBoxSize?.[0];
    const size = box ? { width: box.inlineSize, height: box.blockSize } : { width: n.offsetWidth, height: n.offsetHeight };
    const last = n.__size;
    if (last && last.width === size.width && last.height === size.height) continue;
    n.__size = size;
    const cx = contextFor({ stopped: false });
    for (const f of fs) call(f, { ...size }, cx);
  }
}

/** 부모 p의 자식 DOM을 새 자식 설명들(kids)에 맞춘다. 다시 쓸 수 있는 DOM은 다시 쓰고, 순서를 맞추고, 남은 것은 뺀다 */
function reconcile(p, kids) {
  const old = Array.from(p.childNodes);
  const slots = matchChildren(
    old.map((n) => ({ kind: n.nodeType === 3 ? "#text" : n.__kind ?? "#other", key: n.__key ?? null })),
    kids.map((d) => (typeof d === "string" ? { kind: "#text", key: null } : { kind: d.kind, key: d.key })),
  );
  const used = new Set();
  const next = kids.map((d, i) => {
    const prev = slots[i] >= 0 ? old[slots[i]] : null;
    if (prev) used.add(prev);
    if (typeof d === "string") {
      if (prev) {
        if (prev.data !== d) prev.data = d;
        return prev;
      }
      return document.createTextNode(d);
    }
    return patch(prev, d);
  });
  for (const n of old) if (!used.has(n)) n.remove();
  // 이미 제자리인 것은 옮기지 않는다 (옮기면 입력칸이 키보드를 잃는다)
  let ref = p.firstChild;
  for (const n of next) {
    if (n === ref) ref = ref.nextSibling;
    else p.insertBefore(n, ref);
  }
}

/** 도는 글(frames): 모든 칸이 한 시계를 쓴다 */
let frameClock = 0;
function tickFrame(n, now) {
  const f = n.__frames;
  if (!f?.list.length) return;
  const i = Math.floor(now / f.ms) % f.list.length;
  if (n.__frame === i) return;
  n.__frame = i;
  n.textContent = f.list[i];
}
function runFrames() {
  if (frameClock || !spinners.size) return;
  frameClock = setInterval(() => {
    const now = Date.now();
    for (const n of spinners) {
      if (!n.isConnected || !n.__frames) spinners.delete(n);
      else tickFrame(n, now);
    }
    if (!spinners.size) {
      clearInterval(frameClock);
      frameClock = 0;
    }
  }, 30);
}

/** 그린 뒤: DOM에서 빠진 것을 놓고, 기다리던 입력칸에 키보드를 주고, 떠 있는 말풍선을 맞춘다 */
function afterRender() {
  for (const n of sized) {
    if (!n.isConnected) {
      resizeObserver?.unobserve(n);
      n.__observed = false;
      sized.delete(n);
    }
  }
  for (const set of [outside, windowMoves, windowUps]) for (const n of set) if (!n.isConnected) set.delete(n);
  runFrames();
  giveFocus();
  refreshTip();
}

function render() {
  if (!app) return;
  app.pending = false;
  cancelAnimationFrame(app.raf);
  clearTimeout(app.timeout);
  let out;
  try {
    out = app.view.render(RENDER_CX);
  } catch (e) {
    console.error(e);
    if (!app.container.firstChild) {
      const box = document.createElement("div");
      box.id = "boot-error";
      box.textContent = `muwi couldn't draw the task graph: ${e?.message ?? e}`;
      app.container.replaceChildren(box);
    }
    return;
  }
  const kids = [];
  pushKid(kids, out);
  try {
    reconcile(app.container, kids);
  } catch (e) {
    console.error(e);
  }
  afterRender();
}

/** 다음 프레임에 한 번 그린다. 패널이 가려져 프레임이 오지 않아도 조금 뒤에는 그린다 */
function schedule() {
  if (!app || app.pending) return;
  app.pending = true;
  app.raf = requestAnimationFrame(render);
  app.timeout = setTimeout(render, 100);
}

// ─── 이벤트 ──────────────────────────────────────────────────────────────────

const modifiersOf = (e) => ({ shift: e.shiftKey, control: e.ctrlKey, alt: e.altKey, platform: e.metaKey, function: false });

function boxOf(n) {
  const r = n.getBoundingClientRect();
  return { x: r.left, y: r.top, width: r.width, height: r.height };
}

/** 마우스 이벤트: position은 창 좌표, local_position과 bounds는 처리기가 붙은 요소의 상자 */
function mouseEvent(e, n, button) {
  const position = { x: e.clientX, y: e.clientY };
  const bounds = boxOf(n);
  const held = e.buttons & 1 ? "left" : e.buttons & 2 ? "right" : e.buttons & 4 ? "middle" : undefined;
  return {
    button, click_count: Math.max(1, e.detail || 1), position, local_position: { x: position.x - bounds.x, y: position.y - bounds.y }, bounds,
    modifiers: modifiersOf(e), pressed_button: held,
  };
}

/**
 * target부터 칸의 뿌리까지 올라가며 type의 처리기를 부른다 (GPUI의 bubble). stop_propagation()이면 그 요소에서 멈춘다.
 * visit(n): 지나간 요소마다 (누름이 닿은 요소를 적는다). 처리기를 하나라도 불렀으면 true
 */
function bubble(type, target, build, visit = null) {
  if (!app) return false;
  const d = { stopped: false };
  const cx = contextFor(d);
  let called = false;
  for (let n = target; n; n = n.parentNode) {
    visit?.(n);
    const fs = n.__h?.[type];
    if (fs) {
      const ev = build(n);
      for (const f of fs) call(f, ev, cx);
      called = true;
    }
    if (d.stopped || n === app.container) break;
  }
  return called;
}

/** 지난 왼쪽 누름이 닿은 요소들. 이 요소들만 그 누름으로 on_click을 받는다 */
let armed = null;
let bound = false;

function bindEvents(root) {
  // 바깥 누름은 누름이 요소에 닿기 전에 (capture) 알린다. GPUI처럼 요소의 상자로 본다
  // (마우스를 받지 않는 글을 눌러도 그 상자 안이면 바깥이 아니다: 입력칸 아래의 안내 글처럼)
  document.addEventListener("mousedown", (e) => {
    hideTip();
    for (const n of outside) {
      if (!n.isConnected) {
        outside.delete(n);
        continue;
      }
      const fs = n.__h?.out;
      if (!fs) continue;
      const ev = mouseEvent(e, n, BUTTONS[e.button] ?? "left");
      const b = ev.bounds;
      if (ev.position.x >= b.x && ev.position.x <= b.x + b.width && ev.position.y >= b.y && ev.position.y <= b.y + b.height) continue;
      const cx = contextFor({ stopped: false });
      for (const f of fs) call(f, ev, cx);
    }
  }, true);

  root.addEventListener("mousedown", (e) => {
    // GPUI는 포커스를 받지 않는 곳을 눌러도 입력칸의 키보드를 빼앗지 않는다 (DOM은 blur한다).
    // 입력칸을 닫을지는 칸이 정한다 (main.js의 on_mouse_down_out)
    const active = document.activeElement;
    if (active?.tagName === "INPUT" && active !== e.target && root.contains(active) && e.target?.tagName !== "INPUT") e.preventDefault();
    const button = BUTTONS[e.button] ?? "left";
    const reached = button === "left" ? new Set() : null;
    bubble(`down:${button}`, e.target, (n) => mouseEvent(e, n, button), reached ? (n) => reached.add(n) : null);
    if (reached) armed = reached;
  });

  root.addEventListener("mouseup", (e) => {
    const button = BUTTONS[e.button] ?? "left";
    bubble(`up:${button}`, e.target, (n) => mouseEvent(e, n, button));
  });

  root.addEventListener("click", (e) => {
    const reached = armed;
    armed = null;
    if (!app) return;
    const d = { stopped: false };
    const cx = contextFor(d);
    const ev = { click_count: Math.max(1, e.detail || 1), modifiers: modifiersOf(e) };
    for (let n = e.target; n; n = n.parentNode) {
      const fs = n.__h?.click;
      if (fs && (!reached || reached.has(n))) for (const f of fs) call(f, ev, cx);
      if (d.stopped || n === app.container) break;
    }
  });

  window.addEventListener("mousemove", (e) => {
    for (const n of windowMoves) {
      if (!n.isConnected) {
        windowMoves.delete(n);
        continue;
      }
      const fs = n.__h?.wmove;
      if (!fs) continue;
      const ev = mouseEvent(e, n, undefined);
      const cx = contextFor({ stopped: false });
      for (const f of fs) call(f, ev, cx);
    }
    if (root.contains(e.target)) bubble("move", e.target, (n) => mouseEvent(e, n, undefined));
  }, { passive: true });

  window.addEventListener("mouseup", (e) => {
    const button = BUTTONS[e.button] ?? "left";
    for (const n of windowUps) {
      const fs = n.isConnected ? n.__h?.[`wup:${button}`] : null;
      if (!fs) continue;
      const ev = mouseEvent(e, n, button);
      const cx = contextFor({ stopped: false });
      for (const f of fs) call(f, ev, cx);
    }
  });

  // 휠: GPUI의 delta는 내용이 움직이는 쪽이라 DOM의 deltaX·deltaY와 부호가 반대다 (휠을 위로 굴리면 +y)
  root.addEventListener("wheel", (e) => {
    hideTip();
    const k = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? window.innerHeight : 1;
    const used = bubble("wheel", e.target, (n) => {
      const ev = mouseEvent(e, n, undefined);
      return { delta: { x: -e.deltaX * k, y: -e.deltaY * k }, touch_phase: "moved", position: ev.position, local_position: ev.local_position, bounds: ev.bounds, modifiers: ev.modifiers };
    });
    // 처리기가 받은 휠은 그 처리기의 것이다 (바깥이 스크롤되거나 화면이 확대되지 않게)
    if (used) e.preventDefault();
  }, { passive: false });

  // 키: 키보드가 있는 요소부터 올라간다. 한글 조합 중인 키는 입력칸의 것이다
  const key = (type) => (e) => {
    if (!app || e.isComposing || e.keyCode === 229 || !root.contains(e.target)) return;
    const modifiers = modifiersOf(e);
    const ev = { key: keyName(e.key), keystroke: keystroke(e.key, modifiers), key_char: e.key.length === 1 ? e.key : undefined, modifiers, is_held: type === "keydown" ? e.repeat : undefined };
    bubble(type, e.target, () => ev);
  };
  document.addEventListener("keydown", key("keydown"));
  document.addEventListener("keyup", key("keyup"));

  root.addEventListener("mouseover", (e) => overTip(e.target));
  root.addEventListener("mouseleave", hideTip);
  window.addEventListener("blur", hideTip);
}

// ─── 말풍선 (tooltip) ────────────────────────────────────────────────────────

const tip = { node: null, timer: 0, box: null };

function tipOwner(target) {
  for (let n = target; n && app && n !== app.container.parentNode; n = n.parentNode) if (n.__tip) return n;
  return null;
}

function overTip(target) {
  const n = tipOwner(target);
  if (n === tip.node) return;
  hideTip();
  if (!n) return;
  tip.node = n;
  // GPUI처럼 반 초 머문 뒤에 띄운다
  tip.timer = setTimeout(() => showTip(n), 500);
}

function showTip(n) {
  if (!n.isConnected || !n.__tip) return;
  if (!tip.box) {
    tip.box = document.createElement("div");
    tip.box.className = "gpui-tip";
  }
  const box = tip.box;
  box.textContent = n.__tip;
  box.style.left = "0px";
  box.style.top = "0px";
  box.style.visibility = "hidden";
  document.body.appendChild(box);
  placeTip(n);
  box.style.visibility = "visible";
}

/** 요소 아래 가운데에, 창 안에 들어오게. 아래에 자리가 없으면 위에 */
function placeTip(n) {
  const box = tip.box;
  const r = n.getBoundingClientRect();
  const w = box.offsetWidth, h = box.offsetHeight;
  const left = Math.max(4, Math.min(window.innerWidth - w - 4, r.left + r.width / 2 - w / 2));
  let top = r.bottom + 6;
  if (top + h > window.innerHeight - 4) top = Math.max(4, r.top - h - 6);
  box.style.left = `${Math.round(left)}px`;
  box.style.top = `${Math.round(top)}px`;
}

function hideTip() {
  clearTimeout(tip.timer);
  tip.timer = 0;
  tip.node = null;
  tip.box?.remove();
}

/** 다시 그린 뒤: 말풍선의 요소가 없어졌으면 닫고, 글이 바뀌었으면 고친다 */
function refreshTip() {
  const n = tip.node;
  if (!n) return;
  if (!n.isConnected || !n.__tip) return hideTip();
  if (tip.box?.isConnected && tip.box.textContent !== n.__tip) {
    tip.box.textContent = n.__tip;
    placeTip(n);
  }
}

// ─── 올리기 ──────────────────────────────────────────────────────────────────

/**
 * 칸(View)을 container에 올린다: init(props, cx)를 한 번 부르고 그린다.
 * 돌려준 notify()는 다시 그리기를 다음 프레임에 한 번으로 모은다 (Herdr 흉내의 상태가 바뀌었을 때 부른다)
 */
export function mount(ViewClass, container) {
  ensureSheet();
  container.classList.add("groot");
  const view = new ViewClass({});
  app = { view, container, pending: false, raf: 0, timeout: 0 };
  if (!bound) {
    bound = true;
    bindEvents(container);
  }
  try {
    view.init?.({}, ASYNC);
  } catch (e) {
    console.error(e);
  }
  schedule();
  return { notify: schedule, view };
}
