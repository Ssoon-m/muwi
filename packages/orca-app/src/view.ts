// Orca 앱 보기: 코어의 보기 규격(@muwi/core/plugins의 View)을 Orca 앱으로 채운다.
//   그래프 칸은 Herdr 앱과 같은 것(@muwi/graph의 main.js)을 Orca 오른쪽 사이드바의 플러그인 패널(Task graph)에서 돌린다.
//   muwi setup이 플러그인 폴더를 놓고 Orca에 알린다. Orca가 처음 한 번 승인을 묻는다 (플러그인이 내 계정으로 Node 워커를 돌린다).
//   승인은 사람이 한다: 터미널에서 muwi setup을 실행했으면 허락할 것을 보여 주고 묻고, 아니면 승인하는 명령을 알린다.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { View, ViewInstall } from '@muwi/core/plugins';
import { orca, orcaCommands } from '@muwi/orca/orca';
import { approvalOf, loadPlugin, pluginDir, stagePlugin, unloadPlugin } from './plugin.ts';

const HELP = `  Orca 앱 화면
  그래프 칸은 Orca 오른쪽 사이드바의 Task graph 패널이에요 (상태 표시줄의 muwi를 누르면 열려요).
  muwi setup이 플러그인을 넣어요. 처음 한 번 Orca가 승인을 물어요.`;

/** 사람에게 y/N을 묻는다. 터미널이 아니거나 읽지 못하면 null (묻지 못했다) */
function askYes(question: string, log: (line: string) => void): boolean | null {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return null;
  log(question);
  try {
    const buf = Buffer.alloc(64);
    const n = fs.readSync(0, buf, 0, buf.length, null);
    return /^\s*y(es)?\s*$/i.test(buf.toString('utf8', 0, n));
  } catch {
    return null;
  }
}

/** orca 명령이 이 컴퓨터에 있는가. 실행하지 않고 파일만 본다 (훅에서 부르므로 Orca가 답하지 않아도 기다리지 않는다) */
export function hasOrca(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): boolean {
  const exts = platform === 'win32' ? ['', '.exe', '.cmd', '.bat'] : [''];
  return orcaCommands(env, platform).some(c => {
    const where = path.isAbsolute(c) ? [c] : (env.PATH ?? '').split(path.delimiter).filter(Boolean).map(d => path.join(d, c));
    return where.some(w => exts.some(e => fs.existsSync(w + e)));
  });
}

/**
 * Orca에 플러그인을 다시 불러오게 하되 기다리지 않는다: 따로 띄운 Node가 orca plugin dev load를 부른다.
 * 훅이 업데이트 뒤에 setup을 다시 맞출 때 쓴다 (Orca가 늦게 답해도 세션 시작을 붙잡지 않는다)
 */
function loadLater(plugin: string, env: NodeJS.ProcessEnv) {
  const code = `const m = await import(${JSON.stringify(new URL('./plugin' + path.extname(import.meta.filename), import.meta.url).href)}); m.loadPlugin(${JSON.stringify(plugin)}, process.env);`;
  try {
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], { env, detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', () => {});
    child.unref();
  } catch {
    // 띄우지 못하면 다음 muwi setup이 알린다
  }
}

/**
 * 플러그인을 놓고 Orca에 알린다. Orca가 없으면 건너뛴다.
 * 이미 승인했으면 파일만 바뀌고 Orca가 다시 불러온다 (새 판으로 업데이트해도 다시 묻지 않는다).
 * report: 사람이 muwi setup을 실행했다 (승인을 묻는다). 아니면(업데이트 뒤 훅이 다시 맞출 때) 놓기만 하고, Orca에 알리는 것은 기다리지 않는다
 */
export function setupOrca(o: { dir: string; env: NodeJS.ProcessEnv; log: (line: string) => void; report?: boolean }): ViewInstall | null {
  if (!hasOrca(o.env)) {
    o.log('Orca 앱이 없어 그래프 패널은 건너뛰었어요.');
    return null;
  }
  // 다른 설치물처럼 홈에 둔다 ($MUWI_DIR와 관계없다). 패널의 워커도 ~/.muwi를 본다
  const plugin = stagePlugin(pluginDir(path.join(o.env.HOME || o.env.USERPROFILE || os.homedir(), '.muwi')));
  const installed = { plugin };
  if (!o.report) {
    loadLater(plugin, o.env);
    return installed;
  }
  let r = loadPlugin(plugin, o.env);
  if (r.ok) {
    o.log(`Orca 그래프 패널: ${plugin} (오른쪽 사이드바의 Task graph)`);
    return installed;
  }
  if (r.code === 'approval_required' || r.code === 'approval_stale') {
    const a = approvalOf(r);
    o.log(['Orca가 그래프 패널 플러그인(muwi)을 켜기 전에 승인을 물어요. 승인하면 이 플러그인에 다음이 허락돼요:', ...a.grants.map(g => `  - ${g}`)].join('\n'));
    const yes = askYes('승인하고 켤까요? [y/N] ', o.log);
    if (yes && a.command) {
      const fingerprint = a.command.match(/--approve\s+(\S+)/)?.[1];
      r = fingerprint ? orca(['plugin', 'dev', 'load', plugin, '--approve', fingerprint], o.env, 60_000) : r;
      if (r.ok) {
        o.log(`Orca 그래프 패널을 켰어요: ${plugin} (오른쪽 사이드바의 Task graph)`);
        return installed;
      }
    }
    if (yes === false) o.log('승인하지 않았어요. 그래프 패널 없이도 Orca 터미널에서 muwi run은 돼요.');
    if (a.command) o.log(`나중에 켜려면: ${a.command}`);
    return installed;
  }
  // 파일은 놓았으니 까닭을 풀고 다시 실행하면 된다
  if (r.code === 'runtime_unavailable' || r.code === 'failed') o.log(`Orca에 그래프 패널을 알리지 못했어요 (${r.error}). Orca를 켠 뒤 muwi setup을 다시 실행하세요.`);
  else if (r.code === 'plugin_system_disabled') o.log('Orca에서 플러그인이 꺼져 있어요. Orca의 Settings > Plugins에서 플러그인을 켠 뒤 muwi setup을 다시 실행하세요.');
  else o.log(`Orca가 그래프 패널을 받지 않았어요: ${r.error}`);
  return installed;
}

/** 넣은 것을 뺀다: Orca에서 내리고 플러그인 폴더를 지운다 */
export function removeOrca(installed: ViewInstall, o: { log: (line: string) => void; env?: NodeJS.ProcessEnv }) {
  if (!installed.plugin) return;
  const r = unloadPlugin(installed.plugin, o.env ?? process.env);
  // not_found: orca 명령이 없다, plugin_not_found: Orca에 이미 없다 (Settings에서 지웠다)
  if (!r.ok && r.code !== 'not_found' && r.code !== 'plugin_not_found') o.log(`Orca에서 그래프 패널을 내리지 못했어요 (${r.error}). Orca의 Settings > Plugins에서 지울 수 있어요.`);
  fs.rmSync(installed.plugin, { recursive: true, force: true });
}

/** 함께 붙이는 웹 보기(@muwi/web)의 모듈. 찾지 못하면(패키지가 깨졌다) 이 보기만 붙는다 */
function webView(): string[] {
  try {
    return [fileURLToPath(import.meta.resolve('@muwi/web/view'))];
  } catch {
    return [];
  }
}

const orcaApp: View = {
  name: 'Orca 앱',
  package: '@muwi/orca-app',
  // 어느 명령(npm이 건 muwi-orca, ~/.local/bin/muwi, 훅)으로 불러도 웹 보기가 함께 붙는다 (muwi web)
  companions: webView(),
  help: HELP,
  setup: o => setupOrca(o),
  remove: (installed, o) => removeOrca(installed, o),
};

export default orcaApp;
