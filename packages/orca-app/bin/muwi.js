#!/usr/bin/env node
// @muwi/orca-app의 muwi 명령 (npm이 거는 이름은 muwi-orca): Orca 터미널 연결(@muwi/orca)과 Orca 앱 보기를 붙인 muwi. 코어(@muwi/core)의 명령을 그대로 쓴다.
// Herdr용 패키지(@muwi/herdr-app의 muwi)와 함께 깔 수 있다. muwi setup이 두 경로를 setup.json에 더해 적으므로,
// 그 뒤로는 코어의 명령(훅, 그래프 칸이 부르는 ~/.local/bin/muwi)이 Herdr와 Orca의 것을 함께 쓴다.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// npm으로 받은 사본은 .js, 저장소에서는 .ts
const pick = (dir, name) => [`${name}.js`, `${name}.ts`].map(f => path.join(dir, f)).find(f => fs.existsSync(f));
const orca = path.dirname(fileURLToPath(import.meta.resolve('@muwi/orca/package.json')));
const terminals = pick(path.join(orca, 'src'), 'terminals');
const view = pick(path.resolve(import.meta.dirname, '..', 'src'), 'view');
// 웹 보기(@muwi/web)도 붙인다: 어느 패키지를 깔았든 muwi web으로 그래프를 브라우저에서 본다
const web = pick(path.join(path.dirname(fileURLToPath(import.meta.resolve('@muwi/web/package.json'))), 'src'), 'view');
// 이 패키지의 것을 앞에 둔다 (이미 준 것이 있으면 뒤에 붙는다)
const first = (mine, given) => [mine, given].filter(Boolean).join(path.delimiter);
if (terminals) process.env.MUWI_TERMINALS = first(terminals, process.env.MUWI_TERMINALS);
const views = [view, web].filter(Boolean).join(path.delimiter);
if (views) process.env.MUWI_VIEWS = first(views, process.env.MUWI_VIEWS);
await import('@muwi/core/cli');
