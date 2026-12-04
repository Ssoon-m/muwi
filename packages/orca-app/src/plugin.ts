// Orca 플러그인(그래프 패널)을 놓고 Orca에 알린다.
// 플러그인 폴더 = 이 패키지의 app/muwi (패널 입구, Herdr·GPUI 흉내, 워커) + 그래프 칸(@muwi/graph: main.js, 계산 모듈, 아이콘).
// Orca의 패널은 플러그인 폴더 밖의 파일을 읽지 못해서 한 폴더에 모아 둔다.
// Orca에는 개발 폴더로 알린다(orca plugin dev load): 사람이 한 번 승인하면, 새 판으로 파일을 바꿔 놓아도 다시 묻지 않고 다시 불러온다.
// 승인은 사람이 한다 (Orca가 무엇을 허락하는지 보여 주고 묻는다). muwi는 대신 승인하지 않는다.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { copyDir } from '@muwi/core/connectors/files';
import { orca, type Answer } from '@muwi/orca/orca';

/** 이 패키지의 플러그인 파일 */
const APP = path.resolve(import.meta.dirname, '..', 'app', 'muwi');
/** 이 패키지의 판. 놓는 플러그인의 orca-plugin.json에 적는다 (릴리스는 package.json의 version만 올린다) */
const VERSION: string = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, '..', 'package.json'), 'utf8')).version;
/** 그래프 칸 (Herdr 앱과 같은 것) */
const SHARED = path.dirname(fileURLToPath(import.meta.resolve('@muwi/graph/ui/main.js')));

/** 플러그인을 놓는 곳: 기록 폴더 안의 숨은 폴더 (muwi status는 점으로 시작하는 폴더를 작업으로 보지 않는다) */
export const pluginDir = (dir: string) => path.join(dir, '.orca-plugin');

/**
 * main.js가 부르는 Herdr 앱의 모듈을 이 폴더의 흉내로 바꾼다: gpui-kit·gpui-base → ./gpui.js, herdr → ./herdr.js.
 * 바꿀 수 없는 import가 남으면 던진다 (Orca 패널은 그 이름을 찾지 못해 칸이 뜨지 않는다)
 */
export function forOrca(code: string): string {
  const out = code.replace(/(from\s*)(["'])(gpui-kit|gpui-base|herdr)\2/g, (_m, from: string, q: string, name: string) => `${from}${q}./${name === 'herdr' ? 'herdr' : 'gpui'}.js${q}`);
  const bare = out.match(/(?:^|\n)\s*import[^;]*?from\s*["']([^."'][^"']*)["']/);
  if (bare) throw new Error(`그래프 칸이 Orca에 없는 모듈을 불러요: ${bare[1]}`);
  return out;
}

/**
 * 플러그인 폴더를 to에 놓는다. 지난 판에만 있던 파일은 지운다. Orca가 바뀐 것을 보고 다시 불러오므로 main.js를 마지막에 쓴다.
 * orca-plugin.json의 version은 이 패키지의 판으로 적는다
 */
export function stagePlugin(to: string, version: string = VERSION): string {
  const skip = (name: string) => name === 'main.js' || name.startsWith('.') || name.endsWith('.d.ts') || name === 'node_modules';
  const want = new Set([...fs.readdirSync(APP), ...fs.readdirSync(SHARED)].filter(name => !name.startsWith('.')));
  fs.mkdirSync(to, { recursive: true });
  for (const name of fs.readdirSync(to)) if (!want.has(name) && !name.startsWith('.')) fs.rmSync(path.join(to, name), { recursive: true, force: true });
  copyDir(SHARED, to, skip);
  copyDir(APP, to, skip);
  const manifest = path.join(to, 'orca-plugin.json');
  fs.writeFileSync(manifest, JSON.stringify({ ...JSON.parse(fs.readFileSync(manifest, 'utf8')), version }, null, 2) + '\n');
  fs.writeFileSync(path.join(to, 'main.js'), forOrca(fs.readFileSync(path.join(SHARED, 'main.js'), 'utf8')));
  return to;
}

/** Orca가 승인을 물을 때 준 것: 무엇을 허락하는지, 승인하는 명령 */
export type Approval = { grants: string[]; command: string | null };

/** approval_required에 Orca가 준 것에서 허락할 것과 승인하는 명령을 읽는다 */
export function approvalOf(a: Answer & { ok: false }): Approval {
  const d = a.data ?? {};
  const grants = [d.grants?.executionDescription, ...(d.grants?.capabilities ?? []).map((c: any) => c?.description)].filter((x): x is string => typeof x === 'string' && Boolean(x));
  const command = typeof d.command === 'string' ? d.command.replace(/\s--json\b/, '') : (a.error.match(/orca plugin [^\n]*--approve\s+\S+/)?.[0] ?? null);
  return { grants, command };
}

/** Orca에 개발 폴더로 알린다 */
export const loadPlugin = (to: string, env: NodeJS.ProcessEnv) => orca(['plugin', 'dev', 'load', to], env, 60_000);
export const unloadPlugin = (to: string, env: NodeJS.ProcessEnv) => orca(['plugin', 'dev', 'unload', to], env, 30_000);
