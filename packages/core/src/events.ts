// 도구(Claude Code, Codex …)를 모르는 코어. 도구마다 다른 훅 입력은 그 도구의 커넥터(src/connectors)이
// 여기서 쓰는 공통 사건(Happened)으로 바꿔서 넘기고, 여기서는 그 사건을 기록하고 할 말(Reply)을 돌려준다.
//   세션이 시작되면 세션 파일을 만들고, skill을 읽으면 사건 기록에 한 줄 남긴다.
//   읽은 skill은 AI가 스스로 적지 않는다. 여기서 관찰한 것만 기록이 된다.
// muwi는 AI가 하려는 일을 막지 않는다. 계획을 적을지는 AI가 일의 크기를 보고 정하고, 적지 않았으면 작은 일이라고 본 것이다.
//   그래서 코어의 답은 "말해 주기(say)" 하나다. 훅은 관찰만 한다: 세션 시작과 끝, 말을 걸고 끝낸 때, 읽은 skill, 서브에이전트.
// 무엇을 승인받고 할지는 muwi가 정하지 않는다 (그 도구의 권한 설정과 사용자의 훅이 할 일이다). 셸 명령 앞(before-command)에서는 막지 않고,
//   서브에이전트가 노드를 시작하는 명령인지만 본다.
// 서브에이전트가 한 일은 사건의 agent로 구분한다 (서브에이전트는 세션 id가 부모와 같다).
// muwi run으로 뜬 새 세션은 시작할 때 맡은 작업에 붙이고 노드를 시작한 것으로 적는다.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { appendEvent, nowIso, readEvents, readJson, readPlan } from './store.ts';
import type { PlanNode } from './store.ts';
import { ANY_WORK, PLAN_NODE, addStarting, agentName, attach, clearAgents, dropStarting, endedRecently, keepSelfMaybe, markAgent, markBackground, readSession, recordSkill, refreshAgent, runningAgents, settleBackground, touchSession, whereNow, type Session, UNREAD_NODE } from './session.ts';
import { VALUED } from './kit.ts';
import { pluginPackages, terminals, views } from './plugins.ts';
import { newerKnown, updateLine } from './update.ts';
import { markNode } from './node.ts';
import { BLOCK_END, BLOCK_START, instructionText } from './connectors/files.ts';
import { toolById, toolHome } from './connectors/tools.ts';

/** muwi가 설치된 곳 (이 파일의 위 폴더) */
export const ROOT = path.resolve(import.meta.dirname, '..');

/** 세션이 시작될 때 넣어 줄 지침. 항상 읽히는 지침을 설정 파일에 적어 두는 대신 훅이 넣는다 */
export function sessionInstructions(root: string = ROOT): string {
  try {
    return instructionText(fs.readFileSync(path.join(root, 'hooks', 'instructions.md'), 'utf8'));
  } catch {
    return '';
  }
}

/** 지침이 바뀌었는지 알아보는 데 쓰는 해시 */
export const instructionsHash = (text: string) => crypto.createHash('sha256').update(text).digest('hex').slice(0, 16);

/**
 * 그 도구가 늘 읽는 지침 파일(AGENTS.md 등)에 지금 들어 있는 우리 구간의 해시. 그 도구의 세션은 이 지침을 읽고 시작한다.
 * muwi를 업데이트한 뒤 muwi setup을 다시 하지 않았으면 옛 지침일 수 있다. 지침 파일이 없는 도구이거나 구간이 없으면 undefined
 */
export function fileGuideHash(tool: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const t = toolById(tool);
  if (!t?.instructions) return undefined;
  try {
    const text = fs.readFileSync(path.join(toolHome(t, env, env.HOME || os.homedir()), t.instructions), 'utf8');
    const a = text.indexOf(BLOCK_START);
    const b = a < 0 ? -1 : text.indexOf(BLOCK_END, a);
    if (b < 0) return undefined;
    const body = instructionText(text.slice(a, b + BLOCK_END.length));
    return body ? instructionsHash(body) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 세션이 받은 지침이 지금 판과 다르면 새 지침을 돌려준다 (muwi가 업데이트된 뒤에도 열려 있던 세션). 같거나 알 수 없으면 null.
 * muwi 명령이 출력 끝에 붙여서 전한다. 에이전트는 일하는 동안 muwi 명령을 계속 실행하므로, 훅으로 말을 넣을 수 없는 도구에서도 닿는다.
 * 그 세션을 처음 보면(지침을 훅이나 지침 파일로 받았다) 그때 받은 판을 적어 둔다
 */
export function guideUpdate(dir: string, key: string, env: NodeJS.ProcessEnv = process.env, root: string = ROOT): string | null {
  const guide = sessionInstructions(root);
  if (!guide) return null;
  const hash = instructionsHash(guide);
  const session = readSession(dir, key);
  const seen = session?.instructions ?? (session?.tool ? fileGuideHash(session.tool, env) : undefined);
  if (seen === hash) {
    if (!session?.instructions) touchSession(dir, key, { instructions: hash }, env);
    return null;
  }
  touchSession(dir, key, { instructions: hash }, env);
  if (!seen) return null;
  return `muwi가 업데이트됐다${versionOf(root) ? ` (${versionOf(root)})` : ''}. 기록 방법이 바뀌었으니 앞에서 받은 muwi 지침 대신 아래 지침을 따른다.\n\n${guide}`;
}

/**
 * 새 판이 나왔으면 이 세션에 한 번 알릴 말 (세션이 시작될 때나 사람이 말할 때). 캐시만 보고 훅을 늦추지 않는다 (update.ts).
 * 세션이 시작될 때(start)는 30초 뒤에 npm에 묻게 해서, 그 뒤에 말할 때와 그래프 칸에 새 판이 보인다.
 * 같은 판은 세션마다 한 번만 알린다
 */
function updateNotice(dir: string, key: string, root: string, env: NodeJS.ProcessEnv, start = false): string | undefined {
  const newer = newerKnown({ current: versionOf(root), root, plugins: pluginPackages(), env, start });
  if (!newer || readSession(dir, key)?.toldUpdate === newer.latest) return undefined;
  touchSession(dir, key, { toldUpdate: newer.latest }, env);
  return updateLine(newer);
}

const versionOf = (root: string) => readJson<{ version?: string }>(path.join(root, 'package.json'))?.version ?? '';

/** SKILL.md 경로에서 skill 이름을 꺼낸다. skills 폴더 아래의 SKILL.md만 skill로 본다 */
export function skillFromPath(file: unknown): string | null {
  if (typeof file !== 'string') return null;
  const parts = file.split(/[\\/]/);
  if (parts[parts.length - 1] !== 'SKILL.md' || parts.length < 3) return null;
  if (!parts.slice(0, -2).includes('skills')) return null;
  return parts[parts.length - 2] || null;
}

/**
 * 셸 명령을 단순 명령의 낱말들로 나눈다 (;, &&, ||, |, &, 괄호, 줄바꿈에서 끊는다. 따옴표 안은 끊지 않고 따옴표는 벗긴다).
 * 셸을 다 흉내 내지 않는다: 노드 시작을 찾는 데 필요한 만큼만 읽는다
 */
function simpleCommands(command: string): string[][] {
  const out: string[][] = [];
  /**
   * from부터 읽는다. inner면 큰따옴표 안에서 연 명령 치환($( … )) 안이다: 짝이 맞지 않는 )에서 멈추고 그 자리를 돌려준다.
   * 치환 안은 새 명령 문맥이다: 안의 따옴표와 heredoc은 바깥 따옴표와 상관없다 ("$(cat <<'EOF' … EOF)"의 본문에 든 "는 바깥 따옴표를 닫지 않는다)
   */
  const scan = (from: number, inner: boolean): number => {
    let words: string[] = [];
    let word = '';
    /** 낱말이 시작됐다 (빈 따옴표 ""도 낱말이다) */
    let has = false;
    let quote: string | null = null;
    /** 낱말 첫머리에서 연 명령 치환(`…`) 안이다 */
    let tick = false;
    /** 치환 안에서 연 괄호의 깊이 (닫는 괄호가 치환을 닫는지 가른다) */
    let depth = 0;
    /** 돌려 보내기(<, >) 뒤다: 다음 낱말은 파일 이름이라 명령의 인자가 아니다 */
    let target = false;
    const end = () => {
      if (has) {
        if (target) target = false;
        else words.push(word);
      }
      word = '';
      has = false;
    };
    const cut = () => {
      end();
      target = false;
      if (words.length) out.push(words);
      words = [];
    };
    /** 이 줄이 끝나면 건너뛸 heredoc 본문 (끝 낱말, 앞의 탭을 무시하나) */
    const docs: { end: string; tabs: boolean }[] = [];
    for (let i = from; i < command.length; i++) {
      const c = command[i];
      if (quote) {
        if (c === quote) quote = null;
        // 큰따옴표 안의 명령 치환 ("$(muwi node x start)", git commit -m "$(cat <<'EOF' …)"): 안을 명령으로 읽는다. 이 낱말은 알 수 없는 값이 된다
        else if (quote === '"' && c === '$' && command[i + 1] === '(' && command[i + 2] !== '(') {
          i = scan(i + 2, true);
          word += '$(…)';
        }
        // 큰따옴표 안의 역슬래시와 줄바꿈은 줄 이음이다 (아무것도 아니다)
        else if (c === '\\' && quote === '"' && command[i + 1] === '\n') i++;
        else if (c === '\\' && quote === '"' && i + 1 < command.length) word += command[++i];
        else word += c;
      } else if (c === '\\' && command[i + 1] === '\n') {
        // 줄 이음 (역슬래시와 줄바꿈): 셸은 둘 다 지운다
        i++;
      } else if (c === '$' && command[i + 1] === '(' && command[i + 2] === '(') {
        // 산술 $((…)): 안의 <<, (, ;는 명령이 아니다. 낱말의 일부로 둔다 ($가 있어서 알 수 없는 값이 된다)
        let depth = 0;
        let j = i + 1;
        for (; j < command.length; j++) {
          if (command[j] === '(') depth++;
          else if (command[j] === ')' && --depth === 0) break;
        }
        word += command.slice(i, j + 1);
        has = true;
        i = j;
      } else if (c === '#' && !has) {
        // 주석: 줄 끝까지 버린다
        while (i + 1 < command.length && command[i + 1] !== '\n') i++;
      } else if (c === '<' && command[i + 1] === '<' && command[i + 2] === '<') {
        // here-string (<<< 낱말): 뒤의 낱말은 입력이다 (인자가 아니다: xargs muwi node a start --work <<< "a b"). 본문을 건너뛰는 heredoc이 아니다
        end();
        target = true;
        i += 2;
      } else if (c === '<' && command[i + 1] === '<') {
        // heredoc (<<END, <<-'END'): 끝 낱말을 읽어 두고, 이 줄이 끝나면 본문을 건너뛴다 (본문은 명령이 아니다)
        end();
        i += 2;
        const tabs = command[i] === '-';
        if (tabs) i++;
        while (command[i] === ' ' || command[i] === '\t') i++;
        let name = '';
        for (; i < command.length && !/[\s;|&<>()]/.test(command[i]); i++) if (!`'"\\`.includes(command[i])) name += command[i];
        i--;
        if (name) docs.push({ end: name, tabs });
      } else if (c === '<' || c === '>') {
        // 돌려 보내기(>log, <in)는 낱말을 끊고, 뒤의 파일 이름은 인자가 아니다 (xargs muwi node a start --work < works)
        end();
        target = true;
      } else if (c === '\n' && docs.length) {
        cut();
        for (const doc of docs.splice(0)) {
          for (;;) {
            const next = command.indexOf('\n', i + 1);
            const line = command.slice(i + 1, next < 0 ? command.length : next);
            i = next < 0 ? command.length : next;
            if ((doc.tabs ? line.replace(/^\t+/, '') : line) === doc.end || next < 0) break;
          }
        }
      } else if (c === '"' || c === "'") {
        quote = c;
        has = true;
      } else if (c === '\\' && i + 1 < command.length) {
        word += command[++i];
        has = true;
      } else if (c === '`' && (tick || !word)) {
        // 낱말 첫머리의 명령 치환(`muwi node x start`): 안도 명령이다. 낱말 가운데의 것(MUWI_WORK=`cat f`)은 낱말의 일부로 둔다 (알 수 없는 값이 된다)
        tick = !tick;
        cut();
      } else if (c === '(' && command[i + 1] === '(' && !has) {
        // 산술 명령 ((…)): 안의 <<, ;는 명령이 아니다. 짝이 맞는 ))까지 낱말 하나로 둔다
        let d = 0;
        let j = i;
        for (; j < command.length; j++) {
          if (command[j] === '(') d++;
          else if (command[j] === ')' && --d === 0) break;
        }
        word += command.slice(i, j + 1);
        has = true;
        i = j;
      } else if (c === ';' || c === '\n' || c === '|' || c === '(' || c === ')') {
        if (inner && c === '(') depth++;
        else if (inner && c === ')' && depth-- === 0) {
          cut();
          return i;
        }
        cut();
      } else if (c === '&' && command[i - 1] !== '>' && command[i + 1] !== '>') {
        // 2>&1, &>처럼 출력을 돌려 보내는 것은 끊지 않는다
        cut();
      } else if (/\s/.test(c)) {
        end();
      } else {
        word += c;
        has = true;
      }
    }
    cut();
    return command.length;
  };
  scan(0, false);
  return out;
}

/** muwi 앞에 와도 그 명령을 muwi로 실행하는 낱말 (반복문·조건문의 낱말, 감싸 실행하는 명령) */
const LEADS = new Set(['do', 'then', 'else', 'elif', 'if', 'while', 'until', '{', '!', 'env', 'command', 'exec', 'time', 'nohup', 'setsid', 'nice', 'stdbuf', 'caffeinate', 'sudo', 'npx', 'timeout', 'pnpm', 'dlx', 'yarn', 'bunx', 'xargs']);
/** 반복문·조건문의 낱말: 그 뒤가 단순 명령의 처음이다 (do for …) */
const KEYWORDS = new Set(['do', 'then', 'else', 'elif', '{', '!']);
/** 셸의 낱말이라 경로로 쓰지 않는 것 (/x/do는 do가 아니다) */
const SHELL_WORDS = new Set([...KEYWORDS, 'if', 'while', 'until']);
/** 위 낱말인가. 감싸 실행하는 명령은 경로로 써도 같다 (/usr/bin/env, /usr/bin/nohup) */
const leads = (w: string) => LEADS.has(w) || (w.includes('/') && !SHELL_WORDS.has(w.slice(w.lastIndexOf('/') + 1)) && LEADS.has(w.slice(w.lastIndexOf('/') + 1)));
/** muwi 앞의 낱말들이 그 명령을 muwi로 실행하나: 위 낱말, 그 옵션(-y, -I{})과 짧은 옵션의 값(env -u X, nice -n 10), 변수 주기(MUWI_WORK=…), 시간(timeout 10s) */
const leadsTo = (words: string[]) =>
  words.every((w, i) => leads(w) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(w) || w.startsWith('-') || /^\d+(\.\d+)?[smhd]?$/.test(w) || (i > 0 && /^-[A-Za-z]$/.test(words[i - 1]) && leads(words[0])));
/** muwi 앞의 xargs가 인자를 채우는 자리 표시 (-I %, -I%, -J %, --replace=%, --replace·-i는 {}). 없으면 undefined */
function xargsFills(words: string[]): string | undefined {
  const at = words.findIndex(w => w === 'xargs' || w.endsWith('/xargs'));
  if (at < 0) return undefined;
  for (let i = at + 1; i < words.length; i++) {
    const w = words[i];
    const glued = /^-[IJ](.+)$/.exec(w) ?? /^--replace=(.+)$/.exec(w);
    if (glued) return glued[1];
    if ((w === '-I' || w === '-J') && words[i + 1] !== undefined) return words[i + 1];
    if (w === '-i' || w === '--replace') return '{}';
  }
  return undefined;
}
/** 폴더를 값으로 받는 옵션 (pnpm -C ~/work/muwi start dev): 그 값이 muwi로 끝나는 경로여도 muwi를 실행하는 것이 아니다 */
const DIR_OPTIONS = new Set(['-C', '--dir', '--prefix', '--cwd', '--cd']);
/** 셸을 새로 띄워 명령 글을 실행한다 (sh -c '…', bash -lc "…"). 그 글도 읽는다 */
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash']);
/**
 * 명령의 일부를 셸에서 떼어 내 뒤에서 돌린다 (홀로 쓴 &, nohup·setsid·disown). 도구 호출이 끝난 뒤에도 돌아서, 그 안의 시작은 호출이 끝난 뒤에 실행될 수 있다.
 * 어느 부분을 떼어 냈는지는 가르지 않고, 글자 안의 &도 그렇게 본다 (항목을 더 오래 두는 쪽으로 틀린다)
 */
export const detachedIn = (command: unknown) =>
  typeof command === 'string' && (/(^|[^&|<>])&(?![&>])/.test(command) || /(^|[\s;&|(`])(nohup|setsid|disown)(?=[\s;&|)]|$)/.test(command));
/**
 * 명령을 보고 알 수 없는 값 (변수, 명령 치환, xargs가 채우는 {}, 셸이 펼치는 중괄호 {a,b}·{1..3}).
 * 따옴표 친 중괄호도 그렇게 본다 (낱말에서 따옴표를 뗀 뒤라 가를 수 없다. 작업 이름과 노드 id에는 중괄호를 쓰지 않는다)
 */
const unknown = (v: string) =>
  v.includes('$') || v.includes('`') || v.includes('{}') || [...v.matchAll(/\{[^{}]*\}/g)].some(m => m[0].includes(',') || m[0].includes('..'));
/**
 * 글에 muwi 뒤로 낱말 node, 그 뒤로 낱말 start가 있다 (muwi@latest도 muwi다). 셋을 차례로 한 번씩 찾는다 (긴 글에서도 되짚지 않는다).
 * 경로 뒤의 파일 이름(~/work/muwi node scripts/start.mjs)은 낱말 start가 아니다
 */
function mentionsStart(text: string): boolean {
  const after = (re: RegExp, from: number) => {
    re.lastIndex = from;
    const m = re.exec(text);
    return m ? m.index + m[0].length : -1;
  };
  const muwi = after(/muwi(?=[\s'"\\@])/g, 0);
  if (muwi < 0) return false;
  const node = after(/(^|[\s'"(])node(?=[\s'"\\])/g, muwi);
  return node >= 0 && after(/[\s'"]start(?=$|[\s'"`;&|)\\])/g, node) >= 0;
}
/** 글을 읽거나 내보내기만 하는 명령: 인자에 든 muwi 명령은 실행되지 않는다 (grep "muwi node a start", git commit -m "…") */
const READERS = new Set(['echo', 'printf', 'cat', 'grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack', 'git', 'gh', 'less', 'more', 'head', 'tail', 'wc', 'jq', 'sed', 'awk', 'diff', 'ls', 'man', 'which', 'type', 'tee', 'touch']);
/** 파일 인자 없이 띄우면 표준 입력의 글을 실행하는 셸과 인터프리터 (echo '…' | sh, bash <<'EOF', sh <<< '…') */
const STDIN_RUNNERS = new Set([...SHELLS, 'ksh', 'fish', 'python', 'python3', 'node', 'perl', 'ruby', 'osascript']);
/**
 * 훅이 읽지 못한 꼴의 노드 시작일 수 있는 명령 (eval 'muwi node a start', npm exec -- muwi node a start, muwi node "$N" start, echo '…' | sh).
 * 단순 명령마다 본다. 글을 읽거나 내보내기만 하는 명령의 인자(grep, git commit -m, echo), heredoc 본문, 주석, muwi에 준 글(muwi tell "…")에 든 것은 시작이 아니다.
 * 표준 입력의 글을 실행하는 셸·인터프리터가 있으면 무엇을 실행하는지 모르므로 시작일 수 있다고 본다. 백틱이 든 낱말(낱말 가운데, 큰따옴표 안의 명령 치환)도 그렇다
 */
export function mayStart(command: unknown): boolean {
  if (typeof command !== 'string' || !mentionsStart(command)) return false;
  for (const words of simpleCommands(command)) {
    // 명령의 처음 낱말: 감싸 실행하는 명령, 변수 주기, 옵션, 시간은 건너뛴다 (sudo -u me grep …, timeout 10s sh)
    let i = 0;
    while (i < words.length - 1 && (leads(words[i]) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]) || words[i].startsWith('-') || /^\d+(\.\d+)?[smhd]?$/.test(words[i]))) i++;
    const lead = words[i].slice(words[i].lastIndexOf('/') + 1);
    const rest = words.slice(i + 1);
    if (STDIN_RUNNERS.has(lead) && rest.every(w => w.startsWith('-'))) return true;
    if (!mentionsStart(words.join(' '))) continue;
    if (words.some(w => w.includes('`') && mentionsStart(w))) return true;
    // muwi 자신의 명령: 노드 시작일 때만이다 (값을 읽지 못한 노드 id나 작업). 다른 명령에 준 글(muwi tell "…", muwi node a done "…")은 아니다
    if (lead.replace(/@.*$/, '') === 'muwi') {
      if (rest[0] === 'node' && rest.slice(2).includes('start')) return true;
      continue;
    }
    if (!READERS.has(lead)) return true;
  }
  return false;
}

/** 낱말들 중 마지막 MUWI_WORK= 값. 비어 있으면 주지 않은 것이다 (muwi는 빈 MUWI_WORK를 보지 않는다) */
const workSet = (words: string[]) => words.filter(w => w.startsWith('MUWI_WORK=')).at(-1)?.slice('MUWI_WORK='.length) || undefined;

/**
 * 명령에서 찾은 노드 시작. work: 그 시작이 쓸 작업, anyWork: 작업을 명령으로 알 수 없다 (변수로 준 반복문 등).
 * joined: 둘 다 없을 때, 같은 명령의 앞 muwi 명령이 세션이 붙은 작업을 바꿨으면 그 작업 (null: 바꿨는데 어느 작업인지 모른다)
 */
export type NodeStart = { node: string; work?: string; anyWork?: true; joined?: string | null; plan?: true };

/**
 * 명령에 든 `muwi node <id> start`(와 옛 꼴 `muwi start <id>`)마다 그 노드와 그 시작이 쓸 작업. 한 명령으로 여러 작업의 노드를 시작할 수 있다
 * (`muwi node check start --work a; muwi node check start --work b`). muwi가 작업을 고르는 순서대로 본다:
 * 그 단순 명령의 --work(여럿이면 마지막) → 같은 단순 명령 앞의 MUWI_WORK=, 앞에서 export한 MUWI_WORK(sh -c 앞의 MUWI_WORK=).
 * 작업을 변수로 줘서(반복문 등) 명령으로 알 수 없으면 anyWork. 작업을 주지 않았으면 work가 없다 (세션이 붙은 작업에 적힌다).
 * 같은 명령의 앞 muwi 명령이 세션을 다른 작업에 붙이면(muwi plan --work X, 세션 자신의 muwi node … start --work X) 그 뒤의 작업 없는 시작은 그 작업이다 (joined).
 * joins: 이 명령을 세션 자신이 실행한다 (서브에이전트의 node … start와 muwi plan은 세션이 붙은 작업을 바꾸지 않는다. 같은 명령의 뒤 시작이 쓸 작업은 정한다).
 * plans: 작업을 준 muwi plan도 돌려준다 (node는 PLAN_NODE, plan). 훅이 그 계획을 누가 적는지 적어 둔다
 * muwi가 명령 낱말이 아니면(echo, grep의 인자) 시작이 아니다
 */
export function nodeStartsIn(command: unknown, o: { joins?: boolean; plans?: boolean } = {}): NodeStart[] {
  if (typeof command !== 'string') return [];
  return scanStarts(command, undefined, { joins: o.joins !== false, plans: Boolean(o.plans) });
}

/** nodeStartsIn의 본체. exported: 바깥에서 export한 MUWI_WORK (sh -c의 안쪽), at: 같은 명령 안에서 세션이 붙은 작업 (sh -c 안팎이 함께 본다) */
function scanStarts(command: string, exported: string | undefined, at: { joins: boolean; plans?: boolean; joined?: string | null }): NodeStart[] {
  const found: NodeStart[] = [];
  /** 목록을 글자로 적은 반복문의 변수 (for w in a b). 목록을 알 수 없으면 null */
  const loops = new Map<string, string[] | null>();
  /** 값을 명령에서 알 수 있으면 그 값들 (반복문 변수면 목록), 알 수 없으면 null */
  /** 이 단순 명령의 xargs가 채우는 자리 표시 (-I %, -J %, --replace=%, -i는 {}) */
  let filled: string | undefined;
  const values = (v: string): string[] | null => {
    const ref = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/.exec(v);
    if (ref && loops.get(ref[1])) return loops.get(ref[1])!;
    return unknown(v) || (filled !== undefined && v.includes(filled)) ? null : [v];
  };
  for (const all of simpleCommands(command)) {
    // 반복문·조건문의 낱말 뒤가 명령이다 (do for n in …, then export …)
    // function f { …: 함수의 몸이 명령이다 (f() { …는 괄호에서 끊긴다)
    const body = all[0] === 'function' && all.length > 2 ? all.slice(2) : all;
    const k = body.findIndex(w => !KEYWORDS.has(w));
    if (k < 0) continue;
    const words = body.slice(k);
    // 변수에 값을 준다 (w=a): 그 뒤에 쓰는 $w는 그 값이다 (값을 알 수 없으면 모른다)
    if (words.every(w => /^[A-Za-z_][A-Za-z0-9_]*=/.test(w))) {
      for (const w of words) {
        const [name, value] = [w.slice(0, w.indexOf('=')), w.slice(w.indexOf('=') + 1)];
        if (name !== 'MUWI_WORK') loops.set(name, value && !unknown(value) ? [value] : null);
      }
      continue;
    }
    const shell = words.findIndex(w => SHELLS.has(w) || [...SHELLS].some(x => w.endsWith(`/${x}`)));
    if (shell >= 0 && leadsTo(words.slice(0, shell))) {
      const flag = words.findIndex((w, i) => i > shell && /^-[A-Za-z]*c[A-Za-z]*$/.test(w));
      if (flag > 0 && words[flag + 1] !== undefined) {
        // 셸 앞에서 준 MUWI_WORK=는 안쪽 명령의 환경이다
        found.push(...scanStarts(words[flag + 1], workSet(words.slice(0, shell)) ?? exported, at));
        continue;
      }
    }
    if (words[0] === 'for' && words[2] === 'in' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(words[1] ?? '')) {
      const list = words.slice(3);
      loops.set(words[1], list.length && list.every(w => !unknown(w) && !/[*?[]/.test(w)) ? list : null);
      continue;
    }
    if (words[0] === 'export') {
      for (const w of words.slice(1)) if (w.startsWith('MUWI_WORK=')) exported = w.slice('MUWI_WORK='.length) || undefined;
      continue;
    }
    if (words[0] === 'unset' && words.includes('MUWI_WORK')) exported = undefined;
    const atMuwi = words.findIndex((w, i) => (w === 'muwi' || w.endsWith('/muwi')) && !DIR_OPTIONS.has(words[i - 1]));
    if (atMuwi < 0 || !leadsTo(words.slice(0, atMuwi))) continue;
    filled = xargsFills(words.slice(0, atMuwi));
    const pos: string[] = [];
    let flag: string | undefined;
    let sub = false;
    const rest = words.slice(atMuwi + 1);
    for (let i = 0; i < rest.length; i++) {
      const w = rest[i];
      if (!w.startsWith('-') || w === '-' || w === '--') {
        pos.push(w);
        continue;
      }
      const name = w.replace(/^--?/, '');
      const eq = name.indexOf('=');
      const key = eq < 0 ? name : name.slice(0, eq);
      const value = eq < 0 ? (VALUED.has(key) ? rest[++i] : undefined) : name.slice(eq + 1);
      // 값이 없는 --work (xargs가 뒤에 붙인다)는 작업을 모른다
      if (key === 'work') flag = value ?? '$';
      if (key === 'sub') sub = true;
    }
    const work = flag ?? workSet(words.slice(0, atMuwi)) ?? exported;
    // muwi plan은 같은 명령의 뒤 시작이 쓸 작업을 정한다 (작업을 주지 않았으면 하던 작업 그대로). 세션 자신의 계획이면 세션을 그 작업에 붙인다
    if (pos[0] === 'plan') {
      if (work !== undefined) {
        const ws = values(work);
        at.joined = ws?.length === 1 ? ws[0] : null;
        if (at.plans) for (const w of ws ?? [undefined]) found.push(w === undefined ? { node: PLAN_NODE, anyWork: true, plan: true } : { node: PLAN_NODE, work: w, plan: true });
      }
      continue;
    }
    const node = pos[0] === 'node' && pos[2] === 'start' ? pos[1] : pos[0] === 'start' ? pos[1] : undefined;
    const nodes = node ? values(node) : null;
    if (!nodes) continue;
    const works = work === undefined ? [undefined] : values(work);
    for (const n of nodes) {
      if (!works) found.push({ node: n, anyWork: true });
      else for (const w of works) found.push(w !== undefined ? { node: n, work: w } : at.joined !== undefined ? { node: n, joined: at.joined } : { node: n });
    }
    // 세션 자신이 다른 작업의 노드를 시작하면 세션이 그 작업에 붙는다 (서브에이전트라고 밝힌 시작은 아니다)
    if (at.joins && !sub && work !== undefined) at.joined = works?.length === 1 ? works[0]! : null;
  }
  return found;
}

/** muwi run으로 뜬 세션에 알려 줄 말. 맡은 노드와 적는 법만 말한다 */
export function childNote(work: string, node: Pick<PlanNode, 'id' | 'title'>): string {
  return [
    '## 이 세션이 맡은 노드 (muwi)',
    '',
    `이 세션은 작업 \`${work}\`의 노드 \`${node.id}\`(${node.title})를 맡아서 떴다. 이 작업에는 이미 붙어 있고, 노드의 시작도 적혀 있다.`,
    '',
    '- 계획을 새로 만들지 않는다. 맡은 일을 쪼개야 하면 `muwi add <id> "<제목>" --after <앞 노드>`로 같은 계획에 노드를 넣는다.',
    `- 끝나면 \`muwi node ${node.id} done "<결과 한 줄>"\`을 적는다.`,
    `- 사람의 결정이 필요하면 \`muwi node ${node.id} wait "<물어볼 것>"\`, 스스로 풀 수 없으면 \`muwi node ${node.id} block "<이유>"\`을 적는다.`,
    '- 끝났거나 막혔으면 `muwi tell "<결과나 막힌 점>"`으로 맡긴 세션에 알린다.',
    '- 전체 계획과 다른 노드의 진행은 `muwi show`로 본다.',
  ].join('\n');
}

/** muwi run이 띄운 프로그램에 넘기는 환경 변수: 띄운 것의 이름표, 맡긴 작업과 노드 */
export const RUN_ENV = { id: 'MUWI_RUN', work: 'MUWI_RUN_WORK', node: 'MUWI_RUN_NODE', model: 'MUWI_RUN_MODEL' } as const;

/** muwi run이 띄운 터미널마다 남기는 표 (환경 변수를 넘기지 못하는 연결을 위한 것). 기록 폴더의 .spawns/<터미널>.json */
export const spawnFile = (dir: string, terminal: string) => path.join(dir, '.spawns', `${terminal.replace(/[^A-Za-z0-9_.-]/g, '_')}.json`);

type Assigned = { id: string; work: string; node: string; model?: string };

/**
 * 이 프로세스가 muwi run으로 뜬 것이면 그 이름표와 작업·노드(와 띄울 때 준 모델). 환경 변수에서 읽고, 없으면 이 터미널에 남긴 표에서 읽는다.
 * 표는 맡은 세션이 붙으면 지운다 (그 터미널 주소가 나중에 다른 프로그램에 다시 쓰여도 붙이지 않게)
 */
export function assignedHere(dir: string, env: NodeJS.ProcessEnv): Assigned | null {
  const model = env[RUN_ENV.model] ? { model: env[RUN_ENV.model]! } : {};
  if (env[RUN_ENV.id] && env[RUN_ENV.work] && env[RUN_ENV.node]) return { id: env[RUN_ENV.id]!, work: env[RUN_ENV.work]!, node: env[RUN_ENV.node]!, ...model };
  const terminal = terminals().place(env)?.terminal;
  if (!terminal) return null;
  const got = readJson<Partial<Assigned>>(spawnFile(dir, terminal));
  return got?.id && got.work && got.node ? { id: got.id, work: got.work, node: got.node, ...(got.model ? { model: got.model } : {}) } : null;
}

/** muwi run으로 뜬 세션이면 맡은 작업에 붙이고 노드를 시작한 것으로 적는다. 그 세션에 알려 줄 말을 돌려준다 */
export function adoptSpawn(dir: string, key: string, env: NodeJS.ProcessEnv): string {
  const got = assignedHere(dir, env);
  if (!got) return '';
  const node = readPlan(dir, got.work)?.nodes.find(n => n.id === got.node);
  if (!node) return '';
  // muwi run은 터미널을 띄운 뒤에 spawn을 적으므로, 뜬 세션이 그보다 먼저 시작할 수 있다. 붙는 데는 spawn 기록이 필요 없다
  const events = readEvents(dir, got.work);
  // 환경 변수는 그 터미널에서 나중에 뜬 프로그램에도 남는다. 처음 붙은 세션만 맡은 것으로 본다.
  // 나중에 같은 터미널에서 /clear 하고 시작한 다른 대화를 옛 노드에 다시 붙이지 않는다
  const joined = events.find(e => e.type === 'join' && e.spawn === got.id);
  if (joined && joined.session !== key) return '';
  if (!joined && node.status === 'done') return '';
  attach(dir, key, got.work, env);
  // 훅이 모델을 알려 주지 않았으면 띄울 때 준 모델을 그 세션의 모델로 적는다 (훅이 알려 준 값이 있으면 그것이 더 정확하다)
  if (got.model && !readSession(dir, key)?.model) touchSession(dir, key, { model: got.model }, env);
  if (!joined) {
    const terminal = terminals().place(env)?.terminal;
    appendEvent(dir, got.work, { type: 'join', node: got.node, spawn: got.id, ...(terminal ? { terminal } : {}) }, key);
    if (terminal) fs.rmSync(spawnFile(dir, terminal), { force: true });
    // 기다리는 노드는 그대로 둔다
    if (node.status === 'todo' || node.status === 'doing') markNode(dir, got.work, got.node, 'doing', undefined, key, env);
  }
  // 대화가 요약돼 다시 시작한 것이면 상태는 건드리지 않고, 맡은 노드만 다시 알려 준다
  return childNote(got.work, node);
}

/**
 * 도구에서 일어난 일. 도구의 커넥터가 그 도구의 훅 입력을 이 모양으로 바꿔 준다.
 * tool: 알린 도구, session: 그 대화 (모르면 null), agent: 서브에이전트 안에서 일어났으면 그 id, cwd: 그 세션이 일하는 폴더,
 * model: 그 세션이 쓰는 모델 (도구가 알려 줄 때), native: 터미널을 세션으로 볼 때 그 도구가 붙인 대화 id
 */
export type Happened = {
  tool: Session['tool'];
  session: string | null;
  agent?: string;
  cwd?: string;
  model?: string;
  native?: string;
  /**
   * 그 세션의 서브에이전트가 끝을 알리지 않고 끝났는가 (사람이 Esc로 끊었다). 도구가 알아볼 수 있을 때 커넥터가 준다 (Claude Code는 그 서브에이전트의 대화 기록).
   * 세션이 말을 시작하거나 마칠 때, 세션의 차례가 끊길 때 본다
   */
  endedAgent?: (agent: string) => boolean;
} & (
  /** 대화가 시작됐다. resumed: 대화가 요약돼 다시 시작했다 */
  | { kind: 'session-start'; resumed?: 'compact' }
  /** 사람이 새로 말을 걸었다 */
  | { kind: 'prompt' }
  /**
   * 에이전트가 말을 끝내고 다음 말을 기다린다. background: 그때 뒤에서 도는 일(서브에이전트, 뒤로 간 셸 명령)의 id들 (도구가 알려 줄 때).
   * 여기 없는 서브에이전트는 끝났다 (끝을 알리지 않고 끝났어도)
   */
  | {
      kind: 'turn-end';
      background?: string[];
      /**
       * 그 서브에이전트가 다른 서브에이전트 안에서 앞에서 떴고 아직 끝나지 않았으면 그 부모의 id (도구가 알아볼 수 있을 때).
       * 뒤에서 도는 서브에이전트가 앞에서 띄운 서브에이전트는 background에 없다. 부모가 돌면 그 서브에이전트도 돈다
       */
      parentOf?: (agent: string) => string | undefined;
      /** 차례 끝의 목록에 넣지 않는 종류로 떴고 끝났다고 적히지 않았다 (Claude Code의 teammate) */
      unlisted?: (agent: string) => boolean;
    }
  /** 세션이 끝났다 (도구를 닫았거나 /clear) */
  | { kind: 'session-end' }
  /** 셸 명령을 실행하려 한다. use: 그 명령의 도구 호출 id (끝난 뒤의 훅에도 같은 id가 온다), background: 뒤에서 돌게 띄운다 */
  | { kind: 'before-command'; command?: unknown; use?: string; background?: true }
  /**
   * 셸 명령이 끝났다 (실패했거나 거절돼 실행되지 않은 것도). background: 뒤로 갔다 (뒤에서 돌게 띄웠다, 도는 중에 옮겨졌다. 명령은 아직 돈다),
   * task: 뒤로 간 그 일의 id
   */
  | { kind: 'after-command'; use?: string; background?: true; task?: string; ran?: true }
  /** 한 묶음의 도구 호출이 다 끝났다 (끝을 알리는 훅이 오지 않는 것: 사람이 거절했다, 다른 훅이 막았다). uses: 그 묶음의 셸 명령의 도구 호출 id들 */
  | { kind: 'after-batch'; uses: string[] }
  /** 사람이 세션의 차례를 끊었다 (Esc, 권한 확인에서 거절). 그 차례에 실행하려던 명령은 끝났다. denied: 권한 확인에서 거절해 끊겼다 (남은 명령은 실행되지 않았다) */
  | { kind: 'interrupted'; denied?: true }
  /** skill을 읽었다. via: 도구로 불렀나(tool), SKILL.md 파일을 읽었나(file) */
  | { kind: 'skill-read'; skill: string; via: 'tool' | 'file' }
  /** 서브에이전트가 무언가를 했다 (돌고 있다는 것만 안다) */
  | { kind: 'agent-seen' }
  | { kind: 'subagent-start'; agentKind?: string }
  /** 서브에이전트가 끝났다. stopped: 세션이 그 일을 멈췄다 (그 id가 이 세션의 서브에이전트인지는 모른다. 뒤에서 도는 셸일 수 있다) */
  | { kind: 'subagent-end'; agentKind?: string; stopped?: true; idle?: true }
);

/** 코어가 도구에 돌려주는 말. 커넥터가 그 도구가 알아듣는 형식으로 바꾼다 */
export type Reply = {
  /** AI에게 보여 줄 말 (지침, 맡은 노드) */
  say?: string;
  /**
   * 사람에게 보여 줄 말 (새 판 알림). 도구 화면에 바로 띄울 수 있는 커넥터(can.tell)는 그렇게 내고,
   * 아니면 AI가 사람에게 전하게 say에 붙는다 (hook.ts)
   */
  notice?: string;
};

export function handleEvent(h: Happened, dir: string, env: NodeJS.ProcessEnv = process.env, root: string = ROOT): Reply {
  const key = h.session;
  const agent = h.agent;

  // 뜬 것을 놓친 서브에이전트가 있다 (muwi를 업데이트하기 전에 떴다, 다시 연 세션에서 표시가 지워진 뒤에도 돈다).
  // 그 서브에이전트의 훅(셸 명령, 파일 읽기, muwi 명령)을 처음 보면 뜬 것으로 적는다. 이미 적혀 있으면 표시의 시각만 새로 한다 (오래 소식이 없는 표시는 믿지 않는다).
  // 명령이 끝난 뒤의 훅으로는 적지 않는다: 그 명령 앞에서 이미 봤고, 멈춘 서브에이전트의 끊긴 명령이 늦게 알려 와도 되살리지 않게.
  // 방금 끝난 서브에이전트도 다시 적지 않는다: 끝나기 직전에 띄운 훅이 끝(TaskStop 등) 뒤에 처리될 수 있다.
  // 시각을 새로 할 때는 표시를 만들지 않는다 (확인과 새로 하기 사이에 끝났을 수 있다)
  // 서브에이전트의 도구 묶음이 끝난 것(PostToolBatch)은 소식이다: 셸 명령·파일 읽기가 없는 서브에이전트(Grep, Edit, WebFetch만 쓴다)도 알아본다
  const afterwards = h.kind === 'after-command' || (h.kind === 'after-batch' && !agent) || h.kind === 'interrupted';
  if (agent && key && h.kind !== 'subagent-start' && h.kind !== 'subagent-end' && !afterwards) {
    if (runningAgents(dir, key).includes(agentName(agent))) refreshAgent(dir, key, agent);
    else if (!endedRecently(dir, key, agent)) agentStarted(dir, key, agent, undefined, { tool: h.tool, hooked: nowIso() }, env, true);
  }
  if (h.kind === 'agent-seen') return {};

  if (h.kind === 'before-command') {
    // 노드를 시작하는 명령이면 누가 시작하는지 적어 둔다. 명령만 봐서는 누가 실행했는지 알 수 없어서(서브에이전트는 세션 id가 부모와 같다) 여기서 잇는다.
    // 명령이 실행되기 전에 불린다. 여기 적어 두면 곧 실행될 muwi node … start가 읽는다 (node.ts의 markNode).
    // 세션 자신의 명령도 적는다: 같은 노드를 시작하겠다고 남긴 서브에이전트의 항목이 있어도 세션 자신의 시작은 세션의 것으로 적게
    // 서브에이전트의 muwi node … start는 세션이 붙은 작업을 바꾸지 않는다 (같은 명령의 다음 시작이 쓸 작업)
    // 작업을 준 muwi plan도 적는다: 서브에이전트가 적는 계획은 세션을 그 작업에 붙이지 않는다 (cmdPlan이 이 항목을 본다)
    const started = key ? nodeStartsIn(h.command, { joins: !agent, plans: true }) : [];
    // muwi 시작처럼 보이는데 읽지 못한 명령을 실행한다: 그 명령이 도는 동안 적어 둔다.
    // 서브에이전트의 것이면, 그동안 다른 서브에이전트의 항목을 가져간 시작은 이 서브에이전트의 것일 수 있다 (markNode가 후보로 함께 적는다).
    // 세션 자신의 것이면, 그동안 서브에이전트의 항목을 가져간 시작은 세션의 것일 수 있다 (markNode가 세션도 후보로 적는다).
    // 세션 자신이 셸에서 떼어 낸 명령의 것은 끝날 때 흔적을 남긴다 (아래 detached)
    if (key && !started.length && mayStart(h.command)) {
      const detached = !agent && !h.background && detachedIn(h.command);
      addStarting(dir, key, [{ ...(agent ? { agent } : {}), work: ANY_WORK, node: UNREAD_NODE, ...(h.use ? { use: h.use } : {}), ...(h.background || (agent && detachedIn(h.command)) ? { bg: true as const } : {}), ...(detached ? { detached: true as const } : {}) }]);
    }
    if (started.length && key) {
      const attached = readSession(dir, key)?.work;
      const list = started.flatMap(s => {
        // muwi 명령처럼 고른다: --work, 명령 앞의 MUWI_WORK, 도구가 넘긴 환경의 MUWI_WORK, 세션이 붙은 작업
        // (같은 명령의 앞 muwi 명령이 세션을 다른 작업에 붙였으면 그 작업: muwi plan --work X … && muwi node Y start).
        // 작업을 변수로 줬으면 작업을 모르는 것으로 적는다 (반복문이면 그 노드를 여러 작업에서 시작한다)
        const joined = s.joined === null ? ANY_WORK : s.joined;
        const w = s.anyWork ? ANY_WORK : (s.work ?? (env.MUWI_WORK || undefined) ?? joined ?? attached);
        const planned = Boolean(agent && !s.plan && !s.anyWork && s.work === undefined && typeof s.joined === 'string');
        // 세션 자신의 시작인데 작업을 줬다: 그 명령의 muwi는 작업을 주지 않은 시작이 아니다 (서브에이전트의 계획한 작업을 버릴지 볼 때 세지 않는다)
        const named = !agent && (s.work !== undefined || Boolean(s.anyWork) || Boolean(env.MUWI_WORK));
        // 세션 자신이 셸에서 떼어 낸 명령의 것은 detached로 적는다 (명령이 끝날 때 버리되 흔적을 남긴다)
        const detached = !agent && !h.background && detachedIn(h.command);
        return w ? [{ ...(agent ? { agent } : {}), work: w, node: s.node, ...(h.use ? { use: h.use } : {}), ...(h.background || (agent && detachedIn(h.command)) ? { bg: true as const } : {}), ...(planned ? { planned: true as const } : {}), ...(named ? { named: true as const } : {}), ...(detached ? { detached: true as const } : {}) }] : [];
      });
      if (list.length) addStarting(dir, key, list);
    }
    return {};
  }

  if (h.kind === 'after-command') {
    // 명령이 끝났다: 그 명령이 남긴 "곧 시작한다" 중 쓰지 않은 것(시작이 실행되지 않았다, 반복문의 *)을 버린다.
    // 뒤로 간 명령은 아직 돈다: 표시를 남겨 두고 쓴다 (세션 자신의 것은 그 일이 끝났다고 알 때나 10분, 서브에이전트의 것은 그 서브에이전트가 도는 동안)
    // 서브에이전트가 셸에서 떼어 낸 명령(&, nohup)은 호출이 끝난 뒤에도 돈다: 실행됐으면(ran) 그 항목을 그 서브에이전트가 끝날 때까지 둔다
    // 세션 자신이 떼어 낸 명령의 것은 실행됐어도 버린다 (세션의 다른 시작이 그 항목을 쓰지 않게). 그 안의 시작은 나중에 실행될 수 있으므로,
    // 그 노드를 서브에이전트의 항목으로 적을 때 세션도 후보로 적게 흔적을 남긴다 (keepSelfMaybe)
    if (key && h.use) {
      if (h.background) markBackground(dir, key, h.use, h.task);
      else {
        const dropped = dropStarting(dir, key, { use: h.use, ...(h.ran ? { keepBackground: true as const } : {}) });
        if (h.ran) keepSelfMaybe(dir, key, dropped.filter(s => !s.agent && s.detached));
      }
    }
    return {};
  }
  if (h.kind === 'after-batch') {
    // 한 묶음의 도구 호출이 다 끝났다: 실행되지 않은 명령(사람이 거절했다, 다른 훅이 막았다)이 남긴 것도 버린다. 뒤로 간 명령의 것은 둔다
    if (key) for (const use of h.uses) dropStarting(dir, key, { use, keepBackground: true });
    return {};
  }
  if (h.kind === 'interrupted') {
    // 세션의 차례가 끊겼다 (차례 끝의 훅이 오지 않는다): 세션 자신이 남긴 것 중 뒤로 간 명령의 것이 아닌 것을 버리고,
    // 차례를 마친 것으로 적는다 (다음 말을 기다린다. 터미널이 없는 세션은 이것으로만 안다).
    // 도구는 이 훅을 기다리지 않고 부른다: 끊고 바로 새 말을 보내면 새 말의 훅이 먼저 처리될 수 있다. 이 훅 프로세스가 뜬 뒤에 새 차례가 적혔으면
    // 그 차례를 덮지 않고 그 차례가 남긴 것도 버리지 않는다 (그 차례가 끝날 때 버린다).
    // 새 차례인지는 세션을 잠그고 읽어 본다: 읽고 쓰는 사이에 새 말의 훅이 적은 차례를 덮지 않게
    if (key && !agent) {
      const at = nowIso();
      let ended = false;
      touchSession(dir, key, now => {
        if (now?.turn === 'working' && Boolean(now.turnAt) && Date.parse(now.turnAt!) > performance.timeOrigin) return {};
        ended = true;
        return { tool: h.tool, turn: 'done', turnAt: at, hooked: at };
      }, env);
      // 끊기며 뒤로 보내진 셸이 그 시작을 실행할 수 있다 (그 표시가 이 훅보다 늦게 올 수 있다): 버린 것의 흔적을 남긴다.
      // 권한 확인에서 거절해 끊겼으면 남기지 않는다: 그 시작은 실행되지 않았다 (뒤에 서브에이전트가 시작한 같은 노드를 세션의 것일 수도 있다고 적지 않게)
      if (ended) {
        const dropped = dropStarting(dir, key, { self: true });
        if (!h.denied) keepSelfMaybe(dir, key, dropped);
      }
      // 함께 끊긴 서브에이전트(앞에서 돌던 것)를 도구가 알아볼 수 있으면 끝난 것으로 적는다 (다음 말까지 작업 중으로 남지 않게)
      if (h.endedAgent) {
        for (const a of runningAgents(dir, key)) if (h.endedAgent(a)) agentEnded(dir, key, a, undefined, { tool: h.tool, hooked: nowIso() }, env, false, true);
      }
    }
    return {};
  }

  if (!key) return {};
  // hooked: 훅이 이 세션을 보고 있다는 표시. 이게 있어야 "읽은 skill이 없다"를 믿을 수 있다
  // 서브에이전트의 모델은 세션의 모델로 적지 않는다
  const patch = { tool: h.tool, ...(h.cwd ? { cwd: h.cwd } : {}), ...(h.model && !agent ? { model: h.model } : {}), ...(h.native && !agent ? { native: h.native } : {}), hooked: nowIso() };

  if (h.kind === 'session-start') {
    const guide = sessionInstructions(root);
    // 늘 읽히는 지침 파일이 있는 도구(AGENTS.md 등)는 지침이 이미 거기 있다. 두 번 넣지 않는다.
    // 그 세션이 받은 지침은 그 파일에 들어 있는 판이다 (muwi setup을 다시 하지 않았으면 옛 판일 수 있고, 그러면 다음 muwi 명령이 새 지침을 전한다)
    const inFile = Boolean(toolById(h.tool)?.instructions);
    const got = inFile ? fileGuideHash(h.tool, env) : guide ? instructionsHash(guide) : undefined;
    // 다시 연 세션(--resume)은 세션 이름이 같다. 시작한 때를 새로 적고 끝났다는 표시를 지운다 (live.ts가 닫혔다고 보지 않게).
    // 요약돼 다시 시작한 것(compact)은 같은 대화가 이어지는 것이라 시작한 때를 그대로 둔다
    const fresh = h.resumed === 'compact' ? {} : { startedAt: nowIso() };
    const session = touchSession(dir, key, { ...patch, ...fresh, endedAt: undefined, ...(got ? { instructions: got } : {}) }, env);
    // 새로 시작했거나 새 프로세스로 다시 연 세션에는 옛 서브에이전트가 없다. 끝을 알리지 못하고 사라진 것의 표시를 치운다.
    // 요약(compact)은 같은 프로세스라 뒤에서 도는 서브에이전트가 살아 있다
    if (h.resumed !== 'compact' && !agent) clearAgents(dir, key);
    // 세션 파일에 이 세션이 도는 터미널, 시작한 때, 에이전트 프로세스가 적힌다 (다시 연 세션은 새 프로세스).
    // 같은 프로세스·터미널에서 /clear 하면 더 늦게 시작한 세션이 생기고, 창을 닫으면 프로세스가 없어져 앞 세션은 닫힌 것으로 보인다 (live.ts)
    // 대화가 요약되면 앞에서 읽은 skill 내용이 흐려질 수 있다. 기록에 남겨 두면 나중에 원인을 볼 때 단서가 된다
    if (h.resumed === 'compact' && session.work && readPlan(dir, session.work)) {
      appendEvent(dir, session.work, { type: 'session', what: 'compact' }, key);
    }
    const text = [inFile ? '' : guide, adoptSpawn(dir, key, env)].filter(Boolean).join('\n\n');
    const notice = agent ? undefined : updateNotice(dir, key, root, env, true);
    return { ...(text ? { say: text } : {}), ...(notice ? { notice } : {}) };
  }

  if (h.kind === 'prompt' || h.kind === 'turn-end') {
    // 사람이 말을 걸었거나 에이전트가 말을 끝냈다. 세션이 지금 일하는지 기다리는지를 적어 둔다 (live.ts가 읽는다).
    // 지침이 바뀐 것은 여기서 넣지 않는다. 말할 때 문맥을 넣을 수 없는 도구가 있어서, 어느 도구에서나 되는 muwi 명령의 출력으로 전한다 (guideUpdate)
    // 서브에이전트가 끝난 것은 세션의 차례가 아니다
    if (agent) return {};
    touchSession(dir, key, { ...patch, turn: h.kind === 'prompt' ? 'working' : 'done', turnAt: patch.hooked }, env);
    // 세션이 차례를 마쳤으면 이번 차례에 실행한 명령은 다 끝났다. 세션 자신이 남긴 "곧 시작한다"(실행되지 않은 시작)는 버린다
    // (끝난 명령을 알려 주지 않는 도구, 거절을 알리지 않은 경우). 뒤에서 도는 명령의 것은 둔다.
    // 말을 걸 때(prompt)는 버리지 않는다: 일하는 중에 사람이 보낸 말이 도는 명령보다 먼저 올 수 있다
    if (h.kind === 'turn-end') dropStarting(dir, key, { self: true });
    // 끝을 알리지 않고 끝난 서브에이전트(사람이 Esc로 끊었다)를 도구가 알아볼 수 있으면 끝난 것으로 적는다
    if (h.endedAgent) {
      for (const a of runningAgents(dir, key)) if (h.endedAgent(a)) agentEnded(dir, key, a, undefined, patch, env, false, true);
    }
    // 차례를 마칠 때 도구가 뒤에서 도는 일을 알려 주면: 거기 없는 서브에이전트는 끝났다 (API 오류, 사람이 작업 창에서 멈췄다 등 끝을 알리지 않았어도).
    // 세션이 앞에서 띄운 서브에이전트는 차례가 끝나기 전에 끝난다. 뒤에서 도는 서브에이전트가 앞에서 띄운 것(중첩)은 목록에 없다: 부모가 돌고 그 자신이 끝나지 않았으면 돈다.
    // 목록에 있는(또는 그 아래에서 도는) 서브에이전트는 표시 시각을 새로 한다 (셸·읽기 없이 오래 도는 서브에이전트를 12시간 뒤에 끝난 것으로 보지 않게).
    // 목록에 넣지 않는 teammate(와 그 아래)는 끝내지 않지만 시각도 새로 하지 않는다: 끝을 알리지 않고 끝난 teammate는 자신의 소식이 12시간 없으면 끝난 것으로 본다.
    // 끝난 뒤로 간 명령이 남긴 시작도 버린다
    if (h.kind === 'turn-end' && h.background) {
      const listed = new Set(h.background.map(agentName));
      // 목록에 있는 서브에이전트는 표시가 오래돼 믿지 않게 됐어도(셸·읽기 없이 12시간 넘게 돈다) 시각을 새로 한다
      for (const a of listed) refreshAgent(dir, key, a);
      /** 그 서브에이전트나 그것을 띄운 서브에이전트(중첩. 부모가 돌고 그 자신이 끝나지 않았다)가 ok인가 */
      const up = (a: string, ok: (x: string) => boolean, depth = 0): boolean => {
        if (ok(a)) return true;
        const parent = depth < 8 ? h.parentOf?.(a) : undefined;
        return parent !== undefined && up(agentName(parent), ok, depth + 1);
      };
      for (const a of runningAgents(dir, key)) {
        if (up(a, x => listed.has(x))) refreshAgent(dir, key, a);
        else if (!up(a, x => h.unlisted?.(x) === true)) agentEnded(dir, key, a, undefined, patch, env);
      }
      settleBackground(dir, key, new Set(h.background));
    }
    // 세션 중에 새 판이 나왔으면 사람이 말할 때 한 번 알린다
    const notice = h.kind === 'prompt' ? updateNotice(dir, key, root, env) : undefined;
    return notice ? { notice } : {};
  }

  if (h.kind === 'session-end') {
    if (agent) return {};
    touchSession(dir, key, { ...patch, endedAt: nowIso() }, env);
    clearAgents(dir, key);
    return {};
  }

  if (h.kind === 'subagent-start') {
    if (agent) agentStarted(dir, key, agent, h.agentKind, patch, env);
    return {};
  }

  if (h.kind === 'subagent-end') {
    if (!agent) return {};
    // 세션이 멈춘 일이 이 세션에 돈다고 적힌 서브에이전트가 아니면(뒤에서 도는 셸, 이미 끝난 서브에이전트) 적지 않는다
    if (h.stopped && !runningAgents(dir, key).includes(agentName(agent))) return {};
    agentEnded(dir, key, agent, h.agentKind, patch, env, h.idle, Boolean(h.stopped));
    return {};
  }

  recordSkill(dir, key, h.skill, h.via, patch, env, agent);
  return {};
}

/**
 * 서브에이전트가 끝났다 (SubagentStop, 세션이 TaskStop으로 멈췄다, 끊긴 것을 대화 기록으로 알아봤다).
 * 끝난 것은 돈다는 표시가 있었을 때만 적는다 (TaskStop 뒤에 SubagentStop도 오면 두 번 적지 않게).
 * agent는 id이거나 표시 파일 이름이다 (차례 끝의 목록, 대화 기록으로 끝낼 때. 쓸 수 없는 글자를 바꾼 이름): 항목과 세션의 기록은 이름으로 찾는다.
 * stopped: 세션이 멈췄거나(TaskStop) 사람이 끊었다(Esc). 그 뒤에 늦게 처리된 그 서브에이전트의 "곧 시작한다"를 믿지 않는다
 */
function agentEnded(dir: string, key: string, agent: string, kind: string | undefined, patch: Partial<Session>, env: NodeJS.ProcessEnv, idle = false, stopped = false) {
  // 쉬는 teammate는 다시 일할 수 있다: 끝난 것으로 적되, 다음 소식에서 곧바로 다시 뜬 것으로 적게 둔다 (방금 끝난 표시를 남기지 않는다)
  const had = markAgent(dir, key, agent, false, !idle, stopped);
  // 끝난 서브에이전트가 "곧 시작한다"고 남긴 것(실행되지 않은 muwi node … start)은 버린다.
  // 남겨 두면 같은 id의 노드를 시작할 때 끝난 서브에이전트의 것으로 적힌다
  dropStarting(dir, key, { agent });
  const session = touchSession(dir, key, patch, env);
  // 끝은 그 서브에이전트가 노드에 붙었던 작업에 적는다 (그사이 세션이 다른 작업으로 옮겼어도). 모르면 세션이 붙은 작업
  const id = session.agents?.[agent] ? agent : Object.keys(session.agents ?? {}).find(a => agentName(a) === agentName(agent));
  const was = id ? session.agents![id].work : undefined;
  const work = (was && readPlan(dir, was) ? was : undefined) ?? session.work;
  const plan = work ? readPlan(dir, work) : null;
  if (had && work && plan) appendEvent(dir, work, { type: 'agent', agent, what: 'stop', ...(kind ? { kind } : {}) }, key);
}

/**
 * 서브에이전트가 떴다 (SubagentStart, 또는 뜬 것을 놓친 서브에이전트의 훅을 처음 봤다: late).
 * 도는 서브에이전트의 표시는 작업과 상관없이 적는다 (그 서브에이전트가 어느 작업의 노드를 맡을지 모른다).
 * 뜨는 순간에 이 세션이 하고 있던 노드를 같이 적는다. 그 노드를 도운 서브에이전트로 본다.
 * 늦게 본 것은 언제 떴는지 모르므로(그사이 세션이 다른 노드로 넘어갔을 수 있다) 확실하지 않다고 적는다
 */
function agentStarted(dir: string, key: string, agent: string, kind: string | undefined, patch: Partial<Session>, env: NodeJS.ProcessEnv, late = false) {
  // 세션 파일을 먼저 고친다: 새 프로세스로 이어진 세션이면 옛 표시를 거기서 치운다 (session.ts의 writeSession)
  const session = touchSession(dir, key, patch, env);
  // 같은 서브에이전트의 첫 훅이 동시에 왔으면 먼저 표시를 만든 쪽만 뜬 것을 적는다.
  // 뜨는 훅(SubagentStart)은 표시가 이미 있어도 적는다: 늦게 본 것이 먼저 적혔거나(그때는 종류를 몰랐다), 끝을 알리지 않은 서브에이전트를 이어 시켰다
  if (!markAgent(dir, key, agent, true) && late) return;
  const plan = session.work ? readPlan(dir, session.work) : null;
  if (!session.work || !plan) return;
  const now = whereNow(plan, session);
  const where = late && now.node ? { ...now, guess: true } : now;
  // late: 언제 떴는지 모른다 (그 노드를 도왔다고 세지 않는다). guess는 어느 노드인지 확실하지 않다는 뜻이라 따로 적는다
  // (세션이 노드 여럿을 동시에 하는 중에 제때 뜬 서브에이전트도 guess가 붙는다)
  appendEvent(dir, session.work, { type: 'agent', agent, what: 'start', ...(kind ? { kind } : {}), ...where, ...(late ? { late: true } : {}) }, key);
  const work = session.work;
  if (where.node) touchSession(dir, key, old => (old?.agents?.[agent]?.own ? {} : { agents: { ...(old?.agents ?? {}), [agent]: { work, ...where, own: false } } }), env);
}
