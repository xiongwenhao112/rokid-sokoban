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

// Sound 存根:记录音效播放
const sfxPlays = [];
globalThis.Sound = class {
  constructor(src) {
    this.src = src;
    this.volume = 1;
  }
  play() {
    sfxPlays.push(this.src);
  }
  destroy() {}
};

// 语音识别存根:验证方向指令、监听启停和后台暂停
const recognitions = [];
globalThis.SpeechRecognition = class {
  constructor() {
    this.starts = 0;
    this.aborts = 0;
    this.active = false;
    this.rejectMode = null;
    recognitions.push(this);
  }
  start() {
    this.starts += 1;
    // rejectMode 模拟宿主拒绝:'throw' = 非交互调用点抛 InvalidStateError
    if (this.rejectMode === 'throw') {
      throw new Error('InvalidStateError');
    }
    if (this.rejectMode === 'error') {
      if (this.onerror) this.onerror({ error: 'not-allowed' });
      return;
    }
    this.active = true;
    if (this.onstart) this.onstart();
  }
  abort() {
    this.aborts += 1;
    const wasActive = this.active;
    this.active = false;
    if (wasActive && this.onend) this.onend();
  }
  emitResult(transcript) {
    if (this.onresult) {
      this.onresult({
        resultIndex: 0,
        results: [[{ transcript }]],
      });
    }
  }
};

// wx 存根:模拟本地存储,供页面代码使用并供断言检查
const __store = {};
globalThis.__wxStub = {
  getStorageSync: (k) => __store[k],
  setStorageSync: (k, v) => {
    __store[k] = v;
  },
  removeStorageSync: (k) => {
    delete __store[k];
  },
};

const inkPath = fileURLToPath(new URL('../pages/game/index.ink', import.meta.url));
const src = readFileSync(inkPath, 'utf8');
const match = src.match(/<script setup>([\s\S]*?)<\/script>/);
if (!match) {
  console.log('FAIL: cannot extract <script setup> from index.ink');
  process.exit(1);
}

// 页面里的相对导入是相对 pages/game/ 的,抽到 test/ 目录后重写为 ../lib/;
// 'wx' 模块在 Node 中不存在,替换为存根
const code = match[1]
  .replace(/from '\.\.\/\.\.\/lib\//g, "from '../lib/")
  .replace("import wx from 'wx';", 'const wx = globalThis.__wxStub;');
const extractedPath = fileURLToPath(new URL('./_page.extracted.mjs', import.meta.url));
writeFileSync(extractedPath, code, 'utf8');

const page = (await import('./_page.extracted.mjs')).default;
page.setData = function (obj, cb) {
  Object.assign(this.data, obj);
  if (cb) cb();
};

const key = (code) => ({ code, prevented: false, preventDefault() { this.prevented = true; } });
const SIGN_KEY = 'sokoban.verticalSign';
const FAKE_POSE = { yaw: 0, pitch: 0, roll: 0, up: { x: 0, y: 1, z: 0 } };

console.log('[page smoke]');

// Node 环境无 AbsoluteOrientationSensor => 应自动进入按键模式
page.onLoad({});
check('boot to ready', page.data.phase === 'ready');
check('fallback keys mode', page.data.mode === 'keys');
check('voice control available', page.data.voiceSupported === true && page.data.voiceStatus === '待命');
check('intro panel visible on ready', page.data.introShow === true && page.data.introAction.length > 0);
check('level 1 loaded', page.data.levelNo === '01' && page.data.levelName === 'INTRO');
check('board sized', page.data.boardW > 0 && page.data.boardH > 0 && page.data.cell >= 30);
check('walls rendered', page.data.wallCells.length > 0);
check('one box one target', page.data.boxViews.length === 1 && page.data.targetCells.length === 1);

// 开始游戏(按键模式:无校准倒计时,直接开始)
let e = key('Enter');
page.onKeyUp(e);
check('enter starts game', page.data.phase === 'play' && e.prevented);
check('intro hides in play', page.data.introShow === false);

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
check('progress saved on level change', __store['sokoban.level'] === 2);
check('win sfx played', sfxPlays.some((p) => p.indexOf('win.wav') >= 0));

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
check('blocked sfx played', sfxPlays.some((p) => p.indexOf('blocked.wav') >= 0));

// 撤销恢复
const movesBefore = page.data.movesText;
page.onKeyUp(key('Enter'));
check('undo after moves', page.data.statusText === '已撤销一步' && page.data.movesText !== movesBefore);

// 语音控制:进关后自动监听,"向上"与镜腿移动走同一条游戏逻辑
page.onLoad({ level: 1 });
page.onKeyUp(key('Enter'));
await sleep(20);
const voice = recognitions.at(-1);
check('voice starts listening in play', voice && voice.starts > 0 && page.data.voiceListening === true);
const beforeVoiceTy = page.data.playerView.ty;
voice.emitResult('向上');
check(
  'voice up moves player',
  page.data.playerView.ty === beforeVoiceTy - page.data.cell && page.data.voiceStatus === '识别:上'
);
voice.emitResult('今天天气');
check('voice ignores non-direction', page.data.voiceDir === 'NONE' && page.data.voiceStatus === '请说 上/下/左/右');

// 同音字容错:「右」常被识别成「有」;长句里的常用字不应误触发
const beforeHomophoneTx = page.data.playerView.tx;
voice.emitResult('有');
check('homophone 有 moves right', page.data.playerView.tx === beforeHomophoneTx + page.data.cell);
const beforeLongTx = page.data.playerView.tx;
voice.emitResult('我没有听清楚');
check('long sentence with 有 ignored', page.data.playerView.tx === beforeLongTx && page.data.voiceDir === 'NONE');
voice.emitResult('右边');
check('右边 still works', page.data.playerView.tx === beforeLongTx + page.data.cell);

// 语音指令:撤销 / 重开本关 / 重新游戏(游戏中均可用)
const movesBeforeUndo = page.data.movesText;
voice.emitResult('撤销');
check('voice undo works', page.data.voiceDir === 'UNDO' && page.data.movesText !== movesBeforeUndo);
voice.emitResult('重来');
check('voice replay level works', page.data.voiceDir === 'REPLAY' && page.data.movesText === '000');
page.onLoad({ level: 2 });
page.onKeyUp(key('Enter'));
await sleep(20);
const voice2 = recognitions.at(-1);
voice2.emitResult('重新游戏');
check('voice restart game works in play', page.data.levelNo === '01');
const voiceNow = recognitions.at(-1);
const abortsBeforeBlur = voiceNow.aborts;
const startsBeforeBlur = voiceNow.starts;
page.onHostBlur();
check('voice pauses on host blur', voiceNow.aborts > abortsBeforeBlur && page.data.voiceListening === false);
page.onHostFocus();
await sleep(20);
check('voice resumes on host focus', voiceNow.starts > startsBeforeBlur && page.data.voiceListening === true);

// 同音字容错:ASR 常把「右」听成「有/又/游」,但常用双字词不能误触发
check('voice homophone 有 => right', page.voiceDirection('有') === 'right');
check('voice homophone 又/游 => right', page.voiceDirection('又') === 'right' && page.voiceDirection('游') === 'right');
check('voice homophone 做/坐 => left', page.voiceDirection('做') === 'left' && page.voiceDirection('坐') === 'left');
check('voice homophone 尚 => up, 夏 => down', page.voiceDirection('尚') === 'up' && page.voiceDirection('夏') === 'down');
check('voice tolerates 语气词 右啊', page.voiceDirection('右啊') === 'right');
check('voice strong 右边/往右 => right', page.voiceDirection('右边') === 'right' && page.voiceDirection('往右') === 'right');
check(
  'voice rejects common words',
  page.voiceDirection('工作') === null && page.voiceDirection('没有') === null && page.voiceDirection('游戏') === null
);

// 宿主拒绝(非交互调用点)时应退避熔断,不刷错误;单击镜腿可恢复
page.onLoad({ level: 1 });
page.onKeyUp(key('Enter'));
await sleep(20);
const v2 = recognitions.at(-1);
v2.abort();
v2.rejectMode = 'throw';
page.startVoiceRecognition();
page.startVoiceRecognition();
check('voice breaks circuit after repeated rejects', page.data.voiceStatus === '单击镜腿开启');
const startsAfterBreak = v2.starts;
page.startVoiceRecognition();
page.startVoiceRecognition();
check('no retry storm after circuit break', v2.starts === startsAfterBreak);
v2.rejectMode = null;
page.onKeyUp(key('Enter')); // 单击镜腿:交互调用点,解除熔断并重启
check(
  'single click re-arms voice',
  v2.starts > startsAfterBreak && page.data.voiceListening === true && page.data.voiceStatus === '聆听中'
);

// 指定关卡启动 + 进度续玩
page.onLoad({ level: 3 });
check('query level start', page.data.levelNo === '03' && page.data.levelName === 'TRIPLET');
page.onLoad({});
check('resume from saved progress', page.data.levelNo === '03');
page.onLoad({ level: 99 });
check('bad query falls back to progress', page.data.levelNo === '03');

// ---- 头控模式:校准倒计时 + 首次低头校准(手动切 head 模式,注入姿态基线) ----
page.onLoad({});
page.data.mode = 'head';
page.lastPose = FAKE_POSE; // 模拟已收到姿态数据

e = key('Enter');
page.onKeyUp(e);
check('head start enters calib', page.data.phase === 'calib' && e.prevented);
check('countdown in intro panel at 3', page.data.introShow === true && page.data.introAction.indexOf('校准中 3') === 0);

e = key('Enter'); // 倒计时期间输入被忽略
page.onKeyUp(e);
check('input ignored during calib', page.data.phase === 'calib' && e.prevented);

await sleep(1150);
check('countdown ticks to 2', page.data.introAction.indexOf('校准中 2') === 0);

await sleep(2200); // 累计约 3.3s:首次使用,进入低头校准
check('calib finishes into probe', page.data.phase === 'probe');
check('probe stays in same intro panel', page.data.introShow === true && page.data.introAction === '请低头看向地面');

e = key('Enter'); // 低头校准期间输入被忽略
page.onKeyUp(e);
check('input ignored during probe', page.data.phase === 'probe' && e.prevented);

// 模拟低头:原始垂直信号 +12,连续 3 帧
page.probeDetect(12);
page.probeDetect(12);
check('probe needs consecutive frames', page.data.phase === 'probe');
page.probeDetect(12);
check('probe learns sign and starts', page.data.phase === 'play');
check('probe stored sign -1', __store[SIGN_KEY] === -1);
check('probe done hint', page.data.statusText.indexOf('方向校准完成') === 0);

// 游戏中单击 => 2 秒重新校准:用顶部横幅倒计时,不弹面板
e = key('Enter');
page.onKeyUp(e);
check(
  'recenter uses banner countdown',
  page.data.phase === 'calib' &&
    page.data.introShow === false &&
    page.data.guideShow === true &&
    page.data.guideText.indexOf('校准中 2') === 0
);

// 校准中切后台 => 回到开始页(介绍面板重新显示)
page.onHide();
check('hide during calib returns to ready', page.data.phase === 'ready' && page.data.introShow === true);

// ---- 已学习方向:再次开始跳过低头校准 ----
page.onLoad({});
page.data.mode = 'head';
page.lastPose = FAKE_POSE;
page.onKeyUp(key('Enter'));
await sleep(3400);
check('stored sign skips probe', page.data.phase === 'play');

// ---- 每关开局校准(头控模式,顶部横幅倒计时) ----
page.nextLevel();
check(
  'head next level enters calib',
  page.data.phase === 'calib' &&
    page.data.introShow === false &&
    page.data.guideText.indexOf('校准中 3') === 0
);
await sleep(3400);
check('level-start calib finishes into play', page.data.phase === 'play');

// ---- 宿主焦点:失焦暂停头控 ----
page.onHostBlur();
check('host blur locks head input', page.hostFocused === false && page.data.headReady === false);
page.onHostFocus();
check('host focus restores', page.hostFocused === true);

page.onLoad({});
page.data.mode = 'head';
page.lastPose = FAKE_POSE;
page.onKeyUp(key('Enter'));
page.onHostBlur();
check('host blur during calib returns to ready', page.data.phase === 'ready' && page.data.introShow === true);
page.onHostFocus();

// ---- 开始页后滑:重置方向校准 ----
page.onLoad({});
page.data.mode = 'head';
e = key('ArrowDown');
page.onKeyUp(e);
check('ready reset clears stored sign', !(SIGN_KEY in __store) && e.prevented);
check('reset hint shown', page.data.introHint.indexOf('已重置方向校准') === 0);

// ---- 开始页前滑:清除进度,从第 1 关开始 ----
page.onLoad({ level: 4 });
check('level 4 loaded before reset', page.data.levelNo === '04');
e = key('ArrowUp');
page.onKeyUp(e);
check(
  'ready swipe-forward restarts whole game',
  page.data.levelNo === '01' && page.data.introHint.indexOf('已重置进度') === 0 && e.prevented
);

// ---- 中央提示横幅状态机 ----
page.showGuide('need', '校准中 2', '');
check('guide banner shows', page.data.guideShow === true && page.data.guideDone === false && page.data.guideText === '校准中 2');
page.showGuide('done', '自动校准', '');
check('guide done state', page.data.guideShow === true && page.data.guideDone === true && page.data.guideText === '自动校准');
await sleep(1000);
check('guide auto hides after done', page.data.guideShow === false && page.data.guideText === '');

// 全部通关后,单击或语音“重新游戏”都从第 1 关重新开始
page.data.mode = 'keys';
page.data.phase = 'clear';
page.onKeyUp(key('Enter'));
check('clear screen restarts game', page.data.phase === 'play' && page.data.levelNo === '01' && page.data.movesText === '000');
page.data.phase = 'clear';
page.onVoiceResult({ resultIndex: 0, results: [[{ transcript: '重新游戏' }]] });
check('voice restarts game', page.data.phase === 'play' && page.data.levelNo === '01' && page.data.movesText === '000');

// 生命周期清理不抛错
page.onHide();
page.onShow();
page.onUnload();
check('lifecycle cleanup ok', true);

console.log('');
console.log(passed + ' passed, ' + failed + ' failed');
process.exit(failed > 0 ? 1 : 0);
