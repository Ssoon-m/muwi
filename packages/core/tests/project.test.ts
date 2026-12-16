import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { defaultShort, repoRoot } from '../src/project.ts';

const CLI = path.resolve(import.meta.dirname, '../src/cli.ts');

function bench() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'muwi-project-')));
  const muwi = (args: string[], cwd = dir) => {
    const r = spawnSync(process.execPath, [CLI, ...args], { env: { PATH: process.env.PATH ?? '', HOME: dir, MUWI_DIR: path.join(dir, 'rec'), MUWI_SESSION: 'lead' }, cwd, encoding: 'utf8' });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  return { dir, muwi };
}

/** 저장소 하나와 그 worktree 하나 (git 없이 .git 모양만) */
function repoWithWorktree(dir: string) {
  const repo = path.join(dir, 'shop-web');
  fs.mkdirSync(path.join(repo, '.git', 'worktrees', 'fix-1'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  const wt = path.join(dir, 'worktrees', 'shop-web-fix-1');
  fs.mkdirSync(wt, { recursive: true });
  fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${path.join(repo, '.git', 'worktrees', 'fix-1')}\n`);
  return { repo, wt };
}

test('repoRoot: 저장소 안의 폴더는 저장소 뿌리, worktree는 원래 저장소, 저장소 밖은 null', () => {
  const { dir } = bench();
  const { repo, wt } = repoWithWorktree(dir);
  assert.equal(repoRoot(path.join(repo, 'src')), repo);
  assert.equal(repoRoot(wt), repo);
  assert.equal(repoRoot(os.tmpdir() === '/' ? '/' : path.parse(dir).root), null);
});

test('defaultShort: 낱말 하나면 앞 두 글자, 여럿이면 첫 낱말과 다음 낱말의 첫 글자', () => {
  assert.equal(defaultShort('muwi'), 'MU');
  assert.equal(defaultShort('web-labs-admin'), 'WL');
  assert.equal(defaultShort('web_toolkit'), 'WT');
});

test('muwi board: 작업마다 계획을 적은 폴더의 저장소를 project로 붙이고, worktree를 지워도 그대로다. muwi project set으로 이름표와 색을 바꾼다', () => {
  const { dir, muwi } = bench();
  const { repo, wt } = repoWithWorktree(dir);
  const plan = (work: string, cwd: string) => muwi(['plan', '--work', work, '--request', 'r', JSON.stringify({ title: work, nodes: [{ id: 'a', title: 'a' }] })], cwd);
  assert.equal(plan('w1', path.join(repo, 'src')).code, 0);
  assert.equal(plan('w2', wt).code, 0);
  let b = JSON.parse(muwi(['board']).out);
  assert.deepEqual(b.works.map((w: any) => [w.work, w.project]).sort(), [['w1', 'shop-web'], ['w2', 'shop-web']]);
  assert.deepEqual(b.projects, [{ name: 'shop-web', root: repo, short: 'SW', folders: [path.join(repo, 'src'), wt].sort() }]);
  fs.rmSync(wt, { recursive: true });
  b = JSON.parse(muwi(['board']).out);
  assert.equal(b.works.find((w: any) => w.work === 'w2').project, 'shop-web');
  assert.match(muwi(['project', 'set', 'shop-web', '--short', 'WEB', '--color', '#112233']).out, /이름표 WEB, 색 #112233/);
  assert.deepEqual(JSON.parse(muwi(['board']).out).projects[0], { name: 'shop-web', root: repo, short: 'WEB', color: '#112233', folders: [path.join(repo, 'src'), wt].sort() });
  assert.match(muwi(['project', 'list']).out, /WEB  shop-web/);
  assert.match(muwi(['project', 'set', 'shop-web', '--color', 'red']).err, /#rrggbb/);
  muwi(['project', 'set', 'shop-web', '--short', '', '--color', '']);
  assert.deepEqual(JSON.parse(muwi(['board']).out).projects[0], { name: 'shop-web', root: repo, short: 'SW', folders: [path.join(repo, 'src'), wt].sort() });
});

test('기본 이름표: 정한 후보 순서로 고르고 겹치면 다음 후보. 한 번 고른 것은 다른 저장소가 생겨도 바뀌지 않는다', () => {
  const t = new Set<string>();
  const pick = (n: string) => { const s = defaultShort(n, t); t.add(s); return s; };
  assert.deepEqual(['web-labs', 'web-labs-admin', 'web-labs-edms', 'muwi', 'myApp2', 'dev-tools', 'dev'].map(pick), ['WL', 'WA', 'WE', 'MU', 'MA', 'TO', 'DE']);
  assert.equal(defaultShort('한글저장소'), '한');
  const { dir, muwi } = bench();
  const repo = (name: string) => { const r = path.join(dir, name); fs.mkdirSync(path.join(r, '.git'), { recursive: true }); return r; };
  const plan = (work: string, cwd: string) => muwi(['plan', '--work', work, '--request', 'r', JSON.stringify({ title: work, nodes: [{ id: 'a', title: 'a' }] })], cwd);
  plan('w1', repo('web-labs-admin'));
  assert.equal(JSON.parse(muwi(['board']).out).projects[0].short, 'WL');
  plan('w2', repo('web-labs'));
  const shorts = Object.fromEntries(JSON.parse(muwi(['board']).out).projects.map((p: any) => [p.name, p.short]));
  assert.deepEqual(shorts, { 'web-labs-admin': 'WL', 'web-labs': 'WE' });
});
