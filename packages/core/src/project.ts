// 프로젝트: 작업이 어느 저장소의 일인지. 보기가 작업 줄에 짧은 이름표(배지)로 붙인다.
//   작업의 폴더(plan.json의 cwd)에서 git 저장소를 찾는다. worktree는 원래 저장소로 묶는다 (.git 파일의 gitdir).
//   찾은 것은 기록 폴더의 .projects-seen.json에 적어 둔다. worktree를 지운 뒤에도 같은 프로젝트로 보이게.
//   이름표와 색은 기본값을 만들고, 사람이 muwi project set으로 바꾼 것은 projects.json에 둔다.
//
//   muwi project list                                  알고 있는 프로젝트와 이름표
//   muwi project set <이름> [--short <이름표>] [--color <#rrggbb>]   이름표·색을 정한다 (빈 값이면 기본으로 돌린다)

import fs from 'node:fs';
import path from 'node:path';
import { Fail, out, str, type Args } from './kit.ts';
import { readJson, readPlan, writeJson } from './store.ts';

/** folders: 이 저장소로 찾은 작업 폴더들 (worktree 등). 보기가 터미널의 폴더가 어느 저장소인지 알아보는 데 쓴다 */
export type Project = { name: string; root: string; short: string; color?: string; folders?: string[] };
type Override = { short?: string; color?: string };

const overridesFile = (dir: string) => path.join(dir, 'projects.json');
const seenFile = (dir: string) => path.join(dir, '.projects-seen.json');
const pickedFile = (dir: string) => path.join(dir, '.projects-picked.json');

/** 폴더가 든 git 저장소의 뿌리. worktree면 원래 저장소의 뿌리. 못 찾으면 null */
export function repoRoot(folder: string): string | null {
  let at = path.resolve(folder);
  for (;;) {
    const git = path.join(at, '.git');
    let st: fs.Stats | null = null;
    try {
      st = fs.statSync(git);
    } catch {
      st = null;
    }
    if (st?.isDirectory()) return at;
    if (st?.isFile()) {
      // worktree: "gitdir: <원래 저장소>/.git/worktrees/<이름>"
      const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(git, 'utf8'));
      const gitdir = m ? path.resolve(at, m[1].trim()) : '';
      const i = gitdir.lastIndexOf(`${path.sep}.git${path.sep}worktrees${path.sep}`);
      return i >= 0 ? gitdir.slice(0, i) : at;
    }
    const up = path.dirname(at);
    if (up === at) return null;
    at = up;
  }
}

/** 어느 프로젝트인지 말해 주지 않는 낱말. 이름표 글자로 쓰지 않는다 (이름이 이것뿐이면 쓴다) */
const FILLER = new Set(['the', 'a', 'an', 'of', 'and', 'js', 'ts', 'jsx', 'tsx', 'py', 'rb', 'rs', 'io', 'com', 'org', 'net', 'dev', 'git']);

/** 이름을 낱말로 나눈다: 기호에서 끊고, camelCase와 글자·숫자 경계에서도 끊는다 (myApp2 → my App 2) */
function nameWords(name: string): string[] {
  const words = name.normalize('NFC')
    .replace(/(\p{Ll}|\p{N})(\p{Lu})/gu, '$1 $2')
    .replace(/(\p{L})(\p{N})|(\p{N})(\p{L})/gu, '$1$3 $2$4')
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
  const meaningful = words.filter(w => !FILLER.has(w.toLowerCase()));
  return meaningful.length ? meaningful : words;
}

const latin = (ch: string) => /\p{Script=Latin}|\p{N}/u.test(ch);
const consonant = (ch: string) => /\p{L}/u.test(ch) && !/[AEIOUY]/.test(ch);

/**
 * 기본 이름표. 사람이 고를 글자를 고른다:
 *   1. 첫 낱말의 첫 글자 + 다음 낱말들의 첫 글자 (web-toolkit → WT, web-labs-admin → WL, 그다음 WA)
 *   2. 첫 낱말의 앞 두 글자 (muwi → MU)
 *   3. 첫 글자 + 첫 낱말의 자음, 그다음 나머지 글자 (muwi → MU, MW …)
 *   4. 다른 낱말의 앞 두 글자, 마지막으로 첫 글자 하나
 * taken에 이미 쓰인 이름표는 건너뛰고 다음 후보를 쓴다 (모두 쓰였으면 첫 후보).
 * 라틴 문자가 아닌 이름(한글 등)은 첫 글자 하나 (색으로 나눈다)
 */
export function defaultShort(name: string, taken: Iterable<string> = []): string {
  const used = new Set([...taken].map(x => x.toUpperCase()));
  const words = nameWords(name).map(w => [...w.toUpperCase()]);
  if (!words.length) return '?';
  const [first, ...rest] = words;
  const lead = first[0];
  if (!latin(lead)) return lead;
  const later = first.slice(1);
  const candidates = [
    ...rest.map(w => lead + w[0]),
    lead + (later[0] ?? ''),
    ...later.filter(consonant).map(ch => lead + ch),
    ...later.map(ch => lead + ch),
    ...rest.map(w => w[0] + (w[1] ?? '')),
    lead,
  ].filter(c => [...c].every(latin));
  return candidates.find(c => !used.has(c)) ?? candidates[0] ?? lead;
}

function overrides(dir: string): Record<string, Override> {
  return readJson<Record<string, Override>>(overridesFile(dir)) ?? {};
}

/** 작업마다 프로젝트를 찾는다. 반환: 작업 → 프로젝트 이름, 그리고 보인 프로젝트들 */
export function projectsOf(dir: string, works: string[]): { of: Map<string, string>; cwdOf: Map<string, string>; projects: Project[] } {
  const seen = readJson<Record<string, string>>(seenFile(dir)) ?? {};
  let changed = false;
  const of = new Map<string, string>();
  const cwdOf = new Map<string, string>();
  const roots = new Map<string, string>();
  for (const work of works) {
    const cwd = readPlan(dir, work)?.cwd;
    if (!cwd) continue;
    cwdOf.set(work, cwd);
    let root: string | null | undefined = seen[cwd];
    if (!root && fs.existsSync(cwd)) {
      root = repoRoot(cwd);
      if (root) {
        seen[cwd] = root;
        changed = true;
      }
    }
    if (!root) continue;
    const name = path.basename(root);
    of.set(work, name);
    roots.set(name, root);
  }
  if (changed) {
    try {
      writeJson(seenFile(dir), seen);
    } catch {
      // 다음에 다시 찾는다
    }
  }
  const projects = named(dir, roots);
  for (const pr of projects) {
    const folders = [...new Set(Object.entries(seen).filter(([, root]) => root === pr.root).map(([cwd]) => cwd))].filter(f => f !== pr.root).sort();
    if (folders.length) pr.folders = folders;
  }
  return { of, cwdOf, projects };
}

/**
 * 프로젝트마다 이름표를 붙인다. 사람이 정한 이름표를 먼저 자리 잡고, 나머지는 이름 순서로 겹치지 않는 기본 이름표를 고른다
 * (web-labs가 WL이면 web-labs-admin은 WA)
 */
function named(dir: string, roots: Map<string, string>): Project[] {
  const set = overrides(dir);
  // 한 번 고른 기본 이름표는 기억한다 (나중에 다른 저장소가 생겨도 이미 보던 이름표가 바뀌지 않게)
  const picked = readJson<Record<string, string>>(pickedFile(dir)) ?? {};
  const taken = new Set<string>();
  for (const [name, o] of Object.entries(set)) if (o.short) taken.add(o.short.toUpperCase());
  for (const [name, short] of Object.entries(picked)) if (!set[name]?.short) taken.add(short.toUpperCase());
  let changed = false;
  const projects = [...roots].sort(([a], [b]) => a.localeCompare(b)).map(([name, root]) => {
    const o = set[name] ?? {};
    let short = o.short || picked[name];
    if (!short) {
      short = defaultShort(name, taken);
      picked[name] = short;
      taken.add(short.toUpperCase());
      changed = true;
    }
    return { name, root, short, ...(o.color ? { color: o.color } : {}) };
  });
  if (changed) {
    try {
      writeJson(pickedFile(dir), picked);
    } catch {
      // 다음에 다시 고른다
    }
  }
  return projects;
}

export function cmdProject(a: Args, dir: string) {
  const sub = a.pos[0];
  if (sub === 'list') {
    const works = fs.readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory() && !e.name.startsWith('.')).map(e => e.name);
    const { projects } = projectsOf(dir, works);
    if (!projects.length) return out('아직 프로젝트가 없어요. 작업을 저장소 폴더에서 시작하면 생겨요.');
    for (const p of projects) out(`${p.short.padEnd(4)} ${p.name}  ${p.root}${p.color ? `  ${p.color}` : ''}`);
    return;
  }
  if (sub === 'set') {
    const name = a.pos[1];
    if (!name) throw new Fail('사용법: muwi project set <이름> [--short <이름표>] [--color <#rrggbb>]');
    const short = str(a, 'short');
    const color = str(a, 'color');
    if (short === undefined && color === undefined) throw new Fail('--short나 --color를 주세요');
    if (short && !/^\S{1,4}$/.test(short)) throw new Fail('이름표는 빈칸 없이 4자까지예요');
    if (color && !/^#[0-9a-fA-F]{6}$/.test(color)) throw new Fail('색은 #rrggbb 모양이에요');
    const set = overrides(dir);
    const next: Override = { ...set[name] };
    if (short !== undefined) short ? (next.short = short) : delete next.short;
    if (color !== undefined) color ? (next.color = color) : delete next.color;
    if (Object.keys(next).length) set[name] = next;
    else delete set[name];
    writeJson(overridesFile(dir), set);
    out(`${name}: 이름표 ${next.short ?? '기본'}${next.color ? `, 색 ${next.color}` : ''}`);
    return;
  }
  throw new Fail('사용법: muwi project list | muwi project set <이름> [--short <이름표>] [--color <#rrggbb>]');
}
