#!/bin/sh
# 모든 AI 도구의 훅(또는 플러그인)이 부른다: tool.sh <도구> [command]. Claude Code도 tool.sh claude로 들어온다
# 입력(JSON)을 읽고, 볼 필요가 있는 것만 muwi hook에 넘긴다. muwi가 낸 출력과 종료 코드를 그대로 돌려준다.
# 그 도구의 형식으로 읽고 답하는 것은 그 도구의 커넥터(src/connectors)가 한다. 도구를 쓴 사건만 거르고, 다른 사건(세션 시작·끝, 말함 …)은 다 넘긴다.
# 대부분의 호출(skill과 상관없는 파일 읽기, 서브에이전트가 아닌 쪽의 명령, 이미 본 서브에이전트의 명령·읽기, 이미 계획을 적은 세션의 파일 수정)은 여기서 끝나서 node를 띄우지 않는다.
ROOT=$(cd "$(dirname "$0")/.." && pwd)
tool="${1:-}"
[ -n "$tool" ] || exit 0
shift
payload=$(cat)
# 볼 일이 없으면 조용히 끝낸다. 답이 늘 JSON이어야 하는 도구에는 빈 JSON을 낸다
skip() {
  case "$tool" in antigravity-cli) printf '{}' ;; esac
  exit 0
}
# 파일·폴더 이름으로 쓸 때 (n에 둔다): muwi(session.ts의 fileName)와 같게 쓸 수 없는 글자는 바이트마다 _로, 점으로 시작하는 이름은 앞에 _
name() {
  case "$1" in
    *[!A-Za-z0-9_.-]*) n=$(printf '%s' "$1" | LC_ALL=C tr -c 'A-Za-z0-9_.-' '_') ;;
    *) n=$1 ;;
  esac
  case "$n" in .*) n="_$n" ;; esac
}
# 서브에이전트를 처음 보는가: 그 세션에 이 서브에이전트가 돈다는 표시가 아직 없다 (Claude Code만. 다른 도구는 처음 본 것을 적지 않는다).
# 뜬 것을 놓친 서브에이전트(muwi를 업데이트하기 전에 떴다 등)는 이렇게 처음 볼 때 muwi가 뜬 것으로 적는다. 이미 본 서브에이전트는 node를 띄우지 않는다.
# 세션과 서브에이전트 id는 입력을 한 번 읽어 찾는다 (JSON을 다 읽지 않고 글자로 찾는다. 틀리게 찾으면 node에 한 번 더 넘길 뿐이다)
unseen() {
  [ "$tool" = claude ] || return 1
  set -f
  # shellcheck disable=SC2046
  set -- $(printf '%s\n' "$payload" | sed -n -e h -e 's/.*"session_id"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' -e g -e 's/.*"agent_id"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')
  set +f
  [ $# -eq 2 ] || return 1
  name "$1"
  s=$n
  name "$2"
  [ ! -f "${MUWI_DIR:-$HOME/.muwi}/.subagents/$s/$n" ]
}
case "${1:-}" in
  command | guard)
    # 서브에이전트가 muwi 명령을 실행할 때만 넘긴다 (서브에이전트가 맡은 노드를 잇는다). 명령을 막지 않는다.
    # Claude Code는 명령을 tool_input 안에 준다. 그 앞의 폴더 이름(cwd, transcript_path)에 든 muwi는 보지 않는다
    case "$payload" in
      *'"agent_id"'*)
        case "$tool:$payload" in
          claude:*'"tool_input"'*muwi*) ;;
          claude:*) unseen || skip ;;
          *muwi*) ;;
          *) skip ;;
        esac
        ;;
      *) skip ;;
    esac
    ;;
  nudge)
    # 0.5.x의 훅 설정이 부르던 갈래 (계획 없이 고칠 때 알림). 0.6.0에서 뺐다. 조용히 지나간다
    skip
    ;;
  *)
    # 도구를 쓴 뒤의 훅은 skill을 읽었을 때와 세션이 뒤에서 도는 일을 멈췄을 때(TaskStop)만 본다
    case "$payload" in
      *'"tool_name"'*)
        case "$payload" in
          *SKILL.md* | *'"skill"'* | *'"Skill"'* | *'"TaskStop"'*) ;;
          *'"agent_id"'*) unseen || skip ;;
          *) skip ;;
        esac
        ;;
    esac
    ;;
esac
printf '%s' "$payload" | "$ROOT/bin/muwi" hook "$@" --from "$tool"
