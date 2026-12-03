// Orca와 이야기하는 곳. 터미널을 띄우고, 말을 걸고, 읽고, 닫는 것은 Orca의 CLI(orca)가 한다. muwi는 그것을 부르기만 한다.
// orca는 실행 중인 Orca 앱에 붙는다. 앱이 꺼져 있으면 실패한다 (그때 목록은 null이 되어 아무 세션도 닫혔다고 하지 않는다).
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** orca --json의 답. ok가 false면 error에 Orca가 준 코드와 말이 있다 */
export type Answer = { ok: true; result: any } | { ok: false; code: string; error: string; data?: any };

/**
 * orca가 있을 만한 곳. 앞에서부터 찾는다.
 * Linux의 Orca는 CLI를 orca-ide로 건다. 맨 orca는 GNOME의 화면 낭독기일 수 있어서 Linux에서는 부르지 않는다
 * (Orca 터미널 안에서는 Orca가 알려 준 CLI를 쓴다)
 */
export function orcaCommands(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string[] {
  // 대신 쓸 도구를 줄 수 있다 (시험의 흉내 낸 스크립트)
  if (env.MUWI_ORCA) return [env.MUWI_ORCA];
  const p = platform === 'win32' ? path.win32 : path.posix;
  const home = env.HOME || env.USERPROFILE;
  return [
    // Orca 터미널 안이면 Orca가 자기 CLI를 알려 준다 (Windows 터미널은 알려 주지 않고 PATH 앞에 CLI 폴더를 붙인다: orca로 찾는다)
    env.ORCA_CLI_COMMAND ?? '',
    env.ORCA_CLI_BIN_DIR ? p.join(env.ORCA_CLI_BIN_DIR, 'orca') : '',
    platform === 'linux' ? 'orca-ide' : 'orca',
    // 앱이 띄운 프로그램(Orca 플러그인, 다른 앱)에는 셸의 PATH가 없다. macOS의 설치 자리
    ...(platform === 'darwin' ? ['/Applications/Orca.app/Contents/Resources/bin/orca', home ? p.join(home, 'Applications', 'Orca.app', 'Contents', 'Resources', 'bin', 'orca') : ''] : []),
  ].filter((c, i, all) => c && all.indexOf(c) === i);
}

function spawn(bin: string, args: string[], env: NodeJS.ProcessEnv, timeout: number) {
  // Node 스크립트는 Node로 실행한다 (Windows는 #! 줄로 스크립트를 실행하지 못한다)
  if (/\.(c|m)?js$/.test(bin)) return spawnSync(process.execPath, [bin, ...args], { encoding: 'utf8', env, timeout });
  return spawnSync(bin, args, { encoding: 'utf8', env, timeout });
}

/** orca <args> --json. 답을 읽지 못하면 그 까닭을 담아 실패로 돌려준다 */
export function orca(args: string[], env: NodeJS.ProcessEnv = process.env, timeout = 30_000): Answer {
  for (const bin of orcaCommands(env)) {
    const r = spawn(bin, [...args, '--json'], env, timeout);
    if ((r.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') continue;
    if (r.error) return { ok: false, code: 'failed', error: String(r.error.message) };
    try {
      const j = JSON.parse(r.stdout ?? '');
      if (j?.ok === true) return { ok: true, result: j.result ?? {} };
      return { ok: false, code: String(j?.error?.code ?? 'failed'), error: String(j?.error?.message ?? (r.stderr || 'orca가 실패했어요')).trim(), ...(j?.error?.data ? { data: j.error.data } : {}) };
    } catch {
      return { ok: false, code: 'failed', error: ((r.stderr ?? '') || (r.stdout ?? '') || `orca가 ${r.status}로 끝났어요`).trim() };
    }
  }
  return { ok: false, code: 'not_found', error: 'orca 명령이 없어요 (Orca 앱을 설치했는지 보세요)' };
}

/** 셸이 한 낱말로 읽게 감싼다. 줄바꿈 같은 제어 문자가 있으면 $'…'로 (bash, zsh) */
export function shellQuote(s: string): string {
  if (s && /^[\w@%+=:,./-]+$/.test(s)) return s;
  if (/[\x00-\x1f\x7f]/.test(s)) {
    const body = s
      .replace(/\\/g, '\\\\')
      .replace(/'/g, "\\'")
      .replace(/\n/g, '\\n')
      .replace(/\r/g, '\\r')
      .replace(/\t/g, '\\t')
      // 대화형 셸이 !를 지난 명령으로 바꾸지 않게 (bash의 history expansion)
      .replace(/[\x00-\x1f\x7f!]/g, c => `\\x${c.charCodeAt(0).toString(16).padStart(2, '0')}`);
    return `$'${body}'`;
  }
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** sh 스크립트 안에서 한 낱말로 읽게 감싼다. 작은따옴표 안은 줄바꿈도 그대로다 */
const shWord = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * 새 터미널에서 실행할 sh 스크립트: 실행되자마자 스스로 지우고, 그 폴더로 가서 환경 변수를 붙여 프로그램을 실행한다.
 * 폴더로 가지 못하거나 프로그램을 찾지 못하면 까닭을 보이고 셸을 띄워 둔다 (터미널이 바로 닫혀 사람이 까닭을 못 보는 일이 없게).
 * sh는 사람의 셸 함수와 별칭을 모른다: 프로그램은 PATH에 있어야 한다
 */
export function launcher(cwd: string, argv: string[], vars: Record<string, string>): string {
  const pairs = Object.entries(vars).map(([k, v]) => shWord(`${k}=${v}`));
  const missing = `muwi: ${argv[0]} 명령을 찾지 못했어요. PATH에 있는 명령이어야 해요 (셸 함수나 별칭은 실행하지 못해요)`;
  return [
    '#!/bin/sh',
    'rm -f -- "$0"',
    `cd ${shWord(cwd)} || exec "\${SHELL:-/bin/sh}"`,
    `command -v ${shWord(argv[0])} >/dev/null 2>&1 || { printf '%s\\n' ${shWord(missing)} >&2; exec "\${SHELL:-/bin/sh}"; }`,
    `exec ${pairs.length ? `env ${pairs.join(' ')} ` : ''}${argv.map(shWord).join(' ')}`,
    '',
  ].join('\n');
}

/**
 * Orca의 새 터미널에 칠 명령. Orca는 --command를 그 터미널의 셸(사람의 로그인 셸: zsh, bash, fish…)에 쳐 넣는다.
 * 셸마다 따옴표 규칙이 달라서(fish는 $'…'를 모르는데, 맡기는 말에는 늘 줄바꿈이 있다) 할 일은 sh 스크립트 파일(launcher)로 적고
 * 셸에는 그 파일을 sh로 실행하는 짧은 명령만 친다. 셸을 sh로 바꿔 실행해서(exec) 프로그램이 끝나면 터미널도 닫힌다.
 * Windows의 Orca 터미널(PowerShell, cmd)에는 sh가 없어서 띄우지 못한다고 알린다
 */
export function commandLine(cwd: string, argv: string[], vars: Record<string, string>, o: { dir?: string; platform?: NodeJS.Platform } = {}): { command: string; file: string } {
  if ((o.platform ?? process.platform) === 'win32') throw new Error('Windows의 Orca 터미널에서는 아직 새 세션을 띄우지 못해요 (macOS·Linux의 Orca에서 돼요)');
  const file = path.join(o.dir ?? os.tmpdir(), `muwi-run-${crypto.randomUUID()}.sh`);
  fs.writeFileSync(file, launcher(cwd, argv, vars), { mode: 0o600 });
  return { command: `exec sh ${shellQuote(file)}`, file };
}
