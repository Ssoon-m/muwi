// 그래프 칸을 Orca 패널에 띄운다: herdr 흉내(herdr.js)가 워커에서 첫 상태를 받은 뒤, GPUI 흉내(gpui.js) 위에 main.js의 칸을 올린다.
// 워커가 새 상태(터미널, 키보드 위치, 에이전트)를 보내거나 테마가 바뀌면 칸을 다시 그린다.
import { onChange, ready } from "./herdr.js";
import { mount } from "./gpui.js";

const root = document.getElementById("root");
try {
  await ready();
  const { default: Muwi } = await import("./main.js");
  const app = mount(Muwi, root);
  onChange(() => app.notify());
} catch (e) {
  const box = document.createElement("div");
  box.id = "boot-error";
  box.textContent = `muwi couldn't start the task graph: ${e?.message ?? e}`;
  root.replaceChildren(box);
  console.error(e);
}
