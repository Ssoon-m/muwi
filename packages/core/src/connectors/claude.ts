// Claude Code 커넥터: Claude Code의 훅 입력을 코어의 공통 사건으로 바꾸고, 코어의 답을 Claude Code가 알아듣는 형식으로 바꾼다.
// 코어(events.ts)는 Claude Code의 훅 이름·도구 이름을 모른다.
//   훅은 ~/.claude/settings.json에 다른 도구와 같은 입구(hooks/tool.sh claude)로 두 갈래로 건다:
//     record: SessionStart·SessionEnd, UserPromptSubmit·Stop(세션이 일하는지 기다리는지), SubagentStart/Stop, PostToolUse(Skill|Read|TaskStop)
//     command: PreToolUse(Bash)
//     after: 셸 명령이 끝났다 (그 명령이 쓰지 않은 시작을 버린다). PostToolUse·PostToolUseFailure·PermissionDenied(Bash): 끝났다, 실패했다, auto mode가 거절했다.
//       PostToolBatch: 한 묶음의 도구 호출이 다 끝났다 (사람이 거절했거나 다른 훅이 막은 명령은 이것만 온다). Interrupt: 사람이 세션의 차례를 끊었다
import fs from 'node:fs';
import path from 'node:path';
import { skillFromPath, type Happened, type Reply } from '../events.ts';
import { sessionKey } from '../session.ts';
import { addHooks, installEntries, toolCommand, uninstallEntries, type HookEntry, type Settings } from './settings-hooks.ts';
import type { Adapter, HookMode, HookResult } from './types.ts';

/** 거는 훅들 */
function entries(hookCommand: string): HookEntry[] {
  // 훅이 실패해도(Windows에서 Git Bash가 없어 sh를 못 찾는 등) 하려던 일을 막지 않는다
  const on = (event: string, matcher?: string, mode = ''): HookEntry => ({ event, ...(matcher ? { matcher } : {}), command: `${hookCommand}${mode}`, extra: { onFailure: 'continue' } });
  return [
    on('SessionStart'), on('SessionEnd'), on('UserPromptSubmit'), on('Stop'), on('SubagentStart'), on('SubagentStop'),
    // teammate가 일을 마치고 다음 말을 기다린다 (끝을 알리는 훅이 오지 않는다)
    on('TeammateIdle'),
    // TaskStop: 세션이 뒤에서 돌던 서브에이전트를 멈췄다. 그렇게 끝난 서브에이전트는 SubagentStop이 오지 않는다
    on('PostToolUse', 'Skill|Read|TaskStop'),
    on('PreToolUse', 'Bash', ' command'),
    // 셸 명령이 끝났다 (실패했거나 auto mode가 거절한 것도). 그 명령이 남긴 "곧 시작한다" 중 쓰지 않은 것을 버린다.
    // 사람이 권한 확인에서 거절했거나 다른 훅이 막은 명령은 이 셋이 오지 않는다: 그 묶음이 끝날 때(PostToolBatch)나 차례가 끊길 때(Interrupt) 버린다
    on('PostToolUse', 'Bash', ' after'),
    on('PostToolUseFailure', 'Bash', ' after'),
    on('PermissionDenied', 'Bash', ' after'),
    on('PostToolBatch', undefined, ' after'),
    on('Interrupt', undefined, ' after'),
  ];
}

/** 우리 훅을 넣는다. 여러 번 해도 한 벌만 남는다 */
export const mergeHooks = (settings: Settings, hookCommand: string): Settings => addHooks(settings, entries(hookCommand));
export const installHooks = (settingsFile: string, hookCommand: string) => installEntries(settingsFile, entries(hookCommand));
export const uninstallHooks = (settingsFile: string) => uninstallEntries(settingsFile);

/**
 * 그 서브에이전트가 끊겨 끝났는가: 대화 기록의 마지막 메시지가 "[Request interrupted by user]"다 (사람이 Esc로 끊었거나 세션이 TaskStop으로 멈췄다.
 * 이때는 SubagentStop이 오지 않는다). 서브에이전트의 대화 기록은 세션의 기록(<세션>.jsonl) 옆 <세션>/subagents/agent-<id>.jsonl에 있다.
 * 메시지가 아닌 줄(훅 결과 같은 attachment, system)은 건너뛰고 마지막 user·assistant 줄을 본다. 이어 시키면 그 뒤에 메시지가 붙는다.
 * 기록이 없거나 읽지 못하면 모른다(false). 서브에이전트가 그 글을 인용한 답은 끊긴 것이 아니다 (사람 쪽 줄만 본다)
 */
const INTERRUPTED = '[Request interrupted by user';
/** 끝에서 얼마나 읽는가. 메시지 줄 하나가 이보다 길면(큰 도구 결과) 그 줄은 모른다 */
const TAIL = 65_536;
export function interruptedAgent(transcript: string, agent: string): boolean {
  const file = path.join(transcript.replace(/\.jsonl$/, ''), 'subagents', `agent-${agent}.jsonl`);
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const length = Math.min(size, TAIL);
    const buf = Buffer.alloc(length);
    fs.readSync(fd, buf, 0, length, size - length);
    const lines = buf.toString('utf8').split('\n').map(l => l.trim()).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      let line: any;
      try {
        line = JSON.parse(lines[i]);
      } catch {
        // 앞이 잘린 첫 줄
        continue;
      }
      if (line?.type !== 'user' && line?.type !== 'assistant') continue;
      if (line.type !== 'user') return false;
      const content: unknown = line.message?.content;
      const texts = typeof content === 'string' ? [content] : Array.isArray(content) ? content.map(c => (c?.type === 'text' ? c.text : undefined)) : [];
      return texts.some(t => typeof t === 'string' && t.startsWith(INTERRUPTED));
    }
    return false;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/**
 * 그 서브에이전트가 다른 서브에이전트 안에서 떴고 아직 끝나지 않았으면 그 부모의 id. Claude Code는 서브에이전트마다 대화 기록 옆에
 * <세션>/subagents/agent-<id>.meta.json을 둔다: 서브에이전트 안에서 뜬 것은 parentAgentId가 있고, 끝난 것은 finished가 true다.
 * 파일이 없거나 읽지 못하면(이 파일이 없는 판) 모른다
 */
export function runningParent(transcript: string, agent: string): string | undefined {
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(transcript.replace(/\.jsonl$/, ''), 'subagents', `agent-${agent}.meta.json`), 'utf8'));
    return typeof meta?.parentAgentId === 'string' && meta.parentAgentId && meta.finished !== true ? meta.parentAgentId : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 차례 끝의 뒤에서 도는 일 목록에 넣지 않는 종류로 떴고 끝났다고 적히지 않았나. Claude Code의 teammate(taskKind in_process_teammate)는
 * 일의 id가 서브에이전트의 id와 달라서 목록에 없다. teammate의 meta.json에는 끝났다는 표시가 남지 않는다: 그 teammate는 끝을 알리는 훅,
 * 쉴 때(TeammateIdle), 세션의 끝, 12시간 소식 없음으로 끝난다 (차례 끝에 시각을 새로 하지 않는다. teammate 자신의 셸 명령·읽기가 새로 한다)
 */
export function unlistedAgent(transcript: string, agent: string): boolean {
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(transcript.replace(/\.jsonl$/, ''), 'subagents', `agent-${agent}.meta.json`), 'utf8'));
    // 보통 서브에이전트의 meta.json에는 taskKind가 없다. 있으면(teammate는 in_process_teammate, 그 밖의 종류는 확인하지 못했다) 그 목록에 들지 않을 수 있다:
    // 끝났다고 적히지 않았으면 차례 끝에 끝내지 않는다 (끝을 알리는 훅이나 12시간 소식 없음으로 끝난다)
    return typeof meta?.taskKind === 'string' && meta.taskKind !== '' && meta.finished !== true && meta.stoppedByUser !== true;
  } catch {
    return false;
  }
}

/** Claude Code 훅 입력 → 공통 사건. 코어가 볼 일이 아니면 null */
export function fromClaude(payload: any, mode: HookMode, env: NodeJS.ProcessEnv = process.env): Happened | null {
  if (payload == null || typeof payload !== 'object') return null;
  // Cursor는 Claude Code의 설정(~/.claude/settings.json)에 건 훅도 돌린다. 그건 Cursor 커넥터가 따로 본다
  if (payload.cursor_version) return null;
  const event = payload.hook_event_name;
  const tool = payload.tool_name;
  const session: string | null = typeof payload.session_id === 'string' && payload.session_id ? payload.session_id : sessionKey(env);
  /** 서브에이전트 안에서 일어난 일이면 그 서브에이전트의 id */
  const agent: string | undefined = typeof payload.agent_id === 'string' && payload.agent_id ? payload.agent_id : undefined;
  const cwd = typeof payload.cwd === 'string' ? payload.cwd : undefined;
  const model = typeof payload.model === 'string' && payload.model ? payload.model : undefined;
  const who = { tool: 'claude' as const, session, ...(agent ? { agent } : {}), ...(cwd ? { cwd } : {}), ...(model ? { model } : {}) };

  // 그 셸 명령의 도구 호출 id (명령 앞과 뒤의 훅에 같은 id가 온다), 뒤에서 돌게 띄운 명령인가
  const use = typeof payload.tool_use_id === 'string' && payload.tool_use_id ? payload.tool_use_id : undefined;
  const bg = payload.tool_input?.run_in_background === true;
  if (mode === 'command') {
    return event === 'PreToolUse' && tool === 'Bash' ? { ...who, kind: 'before-command', command: payload.tool_input?.command, ...(use ? { use } : {}), ...(bg ? { background: true as const } : {}) } : null;
  }
  if (mode === 'after') {
    if (event === 'PostToolBatch') {
      const calls: any[] = Array.isArray(payload.tool_calls) ? payload.tool_calls : [];
      const uses = calls.filter(c => c?.tool_name === 'Bash' && typeof c.tool_use_id === 'string' && c.tool_use_id).map(c => c.tool_use_id as string);
      if (uses.length) return { ...who, kind: 'after-batch', uses };
      // 셸 명령이 없는 묶음: 서브에이전트의 것이면 그 서브에이전트의 소식이다 (뜬 것을 놓친 서브에이전트를 Grep·Edit만 써도 알아본다)
      return agent ? { ...who, kind: 'agent-seen' } : null;
    }
    if (event === 'Interrupt') {
      if (agent) return null;
      // 함께 끊긴 서브에이전트를 대화 기록으로 알아본다 (끊김이 기록에 아직 적히지 않았으면 다음 말이나 차례 끝에 본다)
      const transcript = typeof payload.transcript_path === 'string' && payload.transcript_path.endsWith('.jsonl') ? payload.transcript_path : undefined;
      // 사람이 권한 확인에서 거절해 끊겼다 (reason: permission_denied): 그 차례에 남은 명령은 실행되지 않았다
      const denied = payload.reason === 'permission_denied';
      return { ...who, kind: 'interrupted', ...(denied ? { denied: true as const } : {}), ...(transcript ? { endedAgent: (id: string) => interruptedAgent(transcript, id) } : {}) };
    }
    if (tool !== 'Bash' || !['PostToolUse', 'PostToolUseFailure', 'PermissionDenied'].includes(event)) return null;
    // 뒤로 간 명령은 그때 PostToolUse가 온다 (명령은 아직 돈다): 뒤에서 돌게 띄웠거나, 도는 중에 시간이 넘었거나 사람이 뒤로 보냈다 (그 일의 id가 붙는다).
    // 띄우지 못했으면(실패, 거절) 끝난 것이다
    const task = event === 'PostToolUse' && typeof payload.tool_response?.backgroundTaskId === 'string' && payload.tool_response.backgroundTaskId ? (payload.tool_response.backgroundTaskId as string) : undefined;
    const background = event === 'PostToolUse' && (bg || Boolean(task));
    // 실행됐다 (ran): 끝났거나, 실패했어도 앞에서 돈 명령은 실행됐다 (떼어 낸 부분이 돌 수 있다). 뒤에서 돌게 부른 명령의 실패는 뜨지 못한 것이다
    return { ...who, kind: 'after-command', ...(use ? { use } : {}), ...(background ? { background: true as const } : {}), ...(task ? { task } : {}), ...(event === 'PostToolUse' || (event === 'PostToolUseFailure' && !bg) ? { ran: true as const } : {}) };
  }

  if (event === 'SessionStart') return { ...who, kind: 'session-start', ...(payload.source === 'compact' ? { resumed: 'compact' as const } : {}) };
  // 세션이 말을 시작하거나 마칠 때 끊겨 끝난 서브에이전트를 대화 기록으로 알아본다
  const transcript = !agent && typeof payload.transcript_path === 'string' && payload.transcript_path.endsWith('.jsonl') ? payload.transcript_path : undefined;
  const ended = transcript ? { endedAgent: (id: string) => interruptedAgent(transcript, id) } : {};
  const nested = transcript ? { parentOf: (id: string) => runningParent(transcript, id), unlisted: (id: string) => unlistedAgent(transcript, id) } : {};
  if (event === 'UserPromptSubmit') return { ...who, ...ended, kind: 'prompt' };
  if (event === 'Stop') {
    // 그때 뒤에서 도는 일 (서브에이전트는 그 id가 훅의 agent_id다). 알려 주지 않는 판이면 모른다
    const tasks: any[] | undefined = Array.isArray(payload.background_tasks) ? payload.background_tasks : undefined;
    const background = tasks?.map(t => t?.id).filter((id): id is string => typeof id === 'string' && id.length > 0);
    return { ...who, ...ended, ...nested, kind: 'turn-end', ...(background ? { background } : {}) };
  }
  if (event === 'SessionEnd') return { ...who, kind: 'session-end' };
  if (event === 'SubagentStart' || event === 'SubagentStop') {
    const agentKind = typeof payload.agent_type === 'string' && payload.agent_type ? payload.agent_type : undefined;
    return { ...who, kind: event === 'SubagentStart' ? 'subagent-start' : 'subagent-end', ...(agentKind ? { agentKind } : {}) };
  }
  // teammate가 쉰다: 도는 것으로 보지 않는다 (사람이나 세션이 다시 말을 걸면 그 teammate의 다음 소식에서 다시 뜬 것으로 적는다)
  if (event === 'TeammateIdle') return agent ? { ...who, kind: 'subagent-end', idle: true } : null;
  if (event !== 'PostToolUse') return null;
  if (tool === 'TaskStop') {
    // 세션(또는 서브에이전트)이 뒤에서 도는 일을 멈췄다. 서브에이전트면(task_id가 그 id) SubagentStop 없이 끝난다. 그 끝으로 적는다.
    // 이름으로 멈춰도(이름 붙인 서브에이전트) 결과에는 그 id가 온다. 뒤에서 도는 셸도 TaskStop으로 멈춘다.
    // 코어는 이 세션에 돈다고 적힌 서브에이전트일 때만 끝으로 본다 (stopped)
    const given = [payload.tool_response?.task_id, payload.tool_input?.task_id, payload.tool_input?.shell_id];
    const id = given.find((v): v is string => typeof v === 'string' && v.length > 0);
    return id ? { ...who, agent: id, kind: 'subagent-end', stopped: true } : null;
  }
  if (tool === 'Skill') {
    const skill = payload.tool_input?.skill;
    if (typeof skill !== 'string' || !skill) return null;
    if (payload.tool_response && payload.tool_response.success === false) return null;
    return { ...who, kind: 'skill-read', skill, via: 'tool' };
  }
  if (tool === 'Read') {
    const skill = skillFromPath(payload.tool_input?.file_path);
    if (skill) return { ...who, kind: 'skill-read', skill, via: 'file' };
    // 서브에이전트가 파일을 읽었다: 그 서브에이전트가 돌고 있다는 표시만 본다 (뜬 것을 놓친 서브에이전트. tool.sh가 처음 볼 때만 넘긴다)
    return agent ? { ...who, kind: 'agent-seen' } : null;
  }
  return null;
}

/** 코어의 답 → Claude Code 훅의 출력 */
export function toClaude(h: Happened, r: Reply): HookResult {
  const event = h.kind === 'session-start' ? 'SessionStart' : h.kind === 'prompt' ? 'UserPromptSubmit' : null;
  const body: Record<string, unknown> = {};
  if (r.say && event) body.hookSpecificOutput = { hookEventName: event, additionalContext: r.say };
  // 사람에게 바로 보여 줄 말: Claude Code 화면에 뜬다 (AI의 문맥에는 들어가지 않는다)
  if (r.notice) body.systemMessage = r.notice;
  return Object.keys(body).length ? { stdout: JSON.stringify(body) } : {};
}

export const claude: Adapter = {
  can: { subagents: true, start: true, skills: true, tell: true },
  install(ctx) {
    const settings = path.join(ctx.home, 'settings.json');
    installHooks(settings, toolCommand(ctx.hook, 'claude', ctx.platform));
    return { settings: [settings] };
  },
  remove(wired) {
    for (const file of wired.settings ?? []) uninstallHooks(file);
  },
  from: fromClaude,
  to: toClaude,
};
