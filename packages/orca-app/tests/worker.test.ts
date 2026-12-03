// Orca 플러그인 워커가 Orca의 답을 Herdr 모양으로 바꾸는 것: 키보드가 있는 터미널 짐작, 에이전트·칸 목록, 실행해도 되는 명령
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { commandLine, focusFrom, hostState, isMuwi, openPlaces, orcaCandidates } from '../app/muwi/worker.mjs';

const leaf = (tab: string, leafId: string, handle: string, active = false) => ({ type: 'terminal', handle, tabId: tab, leafId, connected: true, active });
/** orca terminal list --include-visual-layouts의 visualLayouts 모양 (작업 공간 하나에 탭 묶음 하나) */
const layout = (worktreeId: string, groupId: string, activeTabId: string, tabs: unknown[]) => ({ worktreeId, worktreePath: '/w', root: { type: 'group', groupId, activeTabId, tabs } });

test('키보드가 있는 터미널: 보이는 작업 공간의 고른 탭에서 고른 칸. 칸이 나뉘어 있어도 찾는다', () => {
  const tabs = [
    { tabId: 'tA', activeLeafId: 'l1', panes: leaf('tA', 'l1', 'term_a', true) },
    { tabId: 'tB', activeLeafId: 'l3', panes: { type: 'split', direction: 'horizontal', children: [leaf('tB', 'l2', 'term_b'), leaf('tB', 'l3', 'term_c', true)] } },
  ];
  const one = focusFrom([layout('repo::/w', 'g1', 'tB', tabs)], null);
  assert.equal(one.focused?.terminal, 'term_c');
  assert.equal(one.focused?.pane, 'tB:l3');
  // 작업 공간이 여럿이면 Orca가 보여 준다고 알린 작업 공간
  const two = [layout('repo::/w', 'g1', 'tA', tabs), layout('other::/o', 'g2', 'tX', [{ tabId: 'tX', activeLeafId: 'lx', panes: leaf('tX', 'lx', 'term_x', true) }])];
  assert.equal(focusFrom(two, 'other::/o').focused?.terminal, 'term_x');
  assert.equal(focusFrom(two, 'repo::/w').focused?.terminal, 'term_a');
  // Orca가 주는 id가 identity: 모양이라 레이아웃의 id와 달라도, 그 작업 공간의 터미널로 찾는다
  assert.equal(focusFrom(two, { id: 'identity:other', terminals: ['term_x'] }).focused?.terminal, 'term_x');
  assert.equal(focusFrom(two, { id: 'identity:repo', terminals: ['term_gone', 'term_b'] }).focused?.terminal, 'term_a');
  // 어느 작업 공간인지 모르면 짐작하지 않는다
  assert.equal(focusFrom(two, null).focused, null);
  // 고른 칸이 터미널이 아니면 (편집기 탭) 없다
  assert.equal(focusFrom([layout('repo::/w', 'g1', 'tE', [{ tabId: 'tE', activeLeafId: 'e1', panes: { type: 'editor', leafId: 'e1' } }])], null).focused, null);
});

test('탭 묶음이 여럿이면 고른 칸이 방금 바뀐 묶음에 키보드가 있다고 본다', () => {
  const g = (groupId: string, active: string) => ({ type: 'group', groupId, activeTabId: active, tabs: [
    { tabId: `${groupId}-1`, activeLeafId: 'a', panes: leaf(`${groupId}-1`, 'a', `term_${groupId}1`, true) },
    { tabId: `${groupId}-2`, activeLeafId: 'b', panes: leaf(`${groupId}-2`, 'b', `term_${groupId}2`, true) },
  ] });
  const at = (left: string, right: string) => [{ worktreeId: 'repo::/w', root: { type: 'split', children: [g('L', left), g('R', right)] } }];
  const first = focusFrom(at('L-1', 'R-1'), 'repo::/w');
  const moved = focusFrom(at('L-1', 'R-2'), 'repo::/w', first.picks);
  assert.equal(moved.focused?.terminal, 'term_R2');
  // 그대로면 지난번 묶음에 남는다
  assert.equal(focusFrom(at('L-1', 'R-2'), 'repo::/w', moved.picks).focused?.terminal, 'term_R2');
});

test('Herdr 모양의 상태: 붙어 있는 터미널만, 에이전트 상태는 칸 키로 잇고 waiting은 blocked', () => {
  const terms = [
    { handle: 'term_a', tabId: 't1', leafId: 'l1', worktreeId: 'repo::/w', worktreePath: '/w/repo', title: 'claude', connected: true },
    { handle: 'term_b', tabId: 't1', leafId: 'l2', worktreeId: 'repo::/w', worktreePath: '/w/repo', title: 'zsh', connected: true },
    { handle: 'term_gone', tabId: 't2', leafId: 'l3', connected: false },
  ];
  const s = hostState(terms, new Map([['t1:l1', { state: 'waiting', title: 'Fix it', agent: 'claude' }]]), { terminal: 'term_a' });
  assert.deepEqual(s.agents.map(a => [a.address, a.status, a.title, a.focused, a.space_name]), [['term_a', 'blocked', 'Fix it', true, 'repo']]);
  assert.deepEqual(s.panes.map(p => [p.pane, p.terminal, p.status, p.program.agent]), [['t1:l1', 'term_a', 'blocked', true], ['t1:l2', 'term_b', null, false]]);
  assert.deepEqual(s.terminals.map(t => t.address), ['term_a', 'term_b']);
  assert.equal(s.focused?.agent, 'term_a');
});

test('패널이 실행해 달라는 것은 ~/.local/bin/muwi뿐이다', () => {
  assert.equal(isMuwi('/h/.local/bin/muwi', ['board'], '/h/.local/bin/muwi'), true);
  assert.equal(isMuwi('/bin/sh', ['-c', 'rm -rf ~'], '/h/.local/bin/muwi'), false);
  assert.equal(isMuwi('/h/.local/bin/muwi2', [], '/h/.local/bin/muwi'), false);
});

test('새 탭에서 칠 명령: 그 폴더에서 프로그램을 그대로 실행한다', { skip: process.platform === 'win32' ? 'bash가 없을 수 있다' : false }, () => {
  const args = ['이어서 해줘\n둘째 줄!', "it's"];
  const r = spawnSync('bash', ['-c', commandLine([process.execPath, '-e', 'console.log(JSON.stringify([process.cwd(), ...process.argv.slice(1)]))', ...args], '/')], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), ['/', ...args]);
});

test('Orca CLI는 워커를 띄운 Orca 앱에 든 것을 먼저 찾는다', () => {
  const list = orcaCandidates({}, '/Applications/Orca.app/Contents/MacOS/Orca', 'darwin');
  assert.equal(list[0], '/Applications/Orca.app/Contents/Resources/bin/orca');
  assert.equal(orcaCandidates({ MUWI_ORCA: '/fake/orca.cjs' }, '/x', 'linux')[0], '/fake/orca.cjs');
});

test('새 탭을 열 곳: 그 폴더를 담은 작업 공간, 보이는 작업 공간, 터미널이 있는 작업 공간 순서 (같은 곳은 한 번)', () => {
  const terms = [{ worktreeId: 'r::/a' }, { worktreeId: 'r::/b' }, { worktreeId: 'r::/a' }, {}];
  assert.deepEqual(openPlaces('/w/x', 'r::/b', terms), ['path:/w/x', 'id:r::/b', 'id:r::/a']);
  assert.deepEqual(openPlaces(null, null, terms), ['id:r::/a', 'id:r::/b']);
  assert.deepEqual(openPlaces(null, null, []), []);
});
