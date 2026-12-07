#!/usr/bin/env node
// @muwi/web의 muwi 명령 (npm이 거는 이름은 muwi-web): 웹 보기를 붙인 muwi. 코어(@muwi/core)의 명령을 그대로 쓴다.
// 터미널 앱(Herdr, Orca) 없이 아무 터미널에서 일할 때 깐다. Herdr·Orca용 패키지와 함께 깔아도 된다 (그 패키지들도 웹 보기를 붙인다).
// muwi setup이 이 경로를 setup.json에 적으므로, 그 뒤로는 코어의 명령(훅, ~/.local/bin/muwi)이 웹 보기를 함께 쓴다.
import fs from 'node:fs';
import path from 'node:path';

// npm으로 받은 사본은 .js, 저장소에서는 .ts
const pick = (dir, name) => [`${name}.js`, `${name}.ts`].map(f => path.join(dir, f)).find(f => fs.existsSync(f));
const view = pick(path.resolve(import.meta.dirname, '..', 'src'), 'view');
// 이 패키지의 것을 앞에 둔다 (이미 준 것이 있으면 뒤에 붙는다)
const first = (mine, given) => [mine, given].filter(Boolean).join(path.delimiter);
if (view) process.env.MUWI_VIEWS = first(view, process.env.MUWI_VIEWS);
await import('@muwi/core/cli');
