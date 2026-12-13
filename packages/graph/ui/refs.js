// 기록 칸 맨 위(머리)에 쓰는 것: 고른 작업·노드를 AI에게 가리키는 글(복사 칩)과, 사람이 바꾸는 작업 제목.
// AI는 작업을 이름(--work)으로, 노드를 id로 찾는다 (muwi show). 그래서 사람은 제목이 아니라 이 글로 가리킨다.
// 작업 제목은 사람이 보는 이름표라 사람이 바꾼다 (muwi title). 노드 제목은 AI가 할 일을 적은 것이라 바꾸지 않는다.

/**
 * 복사 칩의 글. 작업은 작업 이름, 노드는 "작업/노드" (노드 id는 작업마다 겹치므로 작업과 묶는다).
 * text: 복사하는 글 (보이는 글과 같다). dim: 흐리게 보일 앞부분, strong: 진하게 보일 부분
 */
export function refOf(work, id) {
  return id ? { text: `${work}/${id}`, dim: `${work}/`, strong: id } : { text: work, dim: "", strong: work };
}

/**
 * 입력칸에 친 새 작업 제목. 빈칸은 하나로 줄인다 (muwi title과 같은 규칙).
 * 비었거나 지금 제목과 같으면 null (바꾸지 않고 입력칸을 닫는다)
 */
export function newTitle(typed, current) {
  const clean = (text) => String(text ?? "").replace(/\s+/g, " ").trim();
  const title = clean(typed);
  return title && title !== clean(current) ? title : null;
}

/**
 * Windows의 cmd.exe가 명령으로 읽을 수 있는 글자가 있는지. 그래프 칸은 Windows에서 muwi.cmd를 cmd.exe /c로 돌리는데,
 * 빈칸 없는 인자는 따옴표 없이 넘어가서 & | < > ^ % ! "를 cmd가 해석할 수 있다
 */
export function cmdUnsafe(text) {
  return /[&|<>^%!"]/.test(String(text));
}

const normTool = (s) => String(s ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "");
const stemTool = (s) => normTool(s).replace(/(cli|agent|code)$/, "");

/**
 * Match a live terminal agent's program ({ key, name }) against known muwi tools.
 * Returns the tool ({ id, name, command }) if it is known to muwi but not yet in setupTools; otherwise null.
 */
export function unconfiguredTool(agent, tools, setupTools) {
  if (!agent?.program || !Array.isArray(tools) || !Array.isArray(setupTools)) return null;
  const candidates = [...new Set([normTool(agent.program.key), normTool(agent.program.name)].filter(Boolean))];
  if (!candidates.length) return null;
  const match =
    tools.find((t) => candidates.some((c) => normTool(t.id) === c || normTool(t.command) === c || normTool(t.name) === c))
    ?? tools.find((t) => candidates.some((c) => c.length >= 3 && (stemTool(t.id) === c || stemTool(t.name) === c)));
  if (!match || setupTools.includes(match.id)) return null;
  return match;
}
