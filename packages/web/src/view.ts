// 웹 보기: 코어의 보기 규격(@muwi/core/plugins의 View)을 브라우저로 채운다.
//   그래프 칸은 Herdr 앱과 같은 것(@muwi/graph의 main.js)을 로컬 서버가 브라우저에 내놓는다 (muwi web).
//   터미널 앱(Herdr, Orca) 없이 아무 터미널에서 일해도 그래프를 볼 수 있고, T3 Code처럼 브라우저 패널이 있는 앱에서도 연다.
//   Herdr·Orca 패키지도 이 보기를 함께 붙여서, 어느 패키지를 깔았든 muwi web이 된다.
//   모든 muwi 명령(훅 포함)이 보기를 불러오므로, 서버 모듈(http, 그래프 칸)은 muwi web을 칠 때만 불러온다
import fs from 'node:fs';
import path from 'node:path';
import type { View } from '@muwi/core/plugins';
import { olderThan } from '@muwi/core/setup';
import { readState, releaseServer, serverAlive } from './state.ts';

const HELP = `  웹 보기
  muwi web [--no-open]   그래프를 브라우저로 봐요. 서버가 없으면 뒤에서 띄워요 (이 컴퓨터에서만 열리는 주소)
  muwi web --status      서버가 떠 있는지와 주소
  muwi web stop          서버를 꺼요`;

function ownVersion(): string | undefined {
  try {
    return JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, '..', 'package.json'), 'utf8')).version;
  } catch {
    return undefined;
  }
}

const webView: View = {
  name: '웹 보기',
  package: '@muwi/web',
  commands: { web: async (argv, dir) => (await import('./web.ts')).cmdWeb(argv, dir) },
  help: HELP,
  // setup이 무언가를 돌려줘야 setup --remove가 remove를 부른다 (뒤에서 도는 서버를 끄려고)
  setup: o => {
    if (o.report) {
      o.log('  웹 보기: muwi web으로 그래프를 브라우저에서 봐요 (이 컴퓨터에서만 열리는 주소).');
      const s = readState(o.dir);
      const current = s?.pid && serverAlive(s) ? ownVersion() : undefined;
      if (s?.version && current && olderThan(s.version, current)) {
        o.log(`  웹 보기: 떠 있는 서버(${s.version})가 옛 판이에요. 새 판(${current})으로 바꾸려면 muwi web을 실행해요.`);
      }
    }
    return { server: 'muwi web' };
  },
  // 웹 보기가 없던 판에서 올리고 setup을 다시 하지 않았어도(setup.json에 적혀 있지 않다) 서버는 끝내야 한다
  removeAlways: true,
  remove: (_installed, o) => {
    // 서버는 .web.json의 pid가 자기가 아니면 1분 안에 스스로 끝난다. 기다리지 않고 끝나게 하려고 pid만 지운다.
    // 적지 못해도(읽기 전용, 다른 프로그램이 파일을 잡았다) 나머지 제거는 이어 간다: 서버는 muwi 명령이 없어진 것을 보고 2분 안에 끝난다
    try {
      let unlocked = false;
      const alive = releaseServer(o.dir, 30_000, {
        busy: () => o.log('  웹 보기 서버를 띄우거나 끄는 중이라 끝나기를 기다려요 (30초까지).'),
        unlocked: () => {
          unlocked = true;
        },
      });
      if (alive || unlocked) o.log(unlocked ? '  웹 보기 서버는 2~3분 안에 꺼져요.' : '  웹 보기 서버는 1분 안에 꺼져요.');
    } catch (e) {
      o.log(`  웹 보기 서버에 끝나라고 적지 못했어요 (${(e as Error)?.message ?? e}). 서버는 2분 안에 스스로 꺼져요.`);
    }
  },
};

export default webView;
