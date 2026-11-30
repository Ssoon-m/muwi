// 카드에 붙는 표시: 다시 한 일 (muwi board가 주는 노드의 attempts, redo. core의 flow.ts), 앞당겨 시작한 일 (early. 아래).
// 그래프는 계획 그대로이고, 카드의 표시가 실제로 일어난 일(타임라인)과 잇는다.

const TIMES = { 2: "두", 3: "세", 4: "네", 5: "다섯" };

/** 회차 칩: 다시 한 노드만. 끝났으면 몇 번 했는지, 하는 중이면 다시 하는 중, 그 밖(응답 대기·막힘·잠시 멈춤)은 몇 회차인지 */
export function redoChip(n) {
  if (!(n.attempts > 1)) return null;
  if (n.status === "doing") return "다시 하는 중";
  if (n.status !== "done") return `${n.attempts}회차`;
  return TIMES[n.attempts] ? `${TIMES[n.attempts]} 번 함` : `${n.attempts}번 함`;
}

/**
 * 카드 셋째 줄: 지금 회차가 어디서 왜 돌아왔는지, 또는 앞 회차의 결과. 다시 한 노드만 (layout이 그만큼 높게 놓는다).
 * back: 계획상 뒤 노드에서 돌아왔다 (응답 대기 색으로 그린다)
 */
export function redoLine(n) {
  const r = n.redo?.[n.redo.length - 1];
  if (!r) return null;
  if (r.from) return { text: `↩ ${r.fromTitle}에서 돌아옴${r.reason ? ` · ${r.reason}` : ""}`, back: true };
  return { text: `${r.attempt - 1}번째: ${r.prev ?? "결과 없음"}`, back: false };
}

// 앞당겨 시작한 노드의 표시 (muwi board가 주는 노드의 early. core의 view.ts).
// 앞 노드가 끝나기 전에 시작한 노드(작업 중·응답 대기)다. 그래프는 계획 그대로 그리고, 계획과 달라진 것만 표시한다:
// 카드의 칩, 끝나지 않은 앞 노드에서 들어오는 선(점선), 기록 칸의 한 줄.

/** 앞당김 칩: 앞 노드가 끝나기 전에 시작한 노드만 */
export function earlyChip(n) {
  return n?.early ? "앞당겨 시작" : null;
}

/** 앞당겨 시작한 노드의 앞 노드 중 아직 끝나지 않은 것 (계획의 after 순서). 앞당기지 않은 노드는 빈 목록 */
export function unfinishedBefore(n, byId) {
  if (!n?.early) return [];
  return (n.after ?? []).filter((p) => byId[p] && byId[p].status !== "done");
}

/** 점선으로 그릴 선: 앞당겨 시작한 노드로, 아직 끝나지 않은 앞 노드에서 들어온다 (앞 노드를 기다리지 않았다) */
export function skippedEdge(e, byId) {
  return unfinishedBefore(byId[e.to], byId).includes(e.from);
}

/** 기록 칸(노드 탭)의 한 줄: 왜 앞당긴 것으로 보이는지 */
export function earlyLine(n, byId) {
  const from = unfinishedBefore(n, byId);
  if (!from.length) return null;
  const names = from.map((p) => byId[p]?.title || p);
  return `앞 노드 ${names.join(", ")}${subjectOf(names[names.length - 1])} 끝나기 전에 시작했어요`;
}

/**
 * 받침이 있으면 "이", 없으면 "가". 끝의 닫는 괄호·따옴표·마침표·공백은 떼고 본다 (e2e 확인 (rr) → rr).
 * 한글이 아니면 끝 글자를 읽는 소리로 (rr → 알 → 이, ci → 아이 → 가). 읽을 글자가 없으면 "이(가)"
 */
export function subjectOf(word) {
  const last = String(word).replace(/[\s)\]}>"'`.,!?·…」』〉》）]+$/u, "").slice(-1);
  if (!last) return "이(가)";
  const code = last.charCodeAt(0);
  if (code >= 0xac00 && code <= 0xd7a3) return (code - 0xac00) % 28 ? "이" : "가";
  if (!/[a-z0-9]/i.test(last)) return "이(가)";
  return /[lmnr013678]/i.test(last) ? "이" : "가";
}

// 카드 제목 줄의 칩. 칩은 줄지 않고 제목만 줄어서, 칩이 여럿이면 제목이 보이지 않을 수 있다.
// 그래서 제목이 적어도 TITLE_MIN만큼 보이게 남기고, 칩은 중요한 순서로 들어가는 만큼 두고, 들어가지 않는 칩은 "+N" 하나로 합친다.
// 합친 칩이 무엇인지는 "+N"에 마우스를 올리면 나온다. 폭은 확대 전 단위다 (카드와 칩이 같은 배율로 커진다)

/** 제목 줄에서 제목이 적어도 차지할 폭 (제목 글자 12.5px로 다섯 글자 남짓) */
export const TITLE_MIN = 64;
/** 제목 줄 안의 간격 */
const CHIP_GAP = 5;

/** 칩 하나의 대강의 폭: 글자 9.5px에서 한글은 글자 크기만큼, 빈칸은 0.28배, 그 밖은 0.6배. 좌우 여백 9와 테두리 2를 더한다 */
export function chipWidth(text) {
  let w = 0;
  for (const ch of String(text)) w += /[\u3131-\ud7a3]/.test(ch) ? 9.5 : ch === " " ? 2.7 : 5.7;
  return Math.ceil(w + 11);
}

/**
 * 제목 줄에 놓을 칩. chips는 중요한 순서이고 {text, …} 모양이다. row: 제목 줄의 폭 (상태 아이콘과 여백을 뺀 것).
 * 모두 들어가면 그대로, 아니면 앞에서부터 들어가는 만큼 두고 나머지를 {text: "+N", more: true, hidden} 하나로 합친다
 */
export function fitChips(chips, row) {
  const room = row - TITLE_MIN;
  const widths = chips.map((c) => chipWidth(c.text) + CHIP_GAP);
  if (widths.reduce((a, b) => a + b, 0) <= room) return chips;
  let used = 0, n = 0;
  while (n < chips.length && used + widths[n] + chipWidth(`+${chips.length - n - 1}`) + CHIP_GAP <= room) used += widths[n++];
  return [...chips.slice(0, n), { text: `+${chips.length - n}`, more: true, hidden: chips.slice(n).map((c) => c.text) }];
}
