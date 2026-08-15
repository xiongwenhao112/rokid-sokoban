// 生成游戏音效(单声道 16bit WAV,极简仪表风)
// 运行: node tools/gen-sfx.mjs   产物写入 assets/sfx/
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const RATE = 22050;
const outDir = fileURLToPath(new URL('../assets/sfx/', import.meta.url));
mkdirSync(outDir, { recursive: true });

function wavBuffer(samples) {
  const n = samples.length;
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + n * 2, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);  // PCM
  buf.writeUInt16LE(1, 22);  // mono
  buf.writeUInt32LE(RATE, 24);
  buf.writeUInt32LE(RATE * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i += 1) {
    const v = Math.max(-1, Math.min(1, samples[i]));
    buf.writeInt16LE(Math.round(v * 32767), 44 + i * 2);
  }
  return buf;
}

// 叠加一段音:freq 可为 [起始,结束] 做滑音;env 指数衰减 + 短起音防爆音
function addTone(samples, startSec, durSec, freq, vol, decay, shape) {
  const start = Math.floor(startSec * RATE);
  const count = Math.floor(durSec * RATE);
  const [f0, f1] = Array.isArray(freq) ? freq : [freq, freq];
  const attack = Math.floor(0.004 * RATE);
  let phase = 0;
  for (let i = 0; i < count; i += 1) {
    const t = i / count;
    const f = f0 + (f1 - f0) * t;
    phase += (2 * Math.PI * f) / RATE;
    let s = Math.sin(phase);
    if (shape === 'square') {
      s = s >= 0 ? 0.6 : -0.6;
    }
    let env = Math.exp(-decay * (i / RATE));
    if (i < attack) {
      env *= i / attack;
    }
    const idx = start + i;
    if (idx < samples.length) {
      samples[idx] += s * vol * env;
    }
  }
}

function make(durSec) {
  return new Float64Array(Math.ceil(durSec * RATE));
}

// 峰值归一化到 target,保证在小扬声器上有足够响度
function normalize(samples, target) {
  let peak = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const a = Math.abs(samples[i]);
    if (a > peak) {
      peak = a;
    }
  }
  if (peak < 1e-6) {
    return;
  }
  const gain = target / peak;
  for (let i = 0; i < samples.length; i += 1) {
    samples[i] *= gain;
  }
}

// 说明:眼镜扬声器小、佩戴时离耳有距离,且常在户外环境。
// 因此音效统一按"够响、够长、频率落在人耳最敏感的 1–3kHz"来设计,
// 并叠加谐波增加穿透力;最后整体做峰值归一化,尽量贴近满量程。

// move: 走一步,清脆点击
{
  const s = make(0.16);
  addTone(s, 0, 0.14, [1400, 1150], 0.85, 26);
  addTone(s, 0, 0.10, [2800, 2300], 0.35, 34); // 二次谐波,提高穿透力
  normalize(s, 0.92);
  writeFileSync(outDir + 'move.wav', wavBuffer(s));
}

// push: 推箱,厚实一顿
{
  const s = make(0.24);
  addTone(s, 0, 0.22, [420, 260], 0.9, 14);
  addTone(s, 0, 0.16, [840, 520], 0.45, 18);
  addTone(s, 0, 0.09, 1300, 0.25, 30);
  normalize(s, 0.95);
  writeFileSync(outDir + 'push.wav', wavBuffer(s));
}

// goal: 箱子入位,明亮上行叮咚
{
  const s = make(0.42);
  addTone(s, 0, 0.18, 1046, 0.8, 12);
  addTone(s, 0.14, 0.28, 1568, 0.85, 9);
  addTone(s, 0.14, 0.2, 3136, 0.3, 14);
  normalize(s, 0.95);
  writeFileSync(outDir + 'goal.wav', wavBuffer(s));
}

// win: 过关,四音上行琶音
{
  const s = make(0.8);
  addTone(s, 0.0, 0.2, 1046, 0.75, 9);
  addTone(s, 0.14, 0.2, 1319, 0.75, 9);
  addTone(s, 0.28, 0.22, 1568, 0.8, 8);
  addTone(s, 0.42, 0.38, 2093, 0.85, 6);
  addTone(s, 0.42, 0.3, 3136, 0.3, 9);
  normalize(s, 0.96);
  writeFileSync(outDir + 'win.wav', wavBuffer(s));
}

// blocked: 撞墙,粗糙低鸣
{
  const s = make(0.2);
  addTone(s, 0, 0.18, 220, 0.8, 16, 'square');
  addTone(s, 0, 0.12, 440, 0.35, 20);
  normalize(s, 0.9);
  writeFileSync(outDir + 'blocked.wav', wavBuffer(s));
}

// undo: 撤销,下行滑音
{
  const s = make(0.26);
  addTone(s, 0, 0.24, [1600, 900], 0.8, 12);
  addTone(s, 0, 0.16, [3200, 1800], 0.3, 16);
  normalize(s, 0.92);
  writeFileSync(outDir + 'undo.wav', wavBuffer(s));
}

// calib: 校准完成,柔和上行双音
{
  const s = make(0.4);
  addTone(s, 0, 0.16, 1175, 0.75, 12);
  addTone(s, 0.13, 0.26, 1760, 0.8, 9);
  normalize(s, 0.94);
  writeFileSync(outDir + 'calib.wav', wavBuffer(s));
}

// deadlock: 死锁,低沉双击警告
{
  const s = make(0.46);
  addTone(s, 0, 0.18, 392, 0.8, 12, 'square');
  addTone(s, 0.22, 0.22, 294, 0.8, 11, 'square');
  normalize(s, 0.9);
  writeFileSync(outDir + 'deadlock.wav', wavBuffer(s));
}

// ambient: 8 秒无缝循环氛围垫音(极低音量,营造仪表舱氛围)
// 用互质周期的低频正弦叠加,首尾相位对齐保证循环无缝
{
  const dur = 8;
  const s = make(dur);
  const n = s.length;
  // 基频取整数倍循环次数,保证首尾连续
  const partials = [
    { cycles: 440, gain: 0.2 },   // 55Hz
    { cycles: 660, gain: 0.13 },  // 82.5Hz,纯五度
    { cycles: 880, gain: 0.07 },  // 110Hz,八度
  ];
  for (let i = 0; i < n; i += 1) {
    const t = i / n;
    let v = 0;
    for (const p of partials) {
      v += Math.sin(2 * Math.PI * p.cycles * t) * p.gain;
    }
    // 两个整周期的缓慢起伏,保持循环点连续
    const swell = 0.72 + 0.28 * Math.sin(2 * Math.PI * 2 * t);
    s[i] = v * swell;
  }
  normalize(s, 0.8);
  writeFileSync(outDir + 'ambient.wav', wavBuffer(s));
}

console.log('sfx generated in', outDir);
