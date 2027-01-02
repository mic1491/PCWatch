// 跑全部的模擬測試：node test/run.mjs。失敗的項目在 GitHub 上會直接標出來
import { run } from 'node:test'; import { spec } from 'node:test/reporters'; import path from 'node:path'; import { ROOT } from './lib.mjs';
let bad = 0;
run({ files: ['server.test.mjs', 'unix.test.mjs', 'ps.test.mjs'].map((f) => path.join(ROOT, 'test', f)), concurrency: 1 })
  .on('test:fail', (d) => { bad++; process.exitCode = 1; const e = d.details && d.details.error; console.log(`::error title=${d.name}::${String((e && (e.cause && e.cause.message || e.message)) || '').slice(0, 1500).replace(/%/g, '%25').replace(/\r?\n/g, '%0A')}`); })
  .on('end', () => console.log(bad ? `失敗 ${bad} 項` : '全部通過')).compose(new spec()).pipe(process.stdout);
