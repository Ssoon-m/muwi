#!/usr/bin/env node
// 배포할 패키지를 사용자가 까는 그대로 깔아서 도는지 본다: 빌드 → npm pack → 패키지마다 빈 자리에 npm i -g → npm이 PATH에 건 muwi로 명령을 돌린다.
// node_modules 안에서는 .ts가 실행되지 않으므로, 빠뜨린 .js 변환이나 파일이 있으면 여기서 드러난다.
// npm이 거는 명령은 macOS·Linux에서는 <자리>/bin/muwi (패키지의 bin 파일로 가는 링크), Windows에서는 <자리>/muwi.cmd (npm이 만든 shim)다.
// 홈 폴더와 기록 폴더는 임시 폴더를 쓴다 (이 컴퓨터의 설치를 건드리지 않는다). elkjs는 npm에서 받는다.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { build } from './build.mjs';

const WIN = process.platform === 'win32';
// 훅 스크립트를 실행할 sh. Windows는 Claude Code처럼 Git for Windows의 sh를 쓴다
const gitSh = 'C:\\Program Files\\Git\\bin\\sh.exe';
const SH = WIN && fs.existsSync(gitSh) ? gitSh : 'sh';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'muwi-package-'));
const packs = path.join(tmp, 'packs');
fs.mkdirSync(packs);

// Windows의 npm은 npm.cmd라서 셸로 부른다 (인자는 경로와 옵션뿐이다)
const npm = (args, cwd = tmp) => execFileSync('npm', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], shell: WIN });
const pack = dir => path.join(packs, npm(['pack', dir, '--pack-destination', packs, '--silent']).trim().split('\n').pop());

/**
 * 같은 저장소의 다른 muwi 패키지에 기대는 패키지는 같은 버전을 npm에서 받는다. 아직 올리지 않은 판을 확인하므로,
 * 확인용 사본만 그 의존을 방금 만든 tarball로 바꿔서 만든다
 */
function packWith(folder, local) {
  const check = path.join(tmp, folder);
  fs.cpSync(build(folder), check, { recursive: true });
  const manifest = JSON.parse(fs.readFileSync(path.join(check, 'package.json'), 'utf8'));
  for (const [name, tgz] of Object.entries(local)) if (manifest.dependencies?.[name]) manifest.dependencies[name] = `file:${tgz.split(path.sep).join('/')}`;
  fs.writeFileSync(path.join(check, 'package.json'), JSON.stringify(manifest, null, 2));
  return pack(check);
}

const coreTgz = pack(build('core'));
const graphTgz = pack(build('graph'));
const webTgz = packWith('web', { '@muwi/core': coreTgz, '@muwi/graph': graphTgz });
const herdrTermTgz = packWith('herdr', { '@muwi/core': coreTgz });
const herdrTgz = packWith('herdr-app', { '@muwi/core': coreTgz, '@muwi/graph': graphTgz, '@muwi/herdr': herdrTermTgz, '@muwi/web': webTgz });
const orcaTermTgz = packWith('orca', { '@muwi/core': coreTgz });
const orcaTgz = packWith('orca-app', { '@muwi/core': coreTgz, '@muwi/graph': graphTgz, '@muwi/orca': orcaTermTgz, '@muwi/web': webTgz });

// Orca 앱 대신 답하는 orca (이 컴퓨터의 Orca를 건드리지 않는다): 있다고 하고, 플러그인을 불러 달라고 하면 됐다고 한다
const fakeOrca = path.join(tmp, 'fake-orca.cjs');
fs.writeFileSync(fakeOrca, "console.log(JSON.stringify({ ok: true, result: {} }));\n");

/** npm이 prefix에 건 명령 (macOS·Linux는 bin/<이름>, Windows는 <이름>.cmd) */
const binIn = (prefix, command) => (WIN ? path.join(prefix, `${command}.cmd`) : path.join(prefix, 'bin', command));
/** prefix에 깐 패키지의 폴더 */
const pkgIn = (prefix, name) => path.join(prefix, ...(WIN ? [] : ['lib']), 'node_modules', ...name.split('/'));

/** 패키지 하나를 빈 자리(npm prefix)에 npm i -g로 깐다. 그 패키지의 폴더와 npm이 건 명령을 돌려준다. label은 임시 폴더 이름 */
function installAlone(label, name, tgz, command = 'muwi') {
  const prefix = path.join(tmp, `${label}-prefix`);
  npm(['install', '-g', '--prefix', prefix, tgz, '--no-audit', '--no-fund', '--silent']);
  return { pkg: pkgIn(prefix, name), bin: binIn(prefix, command) };
}

/** 자리마다 홈과 기록 폴더를 따로 쓴다. Orca는 늘 흉내 낸 것을 부른다 */
function envFor(name) {
  const home = path.join(tmp, `${name}-home`);
  fs.mkdirSync(path.join(home, '.config', 'herdr-app', 'mods'), { recursive: true });
  return { home, env: { ...process.env, HOME: home, USERPROFILE: home, MUWI_DIR: path.join(home, '.muwi'), MUWI_SESSION: 'check', MUWI_ORCA: fakeOrca, MUWI_WEB_PORT: '0' } };
}

function runner(env) {
  const run = (cmd, args, input = '') => {
    // Windows에서 .cmd는 셸로만 실행된다. 셸을 거치면 인자의 따옴표가 깨지므로 .cmd에는 간단한 인자만 준다
    const shell = WIN && /\.cmd$/i.test(cmd);
    const r = spawnSync(cmd, args, { env, input, encoding: 'utf8', shell });
    assert.equal(r.status, 0, `${path.basename(cmd)} ${args.join(' ')}\n${r.stdout}${r.stderr}`);
    return r.stdout;
  };
  return run;
}

const version = JSON.parse(fs.readFileSync(path.join(build('core'), 'package.json'), 'utf8')).version;
const plan = JSON.stringify({ title: '확인', nodes: [{ id: 'a', title: 'A' }, { id: 'b', title: 'B', after: ['a'] }] });

// 실행되는 코드는 모두 .js다 (도구에 넣는 Pi·oh-my-pi 플러그인 파일과 그래프 칸의 타입 파일만 .ts로 남는다)
function onlyAllowedTs(pkg) {
  const allowed = ['app/muwi/gpui-kit.d.ts', 'connectors/omp/muwi.ts', 'connectors/pi/muwi.ts'];
  const ts = [];
  const walk = dir => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) e.name !== 'node_modules' && walk(p);
      else if (e.name.endsWith('.ts')) ts.push(path.relative(pkg, p).split(path.sep).join('/'));
    }
  };
  walk(pkg);
  assert.deepEqual(ts.filter(f => !allowed.includes(f)), []);
}

// ---- 코어(@muwi/core)만 깔았을 때: npm이 건 명령으로 기록과 setup이 돈다
{
  const { pkg, bin } = installAlone('core', '@muwi/core', coreTgz);
  const { home, env } = envFor('core');
  const run = runner(env);
  onlyAllowedTs(pkg);
  assert.equal(run(bin, ['--version']).trim(), version);
  // 인자에 JSON이 들어가는 명령은 npm이 건 명령이 실행하는 파일을 node로 바로 부른다 (Windows의 .cmd는 따옴표가 깨진다)
  const muwi = (...args) => (WIN ? run(process.execPath, [path.join(pkg, 'bin', 'muwi.js'), ...args]) : run(bin, args));
  muwi('plan', '--work', 'w', '--request', '확인', plan);
  muwi('node', 'a', 'start');
  assert.match(muwi('show', '--work', 'w'), /A/);
  run(bin, ['setup']);
  const wrapper = path.join(home, '.local', 'bin', WIN ? 'muwi.cmd' : 'muwi');
  assert.equal(run(wrapper, ['--version']).trim(), version);
  run(bin, ['setup', '--remove']);
  assert.equal(fs.existsSync(wrapper), false);
}

// ---- @muwi/web만 깔았을 때: 코어와 그래프 칸(@muwi/graph)이 따라 들어오고, muwi web이 서버를 뒤에서 띄워 그래프 칸을 브라우저에 내놓는다
{
  const { pkg: web, bin } = installAlone('web', '@muwi/web', webTgz, 'muwi-web');
  const core = path.join(web, 'node_modules', '@muwi', 'core');
  const { home, env } = envFor('web');
  const run = runner(env);
  onlyAllowedTs(web);
  onlyAllowedTs(core);
  assert.equal(run(bin, ['--version']).trim(), version);
  assert.match(run(bin, ['--help']), /muwi web/);
  const muwi = (...args) => (WIN ? run(process.execPath, [path.join(web, 'bin', 'muwi.js'), ...args]) : run(bin, args));
  muwi('plan', '--work', 'w', '--request', '확인', plan);
  run(bin, ['setup']);
  const setup = JSON.parse(fs.readFileSync(path.join(home, '.muwi', 'setup.json'), 'utf8'));
  assert.equal(setup.views[0].path, path.join(fs.realpathSync(web), 'src', 'view.js'));
  assert.equal(setup.terminals, undefined);
  // 서버를 띄운다 (브라우저는 열지 않는다). 주소의 토큰으로 페이지·그래프 칸·board가 나오고, 토큰이 없으면 막는다
  const said = run(bin, ['web', '--no-open']);
  const url = said.match(/http:\/\/127\.0\.0\.1:\d+\/\?t=[\w-]+/)?.[0];
  assert.ok(url, said);
  const { origin, searchParams } = new URL(url);
  const token = searchParams.get('t');
  try {
    assert.equal((await fetch(url)).status, 200);
    assert.equal((await fetch(origin + '/')).status, 403);
    const main = await (await fetch(`${origin}/main.js?t=${token}`)).text();
    assert.doesNotMatch(main, /from\s*["'](gpui-kit|gpui-base|herdr)["']/);
    // 그래프 칸과 같은 모양으로 부른다: Windows는 cmd.exe /d /c muwi.cmd …
    const wrapper = path.join(home, '.local', 'bin', WIN ? 'muwi.cmd' : 'muwi');
    const exec = args => {
      const [command, argv] = WIN ? ['cmd.exe', ['/d', '/c', wrapper, ...args]] : [wrapper, args];
      return fetch(`${origin}/api/exec`, { method: 'POST', headers: { 'x-muwi-token': token, 'content-type': 'application/json' }, body: JSON.stringify({ command, args: argv, cwd: null, timeout: 30000 }) });
    };
    const ran = await (await exec(['board'])).json();
    assert.equal(ran.code, 0, JSON.stringify(ran));
    assert.equal(JSON.parse(ran.stdout).selected.work, 'w');
    // 빈칸이 든 인자도 그대로 간다 (Windows는 cmd를 거친다)
    const titled = await (await exec(['title', 'w', '--', 'New title'])).json();
    assert.equal(titled.code, 0, JSON.stringify(titled));
    assert.match(muwi('status'), /New title/);
    // 그래프 칸이 부르지 않는 명령은 실행하지 않는다
    assert.equal((await exec(['setup', '--remove'])).status, 403);
    assert.match(run(bin, ['web', '--status']), /떠 있어요/);
  } finally {
    assert.match(run(bin, ['web', 'stop']), /껐어요/);
  }
  run(bin, ['setup', '--remove']);
}

// ---- @muwi/herdr만 깔았을 때: 코어는 그 안에 따라 들어오고, setup이 Herdr 터미널 연결의 경로를 적어 둔다 (보기는 없다)
{
  const { pkg, bin } = installAlone('herdr', '@muwi/herdr', herdrTermTgz);
  const { home, env } = envFor('herdr');
  const run = runner(env);
  onlyAllowedTs(pkg);
  assert.equal(run(bin, ['--version']).trim(), version);
  assert.doesNotMatch(run(bin, ['--help']), /muwi layout/);
  run(bin, ['setup']);
  const setup = JSON.parse(fs.readFileSync(path.join(home, '.muwi', 'setup.json'), 'utf8'));
  assert.deepEqual(setup.terminals.map(t => t.path), [path.join(fs.realpathSync(pkg), 'src', 'terminals.js')]);
  assert.equal(setup.views, undefined);
  run(bin, ['setup', '--remove']);
}

// ---- @muwi/herdr-app만 깔았을 때: 코어와 Herdr 터미널 연결(@muwi/herdr)은 그 안에 따라 들어오고, 보기가 더하는 명령과 그래프 배치(elkjs)까지 돈다
{
  const { pkg: herdr, bin } = installAlone('herdr-app', '@muwi/herdr-app', herdrTgz);
  const core = path.join(herdr, 'node_modules', '@muwi', 'core');
  const terminals = path.join(herdr, 'node_modules', '@muwi', 'herdr');
  const { home, env } = envFor('herdr-app');
  const run = runner(env);
  onlyAllowedTs(herdr);
  onlyAllowedTs(core);
  onlyAllowedTs(terminals);
  // 그래프 칸은 코어가 아니라 그 보기에 따라 들어온 @muwi/graph에 든다
  assert.ok(fs.existsSync(path.join(herdr, 'node_modules', '@muwi', 'graph', 'ui', 'main.js')));
  assert.equal(fs.existsSync(path.join(core, 'ui')), false);
  assert.equal(run(bin, ['--version']).trim(), version);
  assert.match(run(bin, ['--help']), /muwi layout/);
  const muwi = (...args) => (WIN ? run(process.execPath, [path.join(herdr, 'bin', 'muwi.js'), ...args]) : run(bin, args));
  muwi('plan', '--work', 'w', '--request', '확인', plan);
  muwi('node', 'a', 'start');
  const board = JSON.parse(muwi('board'));
  assert.equal(board.selected.layout.nodes.length, 2);
  assert.deepEqual(board.selected.layoutProblems, []);
  // setup: 터미널용 명령과 그래프 칸을 넣고 연결과 보기의 경로를 적어 둔다. 그 뒤로는 코어의 명령도 둘을 쓴다
  run(bin, ['setup']);
  const setup = JSON.parse(fs.readFileSync(path.join(home, '.muwi', 'setup.json'), 'utf8'));
  assert.deepEqual(setup.terminals.map(t => t.path), [path.join(fs.realpathSync(terminals), 'src', 'terminals.js')]);
  assert.equal(setup.views[0].path, path.join(fs.realpathSync(herdr), 'src', 'view.js'));
  // 웹 보기(@muwi/web)도 함께 붙는다
  assert.equal(setup.views[1].path, path.join(fs.realpathSync(path.join(herdr, 'node_modules', '@muwi', 'web')), 'src', 'view.js'));
  assert.match(run(bin, ['--help']), /muwi web/);
  assert.ok(fs.existsSync(path.join(home, '.config', 'herdr-app', 'mods', 'muwi', 'main.js')));
  const wrapper = path.join(home, '.local', 'bin', WIN ? 'muwi.cmd' : 'muwi');
  assert.equal(JSON.parse(run(wrapper, ['board'])).selected.work, 'w');
  // 웹 보기가 없던 판의 setup이 적은 setup.json(Herdr 앱 보기 하나)이어도 ~/.local/bin/muwi에 웹 보기가 붙고(Herdr 앱 보기가 함께 붙인다),
  // 그 명령으로 한 setup(훅의 refreshSetup도 같다)이 웹 보기를 함께 적는다
  fs.writeFileSync(path.join(home, '.muwi', 'setup.json'), JSON.stringify({ ...setup, views: [setup.views[0]] }));
  assert.match(run(wrapper, ['web', '--status']), /떠 있지 않아요/);
  run(wrapper, ['setup']);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, '.muwi', 'setup.json'), 'utf8')).views.map(v => v.package), ['@muwi/herdr-app', '@muwi/web']);
  // 훅: 모든 도구가 들어오는 입구(tool.sh <도구>)가 지침을 돌려준다 (Windows는 Git Bash의 sh로)
  const start = run(SH, [path.join(core, 'hooks', 'tool.sh'), 'claude'], JSON.stringify({ session_id: 'c1', hook_event_name: 'SessionStart', source: 'startup' }));
  assert.match(JSON.parse(start).hookSpecificOutput.additionalContext, /작업 기록 \(muwi\)/);

  // 커넥터 하나를 넣어 본다 (Claude Code: settings.json에 훅, ~/.claude/skills에 사용법). 넣은 훅 명령을 그대로 실행해 본다
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  run(bin, ['setup', '--tool', 'claude']);
  const settings = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'));
  const command = settings.hooks.SessionStart[0].hooks[0].command;
  // 훅은 기록 폴더의 입구(.hook.sh)를 부르고, 입구가 설치된 코어의 hooks/tool.sh로 넘긴다
  assert.match(command, /\.muwi[\\/]\.hook\.sh" claude$/);
  const viaClaude = run(SH, ['-c', command], JSON.stringify({ session_id: 'c2', hook_event_name: 'SessionStart', source: 'startup' }));
  assert.match(JSON.parse(viaClaude).hookSpecificOutput.additionalContext, /작업 기록 \(muwi\)/);
  assert.ok(fs.existsSync(path.join(home, '.claude', 'skills', 'muwi', 'SKILL.md')));

  // 새 판 알림: 캐시에 더 새 판이 있으면 보기가 읽는 board에 싣고, 세션 시작 훅이 Claude Code 화면에 알린다 (npm에 묻지 않는다).
  // CI에서는 알림이 꺼지므로 이 확인에서만 켠다
  const loud = { ...env, CI: '', NO_UPDATE_NOTIFIER: '', MUWI_NO_UPDATE_CHECK: '', XDG_CACHE_HOME: path.join(home, '.cache') };
  const cache = path.join(home, '.cache', 'muwi', 'update.json');
  fs.mkdirSync(path.dirname(cache), { recursive: true });
  fs.writeFileSync(cache, JSON.stringify({ name: '@muwi/herdr-app', latest: '99.0.0', checkedAt: Date.now() }));
  const runLoud = runner(loud);
  const told = (WIN ? runLoud(process.execPath, [path.join(herdr, 'bin', 'muwi.js'), 'board']) : runLoud(bin, ['board']));
  assert.equal(JSON.parse(told).update.latest, '99.0.0');
  const viaClaudeNew = runLoud(SH, ['-c', command], JSON.stringify({ session_id: 'c3', hook_event_name: 'SessionStart', source: 'startup' }));
  assert.match(JSON.parse(viaClaudeNew).systemMessage, /muwi 99\.0\.0이 나왔어요 .*muwi update/);
  run(bin, ['setup', '--remove']);
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8')).hooks, undefined);
  assert.equal(fs.existsSync(path.join(home, '.config', 'herdr-app', 'mods', 'muwi')), false);
}

/** Orca 플러그인 폴더에 패널·워커와 코어의 그래프 칸이 모였고, 그래프 칸이 부르는 Herdr 앱 모듈은 흉내로 바뀌었다 */
function pluginStaged(home) {
  const plugin = path.join(home, '.muwi', '.orca-plugin');
  for (const f of ['orca-plugin.json', 'index.html', 'boot.js', 'gpui.js', 'herdr.js', 'worker.mjs', 'main.js', 'lanes.js', 'pin.svg']) assert.ok(fs.existsSync(path.join(plugin, f)), `플러그인 폴더에 ${f}가 없어요`);
  assert.doesNotMatch(fs.readFileSync(path.join(plugin, 'main.js'), 'utf8'), /from\s*["'](gpui-kit|gpui-base|herdr)["']/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(plugin, 'orca-plugin.json'), 'utf8')).version, version);
  return plugin;
}

// ---- @muwi/orca만 깔았을 때: 코어는 그 안에 따라 들어오고, setup이 Orca 터미널 연결의 경로를 적어 둔다 (보기는 없다)
{
  const { pkg, bin } = installAlone('orca', '@muwi/orca', orcaTermTgz, 'muwi-orca');
  const { home, env } = envFor('orca');
  const run = runner(env);
  onlyAllowedTs(pkg);
  assert.equal(run(bin, ['--version']).trim(), version);
  run(bin, ['setup']);
  const setup = JSON.parse(fs.readFileSync(path.join(home, '.muwi', 'setup.json'), 'utf8'));
  assert.deepEqual(setup.terminals.map(t => t.path), [path.join(fs.realpathSync(pkg), 'src', 'terminals.js')]);
  assert.equal(setup.views, undefined);
  run(bin, ['setup', '--remove']);
}

// ---- @muwi/orca-app만 깔았을 때: Orca 터미널 연결과 코어가 따라 들어오고, setup이 그래프 패널 플러그인을 놓고 Orca에 알린다. 그래프 칸이 읽는 board가 돈다
{
  const { pkg: app, bin } = installAlone('orca-app', '@muwi/orca-app', orcaTgz, 'muwi-orca');
  const core = path.join(app, 'node_modules', '@muwi', 'core');
  const terminals = path.join(app, 'node_modules', '@muwi', 'orca');
  const { home, env } = envFor('orca-app');
  const run = runner(env);
  onlyAllowedTs(app);
  onlyAllowedTs(core);
  onlyAllowedTs(terminals);
  // 그래프 칸은 코어가 아니라 그 보기에 따라 들어온 @muwi/graph에 든다
  assert.ok(fs.existsSync(path.join(app, 'node_modules', '@muwi', 'graph', 'ui', 'main.js')));
  assert.equal(fs.existsSync(path.join(core, 'ui')), false);
  assert.equal(run(bin, ['--version']).trim(), version);
  run(bin, ['setup']);
  const setup = JSON.parse(fs.readFileSync(path.join(home, '.muwi', 'setup.json'), 'utf8'));
  assert.deepEqual(setup.terminals.map(t => t.path), [path.join(fs.realpathSync(terminals), 'src', 'terminals.js')]);
  assert.equal(setup.views[0].path, path.join(fs.realpathSync(app), 'src', 'view.js'));
  assert.equal(setup.views[1].path, path.join(fs.realpathSync(path.join(app, 'node_modules', '@muwi', 'web')), 'src', 'view.js'));
  const plugin = pluginStaged(home);
  // setup이 건 muwi 명령 (Orca 패널의 워커가 부르는 것)으로 그래프 칸이 읽는 기록이 나온다
  const wrapper = path.join(home, '.local', 'bin', WIN ? 'muwi.cmd' : 'muwi');
  const muwi = (...args) => (WIN ? run(process.execPath, [path.join(app, 'bin', 'muwi.js'), ...args]) : run(wrapper, args));
  muwi('plan', '--work', 'w', '--request', '확인', plan);
  assert.equal(JSON.parse(run(wrapper, ['board'])).selected.layout.nodes.length, 2);
  run(bin, ['setup', '--remove']);
  assert.equal(fs.existsSync(plugin), false);
}

// ---- @muwi/herdr-app과 @muwi/orca-app을 같은 자리에 깔았을 때: 명령이 겹치지 않고(muwi, muwi-orca), 어느 쪽으로 setup해도 두 연결과 두 보기가 함께 남는다. 둘 다 붙이는 웹 보기는 한 번만
{
  const prefix = path.join(tmp, 'both-prefix');
  npm(['install', '-g', '--prefix', prefix, herdrTgz, orcaTgz, '--no-audit', '--no-fund', '--silent']);
  const { home, env } = envFor('both');
  const run = runner(env);
  const read = () => JSON.parse(fs.readFileSync(path.join(home, '.muwi', 'setup.json'), 'utf8'));
  const owners = s => ({ terminals: s.terminals.map(t => path.basename(path.dirname(path.dirname(t.path)))), views: s.views.map(v => path.basename(path.dirname(path.dirname(v.path)))) });
  run(binIn(prefix, 'muwi'), ['setup']);
  run(binIn(prefix, 'muwi-orca'), ['setup']);
  assert.deepEqual(owners(read()), { terminals: ['orca', 'herdr'], views: ['orca-app', 'web', 'herdr-app'] });
  assert.ok(fs.existsSync(path.join(home, '.config', 'herdr-app', 'mods', 'muwi', 'main.js')));
  pluginStaged(home);
  // Herdr 쪽 명령으로 다시 setup해도 Orca 것이 빠지지 않는다
  run(binIn(prefix, 'muwi'), ['setup']);
  assert.deepEqual(owners(read()), { terminals: ['herdr', 'orca'], views: ['herdr-app', 'web', 'orca-app'] });
  // 웹 보기는 두 패키지에 따로 들어 있다. setup.json에 적힌 사본(Orca 쪽)과 다른 쪽(Herdr 쪽) 명령으로 setup --remove해도 그 보기로 빼서 서버가 꺼진다
  run(binIn(prefix, 'muwi-orca'), ['setup']);
  assert.match(read().views.find(v => v.package === '@muwi/web').path, /orca-app/);
  assert.match(run(binIn(prefix, 'muwi'), ['web', '--no-open']), /띄웠어요/);
  const removed = run(binIn(prefix, 'muwi'), ['setup', '--remove']);
  assert.doesNotMatch(removed, /불러오지 못해서/);
  assert.match(removed, /웹 보기 서버는 1분 안에 꺼져요/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, '.muwi', '.web.json'), 'utf8')).pid, undefined);
  assert.match(run(binIn(prefix, 'muwi'), ['web', 'stop']), /껐어요/);
  // 아래는 두 패키지가 모두 setup된 상태에서 시작한다
  run(binIn(prefix, 'muwi'), ['setup']);
  // Orca 쪽으로 마지막에 setup하고(명령과 훅이 @muwi/orca-app의 코어를 가리킨다) @muwi/orca-app을 지워도, 명령과 훅은 Herdr 쪽 코어로 돈다
  run(binIn(prefix, 'muwi-orca'), ['setup']);
  npm(['rm', '-g', '--prefix', prefix, '@muwi/orca-app', '--no-audit', '--no-fund', '--silent']);
  const wrapper = path.join(home, '.local', 'bin', WIN ? 'muwi.cmd' : 'muwi');
  assert.equal(run(wrapper, ['--version']).trim(), version);
  const start = run(SH, [path.join(home, '.muwi', '.hook.sh'), 'claude'], JSON.stringify({ session_id: 'b1', hook_event_name: 'SessionStart', source: 'startup' }));
  assert.match(JSON.parse(start).hookSpecificOutput.additionalContext, /작업 기록 \(muwi\)/);
  // 남은 코어의 훅이 돌면서 그 코어로 다시 맞췄다
  assert.match(read().root, /herdr-app/);
  run(binIn(prefix, 'muwi'), ['setup', '--remove']);
  assert.equal(fs.existsSync(path.join(home, '.config', 'herdr-app', 'mods', 'muwi')), false);
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`패키지 확인: @muwi/core·@muwi/graph·@muwi/web·@muwi/herdr·@muwi/orca·@muwi/herdr-app·@muwi/orca-app ${version}을 하나씩, 그리고 Herdr·Orca 보기를 함께 npm i -g로 깔아서, npm이 건 명령으로 명령, 그래프 배치, setup, 훅, Claude Code 커넥터, Orca 플러그인, 웹 보기 서버가 돈다`);
