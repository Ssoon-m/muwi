// 저장소의 그래프 칸을 Herdr 앱에 확인받는다: muwi setup이 넣는 것과 같게(이 패키지의 칸 + 코어의 계산 모듈) .mod/muwi에 놓고 herdr-app check를 부른다.
//   node packages/herdr-app/scripts/check-mod.ts
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { stageMod } from '../src/install.ts';

const to = path.resolve(import.meta.dirname, '..', '.mod', 'muwi');
fs.rmSync(to, { recursive: true, force: true });
stageMod(to);
const r = spawnSync('herdr-app', ['check', to], { stdio: 'inherit' });
if (r.error) {
  console.error(`herdr-app 명령이 없어요. 칸은 ${to}에 놓았어요.`);
  process.exit(1);
}
process.exit(r.status ?? 1);
