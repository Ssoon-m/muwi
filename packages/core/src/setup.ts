// muwi setup: npm으로 받은 muwi를 쓸 수 있게 넣는다.
//   터미널과 보기가 부를 muwi 명령(~/.local/bin), 붙은 터미널 연결과 보기, 고른 AI 도구에 커넥터(지침·사용법 skill·훅).
//   보기에 무엇을 넣는지는 보기가 안다 (보기 규격의 setup). 여기서는 부르고, 불러온 경로를 적어 둔다 (그 뒤의 명령과 훅이 같은 것을 불러온다).
//   도구마다 무엇을 어디에 넣는지는 그 도구의 커넥터가 안다 (src/connectors). 여기서는 고른 도구들에 차례로 넣고 기록한다.
// 남의 설정은 건드리지 않는다. 우리 것은 명령 앞의 표시와 구간 표시로 알아본다.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pluginEntries, pluginFailures, pluginPackages, pluginPaths, views, type PluginEntry, type ViewInstall } from './plugins.ts';
import { nowIso, readJson, writeJson } from './store.ts';
import { copyDir, installBlock, shPath, uninstallBlock, writeText } from './connectors/files.ts';
import { adapterOf } from './connectors/index.ts';
import { ourHooks } from './connectors/settings-hooks.ts';
import { TOOLS, toolHome, toolSkills, type Tool } from './connectors/tools.ts';
import type { Wired } from './connectors/types.ts';

export { BLOCK_END, BLOCK_START, installBlock, instructionText, removeBlock, uninstallBlock, upsertBlock } from './connectors/files.ts';
export { HOOK_MARK, removeHooks } from './connectors/settings-hooks.ts';

// ── muwi setup ──────────────────────────────────────────────────────────

/** muwi setup이 무엇을 넣었는지. 다음 실행과 제거가 이걸 본다 */
export type Install = {
  root: string;
  version: string;
  bin?: string;
  /** Windows에서 넣은 muwi.cmd */
  cmd?: string;
  /** 터미널 연결 모듈의 경로와 그 패키지. muwi 명령과 훅이 이 경로에서 불러온다 (plugins.ts의 loadPlugins). 예전 판은 경로만 적었다 */
  terminals?: (PluginEntry | string)[] | string;
  /** 보기 모듈의 경로와 그 패키지, 그 보기가 넣은 것 (뺄 때 그 보기에 그대로 돌려준다) */
  views?: (PluginEntry & { installed?: ViewInstall })[];
  /** 훅 입구와 ~/.local/bin/muwi가 차례로 찾는 코어들 (첫째가 root). 함께 깐 패키지 하나를 지워도 남은 코어로 돈다 */
  roots?: string[];
  /** 도구의 훅이 부르는 입구 스크립트 */
  hook?: string;
  /** 커넥터를 넣은 도구들 (도구 id → 넣은 것) */
  tools?: Record<string, ToolInstall>;
  at: string;
};

/** 한 도구에 넣은 것: 지침 구간을 넣은 파일, 사용법 skill 폴더, 훅·플러그인 */
export type ToolInstall = { instructions?: string; skill?: string } & Wired;

export type Places = { home: string; bin: string; cmd: string; nodeCache: string };

/** 도구의 훅이 부르는 입구 스크립트. 기록 폴더에 둔다 (작업 폴더와 섞이지 않게 .으로 시작한다) */
export const hookLauncher = (dir: string) => path.join(dir, '.hook.sh');

export function places(env: NodeJS.ProcessEnv = process.env): Places {
  const home = env.HOME || os.homedir();
  return {
    home,
    bin: path.join(home, '.local', 'bin', 'muwi'),
    // Windows의 PowerShell·cmd와 보기가 쓰는 명령 (sh 스크립트는 Git Bash에서만 실행된다)
    cmd: path.join(home, '.local', 'bin', 'muwi.cmd'),
    // src/find-node.sh가 로그인 셸에서 찾은 Node 경로를 적어 두는 곳
    nodeCache: path.join(env.XDG_CACHE_HOME || path.join(home, '.cache'), 'muwi', 'node'),
  };
}

/** 설치 기록 */
const installFile = (dir: string) => path.join(dir, 'setup.json');
export const readInstall = (dir: string) => readJson<Install>(installFile(dir));

const WRAPPER_MARK = '# muwi setup이 만든 파일';
/** muwi.cmd의 표시. cmd.exe가 읽는 파일이라 ASCII로 적는다 */
const CMD_MARK = 'rem Created by muwi setup.';

/**
 * 터미널과 보기에서 쓸 muwi 명령. 설치된 위치의 bin/muwi를 부른다.
 * Node는 실행할 때마다 bin/muwi가 찾는다 (nvm 기본 버전을 바꾸면 따라간다).
 * setup을 실행한 Node는 다른 곳에서 못 찾을 때만 쓴다.
 */
function wrapper(roots: string[], platform: NodeJS.Platform): string {
  return [
    '#!/bin/sh',
    `${WRAPPER_MARK}. 고치지 말고 muwi setup을 다시 실행해요.`,
    '# 함께 깐 muwi 패키지(@muwi/herdr-app, @muwi/orca-app)는 저마다 코어를 갖고 있다. 하나를 지워도 남은 코어로 돈다',
    `for root in ${roots.map(r => `"${shPath(r, platform)}"`).join(' ')}; do`,
    `  [ -f "$root/bin/muwi" ] && MUWI_SETUP_NODE="${shPath(process.execPath, platform)}" exec "$root/bin/muwi" "$@"`,
    'done',
    'echo "muwi: 설치된 muwi를 찾지 못했어요. npm으로 muwi 패키지를 다시 깔고 muwi setup을 실행하세요." >&2',
    'exit 127',
    '',
  ].join('\n');
}

/**
 * 도구의 훅이 부르는 입구. 설치된 코어 중 남아 있는 것의 hooks/tool.sh로 넘긴다.
 * 남은 코어의 훅이 돌면 refreshSetup이 적어 둔 root가 없어진 것을 보고 그 코어로 다시 맞춘다.
 * 하나도 없으면 도구를 막지 않고 조용히 끝낸다 (답이 늘 JSON이어야 하는 도구에는 빈 JSON)
 */
function hookScript(roots: string[], platform: NodeJS.Platform): string {
  return [
    '#!/bin/sh',
    `${WRAPPER_MARK}. 고치지 말고 muwi setup을 다시 실행해요.`,
    `for root in ${roots.map(r => `"${shPath(r, platform)}"`).join(' ')}; do`,
    '  [ -f "$root/hooks/tool.sh" ] && exec sh "$root/hooks/tool.sh" "$@"',
    'done',
    `case "\${1:-}" in antigravity-cli) printf '{}' ;; esac`,
    'exit 0',
    '',
  ].join('\n');
}

/**
 * 함께 깔린 다른 코어들: 붙은 연결과 보기가 든 패키지가 쓰는 @muwi/core (Node가 찾는 대로 위로 올라가며 node_modules에서 찾는다).
 * 첫째는 이 코어. 같은 코어는 한 번만 (실제 경로로 견준다)
 */
export function coreRoots(root: string, froms: string[] = [...pluginPaths().terminals, ...pluginPaths().views]): string[] {
  const real = (p: string) => {
    try {
      return fs.realpathSync(p);
    } catch {
      return p;
    }
  };
  const roots = [root];
  const seen = new Set([real(root)]);
  for (const from of froms) {
    for (let d = path.dirname(from); d !== path.dirname(d); d = path.dirname(d)) {
      const core = path.join(d, 'node_modules', '@muwi', 'core');
      if (!fs.existsSync(path.join(core, 'hooks', 'tool.sh'))) continue;
      const r = real(core);
      if (!seen.has(r)) {
        seen.add(r);
        roots.push(r);
      }
      break;
    }
  }
  return roots;
}

/** 설치된 곳의 명령 파일: npm으로 받은 사본은 .js로 바꾼 cli.js, 저장소에서는 cli.ts */
const cliFile = (root: string) => {
  const js = path.join(root, 'src', 'cli.js');
  return fs.existsSync(js) ? js : path.join(root, 'src', 'cli.ts');
};

/**
 * 배치 파일에 적을 경로. 배치 파일은 %를 변수로 읽는다: 경로의 %는 %%로 적는다 (사용자 폴더 이름에 %가 있을 수 있다).
 * cmd는 배치 파일을 콘솔 코드 페이지(한국어 Windows는 949)로 읽어서 UTF-8로 적은 한글 같은 글자가 어긋난다:
 * 그런 글자가 든 경로가 사용자 폴더 아래면 그 앞부분을 환경 변수(%LOCALAPPDATA%, %APPDATA%, %USERPROFILE%)로 적는다 (변수의 값은 코드 페이지를 거치지 않는다).
 * 영문 경로는 그대로 적는다 (환경 변수를 덜어 낸 채 실행되어도 찾게)
 */
function batchPath(p: string, env: NodeJS.ProcessEnv): string {
  const esc = (s: string) => s.replace(/%/g, '%%');
  if (/^[\x20-\x7e]*$/.test(p)) return esc(p);
  const lower = p.toLowerCase();
  const homes = ['LOCALAPPDATA', 'APPDATA', 'USERPROFILE']
    .map(name => ({ name, dir: (env[name] ?? '').replace(/[\\/]+$/, '') }))
    .filter(h => h.dir)
    // 더 깊은 폴더부터 (%APPDATA%는 %USERPROFILE% 아래에 있다)
    .sort((a, b) => b.dir.length - a.dir.length);
  for (const { name, dir } of homes) {
    const rest = p.slice(dir.length);
    if (lower.startsWith(dir.toLowerCase()) && (rest === '' || rest[0] === '\\' || rest[0] === '/')) return `%${name}%${esc(rest)}`;
  }
  return esc(p);
}

/**
 * Windows의 PowerShell·cmd에서 쓸 muwi.cmd. setup을 실행한 Node로 cli.ts를 바로 실행한다.
 * 그 Node가 없어졌으면 PATH의 node를 쓴다 (멀티플렉서가 띄운 프로그램도 사용자 PATH를 받는다).
 * env: 사용자 폴더를 찾을 환경 (batchPath)
 */
export function cmdWrapper(roots: string[], node = process.execPath, env: NodeJS.ProcessEnv = process.env): string {
  // 레지스트리로 지연 확장을 켠 사람은 !도 지워진다: 이 파일 안에서는 끈다
  const at = (p: string) => batchPath(p, env);
  return [
    '@echo off',
    `${CMD_MARK} Do not edit. Run muwi setup again.`,
    'setlocal DisableDelayedExpansion',
    `set "MUWI_NODE=${at(node)}"`,
    'if not exist "%MUWI_NODE%" set "MUWI_NODE=node"',
    // 함께 깐 패키지의 코어들. 앞의 것이 남아 있으면 그것을 쓴다 (뒤에서부터 덮어 적는다)
    'set "MUWI_CLI="',
    ...[...roots].reverse().map(r => `if exist "${at(cliFile(r))}" set "MUWI_CLI=${at(cliFile(r))}"`),
    'if not defined MUWI_CLI (',
    '  echo muwi: no installed muwi found. Reinstall a muwi package and run muwi setup. 1>&2',
    '  exit /b 1',
    ')',
    '"%MUWI_NODE%" "%MUWI_CLI%" %*',
    'exit /b %ERRORLEVEL%',
    '',
  ].join('\r\n');
}

/** setup이 넣은 명령 파일인가 (그 자리에 다른 프로그램이 있으면 setup은 넣지 않고 건드리지도 않는다). 웹 보기도 이것만 실행한다 */
export function isOurWrapper(file: string): boolean {
  return wrapperState(file) === 'ours';
}

/**
 * 그 자리의 명령 파일: setup이 넣은 것(ours), 다른 파일(foreign), 없음(missing), 읽지 못함(unread: 백신이나 색인이 잠깐 잡았다).
 * 뒤에서 도는 웹 보기 서버는 읽지 못한 것을 다른 프로그램으로 보지 않고 다음에 다시 본다 (setup은 다른 파일에 다 적은 뒤 바꿔 넣으므로 반쯤 적힌 글은 없다)
 */
export function wrapperState(file: string): 'ours' | 'foreign' | 'missing' | 'unread' {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : code === 'EISDIR' ? 'foreign' : 'unread';
  }
  return text.includes(WRAPPER_MARK) || text.includes(CMD_MARK) ? 'ours' : 'foreign';
}

export type SetupOptions = {
  root: string; version: string; dir: string; env?: NodeJS.ProcessEnv; log?: (line: string) => void;
  /** 커넥터를 넣을 도구들 (도구 id) */
  tools?: string[];
  /** 어느 OS에 넣는가 (테스트가 Windows를 흉내 낼 때 준다) */
  platform?: NodeJS.Platform;
  /** 사람이 muwi setup을 실행했다: 보기가 점검하고 상태를 알린다 (훅이 업데이트 뒤에 다시 맞출 때는 아니다) */
  report?: boolean;
};

/**
 * 넣는다: 터미널용 명령, 붙은 보기(그래프 칸 등), 고른 도구들의 커넥터. 터미널 연결과 보기를 불러온 경로를 적어 둔다.
 * 커넥터는 그 도구에 지침, 사용법 skill, 훅(또는 플러그인 파일)을 넣는다. 전에 넣었던 도구는 다시 실행할 때 고르지 않아도 새 판으로 맞춘다.
 */
export function runSetup(o: SetupOptions): Install {
  const env = o.env ?? process.env;
  const log = o.log ?? (() => {});
  const platform = o.platform ?? process.platform;
  const p = places(env);
  let before: Install | null = null;
  try {
    before = readInstall(o.dir);
  } catch (e: any) {
    // 기록이 깨졌다: 새로 적는다. 무엇을 넣었는지 모르므로 전에 넣은 도구는 다시 골라야 한다
    log(`${e?.message ?? e}. 새로 적어요. 전에 커넥터를 넣은 도구가 있으면 다시 골라 주세요 (muwi setup --tool <도구>).`);
  }
  const install: Install = { root: o.root, version: o.version, at: nowIso() };
  // 함께 깐 패키지의 코어들 (첫째가 이 코어). 훅 입구와 명령이 이 순서로 남아 있는 것을 찾는다
  const roots = coreRoots(o.root);
  if (roots.length > 1) install.roots = roots;
  const hook = hookLauncher(o.dir);
  writeText(hook, hookScript(roots, platform), 0o755);
  install.hook = hook;
  const block = fs.readFileSync(path.join(o.root, 'hooks', 'instructions.md'), 'utf8');
  const skill = path.join(o.root, 'skills', 'muwi');

  // Node를 바꿨으면 setup을 다시 실행해서 알린다. 다음 실행 때 로그인 셸에서 다시 찾는다
  fs.rmSync(p.nodeCache, { force: true });

  if (fs.existsSync(p.bin) && !isOurWrapper(p.bin)) {
    log(`${p.bin}에 다른 파일이 있어서 명령은 넣지 않았어요.`);
  } else {
    writeText(p.bin, wrapper(roots, platform), 0o755);
    fs.chmodSync(p.bin, 0o755);
    install.bin = p.bin;
    log(`muwi 명령: ${p.bin}`);
    // npm이 PATH에 건 명령 이름이 muwi가 아닌 패키지(@muwi/orca-app의 muwi-orca)도 있다. 그때 muwi는 이것뿐이다
    if (platform !== 'win32' && !(env.PATH ?? '').split(path.delimiter).some(d => path.resolve(d) === path.dirname(p.bin))) {
      log(`  ${path.dirname(p.bin)}이 PATH에 없어요. 셸 설정(~/.zshrc 등)에 넣어야 터미널과 AI가 muwi 명령을 찾아요: export PATH="$HOME/.local/bin:$PATH"`);
    }
  }
  // Windows: PowerShell·cmd와 보기가 쓰는 muwi.cmd도 넣는다 (sh 스크립트는 Git Bash에서만 실행된다)
  if (platform === 'win32') {
    if (fs.existsSync(p.cmd) && !isOurWrapper(p.cmd)) {
      log(`${p.cmd}에 다른 파일이 있어서 muwi.cmd는 넣지 않았어요.`);
    } else {
      writeText(p.cmd, cmdWrapper(roots, process.execPath, env));
      install.cmd = p.cmd;
      log(`muwi 명령 (PowerShell·cmd): ${p.cmd}`);
    }
  }

  // 터미널 연결과 보기. 불러온 경로를 적어 두면 그 뒤의 muwi 명령과 훅이 같은 것을 불러온다
  const entries = pluginEntries();
  if (entries.terminals.length) install.terminals = entries.terminals;
  const loaded = views();
  install.views = entries.views.map((e, i) => {
    const v = loaded[i];
    const installed = v?.setup?.({ root: o.root, dir: o.dir, env, log, report: o.report }) ?? null;
    return { ...e, ...(installed ? { installed } : {}) };
  });
  if (!install.views.length) delete install.views;
  // 적어 둔 것을 불러오지 못했다 (패키지를 지웠거나 옮겼다).
  // 같은 패키지의 것을 다른 경로에서 불러왔으면 옮겨진 것이다: 옛 경로는 뺀다.
  // 아니면 무엇을 넣었는지 모르므로 전 기록을 그대로 둔다. 지우면 그 뒤로 명령과 훅이 다시 불러오지 않고, setup --remove가 보기가 넣은 것을 빼지 못한다
  const failed = pluginFailures();
  // 불러오지 못한 까닭에는 절대 경로가 적힌다 (Windows에서는 드라이브 글자가 붙는다). 적어 둔 경로도 같은 꼴로 맞춰 비교한다
  const lostPath = (p: string) => failed.some(f => f.from === path.resolve(p));
  const here = new Set(pluginPackages().filter(Boolean));
  const moved = (e: PluginEntry) => Boolean(e.package && here.has(e.package));
  if (failed.length && before) {
    const was = [before.terminals ?? []].flat().map(t => (typeof t === 'string' ? { path: t } : t));
    const lostTerminals = was.filter(t => lostPath(t.path) && !moved(t));
    if (lostTerminals.length) install.terminals = [...(install.terminals as PluginEntry[] | undefined ?? []), ...lostTerminals];
    const lost = (before.views ?? []).filter(v => lostPath(v.path) && !moved(v));
    if (lost.length) install.views = [...(install.views ?? []), ...lost];
    const kept = new Set([...lostTerminals, ...lost].map(e => path.resolve(e.path)));
    for (const f of failed) {
      if (kept.has(f.from)) log(`불러오지 못해서 그대로 뒀어요: ${f.from} (${f.reason}). 패키지를 옮겼으면 그 패키지의 muwi로 muwi setup을 다시 실행하세요.`);
      else if (!was.some(t => path.resolve(t.path) === f.from) && !(before.views ?? []).some(v => path.resolve(v.path) === f.from)) log(`불러오지 못했어요: ${f.from} (${f.reason})`);
    }
  }

  const want = new Set<string>([...(o.tools ?? []), ...Object.keys(before?.tools ?? {})]);
  // 열린 세션을 다시 열어야 하는 도구: 처음 넣었거나(fresh), 걸린 훅·플러그인 파일이 바뀌었다(changed)
  const fresh: string[] = [];
  const changed: string[] = [];
  // 표의 순서대로 넣는다
  for (const tool of TOOLS.filter(t => want.has(t.id))) {
    const prev = before?.tools?.[tool.id];
    const was = prev ? wiringOf(prev) : null;
    const done = installTool(tool, { root: o.root, hook, env, platform, home: toolHome(tool, env, p.home) }, p.home, block, skill);
    if (tool.note) log(`  ${tool.note}`);
    install.tools = { ...(install.tools ?? {}), [tool.id]: done };
    log(`${tool.name} 커넥터: ${[done.instructions, done.skill, ...(done.settings ?? []), ...(done.files ?? [])].filter(Boolean).join(', ')}`);
    if (was === null) fresh.push(tool.name);
    else if (was !== wiringOf(done)) changed.push(tool.name);
  }
  if (fresh.length) log(`이미 열려 있는 ${fresh.join(', ')} 세션은 다시 열어야 muwi 훅이 돌아요.`);
  if (changed.length) log(`열려 있는 ${changed.join(', ')} 세션은 다시 열어야 바뀐 훅이 돌아요.`);
  if (install.tools && !fresh.length && !changed.length) log('훅은 그대로라 열려 있는 세션도 다음 훅부터 이 판으로 돌아요. 다시 열지 않아도 돼요.');
  writeJson(installFile(o.dir), install);
  return install;
}

/**
 * 도구에 걸린 muwi의 훅과 플러그인 파일. 열린 세션은 시작할 때 이것을 읽어 두므로, 바뀌면 그 세션을 다시 열어야 한다.
 * 훅이 부르는 파일(hooks/tool.sh와 코어)은 같은 자리에서 바뀌므로 다음 훅부터 새 판으로 돈다
 */
function wiringOf(done: ToolInstall): string {
  const read = (f: string) => {
    try {
      return fs.readFileSync(f, 'utf8');
    } catch {
      return '';
    }
  };
  return [...(done.settings ?? []).map(f => `${f}\n${ourHooks(f)}`), ...(done.files ?? []).map(f => `${f}\n${read(f)}`)].join('\n\n');
}

/** 한 도구에 커넥터를 넣는다: 지침(늘 읽히는 파일이 있으면), 사용법 skill, 훅 */
function installTool(tool: Tool, ctx: { root: string; hook: string; env: NodeJS.ProcessEnv; platform: NodeJS.Platform; home: string }, userHome: string, block: string, skill: string): ToolInstall {
  const done: ToolInstall = {};
  if (tool.instructions) {
    done.instructions = path.join(ctx.home, tool.instructions);
    installBlock(done.instructions, block);
  }
  const skills = toolSkills(tool, ctx.home, userHome);
  if (skills) {
    done.skill = path.join(skills, 'muwi');
    fs.rmSync(done.skill, { recursive: true, force: true });
    copyDir(skill, done.skill);
  }
  const wired = adapterOf(tool.id)?.install(ctx);
  return { ...done, ...(wired ?? {}) };
}

function removeTool(id: string, done: ToolInstall) {
  if (done.instructions) uninstallBlock(done.instructions);
  if (done.skill) fs.rmSync(done.skill, { recursive: true, force: true });
  adapterOf(id)?.remove(done);
}

/** 이 컴퓨터에 깔려 있는 도구들 (설정 폴더가 있는 것) */
export function installedTools(env: NodeJS.ProcessEnv = process.env): Tool[] {
  const home = places(env).home;
  return TOOLS.filter(t => fs.existsSync(toolHome(t, env, home)));
}

/** muwi setup이 넣은 것을 모두 뺀다. 기록은 남긴다 */
export function removeSetup(dir: string, log: (line: string) => void = () => {}) {
  const install = readInstall(dir);
  const loaded = views();
  /** 적혀 있지 않아도 늘 빼는 보기 (그 보기가 없던 판에서 올리고 setup을 다시 하지 않았다, 설치 기록이 없어졌다). done: 이미 뺀 보기 */
  const removeAlways = (done: ReadonlySet<(typeof loaded)[number]>) => {
    for (const view of loaded) if (view.removeAlways && view.remove && !done.has(view)) view.remove({}, { dir, log });
  };
  if (!install) {
    removeAlways(new Set());
    log('muwi setup으로 넣은 것이 없어요.');
    return;
  }
  if (install.bin && isOurWrapper(install.bin)) fs.rmSync(install.bin, { force: true });
  if (install.cmd && isOurWrapper(install.cmd)) fs.rmSync(install.cmd, { force: true });
  if (install.hook && isOurWrapper(install.hook)) fs.rmSync(install.hook, { force: true });
  // 보기가 넣은 것은 보기가 뺀다. 그 보기를 불러오지 못했으면 무엇을 되돌려야 하는지 모르므로 알린다
  // 같은 보기의 다른 사본을 불러왔을 수 있다 (Herdr·Orca 패키지가 저마다 웹 보기를 갖고 있어서, 적어 둔 쪽이 아닌 패키지의 명령으로 뺄 때).
  // 경로가 맞지 않으면 적어 둔 패키지 이름으로 찾는다
  const paths = pluginPaths().views;
  const removed = new Set<(typeof loaded)[number]>();
  for (const v of install.views ?? []) {
    if (!v.installed) continue;
    const i = paths.indexOf(v.path);
    const view = i >= 0 ? loaded[i] : v.package ? loaded.find(x => x.package === v.package) : undefined;
    if (view?.remove) {
      view.remove(v.installed, { dir, log });
      removed.add(view);
    } else log(`보기를 불러오지 못해서 그 보기가 넣은 것은 빼지 못했어요: ${v.path}`);
  }
  removeAlways(removed);
  for (const [id, done] of Object.entries(install.tools ?? {})) removeTool(id, done);
  fs.rmSync(installFile(dir), { force: true });
  log('muwi setup으로 넣은 것을 뺐어요. 기록 폴더는 그대로 있어요.');
}

/**
 * muwi를 업데이트하면 버전이(설치 방법에 따라 위치도) 바뀐다. 전에 setup을 한 적이 있고 버전이 달라졌거나, 적어 둔 위치가 없어졌으면 다시 맞춘다.
 * 같은 판이 다른 위치에도 있으면(@muwi/herdr-app과 @muwi/orca-app이 저마다 코어를 갖고 있다) 적어 둔 위치를 그대로 둔다.
 * 위치만 보고 다시 맞추면 두 패키지의 명령이 번갈아 setup을 덮는다.
 * 세션이 시작될 때마다 부르므로, 달라진 게 없으면 파일 하나만 읽고 끝난다.
 */
export function refreshSetup(o: SetupOptions): boolean {
  let install: Install | null;
  try {
    install = readInstall(o.dir);
  } catch {
    // 기록이 깨졌다: 맞추지 않는다 (훅은 이것 때문에 지침을 못 주면 안 된다. muwi setup을 다시 하면 새로 적는다)
    return false;
  }
  if (!install) return false;
  const moved = install.root !== o.root && !fs.existsSync(install.root);
  if (install.version === o.version && !moved) return false;
  // 업데이트하기 전부터 열려 있던 세션이 옛 판의 훅을 쓰더라도 새 설치를 옛 판으로 되돌리지 않는다
  if (olderThan(o.version, install.version)) return false;
  runSetup(o);
  return true;
}

/**
 * PATH에 있는 다른 muwi 중 이 판보다 새 판. 없으면 null.
 * npm i -g는 Node마다 다른 자리에 깐다 (nvm으로 Node를 바꾸고 새로 깔았을 때). 그러면 훅과 ~/.local/bin/muwi는 옛 자리를 가리키고,
 * ~/.local/bin이 PATH 앞에 있으면 muwi setup도 옛 판이 돈다. 그 판이 스스로 알아챌 길은 PATH뿐이라 PATH를 본다.
 *   macOS·Linux: <자리>/bin/muwi는 <자리>/lib/node_modules/<패키지>/bin/muwi.js로 가는 링크다
 *   Windows: <자리>/muwi.cmd 옆의 <자리>/node_modules/<패키지>
 */
export function newerElsewhere(version: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, bins: string[] = binNames()): { bin: string; version: string } | null {
  let newest: { bin: string; version: string } | null = null;
  for (const d of (env.PATH ?? '').split(path.delimiter).filter(Boolean)) {
    for (const pkg of packagesAt(d, platform, bins)) {
      let v: string | undefined;
      try {
        const m = readJson<{ name?: string; version?: string }>(path.join(pkg.root, 'package.json'));
        if (m?.name?.startsWith('@muwi/')) v = m.version;
      } catch {
        continue;
      }
      if (v && olderThan(newest?.version ?? version, v)) newest = { bin: pkg.bin, version: v };
    }
  }
  return newest;
}



/**
 * npm이 muwi 패키지에 거는 명령 이름: 코어의 muwi와, 붙은 연결·보기가 든 패키지의 명령 (@muwi/orca-app은 muwi-orca).
 * 패키지마다 명령 이름이 다르므로 코어가 이름을 정해 두지 않고 그 패키지의 package.json(bin)을 읽는다
 */
export function binNames(froms: string[] = [...pluginPaths().terminals, ...pluginPaths().views]): string[] {
  const names = new Set(['muwi']);
  for (const from of froms) {
    for (let d = path.dirname(from); d !== path.dirname(d); d = path.dirname(d)) {
      let m: { bin?: string | Record<string, string> } | null = null;
      try {
        m = readJson(path.join(d, 'package.json'));
      } catch {
        // 읽지 못하는 package.json은 넘어간다
      }
      if (!m) continue;
      if (m.bin && typeof m.bin === 'object') for (const b of Object.keys(m.bin)) names.add(b);
      break;
    }
  }
  return [...names];
}

function packagesAt(dir: string, platform: NodeJS.Platform, bins: string[]): { bin: string; root: string }[] {
  return bins.flatMap(name => packagesNamed(dir, name, platform));
}

function packagesNamed(dir: string, name: string, platform: NodeJS.Platform): { bin: string; root: string }[] {
  if (platform === 'win32') {
    const bin = path.join(dir, `${name}.cmd`);
    if (!fs.existsSync(bin)) return [];
    // muwi 명령을 내는 muwi 패키지들 (@muwi/…)
    let names: string[] = [];
    try {
      names = fs.readdirSync(path.join(dir, 'node_modules', '@muwi'));
    } catch {
      return [];
    }
    // 그 명령 이름을 package.json의 bin에 거는 패키지만 (muwi.cmd는 @muwi/herdr-app, muwi-orca.cmd는 @muwi/orca-app)
    return names
      .map(n => path.join(dir, 'node_modules', '@muwi', n))
      .filter(root => {
        try {
          const b = readJson<{ bin?: string | Record<string, string> }>(path.join(root, 'package.json'))?.bin;
          return Boolean(b && typeof b === 'object' && name in b);
        } catch {
          return false;
        }
      })
      .map(root => ({ bin, root }));
  }
  const bin = path.join(dir, name);
  try {
    const real = fs.realpathSync(bin);
    return real.endsWith(`${path.sep}bin${path.sep}muwi.js`) ? [{ bin, root: path.dirname(path.dirname(real)) }] : [];
  } catch {
    return [];
  }
}

/** a가 b보다 낮은 버전인가 (1.2.10 > 1.2.9) */
export function olderThan(a: string, b: string): boolean {
  const pa = a.split('.').map(n => parseInt(n, 10) || 0);
  const pb = b.split('.').map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) < (pb[i] ?? 0);
  }
  return false;
}
