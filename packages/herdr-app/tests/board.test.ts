// Herdr 앱 보기: 그래프 칸이 읽는 board(코어의 명령에 보기가 더한 값), 화면 설정(config layout), muwi setup이 넣는 그래프 칸.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { setTerminals, setViews } from '@muwi/core/plugins';
import { readInstall, removeSetup, runSetup } from '@muwi/core/setup';
import herdr from '@muwi/herdr/terminals';
import herdrApp from '../src/view.ts';
import { PLACE_VERSION } from '../src/screen.ts';

/** @muwi/herdr-app의 muwi 명령: Herdr 터미널 연결과 Herdr 앱 보기를 붙인 muwi */
const CLI = path.resolve(import.meta.dirname, '../bin/muwi.js');
const VIEW = path.resolve(import.meta.dirname, '../src/view.ts');
const TERMINALS = fileURLToPath(import.meta.resolve('@muwi/herdr/terminals'));
/** 코어(@muwi/core)가 깔린 곳 */
const CORE = path.dirname(fileURLToPath(import.meta.resolve('@muwi/core/package.json')));

const PLAN = JSON.stringify({
  title: '연수원명 클릭 시 상세 이동',
  nodes: [
    { id: 'read', title: '티켓 읽기' },
    { id: 'impl', title: '구현', after: ['read'] },
    { id: 'check', title: '화면 확인', after: ['impl'] },
  ],
});

function bench() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muwi-board-'));
  const muwi = (args: string[], o: { session?: string; input?: string; env?: Record<string, string> } = {}) => {
    const env = { PATH: process.env.PATH ?? '', HOME: dir, MUWI_DIR: dir, MUWI_SESSION: o.session ?? 'lead', ...o.env };
    const r = spawnSync(process.execPath, [CLI, ...args], { env, input: o.input ?? '', encoding: 'utf8' });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  return { dir, muwi };
}

test('muwi board: 그래프 칸이 읽는 기록. 고른 작업의 그래프 배치와 읽은 skill을 함께 준다', () => {
  const { muwi } = bench();
  muwi(['plan', '--work', 'w', '--request', '작업해줘', PLAN]);
  muwi(['node', 'read', 'start']);
  muwi(['hook', '--from', 'claude'], { input: JSON.stringify({ session_id: 'lead', hook_event_name: 'PostToolUse', tool_name: 'Skill', tool_input: { skill: 'spec-reader' }, tool_response: { success: true } }) });
  muwi(['node', 'read', 'done', '요구사항 2건']);
  const board = JSON.parse(muwi(['board']).out);
  assert.equal(board.works[0].work, 'w');
  assert.equal(board.selected.work, 'w');
  assert.deepEqual(board.selected.layoutProblems, []);
  assert.equal(board.selected.layout.nodes.length, 3);
  assert.equal(board.selected.layout.edges.length, 2);
  assert.deepEqual(board.selected.nodes[0].skills, [{ skill: 'spec-reader', state: 'read', count: 1, via: 'tool' }]);
});

test('muwi board: 그래프 칸이 터미널과 작업을 잇도록 세션과 터미널을 알려 준다. 화면 안내는 muwi config layout으로 끈다', () => {
  const { muwi } = bench();
  // 계획을 낸 세션은 Herdr 터미널 t5에서 돈다. 다른 세션(t6)은 계획 없이 일한다
  muwi(['plan', '--work', 'w', '--request', '작업해줘', PLAN], { env: { HC_TERMINAL_ID: 't5' } });
  muwi(['hook', '--from', 'claude'], { session: 'other', env: { HC_TERMINAL_ID: 't6' }, input: JSON.stringify({ session_id: 'other', hook_event_name: 'SessionStart', source: 'startup' }) });
  // 사람을 기다리는 노드를 다른 세션이 맡고 있으면 그 세션의 터미널로 간다
  muwi(['node', 'impl', 'start', '--work', 'w'], { session: 'helper', env: { HC_TERMINAL_ID: 't7' } });
  muwi(['node', 'impl', 'wait', '어느 쪽?'], { session: 'helper', env: { HC_TERMINAL_ID: 't7' } });
  const board = JSON.parse(muwi(['board']).out);
  assert.equal(board.works[0].terminal, 't7');
  assert.deepEqual(
    board.sessions.map((s: any) => [s.key, s.terminal, s.work ?? null]).sort(),
    // 노드를 시작한 세션은 그 작업에 붙는다. 계획 없이 일하는 세션은 작업이 없다
    [['helper', 't7', 'w'], ['lead', 't5', 'w'], ['other', 't6', null]],
  );
  assert.equal(board.suggest, true);
  assert.match(muwi(['config']).out, /^layout\s+on/);
  assert.match(muwi(['config', 'layout', 'off']).out, /layout\s+off/);
  assert.match(muwi(['config', 'layout', 'maybe']).err, /사용법: muwi config \[layout\] on\|off/);
  assert.equal(JSON.parse(muwi(['board']).out).suggest, false);
});

test('muwi board: muwi layout이 옛 판의 배치로 만든 레이아웃이면 그 이름을 알려 준다 (그래프 칸이 다시 맞추자고 안내한다)', () => {
  const { dir, muwi } = bench();
  const record = (shape?: number) => fs.writeFileSync(path.join(dir, 'layout.json'), JSON.stringify({ name: 'muwi', base: 'main', hash: 'x', list: true, graph: true, at: '', ...(shape ? { shape } : {}) }));
  // 원래 레이아웃(main): 사이드바의 세로 묶음에 Spaces와 Agents
  const layouts = path.join(dir, '.config', 'herdr-app', 'layouts');
  fs.mkdirSync(layouts, { recursive: true });
  const main = (lists: string) => fs.writeFileSync(path.join(layouts, 'main.json'), JSON.stringify({ id: 'root', type: 'row', children: [
    { id: 'lists', type: lists, children: [{ id: 'spaces', type: 'block', content: { mod: 'spaces' } }, { id: 'agents', type: 'block', content: { mod: 'agents' } }] },
    { id: 'main', type: 'block', content: { tab: 'active' } },
  ] }));
  main('column');
  assert.equal(JSON.parse(muwi(['board']).out).oldPlace, undefined);
  record(2);
  assert.equal(JSON.parse(muwi(['board']).out).oldPlace, 'muwi');
  record();
  assert.equal(JSON.parse(muwi(['board']).out).oldPlace, 'muwi');
  record(PLACE_VERSION);
  assert.equal(JSON.parse(muwi(['board']).out).oldPlace, undefined);
  // Agents 칸을 위에 끼울 수 없는 레이아웃(탭 묶음)이면 맞춰도 사이드바가 그대로라 알리지 않는다
  record(2);
  main('stack');
  assert.equal(JSON.parse(muwi(['board']).out).oldPlace, undefined);
});

test('muwi setup: Herdr 앱이 있으면 그래프 칸을 넣고 연결과 보기의 경로를 적어 둔다. --remove로 뺀다', t => {
  // 불러온 경로를 적어 두면 muwi 명령과 훅이 같은 연결과 보기를 쓴다
  setTerminals(herdr, TERMINALS);
  setViews([herdrApp], [VIEW]);
  t.after(() => { setTerminals(null); setViews([]); });
  const home = (withApp: boolean) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muwi-home-'));
    if (withApp) fs.mkdirSync(path.join(dir, '.config', 'herdr-app', 'mods'), { recursive: true });
    return { dir, env: { HOME: dir } as NodeJS.ProcessEnv, records: path.join(dir, '.muwi') };
  };
  // Herdr 앱이 없으면 칸은 건너뛴다
  const none = home(false);
  const lines: string[] = [];
  const skipped = runSetup({ root: CORE, version: '0.1.0', dir: none.records, env: none.env, log: l => lines.push(l) });
  assert.match(lines.join('\n'), /Herdr 앱이 없어/);
  assert.deepEqual(skipped.views, [{ path: VIEW, package: '@muwi/herdr-app' }]);
  // 앱이 있으면 칸을 넣는다. 다시 해도 한 벌이다
  const h = home(true);
  runSetup({ root: CORE, version: '0.1.0', dir: h.records, env: h.env });
  runSetup({ root: CORE, version: '0.1.0', dir: h.records, env: h.env });
  const mod = path.join(h.dir, '.config', 'herdr-app', 'mods', 'muwi');
  assert.deepEqual(fs.readdirSync(mod).sort(), ['arc.svg', 'cards.js', 'focus.svg', 'lanes.js', 'main.js', 'mod.json', 'pin-on.svg', 'pin.svg', 'refs.js', 'seen.js', 'split.svg', 'terminal.svg', 'timeline.js']);
  assert.deepEqual([readInstall(h.records)!.terminals, readInstall(h.records)!.views], [[{ path: TERMINALS, package: '@muwi/herdr' }], [{ path: VIEW, package: '@muwi/herdr-app', installed: { mod } }]]);
  removeSetup(h.records);
  assert.equal(fs.existsSync(mod), false);
  assert.equal(readInstall(h.records), null);
});
