import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  binNames, cmdWrapper, coreRoots, hookLauncher, installBlock, instructionText, newerElsewhere, readInstall, refreshSetup, removeBlock, removeHooks,
  olderThan, removeSetup, runSetup, uninstallBlock, upsertBlock,
} from '../src/setup.ts';
import { installHooks, mergeHooks, uninstallHooks } from '../src/connectors/claude.ts';
import { toolCommand } from '../src/connectors/settings-hooks.ts';
import { setTerminals, setViews, type Terminals, type View } from '../src/plugins.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
/** sh 래퍼는 Windows에서도 슬래시 경로로 적는다 (Git Bash가 읽기 쉽게) */
const posix = (p: string) => (process.platform === 'win32' ? p.replace(/\\/g, '/') : p);
const HOOK = toolCommand('/Users/me/tools/muwi', 'claude');
const theirs = { matcher: 'Bash', hooks: [{ type: 'command', command: '/opt/other/guard.sh' }] };
const ours = (extra = '') => ({ type: 'command', command: `${HOOK}${extra}`, onFailure: 'continue' });

test('훅 넣기: 남의 훅은 그대로 두고 우리 것만 한 벌 넣는다', () => {
  const start = { model: 'opus', hooks: { PreToolUse: [theirs], Stop: [{ hooks: [{ type: 'command', command: 'say done' }] }] } };
  const once = mergeHooks(start, HOOK);
  assert.deepEqual(mergeHooks(once, HOOK), once);
  assert.equal(once.model, 'opus');
  assert.deepEqual(once.hooks!.SessionStart, [{ hooks: [ours()] }]);
  assert.deepEqual(once.hooks!.PostToolUse, [{ matcher: 'Skill|Read|TaskStop', hooks: [ours()] }, { matcher: 'Bash', hooks: [ours(' after')] }]);
  // 셸 명령이 끝났거나 실패했거나 거절됐다 (그 명령이 쓰지 않은 시작을 버린다)
  assert.deepEqual(once.hooks!.PostToolUseFailure, [{ matcher: 'Bash', hooks: [ours(' after')] }]);
  assert.deepEqual(once.hooks!.PermissionDenied, [{ matcher: 'Bash', hooks: [ours(' after')] }]);
  // 사람이 거절했거나 다른 훅이 막은 명령은 위 셋이 오지 않는다: 한 묶음이 끝날 때와 차례가 끊길 때 (도구와 상관없이)
  assert.deepEqual(once.hooks!.PostToolBatch, [{ hooks: [ours(' after')] }]);
  assert.deepEqual(once.hooks!.Interrupt, [{ hooks: [ours(' after')] }]);
  assert.deepEqual(once.hooks!.PreToolUse, [
    theirs,
    { matcher: 'Bash', hooks: [ours(' command')] },
  ]);
  assert.deepEqual(removeHooks(once), start);
  // 설치 위치가 바뀌어도 옛 위치의 우리 훅을 알아보고 바꾼다
  const moved = mergeHooks(once, toolCommand('/somewhere/else', 'claude'));
  assert.equal(JSON.stringify(moved).includes('/Users/me/tools/muwi'), false);
  assert.equal(moved.hooks!.PreToolUse.length, 2); // 남의 훅 하나와 우리 것 하나 (셸 명령 앞)
  assert.deepEqual(removeHooks(mergeHooks({ theme: 'dark' }, HOOK)), { theme: 'dark' });
});

test('훅 넣기: 설정 파일을 고치기 전에 원본을 남기고, JSON이 아니면 건드리지 않는다', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muwi-setup-'));
  const file = path.join(dir, 'settings.json');
  fs.writeFileSync(file, '{"model":"opus"}');
  installHooks(file, HOOK);
  assert.equal(fs.readFileSync(`${file}.muwi.bak`, 'utf8'), '{"model":"opus"}');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).hooks.SessionStart.length, 1);
  uninstallHooks(file);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { model: 'opus' });
  const broken = path.join(dir, 'broken.json');
  fs.writeFileSync(broken, '{ // 주석\n}');
  assert.throws(() => installHooks(broken, HOOK), /JSON이 아니라서/);
  assert.equal(fs.readFileSync(broken, 'utf8'), '{ // 주석\n}');
});

const BLOCK = '<!-- muwi:start (설명) -->\n## 작업 진행 방식\n- 계획을 적는다\n<!-- muwi:end -->\n';

test('지침 구간: 다른 내용은 그대로 두고 우리 구간만 넣고, 바꾸고, 뺀다', () => {
  const mine = '# 내 규칙\n\n- 한국어로 답한다\n';
  const added = upsertBlock(mine, BLOCK);
  assert.equal(added, `${mine}\n${BLOCK}`);
  assert.equal(upsertBlock(added, BLOCK), added);
  const changed = upsertBlock(added, BLOCK.replace('계획을 적는다', '계획을 적고 시작한다'));
  assert.match(changed, /계획을 적고 시작한다/);
  assert.equal(changed.match(/muwi:start/g)!.length, 1);
  assert.equal(removeBlock(changed), mine);
  assert.equal(upsertBlock('', BLOCK), BLOCK);
  assert.equal(removeBlock(BLOCK), '');
  assert.equal(removeBlock(`${added}\n## 나중에 적은 것\n`), `${mine}\n## 나중에 적은 것\n`);
  assert.equal(instructionText(BLOCK), '## 작업 진행 방식\n- 계획을 적는다');
});

test('지침 구간: 파일에 쓰고 뺀다', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muwi-setup-'));
  const file = path.join(dir, 'AGENTS.md');
  installBlock(file, BLOCK);
  assert.equal(fs.readFileSync(file, 'utf8'), BLOCK);
  fs.writeFileSync(file, `# 내 규칙\n\n${BLOCK}`);
  uninstallBlock(file);
  assert.equal(fs.readFileSync(file, 'utf8'), '# 내 규칙\n');
});

/** 빈 홈 폴더를 만든다. with에 적은 도구만 설치돼 있는 것으로 친다 */
function home(...tools: 'codex'[]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muwi-home-'));
  if (tools.includes('codex')) fs.mkdirSync(path.join(dir, '.codex'), { recursive: true });
  const env = { HOME: dir } as NodeJS.ProcessEnv;
  return { dir, env, records: path.join(dir, '.muwi') };
}

test('muwi setup: 있는 도구에만 넣고, 무엇을 넣었는지 적어 둔다', () => {
  const h = home();
  const lines: string[] = [];
  // 로그인 셸에서 찾아 둔 Node 경로는 setup을 다시 하면 버린다
  const nodeCache = path.join(h.dir, '.cache', 'muwi', 'node');
  fs.mkdirSync(path.dirname(nodeCache), { recursive: true });
  fs.writeFileSync(nodeCache, '/old/node\n');
  const install = runSetup({ root: ROOT, version: '0.1.0', dir: h.records, env: h.env, log: l => lines.push(l) });
  assert.equal(fs.existsSync(nodeCache), false);
  // 터미널용 명령은 항상. 설치 위치의 bin/muwi를 부르고, setup을 실행한 node는 못 찾을 때만 쓰도록 넘긴다
  const bin = path.join(h.dir, '.local', 'bin', 'muwi');
  assert.equal(install.bin, bin);
  assert.ok(fs.readFileSync(bin, 'utf8').includes(`for root in "${posix(ROOT)}"; do`));
  assert.ok(fs.readFileSync(bin, 'utf8').includes(`MUWI_SETUP_NODE="${posix(process.execPath)}" exec "$root/bin/muwi" "$@"`));
  // Windows는 실행 권한 비트가 없다 (Git Bash는 #! 줄을 보고 실행한다)
  if (process.platform !== 'win32') assert.ok(fs.statSync(bin).mode & 0o100);
  // 터미널 연결과 보기가 없으면 적지 않는다. 고르지 않은 도구(Claude Code 포함)에는 커넥터를 넣지 않는다
  assert.equal(install.terminals, undefined);
  assert.equal(install.views, undefined);
  assert.equal(install.tools, undefined);
  assert.equal(fs.existsSync(path.join(h.dir, '.claude')), false);
  assert.deepEqual(readInstall(h.records), install);
});

test('muwi setup: --tool codex를 주면 Codex 지침·skill을 넣고, --remove로 뺀다', () => {
  const h = home('codex');
  fs.writeFileSync(path.join(h.dir, '.codex', 'AGENTS.md'), '# 내 Codex 규칙\n');
  // Codex가 있어도 고르지 않으면 건드리지 않는다
  runSetup({ root: ROOT, version: '0.1.0', dir: h.records, env: h.env });
  assert.equal(fs.readFileSync(path.join(h.dir, '.codex', 'AGENTS.md'), 'utf8'), '# 내 Codex 규칙\n');
  runSetup({ root: ROOT, version: '0.1.0', dir: h.records, env: h.env, tools: ['codex'] });
  // 한 번 넣은 뒤로는 옵션 없이 다시 실행해도 유지한다 (업데이트 때 새 위치로 맞추기 위해)
  runSetup({ root: ROOT, version: '0.1.0', dir: h.records, env: h.env });
  const agents = fs.readFileSync(path.join(h.dir, '.codex', 'AGENTS.md'), 'utf8');
  assert.match(agents, /^# 내 Codex 규칙\n\n<!-- muwi:start/);
  // 사용법 skill은 Codex가 읽는 ~/.agents/skills에 넣는다
  assert.ok(fs.existsSync(path.join(h.dir, '.agents', 'skills', 'muwi', 'SKILL.md')));

  removeSetup(h.records);
  assert.equal(fs.existsSync(path.join(h.dir, '.local', 'bin', 'muwi')), false);
  assert.equal(fs.readFileSync(path.join(h.dir, '.codex', 'AGENTS.md'), 'utf8'), '# 내 Codex 규칙\n');
  assert.equal(fs.existsSync(path.join(h.dir, '.agents', 'skills', 'muwi')), false);
  assert.equal(readInstall(h.records), null);
});

test('muwi setup --tool claude: Claude Code에 훅과 사용법 skill을 넣는다', () => {
  const h = home();
  fs.mkdirSync(path.join(h.dir, '.claude'));
  fs.writeFileSync(path.join(h.dir, '.claude', 'settings.json'), '{"model":"opus"}');
  runSetup({ root: ROOT, version: '0.1.0', dir: h.records, env: h.env, tools: ['claude'] });
  const settings = JSON.parse(fs.readFileSync(path.join(h.dir, '.claude', 'settings.json'), 'utf8'));
  assert.equal(settings.model, 'opus');
  assert.equal(settings.hooks.SessionStart[0].hooks[0].command, toolCommand(hookLauncher(h.records), 'claude'));
  // 세션이 일하는지 기다리는지, 끝났는지를 알려 주는 훅도 건다 (화면 없이 세션 상태를 아는 길)
  for (const event of ['UserPromptSubmit', 'Stop', 'SessionEnd']) assert.equal(settings.hooks[event][0].hooks[0].command, toolCommand(hookLauncher(h.records), 'claude'));
  assert.ok(fs.existsSync(path.join(h.dir, '.claude', 'skills', 'muwi', 'SKILL.md')));
  // 지침은 훅이 세션마다 넣어 주므로 CLAUDE.md는 건드리지 않는다
  assert.equal(fs.existsSync(path.join(h.dir, '.claude', 'CLAUDE.md')), false);
  removeSetup(h.records);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(h.dir, '.claude', 'settings.json'), 'utf8')), { model: 'opus' });
  assert.equal(fs.existsSync(path.join(h.dir, '.claude', 'skills', 'muwi')), false);
});

test('다시 맞출 때 열린 세션을 다시 열라고 하는 것은 처음 넣었거나 걸린 훅·플러그인 파일이 바뀐 도구뿐이다 (훅이 부르는 파일은 다음 훅부터 새 판)', () => {
  const h = home();
  fs.mkdirSync(path.join(h.dir, '.claude'));
  const file = path.join(h.dir, '.claude', 'settings.json');
  const setup = (tools?: string[]) => {
    const lines: string[] = [];
    runSetup({ root: ROOT, version: '0.1.0', dir: h.records, env: h.env, tools, log: l => lines.push(l) });
    return lines.filter(l => /다시 열/.test(l));
  };
  // 처음 넣으면: 이미 열린 세션에는 muwi 훅이 없다
  assert.deepEqual(setup(['claude']), ['이미 열려 있는 Claude Code 세션은 다시 열어야 muwi 훅이 돌아요.']);
  // 같은 판으로 다시 맞추면(muwi update로 같은 자리에서 올린 경우) 훅이 그대로라 다시 열 필요가 없다
  const same = ['훅은 그대로라 열려 있는 세션도 다음 훅부터 이 판으로 돌아요. 다시 열지 않아도 돼요.'];
  assert.deepEqual(setup(), same);
  // 설정 파일의 모양이 바뀌었거나 남의 훅이 늘어도 우리 훅이 같으면 그대로다
  const settings = JSON.parse(fs.readFileSync(file, 'utf8'));
  settings.hooks.Stop.push(theirs);
  fs.writeFileSync(file, JSON.stringify(settings));
  assert.deepEqual(setup(), same);
  // 전 판이 건 훅의 종류가 달랐으면(이번 판이 사건을 더 건다) 다시 열어야 한다
  const older = JSON.parse(fs.readFileSync(file, 'utf8'));
  delete older.hooks.SessionEnd;
  fs.writeFileSync(file, JSON.stringify(older));
  assert.deepEqual(setup(), ['열려 있는 Claude Code 세션은 다시 열어야 바뀐 훅이 돌아요.']);
  // 플러그인 파일을 넣는 도구: 파일이 바뀌었으면 그 도구만 다시 연다
  fs.mkdirSync(path.join(h.dir, '.config', 'opencode'), { recursive: true });
  assert.deepEqual(setup(['opencode']), ['이미 열려 있는 OpenCode 세션은 다시 열어야 muwi 훅이 돌아요.']);
  const plugin = readInstall(h.records)!.tools!.opencode.files![0];
  fs.writeFileSync(plugin, '// 전 판의 플러그인');
  assert.deepEqual(setup(), ['열려 있는 OpenCode 세션은 다시 열어야 바뀐 훅이 돌아요.']);
  assert.deepEqual(setup(), same);
  removeSetup(h.records);
});

test('muwi setup: 남이 만든 muwi 명령은 덮어쓰지 않는다', () => {
  const h = home();
  const bin = path.join(h.dir, '.local', 'bin', 'muwi');
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, '#!/bin/sh\necho other\n');
  const install = runSetup({ root: ROOT, version: '0.1.0', dir: h.records, env: h.env });
  assert.equal(install.bin, undefined);
  assert.equal(fs.readFileSync(bin, 'utf8'), '#!/bin/sh\necho other\n');
});

test('업데이트로 설치 위치나 버전이 바뀌면, setup을 한 적이 있을 때만 다시 맞춘다', () => {
  const h = home();
  // setup을 한 적이 없으면 아무것도 넣지 않는다
  assert.equal(refreshSetup({ root: ROOT, version: '0.1.0', dir: h.records, env: h.env }), false);
  assert.equal(fs.existsSync(path.join(h.dir, '.local')), false);
  runSetup({ root: ROOT, version: '0.1.0', dir: h.records, env: h.env });
  assert.equal(refreshSetup({ root: ROOT, version: '0.1.0', dir: h.records, env: h.env }), false);
  // 새 버전이 다른 위치에 깔렸다
  const next = fs.mkdtempSync(path.join(os.tmpdir(), 'muwi-next-'));
  for (const d of ['hooks', 'skills']) fs.cpSync(path.join(ROOT, d), path.join(next, d), { recursive: true });
  assert.equal(refreshSetup({ root: next, version: '0.2.0', dir: h.records, env: h.env }), true);
  assert.ok(fs.readFileSync(path.join(h.dir, '.local', 'bin', 'muwi'), 'utf8').includes(`for root in "${posix(next)}"`));
  assert.equal(readInstall(h.records)!.version, '0.2.0');
  // 업데이트 전부터 열려 있던 세션(옛 버전)이 새로 시작해도 새 설치를 되돌리지 않는다
  assert.equal(refreshSetup({ root: ROOT, version: '0.1.0', dir: h.records, env: h.env }), false);
  assert.equal(readInstall(h.records)!.version, '0.2.0');
  assert.ok(fs.readFileSync(path.join(h.dir, '.local', 'bin', 'muwi'), 'utf8').includes(`for root in "${posix(next)}"`));
  // 같은 판이 다른 위치에도 있다 (@muwi/herdr-app과 @muwi/orca-app의 코어): 적어 둔 위치를 그대로 둔다
  assert.equal(refreshSetup({ root: ROOT, version: '0.2.0', dir: h.records, env: h.env }), false);
  assert.equal(readInstall(h.records)!.root, next);
  // 적어 둔 위치가 없어졌다 (같은 판을 다른 Node에 새로 깔고 옛것을 지웠다): 지금 위치로 맞춘다
  fs.rmSync(next, { recursive: true, force: true });
  assert.equal(refreshSetup({ root: ROOT, version: '0.2.0', dir: h.records, env: h.env }), true);
  assert.equal(readInstall(h.records)!.root, ROOT);
  assert.equal(olderThan('0.9.0', '0.10.0'), true);
  assert.equal(olderThan('0.10.0', '0.9.0'), false);
  assert.equal(olderThan('0.5.0', '0.5.0'), false);
});

test('muwi setup (Windows): PowerShell·cmd에서 쓸 muwi.cmd를 넣고, 뺄 때 같이 뺀다', () => {
  const h = home();
  const install = runSetup({ root: ROOT, version: '0.1.0', dir: h.records, env: h.env, platform: 'win32' });
  const cmd = path.join(h.dir, '.local', 'bin', 'muwi.cmd');
  assert.equal(install.cmd, cmd);
  const text = fs.readFileSync(cmd, 'utf8');
  // cmd.exe가 읽는 파일: 줄바꿈은 CRLF, 설치한 Node로 cli.ts를 바로 실행하고 그 Node가 없으면 PATH의 node
  assert.match(text, /^@echo off\r\n/);
  assert.equal(/[^\r]\n/.test(text), false);
  assert.ok(text.includes(`set "MUWI_NODE=${process.execPath}"`));
  assert.ok(text.includes('if not exist "%MUWI_NODE%" set "MUWI_NODE=node"'));
  assert.ok(text.includes(`if exist "${path.join(ROOT, 'src', 'cli.ts')}" set "MUWI_CLI=${path.join(ROOT, 'src', 'cli.ts')}"`));
  assert.ok(text.includes('"%MUWI_NODE%" "%MUWI_CLI%" %*'));
  assert.ok(text.includes('setlocal DisableDelayedExpansion\r\n'));
  // 배치 파일은 홀로 선 %를 지운다: 경로의 %는 %%로 적는다 (사용자 폴더 이름에 %가 있을 수 있다)
  const odd = cmdWrapper(['C:\\Users\\100%Fun\\pkg'], 'C:\\Users\\100%Fun\\node.exe');
  assert.ok(odd.includes('set "MUWI_NODE=C:\\Users\\100%%Fun\\node.exe"'));
  assert.ok(odd.includes('if exist "C:\\Users\\100%%Fun\\pkg'));
  assert.ok(odd.includes('set "MUWI_CLI=C:\\Users\\100%%Fun\\pkg'));
  // cmd는 배치 파일을 콘솔 코드 페이지(한국어 Windows는 949)로 읽는다: 한글 같은 글자가 든 사용자 폴더 아래 경로는 그 앞부분을 환경 변수로 적는다
  const user = 'C:\\Users\\홍길동';
  const env = { USERPROFILE: user, APPDATA: `${user}\\AppData\\Roaming`, LOCALAPPDATA: `${user}\\AppData\\Local\\` };
  const korean = cmdWrapper([`${user}\\AppData\\Roaming\\npm\\node_modules\\@muwi\\core`, 'D:\\tools\\muwi'], `${user.toUpperCase()}\\AppData\\Local\\nvm\\100%\\node.exe`, env);
  assert.ok(korean.includes('set "MUWI_NODE=%LOCALAPPDATA%\\nvm\\100%%\\node.exe"'), korean);
  assert.ok(korean.includes('if exist "%APPDATA%\\npm\\node_modules\\@muwi\\core'), korean);
  assert.ok(korean.includes('set "MUWI_CLI=%APPDATA%\\npm\\node_modules\\@muwi\\core'), korean);
  assert.ok(korean.includes('if exist "D:\\tools\\muwi'), korean);
  assert.equal(/[^\x00-\x7f]/.test(korean), false);
  // 사용자 폴더 밖이거나 이름이 겹치기만 하는 폴더는 그대로 적는다
  const outside = cmdWrapper([`${user}2\\pkg`], 'C:\\Program Files\\nodejs\\node.exe', env);
  assert.ok(outside.includes(`if exist "${user}2\\pkg`), outside);
  assert.ok(outside.includes('set "MUWI_NODE=C:\\Program Files\\nodejs\\node.exe"'), outside);
  // Git Bash에서 쓸 sh 래퍼도 넣는다. 경로는 슬래시로 적는다
  assert.ok(fs.readFileSync(path.join(h.dir, '.local', 'bin', 'muwi'), 'utf8').includes(`for root in "${posix(ROOT)}"`));
  if (process.platform === 'win32') {
    const r = spawnSync('cmd.exe', ['/d', '/c', cmd, '--version'], { encoding: 'utf8' });
    assert.match(r.stdout, /^\d+\.\d+\.\d+/, r.stderr);
  }
  removeSetup(h.records);
  assert.equal(fs.existsSync(cmd), false);
});

test('npm이 거는 muwi 명령(bin/muwi.js): 다른 폴더에 걸린 링크로 실행해도 패키지의 명령을 찾는다', { skip: process.platform === 'win32' && '링크 대신 npm이 만든 muwi.cmd를 쓴다 (패키지 확인에서 실행해 본다)' }, () => {
  // npm i -g는 <prefix>/bin/muwi를 패키지의 bin 파일로 가는 링크로 건다. 링크가 있는 폴더를 기준으로 찾으면 실행되지 않는다
  const bin = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'muwi-bin-')), 'bin');
  fs.mkdirSync(bin);
  fs.symlinkSync(path.join(ROOT, 'bin', 'muwi.js'), path.join(bin, 'muwi'));
  const r = spawnSync(process.execPath, [path.join(bin, 'muwi'), '--version'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version);
});

test('다른 자리의 더 새 muwi를 PATH에서 찾는다 (nvm으로 Node를 바꾸고 새로 깐 경우)', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'muwi-newer-'));
  /** npm i -g가 까는 모양: 패키지 폴더와 PATH에 걸리는 명령. 돌려주는 것은 PATH에 넣을 폴더 */
  const npmGlobal = (prefix: string, name: string, version: string, platform: NodeJS.Platform) => {
    const pkg = path.join(tmp, prefix, ...(platform === 'win32' ? [] : ['lib']), 'node_modules', ...name.split('/'));
    fs.mkdirSync(path.join(pkg, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name, version, bin: { muwi: 'bin/muwi.js' } }));
    fs.writeFileSync(path.join(pkg, 'bin', 'muwi.js'), '');
    if (platform === 'win32') {
      fs.writeFileSync(path.join(tmp, prefix, 'muwi.cmd'), '@echo off');
      return path.join(tmp, prefix);
    }
    fs.mkdirSync(path.join(tmp, prefix, 'bin'));
    fs.symlinkSync(path.join(pkg, 'bin', 'muwi.js'), path.join(tmp, prefix, 'bin', 'muwi'));
    return path.join(tmp, prefix, 'bin');
  };
  const PATH = (...dirs: string[]) => ({ PATH: dirs.join(path.delimiter) });
  // Windows: muwi.cmd 옆의 node_modules
  const w1 = npmGlobal('w-old', '@muwi/herdr-app', '0.7.0', 'win32');
  const w2 = npmGlobal('w-new', '@muwi/herdr-app', '0.7.2', 'win32');
  assert.deepEqual(newerElsewhere('0.7.0', PATH(w1, w2), 'win32'), { bin: path.join(w2, 'muwi.cmd'), version: '0.7.2' });
  assert.equal(newerElsewhere('0.7.2', PATH(w1, w2), 'win32'), null);
  if (process.platform === 'win32') return; // 링크는 macOS·Linux에서만 시험한다
  // macOS·Linux: <자리>/bin/muwi가 패키지의 bin/muwi.js로 가는 링크. 우리 래퍼(~/.local/bin/muwi)나 다른 프로그램은 넘어간다
  const old = npmGlobal('old', '@muwi/herdr-app', '0.7.0', 'linux');
  const core = npmGlobal('core', '@muwi/core', '0.7.1', 'linux');
  const other = path.join(tmp, 'other');
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(other, 'muwi'), '#!/bin/sh\n');
  assert.deepEqual(newerElsewhere('0.7.0', PATH(other, old, core), 'linux'), { bin: path.join(core, 'muwi'), version: '0.7.1' });
  assert.equal(newerElsewhere('0.7.1', PATH(other, old, core), 'linux'), null);
  assert.equal(newerElsewhere('0.7.0', PATH(path.join(tmp, 'missing')), 'linux'), null);
});

test('다른 자리의 muwi를 찾을 명령 이름은 붙은 연결·보기가 든 패키지의 package.json(bin)에서 읽는다', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'muwi-bins-'));
  const pkg = (name: string, bin: Record<string, string> | undefined, file: string) => {
    const root = path.join(tmp, name);
    fs.mkdirSync(path.join(root, path.dirname(file)), { recursive: true });
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: `@muwi/${name}`, ...(bin ? { bin } : {}) }));
    fs.writeFileSync(path.join(root, file), '');
    return path.join(root, file);
  };
  const orca = pkg('orca', { 'muwi-orca': 'bin/muwi.js' }, 'src/terminals.js');
  const view = pkg('orca-app', { 'muwi-orca': 'bin/muwi.js' }, 'src/view.js');
  const plain = pkg('plain', undefined, 'src/view.js');
  assert.deepEqual(binNames([orca, view, plain]).sort(), ['muwi', 'muwi-orca']);
  assert.deepEqual(binNames([]), ['muwi']);
  // 그 이름으로 걸린 다른 자리의 새 판을 찾는다
  if (process.platform === 'win32') return;
  const prefix = path.join(tmp, 'prefix');
  const app = path.join(prefix, 'lib', 'node_modules', '@muwi', 'orca-app');
  fs.mkdirSync(path.join(app, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(app, 'package.json'), JSON.stringify({ name: '@muwi/orca-app', version: '0.9.0' }));
  fs.writeFileSync(path.join(app, 'bin', 'muwi.js'), '');
  fs.mkdirSync(path.join(prefix, 'bin'));
  fs.symlinkSync(path.join(app, 'bin', 'muwi.js'), path.join(prefix, 'bin', 'muwi-orca'));
  const env = { PATH: path.join(prefix, 'bin') };
  assert.equal(newerElsewhere('0.8.0', env, 'linux', ['muwi']), null);
  assert.deepEqual(newerElsewhere('0.8.0', env, 'linux', ['muwi', 'muwi-orca']), { bin: path.join(prefix, 'bin', 'muwi-orca'), version: '0.9.0' });
});

test('Windows의 훅 명령(setup --tool claude)은 경로를 슬래시로 적는다: Git Bash가 읽는다', () => {
  assert.equal(toolCommand('C:\\Users\\me\\.muwi\\.hook.sh', 'claude', 'win32'), 'MUWI_HOOK=1 sh "C:/Users/me/.muwi/.hook.sh" claude');
  // macOS·Linux는 경로를 그대로 둔다 (Windows 호스트에서는 path.join이 백슬래시를 만들어 이 조합이 나오지 않는다)
  if (process.platform !== 'win32') assert.equal(toolCommand('/Users/me/.muwi/.hook.sh', 'claude', 'darwin'), 'MUWI_HOOK=1 sh "/Users/me/.muwi/.hook.sh" claude');
});

/** 연결 하나가 든 npm 패키지를 흉내 낸다: <tmp>/<name>/src/terminals.js, 그 패키지가 쓰는 코어는 <tmp>/<name>/node_modules/@muwi/core */
function fakePackage(tmp: string, name: string, says: string) {
  const pkg = path.join(tmp, name);
  const core = path.join(pkg, 'node_modules', '@muwi', 'core');
  fs.mkdirSync(path.join(pkg, 'src'), { recursive: true });
  fs.writeFileSync(path.join(pkg, 'src', 'terminals.js'), '');
  for (const [file, text] of [['hooks/tool.sh', `echo "${says} $*"; cat`], ['bin/muwi', `#!/bin/sh\necho "${says} $*"`]]) {
    fs.mkdirSync(path.dirname(path.join(core, file)), { recursive: true });
    fs.writeFileSync(path.join(core, file), text + '\n', { mode: 0o755 });
  }
  return { file: path.join(pkg, 'src', 'terminals.js'), core: fs.realpathSync(core) };
}

const connector = (name: string): Terminals => ({ name, package: `@muwi/${name}`, place: () => null });

test('함께 깐 패키지의 코어들: 붙은 연결·보기가 든 패키지에서 위로 올라가며 @muwi/core를 찾는다. 첫째는 이 코어, 같은 것은 한 번', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'muwi-roots-'));
  try {
    const a = fakePackage(tmp, 'herdr-app', 'A');
    const b = fakePackage(tmp, 'orca-app', 'B');
    assert.deepEqual(coreRoots(a.core, [a.file, b.file, path.join(tmp, 'nowhere', 'x.js')]), [a.core, b.core]);
    assert.deepEqual(coreRoots(a.core, []), [a.core]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('패키지 하나를 지워도 ~/.local/bin/muwi와 훅은 남은 코어로 돈다', { skip: process.platform === 'win32' }, () => {
  const h = home();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'muwi-two-'));
  try {
    const a = fakePackage(tmp, 'orca-app', 'A');
    const b = fakePackage(tmp, 'herdr-app', 'B');
    setTerminals([connector('orca'), connector('herdr')], [a.file, b.file]);
    // 코어 A로 setup을 했다 (muwi-orca setup을 마지막에 했다)
    fs.mkdirSync(path.join(a.core, 'skills', 'muwi'), { recursive: true });
    fs.writeFileSync(path.join(a.core, 'hooks', 'instructions.md'), '지침\n');
    const install = runSetup({ root: a.core, version: '0.1.0', dir: h.records, env: h.env });
    assert.deepEqual(install.roots, [a.core, b.core]);
    const run = (file: string, args: string[]) => spawnSync('sh', [file, ...args], { encoding: 'utf8', input: '{"x":1}' }).stdout;
    assert.equal(run(install.bin!, ['status']), 'A status\n');
    assert.equal(run(hookLauncher(h.records), ['claude']), 'A claude\n{"x":1}');
    // @muwi/orca-app을 지웠다
    fs.rmSync(path.join(tmp, 'orca-app'), { recursive: true });
    assert.equal(run(install.bin!, ['status']), 'B status\n');
    assert.equal(run(hookLauncher(h.records), ['claude']), 'B claude\n{"x":1}');
    // 남은 코어가 없으면 훅은 도구를 막지 않고 조용히 끝난다
    fs.rmSync(path.join(tmp, 'herdr-app'), { recursive: true });
    const r = spawnSync('sh', [hookLauncher(h.records), 'claude'], { encoding: 'utf8', input: '' });
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '');
    removeSetup(h.records);
    assert.equal(fs.existsSync(hookLauncher(h.records)), false);
  } finally {
    setTerminals(null);
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(h.dir, { recursive: true, force: true });
  }
});

test('setup: 불러오지 못한 옛 경로는 같은 패키지를 다른 경로에서 불러왔으면 뺀다 (옮겨졌다). 아니면 그대로 둔다', async () => {
  const h = home();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'muwi-moved-'));
  try {
    const now = fakePackage(tmp, 'new', 'N');
    const gone = (name: string) => path.join(tmp, 'gone', name, 'src', 'terminals.js');
    fs.mkdirSync(h.records, { recursive: true });
    fs.writeFileSync(path.join(h.records, 'setup.json'), JSON.stringify({
      root: ROOT, version: '0.1.0', at: '',
      terminals: [{ path: gone('herdr'), package: '@muwi/herdr' }, { path: gone('orca'), package: '@muwi/orca' }],
    }));
    // 지금 붙은 것: 새 경로의 @muwi/herdr. 옛 경로 둘은 불러오지 못한다
    const { loadPlugins } = await import('../src/plugins.ts');
    await loadPlugins(h.records, { MUWI_TERMINALS: [gone('herdr'), gone('orca')].join(path.delimiter) });
    setTerminals([connector('herdr')], [now.file]);
    const lines: string[] = [];
    const install = runSetup({ root: ROOT, version: '0.1.0', dir: h.records, env: h.env, log: l => lines.push(l) });
    assert.deepEqual(install.terminals, [{ path: now.file, package: '@muwi/herdr' }, { path: gone('orca'), package: '@muwi/orca' }]);
    assert.equal(lines.filter(l => l.includes('그대로 뒀어요')).length, 1);
    assert.match(lines.join('\n'), /gone.orca/);
  } finally {
    setTerminals(null);
    setViews([]);
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(h.dir, { recursive: true, force: true });
  }
});

test('Windows: 다른 자리의 muwi.cmd는 그 이름을 bin에 거는 패키지와만 짝짓는다', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'muwi-wincmd-'));
  try {
    const pkg = (name: string, bin: string, version: string) => {
      const root = path.join(tmp, 'node_modules', '@muwi', name);
      fs.mkdirSync(root, { recursive: true });
      fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: `@muwi/${name}`, version, bin: { [bin]: 'bin/muwi.js' } }));
    };
    pkg('herdr-app', 'muwi', '0.18.0');
    pkg('orca-app', 'muwi-orca', '0.19.0');
    fs.writeFileSync(path.join(tmp, 'muwi.cmd'), '');
    fs.writeFileSync(path.join(tmp, 'muwi-orca.cmd'), '');
    const env = { PATH: tmp };
    assert.deepEqual(newerElsewhere('0.17.0', env, 'win32', ['muwi']), { bin: path.join(tmp, 'muwi.cmd'), version: '0.18.0' });
    assert.deepEqual(newerElsewhere('0.17.0', env, 'win32', ['muwi', 'muwi-orca']), { bin: path.join(tmp, 'muwi-orca.cmd'), version: '0.19.0' });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('setup --remove: 늘 빼는 보기(removeAlways)는 setup.json에 적혀 있지 않아도(setup.json이 없어도) 부르고, 적혀 있으면 적힌 것으로 한 번만 부른다', () => {
  const h = home();
  const calls: string[] = [];
  const view = (name: string, removeAlways?: true): View => ({
    name,
    setup: () => ({ server: name }),
    remove: installed => void calls.push(`${name} ${JSON.stringify(installed)}`),
    ...(removeAlways ? { removeAlways } : {}),
  });
  const froms = [path.join(h.dir, 'pkg', 'web.js'), path.join(h.dir, 'pkg', 'plain.js')];
  try {
    // setup.json이 없어도(지웠거나 깨졌다) 늘 빼는 보기는 부른다 (뒤에서 도는 서버를 끈다)
    setViews([view('web', true), view('plain')], froms);
    const said: string[] = [];
    removeSetup(h.records, line => said.push(line));
    assert.deepEqual(calls, ['web {}']);
    assert.match(said.join('\n'), /넣은 것이 없어요/);
    calls.length = 0;
    // 그 보기들이 없던 판에서 setup을 했다 (setup.json에 보기가 없다)
    setViews([]);
    runSetup({ root: ROOT, version: '0.1.0', dir: h.records, env: h.env });
    setViews([view('web', true), view('plain')], froms);
    removeSetup(h.records);
    assert.deepEqual(calls, ['web {}']);
    calls.length = 0;
    runSetup({ root: ROOT, version: '0.1.0', dir: h.records, env: h.env });
    removeSetup(h.records);
    assert.deepEqual(calls.sort(), ['plain {"server":"plain"}', 'web {"server":"web"}']);
  } finally {
    setViews([]);
    fs.rmSync(h.dir, { recursive: true, force: true });
  }
});

test('muwi setup reports other installed-but-unconfigured AI tools and muwi board exposes setupTools and tools', () => {
  const h = home();
  const CLI = path.join(ROOT, 'src', 'cli.ts');
  const env = { ...h.env, PATH: process.env.PATH, MUWI_DIR: h.records };
  const run = (args: string[]) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env });
  try {
    fs.mkdirSync(path.join(h.dir, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(h.dir, '.gemini', 'config'), { recursive: true });
    // Setting up only claude warns that antigravity-cli is also installed without muwi
    const onlyClaude = run(['setup', '--tool', 'claude']);
    assert.equal(onlyClaude.status, 0, onlyClaude.stderr);
    assert.match(onlyClaude.stdout, /커넥터를 아직 넣지 않은 AI 도구가 있어요:.*antigravity-cli/);
    // muwi board exposes setupTools and known tools for views
    const board1 = JSON.parse(run(['board']).stdout);
    assert.deepEqual(board1.setupTools, ['claude']);
    assert.ok(board1.tools.some((t: any) => t.id === 'antigravity-cli' && t.command === 'agy'));
    // Running setup --all connects antigravity-cli and clears the hint
    const all = run(['setup', '--all']);
    assert.equal(all.status, 0, all.stderr);
    assert.doesNotMatch(all.stdout, /커넥터를 아직 넣지 않은 AI 도구가 있어요/);
    const board2 = JSON.parse(run(['board']).stdout);
    assert.deepEqual(board2.setupTools.sort(), ['antigravity-cli', 'claude', 'gemini']);
  } finally {
    fs.rmSync(h.dir, { recursive: true, force: true });
  }
});
