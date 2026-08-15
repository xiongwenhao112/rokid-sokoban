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

// Sound 存根:记录音效播放。__soundAcceptPrefix 可模拟真机只接受某种路径写法
const sfxPlays = [];
globalThis.__soundAcceptPrefix = null;
globalThis.Sound = class {
  constructor(src) {
    if (globalThis.__soundAcceptPrefix && String(src).indexOf(globalThis.__soundAcceptPrefix) !== 0) {
      throw new Error('unsupported path: ' + src);
    }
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

// AudioPlayer 存根:记录氛围音播放/暂停
const ambientLog = [];
globalThis.__AudioPlayerStub = class {
  constructor() {
    this.src = '';
    this.loop = false;
    this.volume = 1;
    this.playing = false;
  }
  play() {
    this.playing = true;
    ambientLog.push('play');
  }
  pause() {
    this.playing = false;
    ambientLog.push('pause');
  }
  stop() {
    this.playing = false;
  }
  destroy() {}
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
  .replace("import wx from 'wx';", 'const wx = globalThis.__wxStub;')
  .replace(
    /import \{[^}]*\} from 'audio';/,
    'const SoundModule = globalThis.Sound; const AudioPlayerModule = globalThis.__AudioPlayerStub;'
  )
  // Node 无法 import .wav,替换成路径字符串常量(等价于打包器解析后的结果)
  .replace(/import (\w+) from '(\.\.\/\.\.\/assets\/sfx\/[\w.-]+)';/g, (_m, name, p) => {
    return 'const ' + name + " = '" + p.replace('../../', '/') + "';";
  });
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
check('boot straight into play (zero click)', page.data.phase === 'play');
check('fallback keys mode', page.data.mode === 'keys');
// 零点击进入后语音已自动尝试开启,状态为「聆听中」(或被拒时的引导态)
check('voice control available', page.data.voiceSupported === true && page.data.voiceStatus === '聆听中');
check('level 1 loaded', page.data.levelNo === '01' && page.data.levelName === 'INTRO');
check('board sized', page.data.boardW > 0 && page.data.boardH > 0 && page.data.cell >= 30);
// 棋子留白必须是按格子算出的像素:用百分比会相对棋盘宽度计算,把棋子压没
check(
  'piece padding is pixel-based and leaves visible body',
  typeof page.data.piecePad === 'number' &&
    page.data.piecePad >= 2 &&
    page.data.cell - page.data.piecePad * 2 >= 8
);
check('walls rendered', page.data.wallCells.length > 0);
check('one box one target', page.data.boxViews.length === 1 && page.data.targetCells.length === 1);

// 按键模式:后滑(ArrowDown)顺时针转向 up -> right
let e = key('ArrowDown');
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
// 音效开关:每步都会响的走步/推箱/撤销音默认关闭,按键反馈与关键事件保留
{
  const before = sfxPlays.length;
  page.playSfx('move');
  page.playSfx('push');
  page.playSfx('undo');
  check('frequent sfx muted by default', sfxPlays.length === before);
  page.playSfx('key');
  check('key feedback sfx enabled', sfxPlays.length === before + 1);
  page.playSfx('goal');
  page.playSfx('deadlock');
  check('event sfx enabled', sfxPlays.length === before + 3);
}
check('audio status reported', page.data.audioStatus === '就绪');
check('sfx uses official relative path first', page.sfxPrefix === '../../assets/sfx/');

// 路径回退:宿主只认根绝对路径时应自动切换过去
globalThis.__soundAcceptPrefix = '/assets/sfx/';
page.sfx = null;
page.sfxPrefix = null;
page.initSfx();
check(
  'sfx falls back to absolute path',
  page.data.audioStatus === '就绪' && page.sfxPrefix === '/assets/sfx/'
);

// 全部写法都不被接受时,如实显示加载失败
globalThis.__soundAcceptPrefix = 'file:///nope/';
page.sfx = null;
page.sfxPrefix = null;
page.initSfx();
check('sfx reports failure when no path works', page.data.audioStatus === '加载失败');

globalThis.__soundAcceptPrefix = null;
page.sfx = null;
page.sfxPrefix = null;
page.initSfx();

// 氛围音:随进入游戏自动播放,可语音开关并持久化
check('ambient starts with game', ambientLog.includes('play'));
page.setAmbient(false);
check('ambient can be muted', page.ambientOn === false && __store['sokoban.ambient'] === 0 && ambientLog.at(-1) === 'pause');
page.setAmbient(true);
check('ambient can be resumed', page.ambientOn === true && __store['sokoban.ambient'] === 1 && ambientLog.at(-1) === 'play');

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

// ---- 头控模式:开局即校准(零点击)+ 首次低头校准 ----
page.onLoad({});
page.data.mode = 'head';
page.lastPose = FAKE_POSE; // 模拟已收到姿态数据
page.beginSession();       // 等价于 head 模式下 onLoad 的自动开局

check('head session enters calib without click', page.data.phase === 'calib');
check(
  'countdown shows big centered number',
  page.data.guideShow === true && page.data.guideBig === true && page.data.guideText === '3' && page.data.guideSub.indexOf('请目视前方') === 0
);

e = key('Enter'); // 倒计时期间单击被忽略
page.onKeyUp(e);
check('click ignored during calib', page.data.phase === 'calib' && e.prevented);

await sleep(1150);
check('countdown ticks to 2', page.data.guideText === '2' && page.data.guideBig === true);

await sleep(2200); // 累计约 3.3s:首次使用,进入低头校准
check('calib finishes into probe', page.data.phase === 'probe');
check('probe prompts on banner', page.data.guideShow === true && page.data.guideText === '请低头看向地面');

// 模拟低头:原始垂直信号 +12,连续 3 帧
page.probeDetect(12);
page.probeDetect(12);
check('probe needs consecutive frames', page.data.phase === 'probe');
page.probeDetect(12);
check('probe learns sign and starts', page.data.phase === 'play');
check('probe stored sign -1', __store[SIGN_KEY] === -1);
check('probe done hint', page.data.statusText.indexOf('方向校准完成') === 0);

// 游戏中单击 => 2 秒重新校准:顶部横幅倒计时,棋盘保持可见
e = key('Enter');
page.onKeyUp(e);
check(
  'recenter uses centered countdown',
  page.data.phase === 'calib' && page.data.guideShow === true && page.data.guideText === '2' && page.data.guideBig === true
);

// 校准中切后台 => 回到开始页(介绍面板重新显示)
// 校准中切后台:回到前台自动重新校准,不再退回开始页
page.onHide();
check('hide during calib schedules restart', page.needRestartSession === true);
page.onShow();
check('show after interrupted calib recalibrates', page.data.phase === 'calib' && page.needRestartSession !== true);

// ---- 已学习方向:再次开局跳过低头校准 ----
page.onLoad({});
page.data.mode = 'head';
page.lastPose = FAKE_POSE;
page.beginSession();
await sleep(3400);
check('stored sign skips probe', page.data.phase === 'play');

// ---- 每关开局校准(头控模式,顶部横幅倒计时) ----
page.nextLevel();
check(
  'head next level enters calib',
  page.data.phase === 'calib' && page.data.guideText === '3' && page.data.guideBig === true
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
page.beginSession();
page.onHostBlur();
check('host blur during calib schedules restart', page.needRestartSession === true);
page.onHostFocus();
check('host focus recalibrates', page.data.phase === 'calib');

// ---- 开局倒计时期间:后滑重置方向校准 ----
page.onLoad({});
page.data.mode = 'head';
page.beginSession();
e = key('ArrowDown');
page.onKeyUp(e);
check('calib swipe-back clears stored sign', !(SIGN_KEY in __store) && e.prevented);
check('reset hint shown', page.data.statusText.indexOf('已重置方向') === 0);

// ---- 开局倒计时期间:前滑清除进度,从第 1 关开始 ----
page.onLoad({ level: 4 });
check('level 4 loaded before reset', page.data.levelNo === '04');
page.data.mode = 'head';
page.beginSession();
e = key('ArrowUp');
page.onKeyUp(e);
check(
  'calib swipe-forward restarts whole game',
  page.data.levelNo === '01' && page.data.statusText.indexOf('已重置进度') === 0 && e.prevented
);

// ---- 顶部提示横幅状态机 ----
page.cancelCalibration(); // 清掉上一段残留的倒计时,避免干扰横幅断言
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

// ---- 选关页:解锁、光标移动、锁定拦截、语音选关 ----
// 先清掉前面流程写下的解锁/成绩记录,从"全新玩家"状态开始测
delete __store['sokoban.unlocked'];
delete __store['sokoban.best'];
delete __store['sokoban.level'];
page.onLoad({});
page.data.mode = 'head';
page.openSelect();
check('select opens with 10 cards', page.data.phase === 'select' && page.data.levelCards.length === 10);
check('only level 1 unlocked initially', page.data.levelCards[0].locked === false && page.data.levelCards[1].locked === true);
check('locked card shows in info', page.data.levelCards[9].locked === true);

// 左右摇头移动光标(第 1 关 → 右 → 第 2 关)
page.moveSelect('right');
check('head right moves cursor', page.data.selectIndex === 1);
check('cursor focus flag follows', page.data.levelCards[1].focus === true && page.data.levelCards[0].focus === false);
page.moveSelect('left');
check('head left moves back', page.data.selectIndex === 0);
// 上下换行:第 1 关 → 下 → 第 6 关
page.moveSelect('down');
check('up/down switches row', page.data.selectIndex === 5);
page.moveSelect('up');
check('row switch is reversible', page.data.selectIndex === 0);

// 选中未解锁关卡时应被拦截,不进入游戏
page.refreshSelectCursor(4);
page.confirmSelect();
check('locked level blocked', page.data.phase === 'select' && page.data.selectInfo.indexOf('还锁着') > 0);

// 选中已解锁关卡:载入该关并开局(head 模式会先走校准倒计时)
page.refreshSelectCursor(0);
page.confirmSelect();
check(
  'unlocked level enters game',
  page.data.levelNo === '01' && (page.data.phase === 'calib' || page.data.phase === 'play')
);
page.cancelCalibration();

// 通关后解锁下一关并记录最佳成绩
page.recordClear(0, 12, 5);
check('clearing unlocks next level', page.unlocked === 2);
check('best score recorded', page.best['1'].m === 12 && page.best['1'].p === 5);
page.recordClear(0, 20, 8);
check('worse score does not overwrite', page.best['1'].m === 12);
page.openSelect();
check('cleared card shows best', page.data.levelCards[0].best === '12' && page.data.levelCards[1].locked === false);
check('progress text updated', page.data.unlockedText === '1/10');

// 中文数字语音选关
page.onLoad({});
page.onKeyUp(key('Enter'));
await sleep(20);
const voice3 = recognitions.at(-1);
voice3.emitResult('第二关');
check('voice picks unlocked level', page.data.levelNo === '02');
voice3.emitResult('第九关');
check('voice rejects locked level', page.data.levelNo === '02' && page.data.voiceStatus.indexOf('未解锁') > 0);
voice3.emitResult('选关');
check('voice opens select', page.data.phase === 'select');
voice3.emitResult('返回');
check('voice leaves select', page.data.phase !== 'select');

// 生命周期清理不抛错
page.onHide();
page.onShow();
page.onUnload();
check('lifecycle cleanup ok', true);

console.log('');
console.log(passed + ' passed, ' + failed + ' failed');
process.exit(failed > 0 ? 1 : 0);
