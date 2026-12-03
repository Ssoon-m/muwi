// Orca 플러그인 워커가 Orca의 답을 Herdr 모양으로 바꾸는 것: 키보드가 있는 터미널 짐작, 에이전트·칸 목록, 실행해도 되는 명령
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { commandLine, focusFrom, hostState, muwiProgram, openPlaces, orcaCandidates } from '../app/muwi/worker.mjs';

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
  const posix = { muwi: '/h/.local/bin/muwi', win: false };
  assert.equal(muwiProgram('/h/.local/bin/muwi', ['board'], posix), '/h/.local/bin/muwi');
  assert.equal(muwiProgram('/bin/sh', ['-c', 'rm -rf ~'], posix), null);
  assert.equal(muwiProgram('/h/.local/bin/muwi2', [], posix), null);
  assert.equal(muwiProgram('cmd.exe', ['/d', '/c', '/h/.local/bin/muwi', 'board'], posix), null);
});

test('Windows: cmd.exe /d /c muwi.cmd만 받고, cmd.exe는 시스템의 것을 쓰고, cmd가 명령으로 읽을 글자가 든 인자는 받지 않는다', () => {
  const muwi = 'C:\\Users\\u\\.local\\bin\\muwi.cmd';
  const comspec = 'C:\\Windows\\System32\\cmd.exe';
  const win = { muwi, win: true, comspec };
  assert.equal(muwiProgram('cmd.exe', ['/d', '/c', muwi, 'board', '--work', 'shop-1'], win), comspec);
  assert.equal(muwiProgram('C:\\WINDOWS\\system32\\CMD.EXE', ['/d', '/c', muwi, 'board'], win), comspec);
  // 다른 자리의 cmd.exe
  assert.equal(muwiProgram('C:\\tmp\\cmd.exe', ['/d', '/c', muwi, 'board'], win), null);
  // muwi.cmd가 아닌 것
  assert.equal(muwiProgram('cmd.exe', ['/d', '/c', 'calc'], win), null);
  // cmd가 명령으로 읽는 글자
  for (const bad of ['x&calc', 'a|b', 'a>b', '%PATH%', 'a^b', 'hi!', 'say "x"', 'a\nb']) {
    assert.equal(muwiProgram('cmd.exe', ['/d', '/c', muwi, 'title', bad], win), null, bad);
  }
});

test('새 탭에서 칠 명령: 어느 셸에서 쳐도 그 폴더에서 프로그램을 그대로 실행하고, 스크립트는 스스로 지워진다', { skip: process.platform === 'win32' ? 'sh가 없을 수 있다' : false }, () => {
  const args = ['이어서 해줘\n둘째 줄!', "it's"];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muwi-open-'));
  try {
    for (const shell of ['bash', 'zsh', 'sh', 'fish']) {
      if (spawnSync(shell, ['-c', 'true']).error) continue;
      const { command, file } = commandLine([process.execPath, '-e', 'console.log(JSON.stringify([process.cwd(), ...process.argv.slice(1)]))', ...args], '/', { dir, win: false });
      assert.doesNotMatch(command, /\n|\$'/);
      const r = spawnSync(shell, ['-c', command], { encoding: 'utf8' });
      assert.equal(r.status, 0, `${shell}: ${r.stderr}`);
      assert.deepEqual(JSON.parse(r.stdout), ['/', ...args], shell);
      assert.equal(fs.existsSync(file), false, shell);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  assert.throws(() => commandLine(['claude'], null, { dir, win: true }), /needs sh/);
});

test('새 탭에서 칠 명령: 프로그램을 찾지 못하면 까닭을 보이고 셸을 띄워 둔다 (터미널이 바로 닫히지 않는다)', { skip: process.platform === 'win32' ? 'sh가 없을 수 있다' : false }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muwi-open-'));
  try {
    const { command } = commandLine(['no-such-ai-tool', '--resume', 'x'], '/', { dir, win: false });
    // 셸 대신 바로 끝나는 프로그램을 띄운다
    const r = spawnSync('bash', ['-c', command], { encoding: 'utf8', env: { ...process.env, SHELL: '/usr/bin/true' } });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /couldn't find no-such-ai-tool/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Orca CLI는 워커를 띄운 Orca 앱에 든 것을 먼저 찾는다', () => {
  const list = orcaCandidates({}, '/Applications/Orca.app/Contents/MacOS/Orca', 'darwin');
  assert.equal(list[0], '/Applications/Orca.app/Contents/Resources/bin/orca');
  // Linux: 앱의 CLI는 orca-ide다. 맨 orca(GNOME 화면 낭독기일 수 있다)는 찾지 않는다
  const linux = orcaCandidates({}, '/opt/Orca/orca', 'linux');
  assert.equal(linux[0], '/opt/Orca/resources/bin/orca-ide');
  assert.ok(!linux.includes('orca'));
  // Windows: 앱의 resources\\bin\\orca.exe. Orca가 알려 준 CLI(ORCA_CLI_COMMAND)가 있으면 그것이 먼저다
  assert.equal(orcaCandidates({}, 'C:\\Orca\\Orca.exe', 'win32')[0], 'C:\\Orca\\resources\\bin\\orca.exe');
  assert.equal(orcaCandidates({ ORCA_CLI_COMMAND: 'C:\\x\\orca.exe' }, 'C:\\Orca\\Orca.exe', 'win32')[0], 'C:\\x\\orca.exe');
  assert.equal(orcaCandidates({ MUWI_ORCA: '/fake/orca.cjs' }, '/x', 'linux')[0], '/fake/orca.cjs');
});

test('새 탭을 열 곳: 그 폴더를 담은 작업 공간, 보이는 작업 공간, 터미널이 있는 작업 공간 순서 (같은 곳은 한 번)', () => {
  const terms = [{ worktreeId: 'r::/a' }, { worktreeId: 'r::/b' }, { worktreeId: 'r::/a' }, {}];
  assert.deepEqual(openPlaces('/w/x', 'r::/b', terms), ['path:/w/x', 'id:r::/b', 'id:r::/a']);
  assert.deepEqual(openPlaces(null, null, terms), ['id:r::/a', 'id:r::/b']);
  assert.deepEqual(openPlaces(null, null, []), []);
  // 원격(SSH) 작업 공간에는 열지 않는다: 새 터미널이 실행할 스크립트는 이 컴퓨터에 있다
  const mixed = [{ worktreeId: 'r::/a', executionHostId: 'local' }, { worktreeId: 'ssh::/b', executionHostId: 'ssh:box' }];
  assert.deepEqual(openPlaces('/w/x', 'ssh::/b', mixed), ['path:/w/x', 'id:r::/a']);
  // 경로가 같은 이 컴퓨터의 작업 공간이 보이면 id로 먼저 연다. 경로가 같은 원격 작업 공간이 있으면 path:로는 찾지 않는다
  const twins = [{ worktreeId: 'ssh::/w', worktreePath: '/w', executionHostId: 'ssh:box' }, { worktreeId: 'r::/w', worktreePath: '/w/', executionHostId: 'local' }];
  assert.deepEqual(openPlaces('/w', null, twins), ['id:r::/w']);
  assert.deepEqual(openPlaces('/w', null, [twins[0]]), []);
  // 원격 작업 공간이 폴더를 담고 이 컴퓨터 쪽에는 담은 작업 공간이 안 보이면 path:로 찾지 않는다 (터미널 없는 원격 worktree가 잡힐 수 있다)
  assert.deepEqual(openPlaces('/w/app', null, [twins[0]]), []);
  // 이 컴퓨터 쪽에도 그 폴더를 담은 작업 공간이 보이면 path:를 해 본다
  assert.deepEqual(openPlaces('/w/app', null, [twins[0], { worktreeId: 'r::/w', worktreePath: '/w', executionHostId: 'local' }]), ['path:/w/app', 'id:r::/w']);
  // 경로는 Orca처럼 비교한다: NFC, 겹친 /
  const nfd = '/한글'.normalize('NFD');
  assert.deepEqual(openPlaces('/한글/x', null, [{ worktreeId: 'k', worktreePath: nfd, executionHostId: 'local' }]), ['path:/한글/x', 'id:k']);
  assert.deepEqual(openPlaces('/w//x', null, [{ worktreeId: 'x', worktreePath: '/w/x/', executionHostId: 'local' }]), ['id:x', 'path:/w//x']);
  // 저장소 안에 worktree가 있다: worktree의 폴더면 worktree가 먼저, 바깥 저장소는 그 뒤 (안쪽부터)
  const nested = [{ worktreeId: 'proj', worktreePath: '/proj', executionHostId: 'local' }, { worktreeId: 'feat', worktreePath: '/proj/.worktrees/feat', executionHostId: 'local' }];
  assert.deepEqual(openPlaces('/proj/.worktrees/feat', null, nested), ['id:feat', 'path:/proj/.worktrees/feat', 'id:proj']);
  assert.deepEqual(openPlaces('/proj/.worktrees/feat/src', null, nested), ['path:/proj/.worktrees/feat/src', 'id:feat', 'id:proj']);
  // 바깥 저장소만 터미널이 있으면 path:로 worktree를 먼저 찾고, 없으면 바깥에 연다
  assert.deepEqual(openPlaces('/proj/.worktrees/feat', null, [nested[0]]), ['path:/proj/.worktrees/feat', 'id:proj']);
  // 이름의 앞부분만 겹치는 것(/w와 /wx)은 담은 것이 아니다
  assert.deepEqual(openPlaces('/wx', null, [{ worktreeId: 'w', worktreePath: '/w' }]), ['path:/wx', 'id:w']);
  // executionHostId를 주지 않는 Orca는 이 컴퓨터로 본다
  assert.deepEqual(openPlaces('/w/x', null, [{ worktreeId: 'r::/w', worktreePath: '/w' }]), ['path:/w/x', 'id:r::/w']);
});
