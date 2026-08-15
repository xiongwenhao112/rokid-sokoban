<script type="application/json" def>
{
  "navigationBarTitleText": "推箱子"
}
</script>

<!--
  沉浸式 AIUI:这里刻意不声明 description / schema.data。
  一旦声明,页面会被当作对话流里的"页面级 tool",以卡片形态嵌在消息流中,
  底部保留语音输入条、需要双击才能进入全屏。去掉后由 AGENTS.md 的描述
  直接调起整个 agent,启动即全屏(与官方斗地主沉浸式示例一致)。
  起始关卡仍可通过 onLoad(query) 的 level 参数传入。
-->


<script setup>
import wx from 'wx';
// 官方示例用模块导入;部分宿主同时挂在全局,下面做兜底
import { Sound as SoundModule, AudioPlayer as AudioPlayerModule } from 'audio';
import {
  LEVELS,
  parseLevel,
  tryMove,
  snapshot,
  restore,
  isTarget,
  isCornerDeadlock,
  hasDeadlockedBox,
} from '../../lib/sokoban.js';
import {
  quatToPose,
  createHeadController,
  averageEuler,
  DIR_DELTA,
} from '../../lib/headctl.js';

const BOARD_MAX_W = 318;  // 480 - 左右安全边距 - 左侧玩法栏(118) - 间距
const BOARD_MAX_H = 266;
const MAX_CELL = 34;
const SENSOR_HZ = 60;
const HUD_MS = 150;
const UNDO_LIMIT = 200;
const CALIB_SECONDS_START = 3;    // 开局校准倒计时(秒)
const CALIB_SECONDS_RECENTER = 2; // 游戏中重新校准倒计时(秒)
const CALIB_SAMPLE_MAX = 240;     // 校准期间姿态采样上限
const SIGN_STORE_KEY = 'sokoban.verticalSign'; // 低头校准结果的本地存储键
const LEVEL_STORE_KEY = 'sokoban.level';       // 进度(当前关卡,1 起)的本地存储键
const UNLOCK_STORE_KEY = 'sokoban.unlocked';   // 已解锁到第几关(1 起,第 1 关始终解锁)
const BEST_STORE_KEY = 'sokoban.best';         // 每关最佳步数 { "1": {m,p} }
const SELECT_COLS = 5;                         // 选关页每行 5 个
// 音频路径:官方 Sound 示例用的是相对页面文件的路径(首选),
// 其次才是项目根绝对路径(需固件 v0.16.0+)。逐个尝试,哪个能构造成功用哪个。
const SFX_NAMES = ['move', 'push', 'goal', 'win', 'blocked', 'undo', 'calib', 'deadlock'];

// 音效开关:眼镜是佩戴设备,声音要克制。默认只保留"信息量大且不频繁"的几个,
// 每步都会响的走步/推箱音默认关闭。改这里即可增减,不必动播放逻辑。
const SFX_ENABLED = {
  move: false,     // 走一步(每步都响,太吵)
  push: false,     // 推箱子(同上)
  goal: true,      // 箱子入位:核心正反馈
  win: true,       // 过关
  blocked: true,   // 撞墙:告诉用户是墙挡着,不是头控没识别
  undo: false,     // 撤销
  calib: false,    // 校准完成(已有居中提示)
  deadlock: true,  // 死锁警示:此时本关已无解,必须让用户知道
  key: true,       // 镜腿按键反馈(复用 move 音,兼作交互门诊断)
};
const PATH_PREFIXES = ['../../assets/sfx/', '/assets/sfx/', 'assets/sfx/'];

function sfxCandidates(name) {
  const file = name + '.wav';
  return PATH_PREFIXES.map((prefix) => prefix + file);
}
const AMBIENT_VOLUME = 0.3;    // 氛围垫音:轻,但要能听见
const SFX_VOLUME = 1;          // 眼镜扬声器小、离耳远,音效走满量程
const AMBIENT_STORE_KEY = 'sokoban.ambient'; // 氛围音开关偏好

// 构造器:优先模块导出,回退到全局注册
const SoundCtor = SoundModule || (typeof Sound !== 'undefined' ? Sound : null);
const AudioPlayerCtor =
  AudioPlayerModule || (typeof AudioPlayer !== 'undefined' ? AudioPlayer : null);
const PROBE_TRIGGER_DEG = 10;     // 低头校准:视为"低头"的偏角
const PROBE_FRAMES = 3;           // 低头校准:连续满足帧数
const PROBE_TIMEOUT_MS = 6000;    // 低头校准:超时后用默认方向
const KEY_ORDER = ['up', 'right', 'down', 'left'];

const DIR_LABEL = {
  up: 'UP',
  down: 'DOWN',
  left: 'LEFT',
  right: 'RIGHT',
};

const DIR_CN = {
  up: '上',
  down: '下',
  left: '左',
  right: '右',
};

// 中文数字 → 阿拉伯数字(1–10),用于"玩第三关"这类语音指令
const CN_NUM = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };

function parseLevelNumber(text) {
  const t = String(text || '');
  const digit = t.match(/(\d{1,2})/);
  if (digit) {
    const n = Number(digit[1]);
    return n >= 1 && n <= 99 ? n : null;
  }
  // 十一 / 十二 … 以及 一–十
  const two = t.match(/十([一二三四五六七八九])/);
  if (two) {
    return 10 + CN_NUM[two[1]];
  }
  const one = t.match(/[一二两三四五六七八九十]/);
  if (one) {
    return CN_NUM[one[0]] || null;
  }
  return null;
}

// 语音状态文案(中文,直接显示在控制面板)
const VOICE_TEXT = {
  ready: '待命',
  listening: '聆听中',
  paused: '已暂停',
  unavailable: '不支持',
  retry: '重试中',
  blocked: '单击镜腿开启',
  hint: '请说 上/下/左/右',
};
const VOICE_FAIL_LIMIT = 1;    // 被宿主拒绝一次即熔断,避免反复触发系统提示
const VOICE_RESTART_MS = 800;  // 自动续期延迟(过短会被宿主判为并发请求)


function pad3(value) {
  const n = Math.max(0, Math.floor(value));
  if (n >= 100) {
    return String(n);
  }
  if (n >= 10) {
    return '0' + n;
  }
  return '00' + n;
}

function formatDelta(value) {
  const v = Math.round(value);
  const sign = v < 0 ? '-' : '+';
  const abs = Math.min(99, Math.abs(v));
  return sign + (abs < 10 ? '0' + abs : String(abs));
}

export default {
  data: {
    phase: 'boot',          // boot | calib | probe | play | win | clear
    mode: 'head',           // head | keys
    levelIndex: 0,
    levelName: '',
    levelNo: '01',
    levelTotal: '10',
    movesText: '000',
    pushesText: '000',
    statusText: '',
    deadlock: false,
    boardW: 0,
    boardH: 0,
    cell: 32,
    piecePad: 4,            // 棋子内缩留白(px,按格子尺寸算)
    wallCells: [],
    targetCells: [],
    boxViews: [],
    playerView: { tx: 0, ty: 0 },
    facing: 'up',
    headDir: '',
    headReady: true,        // 就绪点:解锁(可走)时亮
    headYawText: '+00',
    headPitchText: '+00',
    audioStatus: '检测中',  // 音效状态:就绪 / 部分就绪 / 加载失败 / 不可用
    voiceSupported: false,
    voiceListening: false,
    voiceStatus: '未开启',
    voiceText: '',
    voiceDir: '',
    guideShow: false,       // 居中提示是否可见(JS 计算,模板零逻辑)
    guideDone: false,       // done 态(校准完成等,短暂显示)
    guideBig: false,        // 大号模式:校准倒计时的大数字
    guideText: '',          // 主文本(大号模式下是倒计时数字)
    guideSub: '',           // 副文本(如"请目视前方")
    winMoves: '000',
    winPushes: '000',
    levelCards: [],         // 选关页卡片
    selectIndex: 0,         // 选关光标(0 起)
    selectInfo: '',         // 选中关卡的成绩信息
    unlockedText: '0/10',   // 已通关进度
  },

  onLoad(query) {
    // 防御:页面重载时清掉可能残留的定时器,避免孤儿回调改动新一局的状态
    this.cancelCalibration();
    this.cancelProbe();
    if (this.winTimer) {
      clearTimeout(this.winTimer);
      this.winTimer = null;
    }
    if (this.guideTimer) {
      clearTimeout(this.guideTimer);
      this.guideTimer = null;
    }
    this.game = null;
    this.undoStack = [];
    this.sensor = null;
    this.lastPose = null;
    this.lastHudAt = 0;
    this.winTimer = null;
    this.calibTimer = null;
    this.calibSamples = [];
    this.probeTimer = null;
    this.probeHits = 0;
    this.guideTimer = null;
    this.voiceRestartTimer = null;
    this.voiceWanted = false;
    this.voiceStarting = false;
    this.voiceFailStreak = 0;
    this.voiceBlocked = false;
    this.voiceEverStarted = false;
    this.pageVisible = true;
    this.hostFocused = true;
    this.initSfx();
    this.initAmbient();
    const voiceReady = this.setupVoice();

    // 读取已学习的上下方向(首次"低头校准"的结果)
    let storedSign = 0;
    try {
      const v = wx.getStorageSync(SIGN_STORE_KEY);
      if (v === 1 || v === -1) {
        storedSign = v;
      }
    } catch (_error) {}
    this.storedSign = storedSign;
    this.headCtl = createHeadController(storedSign ? { pitchSign: storedSign } : undefined);

    // 解锁进度与每关最佳成绩
    this.unlocked = 1;
    try {
      const u = Math.floor(Number(wx.getStorageSync(UNLOCK_STORE_KEY)));
      if (Number.isFinite(u) && u >= 1 && u <= LEVELS.length) {
        this.unlocked = u;
      }
    } catch (_error) {}
    this.best = {};
    try {
      const b = wx.getStorageSync(BEST_STORE_KEY);
      if (b && typeof b === 'object') {
        this.best = b;
      }
    } catch (_error) {}

    let startLevel = 0;
    let fromQuery = false;
    if (query && query.level) {
      const n = Math.floor(Number(query.level));
      if (Number.isFinite(n) && n >= 1 && n <= LEVELS.length) {
        startLevel = n - 1;
        fromQuery = true;
      }
    }
    if (!fromQuery) {
      // 续玩:读取上次进行到的关卡
      try {
        const saved = Math.floor(Number(wx.getStorageSync(LEVEL_STORE_KEY)));
        if (Number.isFinite(saved) && saved >= 1 && saved <= LEVELS.length) {
          startLevel = saved - 1;
        }
      } catch (_error) {}
    }

    const sensorReady = this.setupSensor();
    this.loadLevel(startLevel);
    this.setData({
      mode: sensorReady ? 'head' : 'keys',
      voiceSupported: voiceReady,
      voiceListening: false,
      voiceStatus: voiceReady ? VOICE_TEXT.ready : VOICE_TEXT.unavailable,
      voiceText: '',
      voiceDir: '',
      statusText: '',
    });
    // 零点击进入:棋盘立即可见,校准用居中倒计时,不再挡一层开始页
    this.beginSession();
    this.playAmbient();
  },

  // 进入一局:头控模式先做开局校准,按键模式直接开玩
  beginSession() {
    if (this.data.mode === 'head') {
      this.beginCalibration(CALIB_SECONDS_START);
    } else {
      this.enterPlay();
    }
  },

  onShow() {
    this.pageVisible = true;
    if (this.sensor && this.data.mode === 'head') {
      try {
        this.sensor.start();
      } catch (_error) {}
    }
    if (this.needRestartSession) {
      this.needRestartSession = false;
      this.beginSession();
    }
    this.startVoiceRecognition();
    this.playAmbient();
  },

  onHide() {
    this.pageVisible = false;
    this.stopSensor();
    this.pauseVoiceRecognition();
    this.pauseAmbient();
    if (this.data.phase === 'calib' || this.data.phase === 'probe') {
      // 校准被打断:回到前台时重新校准,不再退回开始页
      this.cancelCalibration();
      this.cancelProbe();
      this.showGuide('', '', '');
      this.needRestartSession = true;
    }
  },

  onUnload() {
    if (this.winTimer) {
      clearTimeout(this.winTimer);
      this.winTimer = null;
    }
    if (this.guideTimer) {
      clearTimeout(this.guideTimer);
      this.guideTimer = null;
    }
    this.cancelCalibration();
    this.cancelProbe();
    this.disposeSensor();
    this.disposeVoice();
    this.disposeSfx();
    this.disposeAmbient();
  },

  // 宿主焦点:失焦暂停头控,回焦后由自动校准重新定零
  onHostBlur() {
    this.hostFocused = false;
    this.pauseVoiceRecognition();
    if (this.data.phase === 'calib' || this.data.phase === 'probe') {
      // 校准被打断:回焦后重新校准
      this.cancelCalibration();
      this.cancelProbe();
      this.showGuide('', '', '');
      this.needRestartSession = true;
    } else if (this.data.phase === 'play' && this.data.mode === 'head') {
      this.headCtl.holdUntilCenter();
      this.setData({ headReady: false });
    }
  },

  onHostFocus() {
    this.hostFocused = true;
    if (this.needRestartSession) {
      this.needRestartSession = false;
      this.beginSession();
    }
    this.startVoiceRecognition();
  },

  // ---------- 传感器与头控 ----------

  setupSensor() {
    if (typeof AbsoluteOrientationSensor === 'undefined') {
      return false;
    }
    try {
      const sensor = new AbsoluteOrientationSensor({ frequency: SENSOR_HZ });
      sensor.addEventListener('reading', () => {
        this.onSensorReading();
      });
      sensor.addEventListener('error', () => {
        this.stopSensor();
        this.sensor = null;
        const wasBusy = this.data.phase === 'calib' || this.data.phase === 'probe';
        this.cancelCalibration();
        this.cancelProbe();
        this.setData({
          mode: 'keys',
          statusText: '姿态传感器出错,已切换按键模式',
        });
        if (wasBusy) {
          this.enterPlay('姿态传感器出错,已切换按键模式:前滑前进 · 后滑转向 · 单击撤销');
        }
      });
      sensor.start();
      this.sensor = sensor;
      return true;
    } catch (_error) {
      this.sensor = null;
      return false;
    }
  },

  stopSensor() {
    if (!this.sensor) {
      return;
    }
    try {
      this.sensor.stop();
    } catch (_error) {}
  },

  disposeSensor() {
    this.stopSensor();
    this.sensor = null;
  },

  // ---------- 语音控制 ----------

  setupVoice() {
    const Recognition =
      typeof SpeechRecognition !== 'undefined'
        ? SpeechRecognition
        : typeof webkitSpeechRecognition !== 'undefined'
          ? webkitSpeechRecognition
          : null;
    if (!Recognition) {
      return false;
    }
    try {
      const recognition = new Recognition();
      recognition.lang = 'zh-CN';
      // 连续模式:一轮会话内可多次出结果,避免每识别一句就要重启
      // (重启是非交互调用点,会被宿主拒绝 —— 正是"只能说一次"的原因)
      recognition.continuous = true;
      recognition.interimResults = false;
      recognition.maxAlternatives = 1;
      recognition.onstart = () => {
        this.voiceStarting = false;
        this.voiceFailStreak = 0;
        this.voiceBlocked = false;
        this.setData({ voiceListening: true, voiceStatus: VOICE_TEXT.listening });
      };
      recognition.onresult = (event) => {
        this.onVoiceResult(event);
      };
      recognition.onerror = () => {
        this.voiceStarting = false;
        this.noteVoiceFailure();
      };
      recognition.onend = () => {
        this.voiceStarting = false;
        this.setData({ voiceListening: false });
        // 仅在成功启动过且未熔断时自动续期,避免被宿主拒绝后反复重试刷错误
        if (!this.voiceBlocked && this.voiceEverStarted) {
          this.scheduleVoiceRestart();
        }
      };
      this.voice = recognition;
      return true;
    } catch (_error) {
      this.voice = null;
      return false;
    }
  },

  // 宿主要求"界面处于可交互状态"才允许开始识别,被拒绝时退避并熔断,
  // 改由用户单击镜腿(真正的交互调用点)重新开启
  noteVoiceFailure() {
    this.voiceFailStreak = (this.voiceFailStreak || 0) + 1;
    if (this.voiceRestartTimer) {
      clearTimeout(this.voiceRestartTimer);
      this.voiceRestartTimer = null;
    }
    if (this.voiceFailStreak >= VOICE_FAIL_LIMIT) {
      this.voiceBlocked = true;
      this.voiceWanted = false;
      this.setData({ voiceListening: false, voiceStatus: VOICE_TEXT.blocked });
      return;
    }
    this.setData({ voiceListening: false, voiceStatus: VOICE_TEXT.retry });
    this.scheduleVoiceRestart();
  },

  // fromUser=true 表示来自镜腿按键等交互调用点,可解除熔断重新尝试
  startVoiceRecognition(fromUser) {
    if (fromUser) {
      this.voiceBlocked = false;
      this.voiceFailStreak = 0;
      this.voiceWanted = !!this.voice;
    }
    const canListen = this.data.phase === 'play' || this.data.phase === 'clear';
    if (
      !this.voice ||
      !this.voiceWanted ||
      this.voiceBlocked ||
      !this.pageVisible ||
      !this.hostFocused ||
      !canListen ||
      this.data.voiceListening ||
      this.voiceStarting
    ) {
      return;
    }
    try {
      this.voiceStarting = true;
      this.voice.start();
      this.voiceEverStarted = true;
    } catch (_error) {
      // 非交互调用点会抛 InvalidStateError,按失败退避处理
      this.voiceStarting = false;
      this.noteVoiceFailure();
    }
  },

  // 解除熔断并标记"希望监听",进入游戏后由 enterPlay 尝试启动
  armVoice() {
    if (!this.voice) {
      return;
    }
    this.voiceBlocked = false;
    this.voiceFailStreak = 0;
    this.voiceWanted = true;
  },

  scheduleVoiceRestart() {
    if (this.voiceRestartTimer || this.voiceBlocked) {
      return;
    }
    this.voiceRestartTimer = setTimeout(() => {
      this.voiceRestartTimer = null;
      this.startVoiceRecognition();
    }, VOICE_RESTART_MS);
  },

  pauseVoiceRecognition() {
    if (this.voiceRestartTimer) {
      clearTimeout(this.voiceRestartTimer);
      this.voiceRestartTimer = null;
    }
    if (this.voice) {
      try {
        this.voice.abort();
      } catch (_error) {}
    }
    if (this.data.voiceListening) {
      this.setData({ voiceListening: false, voiceStatus: VOICE_TEXT.paused });
    }
  },

  stopVoiceRecognition() {
    this.voiceWanted = false;
    this.pauseVoiceRecognition();
    if (this.data.voiceSupported) {
      this.setData({ voiceStatus: VOICE_TEXT.ready });
    }
  },

  disposeVoice() {
    this.stopVoiceRecognition();
    this.voiceStarting = false;
    if (this.voice) {
      this.voice.onstart = null;
      this.voice.onresult = null;
      this.voice.onerror = null;
      this.voice.onend = null;
    }
    this.voice = null;
  },

  // 方向匹配:先按精确词,再对短句放宽到同音/近音字
  // (中文 ASR 常把「右」听成「有/又」、「左」听成「做/作」)
  voiceDirection(text) {
    const t = String(text || '')
      .toLowerCase()
      .replace(/[\s，。！？、,.!?]/g, '')
      .replace(/[啊哦呀吧嗯呢哈]/g, ''); // 去掉语气词,让"右啊"仍按单字同音处理
    if (!t) {
      return null;
    }
    if (/(向上|往上|上边|上面|抬头|上)/.test(t)) {
      return 'up';
    }
    if (/(向下|往下|下边|下面|低头|下)/.test(t)) {
      return 'down';
    }
    if (/(向左|往左|左边|左面|左)/.test(t)) {
      return 'left';
    }
    if (/(向右|往右|右边|右面|右)/.test(t)) {
      return 'right';
    }
    // 只对单字做同音容错:ASR 常把"右"听成"有/又/游"、"左"听成"做/坐"。
    // 限制为单字可避免"工作""没有"这类常用双字词误触发。
    if (t.length === 1 || /^[a-z]+$/.test(t)) {
      // you:右/有/又/游/由/油/佑/优/柚
      if (/(有|又|游|由|油|佑|优|柚|you)/.test(t)) {
        return 'right';
      }
      // zuo:左/做/作/坐/昨/佐
      if (/(做|作|坐|昨|佐|zuo)/.test(t)) {
        return 'left';
      }
      // shang:上/尚/赏/伤/裳
      if (/(尚|赏|伤|裳|shang)/.test(t)) {
        return 'up';
      }
      // xia:下/夏/吓/虾/瞎
      if (/(夏|吓|虾|瞎|xia)/.test(t)) {
        return 'down';
      }
    }
    return null;
  },

  onVoiceResult(event) {
    if (!event || !event.results) {
      return;
    }
    let transcript = '';
    const start = Number.isFinite(event.resultIndex) ? event.resultIndex : 0;
    for (let i = start; i < event.results.length; i += 1) {
      const result = event.results[i];
      if (result && result[0] && typeof result[0].transcript === 'string') {
        transcript += result[0].transcript;
      }
    }
    transcript = transcript.trim();
    if (!transcript) {
      return;
    }
    const normalized = transcript.toLowerCase().replace(/[\s，。！？、,.!?]/g, '');
    // 「重新游戏」在任何阶段可用(含游戏中),「重来 / 重玩本关」重开当前关
    if (/(重新游戏|重新开始|重开游戏|从头开始)/.test(normalized)) {
      this.setData({ voiceText: transcript.slice(-16), voiceDir: 'RESTART', voiceStatus: '重新游戏' });
      this.restartGame();
      return;
    }
    if (/(重来|重玩|重开本关|再来一次)/.test(normalized) && this.data.phase === 'play') {
      this.setData({ voiceText: transcript.slice(-16), voiceDir: 'REPLAY', voiceStatus: '重开本关' });
      this.restartLevel();
      return;
    }
    // 选关:打开列表 / 直接玩第几关 / 从选关返回
    if (/(选关|关卡列表|选择关卡|关卡选择|所有关卡)/.test(normalized)) {
      this.setData({ voiceText: transcript.slice(-16), voiceDir: 'SELECT', voiceStatus: '打开选关' });
      this.openSelect();
      return;
    }
    if (/(第.{1,3}关|玩.{0,2}第?.{1,3}关|进入.{0,2}关)/.test(normalized)) {
      const n = parseLevelNumber(normalized);
      if (n && n >= 1 && n <= LEVELS.length) {
        this.setData({ voiceText: transcript.slice(-16), voiceDir: 'LEVEL', voiceStatus: '第 ' + n + ' 关' });
        if (n > this.unlocked) {
          this.playSfx('blocked');
          this.setData({ voiceStatus: '第 ' + n + ' 关未解锁' });
          if (this.data.phase === 'select') {
            this.refreshSelectCursor(n - 1);
          }
          return;
        }
        this.confirmSelect(n - 1);
        return;
      }
    }
    if (this.data.phase === 'select' && /(返回|取消|退出选关|不选了)/.test(normalized)) {
      this.setData({ voiceText: transcript.slice(-16), voiceDir: 'BACK', voiceStatus: '返回游戏' });
      this.beginSession();
      return;
    }

    // 氛围音开关
    if (/(关闭音乐|关音乐|静音|关掉音乐|关闭背景音)/.test(normalized)) {
      this.setAmbient(false);
      this.setData({ voiceText: transcript.slice(-16), voiceDir: 'MUTE', voiceStatus: '已关闭氛围音' });
      return;
    }
    if (/(打开音乐|开音乐|取消静音|恢复音乐|打开背景音)/.test(normalized)) {
      this.setAmbient(true);
      this.setData({ voiceText: transcript.slice(-16), voiceDir: 'UNMUTE', voiceStatus: '已开启氛围音' });
      return;
    }
    if (/(撤销|后退|回退|悔一步)/.test(normalized) && this.data.phase === 'play') {
      this.setData({ voiceText: transcript.slice(-16), voiceDir: 'UNDO', voiceStatus: '撤销一步' });
      this.undoMove();
      return;
    }
    const dir = this.voiceDirection(transcript);
    this.setData({
      voiceText: transcript.slice(-16),
      voiceDir: dir ? DIR_LABEL[dir] : 'NONE',
      voiceStatus: dir ? '识别:' + DIR_CN[dir] : VOICE_TEXT.hint,
    });
    if (dir && this.data.phase === 'play') {
      this.stepDir(dir, 'voice');
    }
  },

  onSensorReading() {
    const sensor = this.sensor;
    if (!sensor || !sensor.quaternion) {
      return;
    }
    const pose = quatToPose(Array.from(sensor.quaternion));
    if (!pose) {
      return;
    }
    this.lastPose = pose;

    if (!this.hostFocused) {
      return;
    }

    if (this.data.phase === 'calib') {
      if (this.calibSamples.length < CALIB_SAMPLE_MAX) {
        this.calibSamples.push(pose);
      }
      return;
    }

    if (this.data.phase === 'probe') {
      this.probeDetect(this.headCtl.verticalRaw(pose));
      return;
    }

    const inSelect = this.data.phase === 'select';
    if ((this.data.phase !== 'play' && !inSelect) || this.data.mode !== 'head') {
      return;
    }

    const now = Date.now();
    const r = this.headCtl.update(pose, now);
    if (r.step && r.dir) {
      // 选关页复用同一套单步头控:左右换关,上下换行
      if (inSelect) {
        this.moveSelect(r.dir);
      } else {
        this.stepDir(r.dir);
      }
    }

    // 顶部状态:锁定等待期常显「等待校准」;校准完成切换为解锁提示
    if (r.event === 'rescued') {
      this.showGuide('done', '已重新校准 · 可以推了', '');
    } else if (!r.armed) {
      this.showGuide('need', '等待校准', '');
    }

    // 就绪点即时同步:解锁亮 / 锁定灭
    if (this.data.headReady !== r.armed) {
      this.setData({ headReady: r.armed });
    }

    if (now - this.lastHudAt >= HUD_MS) {
      this.lastHudAt = now;
      const meterDir = r.offAxis || r.dir;
      this.setData({
        headDir: meterDir ? DIR_LABEL[meterDir] : '',
        headYawText: formatDelta(r.dYaw),
        headPitchText: formatDelta(r.dPitch),
      });
    }
  },

  // 顶部提示横幅:need = 常显(手动校准倒计时);done = 完成确认(0.9 秒后消失)
  // 横幅节点常驻渲染,这里只切换数据;kind 为 '' 表示隐藏
  // 居中提示:kind='need' 常显 / 'done' 显示 0.9 秒 / '' 隐藏
  // big=true 用大号字(校准倒计时的数字),sub 是下方小字说明
  showGuide(kind, text, sub, big) {
    if (this.guideTimer) {
      clearTimeout(this.guideTimer);
      this.guideTimer = null;
    }
    const show = kind !== '';
    const done = kind === 'done';
    const subText = sub || '';
    const isBig = !!big;
    if (
      this.data.guideShow !== show ||
      this.data.guideDone !== done ||
      this.data.guideText !== text ||
      this.data.guideSub !== subText ||
      this.data.guideBig !== isBig
    ) {
      this.setData({
        guideShow: show,
        guideDone: done,
        guideText: text,
        guideSub: subText,
        guideBig: isBig,
      });
    }
    if (done) {
      this.guideTimer = setTimeout(() => {
        this.guideTimer = null;
        if (this.data.guideDone) {
          this.setData({ guideShow: false, guideDone: false, guideText: '', guideSub: '', guideBig: false });
        }
      }, 900);
    }
  },

  // 带倒计时的校准:提示目视前方,期间持续采样,结束时用平均姿态做基准
  // useBanner: true = 顶部横幅倒计时(游戏中重校准 / 每关开局),不弹面板;
  //            false = 在玩法介绍面板内倒计时(首次进入游戏)
  // 校准全程用顶部横幅倒计时,棋盘保持可见,不再弹面板遮挡
  beginCalibration(seconds) {
    this.cancelCalibration();
    this.showGuide('', '', '');
    this.calibSamples = [];
    this.calibRemaining = seconds;
    this.setData({ phase: 'calib', headDir: '' });
    this.showGuide('need', String(seconds), '请目视前方,保持不动', true);
    this.calibTimer = setInterval(() => {
      this.calibRemaining -= 1;
      if (this.calibRemaining >= 1) {
        this.showGuide('need', String(this.calibRemaining), '请目视前方,保持不动', true);
      } else {
        this.finishCalibration();
      }
    }, 1000);
  },

  cancelCalibration() {
    if (this.calibTimer) {
      clearInterval(this.calibTimer);
      this.calibTimer = null;
    }
  },

  finishCalibration() {
    this.cancelCalibration();
    const baseline = averageEuler(this.calibSamples) || this.lastPose;
    if (baseline) {
      this.headCtl.calibrate(baseline);
    } else {
      // 一帧姿态都没到:先复位,进入游戏后首帧自动校准
      this.headCtl.reset();
    }
    this.calibSamples = [];

    // 首次使用(或用户说"方向反了")且未学过上下方向:先做一次低头校准
    if (this.data.mode === 'head' && !this.storedSign && baseline) {
      this.beginProbe();
      return;
    }
    this.enterPlay();
    this.playSfx('calib');
    this.showGuide('done', '校准完成', '');
  },

  // ---------- 低头校准(一次性自动确定上下方向) ----------

  beginProbe() {
    this.cancelProbe();
    this.showGuide('', '', '');
    this.probeHits = 0;
    this.setData({
      phase: 'probe',
      statusText: '首次使用:确认上下方向,只做一次',
    });
    this.showGuide('need', '请低头看向地面', '确认上下方向,只需一次');
    this.probeTimer = setTimeout(() => {
      this.probeTimer = null;
      if (this.data.phase !== 'probe') {
        return;
      }
      this.headCtl.holdUntilCenter();
      this.enterPlay('未检测到低头,使用默认上下方向;说「方向反了」可重测');
    }, PROBE_TIMEOUT_MS);
  },

  cancelProbe() {
    if (this.probeTimer) {
      clearTimeout(this.probeTimer);
      this.probeTimer = null;
    }
  },

  // v 为未应用符号的垂直原始偏角;用户此刻在"低头",据此确定方向符号
  probeDetect(v) {
    if (this.data.phase !== 'probe') {
      return;
    }
    if (Math.abs(v) >= PROBE_TRIGGER_DEG) {
      this.probeHits += 1;
    } else {
      this.probeHits = 0;
    }
    if (this.probeHits < PROBE_FRAMES) {
      return;
    }

    // 低头时原始信号为 v,希望映射为 down(负值),故符号取 -sign(v)
    const sign = v > 0 ? -1 : 1;
    this.cancelProbe();
    this.storedSign = sign;
    try {
      wx.setStorageSync(SIGN_STORE_KEY, sign);
    } catch (_error) {}
    this.headCtl.setPitchSign(sign);
    this.headCtl.holdUntilCenter();
    this.enterPlay('方向校准完成 · 回到正视稍停即开始');
  },

  enterPlay(message) {
    this.showGuide('', '', '');
    this.voiceWanted = !!this.voice;
    this.setData({
      phase: 'play',
      // 底部只显示临时反馈(撤销/重置/BLOCKED 等),玩法说明常驻左栏,不重复
      statusText: message || '',
    });
    this.startVoiceRecognition();
  },

  // ---------- 选关页 ----------

  // 通关后记录解锁进度与最佳成绩
  recordClear(index, moves, pushes) {
    const no = String(index + 1);
    const prev = this.best[no];
    if (!prev || moves < prev.m) {
      this.best[no] = { m: moves, p: pushes };
      try {
        wx.setStorageSync(BEST_STORE_KEY, this.best);
      } catch (_error) {}
    }
    const nextUnlock = Math.min(LEVELS.length, index + 2);
    if (nextUnlock > this.unlocked) {
      this.unlocked = nextUnlock;
      try {
        wx.setStorageSync(UNLOCK_STORE_KEY, this.unlocked);
      } catch (_error) {}
    }
  },

  buildLevelCards() {
    const cards = [];
    for (let i = 0; i < LEVELS.length; i += 1) {
      const no = String(i + 1);
      const record = this.best[no];
      cards.push({
        idx: i,
        num: no,
        locked: i + 1 > this.unlocked,
        cleared: !!record,
        current: i === this.data.levelIndex,
        best: record ? String(record.m) : '',
      });
    }
    return cards;
  },

  selectInfoText(index) {
    const level = LEVELS[index];
    const record = this.best[String(index + 1)];
    if (index + 1 > this.unlocked) {
      return '第 ' + (index + 1) + ' 关未解锁 · 通关上一关即可开启';
    }
    if (record) {
      return '第 ' + (index + 1) + ' 关 · 最佳 ' + record.m + ' 步 ' + record.p + ' 推 · 最优 ' + level.optimal + ' 推';
    }
    return '第 ' + (index + 1) + ' 关 · 未通关 · 最优 ' + level.optimal + ' 推';
  },

  openSelect() {
    this.cancelCalibration();
    this.cancelProbe();
    this.showGuide('', '', '');
    // 默认光标落在当前关;若当前关未解锁则落在最后解锁的一关
    const start = Math.min(this.data.levelIndex, this.unlocked - 1);
    let cleared = 0;
    for (let i = 0; i < LEVELS.length; i += 1) {
      if (this.best[String(i + 1)]) {
        cleared += 1;
      }
    }
    this.setData({
      phase: 'select',
      levelCards: this.buildLevelCards(),
      selectIndex: start,
      selectInfo: this.selectInfoText(start),
      unlockedText: cleared + '/' + LEVELS.length,
      statusText: '',
    });
    this.refreshSelectCursor(start);
  },

  refreshSelectCursor(index) {
    const cards = this.data.levelCards.map((c) => ({ ...c, focus: c.idx === index }));
    this.setData({
      levelCards: cards,
      selectIndex: index,
      selectInfo: this.selectInfoText(index),
    });
  },

  moveSelect(dir) {
    if (this.data.phase !== 'select') {
      return;
    }
    const total = LEVELS.length;
    let i = this.data.selectIndex;
    if (dir === 'left') {
      i = (i - 1 + total) % total;
    } else if (dir === 'right') {
      i = (i + 1) % total;
    } else if (dir === 'up' || dir === 'down') {
      // 两行之间换行
      i = (i + SELECT_COLS) % total;
    }
    this.playSfx('key');
    this.refreshSelectCursor(i);
  },

  confirmSelect(index) {
    const target = typeof index === 'number' ? index : this.data.selectIndex;
    if (target + 1 > this.unlocked) {
      this.playSfx('blocked');
      this.setData({ selectInfo: '第 ' + (target + 1) + ' 关还锁着 · 先通关上一关' });
      return;
    }
    this.loadLevel(target);
    this.beginSession();
  },

  // ---------- 关卡与渲染 ----------

  loadLevel(index) {
    const level = LEVELS[index];
    const game = parseLevel(level.rows);
    this.game = game;
    this.undoStack = [];

    // 进度保存:记录当前进行到的关卡
    try {
      wx.setStorageSync(LEVEL_STORE_KEY, index + 1);
    } catch (_error) {}

    const cell = Math.min(
      MAX_CELL,
      Math.floor(BOARD_MAX_W / game.width),
      Math.floor(BOARD_MAX_H / game.height)
    );

    const wallCells = [];
    const targetCells = [];
    for (let y = 0; y < game.height; y += 1) {
      for (let x = 0; x < game.width; x += 1) {
        const k = x + ',' + y;
        if (game.walls.has(k)) {
          wallCells.push({ k, tx: x * cell, ty: y * cell });
        } else if (game.targets.has(k)) {
          targetCells.push({ k, tx: x * cell, ty: y * cell });
        }
      }
    }

    this.setData({
      levelIndex: index,
      levelName: level.name,
      levelNo: pad3(index + 1).slice(1),
      levelTotal: pad3(LEVELS.length).slice(1),
      movesText: '000',
      pushesText: '000',
      deadlock: false,
      boardW: game.width * cell,
      boardH: game.height * cell,
      cell,
      // 棋子内缩 ~12%,至少留 2px;必须算成像素——百分比 padding 会按棋盘宽度算
      piecePad: Math.max(2, Math.round(cell * 0.12)),
      wallCells,
      targetCells,
      boxViews: this.buildBoxViews(cell),
      playerView: this.buildPlayerView(cell),
      facing: 'up',
      headDir: '',
    });
  },

  buildBoxViews(cell) {
    const game = this.game;
    return game.boxes.map((b) => ({
      id: b.id,
      tx: b.x * cell,
      ty: b.y * cell,
      onTarget: isTarget(game, b.x, b.y),
      dead: isCornerDeadlock(game, b.x, b.y),
    }));
  },

  buildPlayerView(cell) {
    const game = this.game;
    return {
      tx: game.player.x * cell,
      ty: game.player.y * cell,
    };
  },

  refreshPieces(extra) {
    const cell = this.data.cell;
    const game = this.game;
    const deadlock = hasDeadlockedBox(game);
    // 死锁刚出现时提示一声(持续死锁不重复响)
    if (deadlock && !this.data.deadlock) {
      this.playSfx('deadlock');
    }
    this.setData(
      Object.assign(
        {
          boxViews: this.buildBoxViews(cell),
          playerView: this.buildPlayerView(cell),
          movesText: pad3(game.moves),
          pushesText: pad3(game.pushes),
          deadlock,
        },
        extra || {}
      )
    );
  },

  // ---------- 游戏动作 ----------


  stepDir(dir, source) {
    const delta = DIR_DELTA[dir];
    if (!delta || !this.game || this.data.phase !== 'play') {
      return;
    }

    const snap = snapshot(this.game);
    const r = tryMove(this.game, delta.dx, delta.dy);

    if (!r.moved) {
      this.playSfx('blocked');
      this.setData({ facing: dir, statusText: 'BLOCKED' });
      return;
    }

    this.undoStack.push(snap);
    if (this.undoStack.length > UNDO_LIMIT) {
      this.undoStack.shift();
    }

    // 音效:胜利 > 箱子入位 > 推箱 > 走步
    let sfxName = 'move';
    if (r.win) {
      sfxName = 'win';
    } else if (r.pushed) {
      sfxName = 'push';
      for (let i = 0; i < this.game.boxes.length; i += 1) {
        const b = this.game.boxes[i];
        if (b.id === r.boxId && isTarget(this.game, b.x, b.y)) {
          sfxName = 'goal';
          break;
        }
      }
    }
    this.playSfx(sfxName);

    let statusText = '';
    if (r.win) {
      statusText = 'CLEAR';
    } else if (r.deadlock) {
      statusText = 'DEADLOCK · 箱子进死角,请撤销';
    }
    if (source === 'voice' && statusText === '') {
      statusText = 'VOICE · ' + DIR_LABEL[dir];
    }
    this.refreshPieces({ facing: dir, statusText });

    if (r.win) {
      this.stopVoiceRecognition();
      if (this.winTimer) {
        clearTimeout(this.winTimer);
      }
      this.winTimer = setTimeout(() => {
        this.winTimer = null;
        this.handleWin();
      }, 260);
    }
  },

  handleWin() {
    const game = this.game;
    const isLast = this.data.levelIndex + 1 >= LEVELS.length;
    this.recordClear(this.data.levelIndex, game.moves, game.pushes);
    this.stopVoiceRecognition();
    this.showGuide('', '', '');
    this.setData({
      phase: isLast ? 'clear' : 'win',
      winMoves: pad3(game.moves),
      winPushes: pad3(game.pushes),
      statusText: '',
    });
    if (isLast && this.voice) {
      this.voiceWanted = true;
      setTimeout(() => this.startVoiceRecognition(), 0);
    }
  },

  undoMove() {
    if (!this.undoStack.length) {
      this.setData({ statusText: '没有可撤销的步骤' });
      return;
    }
    restore(this.game, this.undoStack.pop());
    this.playSfx('undo');
    this.refreshPieces({ statusText: '已撤销一步' });
  },

  restartLevel() {
    this.loadLevel(this.data.levelIndex);
    this.setData({
      phase: 'play',
      statusText: '本关已重开',
    });
  },

  restartGame() {
    if (this.winTimer) {
      clearTimeout(this.winTimer);
      this.winTimer = null;
    }
    this.stopVoiceRecognition();
    this.loadLevel(0);
    if (this.data.mode === 'head') {
      this.beginCalibration(CALIB_SECONDS_START);
    } else {
      this.enterPlay('重新游戏 · 第 1 关');
    }
  },

  nextLevel() {
    const next = this.data.levelIndex + 1;
    if (next >= LEVELS.length) {
      this.loadLevel(0);
    } else {
      this.loadLevel(next);
    }
    // 每关开局重新校准:顶部横幅倒计时,目视前方重定零点(按键模式无需校准)
    if (this.data.mode === 'head') {
      this.beginCalibration(CALIB_SECONDS_START);
    } else {
      this.enterPlay();
    }
  },

  rotateFacing(clockwise) {
    const i = KEY_ORDER.indexOf(this.data.facing);
    const n = (i + (clockwise ? 1 : KEY_ORDER.length - 1)) % KEY_ORDER.length;
    this.setData({
      facing: KEY_ORDER[n],
      statusText: '朝向 ' + DIR_LABEL[KEY_ORDER[n]] + ' · 前滑前进',
    });
  },

  // ---------- 音效 ----------

  initSfx() {
    if (this.sfx) {
      return;
    }
    this.sfx = {};
    if (!SoundCtor) {
      // 宿主既没导出 audio 模块也没挂全局:音效不可用,界面如实显示
      this.setData({ audioStatus: '不可用' });
      return;
    }
    // 先用第一个音效探测哪种路径写法可用,确定后其余直接采用,避免重复抛错
    let prefix = null;
    for (let p = 0; p < PATH_PREFIXES.length && !prefix; p += 1) {
      try {
        const probe = new SoundCtor(PATH_PREFIXES[p] + SFX_NAMES[0] + '.wav');
        probe.volume = SFX_VOLUME;
        this.sfx[SFX_NAMES[0]] = probe;
        prefix = PATH_PREFIXES[p];
      } catch (_error) {}
    }
    if (!prefix) {
      this.setData({ audioStatus: '加载失败' });
      return;
    }
    this.sfxPrefix = prefix;
    let ok = 1;
    for (let i = 1; i < SFX_NAMES.length; i += 1) {
      try {
        const s = new SoundCtor(prefix + SFX_NAMES[i] + '.wav');
        s.volume = SFX_VOLUME;
        this.sfx[SFX_NAMES[i]] = s;
        ok += 1;
      } catch (_error) {}
    }
    this.setData({
      audioStatus: ok === SFX_NAMES.length ? '就绪' : '部分就绪 ' + ok + '/' + SFX_NAMES.length,
    });
  },

  // ---------- 氛围垫音(低音量循环,营造仪表舱氛围;可语音开关) ----------

  initAmbient() {
    let on = true;
    try {
      const saved = wx.getStorageSync(AMBIENT_STORE_KEY);
      if (saved === 0 || saved === false) {
        on = false;
      }
    } catch (_error) {}
    this.ambientOn = on;
    if (!AudioPlayerCtor) {
      return;
    }
    try {
      const player = new AudioPlayerCtor();
      // 用 initSfx 探测出的可用前缀,没探测到就退回官方示例的相对路径写法
      player.src = (this.sfxPrefix || PATH_PREFIXES[0]) + 'ambient.wav';
      player.loop = true;
      player.volume = AMBIENT_VOLUME;
      this.ambient = player;
    } catch (_error) {
      this.ambient = null;
    }
  },

  playAmbient() {
    if (!this.ambient || !this.ambientOn) {
      return;
    }
    try {
      this.ambient.play();
    } catch (_error) {}
  },

  pauseAmbient() {
    if (!this.ambient) {
      return;
    }
    try {
      this.ambient.pause();
    } catch (_error) {}
  },

  setAmbient(on) {
    this.ambientOn = !!on;
    try {
      wx.setStorageSync(AMBIENT_STORE_KEY, this.ambientOn ? 1 : 0);
    } catch (_error) {}
    if (this.ambientOn) {
      this.playAmbient();
    } else {
      this.pauseAmbient();
    }
  },

  disposeAmbient() {
    if (!this.ambient) {
      return;
    }
    try {
      this.ambient.stop();
      this.ambient.destroy();
    } catch (_error) {}
    this.ambient = null;
  },

  playSfx(name) {
    if (SFX_ENABLED[name] === false) {
      return;
    }
    // 'key' 是按键反馈,复用 move 音源
    const s = this.sfx && this.sfx[name === 'key' ? 'move' : name];
    if (s) {
      try {
        s.play();
      } catch (_error) {}
    }
  },

  disposeSfx() {
    if (!this.sfx) {
      return;
    }
    const names = Object.keys(this.sfx);
    for (let i = 0; i < names.length; i += 1) {
      try {
        this.sfx[names[i]].destroy();
      } catch (_error) {}
    }
    this.sfx = null;
  },

  // ---------- 按键 ----------

  onKeyUp(event) {
    const phase = this.data.phase;
    const mode = this.data.mode;
    const code = event.code;

    if (phase === 'calib' || phase === 'probe') {
      // 开局倒计时期间提供两个重置入口(游戏中按键另有用途)
      if (code === 'ArrowUp') {
        event.preventDefault();
        try {
          wx.removeStorageSync(LEVEL_STORE_KEY);
        } catch (_error) {}
        this.loadLevel(0);
        this.setData({ statusText: '已重置进度 · 从第 1 关开始' });
      } else if (code === 'ArrowDown' && mode === 'head') {
        event.preventDefault();
        try {
          wx.removeStorageSync(SIGN_STORE_KEY);
        } catch (_error) {}
        this.storedSign = 0;
        this.setData({ statusText: '已重置方向 · 稍后请按提示低头' });
      } else if (code === 'Enter') {
        // 校准中忽略单击,保持采样干净
        event.preventDefault();
      }
      return;
    }

    if (phase === 'select') {
      if (code === 'Enter') {
        event.preventDefault();
        this.startVoiceRecognition(true);
        this.confirmSelect();
      } else if (code === 'ArrowUp') {
        event.preventDefault();
        this.moveSelect('right'); // 前滑:向后翻一关,方便无头控时也能选
      } else if (code === 'ArrowDown') {
        event.preventDefault();
        this.moveSelect('left');
      }
      return;
    }

    if (phase === 'win') {
      if (code === 'Enter') {
        event.preventDefault();
        this.armVoice();
        this.nextLevel();
      } else if (code === 'ArrowDown') {
        // 结算页后滑进选关(游戏中的按键都已占用,这里是选关的按键入口)
        event.preventDefault();
        this.armVoice();
        this.openSelect();
      }
      return;
    }

    if (phase === 'clear') {
      if (code === 'Enter') {
        event.preventDefault();
        this.armVoice();
        this.restartGame();
      } else if (code === 'ArrowDown') {
        event.preventDefault();
        this.armVoice();
        this.openSelect();
      }
      return;
    }

    if (phase !== 'play') {
      return;
    }

    if (mode === 'head') {
      if (code === 'Enter') {
        event.preventDefault();
        // 按键反馈音。按键回调是宿主认可的交互调用点:若这一声能听见、
        // 而入位/过关音听不见,说明播放受交互门限制,而非音频加载问题。
        this.playSfx('key');
        // 借这一下解除熔断并开启语音
        this.startVoiceRecognition(true);
        this.beginCalibration(CALIB_SECONDS_RECENTER);
      } else if (code === 'ArrowUp') {
        event.preventDefault();
        this.undoMove();
      } else if (code === 'ArrowDown') {
        event.preventDefault();
        this.restartLevel();
      }
      return;
    }

    // 按键模式(无传感器时的调试/兜底操作)
    if (code === 'ArrowUp') {
      event.preventDefault();
      this.stepDir(this.data.facing);
    } else if (code === 'ArrowDown') {
      event.preventDefault();
      this.rotateFacing(true);
    } else if (code === 'Enter') {
      event.preventDefault();
      this.startVoiceRecognition(true);
      this.undoMove();
    }
  },
};
</script>

<page>
  <view class="stage">
    <view class="hud">
      <view class="hud-left">
        <text class="hud-level">第 {{ levelNo }} 关 / {{ levelTotal }}</text>
      </view>
      <view class="hud-right">
        <text class="hud-metric">步数 {{ movesText }}</text>
        <view class="ready-dot {{ headReady ? 'ready-on' : '' }}" ink:if="{{ mode === 'head' }}"></view>
      </view>
    </view>

    <view class="main-row">
      <view class="side">
        <text class="side-title">玩法</text>

        <view class="side-item" ink:if="{{ mode === 'head' }}">
          <text class="side-key">上下左右</text>
          <text class="side-val">转头 / 说</text>
        </view>
        <view class="side-item" ink:if="{{ mode === 'head' }}">
          <text class="side-key">撤销一步</text>
          <text class="side-val">前滑</text>
        </view>
        <view class="side-item" ink:if="{{ mode === 'head' }}">
          <text class="side-key">重开本关</text>
          <text class="side-val">后滑</text>
        </view>
        <view class="side-item" ink:if="{{ mode === 'head' }}">
          <text class="side-key">选择关卡</text>
          <text class="side-val">说选关</text>
        </view>
        <view class="side-item" ink:if="{{ mode === 'head' }}">
          <text class="side-key">重开游戏</text>
          <text class="side-val">说重新游戏</text>
        </view>
        <view class="side-item" ink:if="{{ mode === 'head' }}">
          <text class="side-key">校准/语音</text>
          <text class="side-val">单击</text>
        </view>
        <view class="side-item" ink:if="{{ mode === 'head' }}">
          <text class="side-key">退出游戏</text>
          <text class="side-val">双击</text>
        </view>

        <view class="side-item" ink:if="{{ mode === 'keys' }}">
          <text class="side-key">前进一步</text>
          <text class="side-val">前滑</text>
        </view>
        <view class="side-item" ink:if="{{ mode === 'keys' }}">
          <text class="side-key">转向</text>
          <text class="side-val">后滑</text>
        </view>
        <view class="side-item" ink:if="{{ mode === 'keys' }}">
          <text class="side-key">撤销一步</text>
          <text class="side-val">单击</text>
        </view>
        <view class="side-item" ink:if="{{ mode === 'keys' }}">
          <text class="side-key">选择关卡</text>
          <text class="side-val">说选关</text>
        </view>
        <view class="side-item" ink:if="{{ mode === 'keys' }}">
          <text class="side-key">重开游戏</text>
          <text class="side-val">说重新游戏</text>
        </view>
        <view class="side-item" ink:if="{{ mode === 'keys' }}">
          <text class="side-key">退出游戏</text>
          <text class="side-val">双击</text>
        </view>

        <view class="side-divider"></view>

        <view class="side-item">
          <text class="side-key">头部</text>
          <text class="side-val side-state">{{ mode === 'head' ? (headReady ? '可移动' : '等待校准') : '按键模式' }}</text>
        </view>
        <view class="side-item">
          <text class="side-key">语音</text>
          <text class="side-val side-state">{{ voiceStatus }}</text>
        </view>
        <view class="side-item">
          <text class="side-key">音效</text>
          <text class="side-val side-state">{{ audioStatus }}</text>
        </view>
        <text class="side-heard" ink:if="{{ voiceText }}">听到:{{ voiceText }}</text>
      </view>

      <view class="board-zone">
      <view class="board" style="width: {{ boardW }}px; height: {{ boardH }}px;">
        <view
          class="cell-wall"
          ink:for="{{ wallCells }}"
          ink:key="k"
          style="width: {{ cell }}px; height: {{ cell }}px; transform: translate({{ item.tx }}px, {{ item.ty }}px);"
        ></view>

        <view
          class="cell-target"
          ink:for="{{ targetCells }}"
          ink:key="k"
          style="width: {{ cell }}px; height: {{ cell }}px; transform: translate({{ item.tx }}px, {{ item.ty }}px);"
        >
          <view class="target-slot"></view>
        </view>

        <view
          class="piece box"
          ink:for="{{ boxViews }}"
          ink:key="id"
          style="width: {{ cell }}px; height: {{ cell }}px; padding: {{ piecePad }}px; transform: translate({{ item.tx }}px, {{ item.ty }}px);"
        >
          <view class="box-body {{ item.onTarget ? 'box-body-on' : '' }} {{ item.dead ? 'box-body-dead' : '' }}">
            <view class="box-mark" ink:if="{{ item.onTarget }}"></view>
          </view>
        </view>

        <view
          class="piece player"
          style="width: {{ cell }}px; height: {{ cell }}px; padding: {{ piecePad }}px; transform: translate({{ playerView.tx }}px, {{ playerView.ty }}px);"
        >
          <view class="player-ring">
            <view class="player-tick tick-{{ facing }}"></view>
          </view>
        </view>
        </view>
      </view>
    </view>

    <view class="status-row">
      <view class="deadlock-chip" ink:if="{{ deadlock }}">
        <text class="deadlock-text">DEADLOCK</text>
      </view>
      <text class="status-text">{{ statusText }}</text>
    </view>

    <view class="guide-wrap">
      <view class="guide-box {{ guideShow ? 'guide-on' : '' }} {{ guideDone ? 'guide-box-done' : '' }}">
        <text class="guide-main {{ guideBig ? 'guide-main-big' : '' }}">{{ guideText }}</text>
        <text class="guide-sub" ink:if="{{ guideSub }}">{{ guideSub }}</text>
      </view>
    </view>

    <view class="overlay" ink:if="{{ phase === 'select' }}">
      <view class="select-panel">
        <view class="select-head">
          <text class="select-title">选择关卡</text>
          <text class="select-progress">已通关 {{ unlockedText }}</text>
        </view>

        <view class="level-grid">
          <view
            class="level-card {{ item.focus ? 'level-focus' : '' }} {{ item.locked ? 'level-locked' : '' }} {{ item.cleared ? 'level-cleared' : '' }}"
            ink:for="{{ levelCards }}"
            ink:key="num"
          >
            <text class="level-num">{{ item.num }}</text>
            <text class="level-best" ink:if="{{ item.best }}">{{ item.best }}步</text>
            <view class="level-lock" ink:if="{{ item.locked }}">
              <view class="lock-shackle"></view>
              <view class="lock-body"></view>
            </view>
            <view class="level-current" ink:if="{{ item.current }}"></view>
          </view>
        </view>

        <text class="select-info">{{ selectInfo }}</text>
        <text class="select-hint">左右摇头选关 · 上下换行 · 单击进入 · 说「第 N 关」直接开始</text>
      </view>
    </view>

    <view class="overlay" ink:if="{{ phase === 'win' }}">
      <view class="panel">
        <text class="panel-kicker">LEVEL {{ levelNo }} DONE</text>
        <text class="panel-title">过关</text>
        <text class="panel-line">MOVES {{ winMoves }} · PUSHES {{ winPushes }}</text>
        <view class="panel-divider"></view>
        <text class="panel-action">单击进入下一关</text>
      </view>
    </view>

    <view class="overlay" ink:if="{{ phase === 'clear' }}">
      <view class="panel">
        <text class="panel-kicker">ALL {{ levelTotal }} LEVELS DONE</text>
        <text class="panel-title">全部通关</text>
        <text class="panel-line">MOVES {{ winMoves }} · PUSHES {{ winPushes }}</text>
        <view class="panel-divider"></view>
        <text class="panel-action">单击重新游戏 · 说「重新游戏」</text>
      </view>
    </view>
  </view>
</page>

<style>
.stage {
  /* 单绿亮度阶梯,取值遵循 design-system-green 规范 */
  --g100: #40ff5e;
  --g72: rgba(64, 255, 94, 0.72);
  --g48: rgba(64, 255, 94, 0.48);
  --g24: rgba(64, 255, 94, 0.24);
  --g12: rgba(64, 255, 94, 0.12);
  --g06: rgba(64, 255, 94, 0.06);

  position: relative;
  display: flex;
  flex-direction: column;
  width: 480px;
  height: 352px;
  padding: 10px 16px;
  box-sizing: border-box;
  background-color: #000000;
}

/* ---------- HUD ---------- */

.hud {
  display: flex;
  flex-direction: row;
  justify-content: space-between;
  align-items: center;
  flex-shrink: 0;
  height: 26px;
}

.hud-left {
  display: flex;
  flex-direction: row;
  align-items: center;
  gap: 8px;
}

.hud-level {
  font-family: sans-serif;
  font-size: 11px;
  font-weight: 500;
  color: var(--g72);
}

.hud-right {
  display: flex;
  flex-direction: row;
  align-items: center;
  gap: 8px;
}

.hud-metric {
  font-family: monospace;
  font-size: 11px;
  color: var(--g48);
}

/* 就绪点:亮 = 可走,灭 = 锁定中 */
.ready-dot {
  width: 5px;
  height: 5px;
  border-radius: 3px;
  background-color: var(--g24);
}

.ready-on {
  background-color: var(--g100);
}

/* ---------- 主区:左侧玩法栏 + 右侧棋盘 ---------- */

.main-row {
  display: flex;
  flex-direction: row;
  flex-grow: 1;
  gap: 10px;
  min-height: 0;
}

.side {
  display: flex;
  flex-direction: column;
  flex-shrink: 0;
  width: 118px;
  gap: 3px;
  padding: 7px 8px;
  border: 1px solid var(--g24);
  border-radius: 6px;
  box-sizing: border-box;
}

.side-title {
  font-family: sans-serif;
  font-size: 10px;
  line-height: 13px;
  font-weight: 500;
  color: var(--g48);
}

.side-item {
  display: flex;
  flex-direction: row;
  justify-content: space-between;
  align-items: center;
  gap: 6px;
}

.side-key {
  font-family: sans-serif;
  font-size: 10px;
  line-height: 13px;
  color: var(--g48);
}

.side-val {
  font-family: sans-serif;
  font-size: 10px;
  line-height: 13px;
  color: var(--g72);
}

.side-state {
  color: var(--g100);
}

.side-divider {
  height: 1px;
  margin: 4px 0 2px;
  background-color: var(--g24);
}

.side-heard {
  font-family: sans-serif;
  font-size: 10px;
  line-height: 13px;
  color: var(--g48);
}

/* ---------- 棋盘 ---------- */

.board-zone {
  display: flex;
  flex-grow: 1;
  justify-content: center;
  align-items: center;
  min-width: 0;
}

.board {
  position: relative;
  border: 1px solid var(--g24);
  border-radius: 2px;
  box-sizing: content-box;
}

.cell-wall {
  position: absolute;
  left: 0;
  top: 0;
  border: 1px solid var(--g24);
  background-color: var(--g06);
  box-sizing: border-box;
}

.cell-target {
  position: absolute;
  left: 0;
  top: 0;
  display: flex;
  justify-content: center;
  align-items: center;
  box-sizing: border-box;
}

/* 目标点:虚线圆角"放置槽"。
   设计规范里虚线正表示"待放置/待填充",与实线的箱子形成语义对照;
   尺寸用百分比,任何格子大小下都会被入位的箱子完整盖住 */
.target-slot {
  width: 58%;
  height: 58%;
  border: 1px dashed var(--g48);
  border-radius: 3px;
}

.piece {
  position: absolute;
  left: 0;
  top: 0;
  display: flex;
  justify-content: center;
  align-items: center;
  box-sizing: border-box;
  transition: transform 150ms cubic-bezier(0.16, 1, 0.3, 1);
}

/* 箱体:1px 72% 边框 + 12% 填充。
   内缩留白由 JS 按格子尺寸算成像素后经 inline style 传入 ——
   百分比 padding 会相对"父元素(整个棋盘)"计算,曾导致棋子被压没 */

.box-body {
  display: flex;
  justify-content: center;
  align-items: center;
  width: 100%;
  height: 100%;
  border: 1px solid var(--g72);
  border-radius: 4px;
  background-color: var(--g12);
  box-sizing: border-box;
}

.box-body-on {
  border-color: var(--g100);
}

.box-body-dead {
  border-style: dashed;
  border-color: var(--g48);
}

.box-mark {
  width: 26%;
  height: 26%;
  background-color: var(--g100);
  transform: rotate(45deg);
}

/* 小人:2px 全亮圆环(强焦点),环内亮条指示当前朝向 */

.player-ring {
  position: relative;
  width: 100%;
  height: 100%;
  border: 2px solid var(--g100);
  border-radius: 9999px;
  box-sizing: border-box;
}

.player-tick {
  position: absolute;
  background-color: var(--g100);
}

.tick-up {
  left: 44%;
  top: 8%;
  width: 12%;
  height: 16%;
}

.tick-down {
  left: 44%;
  top: 76%;
  width: 12%;
  height: 16%;
}

.tick-left {
  left: 8%;
  top: 44%;
  width: 16%;
  height: 12%;
}

.tick-right {
  left: 76%;
  top: 44%;
  width: 16%;
  height: 12%;
}

/* ---------- 状态行 ---------- */

.status-row {
  display: flex;
  flex-direction: row;
  justify-content: center;
  align-items: center;
  flex-shrink: 0;
  gap: 8px;
  height: 18px;
}

/* 顶部提示横幅(自动校准完成 / 手动校准倒计时) */
/* 居中提示:校准倒计时用大数字,其余为短句 */
.guide-wrap {
  position: absolute;
  left: 0;
  top: 0;
  width: 480px;
  height: 352px;
  display: flex;
  justify-content: center;
  align-items: center;
}

.guide-box {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
  min-width: 150px;
  padding: 14px 26px;
  background-color: rgba(0, 0, 0, 0.9);
  border: 1px solid var(--g72);
  border-radius: 6px;
  opacity: 0;
  transition: opacity 150ms;
}

.guide-on {
  opacity: 1;
}

.guide-box-done {
  border-color: var(--g100);
  background-color: var(--g12);
}

.guide-main-big {
  font-family: monospace;
  font-size: 46px;
  line-height: 52px;
  font-weight: 500;
}

.guide-sub {
  font-family: sans-serif;
  font-size: 12px;
  line-height: 16px;
  color: var(--g72);
  text-align: center;
}

.guide-main {
  font-family: sans-serif;
  font-size: 16px;
  line-height: 20px;
  font-weight: 500;
  color: var(--g100);
  text-align: center;
}

.deadlock-chip {
  display: flex;
  align-items: center;
  padding: 0 6px;
  border: 1px dashed var(--g72);
  border-radius: 4px;
  height: 15px;
}

.deadlock-text {
  font-family: sans-serif;
  font-size: 10px;
  font-weight: 500;
  color: var(--g72);
}

.status-text {
  font-family: sans-serif;
  font-size: 10px;
  color: var(--g48);
  text-align: center;
}

/* ---------- 覆盖层 ---------- */

.overlay {
  position: absolute;
  left: 0;
  top: 0;
  width: 480px;
  height: 352px;
  display: flex;
  justify-content: center;
  align-items: center;
}

.panel {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  min-width: 280px;
  padding: 16px 24px;
  background-color: rgba(0, 0, 0, 0.92);
  border: 1px solid var(--g72);
  border-radius: 6px;
}

/* ---------- 选关页 ---------- */

.select-panel {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  width: 448px;
  padding: 14px 16px;
  background-color: rgba(0, 0, 0, 0.92);
  border: 1px solid var(--g72);
  border-radius: 6px;
  box-sizing: border-box;
}

.select-head {
  display: flex;
  flex-direction: row;
  justify-content: space-between;
  align-items: center;
  width: 100%;
}

.select-title {
  font-family: sans-serif;
  font-size: 16px;
  font-weight: 500;
  color: var(--g100);
}

.select-progress {
  font-family: monospace;
  font-size: 11px;
  color: var(--g48);
}

/* 两行 × 5 列:方块 68px,列间 17px,行间 10px */
.level-grid {
  display: flex;
  flex-direction: row;
  flex-wrap: wrap;
  justify-content: center;
  gap: 10px 17px;
  width: 100%;
}

.level-card {
  position: relative;
  display: flex;
  flex-direction: column;
  justify-content: center;
  align-items: center;
  width: 68px;
  height: 60px;
  border: 1px solid var(--g24);
  border-radius: 6px;
  box-sizing: border-box;
}

.level-cleared {
  border-color: var(--g48);
  background-color: var(--g06);
}

.level-locked {
  border-style: dashed;
  border-color: var(--g24);
}

.level-focus {
  border-width: 2px;
  border-color: var(--g100);
  background-color: var(--g12);
}

.level-num {
  font-family: monospace;
  font-size: 24px;
  line-height: 28px;
  font-weight: 500;
  color: var(--g72);
}

.level-locked .level-num {
  color: var(--g24);
}

.level-focus .level-num {
  color: var(--g100);
}

.level-best {
  font-family: sans-serif;
  font-size: 10px;
  line-height: 12px;
  color: var(--g48);
}

/* 锁标志:上方半环 + 下方锁体,画在右上角 */
.level-lock {
  position: absolute;
  left: 46px;
  top: 6px;
  width: 12px;
  height: 13px;
}

.lock-shackle {
  position: absolute;
  left: 3px;
  top: 0;
  width: 6px;
  height: 6px;
  border: 1px solid var(--g48);
  border-radius: 9999px;
}

.lock-body {
  position: absolute;
  left: 1px;
  top: 5px;
  width: 10px;
  height: 8px;
  border: 1px solid var(--g48);
  border-radius: 2px;
  background-color: var(--g12);
}

/* 当前所在关卡的实心角标 */
.level-current {
  position: absolute;
  left: 5px;
  top: 5px;
  width: 5px;
  height: 5px;
  border-radius: 3px;
  background-color: var(--g100);
}

.select-info {
  font-family: sans-serif;
  font-size: 12px;
  line-height: 16px;
  color: var(--g72);
  text-align: center;
}

.select-hint {
  font-family: sans-serif;
  font-size: 10px;
  line-height: 13px;
  color: var(--g48);
  text-align: center;
}

.panel-kicker {
  font-family: sans-serif;
  font-size: 10px;
  font-weight: 500;
  color: var(--g48);
}

.panel-title {
  font-family: sans-serif;
  font-size: 22px;
  font-weight: 500;
  color: var(--g100);
}

.panel-line {
  font-family: sans-serif;
  font-size: 12px;
  line-height: 17px;
  color: var(--g72);
  text-align: center;
}

.panel-divider {
  width: 100%;
  height: 1px;
  background-color: var(--g24);
}

.panel-action {
  font-family: sans-serif;
  font-size: 11px;
  font-weight: 500;
  color: var(--g100);
}
</style>
