#!/bin/sh
# 모든 AI 도구의 훅(또는 플러그인)이 부른다: tool.sh <도구> [command]. Claude Code도 tool.sh claude로 들어온다
# 입력(JSON)을 읽고, 볼 필요가 있는 것만 muwi hook에 넘긴다. muwi가 낸 출력과 종료 코드를 그대로 돌려준다.
# 그 도구의 형식으로 읽고 답하는 것은 그 도구의 커넥터(src/connectors)가 한다. 도구를 쓴 사건만 거르고, 다른 사건(세션 시작·끝, 말함 …)은 다 넘긴다.
# 대부분의 호출(skill과 상관없는 파일 읽기, 노드를 시작하지 않는 명령, 이미 본 서브에이전트의 명령·읽기)은 여기서 끝나서 node를 띄우지 않는다.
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
# 파일·폴더 이름으로 쓸 때 (n에 둔다): muwi(session.ts의 fileName)와 같게 쓸 수 없는 글자는 바이트마다 _로, 200자까지, 점으로 시작하는 이름은 앞에 _
# (글자 범위 A-Z는 셸이 로캘 순서로 읽어 é 같은 글자를 넣을 수 있어서 글자를 다 적는다)
name() {
  case "$1" in
    *[!ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_.-]*) n=$(printf '%s' "$1" | LC_ALL=C tr -c 'A-Za-z0-9_.-' '_') ;;
    *) n=$1 ;;
  esac
  case "$n" in
    .*) [ ${#n} -le 199 ] || n=$(printf '%s' "$n" | cut -c1-199); n="_$n" ;;
    *) [ ${#n} -le 200 ] || n=$(printf '%s' "$n" | cut -c1-200) ;;
  esac
}
# 세션 id(s)와 서브에이전트 id(a)를 입력에서 한 번에 찾는다 (Claude Code만. JSON을 다 읽지 않고 글자로 찾는다. 틀리게 찾으면 node에 한 번 더 넘길 뿐이다).
# 서브에이전트 id가 없거나 비었으면 a도 비어 있다 (메인 스레드). 세션 id를 찾지 못하면 s가 비어 있다
# 처음 나온 키를 본다 (Claude Code는 세션 id와 서브에이전트 id를 도구 입력보다 앞에 준다. 도구 입력 안의 같은 이름의 키는 아니다):
# 키를 JSON에 들 수 없는 글자(\001)로 바꾸고 그 글자까지를 지운다
ids() {
  out=$(printf '%s\n' "$payload" | LC_ALL=C sed -n -e h -e "s/\"session_id\"[[:space:]]*:[[:space:]]*\"/$soh/" -e "s/^[^$soh]*$soh\\([^\"]*\\)\".*/S\\1/p" -e g -e "s/\"agent_id\"[[:space:]]*:[[:space:]]*\"/$soh/" -e "s/^[^$soh]*$soh\\([^\"]*\\)\".*/A\\1/p")
  s=
  a=
  case "$out" in
    S*)
      s=${out%%"$nl"*}
      s=${s#S}
      ;;
  esac
  case "$out" in
    *"$nl"A*) a=${out##*"$nl"A} ;;
    A*) a=${out#A} ;;
  esac
}
nl='
'
soh=$(printf '\001')
# 서브에이전트를 처음 보는가: 그 세션에 이 서브에이전트가 돈다는 표시가 아직 없다 (Claude Code만. 다른 도구는 처음 본 것을 적지 않는다).
# 뜬 것을 놓친 서브에이전트(muwi를 업데이트하기 전에 떴다 등)는 이렇게 처음 볼 때 muwi가 뜬 것으로 적는다.
# 이미 본 서브에이전트는 node를 띄우지 않는다. 표시의 시각은 10분이 지났을 때만 새로 한다 (소식이 온 때. 12시간 소식이 없는 표시는 믿지 않는다.
# 도구를 쓸 때마다 고치면 기록 폴더를 지켜보는 보기가 그때마다 다시 읽는다). 서브에이전트가 아니면(메인 스레드) 처음 볼 것이 없다
unseen() {
  [ "$tool" = claude ] || return 1
  # 메인 스레드의 일은 sed를 띄우지 않고 거른다
  case "$payload" in *'"agent_id"'*) ;; *) return 1 ;; esac
  ids
  [ -n "$a" ] || return 1
  # 세션 id를 읽지 못했으면 처음 본 것으로 보고 넘긴다 (muwi가 JSON으로 다시 읽는다)
  [ -n "$s" ] || return 0
  name "$s"
  sn=$n
  name "$a"
  mark="${MUWI_DIR:-$HOME/.muwi}/.subagents/$sn/$n"
  [ -f "$mark" ] || return 0
  find "$mark" -mmin +10 -exec touch -c {} + 2>/dev/null
  return 1
}
# Claude Code가 준 셸 명령 (tool_input의 command 값. 찾지 못하면 tool_input 뒤 전부)을 c에 둔다. muwi와 start가 함께 들지 않은 입력이면 비워 둔다.
# 값의 끝은 다음 키가 시작하는 '","'나 tool_input이 끝나고 다음 키가 오는 '"},"'에서 자른다. 명령 안의 따옴표는 \"로 오므로 이 두 글자열은 명령 안에 나올 수 없다
# ('"}'는 명령 안의 \"}에도 들어 있어서 자르지 않는다. 명령이 마지막 값이면 뒤에 '"}}' 따위가 남을 뿐이다).
# 자르기는 awk로 한 번 훑는다: macOS의 sh(bash)에서 뒤를 잘라 내는 ${c%%…*}는 긴 명령(리뷰를 적는 heredoc)에서 길이의 제곱으로 느려진다 (250KB에 수 초)
command_text() {
  c=
  case "$payload" in *muwi*) ;; *) return ;; esac
  case "$payload" in *start* | *plan*) ;; *) return ;; esac
  c=$(printf '%s\n' "$payload" | LC_ALL=C awk '
    { s = (NR > 1) ? s "\n" $0 : $0 }
    END {
      i = index(s, "\"tool_input\""); if (i) s = substr(s, i + 12)
      i = index(s, "\"command\""); if (i) s = substr(s, i + 9)
      i = index(s, "\",\""); if (i) s = substr(s, 1, i - 1)
      i = index(s, "\"},\""); if (i) s = substr(s, 1, i - 1)
      print s
    }')
}
# 노드를 시작할 수 있는 명령인가: 명령 낱말 muwi 뒤에 node와 낱말 start가 있다 (muwi node <id> start. 판을 붙인 muwi@…도), 또는 옛 꼴 muwi start.
# 옛 꼴의 muwi는 명령 낱말이거나 bin 아래의 것이다 (muwi 저장소에서 개발 서버를 띄우는 pnpm --dir ~/work/muwi start는 아니다).
# 경로의 muwi(cd ~/work/muwi && pnpm start)는 아니다: muwi 바로 뒤에 빈칸이 와야 하고, muwi와 start 사이에 명령을 잇는 글자(; & |)가 없어야 한다
# (cd ~/muwi && node scripts/start.js, ls ~/muwi node_modules; npm start). 글자에 붙은 start(restart, startingKey)와 경로의 start(node scripts/start.mjs)도 아니다:
# start는 빈칸·탭·따옴표·줄바꿈 뒤의 낱말이다.
# 명령은 JSON 그대로라 탭은 \t, 따옴표는 \"로, 줄 이음은 \\\n으로 온다: 탭 뒤의 낱말("muwi\tnode", 줄 이음 뒤의 start),
# 따옴표 친 경로("$HOME/.local/bin/muwi" node …, '/usr/local/bin/muwi' node …), muwi 바로 뒤의 줄 이음도 본다.
# sh의 패턴(*…*…*)은 긴 명령(체크리스트를 적는 heredoc, 이어 붙인 muwi 명령)에서 되짚느라 길이의 세제곱으로 느려진다:
# muwi와 start가 함께 든 명령만 grep -E(되짚지 않는다)로 한 번 본다. 바이트로 본다 (로캘이 바이트를 글자로 읽지 못해도 실패하지 않게)
START_RE='muwi(@[^ 	'"'"'"\\;&|]*)?(\\"|'"'"')?([ 	]|\\t|\\\\\\n)+[^;&|]*node[^;&|]*([ 	'"'"']|\\[nt"])start([^A-Za-z0-9_]|$)|(^|[^A-Za-z0-9_./-]|/bin/|\\[nt])muwi(\\"|'"'"')?([ 	]|\\t|\\\\\\n)+start([ 	]|\\t)'
# 작업을 준 muwi plan (muwi plan --work X, MUWI_WORK=X muwi plan): 그 계획을 서브에이전트가 적는지 적어 둔다 (서브에이전트의 계획은 세션을 그 작업에 붙이지 않는다)
PLAN_RE='muwi(\\"|'"'"')?([ 	]|\\t|\\\\\\n)+plan([ 	]|\\t|\\\\\\n|$)'
starts() {
  case "$1" in *muwi*) ;; *) return 1 ;; esac
  case "$1" in *start*) printf '%s\n' "$1" | LC_ALL=C grep -Eq "$START_RE" && return 0 ;; esac
  case "$1" in *plan*) ;; *) return 1 ;; esac
  case "$1" in *[Ww][Oo][Rr][Kk]*) ;; *) return 1 ;; esac
  printf '%s\n' "$1" | LC_ALL=C grep -Eq "$PLAN_RE"
}
# 그 세션에 "곧 시작한다"가 남아 있는가 (Claude Code만). 없으면 명령이 끝난 뒤에 버리거나 뒤로 간 것으로 적을 것이 없다.
# 세션 id는 Claude Code가 빈칸 없이 주는 "session_id":"…"에서 찾는다 (못 찾으면 sed로 찾는다)
pending() {
  case "$payload" in
    *'"session_id":"'*)
      s=${payload#*'"session_id":"'}
      s=${s%%'"'*}
      ;;
    *) ids ;;
  esac
  [ -n "$s" ] || return 0
  # JSON으로 이스케이프된 글자(\", \u…)가 든 id는 글자로 읽은 것이 틀릴 수 있다: muwi가 JSON으로 다시 읽는다
  case "$s" in *'\'*) return 0 ;; esac
  name "$s"
  folder="${MUWI_DIR:-$HOME/.muwi}/.subagents/$n/.starting"
  for f in "$folder/"*; do
    [ -e "$f" ] || return 1
    break
  done
  # 명령이 끝났거나(PostToolUse, PostToolUseFailure, PermissionDenied) 한 묶음의 도구 호출이 끝났으면(PostToolBatch) 그 명령들이 남긴 항목이 있을 때만 넘긴다:
  # 다른 명령의 항목(뒤로 간 명령, 권한 확인을 기다리는 서브에이전트의 것)이 오래 남아 있어도 도구를 쓸 때마다 Node를 띄우지 않게.
  # 명령 id는 "tool_use_id"들이다 (명령과 출력 안의 따옴표는 \"로 오므로 그 안의 글은 걸리지 않는다). 하나도 찾지 못하면 넘긴다. 출력이 길어도 한 번 훑게 grep으로 찾는다
  u=$(printf '%s\n' "$payload" | LC_ALL=C grep -o '"tool_use_id":"[A-Za-z0-9_-]*"' | sort -u)
  [ -n "$u" ] || return 0
  for id in $u; do
    id=${id#'"tool_use_id":"'}
    id=${id%'"'}
    LC_ALL=C grep -qF "\"use\":\"$id\"" "$folder/"* 2>/dev/null && return 0
  done
  return 1
}
case "${1:-}" in
  command | guard)
    # 노드를 시작할 수 있는 명령(muwi와 start가 함께 든 명령)을 실행할 때 넘긴다: 누가 시작하는지(서브에이전트, 세션 자신) 적어 둔다. 명령을 막지 않는다.
    # 정말 시작하는 명령인지는 muwi가 명령을 읽고 가린다. 여기서는 muwi를 띄울지만 거른다. 그 밖에는 처음 보는 서브에이전트의 명령만 넘긴다.
    if [ "$tool" = claude ]; then
      # Cursor는 Claude Code의 설정에 건 훅도 돌린다. 그건 Cursor 커넥터가 따로 본다
      case "$payload" in *'"cursor_version"'*) skip ;; esac
      # Claude Code는 명령을 tool_input의 command로 준다. 그 밖(폴더 이름 cwd·transcript_path, 명령 설명 description)에 든 muwi와 start는 보지 않는다
      command_text
      starts "$c" || unseen || skip
    else
      starts "$payload" || skip
    fi
    ;;
  after)
    # 셸 명령이 끝났거나(실패, 거절, 뒤로 감), 한 묶음의 도구 호출이 끝났거나(PostToolBatch), 사람이 세션의 차례를 끊었다(Interrupt). Claude Code만 건다.
    # 그 세션에 "곧 시작한다"가 남아 있을 때만 넘긴다: 그 명령이 쓰지 않은 시작을 muwi가 버리거나 뒤로 간 명령의 것으로 적는다.
    # 처음 보는 서브에이전트도 명령이 끝난 훅으로는 넘기지 않는다 (그 명령 앞에서 봤다. 멈춘 서브에이전트의 끊긴 명령이 늦게 알려 와도 되살리지 않게)
    case "$payload" in *'"cursor_version"'*) skip ;; esac
    # 사람이 세션의 차례를 끊었으면(Interrupt. 메인 대화의 차례만 온다) 늘 넘긴다: 차례를 마친 것으로 적는다 (드물게 온다)
    # 서브에이전트의 도구 묶음이 끝났으면(PostToolBatch) 처음 보는 서브에이전트일 때도 넘긴다: 셸 명령·파일 읽기 없이 일하는 서브에이전트도 뜬 것으로 적는다
    # (이미 본 서브에이전트는 sed 한 번으로 거른다)
    case "$payload" in
      *'"hook_event_name":"Interrupt"'*) ;;
      *'"hook_event_name":"PostToolBatch"'*) pending || unseen || skip ;;
      *) pending || skip ;;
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
          *'"cursor_version"'*) skip ;;
          *'"agent_id"'*) unseen || skip ;;
          *) skip ;;
        esac
        ;;
    esac
    ;;
esac
printf '%s' "$payload" | "$ROOT/bin/muwi" hook "$@" --from "$tool"
