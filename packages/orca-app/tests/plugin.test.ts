// Orca 플러그인 폴더 만들기와 muwi setup: 그래프 칸을 한 폴더에 모으고, Orca에 알리고, 승인은 사람에게 맡긴다
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { approvalOf, forOrca, stagePlugin } from '../src/plugin.ts';
import { removeOrca, setupOrca } from '../src/view.ts';

const CLI = path.resolve(import.meta.dirname, '../bin/muwi.js');

/** orca를 흉내 낸다. 명령(앞 세 낱말)마다 정해 둔 답을 하고 받은 인자를 적는다 */
function fakeOrca(answers: Record<string, unknown>) {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'muwi-fake-orca-'));
  const log = path.join(bin, 'calls.log');
  fs.writeFileSync(path.join(bin, 'orca.cjs'), `const fs = require('fs');
const args = process.argv.slice(2).filter(a => a !== '--json');
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n');
const all = ${JSON.stringify(answers)};
const a = all[args.slice(0, 3).join(' ')] ?? all[args[0]] ?? { ok: false, error: { code: 'unknown', message: 'no answer' } };
console.log(JSON.stringify(a));
process.exit(a.ok ? 0 : a.error.code === 'approval_required' ? 3 : 1);
`);
  return {
    env: { ...process.env, MUWI_ORCA: path.join(bin, 'orca.cjs') } as NodeJS.ProcessEnv,
    calls: (): string[][] => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map(l => JSON.parse(l)) : []),
    done: () => fs.rmSync(bin, { recursive: true, force: true }),
  };
}

const APPROVAL = {
  ok: false,
  error: {
    code: 'approval_required',
    message: 'local.muwi 0.18.0 needs approval before it can run.',
    data: {
      approvalFingerprint: 'ap1-abc',
      grants: { executionDescription: 'Runs its own code in a separate Node.js process', capabilities: [{ kind: 'agent:read', description: 'Get notified when agent status changes' }] },
      command: 'orca plugin dev load /x --json --approve ap1-abc',
    },
  },
};

test('main.js가 부르는 Herdr 앱의 모듈을 이 폴더의 흉내로 바꾸고, 못 바꾸는 것이 남으면 멈춘다', () => {
  const code = 'import { View, div } from "gpui-kit";\nimport { v_flex } from "gpui-base";\nimport { lanes } from "./lanes.js";\nimport {\n  exec,\n} from "herdr";\n';
  assert.equal(forOrca(code), 'import { View, div } from "./gpui.js";\nimport { v_flex } from "./gpui.js";\nimport { lanes } from "./lanes.js";\nimport {\n  exec,\n} from "./herdr.js";\n');
  assert.throws(() => forOrca('import x from "gpui-shell";\n'), /gpui-shell/);
});

test('플러그인 폴더: 패널·워커와 @muwi/graph의 그래프 칸을 한곳에 두고, 지난 판에만 있던 파일은 지운다', () => {
  const to = fs.mkdtempSync(path.join(os.tmpdir(), 'muwi-orca-plugin-'));
  try {
    fs.writeFileSync(path.join(to, 'old.js'), '');
    fs.writeFileSync(path.join(to, '.orca-keep'), '');
    stagePlugin(to);
    const files = fs.readdirSync(to);
    for (const f of ['orca-plugin.json', 'index.html', 'boot.js', 'gpui.js', 'herdr.js', 'worker.mjs', 'main.js', 'lanes.js', 'timeline.js', 'pin.svg', 'spinner.svg']) assert.ok(files.includes(f), f);
    assert.ok(!files.includes('old.js'));
    assert.ok(files.includes('.orca-keep'));
    const main = fs.readFileSync(path.join(to, 'main.js'), 'utf8');
    assert.doesNotMatch(main, /from "(gpui-kit|gpui-base|herdr)"/);
    // 매니페스트의 판은 패키지의 판과 같다
    const manifest = JSON.parse(fs.readFileSync(path.join(to, 'orca-plugin.json'), 'utf8'));
    const pkg = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, '../package.json'), 'utf8'));
    assert.equal(manifest.version, pkg.version);
    // 릴리스가 package.json만 올려도 놓는 매니페스트는 그 판을 따른다
    stagePlugin(to, '9.9.9');
    assert.equal(JSON.parse(fs.readFileSync(path.join(to, 'orca-plugin.json'), 'utf8')).version, '9.9.9');
  } finally {
    fs.rmSync(to, { recursive: true, force: true });
  }
});

test('setup: Orca가 받지 않은 까닭에 맞게 알린다. 빼기는 Orca에 이미 없는 것을 실패로 알리지 않는다', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muwi-orca-why-'));
  const said = (answer: unknown) => {
    const f = fakeOrca({ status: { ok: true, result: {} }, 'plugin dev load': answer });
    try {
      const lines: string[] = [];
      setupOrca({ dir, env: { ...f.env, HOME: dir }, log: l => lines.push(l), report: true });
      return lines.join('\n');
    } finally {
      f.done();
    }
  };
  try {
    assert.match(said({ ok: false, error: { code: 'runtime_unavailable', message: 'Orca is not running' } }), /Orca를 켠 뒤/);
    const disabled = said({ ok: false, error: { code: 'plugin_system_disabled', message: 'Plugins are turned off' } });
    assert.match(disabled, /Settings > Plugins에서 플러그인을 켠 뒤/);
    assert.doesNotMatch(disabled, /Orca를 켠 뒤/);
    assert.match(said({ ok: false, error: { code: 'invalid_manifest', message: 'bad manifest' } }), /받지 않았어요: bad manifest/);
    const gone = fakeOrca({ 'plugin dev unload': { ok: false, error: { code: 'plugin_not_found', message: 'not loaded' } } });
    const removed: string[] = [];
    fs.mkdirSync(path.join(dir, 'p'));
    removeOrca({ plugin: path.join(dir, 'p') }, { log: l => removed.push(l), env: gone.env });
    gone.done();
    assert.deepEqual(removed, []);
    assert.ok(!fs.existsSync(path.join(dir, 'p')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('승인을 물으면 허락할 것과 승인하는 명령을 읽는다', () => {
  const a = approvalOf({ ok: false, code: 'approval_required', error: APPROVAL.error.message, data: APPROVAL.error.data });
  assert.deepEqual(a.grants, ['Runs its own code in a separate Node.js process', 'Get notified when agent status changes']);
  assert.equal(a.command, 'orca plugin dev load /x --approve ap1-abc');
});

test('setup: 승인이 필요하면 대신 승인하지 않고 허락할 것과 명령을 알린다. 승인했으면 알리기만 한다. Orca가 없으면 건너뛴다', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muwi-orca-setup-'));
  const pending = fakeOrca({ status: { ok: true, result: {} }, 'plugin dev load': APPROVAL, 'plugin dev unload': { ok: true, result: {} } });
  const ready = fakeOrca({ status: { ok: true, result: {} }, 'plugin dev load': { ok: true, result: { approval: 'already-approved' } } });
  try {
    const lines: string[] = [];
    // 플러그인은 $MUWI_DIR가 아니라 홈의 ~/.muwi에 둔다 (패널의 워커가 ~/.muwi를 본다)
    const home = { HOME: dir };
    const plugin = path.join(dir, '.muwi', '.orca-plugin');
    const got = setupOrca({ dir: path.join(dir, 'records'), env: { ...pending.env, ...home }, log: l => lines.push(l), report: true });
    assert.equal(got?.plugin, plugin);
    assert.ok(fs.existsSync(path.join(plugin, 'orca-plugin.json')));
    assert.match(lines.join('\n'), /Get notified when agent status changes/);
    assert.match(lines.join('\n'), /orca plugin dev load \/x --approve ap1-abc/);
    // --approve를 붙여 다시 부르지 않았다
    assert.ok(pending.calls().every(c => !c.includes('--approve')));
    // 업데이트 뒤 훅이 다시 맞출 때는 묻지도 알리지도 않는다
    const quiet: string[] = [];
    setupOrca({ dir, env: { ...pending.env, ...home }, log: l => quiet.push(l) });
    assert.deepEqual(quiet, []);
    const ok: string[] = [];
    setupOrca({ dir, env: { ...ready.env, ...home }, log: l => ok.push(l), report: true });
    assert.match(ok.join('\n'), /Task graph/);
    const none: string[] = [];
    assert.equal(setupOrca({ dir, env: { ...process.env, MUWI_ORCA: path.join(dir, 'no-such-orca') }, log: l => none.push(l) }), null);
    assert.match(none.join('\n'), /Orca 앱이 없어/);
    // 빼기: Orca에서 내리고 폴더를 지운다
    removeOrca({ plugin }, { log: () => {}, env: pending.env });
    assert.ok(!fs.existsSync(plugin));
  } finally {
    pending.done();
    ready.done();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('muwi-orca setup: Herdr용 패키지를 먼저 깔았어도 두 연결과 두 보기가 setup.json에 함께 남는다 (웹 보기는 muwi-orca가 붙인다)', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'muwi-orca-home-'));
  const f = fakeOrca({ status: { ok: true, result: {} }, 'plugin dev load': { ok: true, result: {} } });
  const herdrTerminals = path.resolve(import.meta.dirname, '../../herdr/src/terminals.ts');
  const herdrView = path.resolve(import.meta.dirname, '../../herdr-app/src/view.ts');
  try {
    const dir = path.join(home, '.muwi');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'setup.json'), JSON.stringify({ terminals: herdrTerminals, views: [{ path: herdrView, installed: {} }] }));
    const r = spawnSync(process.execPath, [CLI, 'setup'], { env: { ...f.env, HOME: home, MUWI_DIR: dir, HERDR_APP_HOME: path.join(home, 'no-herdr') }, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'setup.json'), 'utf8'));
    assert.deepEqual(saved.terminals.map((t: { path: string }) => path.basename(path.dirname(path.dirname(t.path)))), ['orca', 'herdr']);
    assert.deepEqual(saved.views.map((v: { path: string }) => path.basename(path.dirname(path.dirname(v.path)))), ['orca-app', 'web', 'herdr-app']);
    assert.ok(saved.views[0].installed.plugin);
  } finally {
    f.done();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
