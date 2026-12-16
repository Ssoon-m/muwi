// 봇: 이름과 맡은 일을 가진 오래 떠 있는 세션. 받은 요청을 새 세션에 넘기고, 넘긴 작업이 봇 아래에 모인다.
//   muwi bot new    봇 폴더를 만든다 (기록 폴더의 .bots/<이름>). 맡은 일은 그 폴더의 AGENTS.md에 사람이 적는다
//   muwi bot list   봇들과 넘긴 작업 수
//   muwi bot start  봇 폴더에서 봇 세션을 띄운다
//   muwi bot hand   봇이 받은 요청을 새 세션에 넘긴다. 넘긴 작업은 봇의 장부(handed.jsonl)에 남고, 보기는 그 작업을 봇 아래에 묶는다
// 무엇을 어디로 넘길지는 봇(AI)과 사람이 적은 AGENTS.md가 정한다. muwi는 띄우고 적기만 한다.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { programFor } from './delegate.ts';
import { Fail, out, str, type Args } from './kit.ts';
import { terminals, type Spot } from './plugins.ts';
import { sessionKey } from './session.ts';
import { SHOW_IN, checkWorkName, listWorks, nowIso, readJson, writeJson, type ShowIn } from './store.ts';
import { launchCommand, toolById } from './connectors/tools.ts';
import { readSession } from './session.ts';

/** 봇 세션이 띄워질 때 받는 환경 변수 (그 세션에서 muwi bot hand를 부르면 어느 봇인지 안다) */
export const BOT_ENV = 'MUWI_BOT';

const BOT_NAME = /^[a-z][a-z0-9_-]{0,31}$/;

export type Bot = { name: string; createdAt: string; about?: string; terminal?: string; startedAt?: string; agent?: string };
export type Handed = { at: string; work: string; task: string; terminal: string; cwd: string; session: string | null };

export const botsDir = (dir: string) => path.join(dir, '.bots');
export const botDir = (dir: string, name: string) => path.join(botsDir(dir), name);
const botFile = (dir: string, name: string) => path.join(botDir(dir, name), 'bot.json');
const ledgerFile = (dir: string, name: string) => path.join(botDir(dir, name), 'handed.jsonl');

export function readBot(dir: string, name: string): Bot | null {
  return readJson<Bot>(botFile(dir, name));
}

export function listBots(dir: string): Bot[] {
  let names: string[];
  try {
    names = fs.readdirSync(botsDir(dir), { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name);
  } catch (e: any) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
  return names.map(n => readBot(dir, n)).filter((b): b is Bot => Boolean(b)).sort((a, b) => a.name.localeCompare(b.name));
}

export function readHanded(dir: string, name: string): Handed[] {
  let text: string;
  try {
    text = fs.readFileSync(ledgerFile(dir, name), 'utf8');
  } catch (e: any) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
  const rows: Handed[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line);
      if (r && typeof r.work === 'string') rows.push(r);
    } catch {
      // 깨진 줄은 건너뛴다
    }
  }
  return rows;
}

/** 작업마다 그 작업을 넘긴 봇. 같은 작업을 여러 봇이 넘겼으면 가장 나중에 넘긴 봇 */
export function botOfWorks(dir: string): Map<string, string> {
  const latest = new Map<string, { bot: string; at: string }>();
  for (const b of listBots(dir)) {
    for (const h of readHanded(dir, b.name)) {
      const was = latest.get(h.work);
      if (!was || was.at <= h.at) latest.set(h.work, { bot: b.name, at: h.at });
    }
  }
  return new Map([...latest].map(([work, v]) => [work, v.bot]));
}

/** 넘겼는데 아직 계획이 없는 작업을 "뜨는 중"으로 보여 주는 기간. 그 뒤로는 새 세션이 계획을 적지 않은 것으로 보고 그리지 않는다 */
export const STARTING_HOURS = 24;

/**
 * muwi board에 더할 봇 목록: 이름, 맡은 일 한 줄, 봇 세션의 터미널, 넘긴 작업들 (가장 나중에 넘긴 것부터),
 * 넘겼는데 새 세션이 아직 계획을 적지 않은 작업들 (starting. 넘긴 때, 맡긴 말, 띄운 터미널)
 */
export function boardBots(dir: string, owner: Map<string, string>, now: number = Date.now()) {
  const planned = new Set(listWorks(dir));
  return listBots(dir).map(b => {
    const rows = readHanded(dir, b.name).reverse().filter(h => owner.get(h.work) === b.name);
    const works = [...new Set(rows.map(h => h.work))];
    const seen = new Set<string>();
    const starting = rows
      .filter(h => !planned.has(h.work) && now - Date.parse(h.at) < STARTING_HOURS * 3_600_000 && !seen.has(h.work) && seen.add(h.work))
      .map(h => ({ work: h.work, at: h.at, task: h.task.slice(0, 200), terminal: h.terminal }));
    return { name: b.name, ...(b.about ? { about: b.about } : {}), ...(b.terminal ? { terminal: b.terminal } : {}), works, ...(starting.length ? { starting } : {}) };
  });
}

function needName(name: string | undefined, usage: string): string {
  if (!name) throw new Fail(usage);
  if (!BOT_NAME.test(name)) throw new Fail(`봇 이름은 영문 소문자로 시작하고 소문자, 숫자, - _ 로 32자까지예요: ${name}`);
  return name;
}

function needBot(dir: string, name: string): Bot {
  const b = readBot(dir, name);
  if (!b) {
    const have = listBots(dir).map(x => x.name);
    throw new Fail(`없는 봇이에요: ${name}. ${have.length ? `있는 봇: ${have.join(', ')}` : '봇은 muwi bot new <이름>으로 만들어요.'}`);
  }
  return b;
}

/** 봇 폴더의 AGENTS.md (맡은 일). 사람이 고쳐 쓴다 */
function guideText(name: string, about?: string) {
  return `# ${name}

${about?.trim() || '이 봇이 맡은 일을 적으세요.'}

## 나누는 기준

어떤 요청을 어디로, 어떤 작업 이름으로 넘길지 여기에 적으세요.

## 넘기는 방법 (muwi)

받은 요청을 새 세션에 넘길 때는 이렇게 적는다.

\`\`\`sh
muwi bot hand <작업 이름> "<맡길 일>" [--cwd <폴더>] [--show pane|tab] [--agent "<도구나 명령>"]
\`\`\`

넘긴 작업은 muwi 작업 목록에서 이 봇 아래에 모인다. 진행은 \`muwi status\`, \`muwi show <작업>\`으로 본다.
`;
}

function cmdNew(a: Args, dir: string) {
  const name = needName(a.pos[1], '사용법: muwi bot new <이름> [--about "<맡은 일 한 줄>"]');
  if (readBot(dir, name)) throw new Fail(`이미 있는 봇이에요: ${name} (${botDir(dir, name)})`);
  const about = str(a, 'about')?.trim();
  const folder = botDir(dir, name);
  fs.mkdirSync(folder, { recursive: true });
  writeJson(botFile(dir, name), { name, createdAt: nowIso(), ...(about ? { about } : {}) } satisfies Bot);
  // AI 도구마다 폴더에서 읽는 지침 파일이 다르다. 맡은 일은 AGENTS.md 하나에 두고 CLAUDE.md는 그 파일을 가리킨다
  const guide = path.join(folder, 'AGENTS.md');
  if (!fs.existsSync(guide)) fs.writeFileSync(guide, guideText(name, about));
  // 다른 이름의 지침 파일을 읽는 도구는 그 파일에서 AGENTS.md를 가져오게 한다 (Codex 등은 AGENTS.md를 바로 읽는다)
  for (const file of POINTERS) {
    const at = path.join(folder, file);
    if (!fs.existsSync(at)) fs.writeFileSync(at, '@AGENTS.md\n');
  }
  out(`봇을 만들었어요: ${name} (${folder})`);
  out(`맡은 일과 나누는 기준은 ${guide}에 적어요. 띄우려면 muwi bot start ${name}`);
}

function cmdList(dir: string) {
  const bots = listBots(dir);
  if (!bots.length) return out('봇이 없어요. muwi bot new <이름>으로 만들어요.');
  const owner = botOfWorks(dir);
  for (const b of boardBots(dir, owner)) {
    out(`${b.name}${b.about ? `  ${b.about}` : ''}  (넘긴 작업 ${b.works.length}개${b.terminal ? ` · 터미널 ${b.terminal}` : ''})`);
  }
}

/** AGENTS.md를 가져오게 할 지침 파일들: Claude Code, Gemini CLI, Qwen Code (모두 @파일로 가져온다) */
const POINTERS = ['CLAUDE.md', 'GEMINI.md', 'QWEN.md'];

const SPOT: Record<ShowIn, Spot> = { pane: 'beside', tab: 'tab' };

function showOf(a: Args, fallback?: ShowIn): ShowIn | undefined {
  const show = (str(a, 'show') ?? fallback) as ShowIn | undefined;
  if (show !== undefined && !SHOW_IN.includes(show)) throw new Fail(`--show는 ${SHOW_IN.join(' 또는 ')}이에요`);
  return show;
}

/** 첫 말 없이 띄울 명령. --agent로 도구 이름을 주면 그 도구, 명령을 주면 그 명령, 없으면 이 세션의 도구 */
function bareProgram(a: Args, dir: string, remembered?: string): string[] {
  const asked = (str(a, 'agent') ?? remembered)?.trim();
  const other = toolById(asked);
  if (asked && !other) return asked.split(/\s+/).filter(Boolean);
  const me = sessionKey();
  const template = other ? other.launch : launchCommand(me ? readSession(dir, me)?.tool : undefined);
  const argv: string[] = [];
  for (const part of template) {
    if (part === '{prompt}') {
      // 첫 말을 받는 옵션(-i 같은 것)도 함께 뺀다
      if (argv.length > 1 && argv[argv.length - 1].startsWith('-')) argv.pop();
      continue;
    }
    argv.push(part);
  }
  return argv;
}

function launch(o: { cwd: string; name: string; argv: string[]; env: Record<string, string>; show?: ShowIn }) {
  const t = terminals();
  if (!t.launch) throw new Fail(`새 세션을 띄우려면 터미널 연결이 필요해요 (${t.name}). 쓰는 멀티플렉서에 맞는 muwi 패키지로 muwi setup을 하면 생겨요.`);
  const near = t.place(process.env)?.terminal ?? null;
  const spot = o.show ? SPOT[o.show] : undefined;
  let started: ReturnType<NonNullable<typeof t.launch>>;
  try {
    started = t.launch({ cwd: o.cwd, name: o.name, argv: o.argv, env: o.env, ...(spot ? { spot, near } : {}) }, process.env);
  } catch (e: any) {
    throw new Fail(`새 세션을 띄우지 못했어요: ${String(e?.message ?? e).trim()}`);
  }
  let placed = '';
  if (o.show && started.placed) placed = o.show;
  else if (o.show && t.arrange) {
    const r = t.arrange(started.terminal, spot!, near, process.env);
    placed = r.ok ? o.show : `${o.show}에 놓지 못했어요 (${(r.error ?? '').split('\n')[0]})`;
  }
  return { ...started, placed };
}

function cmdStart(a: Args, dir: string) {
  const name = needName(a.pos[1], '사용법: muwi bot start <이름> [--show pane|tab] [--agent "<도구나 명령>"]');
  const bot = needBot(dir, name);
  if (liveTerminal(bot)) throw new Fail(`봇 ${name}은 이미 떠 있어요 (터미널 ${bot.terminal}).`);
  // --agent를 주면 기억해 두고, 다음에 띄울 때(그래프 칸의 Start도) 그 도구로 띄운다
  const agent = str(a, 'agent')?.trim() || bot.agent;
  const argv = bareProgram(a, dir, bot.agent);
  if (a.flags.inline) {
    // 이 터미널에서 바로 봇 세션을 돌린다 (그래프 칸의 Start가 새 탭에서 부른다)
    const here = terminals().place(process.env)?.terminal;
    writeJson(botFile(dir, name), { ...bot, ...(agent ? { agent } : {}), ...(here ? { terminal: here } : {}), startedAt: nowIso() } satisfies Bot);
    const r = spawnSync(argv[0], argv.slice(1), { cwd: botDir(dir, name), env: { ...process.env, [BOT_ENV]: name }, stdio: 'inherit' });
    if (r.error) throw new Fail(`봇 세션을 띄우지 못했어요: ${r.error.message}`);
    process.exitCode = r.status ?? 0;
    return;
  }
  // 기본은 놓지 않고 뒤에서 돌린다 (보기가 그 위에 띄워 대화한다). --show로 탭이나 옆 칸에 놓을 수 있다
  const show = showOf(a);
  const r = launch({ cwd: botDir(dir, name), name, argv, env: { [BOT_ENV]: name }, show });
  writeJson(botFile(dir, name), { ...bot, ...(agent ? { agent } : {}), terminal: r.terminal, startedAt: nowIso() } satisfies Bot);
  out(`봇을 띄웠어요: ${name} (${r.terminal})${r.placed ? ` · ${r.placed}` : ''}`);
}

/** 봇 세션이 떠 있는 터미널. 터미널은 살아 있는데 에이전트가 끝나 셸만 남았으면 떠 있지 않은 것이다 */
function liveTerminal(bot: Bot): string | null {
  if (!bot.terminal) return null;
  const live = terminals().list?.(process.env);
  return live?.some(x => x.terminal === bot.terminal && x.agent !== 'none') ? bot.terminal : null;
}

/**
 * 봇에게 말한다. 봇 세션이 떠 있으면 그 터미널에 보내고, 꺼져 있으면 그 말을 첫 말로 봇 세션을 띄운다 (새 tab).
 * 그래프 칸의 봇 입력칸이 부른다
 */
function cmdAsk(a: Args, dir: string) {
  const usage = '사용법: muwi bot ask <이름> "<말>"';
  const name = needName(a.pos[1], usage);
  const text = a.pos.slice(2).join(' ').trim();
  if (!text) throw new Fail(usage);
  const bot = needBot(dir, name);
  const t = terminals();
  const at = liveTerminal(bot);
  if (at && t.send?.(at, text, process.env)) {
    out(`${name} 봇에게 보냈어요 (${at})`);
    return;
  }
  const p = programFor({ ...a, flags: bot.agent ? { agent: bot.agent } : {} }, dir, text);
  const r = launch({ cwd: botDir(dir, name), name, argv: p.argv, env: { [BOT_ENV]: name } });
  writeJson(botFile(dir, name), { ...bot, terminal: r.terminal, startedAt: nowIso() } satisfies Bot);
  if (!p.inArgs && !(t.send?.(r.terminal, text, process.env) ?? false)) {
    out(`봇을 띄웠는데 말을 아직 보내지 못했어요: ${name} (${r.terminal}). 그 탭에서 다시 말해 주세요.`);
    return;
  }
  out(`${name} 봇을 띄우고 말했어요 (${r.terminal})`);
}

/** 넘기는 봇: --bot, 이 세션이 봇으로 떴으면 그 봇, 아니면 이 터미널에 띄운 봇. 모르면 실패한다 (다른 봇의 장부에 적지 않게) */
function whichBot(a: Args, dir: string): Bot {
  const asked = str(a, 'bot') ?? process.env[BOT_ENV];
  if (asked) return needBot(dir, needName(asked, ''));
  const here = terminals().place(process.env)?.terminal;
  const mine = here ? listBots(dir).filter(b => b.terminal === here) : [];
  if (mine.length === 1) return mine[0];
  throw new Fail('어느 봇이 넘기는지 알 수 없어요. 봇 세션(muwi bot start로 띄운 세션)에서 부르거나 --bot <이름>을 붙여요.');
}

function cmdHand(a: Args, dir: string) {
  const usage = '사용법: muwi bot hand <작업 이름> "<맡길 일>" [--cwd <폴더>] [--show pane|tab] [--name <터미널 이름>] [--agent "<도구나 명령>"] [--bot <이름>]';
  const [, work, task] = a.pos;
  if (!work || !task?.trim()) throw new Fail(usage);
  const bad = checkWorkName(work);
  if (bad) throw new Fail(bad);
  const bot = whichBot(a, dir);
  const show = showOf(a);
  const cwd = path.resolve(str(a, 'cwd') ?? process.cwd());
  if (!fs.existsSync(cwd)) throw new Fail(`없는 폴더예요: ${cwd}`);
  // 봇 세션은 봇 폴더에서 돈다. --cwd를 빼면 새 세션이 기록 폴더 안에서 뜬다
  const inside = fs.existsSync(botsDir(dir)) ? path.relative(fs.realpathSync(botsDir(dir)), fs.realpathSync(cwd)) : '..';
  if (inside === '' || (!inside.startsWith('..') && !path.isAbsolute(inside))) {
    throw new Fail(`새 세션이 일할 폴더를 --cwd <폴더>로 주세요 (지금 폴더는 봇 폴더예요: ${cwd})`);
  }
  const brief = `${task.trim()}\n\n(muwi) ${bot.name} 봇이 넘긴 일이에요. 이 일의 작업 이름은 ${work}예요. 계획은 muwi plan --work ${work}로 적어요.`;
  const program = programFor(a, dir, brief);
  const r = launch({ cwd, name: str(a, 'name') ?? work, argv: program.argv, env: {}, show });
  // 첫 말을 명령으로 받지 못하는 도구는 뜬 뒤에 말로 보낸다 (셸에 명령을 쳐 넣었으면 아직 보내지 않는다)
  let sent = r.delivered !== false;
  if (!program.inArgs) sent = r.running === false ? false : (terminals().send?.(r.terminal, brief, process.env) ?? false);
  fs.mkdirSync(botDir(dir, bot.name), { recursive: true });
  const row: Handed = { at: nowIso(), work, task: task.trim().slice(0, 2000), terminal: r.terminal, cwd, session: sessionKey() };
  fs.appendFileSync(ledgerFile(dir, bot.name), JSON.stringify(row) + '\n');
  out(`넘겼어요: ${work} → ${r.name ?? work} (${r.terminal})${r.placed ? ` · ${r.placed}` : ''}`);
  // 놓지 않은 세션은 탭에 없다. 어디서 보는지 사람에게 알려 주게 한다
  if (!r.placed) out('탭에 놓지 않고 뒤에서 돌아요. 작업 목록에서 이 봇 아래의 그 작업 줄을 누르면 세션이 열려요.');
  if (!sent) {
    out(`맡길 일이 아직 전달되지 않았어요. 그 터미널(${r.terminal})에 폴더 신뢰 확인 같은 것이 떠 있을 수 있어요. 사람에게 풀어 달라고 한 뒤 아래 말을 그 세션에 붙여 넣어 달라고 해요.`);
    out(brief);
  }
  out(`진행은 muwi show ${work}로 봐요 (새 세션이 계획을 적은 뒤부터).`);
}

/** 하위 명령마다 받는 옵션 (cli.ts의 FLAGS는 bot 전체가 받는 옵션이다) */
const SUB_FLAGS: Record<string, string[]> = { new: ['about'], list: [], ask: [], start: ['show', 'agent', 'inline'], hand: ['cwd', 'show', 'name', 'agent', 'bot'] };

export function cmdBot(a: Args, dir: string) {
  const sub = a.pos[0];
  const allowed = sub ? SUB_FLAGS[sub] : undefined;
  if (allowed) {
    const extra = Object.keys(a.flags).filter(f => !allowed.includes(f));
    if (extra.length) throw new Fail(`muwi bot ${sub}는 --${extra[0]}를 받지 않아요. 받는 옵션: ${allowed.length ? allowed.map(f => `--${f}`).join(', ') : '없음'}`, 2);
  }
  switch (sub) {
    case 'new': return cmdNew(a, dir);
    case 'list': return cmdList(dir);
    case 'ask': return cmdAsk(a, dir);
    case 'start': return cmdStart(a, dir);
    case 'hand': return cmdHand(a, dir);
    default:
      throw new Fail('사용법: muwi bot new <이름> [--about "<맡은 일>"] | muwi bot list | muwi bot ask <이름> "<말>" | muwi bot start <이름> [--show pane|tab] [--agent …] | muwi bot hand <작업 이름> "<맡길 일>" [--cwd <폴더>] [--show pane|tab] [--bot <이름>]');
  }
}
