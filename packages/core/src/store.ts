// 기록 파일. 작업마다 폴더 하나에 두 파일을 둔다.
//   plan.json     지금의 계획 (노드, 순서, 상태). AI가 muwi 명령으로 쓴다
//   events.jsonl  일어난 일을 한 줄씩 (노드 시작·끝, 계획 변경과 이유, 읽은 skill, 문제 표시). muwi와 훅이 쓴다
// 이 파일들은 기록일 뿐이다. 순서를 막거나 다음 할 일을 정하지 않는다.
//
// 훅이 본 사실(읽은 skill, 서브에이전트)은 적는 순간에 "어느 노드의 몇 번째 회차인지"를 같이 적는다.
// 나중에 시각을 맞춰 보며 짐작하지 않는다. 그러려고 계획의 노드에 "지금 하고 있는 쪽"(by)을 적어 둔다.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export type NodeStatus = 'todo' | 'doing' | 'waiting' | 'blocked' | 'done';
export const STATUSES: NodeStatus[] = ['todo', 'doing', 'waiting', 'blocked', 'done'];

/** 누가 하나: me 계획을 낸 세션이 직접, subagent 서브에이전트, session 새 세션. 정하는 것은 계획을 쓰는 쪽(AI)이다 */
export type RunBy = 'me' | 'subagent' | 'session';
export const RUN_BY: RunBy[] = ['me', 'subagent', 'session'];
/** 새 세션을 어디에 보여 줄지: 부른 터미널 옆의 칸, 새 탭. 터미널 연결이 그 멀티플렉서에 맞게 놓는다 */
export type ShowIn = 'pane' | 'tab';
export const SHOW_IN: ShowIn[] = ['pane', 'tab'];

export type PlanNode = {
  id: string;
  title: string;
  /** 이 노드보다 먼저 하는 노드들. 그림의 선이 된다 */
  after: string[];
  status: NodeStatus;
  /** 마지막으로 남긴 한 줄: 끝났으면 결과, 기다리면 물어볼 것, 막혔으면 이유 */
  note?: string;
  /** 누가 할지. AI가 정했을 때만 있다 (없으면 정하지 않은 것) */
  run?: RunBy;
  /** 새 세션을 어디에 보여 줄지. AI가 정했을 때만 있다 */
  show?: ShowIn;
  /** 몇 번째 하는 중인지 (회차). 시작한 적이 없으면 없다. 끝냈거나 막혔던 노드를 다시 시작하면 올라간다 */
  attempt?: number;
  /** 지금 이 노드를 하고 있는 쪽. 작업 중일 때만 있다 */
  by?: Doer & { at: string };
  /**
   * 하는 중인 노드가 백그라운드에서 도는 일을 기다린다 (muwi node <id> bg): 무엇을 기다리는지와 적은 때.
   * 세션이 말을 멈춰도 멈춘 것으로 보지 않는다. 그 노드에 다음 기록(start, done, wait, block, pause)이 오면 지운다
   */
  bg?: { note: string; at: string };
};

/** 일을 한 쪽: 세션, 그리고 그 세션의 서브에이전트면 그 id */
export type Doer = { session: string | null; agent?: string };

/** 사건이 속한 자리: 어느 노드의 몇 번째 회차인지. guess는 확실하지 않을 때 (같은 쪽이 노드 여러 개를 동시에 하고 있었다) */
export type Where = { node?: string; attempt?: number; guess?: boolean };

/** 기록 형식의 판. 형식이 바뀌면 올린다 */
export const SCHEMA = 3;

export type Plan = {
  work: string;
  schema?: number;
  /** 무슨 작업인지 한 줄 */
  title?: string;
  /** 사람이 정한 제목이면 human (muwi title). AI가 계획을 다시 내도 이 제목을 덮지 않는다 */
  titleBy?: 'human';
  /** 사람이 시킨 말 그대로 */
  request?: string;
  /** 작업을 시작한 폴더 */
  cwd?: string;
  createdAt: string;
  updatedAt: string;
  nodes: PlanNode[];
};

/** 노드에서 계획에 해당하는 부분 (상태와 메모는 뺀다) */
export type NodeShape = { id: string; title: string; after: string[]; run?: RunBy; show?: ShowIn };
/** 바뀐 노드의 바뀐 필드만, 바뀌기 전과 뒤. 없어진 값(run, show)은 null */
export type ShapeFields = { title?: string; after?: string[]; run?: RunBy | null; show?: ShowIn | null };
export type NodeEdit = { id: string; before: ShapeFields; after: ShapeFields };

export type EventBody =
  /**
   * added·removed·changed: 생긴·빠진·바뀐 노드의 id. 첫 계획(first)은 모든 노드가 added다.
   * shapes: 생긴 노드의 모양. edits: 바뀐 노드의 바뀐 필드 (전과 뒤).
   * gone: 빠진 노드가 어떤 노드였는지 (빠진 뒤에도 기록에서 찾아볼 수 있게)
   */
  | {
    type: 'plan'; by: 'ai' | 'human'; why?: string; first?: boolean; added: string[]; removed: string[]; changed: string[];
    /** 서브에이전트가 적은 계획 (맡긴 세션을 그 작업에 붙이지 않았다). 훅이 알려 줬으면 그 서브에이전트의 id, --sub로 밝혔으면 true */
    sub?: true | string;
    shapes?: NodeShape[]; edits?: NodeEdit[]; gone?: (NodeShape & { status: NodeStatus })[];
  }
  /**
   * attempt: 몇 번째 회차의 일인지. agent: 서브에이전트가 한 것이면 그 id.
   * seen: (시작할 때) 이 세션을 훅이 보고 있었는지. false면 이 회차에서 읽은 skill은 관찰하지 못한 것이다
   */
  /** model: 그 노드를 시작할 때 그 세션이 쓰던 모델 (도구의 훅이 알려 줄 때). why: 계획과 다르게 진행한 판단의 근거 (muwi node --why) */
  | { type: 'node'; node: string; status: NodeStatus; note?: string; attempt?: number; agent?: string; maybe?: string[]; maybeSession?: boolean; declared?: boolean; seen?: boolean; model?: string; why?: string }
  /** 하는 중인 노드가 백그라운드에서 도는 일을 기다린다 (muwi node <id> bg). note: 무엇을 기다리는지 */
  | { type: 'bg'; node: string; note: string; attempt?: number }
  /** agent: 서브에이전트가 읽었으면 그 id. node·attempt: 읽을 때 하고 있던 노드 (없으면 어느 노드도 하고 있지 않았다) */
  | ({ type: 'skill'; skill: string; via: 'tool' | 'file'; carried?: boolean; agent?: string } & Where)
  /** 서브에이전트가 시작하고 끝난 것. 훅이 적는다. node·attempt: 뜰 때 그 세션이 하고 있던 노드 (그 노드를 도운 것으로 본다) */
  | ({ type: 'agent'; agent: string; what: 'start' | 'stop'; kind?: string; late?: boolean } & Where)
  /**
   * 노드를 맡길 새 세션을 띄웠다 (muwi run). id: 이번에 띄운 것의 이름표 (뜬 세션이 환경 변수로 받는다).
   * terminal: 터미널 연결이 알려 준 주소, from: 띄운 쪽의 터미널 (맡은 세션이 muwi tell로 알릴 곳), task: 그 세션에 맡긴 말
   */
  | { type: 'spawn'; id: string; node: string; terminal: string; from?: string; name?: string; show?: ShowIn; task?: string; /** 새 세션을 띄운 폴더 */ cwd?: string; /** 띄우는 명령에 준 모델 */ model?: string }
  /** muwi run으로 뜬 세션이 맡은 노드에 붙었다. spawn: 붙은 spawn의 id. 같은 터미널에서 나중에 시작한 다른 대화는 다시 붙이지 않는다 */
  | { type: 'join'; node: string; spawn: string; terminal?: string }
  /** 맡은 세션이 맡긴 쪽에 알렸다 (muwi tell) */
  | { type: 'tell'; node?: string; text: string; to?: string; sent: boolean }
  | { type: 'flag'; node?: string; text: string }
  /** 대화가 요약됐다(compact). 세션이 다른 작업으로 옮겨 붙었다(left, to: 옮겨 간 작업). left는 떠난 작업에 적는다 */
  | { type: 'session'; what: 'compact' }
  | { type: 'session'; what: 'left'; to: string }
  /** 사람이 끝난 작업을 봤다 (그래프 칸이 사람이 고른 그 작업을 보여 줄 때 적는다). 끝난 뒤 처음 볼 때만 적는다 */
  | { type: 'viewed' }
  /** 사람이 끝났거나 멈춘 작업을 목록에서 치웠다(archive), 다시 꺼냈다(unarchive). 기록은 그대로 둔다 */
  | { type: 'archive' }
  | { type: 'unarchive' };

export type Event = EventBody & { at: string; session: string | null };

/** 테스트에서 시각을 고정할 수 있게 한 곳에서만 지금 시각을 읽는다 */
export const clock = { now: (): Date => new Date() };
export const nowIso = () => clock.now().toISOString();

export function runsDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.MUWI_DIR || path.join(os.homedir(), '.muwi');
}

const WORK_NAME = /^[A-Za-z0-9가-힣][A-Za-z0-9가-힣._-]*$/;

export function checkWorkName(name: string): string | null {
  if (!WORK_NAME.test(name)) return `작업 이름에는 글자, 숫자, . _ -만 써요: ${name}`;
  if (name.length > 80) return '작업 이름이 너무 길어요 (80자까지)';
  return null;
}

export const workDir = (dir: string, work: string) => path.join(dir, work);
const planFile = (dir: string, work: string) => path.join(workDir(dir, work), 'plan.json');
const eventsFile = (dir: string, work: string) => path.join(workDir(dir, work), 'events.jsonl');

const statOf = (p: string): fs.Stats | null => {
  try {
    return fs.statSync(p);
  } catch {
    return null;
  }
};
/** 같은 폴더인가 (지우고 같은 이름으로 새로 만든 폴더는 다르다) */
const sameDir = (a: fs.Stats | null, b: fs.Stats) => Boolean(a && a.ino === b.ino && a.birthtimeMs === b.birthtimeMs);

/**
 * 잠금을 쥔 프로세스를 적는 파일: 잠금 폴더 옆의 <잠금>.pid에 "번호 잠금 폴더의 ino 만든 시각"을 적는다.
 * 폴더 안에 두지 않는다: 옛 판(0.18.0 이하)은 오래된 잠금을 빈 폴더로 보고 rmdir로 넘겨받는데, 안에 파일이 있으면 넘겨받지 못하고 돈다
 */
const pidFile = (lock: string) => `${lock}.pid`;

/** 잠금을 쥔 프로세스. 적혀 있지 않거나(막 잡았다, 옛 판이 잡았다) 지금 잠금 폴더의 것이 아니면(앞서 쥔 쪽이 남긴 것) null */
function lockHolder(lock: string, now: fs.Stats): number | null {
  try {
    const [pid, ino, born] = fs.readFileSync(pidFile(lock), 'utf8').trim().split(' ').map(Number);
    // ino만으로는 모자란다: 지우고 새로 만든 폴더가 같은 ino를 받을 수 있다 (Linux ext4). 만든 시각도 같아야 지금 잠금의 번호다
    return Number.isInteger(pid) && pid > 0 && ino === now.ino && born === now.birthtimeMs ? pid : null;
  } catch {
    return null;
  }
}

/**
 * 죽었거나 오래된 잠금(seen)을 지운다. 넘겨받기도 잠근다(<잠금>.take): 기다리던 쪽 여럿이 같은 죽은 잠금을 보고 동시에 넘겨받으면,
 * 늦은 쪽이 먼저 넘겨받은 쪽의 새 잠금을 지워 둘이 함께 쓰게 된다. 그래서 넘겨받기를 잡은 뒤 잠금이 아직 그 잠금인지(폴더, 시각, 쥔 쪽) 다시 보고 지운다.
 * 지웠으면(또는 이미 없으면) true. 다른 쪽이 넘겨받는 중이면 false (조금 기다렸다 다시 본다)
 */
const WIN_TRANSIENT = new Set(['EPERM', 'EACCES', 'EBUSY']);
const winTransient = (e: unknown) => process.platform === 'win32' && WIN_TRANSIENT.has((e as NodeJS.ErrnoException)?.code ?? '');
const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function takeOver(lock: string, seen: fs.Stats, holder: number | null): boolean {
  const guard = `${lock}.take`;
  try {
    fs.mkdirSync(guard);
  } catch {
    // 넘겨받다가 죽은 쪽이 남긴 것: 넘겨받기는 몇 ms면 끝나므로 2초 넘은 것은 치운다
    try {
      if (Date.now() - fs.statSync(guard).mtimeMs > 2000) fs.rmdirSync(guard);
    } catch {
      // 그사이 치워졌다
    }
    return false;
  }
  try {
    const now = statOf(lock);
    if (!now) return true;
    if (!sameDir(now, seen) || now.mtimeMs !== seen.mtimeMs || lockHolder(lock, now) !== holder) return false;
    // 쥔 쪽의 번호를 먼저 지운다: 새로 잡은 쪽의 폴더가 같은 ino를 받아도 옛 번호를 그 쪽의 것으로 읽지 않게
    try {
      fs.rmSync(pidFile(lock), { force: true });
      fs.rmSync(lock, { recursive: true, force: true });
    } catch {
      return false;
    }
    return true;
  } finally {
    try {
      fs.rmdirSync(guard);
    } catch {
      // 다른 쪽이 오래된 것으로 보고 치웠다
    }
  }
}

/** 그 프로세스가 살아 있나 (권한이 없어 신호를 못 보내도 살아 있다) */
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * 같은 작업을 여러 세션이 동시에 고쳐도 계획 파일이 깨지지 않게 잠근다.
 * name: 잠금 폴더의 이름 (한 폴더 안의 파일마다 따로 잠글 때). orRun: 기다려도 잡지 못하면 잠그지 않고 실행한다 (훅이 실패하는 것보다 낫다).
 * wait: 얼마나 기다리는가. stale: 이보다 오래된 잠금은 죽은 프로세스가 남긴 것으로 보고 넘겨받는다 (잠그고 하는 일이 짧은 곳은 줄인다).
 * 쥔 프로세스(잠금 옆에 적은 번호)가 죽었으면 바로 넘겨받는다
 */
/** 이 프로세스가 기다리다 잠그지 않고 넘어간 잠금 (그 잠금 폴더의 ino·만든 시각). 같은 잠금이 그대로 있으면 다시 기다리지 않는다 */
const waitedOut = new Map<string, string>();

export function withLock<T>(folder: string, fn: () => T, o: { name?: string; orRun?: boolean; wait?: number; stale?: number } = {}): T {
  fs.mkdirSync(folder, { recursive: true });
  const lock = path.join(folder, o.name ?? '.lock');
  const deadline = Date.now() + (o.wait ?? 5000);
  /** 잡은 잠금 폴더 (풀 때 그대로 내 것인지 본다) */
  let mine: fs.Stats | null = null;
  let held = false;
  for (;;) {
    try {
      fs.mkdirSync(lock);
      held = true;
      mine = statOf(lock);
      // 쥔 프로세스를 적는다: 그 프로세스가 죽었으면(훅이 시간 제한에 잘렸다) 기다리지 않고 넘겨받는다
      try {
        if (mine) fs.writeFileSync(pidFile(lock), `${process.pid} ${mine.ino} ${mine.birthtimeMs}\n`);
      } catch {
        // 적지 못해도 잠금은 잡았다 (오래되면 넘겨받는다)
      }
      break;
    } catch (e: any) {
      // 기다리는 사이에 작업 폴더가 없어졌다 (지웠거나, 계획 없는 빈 폴더를 다른 명령이 치웠다): 다시 만들고 잡는다
      if (e.code === 'ENOENT') {
        fs.mkdirSync(folder, { recursive: true });
        continue;
      }
      // On Windows, creating a directory right after another process removes it can transiently fail with EPERM/EACCES/EBUSY
      if (winTransient(e)) {
        if (Date.now() > deadline) {
          if (o.orRun) break;
          throw e;
        }
        pause(25);
        continue;
      }
      if (e.code !== 'EEXIST') throw e;
      // 쥔 프로세스가 죽었거나, 오래된 잠금(기본 10초. 쥔 번호를 다른 프로세스가 다시 받았을 수 있다)이면 넘겨받는다 (takeOver: 넘겨받기가 겹치지 않게).
      // 쥔 쪽이 느려서(stale보다 오래 쥐었다) 넘겨받으면 둘이 함께 쓸 수 있다. 그래서 stale은 잠그고 하는 일보다 넉넉히 준다
      const seen = statOf(lock);
      if (!seen) continue;
      const holder = lockHolder(lock, seen);
      const dead = holder !== null && holder !== process.pid && !pidAlive(holder);
      if ((dead || Date.now() - seen.mtimeMs > (o.stale ?? 10_000)) && takeOver(lock, seen, holder)) continue;
      // 쥔 번호를 적기 전에 죽은 쪽이 남긴 잠금은 오래될 때까지 넘겨받지 못한다: 한 번 기다려 넘어갔으면 같은 잠금은 다시 기다리지 않는다
      // (차례 끝처럼 세션 파일을 여러 번 고치는 훅이 고칠 때마다 기다리지 않게)
      const id = `${seen.ino}:${seen.birthtimeMs}`;
      if (Date.now() > deadline || (o.orRun && waitedOut.get(lock) === id)) {
        if (o.orRun) {
          waitedOut.set(lock, id);
          break;
        }
        throw new Error('다른 muwi 명령이 같은 작업을 쓰고 있어요. 잠시 뒤 다시 실행하세요.');
      }
      pause(25);
    }
  }
  try {
    return fn();
  } finally {
    // 내 잠금일 때만 푼다. 오래 쥐고 있는 사이에 다른 쪽이 넘겨받아 새로 잡았으면 그 잠금은 그대로 둔다
    try {
      if (held && (!mine || sameDir(statOf(lock), mine))) {
        // 번호를 먼저 지운다 (폴더를 먼저 지우면 그사이 새로 잡은 쪽의 번호를 지울 수 있다)
        if (mine && lockHolder(lock, mine) === process.pid) fs.rmSync(pidFile(lock), { force: true });
        fs.rmdirSync(lock);
      }
    } catch {
      // 이미 지워졌으면 그대로 둔다 (작업을 지우면 잠금도 같이 휴지통으로 간다)
    }
    // 계획이 없는 작업(지웠거나 없는 이름)에 적으려다 실패했으면 빈 폴더를 남기지 않는다.
    // 남기면 지운 작업을 되살릴 때 같은 이름의 폴더로 보인다. 비어 있지 않으면 지워지지 않는다
    try {
      fs.rmdirSync(folder);
    } catch {
      // 비어 있지 않다 (계획이 있는 작업)
    }
  }
}

/** 임시 파일에 쓰고 이름을 바꿔, 읽는 쪽이 반쯤 쓴 파일을 보지 않게 한다 */
export function writeJson(file: string, value: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n');
  for (let i = 0; ; i++) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (e) {
      if (!winTransient(e) || i >= 9) {
        fs.rmSync(tmp, { force: true });
        throw e;
      }
      pause(25);
    }
  }
}

export function readJson<T>(file: string): T | null {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e: any) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`JSON이 아니에요: ${file}`);
  }
}

export const readPlan = (dir: string, work: string) => readJson<Plan>(planFile(dir, work));

export function writePlan(dir: string, plan: Plan) {
  writeJson(planFile(dir, plan.work), plan);
  // 처음 계획을 적을 때 "새 결과"를 셀 시작 시각도 적어 둔다 (그 뒤에 끝난 작업이 처음부터 새 결과로 보이게)
  resultsSince(dir);
}

export function appendEvent(dir: string, work: string, body: EventBody, session: string | null, at: string = nowIso()) {
  fs.mkdirSync(workDir(dir, work), { recursive: true });
  const ev = { at, session, ...body } as Event;
  fs.appendFileSync(eventsFile(dir, work), JSON.stringify(ev) + '\n');
  return ev;
}

/** 사건 기록 전체를 일어난 순서로. 깨진 줄은 건너뛴다 (기록이 한 줄 깨졌다고 화면이 멈추면 안 된다) */
export function readEvents(dir: string, work: string): Event[] {
  let text: string;
  try {
    text = fs.readFileSync(eventsFile(dir, work), 'utf8');
  } catch (e: any) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
  const out: { ev: Event; i: number }[] = [];
  text.split('\n').forEach((line, i) => {
    if (!line.trim()) return;
    try {
      const ev = JSON.parse(line) as Event;
      if (ev && typeof ev.at === 'string' && typeof ev.type === 'string') out.push({ ev, i });
    } catch {
      // 깨진 줄
    }
  });
  // 앞 세션에서 읽은 skill은 나중에 옮겨 적으므로(carried) 시각으로 다시 줄 세운다
  out.sort((a, b) => (a.ev.at < b.ev.at ? -1 : a.ev.at > b.ev.at ? 1 : a.i - b.i));
  return out.map(o => o.ev);
}

/**
 * 이 시각 뒤에 끝난 작업만 "새 결과"(끝났는데 사람이 아직 안 봄)로 센다. 처음 셀 때 그 시각을 적어 둔다.
 * 이 기능이 생기기 전에 끝난 작업이 한꺼번에 새 결과로 뜨지 않게 하려는 것이다. 기록 폴더가 없으면 적지 않는다
 */
const sinceFile = (dir: string) => path.join(dir, '.results-since');
export function resultsSince(dir: string): string {
  try {
    const at = fs.readFileSync(sinceFile(dir), 'utf8').trim();
    if (!Number.isNaN(Date.parse(at))) return at;
  } catch {
    // 아직 적지 않았다
  }
  const at = nowIso();
  if (fs.existsSync(dir)) fs.writeFileSync(sinceFile(dir), at + '\n');
  return at;
}

/** 계획이 있는 작업 이름들 */
export function listWorks(dir: string): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e: any) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
  return entries
    .filter(e => e.isDirectory() && !e.name.startsWith('.') && fs.existsSync(planFile(dir, e.name)))
    .map(e => e.name);
}

/** 켜고 끄는 것 (muwi config). 이름과 기본값은 화면이 정한다 (화면 규격의 config) */
export type Config = Record<string, boolean>;
const configFile = (dir: string) => path.join(dir, 'config.json');

/** defaults에 있는 이름만 읽는다. 0.6.0에서 뺀 nudge, guard 같은 옛 값은 읽지 않는다 */
export function readConfig(dir: string, defaults: Config = {}): Config {
  let saved: Record<string, unknown> = {};
  try {
    saved = readJson<Record<string, unknown>>(configFile(dir)) ?? {};
  } catch {
    // 깨진 파일: 기본값
  }
  return Object.fromEntries(Object.entries(defaults).map(([k, d]) => [k, typeof saved[k] === 'boolean' ? (saved[k] as boolean) : d]));
}

export function writeConfig(dir: string, config: Config) {
  writeJson(configFile(dir), config);
}
