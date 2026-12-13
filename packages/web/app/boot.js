// Mount the task graph in the browser: wait for herdr.js to fetch initial state, then mount main.js on gpui.js.
// Errors are shown in #boot-error and rethrown so index.html can poll /api/hello and reload when the server comes back.
const root = document.getElementById("root");

try {
  const { onChange, ready } = await import("./herdr.js");
  const { mount } = await import("./gpui.js");
  await ready();
  const { default: Muwi } = await import("./main.js");
  const app = mount(Muwi, root);
  onChange(() => app.notify());
  try {
    sessionStorage.removeItem("muwi.bootReloads");
  } catch {}
} catch (e) {
  const box = document.createElement("div");
  box.id = "boot-error";
  box.textContent = `muwi couldn't start the task graph: ${e?.message ?? e}`;
  root.replaceChildren(box);
  console.error(e);
  throw e;
}
