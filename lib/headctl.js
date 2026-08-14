// 头控方向输入:四元数 -> 欧拉角 -> 相对校准基准的偏转 -> 方向触发状态机
// 纯逻辑,无 UI 依赖,可在 Node 中单测。
//
// 欧拉角换算公式与官方 capabilities/absolute-orientation-sensor 示例完全一致。
//
// 垂直方向(抬头/低头)采用双通道自动选择:
//   眼镜竖直佩戴时,依设备坐标系装法不同,"抬头低头"这个物理动作可能落在
//   分解结果的 pitch 分量或 roll 分量上(真机实测 Rokid Glasses 落在 roll)。
//   因此同时跟踪 Δpitch 与 Δroll(均相对校准基准),取幅度大的作为垂直信号,
//   任何装法都无需手动切换。
//
// 真机符号自检:若"看左走右",把 yawSign 取反;若"抬头走下",把 pitchSign
// 取反(对自动选中的垂直通道生效)。

export const HEAD_TUNING = {
  yawTrigger: 15,     // 左右转头触发阈值(度)
  pitchTrigger: 12,   // 抬头低头触发阈值(度)
  releaseRatio: 0.55, // 回到阈值的这个比例以内视为回中(迟滞,防抖)
  repeatMs: 0,        // 0 = 单步模式:偏转一次走一步,回中后才能再走(默认)
                      // >0 = 保持偏转时按该间隔(毫秒)连续步进
  alpha: 0.35,        // 偏转角 EMA 平滑系数(越小越平滑、越迟钝)
  yawSign: 1,         // +1: yaw 增大 = 向左看 => 向左走;取反则翻转左右
  pitchSign: 1,       // +1: 垂直信号增大 = 抬头 => 向上走;取反则翻转上下
};

export function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

export function wrapDeg(value) {
  let v = value % 360;
  if (v > 180) {
    v -= 360;
  } else if (v < -180) {
    v += 360;
  }
  return v;
}

// quaternion: [x, y, z, w](与传感器 sensor.quaternion 一致)
export function quatToEulerDeg(quaternion) {
  if (!Array.isArray(quaternion) || quaternion.length < 4) {
    return null;
  }
  const [x, y, z, w] = quaternion;
  if (![x, y, z, w].every((v) => typeof v === 'number' && Number.isFinite(v))) {
    return null;
  }

  const toDeg = 180 / Math.PI;

  const sinrCosp = 2 * (w * x + y * z);
  const cosrCosp = 1 - 2 * (x * x + y * y);
  const roll = Math.atan2(sinrCosp, cosrCosp) * toDeg;

  const sinp = 2 * (w * y - z * x);
  const pitch = Math.asin(clamp(sinp, -1, 1)) * toDeg;

  const sinyCosp = 2 * (w * z + x * y);
  const cosyCosp = 1 - 2 * (y * y + z * z);
  const yaw = Math.atan2(sinyCosp, cosyCosp) * toDeg;

  return { roll, pitch, yaw };
}

// 对一段时间内的欧拉角采样求平均,用作更稳的校准基准。
// yaw / roll 用圆均值(sin/cos 向量平均)处理 ±180° 环绕;pitch 用算术平均。
export function averageEuler(samples) {
  if (!Array.isArray(samples) || samples.length === 0) {
    return null;
  }
  let yawSin = 0;
  let yawCos = 0;
  let rollSin = 0;
  let rollCos = 0;
  let pitchSum = 0;
  let count = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const s = samples[i];
    if (!s || typeof s.yaw !== 'number' || typeof s.pitch !== 'number') {
      continue;
    }
    const yawRad = (s.yaw * Math.PI) / 180;
    yawSin += Math.sin(yawRad);
    yawCos += Math.cos(yawRad);
    const rollDeg = typeof s.roll === 'number' ? s.roll : 0;
    const rollRad = (rollDeg * Math.PI) / 180;
    rollSin += Math.sin(rollRad);
    rollCos += Math.cos(rollRad);
    pitchSum += s.pitch;
    count += 1;
  }
  if (count === 0) {
    return null;
  }
  return {
    roll: (Math.atan2(rollSin / count, rollCos / count) * 180) / Math.PI,
    pitch: pitchSum / count,
    yaw: (Math.atan2(yawSin / count, yawCos / count) * 180) / Math.PI,
  };
}

// 方向触发状态机:
//   - 相对校准基准的偏转超过阈值 => 进入该方向,立即触发一步
//   - 单步模式(repeatMs = 0):保持偏转不再触发,回中后解锁下一步
//   - 连走模式(repeatMs > 0):保持偏转每 repeatMs 连发一步
//   - 回到阈值 * releaseRatio 以内 => 回中,方向清零
export function createHeadController(tuning) {
  const cfg = Object.assign({}, HEAD_TUNING, tuning || {});

  const ctl = {
    calibrated: false,
    refYaw: 0,
    refPitch: 0,
    refRoll: 0,
    smYaw: 0,
    smPitch: 0,
    smRoll: 0,
    currentDir: null,
    lastStepAt: 0,

    isCalibrated() {
      return ctl.calibrated;
    },

    calibrate(euler) {
      if (!euler) {
        return false;
      }
      ctl.refYaw = euler.yaw;
      ctl.refPitch = euler.pitch;
      ctl.refRoll = typeof euler.roll === 'number' ? euler.roll : 0;
      ctl.smYaw = 0;
      ctl.smPitch = 0;
      ctl.smRoll = 0;
      ctl.currentDir = null;
      ctl.lastStepAt = 0;
      ctl.calibrated = true;
      return true;
    },

    reset() {
      ctl.calibrated = false;
      ctl.currentDir = null;
      ctl.smYaw = 0;
      ctl.smPitch = 0;
      ctl.smRoll = 0;
      ctl.lastStepAt = 0;
    },

    // 返回 { dir, step, dYaw, dPitch }
    //   dir:    当前处于哪个方向区('up'|'down'|'left'|'right'|null)
    //   step:   本次 update 是否应触发一步移动
    //   dYaw:   平滑后的左右偏转(已应用 yawSign)
    //   dPitch: 平滑后的垂直信号(自动选中的通道,已应用 pitchSign)
    update(euler, now) {
      if (!euler) {
        return { dir: ctl.currentDir, step: false, dYaw: ctl.smYaw, dPitch: 0 };
      }
      if (!ctl.calibrated) {
        ctl.calibrate(euler);
        return { dir: null, step: false, dYaw: 0, dPitch: 0 };
      }

      const rollVal = typeof euler.roll === 'number' ? euler.roll : ctl.refRoll;
      const rawYaw = wrapDeg(euler.yaw - ctl.refYaw) * cfg.yawSign;
      const rawPitch = wrapDeg(euler.pitch - ctl.refPitch);
      const rawRoll = wrapDeg(rollVal - ctl.refRoll);
      ctl.smYaw += cfg.alpha * (rawYaw - ctl.smYaw);
      ctl.smPitch += cfg.alpha * (rawPitch - ctl.smPitch);
      ctl.smRoll += cfg.alpha * (rawRoll - ctl.smRoll);

      // 垂直信号:pitch / roll 双通道取幅度大的那个
      const vertical =
        (Math.abs(ctl.smPitch) >= Math.abs(ctl.smRoll) ? ctl.smPitch : ctl.smRoll) *
        cfg.pitchSign;

      const yawRatio = Math.abs(ctl.smYaw) / cfg.yawTrigger;
      const pitchRatio = Math.abs(vertical) / cfg.pitchTrigger;

      let zoneDir = null;
      if (yawRatio >= 1 || pitchRatio >= 1) {
        if (yawRatio >= pitchRatio) {
          zoneDir = ctl.smYaw > 0 ? 'left' : 'right';
        } else {
          zoneDir = vertical > 0 ? 'up' : 'down';
        }
      }

      let step = false;

      if (ctl.currentDir) {
        const heldRatio = ctl.currentDir === 'left' || ctl.currentDir === 'right' ? yawRatio : pitchRatio;
        const heldSignOk =
          (ctl.currentDir === 'left' && ctl.smYaw > 0) ||
          (ctl.currentDir === 'right' && ctl.smYaw < 0) ||
          (ctl.currentDir === 'up' && vertical > 0) ||
          (ctl.currentDir === 'down' && vertical < 0);
        if (!heldSignOk || heldRatio < cfg.releaseRatio) {
          ctl.currentDir = null;
        }
      }

      if (zoneDir && zoneDir !== ctl.currentDir) {
        ctl.currentDir = zoneDir;
        ctl.lastStepAt = now;
        step = true;
      } else if (ctl.currentDir && cfg.repeatMs > 0 && now - ctl.lastStepAt >= cfg.repeatMs) {
        ctl.lastStepAt = now;
        step = true;
      }

      return { dir: ctl.currentDir, step, dYaw: ctl.smYaw, dPitch: vertical };
    },
  };

  return ctl;
}

export const DIR_DELTA = {
  up: { dx: 0, dy: -1 },
  down: { dx: 0, dy: 1 },
  left: { dx: -1, dy: 0 },
  right: { dx: 1, dy: 0 },
};
