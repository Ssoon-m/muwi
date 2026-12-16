// HTML 화면용 GPUI 흉내 (dom/gpui.js, Orca 패널과 웹 보기가 쓴다). 화면 없이 요소가 모으는 스타일·자식, 경로, 키 이름, 자식 맞추기만 본다
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { asset, div, h_flex, image, Input, InputState, keyName, keystroke, length, matchChildren, paint_path, PathBuilder, svg, v_flex } from '../dom/gpui.js';

const MAIN = path.resolve(import.meta.dirname, '..', 'ui', 'main.js');

test('길이: 숫자는 px, 글은 그대로, 숫자가 아니면 두지 않는다', () => {
  assert.equal(length(12), '12px');
  assert.equal(length(10.5), '10.5px');
  assert.equal(length(1 / 3), '0.333px');
  assert.equal(length('42%'), '42%');
  assert.equal(length('auto'), 'auto');
  assert.equal(length(Number.NaN), null);
  assert.equal(div().left(Number.NaN).style.left, undefined);
});

test('그림 파일은 플러그인 폴더에 한데 놓인 이름으로 부른다', () => {
  assert.equal(asset('mods/muwi/pin.svg'), './pin.svg');
  assert.equal(asset('mods/workspace-chrome/spinner.svg'), './spinner.svg');
  assert.equal(asset('/abs/icon.png'), '/abs/icon.png');
  assert.equal(svg('mods/muwi/arc.svg').style['mask-image'], 'url("./arc.svg")');
  assert.equal(image('mods/muwi/x.png').src, './x.png');
});

test('div는 배치가 없고(block), h_flex는 가로에 세로 가운데, v_flex는 세로', () => {
  assert.deepEqual(div().style, {});
  assert.deepEqual(h_flex().style, { display: 'flex', 'flex-direction': 'row', 'align-items': 'center' });
  assert.deepEqual(v_flex().style, { display: 'flex', 'flex-direction': 'column' });
  // 바꿔 둔 정렬은 뒤에 부른 것이 이긴다
  assert.equal(h_flex().items_start().style['align-items'], 'flex-start');
});

test('스타일 메서드: GPUI(Tailwind)의 뜻 그대로', () => {
  const s = div().flex_1().min_w(0).truncate().px(8).py(6).rounded_full().border(1.5).border_color('#ff000080').text_size(12.5).text_color('#eeeeee').style;
  assert.equal(s['flex-grow'], '1');
  assert.equal(s['flex-shrink'], '1');
  assert.equal(s['flex-basis'], '0%');
  assert.equal(s['min-width'], '0px');
  assert.equal(s['white-space'], 'nowrap');
  assert.equal(s['text-overflow'], 'ellipsis');
  assert.equal(s['overflow-x'], 'hidden');
  assert.equal(s['padding-left'], '8px');
  assert.equal(s['padding-top'], '6px');
  assert.equal(s['border-top-left-radius'], '9999px');
  assert.equal(s['border-left-width'], '1.5px');
  assert.equal(s['border-color'], '#ff000080');
  assert.equal(s['font-size'], '12.5px');
  assert.equal(s.color, '#eeeeee');
  // flex_none은 늘지도 줄지도 않는다 (기준 크기는 그대로)
  assert.deepEqual(div().flex_none().style, { 'flex-grow': '0', 'flex-shrink': '0' });
  assert.deepEqual(div().size_full().style, { width: '100%', height: '100%' });
  assert.equal(div().border_1().style['border-bottom-width'], '1px');
  assert.equal(div().border_t(1).style['border-top-width'], '1px');
  assert.equal(div().border_t(1).style['border-bottom-width'], undefined);
  // 맨 숫자의 줄 높이는 배수, 글은 길이
  assert.equal(div().line_height(1.45).style['line-height'], '1.45');
  assert.equal(div().line_height('14px').style['line-height'], '14px');
  assert.equal(div().absolute().left(0).top('40%').style.top, '40%');
});

test('한 축만 넘기면 다른 축은 자른다 (정해 둔 축은 그대로)', () => {
  const y = v_flex().overflow_y_scrollbar().style;
  assert.equal(y['overflow-y'], 'auto');
  assert.equal(y['overflow-x'], 'hidden');
  assert.equal(y['scrollbar-width'], 'thin');
  const both = div().overflow_x_scrollbar().overflow_y_scrollbar().style;
  assert.equal(both['overflow-x'], 'auto');
  assert.equal(both['overflow-y'], 'auto');
});

test('마우스 올림·누름 스타일은 따로 모은다', () => {
  const el = div().bg('#111111').hover((s) => s.bg('#222222').text_color('#ffffff')).hover((s) => { s.border_color('#333333'); });
  assert.equal(el.style['background-color'], '#111111');
  assert.deepEqual(el.hoverStyle, { 'background-color': '#222222', color: '#ffffff', 'border-color': '#333333' });
  assert.deepEqual(div().active((s) => s.opacity(0.5)).activeStyle, { opacity: '0.5' });
});

test('자식: 글·숫자는 글로, null은 빼고, children은 차례대로. when·map은 이어 부른다', () => {
  const a = div().id('a');
  const el = div().child('hello').child(3).child(null).child(undefined).child(a).children([div(), 'x', null]);
  assert.deepEqual(el.kids.map((k: any) => (typeof k === 'string' ? k : k.kind)), ['hello', '3', 'div', 'div', 'x']);
  assert.equal(el.kids[2], a);
  assert.equal(a.key, 'a');
  assert.equal(div().when(false, (e: any) => e.w(1)).style.width, undefined);
  assert.equal(div().when(true, (e: any) => e.w(1)).style.width, '1px');
  // 가지가 아무것도 돌려주지 않아도 그 요소로 이어 간다
  assert.equal(div().when(true, (e: any) => { e.w(2); }).style.width, '2px');
  assert.equal(div().map((e: any) => e.h(3)).style.height, '3px');
});

test('처리기는 종류마다 단 순서대로 모으고, 누름·뗌은 단추별로', () => {
  const f = () => {}, g = () => {};
  const el = div().on_click(f).on_click(g).on_mouse_down('left', f).on_mouse_up('left', g).on_size_change(f).on_mouse_down_out(g).on_window_mouse_move(f);
  assert.deepEqual(el.on.click, [f, g]);
  assert.deepEqual(el.on['down:left'], [f]);
  assert.deepEqual(el.on['up:left'], [g]);
  assert.deepEqual(el.on.size, [f]);
  assert.deepEqual(el.on.out, [g]);
  assert.deepEqual(el.on.wmove, [f]);
  const anim = div().spin(900).frames(['a', 'b'], 90).loop('opacity', { from: 0.05, to: 0.2, period: 1200 }).tooltip('tip');
  assert.equal(anim.spinMs, 900);
  assert.deepEqual(anim.frameList, { list: ['a', 'b'], ms: 90 });
  assert.deepEqual(anim.loops, [{ property: 'opacity', from: 0.05, to: 0.2, period: 1200 }]);
  assert.equal(anim.tip, 'tip');
});

test('흉내 내지 않은 메서드는 아무것도 하지 않고 이어 간다 (한 번만 알린다)', (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const el = div().some_future_style().another_one(3).w(4);
  div().some_future_style();
  assert.equal(el.style.width, '4px');
  assert.equal(warn.mock.callCount(), 2);
  // 요소는 then이 없어 약속(Promise)으로 보이지 않는다
  assert.equal((div() as any).then, undefined);
});

test('main.js가 요소에 부르는 GPUI 메서드는 모두 직접 흉내 낸다', () => {
  const code = fs.readFileSync(MAIN, 'utf8');
  const called = new Set([...code.matchAll(/\.([a-z][a-z0-9_]*)\(/g)].map((m) => m[1]));
  // 요소가 아닌 것에 부르는 snake_case: cx, InputState, PathBuilder, window
  const notElement = new Set(['stop_propagation', 'write_to_clipboard', 'open_url', 'set_selected_range', 'set_value', 'paint_path', 'move_to', 'line_to', 'curve_to', 'add_polygon', 'dash_array']);
  const words = ['child', 'children', 'when', 'map', 'id', 'bg', 'gap', 'h', 'w', 'p', 'px', 'py', 'pt', 'pb', 'mx', 'mt', 'mb', 'ml', 'mr', 'size', 'rounded', 'border', 'flex', 'hover', 'tooltip', 'truncate', 'absolute', 'relative', 'left', 'top', 'right', 'bottom', 'spin', 'frames', 'loop'];
  const own = new Set(Object.getOwnPropertyNames(Object.getPrototypeOf(div())));
  const missing = [...called].filter((name) => ((name.includes('_') && !notElement.has(name)) || words.includes(name)) && !own.has(name));
  assert.deepEqual(missing, []);
});

test('경로: 선과 2차 곡선(조절점이 먼저), 닫힌 다각형, 점선', () => {
  const p = PathBuilder.stroke(1.3).move_to(0, 0).line_to(10.004, 5).curve_to(20, 5, 15, 0).dash_array([5, 4]).build();
  assert.equal(p.mode, 'stroke');
  assert.equal(p.width, 1.3);
  assert.equal(p.d, 'M0 0 L10 5 Q15 0 20 5');
  assert.deepEqual(p.dash, [5, 4]);
  const tri = PathBuilder.fill().add_polygon([[0, 0], [4, 2], [0, 4]], true).build();
  assert.equal(tri.d, 'M0 0 L4 2 L0 4 Z');
  assert.equal(tri.mode, 'fill');
  const el = paint_path(tri, '#00ff00cc').absolute().left(0).top(0).w(100).h(50);
  assert.equal(el.kind, 'path');
  assert.equal(el.paint.color, '#00ff00cc');
  assert.equal(el.style.width, '100px');
  // main.js는 window.paint_path로 부른다
  assert.equal((globalThis as any).paint_path, paint_path);
});

test('입력칸 상태: 값, 바꾸기, 고른 범위, 이벤트', () => {
  const s = InputState.new({ value: '작업 제목', placeholder: 'Task title' });
  assert.equal(s.value(), '작업 제목');
  assert.equal(s.placeholder, 'Task title');
  s.set_selected_range({ start: 0, end: 2 });
  assert.deepEqual(s.selected_range(), { start: 0, end: 2 });
  s.replace('새');
  assert.equal(s.value(), '새 제목');
  const got: string[] = [];
  assert.equal(s.on('submit', (_e: unknown, cx: any) => { got.push('submit'); assert.equal(typeof cx.notify, 'function'); }), true);
  s.emit('submit', {});
  s.release();
  s.emit('submit', {});
  assert.deepEqual(got, ['submit']);
  const el = Input.new(s).w_full().text_size(12);
  assert.equal(el.kind, 'input');
  assert.equal(el.state, s);
  assert.equal(Input(s).state, s);
});

test('키 이름: GPUI가 쓰는 이름과 묶음', () => {
  assert.equal(keyName('Escape'), 'escape');
  assert.equal(keyName('Enter'), 'enter');
  assert.equal(keyName('ArrowUp'), 'up');
  assert.equal(keyName('A'), 'a');
  assert.equal(keystroke('s', { control: false, alt: false, shift: true, platform: true, function: false }), 'shift-cmd-s');
  assert.equal(keystroke('Escape', { control: false, alt: false, shift: false, platform: false, function: false }), 'escape');
});

test('자식 맞추기: id는 id로, id 없는 것은 같은 종류끼리 자리 순서로', () => {
  const old = [
    { kind: '#text', key: null }, { kind: 'div', key: 'a' }, { kind: 'div', key: null }, { kind: 'path', key: null }, { kind: 'div', key: 'b' }, { kind: 'div', key: null },
  ];
  // 앞에 조건부 자식이 끼어도 id 있는 자식은 제 DOM을 찾는다. id 없는 div는 앞에서부터
  assert.deepEqual(matchChildren(old, [
    { kind: 'div', key: 'new' }, { kind: 'div', key: 'b' }, { kind: 'div', key: null }, { kind: 'div', key: 'a' }, { kind: '#text', key: null }, { kind: 'div', key: null }, { kind: 'div', key: null },
  ]), [-1, 4, 2, 1, 0, 5, -1]);
  // 종류가 다르면 쓰지 않는다 (id가 같아도)
  assert.deepEqual(matchChildren([{ kind: 'div', key: 'x' }, { kind: 'icon', key: null }], [{ kind: 'input', key: 'x' }, { kind: 'div', key: null }]), [-1, -1]);
  // 같은 id가 둘이면 하나만 쓴다
  assert.deepEqual(matchChildren([{ kind: 'div', key: 'x' }, { kind: 'div', key: 'x' }], [{ kind: 'div', key: 'x' }, { kind: 'div', key: 'x' }]), [0, -1]);
});

test('main.js가 읽을 수 있는 board 형식 판(BOARD_FORMAT)은 코어의 BOARD_VERSION과 같고, 더 새 형식은 그리지 않고 알린다', () => {
  const main = fs.readFileSync(MAIN, 'utf8');
  const board = fs.readFileSync(path.resolve(import.meta.dirname, '..', '..', 'core', 'src', 'board.ts'), 'utf8');
  const format = /const BOARD_FORMAT = (\d+);/.exec(main)?.[1];
  assert.ok(format, 'main.js에 BOARD_FORMAT이 없다');
  assert.equal(format, /export const BOARD_VERSION = (\d+);/.exec(board)?.[1]);
  assert.match(main, /data\.version > BOARD_FORMAT/);
  // 그 오류에는 흉내 모듈이 준 형식 안내(newerHint)를 붙인다 (실패 안내 hint가 아니다)
  assert.match(main, /r\.newerHint/);
});
