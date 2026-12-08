// 그래프 칸을 브라우저에 띄운다: herdr 흉내(herdr.js)가 서버에서 첫 상태를 받은 뒤, GPUI 흉내(gpui.js) 위에 main.js의 칸을 올린다.
// 기록이 바뀌었다는 알림이나 테마가 바뀌면 칸을 다시 그린다.
// 모듈은 모두 try 안에서 부른다: 서버가 다시 뜨거나 새 판으로 옮기는 틈에 페이지 파일 하나를 받지 못해도 아래에서 다시 해 본다
const root = document.getElementById("root");
/** 칸을 띄우지 못해 다시 불러온 횟수 (이 탭에서). 다시 불러와도 같으면 서버가 아니라 페이지의 문제다: 그만한다 */
const RELOADS = "muwi.bootReloads";
const MAX_RELOADS = 3;
const stored = (value) => {
  try {
    if (value === undefined) return Number(sessionStorage.getItem(RELOADS) ?? 0);
    if (value === null) sessionStorage.removeItem(RELOADS);
    else sessionStorage.setItem(RELOADS, String(value));
  } catch {
    // 저장소를 쓸 수 없으면 다시 불러온 횟수를 세지 못한다: 다시 불러오지 않는다
    return MAX_RELOADS;
  }
  return 0;
};

/**
 * 서버가 다시 답하면 페이지를 다시 불러온다 (판이 같아도). 같은 페이지에서 모듈을 다시 부르지 않는다: 받지 못한 모듈은 브라우저가 실패로 기억한다.
 * 토큰이 틀렸거나 막힌 것(4xx)은 다시 해도 같다
 */
async function reloadWhenBack() {
  const tries = stored();
  if (tries >= MAX_RELOADS) return;
  const token = new URL(location.href).searchParams.get("t") ?? "";
  for (let wait = 1000; ; wait = Math.min(wait * 2, 5000)) {
    await new Promise((resolve) => setTimeout(resolve, wait));
    try {
      const r = await fetch("/api/hello", { headers: { "x-muwi-token": token }, cache: "no-store" });
      if (r.ok) {
        stored(tries + 1);
        location.reload();
        return;
      }
      if (r.status < 500) return;
    } catch {
      // 서버가 아직 없다
    }
  }
}

try {
  const { onChange, ready } = await import("./herdr.js");
  const { mount } = await import("./gpui.js");
  await ready();
  const { default: Muwi } = await import("./main.js");
  const app = mount(Muwi, root);
  onChange(() => app.notify());
  stored(null);
} catch (e) {
  const box = document.createElement("div");
  box.id = "boot-error";
  box.textContent = `muwi couldn't start the task graph: ${e?.message ?? e}`;
  root.replaceChildren(box);
  console.error(e);
  if (!(e?.status && e.status < 500)) reloadWhenBack();
}
