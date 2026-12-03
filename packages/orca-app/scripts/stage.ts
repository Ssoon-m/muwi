// 저장소의 Orca 플러그인을 muwi setup과 같은 자리(~/.muwi/.orca-plugin, $MUWI_DIR이 있으면 그 아래)에 놓는다.
// Orca에 개발 폴더로 알려 두었으면 Orca가 바뀐 파일을 보고 다시 불러온다. 화면은 orca plugin shot local.muwi --panel graph로 본다.
//   node packages/orca-app/scripts/stage.ts
import os from 'node:os';
import path from 'node:path';
import { pluginDir, stagePlugin } from '../src/plugin.ts';

console.log(stagePlugin(pluginDir(process.env.MUWI_DIR || path.join(os.homedir(), '.muwi'))));
