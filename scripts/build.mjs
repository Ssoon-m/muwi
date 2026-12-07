#!/usr/bin/env node
// 배포할 패키지를 만든다: packages/<이름>/dist에 .ts를 .js로 바꾼 사본과 배포용 package.json을 둔다.
// Node는 node_modules 안의 .ts를 실행하지 않아서(타입 지우기를 하지 않는다) 배포할 때만 .js로 바꾼다. 개발할 때는 .ts를 그대로 실행한다.
// 타입은 Node에 든 stripTypeScriptTypes로 지운다 (따로 받을 도구가 없다). 타입 자리는 빈칸으로 바뀌어 줄 위치가 그대로다.
//   node scripts/build.mjs            모든 패키지
//   node scripts/build.mjs core       하나만 (packages/의 폴더 이름)
import fs from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import path from 'node:path';

process.removeAllListeners('warning'); // stripTypeScriptTypes가 실험 기능이라는 경고

const ROOT = path.resolve(import.meta.dirname, '..');
/** 패키지(packages/<폴더>)마다 그대로 옮길 것 (.ts를 바꾸지 않는다: 도구에 넣는 플러그인 파일처럼 .ts로 남아야 하는 것이 있다) */
const PACKAGES = {
  core: ['bin', 'hooks', 'skills', 'connectors', 'src/find-node.sh'],
  graph: ['ui', 'dom'],
  herdr: ['bin'],
  orca: ['bin'],
  web: ['bin', 'app'],
  'herdr-app': ['bin', 'app'],
  'orca-app': ['bin', 'app'],
};

/**
 * 타입을 지우고, 상대 경로로 부르는 .ts를 .js로 바꾼다 (import, export … from, import()).
 * sourceUrl은 주지 않는다: 주면 파일 끝에 빌드한 컴퓨터의 절대 경로가 박혀 배포되고, Node가 오류 위치를 그 경로로 보여 준다.
 * 줄 위치는 그대로라 오류의 줄 번호는 원본 .ts와 같다
 */
export function toJs(code) {
  const js = stripTypeScriptTypes(code, { mode: 'strip' });
  return js.replace(/((?:from|import)\s*\(?\s*['"])(\.{1,2}\/[^'"\n]+)\.ts(['"])/g, '$1$2.js$3');
}

function copy(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.cpSync(from, to, { recursive: true });
}

/** src의 .ts를 .js로 바꿔 옮긴다. 시험 파일은 뺀다. src가 없는 패키지(그래프 칸)는 건너뛴다 */
function compile(from, to) {
  if (!fs.existsSync(from)) return;
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const a = path.join(from, entry.name);
    if (entry.isDirectory()) compile(a, path.join(to, entry.name));
    else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) {
      fs.mkdirSync(to, { recursive: true });
      fs.writeFileSync(path.join(to, entry.name.replace(/\.ts$/, '.js')), toJs(fs.readFileSync(a, 'utf8')));
    }
  }
}

const manifestOf = folder => JSON.parse(fs.readFileSync(path.join(ROOT, 'packages', folder, 'package.json'), 'utf8'));
/** 패키지 이름(@muwi/core)으로 그 패키지의 버전을 찾는다. 폴더 이름(core)과 패키지 이름이 다르다 */
const versionOf = name => {
  const folder = Object.keys(PACKAGES).find(f => manifestOf(f).name === name);
  if (!folder) throw new Error(`저장소에 없는 패키지: ${name}`);
  return manifestOf(folder).version;
};

/** 배포용 package.json: 내보내는 경로를 .js로, 같은 저장소의 패키지(workspace:*)는 그 버전으로 */
function manifest(dir) {
  const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  delete pkg.scripts;
  delete pkg.devDependencies;
  if (pkg.exports) pkg.exports = Object.fromEntries(Object.entries(pkg.exports).map(([k, v]) => [k, v.replace(/\.ts$/, '.js')]));
  for (const [name, spec] of Object.entries(pkg.dependencies ?? {})) {
    if (spec.startsWith('workspace:')) pkg.dependencies[name] = versionOf(name);
  }
  return pkg;
}

export function build(folder) {
  const dir = path.join(ROOT, 'packages', folder);
  const out = path.join(dir, 'dist');
  fs.rmSync(out, { recursive: true, force: true });
  compile(path.join(dir, 'src'), path.join(out, 'src'));
  for (const item of PACKAGES[folder]) copy(path.join(dir, item), path.join(out, item));
  for (const file of ['README.md', 'LICENSE']) {
    const own = path.join(dir, file);
    copy(fs.existsSync(own) ? own : path.join(ROOT, file), path.join(out, file));
  }
  fs.writeFileSync(path.join(out, 'package.json'), JSON.stringify(manifest(dir), null, 2) + '\n');
  return out;
}

if (import.meta.main) {
  const names = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(PACKAGES);
  for (const name of names) {
    if (!PACKAGES[name]) throw new Error(`모르는 패키지: ${name}`);
    console.log(`${name}: ${path.relative(ROOT, build(name))}`);
  }
}
