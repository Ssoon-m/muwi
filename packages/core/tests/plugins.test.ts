// 터미널 연결이 여럿 붙을 때 (Herdr와 Orca를 함께 쓰는 컴퓨터): 누가 무엇을 맡는지, setup이 적어 둔 것과 환경 변수로 준 것을 어떻게 합치는지
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { combine, connectors, liveTerminals, loadPlugins, pluginFailures, pluginPackages, pluginPaths, setTerminals, setViews, type Terminals } from '../src/plugins.ts';

/** 주소가 prefix로 시작하는 터미널을 갖는 시험 연결. 부른 동작은 calls에 남는다 */
function fake(name: string, prefix: string, envKey: string, opts: { list?: string[] | null } = {}): Terminals & { calls: string[] } {
  const calls: string[] = [];
  return {
    name,
    package: `@muwi/${name}`,
    calls,
    place: env => (env[envKey] ? { terminal: env[envKey]! } : null),
    // Herdr 주소는 t3c 같은 것, Orca 주소는 term_로 시작한다
    owns: t => (prefix === 't' ? /^t[0-9a-z]+$/.test(t) : t.startsWith(prefix)),
    list: () => (opts.list === null ? null : (opts.list ?? []).map(terminal => ({ terminal, agent: 'working' as const }))),
    launch(o) {
      calls.push(`launch ${o.spot ?? '-'} ${o.near ?? '-'}`);
      return { terminal: `${prefix}new`, placed: Boolean(o.spot) };
    },
    send(t, text) {
      calls.push(`send ${t} ${text}`);
      return true;
    },
    read: t => `${name}:${t}`,
    close(t) {
      calls.push(`close ${t}`);
      return true;
    },
  };
}

test('연결이 여럿이면 이 프로세스의 터미널을 아는 연결이 띄우고, 이미 있는 터미널은 그 주소를 자기 것이라고 하는 연결이 맡는다', () => {
  const herdr = fake('herdr', 't', 'HC_TERMINAL_ID');
  const orca = fake('orca', 'term_', 'ORCA_TERMINAL_HANDLE');
  const both = combine([herdr, orca]);
  assert.equal(both.name, 'herdr, orca');
  assert.deepEqual(both.place({ ORCA_TERMINAL_HANDLE: 'term_a' }), { terminal: 'term_a' });
  assert.deepEqual(both.place({ HC_TERMINAL_ID: 't3c' }), { terminal: 't3c' });
  assert.equal(both.place({}), null);
  // Orca 터미널에서 띄우면 Orca가 띄운다. 놓을 곳도 같이 넘긴다
  assert.deepEqual(both.launch!({ cwd: '/w', name: 'impl', argv: ['claude'], env: {}, spot: 'beside', near: 'term_a' }, { ORCA_TERMINAL_HANDLE: 'term_a' }), { terminal: 'term_new', placed: true });
  assert.deepEqual(orca.calls, ['launch beside term_a']);
  assert.deepEqual(herdr.calls, []);
  // 이미 있는 터미널: 주소로 맡을 연결을 고른다
  assert.equal(both.read!('t3c', {}), 'herdr:t3c');
  assert.equal(both.read!('term_x', {}), 'orca:term_x');
  both.send!('term_x', '안녕', {});
  both.close!('t9', {});
  assert.deepEqual(orca.calls.slice(1), ['send term_x 안녕']);
  assert.deepEqual(herdr.calls, ['close t9']);
  // 하나면 그대로 쓴다
  assert.equal(combine([orca]), orca);
});

test('살아 있는 터미널: 한쪽 멀티플렉서가 꺼져 목록을 주지 못하면 그쪽 터미널만 모른다 (닫혔다고 하지 않는다)', () => {
  setTerminals([fake('herdr', 't', 'HC_TERMINAL_ID', { list: null }), fake('orca', 'term_', 'ORCA_TERMINAL_HANDLE', { list: ['term_a'] })]);
  const live = liveTerminals({})!;
  assert.equal(live.get('term_a')?.agent, 'working');
  assert.equal(live.knows('term_a'), true);
  assert.equal(live.knows('term_gone'), true);
  assert.equal(live.get('term_gone'), undefined);
  assert.equal(live.knows('t3c'), false);
  // 어느 쪽에도 묻지 못하면 null
  setTerminals([fake('herdr', 't', 'HC_TERMINAL_ID', { list: null })]);
  assert.equal(liveTerminals({}), null);
  setTerminals(null);
  assert.equal(liveTerminals({}), null);
});

test('살아 있는 터미널: 알고 싶은 터미널을 주면 그 터미널을 맡은 연결에만 묻는다. 어느 연결도 자기 것이라고 하지 않는 주소는 모두에게 묻는다', () => {
  const asked: string[] = [];
  const counted = (t: Terminals) => ({ ...t, list: (env: NodeJS.ProcessEnv) => (asked.push(t.name), t.list!(env)) });
  setTerminals([counted(fake('herdr', 't', 'HC_TERMINAL_ID', { list: ['t3c'] })), counted(fake('orca', 'term_', 'ORCA_TERMINAL_HANDLE', { list: ['term_a'] }))]);
  // Herdr 터미널만 물으면 Orca를 부르지 않는다
  const herdrOnly = liveTerminals({}, ['t3c', 't9z'])!;
  assert.deepEqual(asked, ['herdr']);
  assert.equal(herdrOnly.get('t3c')?.agent, 'working');
  assert.equal(herdrOnly.knows('t9z'), true);
  // 묻지 않은 연결의 터미널은 모른다 (닫혔다고 하지 않는다)
  assert.equal(herdrOnly.knows('term_a'), false);
  asked.length = 0;
  // 어느 연결의 주소 꼴도 아닌 것: 모두에게 묻고, 모두 답했으면 안다
  const odd = liveTerminals({}, ['%3'])!;
  assert.deepEqual(asked, ['herdr', 'orca']);
  assert.equal(odd.knows('%3'), true);
  assert.equal(odd.get('%3'), undefined);
  asked.length = 0;
  // 알고 싶은 것이 없으면 아무에게도 묻지 않는다
  assert.equal(liveTerminals({}, []), null);
  assert.deepEqual(asked, []);
  setTerminals(null);
});

test('불러오기: 환경 변수로 준 것을 먼저, setup이 적어 둔 것을 뒤에 붙이고, 같은 패키지는 한 번만 붙는다. 예전 판의 문자열 하나도 읽는다', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muwi-plugins-'));
  const mod = (file: string, body: string) => {
    fs.writeFileSync(path.join(dir, file), body);
    return path.join(dir, file);
  };
  const terminal = (name: string, envKey: string) => `export default { name: '${name}', package: '@muwi/${name}', place: env => (env.${envKey} ? { terminal: env.${envKey} } : null) };\n`;
  const herdr = mod('herdr.mjs', terminal('herdr', 'HC_TERMINAL_ID'));
  const herdrMoved = mod('herdr-moved.mjs', terminal('herdr', 'HC_TERMINAL_ID'));
  const orca = mod('orca.mjs', terminal('orca', 'ORCA_TERMINAL_HANDLE'));
  const herdrView = mod('herdr-view.mjs', "export default { name: 'Herdr 앱', package: '@muwi/herdr-app' };\n");
  const orcaView = mod('orca-view.mjs', "export default { name: 'Orca', package: '@muwi/orca-app' };\n");
  try {
    // 예전 판: 연결 하나를 문자열로 적었다
    fs.writeFileSync(path.join(dir, 'setup.json'), JSON.stringify({ terminals: herdr, views: [{ path: herdrView }] }));
    await loadPlugins(dir, {});
    assert.deepEqual(connectors().map(t => t.name), ['herdr']);
    // Orca 패키지의 muwi-orca: 자기 연결과 보기를 환경 변수로 주고, 적어 둔 Herdr 것도 붙는다
    await loadPlugins(dir, { MUWI_TERMINALS: orca, MUWI_VIEWS: orcaView });
    assert.deepEqual(connectors().map(t => t.name), ['orca', 'herdr']);
    assert.deepEqual(pluginPaths(), { terminals: [orca, herdr], views: [orcaView, herdrView] });
    assert.deepEqual(pluginPackages(), ['@muwi/orca-app', '@muwi/herdr-app', '@muwi/orca', '@muwi/herdr']);
    // 업데이트로 Herdr 패키지의 자리가 바뀌었다: 새 자리를 쓰고 적어 둔 옛 자리는 건너뛴다
    fs.writeFileSync(path.join(dir, 'setup.json'), JSON.stringify({ terminals: [orca, herdr] }));
    await loadPlugins(dir, { MUWI_TERMINALS: herdrMoved });
    assert.deepEqual(pluginPaths().terminals, [herdrMoved, orca]);
  } finally {
    setTerminals(null);
    setViews([]);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('불러오기: 보기가 함께 붙일 보기(companions)는 setup.json에 없어도 그 보기 바로 뒤에 붙고, 같은 패키지의 것은 한 번만, 불러오지 못하면 까닭이 남는다', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muwi-plugins-'));
  const mod = (file: string, body: string) => {
    fs.writeFileSync(path.join(dir, file), body);
    return path.join(dir, file);
  };
  const web = mod('web-view.mjs', "export default { name: '웹 보기', package: '@muwi/web' };\n");
  const webCopy = mod('web-copy.mjs', "export default { name: '웹 보기', package: '@muwi/web' };\n");
  const missing = path.join(dir, 'gone.mjs');
  const herdrView = mod('herdr-view.mjs', `export default { name: 'Herdr 앱', package: '@muwi/herdr-app', companions: [${JSON.stringify(web)}] };\n`);
  // Orca 패키지는 제 사본의 웹 보기를 함께 붙인다 (두 패키지를 함께 깔았다)
  const orcaView = mod('orca-view.mjs', `export default { name: 'Orca', package: '@muwi/orca-app', companions: [${JSON.stringify(webCopy)}, ${JSON.stringify(missing)}] };\n`);
  try {
    // 웹 보기가 없던 판의 setup이 적은 것: Herdr 앱 보기 하나 (~/.local/bin/muwi와 훅은 환경 변수 없이 이것만 본다)
    fs.writeFileSync(path.join(dir, 'setup.json'), JSON.stringify({ views: [{ path: herdrView, package: '@muwi/herdr-app' }] }));
    await loadPlugins(dir, {});
    assert.deepEqual(pluginPaths().views, [herdrView, web]);
    // Orca 패키지의 명령: 제 보기와 그 짝을 앞에 두고, 적어 둔 Herdr 앱 보기의 짝(같은 패키지)은 건너뛴다
    await loadPlugins(dir, { MUWI_VIEWS: orcaView });
    assert.deepEqual(pluginPaths().views, [orcaView, webCopy, herdrView]);
    assert.deepEqual(pluginFailures().map(f => f.from), [missing]);
  } finally {
    setViews([]);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('두 연결이 모두 여기를 안다(한 앱이 다른 앱의 터미널에서 켜져 변수를 물려받았다): 그 연결의 목록에 살아 있는 쪽을 고른다', () => {
  const env = { HC_TERMINAL_ID: 't7', ORCA_TERMINAL_HANDLE: 'term_a' };
  // Herdr 터미널 t7에서 Orca를 켰고, t7은 이미 닫혔다
  const closed = combine([fake('herdr', 't', 'HC_TERMINAL_ID', { list: ['t1'] }), fake('orca', 'term_', 'ORCA_TERMINAL_HANDLE', { list: ['term_a'] })]);
  assert.deepEqual(closed.place(env), { terminal: 'term_a' });
  // 둘 다 살아 있으면 어느 쪽이 안쪽인지 모른다: 붙은 순서대로
  const open = combine([fake('herdr', 't', 'HC_TERMINAL_ID', { list: ['t7'] }), fake('orca', 'term_', 'ORCA_TERMINAL_HANDLE', { list: ['term_a'] })]);
  assert.deepEqual(open.place(env), { terminal: 't7' });
  // 목록을 묻지 못하면 살아 있는 것으로 본다
  const unknown = combine([fake('herdr', 't', 'HC_TERMINAL_ID', { list: null }), fake('orca', 'term_', 'ORCA_TERMINAL_HANDLE', { list: ['term_a'] })]);
  assert.deepEqual(unknown.place(env), { terminal: 't7' });
});
