// 기록 칸 머리의 복사 칩 글과 새 작업 제목 (refs.js. Herdr와 Orca의 그래프 칸이 함께 쓴다). 화면 없이 계산만 본다
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cmdUnsafe, newTitle, refOf, unconfiguredTool } from '../ui/refs.js';

test('복사 칩: 작업은 작업 이름, 노드는 작업/노드이고, 보이는 글을 이어 붙이면 복사하는 글이다', () => {
  assert.deepEqual(refOf('muwi-early-move'), { text: 'muwi-early-move', dim: '', strong: 'muwi-early-move' });
  const node = refOf('muwi-early-move', 'fix2');
  assert.deepEqual(node, { text: 'muwi-early-move/fix2', dim: 'muwi-early-move/', strong: 'fix2' });
  for (const r of [refOf('w'), node]) assert.equal(r.dim + r.strong, r.text);
});

test('새 작업 제목: 빈칸을 하나로 줄이고, 비었거나 지금 제목과 같으면 바꾸지 않는다', () => {
  assert.equal(newTitle('  상세\n  이동  ', '연수원 상세'), '상세 이동');
  assert.equal(newTitle('연수원 상세 ', '연수원 상세'), null);
  assert.equal(newTitle('   ', '연수원 상세'), null);
  assert.equal(newTitle('', undefined), null);
  assert.equal(newTitle(undefined, '제목'), null);
  // 제목이 없던 작업(그래프에는 작업 이름이 보인다)에도 제목을 붙인다
  assert.equal(newTitle('새 제목', undefined), '새 제목');
  // 지금 제목도 같은 규칙으로 본다: AI 제목에 빈칸이 둘이어도 고치지 않고 Enter만 누르면 바꾸지 않는다
  assert.equal(newTitle('A  B', 'A  B'), null);
  assert.equal(newTitle('A B', 'A\tB '), null);
});

test('Windows의 cmd가 명령으로 읽을 글자', () => {
  for (const s of ['로그인&회원가입', 'a|b', 'a>b', 'a<b', 'a^b', '%PATH%', '!x!', 'say "hi"']) assert.equal(cmdUnsafe(s), true, s);
  for (const s of ['상세 이동', '--json 고치기', 'PR (승인 받고)', "it's", 'a/b·c']) assert.equal(cmdUnsafe(s), false, s);
});

test('unconfiguredTool: matches a live agent program against known tools not yet in setupTools', () => {
  const tools = [
    { id: 'claude', name: 'Claude Code', command: 'claude' },
    { id: 'codex', name: 'Codex', command: 'codex' },
    { id: 'antigravity-cli', name: 'Antigravity CLI', command: 'agy' },
    { id: 'cursor', name: 'Cursor CLI', command: 'cursor-agent' },
    { id: 'pi', name: 'Pi', command: 'pi' },
  ];
  // Matched by stemmed name/id (e.g. Herdr reports "Antigravity" while muwi tool id is "antigravity-cli")
  assert.deepEqual(
    unconfiguredTool({ program: { key: 'antigravity', name: 'Antigravity' } }, tools, ['claude']),
    { id: 'antigravity-cli', name: 'Antigravity CLI', command: 'agy' },
  );
  // Matched by CLI command name
  assert.deepEqual(
    unconfiguredTool({ program: { key: 'agy', name: 'agy' } }, tools, ['claude']),
    { id: 'antigravity-cli', name: 'Antigravity CLI', command: 'agy' },
  );
  // Matched by short exact id
  assert.deepEqual(
    unconfiguredTool({ program: { key: 'pi', name: 'Pi' } }, tools, ['claude']),
    { id: 'pi', name: 'Pi', command: 'pi' },
  );
  // Already configured -> null
  assert.equal(unconfiguredTool({ program: { key: 'claude', name: 'Claude Code' } }, tools, ['claude']), null);
  assert.equal(unconfiguredTool({ program: { key: 'antigravity', name: 'Antigravity' } }, tools, ['claude', 'antigravity-cli']), null);
  // Unknown program or missing setupTools -> null
  assert.equal(unconfiguredTool({ program: { key: 'zsh', name: 'Shell' } }, tools, ['claude']), null);
  assert.equal(unconfiguredTool({ program: { key: 'antigravity', name: 'Antigravity' } }, tools, undefined), null);
});
