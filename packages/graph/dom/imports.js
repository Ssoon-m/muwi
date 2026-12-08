// 그래프 칸(main.js)을 HTML 위에서 돌릴 때 쓴다: Herdr 앱의 모듈 이름을 같은 폴더의 흉내로 바꾼다.
// Orca 패널(@muwi/orca-app)과 웹 보기(@muwi/web)가 main.js를 내놓을 때 부른다.

/**
 * main.js가 부르는 Herdr 앱의 모듈을 흉내로 바꾼다: gpui-kit·gpui-base → ./gpui.js, herdr → ./herdr.js.
 * 바꿀 수 없는 import가 남으면 던진다 (브라우저는 그 이름을 찾지 못해 칸이 뜨지 않는다)
 */
export function forDom(code) {
  const out = code.replace(/(from\s*)(["'])(gpui-kit|gpui-base|herdr)\2/g, (_m, from, q, name) => `${from}${q}./${name === "herdr" ? "herdr" : "gpui"}.js${q}`);
  const bare = out.match(/(?:^|\n)\s*import[^;]*?from\s*["']([^."'][^"']*)["']/);
  if (bare) throw new Error(`그래프 칸이 HTML 화면에 없는 모듈을 불러요: ${bare[1]}`);
  return out;
}
