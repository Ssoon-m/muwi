// 세션 이름표. "어느 세션이 한 일인가"를 muwi 명령과 훅이 같은 이름으로 적게 한다.
//   muwi 명령은 환경 변수에서 세션을 읽고, 훅은 그 도구가 넘겨주는 세션 id를 쓴다. 둘은 같은 값이다.
// 세션마다 파일 하나(<기록 폴더>/.sessions/<세션>.json)에 지금 붙어 있는 작업과 읽은 skill을 적어 둔다.
import { detectTool, sessionFromEnv, toolById } from './connectors/tools.ts';
import { agentProcess, procGone, sameProc, type Proc } from './proc.ts';
import { terminals } from './plugins.ts';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { appendEvent, clock, nowIso, readEvents, readJson, readPlan, withLock, writeJson } from './store.ts';
import type { Plan, Where } from './store.ts';

export type Session = {
  key: string;
  /** 그 세션의 도구 (connectors/tools.ts의 id). 모르면 unknown */
  tool: string;
  /** 그 세션이 쓰는 모델 (훅이 알려 줄 때). 도중에 바꾸면 마지막 것 */
  model?: string;
  /** 그 도구가 붙인 대화 id. 터미널을 세션으로 본 도구에서 하던 대화를 다시 열 때 쓴다 */
  native?: string;
  cwd?: string;
  /** 그 세션이 도는 터미널의 주소 (터미널 연결이 알려 준다). 그 세션이 살아 있는지 보고, 보기가 그 터미널로 갈 때 쓴다 */
  terminal?: string;
  /** 그 터미널을 담은 칸 (멀티플렉서가 칸과 터미널을 따로 다룰 때) */
  pane?: string;
  /**
   * 그 세션을 돌리는 에이전트 프로세스 (proc.ts). 세션이 닫혔는지는 이것으로 본다 (live.ts).
   * 시작할 때(다시 연 때 포함), 아직 모를 때 처음 적는 순간, 적어 둔 프로세스가 없어졌는데 다시 적는 순간에 찾는다.
   * 찾지 못했으면 null (다음 시작 때까지 다시 찾지 않는다). 다시 찾다가 못 찾았으면 적어 둔 것을 그대로 둔다
   */
  proc?: Proc | null;
  /** 훅이 알려 준 지금 차례: working(사람이 말을 걸어 일하는 중), done(말을 끝내고 다음 말을 기다림) */
  turn?: 'working' | 'done';
  /** 차례(turn)를 적은 시각. 늦게 처리된 끊김(Interrupt)의 훅이 그 뒤에 시작한 차례를 덮지 않게 본다 */
  turnAt?: string;
  /** 훅이 세션이 끝났다고 알린 시각 */
  endedAt?: string;
  /** 지금 붙어 있는 작업 */
  work?: string;
  /** 이 세션이 읽은 skill과 처음 읽은 시각. 작업을 옮겨도 세션은 내용을 갖고 있으므로 따로 기억한다 */
  loaded: Record<string, string>;
  /** 훅이 이 세션을 마지막으로 본 시각. 있으면 이 세션이 읽은 skill을 관찰할 수 있다 */
  hooked?: string;
  /** 이 세션에 마지막으로 넣은 muwi 지침의 해시. muwi가 업데이트돼 지침이 바뀌면 다시 넣는다 */
  instructions?: string;
  /** 이 세션에 알린 새 판 (같은 판은 세션마다 한 번만 알린다) */
  toldUpdate?: string;
  /** 이 세션의 서브에이전트가 하는 노드(own) 또는 뜰 때 세션이 하고 있던 노드(도운 노드) */
  agents?: Record<string, Where & { work: string; own: boolean }>;
  startedAt: string;
  seenAt: string;
};

/** muwi 명령을 실행한 세션. 알 수 없으면 null (세션 없이도 기록은 된다) */
export function sessionKey(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.MUWI_SESSION) return env.MUWI_SESSION;
  // 셸 명령에 세션 id를 넘겨주는 도구 (Claude Code, Codex, Kimi Code)
  return sessionFromEnv(env) ?? terminalKey(env);
}

/** 세션 id를 주지 않는 도구의 세션 이름 앞에 붙인다. 그 도구는 이 프로세스가 도는 터미널을 세션으로 본다 */
export const TERMINAL_KEY = 'terminal-';

/** 세션 id를 주지 않는 도구는 이 프로세스가 도는 터미널을 세션으로 본다. 터미널을 알려 주는 연결이 없으면 null */
export function terminalKey(env: NodeJS.ProcessEnv = process.env): string | null {
  const t = terminals().place(env)?.terminal;
  return t ? `${TERMINAL_KEY}${t}` : null;
}

export const toolOf = (env: NodeJS.ProcessEnv = process.env): Session['tool'] => detectTool(env);

/** 세션 파일의 이름. 너무 긴 세션 id는 잘라 쓰고 해시를 붙인다 (파일 시스템은 255바이트까지 받는다) */
const safe = (key: string) => {
  const n = key.replace(/[^A-Za-z0-9_.-]/g, '_');
  return n.length <= NAME_MAX ? n : `${n.slice(0, NAME_MAX - 17)}-${crypto.createHash('sha256').update(key).digest('hex').slice(0, 16)}`;
};
/** 파일 이름의 길이 (파일 시스템은 255바이트까지 받는다. 잠금 이름은 앞뒤에 글자를 더 붙인다) */
const NAME_MAX = 200;
/**
 * 폴더나 파일 이름으로 쓸 때 (서브에이전트 표시, 세션 잠금). 200자까지만 쓴다. hooks/tool.sh의 name과 같은 이름이 나와야 한다 (tool.sh가 표시를 찾는다):
 * 쓸 수 없는 글자는 UTF-8 바이트마다 _로, 점으로 시작하는 이름은 앞에 _ (., ..은 위 폴더를 가리키고, 점으로 시작하는 파일은 서브에이전트로 보지 않는다)
 */
const fileName = (key: string) => {
  const n = Buffer.from(key, 'utf8').toString('latin1').replace(/[^A-Za-z0-9_.-]/g, '_');
  // 앞에 _를 붙여도 NAME_MAX를 넘지 않게 자른다 (그 이름을 다시 넣어도 같은 이름이 나온다)
  return n.startsWith('.') ? `_${n.slice(0, NAME_MAX - 1)}` : n.slice(0, NAME_MAX);
};
const sessionFile = (dir: string, key: string) => path.join(dir, '.sessions', `${safe(key)}.json`);

export const readSession = (dir: string, key: string) => readJson<Session>(sessionFile(dir, key));

/** 지금 도는 서브에이전트의 표시를 두는 폴더 (~/.agents 같은 다른 도구의 폴더와 이름이 겹치지 않게) */
const AGENTS = '.subagents';

/**
 * 지금 도는 서브에이전트의 표시: 세션마다 폴더 하나(.subagents/<세션>)에 서브에이전트마다 파일 하나 (뜬 시각을 적는다).
 * 뜨면(또는 노드를 시작하면) 만들고 끝나면 지운다. 서브에이전트 여럿이 한꺼번에 떠서 훅이 동시에 돌아도 서로의 것을 덮지 않게,
 * 세션 파일을 고쳐 쓰지 않고 파일을 만들고 지우기만 한다. 서브에이전트가 어느 작업의 노드를 하든 같은 표시를 본다 (--work로 다른 작업을 맡을 수 있다)
 */
const agentsDir = (dir: string, key: string) => path.join(dir, AGENTS, fileName(key));

/**
 * 표시를 얼마 동안 믿는가. 표시는 서브에이전트가 뜰 때 만들고, 그 서브에이전트의 muwi 명령이나 skill 읽기(훅이 muwi까지 넘기는 것)마다 시각을 새로 한다.
 * 끝(SubagentStop)이 오지 않은 서브에이전트(사람이 끊었다 등)의 표시가 그 세션의 노드를 끝없이 "작업 중"으로 두지 않게, 이만큼 소식이 없으면 끝난 것으로 본다
 */
export const AGENT_TTL_MS = 12 * 3_600_000;

const recent = (file: string, now = Date.now()) => now - fs.statSync(file).mtimeMs < AGENT_TTL_MS;

/**
 * 끝난 서브에이전트의 표시(.ended/<id>)를 이만큼 둔다. 그 서브에이전트가 끝나기 직전에 띄운 훅은 따로 도는 프로세스라 끝(TaskStop, SubagentStop,
 * 차례 끝의 목록) 뒤에 처리될 수 있다. 그 훅이 끝난 서브에이전트를 처음 보는 서브에이전트로 보고 다시 뜬 것으로 적지 않게 한다.
 * 짧게 둔다: 끝난 서브에이전트를 이어 시키면(같은 id) 그동안은 뜨는 훅(SubagentStart)으로만 다시 적힌다
 */
export const ENDED_MS = 2 * 60_000;
const ENDED = '.ended';
/** 끝 표시에 붙는 말: 세션이 멈췄거나(TaskStop) 사람이 끊었다(Esc) */
const STOPPED = 'stopped';
const endedFile = (dir: string, key: string, agent: string) => path.join(agentsDir(dir, key), ENDED, fileName(agent));

/**
 * 방금(ENDED_MS 안) 끝난 것으로 적은 그 서브에이전트의 끝 시각. 아니면 undefined.
 * 끝으로 적은 뒤에 그 서브에이전트가 명령을 실행하려 한다(그 뒤에 남긴 "곧 시작한다"가 있다)면 끝나지 않은 것이다 (다른 훅이 SubagentStop을 막았다).
 * 세션이 멈췄거나(TaskStop) 사람이 끊은(Esc) 서브에이전트는 끝난 것이다 (그 뒤의 것은 멈추기 직전에 부른 명령의 훅이 늦게 처리된 것이다): undefined
 */
export function endedAt(dir: string, key: string, agent: string): number | undefined {
  if (!endedRecently(dir, key, agent)) return undefined;
  try {
    const [stamp, how] = fs.readFileSync(endedFile(dir, key, agent), 'utf8').trim().split(/\s+/);
    if (how === STOPPED) return undefined;
    const at = Date.parse(stamp);
    return Number.isNaN(at) ? undefined : at;
  } catch {
    return undefined;
  }
}

/** 그 서브에이전트가 방금 끝났는가 (끝난 뒤 ENDED_MS 안) */
export function endedRecently(dir: string, key: string, agent: string, now = Date.now()): boolean {
  try {
    return now - fs.statSync(endedFile(dir, key, agent)).mtimeMs < ENDED_MS;
  } catch {
    return false;
  }
}

/** 도는 서브에이전트의 표시 시각만 새로 한다. 표시가 없으면(그사이 끝났다) 만들지 않는다 */
export function refreshAgent(dir: string, key: string, agent: string) {
  try {
    const now = new Date();
    fs.utimesSync(path.join(agentsDir(dir, key), fileName(agent)), now, now);
  } catch {
    // 끝났거나 다음 사건에서 다시 한다
  }
}

/**
 * 그 세션의 서브에이전트가 떴다(up) 또는 끝났다. 뜬 것을 새로 적었으면 true다. 이미 돌고 있다고 적혀 있었으면 시각만 새로 하고 false
 * (같은 서브에이전트의 첫 훅이 동시에 와도 뜬 것을 한 번만 적게). 끝난 것은 표시가 있었으면 true (끝을 두 번 알려도 한 번만 적게).
 * 적지 못해도 기록은 이어 간다 (그래프에서 멈춤으로 보일 뿐이다)
 */
export function markAgent(dir: string, key: string, agent: string, up: boolean, guard = true, stopped = false): boolean {
  const file = path.join(agentsDir(dir, key), fileName(agent));
  try {
    if (!up && guard) {
      // 끝난 것을 잠시 적어 둔다 (늦게 처리된 그 서브에이전트의 훅이 다시 뜬 것으로 적지 않게). 오래된 것은 치운다
      try {
        const ended = path.join(agentsDir(dir, key), ENDED);
        fs.mkdirSync(ended, { recursive: true });
        // 멈춘 것으로 적은 끝은 뒤이어 온 끝 훅(SubagentStop)이 덮지 않는다
        const mark = path.join(ended, fileName(agent));
        let how = stopped ? ` ${STOPPED}` : '';
        try {
          if (!how && Date.now() - fs.statSync(mark).mtimeMs < ENDED_MS && fs.readFileSync(mark, 'utf8').trim().endsWith(` ${STOPPED}`)) how = ` ${STOPPED}`;
        } catch {
          // 아직 없다
        }
        fs.writeFileSync(mark, `${nowIso()}${how}\n`);
        const now = Date.now();
        for (const name of fs.readdirSync(ended)) {
          try {
            if (now - fs.statSync(path.join(ended, name)).mtimeMs >= ENDED_MS) fs.rmSync(path.join(ended, name), { force: true });
          } catch {
            // 다른 쪽이 치웠다
          }
        }
      } catch {
        // 적지 못하면 늦은 훅이 다시 뜬 것으로 적을 수 있을 뿐이다
      }
    }
    if (!up) {
      // 지운 쪽만 true다 (끝을 알리는 훅 둘이 동시에 와도 끝은 한 번만 적힌다).
      // 빈 세션 폴더는 여기서 지우지 않는다: 다른 서브에이전트가 막 폴더를 만들고 파일을 쓰려는 참일 수 있다. 세션이 끝날 때와 board가 치운다
      try {
        fs.unlinkSync(file);
        return true;
      } catch {
        return false;
      }
    }
    // 다시 떴다 (끝난 서브에이전트를 이어 시켰다): 끝난 표시를 지운다
    fs.rmSync(endedFile(dir, key, agent), { force: true });
    // 폴더를 만든 순간 board가 오래된 빈 폴더로 보고 지웠을 수 있다: 한 번 더 만든다
    for (let tries = 0; ; tries++) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      try {
        fs.writeFileSync(file, nowIso() + '\n', { flag: 'wx' });
        return true;
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code === 'EEXIST') break;
        if (code !== 'ENOENT' || tries > 0) throw e;
      }
    }
    if (recent(file)) {
      const now = new Date();
      fs.utimesSync(file, now, now);
      return false;
    }
    fs.writeFileSync(file, nowIso() + '\n');
    return true;
  } catch {
    // 다음 사건에서 다시 적는다
    return false;
  }
}

/** 그 세션에서 지금 도는 서브에이전트들 (표시 파일 이름 = 서브에이전트 id). 점으로 시작하는 파일(.DS_Store 등)과 오래 소식이 없는 표시는 뺀다 */
export function runningAgents(dir: string, key: string): string[] {
  const at = agentsDir(dir, key);
  let names: string[];
  try {
    names = fs.readdirSync(at);
  } catch {
    return [];
  }
  const now = Date.now();
  return names.filter(name => {
    if (name.startsWith('.')) return false;
    try {
      return recent(path.join(at, name), now);
    } catch {
      return false;
    }
  });
}

/**
 * "곧 시작한다": 서브에이전트나 세션 자신이 곧 시작할 노드. 서브에이전트는 세션 id가 부모와 같아서 muwi node … start만 봐서는 누가 실행하는지 알 수 없다.
 * 그래서 훅이 셸 명령을 실행하기 전에 명령을 읽고 적어 두고, 곧 실행될 muwi node … start가 읽어서 그쪽이 시작한 것으로 적는다.
 * 항목마다 파일 하나(.subagents/<세션>/.starting/<적은 시각>-…): 서브에이전트 여럿이 한꺼번에 적고 가져가도 서로의 것을 덮거나 잃지 않게 세션 파일을 고쳐 쓰지 않는다.
 * 가져갈 때는 지운 쪽만 가진다 (같은 노드를 둘이 동시에 시작해도 하나씩 가진다). 세션이 끝나거나 다시 열리면 표시와 함께 지워진다.
 *   - agent가 없으면 세션 자신의 시작이다. 같은 노드의 서브에이전트 항목이 남아 있어도 세션 자신의 명령은 세션의 것으로 적는다.
 *   - work가 `*`(ANY_WORK)면 작업을 명령으로 알 수 없다 (작업을 변수로 준 반복문). 어느 작업의 그 노드든 쓰고, 가져가지 않는다 (반복문이 여러 작업에서 시작한다)
 *   - use: 그 명령의 도구 호출 id (도구가 알려 줄 때). 명령이 끝나면(실패했거나 권한 확인에서 거절돼 실행되지 않았어도) 그 명령이 남긴 것을 버린다 (dropStarting).
 *     남겨 두면 실행되지 않은 시작(pnpm lint && muwi node x start에서 lint 실패)이 뒤에 다른 쪽이 시작한 같은 노드를 가져간다
 *   - bg: 뒤에서 돌게 띄운 명령의 것. 띄우자마자 끝났다고 알려 오므로 그때 버리지 않고, 세션이 차례를 마쳐도 두고 쓴다.
 *     도는 중에 뒤로 옮겨진 명령(시간이 넘었다, 사람이 뒤로 보냈다)은 그때 표시를 따로 둔다 (markBackground)
 */
/**
 * planned: 작업을 주지 않은 서브에이전트의 시작인데 같은 명령의 앞 muwi plan --work X가 그 작업을 정했다
 * (서브에이전트의 계획은 세션을 그 작업에 붙이지 않으므로 그 시작이 쓸 작업을 여기서 안다).
 * named: 세션 자신의 시작인데 작업을 명령이나 환경으로 줬다 (--work, MUWI_WORK). 그 시작은 작업을 주지 않은 시작이 아니다 (node.ts의 plannedWork)
 */
/** detached: 세션 자신이 셸에서 떼어 낸 명령(&, nohup)의 것 (명령이 끝나면 버리되 흔적을 남긴다. keepSelfMaybe) */
export type Starting = { agent?: string; work: string; node: string; at: string; use?: string; bg?: true; planned?: true; named?: true; detached?: true };
export type PendingStart = Starting & { file: string };

/** 작업을 알 수 없는 "곧 시작한다"의 작업 자리 (작업 이름에는 쓸 수 없는 글자다) */
export const ANY_WORK = '*';
/** "곧 시작한다"에 적는 계획의 자리 (muwi plan --work X. 노드 id로는 쓸 수 없는 이름이다): 그 계획을 누가 적는지 cmdPlan이 안다 */
export const PLAN_NODE = '.plan';
/**
 * 훅이 읽지 못한 꼴로 노드를 시작할 수 있는 명령(eval '…', bash <<'EOF', 다른 명령을 거친 muwi)을 서브에이전트가 실행하는 동안 적어 두는 자리
 * (노드 id로는 쓸 수 없는 이름이다). 그 명령이 끝나면(그 서브에이전트가 끝나면) 버린다
 */
export const UNREAD_NODE = '.unread';
/**
 * 세션 자신의 "곧 시작한다"를 얼마 동안 믿는가. 실행되지 않은 명령(권한 확인에서 거절, 앞 명령이 실패)이 남긴 것은 이만큼 지나면 버린다.
 * 명령의 끝을 알려 주는 도구의 것(use가 있다)은 끝에 치우므로 서브에이전트의 것처럼 오래 믿는다.
 * 서브에이전트의 것은 그 서브에이전트가 도는 동안 믿는다 (끝나면 버린다): 권한 확인을 오래 기다리거나 반복문이 오래 돌아도 놓치지 않게
 */
export const SELF_MS = 10 * 60_000;

const startingDir = (dir: string, key: string) => path.join(agentsDir(dir, key), '.starting');

/** "곧 시작한다"를 적는다. 한 명령이 여러 노드를 시작하면 여럿이다 (적은 순서대로 쓴다) */
export function addStarting(dir: string, key: string, list: Omit<Starting, 'at'>[], at = nowIso()) {
  const folder = startingDir(dir, key);
  // 이름은 적은 순서대로 늘어서게 마이크로초까지 적은 시각으로 짓는다 (같은 밀리초에 서브에이전트 둘이 적어도 먼저 적은 것이 앞이다)
  const stamp = `${(performance.timeOrigin + performance.now()).toFixed(3).padStart(17, '0')}-${crypto.randomBytes(4).toString('hex')}`;
  list.forEach((s, i) => {
    const name = `${stamp}-${String(i).padStart(3, '0')}`;
    const tmp = path.join(folder, `.${name}.tmp`);
    // 폴더를 만든 순간 세션이 다시 열려 표시 폴더가 지워졌을 수 있다: 한 번 더 만든다
    for (let tries = 0; tries < 2; tries++) {
      try {
        fs.mkdirSync(folder, { recursive: true });
        fs.writeFileSync(tmp, JSON.stringify({ ...(s.agent ? { agent: s.agent } : {}), work: s.work, node: s.node, at, ...(s.use ? { use: s.use } : {}), ...(s.bg ? { bg: true } : {}), ...(s.planned ? { planned: true } : {}), ...(s.named ? { named: true } : {}), ...(s.detached ? { detached: true } : {}) }) + '\n');
        fs.renameSync(tmp, path.join(folder, name));
        break;
      } catch {
        // 적지 못하면 그 시작은 세션의 것으로 적힌다 (서브에이전트가 --sub로 밝혔으면 서브에이전트의 것)
      }
    }
  });
}

/**
 * 아직 믿을 만한 "곧 시작한다"들. 적은 순서대로다. 믿지 않는 것(끝난 서브에이전트의 것, 오래된 세션 자신의 것)은 여기서 치운다
 */
export function pendingStarts(dir: string, key: string): PendingStart[] {
  const folder = startingDir(dir, key);
  let names: string[];
  try {
    names = fs.readdirSync(folder).filter(n => !n.startsWith('.')).sort();
  } catch {
    return [];
  }
  const now = clock.now().getTime();
  const running = new Set(runningAgents(dir, key));
  const out: PendingStart[] = [];
  for (const name of names) {
    const file = path.join(folder, name);
    let s: Starting | null = null;
    try {
      s = readJson<Starting>(file);
    } catch {
      // 읽지 못한 것은 버린다
    }
    const age = s ? now - Date.parse(s.at) : NaN;
    // 세션 자신의 것도 명령의 끝을 알려 주는 도구(use가 있다)면 시간으로 버리지 않는다: 끝(실패·거절 포함)과 차례 끝에 치운다.
    // 권한 확인을 오래 기다린 세션의 시작이 서브에이전트의 것으로 적히지 않게.
    // 서브에이전트의 것은 그 서브에이전트가 도는 동안 믿는다. 방금 끝으로 적은 서브에이전트가 그 뒤에 남긴 것도 믿는다 (다른 훅이 SubagentStop을 막아 계속 일한다.
    // 끝나기 전에 남긴 것은 끝날 때 버렸다)
    const ended = s?.agent && !running.has(agentName(s.agent)) ? endedAt(dir, key, s.agent) : undefined;
    const alive = s?.agent ? running.has(agentName(s.agent)) || (ended !== undefined && Date.parse(s.at) > ended) : false;
    const valid = s?.work && s.node && (s.agent ? alive && age < AGENT_TTL_MS : age < (s.use ? AGENT_TTL_MS : SELF_MS));
    if (valid) out.push({ ...s!, file });
    else fs.rmSync(file, { force: true });
  }
  return out;
}

/** "곧 시작한다"를 가져간다 (지운다). 다른 쪽이 먼저 가져갔으면 false */
export function takeStarting(file: string): boolean {
  try {
    fs.unlinkSync(file);
    return true;
  } catch {
    return false;
  }
}

/** 뒤로 옮겨진 명령의 표시: .starting/.bg-<도구 호출 id>. 내용은 그 일의 id (도구가 알려 주면). 점으로 시작해서 "곧 시작한다"로 읽히지 않는다 */
const bgFile = (dir: string, key: string, use: string) => path.join(startingDir(dir, key), `.bg-${fileName(use)}`);
const BG_PREFIX = '.bg-';

/**
 * 그 명령이 뒤로 갔다 (뒤에서 돌게 띄웠다, 도는 중에 시간이 넘어 옮겨졌다, 사람이 뒤로 보냈다). 명령은 아직 돈다: 그 명령의 "곧 시작한다"를
 * 끝난 명령의 것처럼 버리지 않는다. task: 그 일의 id (세션이 차례를 마칠 때 도구가 알려 주는 도는 일 목록과 맞춘다).
 * 항목 파일을 고쳐 쓰지 않고 표시를 따로 둔다 (그사이 그 항목을 가져간 시작을 되살리지 않게)
 */
export function markBackground(dir: string, key: string, use: string, task?: string) {
  try {
    fs.mkdirSync(startingDir(dir, key), { recursive: true });
    fs.writeFileSync(bgFile(dir, key, use), task ?? '');
  } catch {
    // 적지 못하면 끝난 명령처럼 다룬다 (그 명령의 뒤 시작은 그쪽이 --sub로 밝히면 된다)
  }
}

/**
 * 그 항목의 명령이 뒤로 갔다. 명령의 끝을 알려 주는 도구(use가 있다)는 띄운 뒤의 훅이 남긴 표시(.bg-<use>)로만 본다:
 * 뒤에서 돌게 부른 명령도 사람이 거절했으면 뜨지 않았다 (그 항목이 차례 끝에 지워지게).
 * 다만 서브에이전트가 뒤로 보낸 명령(셸에서 &·nohup으로 떼어 냈다, 뒤에서 돌게 불렀다)의 것은 그 서브에이전트가 끝날 때까지 둔다:
 * 떼어 낸 명령은 도구 호출이 끝난 뒤에 돈다. 끝을 알려 주지 않는 도구는 부를 때 적은 것(bg)으로 본다
 */
const backgrounded = (dir: string, key: string, s: Starting) => (s.use ? Boolean(s.agent && s.bg) || fs.existsSync(bgFile(dir, key, s.use)) : Boolean(s.bg));

/**
 * 쓰지 않은 "곧 시작한다"를 버린다. 남겨 두면 같은 id의 노드를 다른 쪽이 시작할 때 그 쪽의 것으로 적힌다.
 *   agent: 끝난 서브에이전트가 남긴 것 (실행되지 않은 muwi node … start)
 *   use: 끝난 명령이 남긴 것 (그 명령의 도구 호출 id. 시작이 실행되지 않았거나, 반복문이 남긴 *). 그 명령의 뒤로 간 표시도 지운다.
 *     keepBackground: 명령이 실행됐거나(서브에이전트가 셸에서 떼어 낸 명령은 아직 돈다) 도구 호출이 끝났다는 것만 안다 (한 묶음의 도구 호출이 다 끝났다).
 *       뒤로 간 명령의 것은 둔다
 *   self: 세션 자신이 남긴 것 중 뒤로 간 명령의 것이 아닌 것 (세션이 차례를 마쳤거나 끊겼으면 그 명령들은 끝났다. 끝을 알려 주지 않는 도구와 거절을 위해)
 */
export function dropStarting(dir: string, key: string, which: { agent?: string; use?: string; keepBackground?: true; self?: true }): Starting[] {
  const folder = startingDir(dir, key);
  let names: string[];
  try {
    names = fs.readdirSync(folder).filter(n => !n.startsWith('.'));
  } catch {
    return [];
  }
  /** 버린 것 (부른 쪽이 흔적을 남길 때 쓴다) */
  const dropped: Starting[] = [];
  for (const name of names) {
    try {
      const s = readJson<Starting>(path.join(folder, name));
      if (!s) continue;
      const drop =
        which.agent !== undefined ? s.agent !== undefined && agentName(s.agent) === agentName(which.agent)
        : which.use !== undefined ? s.use === which.use && !(which.keepBackground && backgrounded(dir, key, s))
        : Boolean(which.self && !s.agent && !backgrounded(dir, key, s));
      if (drop && takeStarting(path.join(folder, name))) dropped.push(s);
    } catch {
      // 다음에 다시 본다 (pendingStarts가 끝난 서브에이전트와 오래된 세션 자신의 것을 치운다)
    }
  }
  if (which.use !== undefined && !which.keepBackground) fs.rmSync(bgFile(dir, key, which.use), { force: true });
  return dropped;
}

/** 버린 세션 자신의 시작의 흔적: .starting/.self-<시각>. 점으로 시작해서 "곧 시작한다"로 읽히지 않는다 (가져갈 수 없다) */
const SELF_PREFIX = '.self-';

/**
 * 버린 세션 자신의 시작이 그 뒤에 실행될 수 있다 (셸에서 떼어 낸 명령, 차례가 끊기며 뒤로 보내진 셸): 그 노드를 SELF_MS 동안 적어 둔다.
 * 그 노드의 시작을 서브에이전트의 항목으로 적을 때 세션도 후보로 적는다(maybeSession). 누구의 것으로 적을지는 바꾸지 않는다 (항목처럼 가져가지 않는다)
 */
export function keepSelfMaybe(dir: string, key: string, list: Pick<Starting, 'work' | 'node'>[]) {
  if (!list.length) return;
  const folder = startingDir(dir, key);
  const name = `${SELF_PREFIX}${(performance.timeOrigin + performance.now()).toFixed(3).padStart(17, '0')}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, name), JSON.stringify({ at: nowIso(), starts: list.map(s => ({ work: s.work, node: s.node })) }) + '\n');
  } catch {
    // 적지 못하면 그 시작이 서브에이전트의 것으로만 적힐 수 있다
  }
}

/** 그 작업의 그 노드를 버린 세션 자신의 시작이 SELF_MS 안에 있었나 (keepSelfMaybe). 오래된 흔적은 치운다 */
export function selfMaybe(dir: string, key: string, work: string, node: string): boolean {
  const folder = startingDir(dir, key);
  let names: string[];
  try {
    names = fs.readdirSync(folder).filter(n => n.startsWith(SELF_PREFIX));
  } catch {
    return false;
  }
  const now = clock.now().getTime();
  let found = false;
  for (const name of names) {
    try {
      const t = readJson<{ at: string; starts: { work: string; node: string }[] }>(path.join(folder, name));
      if (!t || !(now - Date.parse(t.at) < SELF_MS)) {
        fs.rmSync(path.join(folder, name), { force: true });
        continue;
      }
      // 읽지 못한 시작(.unread)의 흔적은 어느 노드든 맞다
      if (t.starts.some(s => (s.node === node || s.node === UNREAD_NODE) && (s.work === work || s.work === ANY_WORK))) found = true;
    } catch {
      // 다른 쪽이 치웠다
    }
  }
  return found;
}

/**
 * 세션이 차례를 마쳤고, 도구가 지금 뒤에서 도는 일의 id들(running)을 알려 줬다. 세션 자신의 뒤로 간 명령 중 끝난 것(목록에 없다)이 남긴
 * "곧 시작한다"를 버린다 (시작에 닿기 전에 실패했다). 일의 id를 모르는 것은 둔다. 서브에이전트의 것은 그 서브에이전트가 끝날 때 버린다
 */
export function settleBackground(dir: string, key: string, running: ReadonlySet<string>) {
  const folder = startingDir(dir, key);
  let names: string[];
  try {
    names = fs.readdirSync(folder);
  } catch {
    return;
  }
  const entries = names.filter(n => !n.startsWith('.')).map(name => {
    try {
      return { name, s: readJson<Starting>(path.join(folder, name)) };
    } catch {
      return { name, s: null };
    }
  });
  const left = new Set(entries.flatMap(({ s }) => (s?.use ? [fileName(s.use)] : [])));
  const ended = new Set<string>();
  for (const name of names.filter(n => n.startsWith(BG_PREFIX))) {
    const use = name.slice(BG_PREFIX.length);
    try {
      const task = fs.readFileSync(path.join(folder, name), 'utf8').trim();
      // 일의 id를 모르는 표시는 그 명령이 남긴 항목이 다 없어졌으면(시작이 가져갔다, 오래돼 버렸다) 치운다
      if (task ? !running.has(task) : !left.has(use)) ended.add(use);
    } catch {
      // 방금 지워졌다
    }
  }
  if (!ended.size) return;
  for (const { name, s } of entries) {
    if (s?.use && !s.agent && ended.has(fileName(s.use))) fs.rmSync(path.join(folder, name), { force: true });
  }
  for (const use of ended) fs.rmSync(path.join(folder, `${BG_PREFIX}${use}`), { force: true });
}

/**
 * 세션이 끝났거나 새 프로세스로 다시 열렸다: 그 세션의 서브에이전트 표시를 모두 지운다 (끝을 알리지 못하고 사라진 서브에이전트가 남지 않게).
 * 다시 연 세션(--resume)의 새 프로세스에는 옛 서브에이전트가 없다
 */
export function clearAgents(dir: string, key: string) {
  try {
    fs.rmSync(agentsDir(dir, key), { recursive: true, force: true });
  } catch {
    // 남아도 그 세션이 닫힌 뒤에는 그래프가 보지 않는다
  }
}

/**
 * 오래된 표시를 치운다: 끝도 세션 끝도 오지 않은 채 days일 동안 소식이 없는 표시 파일, 그리고 그렇게 비고 days일 지난 세션 폴더
 * (muwi board가 가끔 부른다). 폴더의 시각은 다른 서브에이전트가 뜨고 끝날 때마다 바뀌므로 표시 파일마다 본다
 */
export function pruneAgents(dir: string, days = 7, now = Date.now()) {
  const old = (p: string) => now - fs.statSync(p).mtimeMs > days * 86_400_000;
  let names: string[] = [];
  try {
    names = fs.readdirSync(path.join(dir, AGENTS));
  } catch {
    return;
  }
  for (const name of names) {
    const at = path.join(dir, AGENTS, name);
    try {
      // 폴더가 오래됐는지는 치우기 전에 본다 (치우면 폴더의 시각이 바뀐다)
      const stale = old(at);
      for (const f of fs.readdirSync(at)) {
        const p = path.join(at, f);
        try {
          if (fs.statSync(p).isDirectory()) {
            // "곧 시작한다"(.starting)와 끝난 표시(.ended) 폴더는 폴더째 지우지 않는다: 시각을 본 뒤에 훅이 새 항목을 적었을 수 있다.
            // 오래된 항목만 지우고, 폴더가 오래됐고 비었으면 지운다 (그사이 새 항목이 생겼으면 비어 있지 않아 지워지지 않는다)
            const dirStale = old(p);
            for (const g of fs.readdirSync(p)) if (old(path.join(p, g))) fs.rmSync(path.join(p, g), { force: true });
            if (dirStale) fs.rmdirSync(p);
          } else if (old(p)) fs.rmSync(p, { force: true });
        } catch {
          // 다른 쪽이 치웠거나 새 항목이 있다
        }
      }
      if (stale && !fs.readdirSync(at).length) fs.rmdirSync(at);
    } catch {
      // 다음에 다시 본다
    }
  }
}

/** 서브에이전트 id를 표시 파일 이름과 견줄 수 있게 (파일 이름에 쓰지 못하는 글자는 _로 적는다) */
export const agentName = (agent: string) => fileName(agent);

/**
 * 지금 이 쪽(세션, 또는 그 세션의 서브에이전트)이 하고 있는 노드. 계획에 적어 둔 "하고 있는 쪽"에서 읽는다.
 * 훅이 사실을 적는 순간에 불러서 그 사실이 어느 노드의 몇 번째 회차 것인지 같이 적는다.
 */
export function whereNow(plan: Plan, session: Pick<Session, 'key' | 'agents'>, agent?: string): Where {
  const doing = plan.nodes.filter(n => n.status === 'doing' && n.by?.session === session.key && (n.by?.agent ?? undefined) === agent);
  if (doing.length) {
    const last = doing.reduce((a, b) => ((a.by?.at ?? '') >= (b.by?.at ?? '') ? a : b));
    // 같은 쪽이 노드 여러 개를 동시에 하고 있으면 가장 늦게 시작한 것으로 적고, 확실하지 않다고 표시한다
    return { node: last.id, attempt: last.attempt ?? 1, ...(doing.length > 1 ? { guess: true } : {}) };
  }
  if (!agent) return {};
  // 노드를 직접 시작하지 않은 서브에이전트는 뜰 때 세션이 하고 있던 노드의 일을 돕는 것으로 본다
  const noted = session.agents?.[agent];
  if (!noted?.node || noted.work !== plan.work || !plan.nodes.some(n => n.id === noted.node)) return {};
  return { node: noted.node, attempt: noted.attempt ?? 1, ...(noted.guess ? { guess: true } : {}) };
}

/**
 * 세션 파일을 만들거나 고친다. 환경에서 알 수 있는 것(도구, 폴더, 터미널)을 채운다.
 * 같은 세션의 훅 여럿(한꺼번에 뜬 서브에이전트들)이 동시에 고칠 수 있어서, 읽고 쓰는 동안 잠근다.
 * 지금 값에 더해 고칠 것(agents, loaded)은 patch를 함수로 준다: 잠근 뒤 읽은 값을 받는다
 */
export function touchSession(dir: string, key: string, patch: Partial<Session> | ((old: Session | null) => Partial<Session>) = {}, env: NodeJS.ProcessEnv = process.env): Session {
  // 오래 걸릴 수 있는 것(터미널 연결에 묻기, ps로 에이전트 프로세스 찾기)은 잠그기 전에 구한다. 잠금은 읽고 합치고 쓰는 동안만 쥔다
  const place = terminals().place(env);
  const pre = readSession(dir, key);
  const given = typeof patch === 'function' ? undefined : patch;
  const tool = toolFor(pre, given, env);
  const found = needsProc(key, tool, pre, given) ? { tool, proc: agentProcess(toolById(tool)?.command) } : undefined;
  // 세션마다 따로 잠근다 (.sessions/.<세션>.lock). 쥔 프로세스가 죽었으면 바로 넘겨받는다 (withLock). 쓰는 데 몇 ms면 되므로 오래 기다리지 않는다:
  // 3초 안에 잡지 못하면 잠그지 않고 쓴다 (훅이 늦거나 실패하는 것보다 낫다. 훅에 10초 제한을 거는 도구가 있다).
  // 5초 넘은 잠금은 넘겨받는다
  return withLock(path.join(dir, '.sessions'), () => writeSession(dir, key, patch, env, place, found), { name: `.${fileName(key)}.lock`, orRun: true, wait: 3000, stale: 5000 });
}

/** 세션 파일에 적힐 도구: 고칠 것에 있으면 그것, 환경에서 알 수 있으면 그것, 아니면 적혀 있던 것 */
function toolFor(old: Session | null, patch: Partial<Session> | undefined, env: NodeJS.ProcessEnv): string {
  const tool = patch?.tool ?? old?.tool ?? toolOf(env);
  return tool === 'unknown' && old?.tool && old.tool !== 'unknown' ? old.tool : tool;
}

/**
 * 에이전트 프로세스를 찾아야 하나: 세션이 시작될 때(다시 연 때는 프로세스가 바뀐다), 아직 모르면 처음 적을 때, 적어 둔 프로세스가 없어졌는데
 * 이 세션이 다시 적을 때(시작 훅 없이 새 프로세스에서 이어진 대화). 터미널을 세션으로 보는 도구는 터미널이 곧 세션이라 찾지 않는다
 */
function needsProc(key: string, tool: string, old: Session | null, patch: Partial<Session> | undefined): boolean {
  if (key.startsWith(TERMINAL_KEY) || tool === 'unknown') return false;
  const fresh = patch?.startedAt !== undefined && patch.startedAt !== old?.startedAt;
  return fresh || old?.proc === undefined || (Boolean(old?.proc) && procGone(old!.proc!));
}

function writeSession(
  dir: string, key: string, given: Partial<Session> | ((old: Session | null) => Partial<Session>), env: NodeJS.ProcessEnv,
  place: { terminal: string; pane?: string } | null, found: { tool: string; proc: Proc | null } | undefined,
): Session {
  const at = nowIso();
  const old = readSession(dir, key);
  const patch = typeof given === 'function' ? given(old) : given;
  const fromEnv: Partial<Session> = {};
  if (place?.terminal) fromEnv.terminal = place.terminal;
  if (place?.pane) fromEnv.pane = place.pane;
  const next: Session = {
    tool: toolOf(env),
    loaded: {},
    startedAt: at,
    ...old,
    ...fromEnv,
    ...patch,
    key,
    seenAt: at,
  };
  if (next.tool === 'unknown' && old?.tool && old.tool !== 'unknown') next.tool = old.tool;
  // 옛 판이 세션 파일에 적던 "곧 시작한다" (이제는 항목마다 파일이다: addStarting)
  delete (next as { starting?: unknown }).starting;
  if (needsProc(key, next.tool, old, patch)) {
    const fresh = patch.startedAt !== undefined && patch.startedAt !== old?.startedAt;
    const stale = Boolean(old?.proc) && procGone(old!.proc!);
    // 잠그기 전에 찾아 둔 것을 쓴다. 그사이 바뀌어 찾아야 할 것이 달라졌으면(드물다) 여기서 찾는다
    const proc = found?.tool === next.tool ? found.proc : agentProcess(toolById(next.tool)?.command);
    // 다시 찾다가 못 찾았으면(프로세스 번호를 따로 쓰는 곳 등) 적어 둔 것을 지우지 않는다
    next.proc = proc ?? (stale && !fresh ? old!.proc : null);
    // 시작 훅 없이 새 프로세스에서 이어진 대화: 옛 프로세스의 서브에이전트는 이제 없다. 끝을 알리지 못한 표시를 치운다
    if (stale && proc && !sameProc(proc, old!.proc)) clearAgents(dir, key);
  }
  writeJson(sessionFile(dir, key), next);
  return next;
}

/**
 * 세션을 작업에 붙인다. 붙기 전에 이 세션이 읽어 둔 skill은 작업의 사건 기록에 옮겨 적는다(carried).
 * 그래야 "이 세션은 이미 그 skill을 읽은 상태"라는 걸 그 작업의 기록만 보고도 알 수 있다.
 * 다른 작업에 붙어 있었으면 그 작업에 떠난 것을 적는다. 그 작업에 남겨 둔 노드를 이 세션이 그때부터 하지 않았다
 */
export function attach(dir: string, key: string, work: string, env: NodeJS.ProcessEnv = process.env): Session {
  const session = touchSession(dir, key, {}, env);
  if (session.work === work) {
    return session;
  }
  if (session.work && readPlan(dir, session.work)) appendEvent(dir, session.work, { type: 'session', what: 'left', to: work }, key);
  const known = new Set(
    readEvents(dir, work).filter(e => e.type === 'skill' && e.session === key).map(e => (e as { skill: string }).skill),
  );
  for (const [skill, at] of Object.entries(session.loaded)) {
    if (!known.has(skill)) appendEvent(dir, work, { type: 'skill', skill, via: 'tool', carried: true }, key, at);
  }
  return touchSession(dir, key, { work }, env);
}

/**
 * 세션이 skill을 읽었다. 세션 파일에 남기고, 붙어 있는 작업이 있으면 그 작업의 사건 기록에도 적는다.
 * 서브에이전트(agent)가 읽은 것은 세션의 "읽어 둔 skill"에 넣지 않는다. 서브에이전트는 빈 상태에서 시작하고,
 * 끝나면 읽은 내용이 세션에 남지 않기 때문이다.
 */
export function recordSkill(dir: string, key: string, skill: string, via: 'tool' | 'file', patch: Partial<Session> = {}, env: NodeJS.ProcessEnv = process.env, agent?: string) {
  const at = nowIso();
  // 세션이 읽은 skill은 지금 값에 더한다 (그사이 다른 훅이 적은 것을 덮지 않게)
  const session = touchSession(dir, key, old => {
    const loaded = { ...(old?.loaded ?? {}) };
    if (!agent && !loaded[skill]) loaded[skill] = at;
    return { ...patch, loaded, hooked: at };
  }, env);
  const plan = session.work ? readPlan(dir, session.work) : null;
  if (session.work && plan) {
    // 읽는 순간에 하고 있던 노드를 같이 적는다
    appendEvent(dir, session.work, { type: 'skill', skill, via, ...(agent ? { agent } : {}), ...whereNow(plan, session, agent) }, key, at);
  }
  return session;
}

/** 그래프 칸이 터미널과 작업을 잇는 데 쓰는 세션 정보 */
export type SessionLink = { key: string; terminal: string; work?: string; seenAt: string };

/**
 * 최근에 본 세션 중 터미널을 아는 것. 보기는 이걸로 "이 터미널의 세션은 어느 작업을 하는가"를 안다.
 * 오래된 세션은 넣지 않는다 (멀티플렉서를 다시 켜면 터미널 주소가 다시 쓰일 수 있다)
 */
export function recentSessions(dir: string, since: number): SessionLink[] {
  let names: string[];
  try {
    names = fs.readdirSync(path.join(dir, '.sessions'));
  } catch {
    return [];
  }
  const out: SessionLink[] = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const s = readJson<Session>(path.join(dir, '.sessions', name));
    if (!s?.key || !s.terminal || !s.seenAt || Date.parse(s.seenAt) < since) continue;
    out.push({ key: s.key, terminal: s.terminal, ...(s.work ? { work: s.work } : {}), seenAt: s.seenAt });
  }
  return out.sort((a, b) => (a.seenAt < b.seenAt ? 1 : a.seenAt > b.seenAt ? -1 : 0));
}

/** 보여 줄 짧은 이름: 터미널 주소가 있으면 그것, 터미널을 세션으로 본 이름이면 그 주소, 그 밖에는 세션 id 앞 네 글자 */
export function sessionLabel(s: Pick<Session, 'key' | 'terminal' | 'pane'> | null | undefined, key: string | null): string {
  if (!key) return '';
  if (s?.terminal) return s.terminal;
  if (s?.pane) return s.pane;
  return key.startsWith(TERMINAL_KEY) ? key.slice(TERMINAL_KEY.length) : key.slice(0, 4);
}
