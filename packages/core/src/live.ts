// 노드를 하던 세션이 아직 살아 있는지, 살아 있으면 지금 무얼 하는지.
// muwi는 AI가 적어 준 것만 안다. 세션을 닫아 버리면 "끝"을 적을 쪽이 없어서 노드가 계속 작업 중으로 남는다.
// 그래서 보여 줄 때 다음을 합쳐 판단한다. 상태를 바꾸지는 않는다. 일이 끝났는지는 알 수 없고, 하다가 멈췄다는 것만 보여 준다.
//   1. 훅: 세션이 끝났다(SessionEnd), 말을 끝내고 멈췄다(Stop), 사람이 말을 걸었다(UserPromptSubmit)
//   2. 에이전트 프로세스(proc.ts): 그 세션을 돌리던 프로세스가 없어졌으면 닫혔다(창을 닫음, 강제 종료).
//      같은 프로세스·같은 터미널에서 더 늦게 시작해 끝나지 않은 세션이 있으면 앞 세션은 닫혔다(/clear. 터미널 하나에는 대화가 하나만 뜬다.
//      한 프로세스가 여러 대화를 동시에 여는 도구(서버로 도는 것)는 터미널이 없어 이 규칙을 쓰지 않는다). 다른 프로세스의 세션(/fork로 만든 복사본,
//      백그라운드 세션, 셸에서 돌린 다른 대화)은 같은 터미널로 적혀 있어도 서로 닫지 않는다
//   3. 프로세스를 모르는 세션(Windows, 프로세스를 찾지 못한 도구, 이 판단이 생기기 전의 기록)은 터미널로 짐작한다:
//      같은 터미널을 지금 쓰는 세션이 따로 있으면 앞 세션은 닫힌 것이다 (/clear, 새로 띄움). 끝난 세션은 셈하지 않는다
//   4. 터미널 연결: 그 터미널이 아직 있는가, 에이전트가 돌고 있는가, 무얼 하는가. 무얼 하는지는 그 터미널을 지금 쓰는 세션에만 붙인다
// 판단할 수 없으면 닫혔다고 하지 않는다.
import fs from 'node:fs';
import path from 'node:path';
import { liveTerminals } from './plugins.ts';
import { procAlive, sameProc } from './proc.ts';
import { readJson } from './store.ts';
import type { Session } from './session.ts';

/** closed: 닫힌 세션과 그 세션을 마지막으로 본 시각(ms). status: 살아 있는 세션이 하는 일 (working, blocked, done, idle) */
export type SessionStates = { closed: Map<string, number>; status: Map<string, string> };

/** 모든 세션 파일 (같은 프로세스·터미널의 다른 세션을 찾는 데 쓴다) */
function allSessions(dir: string): Session[] {
  let names: string[];
  try {
    names = fs.readdirSync(path.join(dir, '.sessions'));
  } catch {
    return [];
  }
  return names.filter(n => n.endsWith('.json')).map(n => readJson<Session>(path.join(dir, '.sessions', n))).filter((s): s is Session => Boolean(s?.key));
}

/**
 * 프로세스로 본 세션: 닫혔으면 true, 살아 있으면 false, 프로세스를 모르면 undefined.
 * 닫힘: 그 프로세스가 없어졌다, 같은 프로세스·같은 터미널에서 더 늦게 시작해 끝나지 않은 세션이 있다(/clear)
 */
function procClosed(s: Session, all: Session[]): boolean | undefined {
  if (!s.proc) return undefined;
  const alive = procAlive(s.proc);
  if (alive === undefined) return undefined;
  if (!alive) return true;
  return Boolean(s.terminal) && all.some(o => o.key !== s.key && !o.endedAt && o.terminal === s.terminal && sameProc(o.proc, s.proc) && (o.startedAt ?? '') > (s.startedAt ?? ''));
}

/** 세션들이 지금 어떤가. keys: 알고 싶은 세션들 */
export function sessionStates(dir: string, keys: Iterable<string>, env: NodeJS.ProcessEnv = process.env): SessionStates {
  const closed = new Map<string, number>();
  const status = new Map<string, string>();
  const all = allSessions(dir);
  const byKey = new Map(all.map(s => [s.key, s]));
  const wanted = [...new Set(keys)].map(k => byKey.get(k)).filter((s): s is Session => Boolean(s));
  if (!wanted.length) return { closed, status };

  const latest = owners(all);
  // 터미널이 있는 세션이 있을 때만 터미널 연결에 묻는다
  const terms = wanted.map(s => s.terminal).filter((t): t is string => Boolean(t));
  const live = terms.length ? liveTerminals(env, terms) : null;

  for (const s of wanted) {
    const seen = Date.parse(s.seenAt ?? '') || 0;
    if (s.endedAt) {
      closed.set(s.key, Date.parse(s.endedAt) || seen);
      continue;
    }
    const byProc = procClosed(s, all);
    if (byProc) {
      closed.set(s.key, seen);
      continue;
    }
    const owner = s.terminal ? latest.get(s.terminal) : undefined;
    if (byProc === false) {
      // 프로세스가 살아 있다: 닫히지 않았다. 터미널 연결이 알려 주는 일은 그 터미널을 지금 쓰는 세션일 때만 그 세션의 것이다
      const t = owner?.key === s.key && live ? live.get(s.terminal!) : undefined;
      if (t?.agent && t.agent !== 'none') status.set(s.key, t.agent);
      else if (s.turn) status.set(s.key, s.turn);
      continue;
    }
    if (s.terminal) {
      if (owner && owner.key !== s.key) {
        closed.set(s.key, seen);
        continue;
      }
      // 그 터미널을 맡은 연결에 묻지 못했으면 모른다 (다른 멀티플렉서가 꺼져 있다)
      if (live?.knows(s.terminal)) {
        const t = live.get(s.terminal);
        if (!t || t.agent === 'none') {
          closed.set(s.key, seen);
          continue;
        }
        if (t.agent) {
          status.set(s.key, t.agent);
          continue;
        }
      }
    }
    // 터미널 연결이 모르면 훅이 알려 준 것을 쓴다
    if (s.turn) status.set(s.key, s.turn);
  }
  return { closed, status };
}

/**
 * 터미널마다 지금 그 터미널을 쓰는 세션. 끝났거나 프로세스로 닫힌 세션은 빼고, 가장 최근에 적은 세션이다 (같으면 늦게 시작한 쪽).
 * 시작한 때가 아니라 적은 때로 고른다: 같은 터미널로 적힌 다른 프로세스의 세션(/fork로 만든 복사본)은 그 터미널에서 일하지 않으니
 * 뒤에 시작했어도 적은 것이 없다. 앞 세션이 정말 사라졌으면(새로 띄움, /clear) 뒤 세션이 시작한 뒤로 앞 세션은 적을 수 없다
 */
function owners(all: Session[]): Map<string, Session> {
  const latest = new Map<string, Session>();
  const later = (a: Session, b: Session) => (a.seenAt ?? '') > (b.seenAt ?? '') || ((a.seenAt ?? '') === (b.seenAt ?? '') && (a.startedAt ?? '') > (b.startedAt ?? ''));
  for (const s of all) {
    if (!s.terminal || s.endedAt || procClosed(s, all)) continue;
    const prev = latest.get(s.terminal);
    if (!prev || later(s, prev)) latest.set(s.terminal, s);
  }
  return latest;
}

/** 그 터미널을 지금 쓰는 세션. 모르면 null */
export function ownerOfTerminal(dir: string, terminal: string): Session | null {
  return owners(allSessions(dir)).get(terminal) ?? null;
}

/** 터미널 → 그 터미널을 지금 쓰는 세션 이름 (보기가 터미널과 대화를 잇는 데 쓴다) */
export function terminalOwners(dir: string): Record<string, string> {
  return Object.fromEntries([...owners(allSessions(dir))].map(([t, s]) => [t, s.key]));
}
