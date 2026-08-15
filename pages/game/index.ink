<script type="application/json" def>
{
  "navigationBarTitleText": "推箱子",
  "description": "头控加语音推箱子游戏页面:校准正视方向后可通过左右转头和抬头低头移动,也可直接说上、下、左、右控制小人推箱子。共 10 关,支持镜腿单击重新校准、滑动撤销与重开;姿态传感器不可用时自动切换为按键模式。",
  "schema": {
    "data": {
      "type": "object",
      "properties": {
        "level": {
          "type": "number",
          "minimum": 1,
          "maximum": 10,
          "description": "起始关卡序号,1 到 10,默认从第 1 关开始"
        }
      }
    }
  }
}
</script>

<script setup>
import wx from 'wx';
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
const SFX_FILES = {
  move: '/assets/sfx/move.wav',
  push: '/assets/sfx/push.wav',
  goal: '/assets/sfx/goal.wav',
  win: '/assets/sfx/win.wav',
  blocked: '/assets/sfx/blocked.wav',
};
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
    phase: 'boot',          // boot | ready | calib | probe | play | win | clear
    introShow: false,       // 玩法介绍面板(ready/calib/probe 全程复用同一块面板)
    introAction: '',        // 面板底部动作行(单击开始 / 校准倒计时 / 低头提示)
    introHint: '',          // 面板底部辅助小字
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
    wallCells: [],
    targetCells: [],
    boxViews: [],
    playerView: { tx: 0, ty: 0 },
    facing: 'up',
    headDir: '',
    headReady: true,        // 就绪点:解锁(可走)时亮
    headYawText: '+00',
    headPitchText: '+00',
    voiceSupported: false,
    voiceListening: false,
    voiceStatus: '未开启',
    voiceText: '',
    voiceDir: '',
    guideShow: false,       // 顶部回正引导横幅是否可见(JS 计算,模板零逻辑)
    guideDone: false,       // done 态(已回正/已自动校准,短暂显示)
    guideText: '',
    guideTri: '',           // 回正指示方向:left/right/up/down
    winMoves: '000',
    winPushes: '000',
  },

  onLoad(query) {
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
    this.calibInBanner = false;
    this.hostFocused = true;
    this.initSfx();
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
      phase: 'ready',
      mode: sensorReady ? 'head' : 'keys',
      voiceSupported: voiceReady,
      voiceListening: false,
      voiceStatus: voiceReady ? VOICE_TEXT.ready : VOICE_TEXT.unavailable,
      voiceText: '',
      voiceDir: '',
      statusText: '',
      introShow: true,
      introAction: sensorReady ? '单击镜腿开始' : '单击开始(按键模式)',
      introHint: sensorReady
        ? '前滑 从第 1 关开始 · 后滑 重置方向校准'
        : '未检测到姿态传感器 · 前滑 从第 1 关开始',
    });
  },

  onShow() {
    this.pageVisible = true;
    if (this.sensor && this.data.mode === 'head') {
      try {
      this.sensor.start();
      } catch (_error) {}
    }
    this.startVoiceRecognition();
  },

  onHide() {
    this.pageVisible = false;
    this.stopSensor();
    this.pauseVoiceRecognition();
    if (this.data.phase === 'calib' || this.data.phase === 'probe') {
      this.cancelCalibration();
      this.cancelProbe();
      this.showGuide('', '', '');
      this.calibInBanner = false;
      this.setData({
        phase: 'ready',
        statusText: '',
        introShow: true,
        introAction: '单击镜腿开始',
        introHint: '前滑 从第 1 关开始 · 后滑 重置方向校准',
      });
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
  },

  // 宿主焦点:失焦暂停头控,回焦后由自动校准重新定零
  onHostBlur() {
    this.hostFocused = false;
    this.pauseVoiceRecognition();
    if (this.data.phase === 'calib' || this.data.phase === 'probe') {
      this.cancelCalibration();
      this.cancelProbe();
      this.showGuide('', '', '');
      this.calibInBanner = false;
      this.setData({
        phase: 'ready',
        statusText: '',
        introShow: true,
        introAction: this.data.mode === 'head' ? '单击镜腿开始' : '单击开始(按键模式)',
        introHint: '',
      });
    } else if (this.data.phase === 'play' && this.data.mode === 'head') {
      this.headCtl.holdUntilCenter();
      this.setData({ headReady: false });
    }
  },

  onHostFocus() {
    this.hostFocused = true;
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
    if (t.length === 1) {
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

    if (this.data.phase !== 'play' || this.data.mode !== 'head') {
      return;
    }

    const now = Date.now();
    const r = this.headCtl.update(pose, now);
    if (r.step && r.dir) {
      this.stepDir(r.dir);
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
  showGuide(kind, text, tri) {
    if (this.guideTimer) {
      clearTimeout(this.guideTimer);
      this.guideTimer = null;
    }
    const show = kind !== '';
    const done = kind === 'done';
    if (
      this.data.guideShow !== show ||
      this.data.guideDone !== done ||
      this.data.guideText !== text ||
      this.data.guideTri !== tri
    ) {
      this.setData({ guideShow: show, guideDone: done, guideText: text, guideTri: tri });
    }
    if (done) {
      this.guideTimer = setTimeout(() => {
        this.guideTimer = null;
        if (this.data.guideDone) {
          this.setData({ guideShow: false, guideDone: false, guideText: '', guideTri: '' });
        }
      }, 900);
    }
  },

  // 带倒计时的校准:提示目视前方,期间持续采样,结束时用平均姿态做基准
  // useBanner: true = 顶部横幅倒计时(游戏中重校准 / 每关开局),不弹面板;
  //            false = 在玩法介绍面板内倒计时(首次进入游戏)
  beginCalibration(seconds, useBanner) {
    this.cancelCalibration();
    this.showGuide('', '', '');
    this.calibSamples = [];
    this.calibRemaining = seconds;
    this.calibInBanner = !!useBanner;
    if (useBanner) {
      this.setData({ phase: 'calib', headDir: '' });
      this.showGuide('need', '校准中 ' + seconds + ' · 请目视前方', '');
    } else {
      // 开始流程:在玩法介绍面板内原地倒计时
      this.setData({
        phase: 'calib',
        headDir: '',
        introShow: true,
        introAction: '校准中 ' + seconds + ' · 请目视前方,保持不动',
        introHint: '',
      });
    }
    this.calibTimer = setInterval(() => {
      this.calibRemaining -= 1;
      if (this.calibRemaining >= 1) {
        if (this.calibInBanner) {
          this.showGuide('need', '校准中 ' + this.calibRemaining + ' · 请目视前方', '');
        } else {
          this.setData({ introAction: '校准中 ' + this.calibRemaining + ' · 请目视前方,保持不动' });
        }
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

    // 游戏中横幅式重新校准:直接回到游戏并给完成反馈
    if (this.calibInBanner) {
      this.calibInBanner = false;
      this.enterPlay('已重新校准');
      this.showGuide('done', '校准完成', '');
      return;
    }

    // 首次使用且未学习过上下方向:进入一次性"低头校准"
    if (this.data.mode === 'head' && !this.storedSign && baseline) {
      this.beginProbe();
      return;
    }
    this.enterPlay('校准完成 · 转头/抬头低头移动 · 单击重新校准');
  },

  // ---------- 低头校准(一次性自动确定上下方向) ----------

  beginProbe() {
    this.cancelProbe();
    this.showGuide('', '', '');
    this.probeHits = 0;
    this.setData({
      phase: 'probe',
      statusText: '',
      introShow: true,
      introAction: '请低头看向地面',
      introHint: '首次使用确定上下方向,只做一次;检测到低头后自动开始',
    });
    this.probeTimer = setTimeout(() => {
      this.probeTimer = null;
      if (this.data.phase !== 'probe') {
        return;
      }
      this.headCtl.holdUntilCenter();
      this.enterPlay('未检测到低头,使用默认上下方向;若反了可在开始页后滑重置');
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
      introShow: false,
      introAction: '',
      introHint: '',
      statusText:
        message ||
        (this.data.mode === 'head'
          ? '转头/抬头低头移动 · 单击重新校准 · 前滑撤销 · 后滑重开'
          : '按键模式:前滑前进 · 后滑转向 · 单击撤销'),
    });
    this.startVoiceRecognition();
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
    this.setData(
      Object.assign(
        {
          boxViews: this.buildBoxViews(cell),
          playerView: this.buildPlayerView(cell),
          movesText: pad3(game.moves),
          pushesText: pad3(game.pushes),
          deadlock: hasDeadlockedBox(game),
        },
        extra || {}
      )
    );
  },

  // ---------- 游戏动作 ----------

  startGame() {
    if (this.data.mode === 'head') {
      this.beginCalibration(CALIB_SECONDS_START);
    } else {
      this.enterPlay();
    }
  },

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
      this.beginCalibration(CALIB_SECONDS_START, true);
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
      this.beginCalibration(CALIB_SECONDS_START, true);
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
    if (typeof Sound === 'undefined') {
      return;
    }
    const names = Object.keys(SFX_FILES);
    for (let i = 0; i < names.length; i += 1) {
      try {
        const s = new Sound(SFX_FILES[names[i]]);
        s.volume = 0.6;
        this.sfx[names[i]] = s;
      } catch (_error) {}
    }
  },

  playSfx(name) {
    const s = this.sfx && this.sfx[name];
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

    if (phase === 'ready') {
      if (code === 'Enter') {
        event.preventDefault();
        this.armVoice();
        this.startGame();
      } else if (code === 'ArrowUp') {
        // 清除进度,从第 1 关重新开始(重开整个游戏的非语音入口)
        event.preventDefault();
        try {
          wx.removeStorageSync(LEVEL_STORE_KEY);
        } catch (_error) {}
        this.loadLevel(0);
        this.setData({ introHint: '已重置进度 · 将从第 1 关开始' });
      } else if (code === 'ArrowDown' && mode === 'head') {
        // 重置已学习的上下方向,下次开始将重新做低头校准
        event.preventDefault();
        try {
          wx.removeStorageSync(SIGN_STORE_KEY);
        } catch (_error) {}
        this.storedSign = 0;
        this.setData({ introHint: '已重置方向校准,开始后将重新低头检测' });
      }
      return;
    }

    if (phase === 'calib' || phase === 'probe') {
      // 校准期间忽略输入,保持动作干净
      if (code === 'Enter') {
        event.preventDefault();
      }
      return;
    }

    if (phase === 'win') {
      if (code === 'Enter') {
        event.preventDefault();
        this.armVoice();
        this.nextLevel();
      }
      return;
    }

    if (phase === 'clear') {
      if (code === 'Enter') {
        event.preventDefault();
        this.armVoice();
        this.restartGame();
      }
      return;
    }

    if (phase !== 'play') {
      return;
    }

    if (mode === 'head') {
      if (code === 'Enter') {
        event.preventDefault();
        // 按键回调是宿主认可的交互调用点,借这一下解除熔断并开启语音
        this.startVoiceRecognition(true);
        this.beginCalibration(CALIB_SECONDS_RECENTER, true);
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
        <text class="hud-title">SOKOBAN</text>
        <text class="hud-level">{{ levelNo }}/{{ levelTotal }} {{ levelName }}</text>
      </view>
      <view class="hud-right">
        <text class="hud-metric">MOV {{ movesText }}</text>
        <text class="hud-metric">PSH {{ pushesText }}</text>
        <view class="ready-dot {{ headReady ? 'ready-on' : '' }}" ink:if="{{ mode === 'head' }}"></view>
        <view class="mode-chip">
          <text class="mode-chip-text">{{ mode === 'head' ? 'HEAD' : 'KEYS' }}</text>
        </view>
        <view class="head-meter" ink:if="{{ mode === 'head' }}">
          <view class="meter-tick meter-up {{ headDir === 'UP' ? 'meter-on' : '' }}"></view>
          <view class="meter-tick meter-down {{ headDir === 'DOWN' ? 'meter-on' : '' }}"></view>
          <view class="meter-tick meter-left {{ headDir === 'LEFT' ? 'meter-on' : '' }}"></view>
          <view class="meter-tick meter-right {{ headDir === 'RIGHT' ? 'meter-on' : '' }}"></view>
          <view class="meter-core"></view>
        </view>
        <text class="hud-delta" ink:if="{{ mode === 'head' }}">Y{{ headYawText }} P{{ headPitchText }}</text>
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
          <text class="side-key">重开游戏</text>
          <text class="side-val">说重新游戏</text>
        </view>
        <view class="side-item" ink:if="{{ mode === 'head' }}">
          <text class="side-key">校准/语音</text>
          <text class="side-val">单击</text>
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
          <text class="side-key">重开游戏</text>
          <text class="side-val">说重新游戏</text>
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
          <view class="target-mark"></view>
        </view>

        <view
          class="piece box"
          ink:for="{{ boxViews }}"
          ink:key="id"
          style="width: {{ cell }}px; height: {{ cell }}px; transform: translate({{ item.tx }}px, {{ item.ty }}px);"
        >
          <view class="box-body {{ item.onTarget ? 'box-body-on' : '' }} {{ item.dead ? 'box-body-dead' : '' }}">
            <view class="box-mark" ink:if="{{ item.onTarget }}"></view>
          </view>
        </view>

        <view
          class="piece player"
          style="width: {{ cell }}px; height: {{ cell }}px; transform: translate({{ playerView.tx }}px, {{ playerView.ty }}px);"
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
      <view class="guide-banner {{ guideShow ? 'guide-on' : '' }} {{ guideDone ? 'guide-banner-done' : '' }}">
        <text class="guide-text">{{ guideText }}</text>
      </view>
    </view>

    <view class="overlay" ink:if="{{ introShow }}">
      <view class="panel">
        <text class="panel-kicker">HEAD + VOICE SOKOBAN</text>
        <text class="panel-title">推箱子</text>
        <text class="panel-line" ink:if="{{ mode === 'head' }}">转头 / 抬头低头 = 上下左右移动推箱</text>
        <text class="panel-line" ink:if="{{ mode === 'head' }}">走一步 → 停稳约 1 秒自动就绪 → 再走</text>
        <text class="panel-line" ink:if="{{ mode === 'head' }}">单击 重新校准 · 前滑 撤销 · 后滑 重开</text>
        <text class="panel-line" ink:if="{{ mode === 'keys' }}">前滑 前进 · 后滑 转向 · 单击 撤销</text>
        <text class="panel-line" ink:if="{{ voiceSupported }}">也可直接说「上、下、左、右」移动</text>
        <view class="panel-divider"></view>
        <text class="panel-action">{{ introAction }}</text>
        <text class="panel-hint">{{ introHint }}</text>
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

.hud-title {
  font-family: sans-serif;
  font-size: 11px;
  font-weight: 500;
  color: var(--g72);
}

.hud-level {
  font-family: monospace;
  font-size: 11px;
  color: var(--g48);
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

.mode-chip {
  display: flex;
  align-items: center;
  padding: 1px 6px;
  border: 1px solid var(--g24);
  border-radius: 4px;
}

.mode-chip-text {
  font-family: sans-serif;
  font-size: 10px;
  font-weight: 500;
  color: var(--g48);
}

.head-meter {
  position: relative;
  width: 22px;
  height: 22px;
  border: 1px solid var(--g24);
  border-radius: 4px;
}

.meter-core {
  position: absolute;
  left: 9px;
  top: 9px;
  width: 2px;
  height: 2px;
  background-color: var(--g48);
}

.meter-tick {
  position: absolute;
  background-color: var(--g24);
}

.meter-up {
  left: 9px;
  top: 2px;
  width: 2px;
  height: 5px;
}

.meter-down {
  left: 9px;
  top: 13px;
  width: 2px;
  height: 5px;
}

.meter-left {
  left: 2px;
  top: 9px;
  width: 5px;
  height: 2px;
}

.meter-right {
  left: 13px;
  top: 9px;
  width: 5px;
  height: 2px;
}

.meter-on {
  background-color: var(--g100);
}

.hud-delta {
  font-family: monospace;
  font-size: 10px;
  color: var(--g48);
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

.target-mark {
  width: 30%;
  height: 30%;
  border: 1px solid var(--g48);
  transform: rotate(45deg);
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

/* 箱体:内缩留白 + 1px 72% 边框 + 12% 填充 */
.box {
  padding: 4px;
}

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
.player {
  padding: 4px;
}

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
.guide-wrap {
  position: absolute;
  left: 0;
  top: 38px;
  width: 480px;
  display: flex;
  justify-content: center;
}

.guide-banner {
  display: flex;
  flex-direction: row;
  align-items: center;
  gap: 8px;
  padding: 5px 14px;
  background-color: rgba(0, 0, 0, 0.88);
  border: 1px solid var(--g72);
  border-radius: 4px;
  opacity: 0;
  transition: opacity 150ms;
}

.guide-on {
  opacity: 1;
}

.guide-banner-done {
  border-color: var(--g100);
  background-color: var(--g12);
}

.guide-text {
  font-family: sans-serif;
  font-size: 15px;
  font-weight: 500;
  color: var(--g100);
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

.panel-hint {
  font-family: sans-serif;
  font-size: 10px;
  line-height: 14px;
  color: var(--g48);
  text-align: center;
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
