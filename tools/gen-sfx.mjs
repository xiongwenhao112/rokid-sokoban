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

// move: 短促轻点
{
  const s = make(0.07);
  addTone(s, 0, 0.06, [950, 900], 0.42, 55);
  writeFileSync(outDir + 'move.wav', wavBuffer(s));
}

// push: 低沉一顿
{
  const s = make(0.12);
  addTone(s, 0, 0.11, [240, 170], 0.55, 28);
  writeFileSync(outDir + 'push.wav', wavBuffer(s));
}

// goal: 两音上行叮咚
{
  const s = make(0.22);
  addTone(s, 0, 0.09, 660, 0.4, 30);
  addTone(s, 0.08, 0.13, 990, 0.42, 24);
  writeFileSync(outDir + 'goal.wav', wavBuffer(s));
}

// win: 四音上行小琶音
{
  const s = make(0.5);
  addTone(s, 0.0, 0.1, 523, 0.36, 18);
  addTone(s, 0.1, 0.1, 659, 0.36, 18);
  addTone(s, 0.2, 0.1, 784, 0.36, 18);
  addTone(s, 0.3, 0.19, 1046, 0.4, 14);
  writeFileSync(outDir + 'win.wav', wavBuffer(s));
}

// blocked: 低频短蜂鸣
{
  const s = make(0.09);
  addTone(s, 0, 0.08, 130, 0.3, 35, 'square');
  writeFileSync(outDir + 'blocked.wav', wavBuffer(s));
}

// undo: 轻快下行(撤销)
{
  const s = make(0.12);
  addTone(s, 0, 0.11, [780, 520], 0.34, 26);
  writeFileSync(outDir + 'undo.wav', wavBuffer(s));
}

// calib: 校准完成,柔和上行双音
{
  const s = make(0.2);
  addTone(s, 0, 0.08, 587, 0.3, 26);
  addTone(s, 0.07, 0.12, 880, 0.32, 20);
  writeFileSync(outDir + 'calib.wav', wavBuffer(s));
}

// deadlock: 低沉双击警告
{
  const s = make(0.26);
  addTone(s, 0, 0.09, 196, 0.34, 24);
  addTone(s, 0.13, 0.11, 165, 0.34, 22);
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
    s[i] = v * swell * 0.5;
  }
  writeFileSync(outDir + 'ambient.wav', wavBuffer(s));
}

console.log('sfx generated in', outDir);
