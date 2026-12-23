// 头控方向输入:四元数 -> 姿态信号 -> "走一步 / 停稳自动校准" 触发状态机
// 纯逻辑,无 UI 依赖,可在 Node 中单测。
//
// 交互模型(自动校准制,无"回正"概念):
//   偏转超过阈值 => 触发一步并锁定;
//   锁定期间任何偏转都不触发(把头收回舒服位置即可,无判定压力);
//   头部真正停稳 => 自动校准:以当前姿态为新零点并解锁。停稳时长分两档——
//     收回到旧零点附近(中立区内)只需 recenterMs(快速通道,此处定零后剩余
//     偏移必小于触发阈值,不可能误走);停在中立区外才需要完整 rescueAfterMs。
//   计时只在停稳状态累计,移动中不计时,因此慢速收回不会被中途定零。
//
// 垂直信号(抬头/低头)采用重力向量法,不依赖欧拉角分解:
//   由四元数求出"参考系竖直轴在设备坐标系中的向量" u(旋转矩阵第三行)。
//   左右转头绕竖直轴旋转,u 数学上保持不变;抬头低头必然使 u 偏转。
//   以校准时的 u_ref 为基准、u_ref × 屏幕法线(设备 z 轴)为俯仰轴,
//   取带符号偏角作为垂直信号——任何佩戴装法都有效,侧向歪头会被投影剔除。
//   若校准时设备近似平放(俯仰轴退化),自动回退欧拉角 pitch/roll 双通道。
//
// 真机符号自检:若"看左走右",把 yawSign 取反;上下方向由首次"低头校准"
// 自动检测(pitchSign 仅为兜底默认值)。

export const HEAD_TUNING = {
  yawTrigger: 10,     // 左右转头触发阈值(度)
  pitchTrigger: 8,    // 抬头低头触发阈值(度)
  releaseRatio: 0.55, // 中立区比例(用于偏向指示与漂移自适应的判定)
  repeatMs: 0,        // 0 = 单步模式(默认);>0 = 保持同方向偏转时按该间隔连走(可选)
  alpha: 0.45,        // 信号 EMA 平滑系数(越小越平滑、越迟钝)
  yawSign: 1,         // +1: yaw 增大 = 向左看 => 向左走;取反则翻转左右
  pitchSign: -1,      // 上下方向符号(兜底默认值;首次"低头校准"会自动检测并覆盖)
  driftAdaptRate: 0.008, // 解锁等待触发时,中立区内基准缓慢跟随当前姿态的速率(0=关闭)
  rescueAfterMs: 1000,   // 自动校准:锁定后头部"连续停稳"该时长即以当前姿态定零解锁(0=关闭)
  recenterMs: 250,       // 快速解锁:头已回到旧零点附近(中立区内)时只需停稳该时长
                         // (此处定零剩余偏移必小于触发阈值,不会误走;0=关闭,统一用 rescueAfterMs)
  stableMotionDeg: 0.4,  // 判定"头部停稳"的帧间运动量阈值(度/帧,EMA)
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

function crossVec(a, b) {
  return {
    x: a.y * b.z - a.z * b.y,
    y: a.z * b.x - a.x * b.z,
    z: a.x * b.y - a.y * b.x,
  };
}

function dotVec(a, b) {
  return a.x * b.x + a.y * b.y + a.z * b.z;
}

function lenVec(a) {
  return Math.sqrt(dotVec(a, a));
}

function normVec(a) {
  if (!a || typeof a.x !== 'number' || typeof a.y !== 'number' || typeof a.z !== 'number') {
    return null;
  }
  const len = lenVec(a);
  if (!Number.isFinite(len) || len < 1e-6) {
    return null;
  }
  return { x: a.x / len, y: a.y / len, z: a.z / len };
}

// quaternion: [x, y, z, w](与传感器 sensor.quaternion 一致)
// 返回 { roll, pitch, yaw, up }:
//   欧拉角换算与官方 absolute-orientation-sensor 示例一致;
//   up = 参考系竖直轴在设备坐标系中的向量(旋转矩阵第三行)。
export function quatToPose(quaternion) {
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

  const up = {
    x: 2 * (x * z - y * w),
    y: 2 * (y * z + x * w),
    z: 1 - 2 * (x * x + y * y),
  };

  return { roll, pitch, yaw, up };
}

// 兼容旧调用:仅欧拉角
export function quatToEulerDeg(quaternion) {
  const pose = quatToPose(quaternion);
  if (!pose) {
    return null;
  }
  return { roll: pose.roll, pitch: pose.pitch, yaw: pose.yaw };
}

// 对一段时间内的姿态采样求平均,用作更稳的校准基准。
// yaw / roll 用圆均值处理 ±180° 环绕;pitch 算术平均;up 向量分量平均后归一化。
export function averageEuler(samples) {
  if (!Array.isArray(samples) || samples.length === 0) {
    return null;
  }
  let yawSin = 0;
  let yawCos = 0;
  let rollSin = 0;
  let rollCos = 0;
  let pitchSum = 0;
  let upX = 0;
  let upY = 0;
  let upZ = 0;
  let upCount = 0;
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
    if (s.up && typeof s.up.x === 'number') {
      upX += s.up.x;
      upY += s.up.y;
      upZ += s.up.z;
      upCount += 1;
    }
    count += 1;
  }
  if (count === 0) {
    return null;
  }
  const result = {
    roll: (Math.atan2(rollSin / count, rollCos / count) * 180) / Math.PI,
    pitch: pitchSum / count,
    yaw: (Math.atan2(yawSin / count, yawCos / count) * 180) / Math.PI,
  };
  if (upCount > 0) {
    const up = normVec({ x: upX / upCount, y: upY / upCount, z: upZ / upCount });
    if (up) {
      result.up = up;
    }
  }
  return result;
}

// 停稳观测器:逐帧喂入姿态,连续停稳满 stableMs 且样本足够时,给出该稳定段的
// 平均姿态。开局/换关/手动定零用它把"固定倒计时"换成"停稳即完成"——
// 头一稳就立刻定零开玩,固定时长仅作一直不停稳时的兜底上限;
// 且基准只取稳定段样本,不混入定零初期的头部晃动。
export function createStillnessTracker(options) {
  const cfg = Object.assign(
    { stableMs: 500, minSamples: 6, motionDeg: HEAD_TUNING.stableMotionDeg },
    options || {}
  );
  let prev = null;
  let stillSince = null;
  let samples = [];
  return {
    // 返回 { stable, baseline }:stable=true 时 baseline 为稳定段平均姿态
    push(pose, now) {
      if (!pose || typeof pose.yaw !== 'number' || typeof pose.pitch !== 'number') {
        return { stable: false, baseline: null };
      }
      if (prev) {
        const motion =
          Math.abs(wrapDeg(pose.yaw - prev.yaw)) + Math.abs(wrapDeg(pose.pitch - prev.pitch));
        if (motion >= cfg.motionDeg) {
          stillSince = null;
          samples = [];
        }
      }
      prev = pose;
      if (stillSince === null) {
        stillSince = now;
      }
      samples.push(pose);
      if (samples.length > 240) {
        samples.shift();
      }
      if (now - stillSince >= cfg.stableMs && samples.length >= cfg.minSamples) {
        return { stable: true, baseline: averageEuler(samples) };
      }
      return { stable: false, baseline: null };
    },
  };
}

export function createHeadController(tuning) {
  const cfg = Object.assign({}, HEAD_TUNING, tuning || {});

  const ctl = {
    calibrated: false,
    refYaw: 0,
    refPitch: 0,
    refRoll: 0,
    uRef: null,       // 校准时的竖直轴向量(设备坐标系)
    rAxis: null,      // 俯仰轴 = uRef × 设备 z 轴(单位向量)
    gravityOk: false, // 重力向量法是否可用(否则回退欧拉双通道)
    smYaw: 0,
    smVert: 0,
    armed: true,      // 是否已解锁(可触发下一步)
    currentDir: null, // 最近触发/保持的方向(供 HUD 显示)
    lastStepAt: 0,
    stillSince: null, // 本次连续停稳的起始时间(null = 未在停稳计时)
    waitMotion: false, // true = 需先观察到一次明显运动,停稳计时才生效
                       // (低头校准结束时置位,避免用户还低着头就被定零)
    motion: 0,        // 帧间运动量 EMA(度/帧,停稳判定用)
    prevRawYaw: null,
    prevRawVert: null,

    isCalibrated() {
      return ctl.calibrated;
    },

    calibrate(pose) {
      if (!pose) {
        return false;
      }
      ctl.refYaw = pose.yaw;
      ctl.refPitch = pose.pitch;
      ctl.refRoll = typeof pose.roll === 'number' ? pose.roll : 0;
      ctl.uRef = null;
      ctl.rAxis = null;
      ctl.gravityOk = false;
      const u = normVec(pose.up);
      if (u) {
        const r = crossVec(u, { x: 0, y: 0, z: 1 });
        if (lenVec(r) >= 0.3) {
          ctl.uRef = u;
          ctl.rAxis = normVec(r);
          ctl.gravityOk = true;
        }
      }
      ctl.smYaw = 0;
      ctl.smVert = 0;
      ctl.armed = true;
      ctl.currentDir = null;
      ctl.lastStepAt = 0;
      ctl.stillSince = null;
      ctl.waitMotion = false;
      ctl.motion = 0;
      ctl.prevRawYaw = null;
      ctl.prevRawVert = null;
      ctl.calibrated = true;
      return true;
    },

    reset() {
      ctl.calibrated = false;
      ctl.uRef = null;
      ctl.rAxis = null;
      ctl.gravityOk = false;
      ctl.smYaw = 0;
      ctl.smVert = 0;
      ctl.armed = true;
      ctl.currentDir = null;
      ctl.lastStepAt = 0;
      ctl.stillSince = null;
      ctl.waitMotion = false;
      ctl.motion = 0;
      ctl.prevRawYaw = null;
      ctl.prevRawVert = null;
    },

    // 运行时设置上下方向符号(首次"低头校准"检测后调用)
    setPitchSign(sign) {
      cfg.pitchSign = sign >= 0 ? 1 : -1;
      ctl.smVert = 0;
    },

    // 锁定触发,直到下一次自动校准完成才解锁;
    // 且要求先观察到一次明显运动(用户抬头离开当前姿态)后停稳计时才生效
    holdUntilCenter() {
      ctl.armed = false;
      ctl.currentDir = null;
      ctl.stillSince = null;
      ctl.waitMotion = true;
    },

    // 垂直信号(度,未平滑、未应用符号)
    verticalRaw(pose) {
      if (ctl.gravityOk && pose.up) {
        const u = normVec(pose.up);
        if (u) {
          const c = crossVec(ctl.uRef, u);
          const sinp = clamp(dotVec(c, ctl.rAxis), -1, 1);
          return (Math.asin(sinp) * 180) / Math.PI;
        }
      }
      // 回退:欧拉角 pitch / roll 双通道取幅度大的
      const rollVal = typeof pose.roll === 'number' ? pose.roll : ctl.refRoll;
      const dP = wrapDeg(pose.pitch - ctl.refPitch);
      const dR = wrapDeg(rollVal - ctl.refRoll);
      return Math.abs(dP) >= Math.abs(dR) ? dP : dR;
    },

    // 返回 { dir, step, dYaw, dPitch, armed, event, offAxis }
    //   dir:     最近触发/保持的方向('up'|'down'|'left'|'right'|null,自动校准后清空)
    //   step:    本次 update 是否应触发一步移动
    //   dYaw:    平滑后的左右偏转(已应用 yawSign)
    //   dPitch:  平滑后的垂直信号(已应用 pitchSign)
    //   armed:   是否处于解锁状态
    //   event:   'rescued'(自动校准完成)| null
    //   offAxis: 当前头部偏在哪个方向(超出中立区时;否则 null)
    update(pose, now) {
      if (!pose) {
        return { dir: ctl.currentDir, step: false, dYaw: ctl.smYaw, dPitch: ctl.smVert, armed: ctl.armed, event: null, offAxis: null };
      }
      if (!ctl.calibrated) {
        ctl.calibrate(pose);
        return { dir: null, step: false, dYaw: 0, dPitch: 0, armed: true, event: null, offAxis: null };
      }

      const rawYaw = wrapDeg(pose.yaw - ctl.refYaw) * cfg.yawSign;
      const rawVert = ctl.verticalRaw(pose) * cfg.pitchSign;
      ctl.smYaw += cfg.alpha * (rawYaw - ctl.smYaw);
      ctl.smVert += cfg.alpha * (rawVert - ctl.smVert);

      // 帧间运动量(停稳判定)
      if (ctl.prevRawYaw !== null) {
        const frameMove = Math.abs(rawYaw - ctl.prevRawYaw) + Math.abs(rawVert - ctl.prevRawVert);
        ctl.motion += 0.3 * (frameMove - ctl.motion);
      }
      ctl.prevRawYaw = rawYaw;
      ctl.prevRawVert = rawVert;

      const yawRatio = Math.abs(ctl.smYaw) / cfg.yawTrigger;
      const vertRatio = Math.abs(ctl.smVert) / cfg.pitchTrigger;
      const centered = yawRatio < cfg.releaseRatio && vertRatio < cfg.releaseRatio;

      // 解锁等待触发期间的漂移自适应:中立区内基准缓慢跟随当前姿态
      if (cfg.driftAdaptRate > 0 && ctl.armed && centered) {
        const k = cfg.driftAdaptRate;
        ctl.refYaw = wrapDeg(ctl.refYaw + k * wrapDeg(pose.yaw - ctl.refYaw));
        ctl.refPitch += k * wrapDeg(pose.pitch - ctl.refPitch);
        if (typeof pose.roll === 'number') {
          ctl.refRoll = wrapDeg(ctl.refRoll + k * wrapDeg(pose.roll - ctl.refRoll));
        }
        if (ctl.gravityOk && pose.up) {
          const u = normVec(pose.up);
          if (u) {
            const blended = normVec({
              x: ctl.uRef.x + k * (u.x - ctl.uRef.x),
              y: ctl.uRef.y + k * (u.y - ctl.uRef.y),
              z: ctl.uRef.z + k * (u.z - ctl.uRef.z),
            });
            if (blended) {
              const r = crossVec(blended, { x: 0, y: 0, z: 1 });
              if (lenVec(r) >= 0.3) {
                ctl.uRef = blended;
                ctl.rAxis = normVec(r);
              }
            }
          }
        }
      }

      let step = false;

      if (!ctl.armed) {
        if (cfg.repeatMs > 0 && ctl.currentDir) {
          // 可选连走:仍保持在上次方向的触发区之外时按间隔连发
          const heldRatio =
            ctl.currentDir === 'left' || ctl.currentDir === 'right' ? yawRatio : vertRatio;
          const heldSignOk =
            (ctl.currentDir === 'left' && ctl.smYaw > 0) ||
            (ctl.currentDir === 'right' && ctl.smYaw < 0) ||
            (ctl.currentDir === 'up' && ctl.smVert > 0) ||
            (ctl.currentDir === 'down' && ctl.smVert < 0);
          if (heldSignOk && heldRatio >= 1 && now - ctl.lastStepAt >= cfg.repeatMs) {
            ctl.lastStepAt = now;
            step = true;
          }
        } else if (cfg.rescueAfterMs > 0) {
          // 自动校准:头部连续停稳后,以当前姿态定零并解锁。
          // 已回到旧零点附近(中立区内)只需停稳 recenterMs 快速解锁——此处定零后
          // 剩余偏移必小于触发阈值,不可能误走;停在中立区外(换姿势)才需要完整
          // rescueAfterMs,防止收回中途的停顿被误当作新零点。
          // 计时仅在停稳时累计,移动中清零,慢速收回不会被中途定零。
          if (ctl.waitMotion) {
            if (ctl.motion >= cfg.stableMotionDeg) {
              ctl.waitMotion = false;
            }
          } else if (ctl.motion < cfg.stableMotionDeg) {
            if (ctl.stillSince === null) {
              ctl.stillSince = now;
            } else {
              const needMs =
                centered && cfg.recenterMs > 0
                  ? Math.min(cfg.recenterMs, cfg.rescueAfterMs)
                  : cfg.rescueAfterMs;
              if (now - ctl.stillSince >= needMs) {
                ctl.calibrate(pose);
                return { dir: null, step: false, dYaw: 0, dPitch: 0, armed: true, event: 'rescued', offAxis: null };
              }
            }
          } else {
            ctl.stillSince = null;
          }
        }
      }

      if (ctl.armed && (yawRatio >= 1 || vertRatio >= 1)) {
        ctl.currentDir =
          yawRatio >= vertRatio
            ? ctl.smYaw > 0
              ? 'left'
              : 'right'
            : ctl.smVert > 0
              ? 'up'
              : 'down';
        ctl.armed = false;
        ctl.lastStepAt = now;
        ctl.stillSince = null;
        ctl.waitMotion = false;
        step = true;
      }

      // 当前偏向(超出中立区时),供 HUD 指示
      let offAxis = null;
      if (yawRatio >= cfg.releaseRatio || vertRatio >= cfg.releaseRatio) {
        offAxis =
          yawRatio >= vertRatio
            ? ctl.smYaw > 0
              ? 'left'
              : 'right'
            : ctl.smVert > 0
              ? 'up'
              : 'down';
      }

      return {
        dir: ctl.currentDir,
        step,
        dYaw: ctl.smYaw,
        dPitch: ctl.smVert,
        armed: ctl.armed,
        event: null,
        offAxis,
      };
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
