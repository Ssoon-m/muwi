// 세션의 에이전트 프로세스. 세션이 닫혔는지를 터미널이 아니라 그 세션을 돌리는 프로세스로 본다.
//   훅과 muwi 명령은 에이전트가 띄운 자식이다. 부모 쪽으로 올라가며 셸을 건너뛰고, 처음 만난 프로세스가 그 도구의 명령이면 그것이 에이전트다.
//   (셸이 아닌 다른 프로세스를 먼저 만나면 모른다고 한다. 시험 실행기처럼 에이전트가 아닌 것이 사이에 있으면 짐작하지 않는다)
//   프로세스 번호는 다시 쓰일 수 있어서 시작한 때를 같이 적고, 둘 다 같을 때만 그 프로세스로 본다.
// 터미널 하나에서는 세션이 여러 번 바뀌고(/clear, 다시 띄움), 세션은 화면 없이도 돈다(백그라운드 세션, /fork로 만든 복사본).
// 그래서 터미널로는 짐작만 할 수 있고, 프로세스로는 알 수 있다. ps가 없는 곳(Windows)에서는 모른다 (그때는 터미널로 짐작한다, live.ts)
import { spawnSync } from 'node:child_process';
import path from 'node:path';

/** 에이전트 프로세스: 번호와 시작한 때 (ps의 lstart 그대로) */
export type Proc = { pid: number; start: string };
/** ps 한 줄 */
export type ProcRow = { pid: number; ppid: number; start: string; args: string };

/** 건너뛰는 셸과 실행기 (훅 명령, muwi 실행 파일, 에이전트가 명령을 돌리는 셸) */
const SHELLS = new Set(['sh', 'bash', 'zsh', 'fish', 'dash', 'ksh', 'mksh', 'tcsh', 'csh', 'nu', 'xonsh', 'elvish', 'env']);
/** 도구가 스크립트로 깔린 경우의 실행기: 그다음 인자가 도구의 명령이다 */
const RUNTIMES = new Set(['node', 'bun', 'deno', 'python', 'python3']);

/** ps -A -o pid=,ppid=,lstart=,args= 의 출력 (LC_ALL=C). 시작한 때는 "Mon Nov 30 00:56:50 2026"처럼 낱말 다섯 개다 */
export function parsePs(text: string): ProcRow[] {
  const rows: ProcRow[] = [];
  for (const line of text.split('\n')) {
    const w = line.trim().split(/\s+/);
    if (w.length < 8) continue;
    const pid = Number(w[0]), ppid = Number(w[1]);
    if (!Number.isInteger(pid) || !Number.isInteger(ppid)) continue;
    rows.push({ pid, ppid, start: w.slice(2, 7).join(' '), args: w.slice(7).join(' ') });
  }
  return rows;
}

const base = (word: string | undefined) => path.basename((word ?? '').replace(/^-/, ''));

/** Runtime flags that execute inline code instead of a script file */
const INLINE_FLAGS = new Set(['-e', '--eval', '-p', '--print', '-c', '--check']);
/** Runtime flags whose value is passed as the next separate token */
const VALUE_FLAGS = new Set(['-r', '--require', '--import', '--loader', '--experimental-loader', '-C', '--conditions', '--env-file', '--env-file-if-exists', '--diagnostic-dir', '--redirect-warnings', '--title', '-W', '-X']);

/** 이 프로세스가 그 도구의 명령인가 (claude, codex …). node 같은 실행기로 돈 스크립트면 실행기 옵션을 건너뛰고 스크립트 이름을 본다 */
function isTool(args: string, command: string): boolean {
  const parts = args.trim().split(/\s+/);
  const first = parts[0];
  if (base(first) === command) return true;
  if (!RUNTIMES.has(base(first))) return false;
  for (let i = 1; i < parts.length; i += 1) {
    const token = parts[i];
    if (token === '--') return base(parts[i + 1]) === command;
    if (INLINE_FLAGS.has(token)) return false;
    if (VALUE_FLAGS.has(token)) {
      i += 1;
      continue;
    }
    if (token.startsWith('-')) continue;
    return base(token) === command;
  }
  return false;
}

/**
 * from(이 프로세스의 부모)에서 부모 쪽으로 올라가며 셸을 건너뛰고, 처음 만난 프로세스가 그 도구면 그 프로세스. 아니면 null.
 * command: 도구의 명령 (connectors/tools.ts의 command)
 */
export function agentOf(rows: ProcRow[], from: number, command: string): Proc | null {
  const byPid = new Map(rows.map(r => [r.pid, r]));
  let row = byPid.get(from);
  for (let i = 0; row && i < 16; i += 1) {
    if (isTool(row.args, command)) return { pid: row.pid, start: row.start };
    if (!SHELLS.has(base(row.args.split(/\s+/)[0]))) return null;
    row = byPid.get(row.ppid);
  }
  return null;
}

function psTable(): ProcRow[] | null {
  if (process.platform === 'win32') return null;
  // 시작한 때는 적어 두고 나중에 다른 프로세스(훅, 그래프 칸)가 비교한다. 말과 시간대에 따라 글이 바뀌지 않게 고정한다
  const r = spawnSync('ps', ['-A', '-ww', '-o', 'pid=,ppid=,lstart=,args='], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C', LANG: 'C', TZ: 'UTC' }, timeout: 3000 });
  return r.status === 0 && r.stdout ? parsePs(r.stdout) : null;
}

let table: () => ProcRow[] | null = psTable;
/** 잠깐 같은 표를 쓴다 (보기가 한 번 읽을 때 여러 번 묻는다) */
let cached: { at: number; rows: ProcRow[] | null } | null = null;
const CACHE_MS = 1000;

function rowsNow(): ProcRow[] | null {
  const now = Date.now();
  if (!cached || now - cached.at > CACHE_MS) cached = { at: now, rows: table() };
  return cached.rows;
}

/** 시험이 프로세스 표를 바꿔 낀다 (null이면 ps를 쓴다) */
export function setProcessTable(f: (() => ProcRow[] | null) | null): void {
  table = f ?? psTable;
  cached = null;
}

/** 이 프로세스를 띄운 에이전트 (그 도구의 명령). 모르면 null */
export function agentProcess(command: string | undefined): Proc | null {
  if (!command) return null;
  const rows = rowsNow();
  return rows ? agentOf(rows, process.ppid, command) : null;
}

/** 그 프로세스가 아직 도는가. 알 수 없으면(ps가 없음) undefined */
export function procAlive(p: Proc): boolean | undefined {
  const rows = rowsNow();
  if (!rows) return undefined;
  return rows.some(r => r.pid === p.pid && r.start === p.start);
}

export const sameProc = (a: Proc | null | undefined, b: Proc | null | undefined) => Boolean(a && b && a.pid === b.pid && a.start === b.start);

/**
 * 그 번호의 프로세스가 없는가 (ps 없이 바로 묻는다. 훅마다 불러도 가볍다). 있으면(다른 프로그램이 번호를 다시 쓴 것일 수도) false.
 * 시험이 프로세스 표를 바꿔 꼈으면 그 표로 본다
 */
export function procGone(p: Proc): boolean {
  if (table !== psTable) return procAlive(p) === false;
  try {
    process.kill(p.pid, 0);
    return false;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ESRCH';
  }
}
