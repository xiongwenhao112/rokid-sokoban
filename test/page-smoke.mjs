// 页面逻辑冒烟测试:抽取 index.ink 的 <script setup> 在 Node 中驱动完整游戏流程
// 运行: node test/page-smoke.mjs
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

let passed = 0;
let failed = 0;

function check(name, cond, detail) {
  if (cond) {
    passed += 1;
    console.log('  ok  ' + name);
  } else {
    failed += 1;
    console.log('  FAIL ' + name + (detail ? ' -- ' + detail : ''));
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

const inkPath = fileURLToPath(new URL('../pages/game/index.ink', import.meta.url));
const src = readFileSync(inkPath, 'utf8');
const match = src.match(/<script setup>([\s\S]*?)<\/script>/);
if (!match) {
  console.log('FAIL: cannot extract <script setup> from index.ink');
  process.exit(1);
}

// 页面里的相对导入是相对 pages/game/ 的,抽到 test/ 目录后重写为 ../lib/
const code = match[1].replace(/from '\.\.\/\.\.\/lib\//g, "from '../lib/");
const extractedPath = fileURLToPath(new URL('./_page.extracted.mjs', import.meta.url));
writeFileSync(extractedPath, code, 'utf8');

const page = (await import('./_page.extracted.mjs')).default;
page.setData = function (obj, cb) {
  Object.assign(this.data, obj);
  if (cb) cb();
};

const key = (code) => ({ code, prevented: false, preventDefault() { this.prevented = true; } });

console.log('[page smoke]');

// Node 环境无 AbsoluteOrientationSensor => 应自动进入按键模式
page.onLoad({});
check('boot to ready', page.data.phase === 'ready');
check('fallback keys mode', page.data.mode === 'keys');
check('level 1 loaded', page.data.levelNo === '01' && page.data.levelName === 'INTRO');
check('board sized', page.data.boardW > 0 && page.data.boardH > 0 && page.data.cell >= 30);
check('walls rendered', page.data.wallCells.length > 0);
check('one box one target', page.data.boxViews.length === 1 && page.data.targetCells.length === 1);

// 开始游戏
let e = key('Enter');
page.onKeyUp(e);
check('enter starts game', page.data.phase === 'play' && e.prevented);

// 按键模式:后滑(ArrowDown)顺时针转向 up -> right
e = key('ArrowDown');
page.onKeyUp(e);
check('rotate to right', page.data.facing === 'right' && e.prevented);

// 前滑(ArrowUp)前进:推箱子入目标点 => 过关
const beforeTx = page.data.playerView.tx;
e = key('ArrowUp');
page.onKeyUp(e);
check('step moved player', page.data.playerView.tx === beforeTx + page.data.cell);
check('box on target', page.data.boxViews[0].onTarget === true);
check('counters updated', page.data.movesText === '001' && page.data.pushesText === '001');

await sleep(350);
check('win phase after delay', page.data.phase === 'win');
check('win stats', page.data.winMoves === '001' && page.data.winPushes === '001');

// 进入第 2 关
e = key('Enter');
page.onKeyUp(e);
check('next level starts', page.data.phase === 'play' && page.data.levelNo === '02');
check('moves reset', page.data.movesText === '000');

// 空撤销
e = key('Enter'); // keys 模式下单击 = 撤销
page.onKeyUp(e);
check('undo on empty stack', page.data.statusText === '没有可撤销的步骤');

// 撞墙:面向上走到头
page.data.facing = 'up';
let guard = 0;
while (page.data.statusText !== 'BLOCKED' && guard < 10) {
  page.onKeyUp(key('ArrowUp'));
  guard += 1;
}
check('wall reports BLOCKED', page.data.statusText === 'BLOCKED', 'guard=' + guard);

// 撤销恢复
const movesBefore = page.data.movesText;
page.onKeyUp(key('Enter'));
check('undo after moves', page.data.statusText === '已撤销一步' && page.data.movesText !== movesBefore);

// 指定关卡启动
page.onLoad({ level: 3 });
check('query level start', page.data.levelNo === '03' && page.data.levelName === 'CORRIDOR');
page.onLoad({ level: 99 });
check('bad query level falls back', page.data.levelNo === '01');

// 生命周期清理不抛错
page.onHide();
page.onShow();
page.onUnload();
check('lifecycle cleanup ok', true);

console.log('');
console.log(passed + ' passed, ' + failed + ' failed');
process.exit(failed > 0 ? 1 : 0);
