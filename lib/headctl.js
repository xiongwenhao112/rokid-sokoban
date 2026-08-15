// 头控方向输入:四元数 -> 姿态信号 -> "偏转一步 / 归位解锁" 触发状态机
// 纯逻辑,无 UI 依赖,可在 Node 中单测。
//
// 交互模型(严格单步):
//   偏转超过阈值 => 触发一步并立即锁定;锁定期间任何方向(含反向)都不再触发;
//   左右与上下的偏转都回到中立区(阈值 * releaseRatio 以内)=> 解锁,可触发下一步。
//
// 垂直信号(抬头/低头)采用重力向量法,不依赖欧拉角分解:
//   由四元数求出"参考系竖直轴在设备坐标系中的向量" u(旋转矩阵第三行)。
//   左右转头绕竖直轴旋转,u 数学上保持不变;抬头低头必然使 u 偏转。
//   以校准时的 u_ref 为基准、u_ref × 屏幕法线(设备 z 轴)为俯仰轴,
//   取带符号偏角作为垂直信号——任何佩戴装法都有效,侧向歪头会被投影剔除。
//   若校准时设备近似平放(u 与 z 轴几乎平行,俯仰轴退化),自动回退到
//   欧拉角 pitch/roll 双通道方案。
//
// 真机符号自检:若"看左走右",把 yawSign 取反;若"抬头走下",把 pitchSign 取反。

export const HEAD_TUNING = {
  yawTrigger: 10,     // 左右转头触发阈值(度)
  pitchTrigger: 8,    // 抬头低头触发阈值(度)
  releaseRatio: 0.55, // 归位判定:左右和上下都回到 阈值*该比例 以内才解锁
  repeatMs: 0,        // 0 = 严格单步(默认);>0 = 保持同方向偏转时按该间隔连走(可选)
  alpha: 0.45,        // 信号 EMA 平滑系数(越小越平滑、越迟钝)
  yawSign: 1,         // +1: yaw 增大 = 向左看 => 向左走;取反则翻转左右
  pitchSign: -1,      // 上下方向符号(兜底默认值;首次"低头校准"会自动检测并覆盖)
  driftAdaptRate: 0.008, // 游戏中自动校准:处于中立区时基准向当前姿态缓慢跟随的速率
                         // (每帧比例,60Hz 下约 2 秒时间常数;0 = 关闭)
  rescueAfterMs: 800,    // 自动校准:锁定超过该时长仍未回正、且头部已保持稳定时,
                         // 自动以当前姿态重建基准并解锁(0 = 关闭;repeatMs>0 时不生效)
  stableMotionDeg: 0.6,  // 判定"头部稳定"的帧间运动量阈值(度/帧,EMA)
  centerDwellMs: 250,    // 回正判定:需在中立区内持续停留该时长才解锁,
                         // 防止快速回摆"穿过中心冲到对侧"被误判为新指令(0 = 立即解锁)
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
    lockedAt: 0,      // 最近一次进入锁定态的时间(自愈计时用)
    centeredSince: 0, // 本次进入中立区的起始时间(回正停留计时用)
    motion: 0,        // 帧间运动量 EMA(度/帧,稳定度判定用)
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
      ctl.lockedAt = 0;
      ctl.centeredSince = 0;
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
      ctl.lockedAt = 0;
      ctl.centeredSince = 0;
      ctl.motion = 0;
      ctl.prevRawYaw = null;
      ctl.prevRawVert = null;
    },

    // 运行时设置上下方向符号(首次"低头校准"检测后调用)
    setPitchSign(sign) {
      cfg.pitchSign = sign >= 0 ? 1 : -1;
      ctl.smVert = 0;
    },

    // 锁定触发,直到头部归位到中立区才重新解锁
    // (用于方向校准结束时,避免用户还低着头就误触发)
    // lockedAt 置 0:此场景下不启用卡死自愈,由用户正常回正解锁
    holdUntilCenter() {
      ctl.armed = false;
      ctl.currentDir = null;
      ctl.lockedAt = 0;
      ctl.centeredSince = 0;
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
    //   dir:     最近触发/保持的方向('up'|'down'|'left'|'right'|null,归位后清空)
    //   step:    本次 update 是否应触发一步移动
    //   dYaw:    平滑后的左右偏转(已应用 yawSign)
    //   dPitch:  平滑后的垂直信号(已应用 pitchSign)
    //   armed:   是否处于解锁状态
    //   event:   本帧发生的状态事件:'recentered'(已回正解锁)| 'rescued'(卡死自愈)| null
    //   offAxis: 当前头部偏在哪个方向(超出中立区时,供"请回正"引导显示;否则 null)
    //   settling: 锁定中且已回到中立区,正在停留计时(供"回正中"提示显示)
    update(pose, now) {
      if (!pose) {
        return { dir: ctl.currentDir, step: false, dYaw: ctl.smYaw, dPitch: ctl.smVert, armed: ctl.armed, event: null, offAxis: null, settling: false };
      }
      if (!ctl.calibrated) {
        ctl.calibrate(pose);
        return { dir: null, step: false, dYaw: 0, dPitch: 0, armed: true, event: null, offAxis: null, settling: false };
      }

      const rawYaw = wrapDeg(pose.yaw - ctl.refYaw) * cfg.yawSign;
      const rawVert = ctl.verticalRaw(pose) * cfg.pitchSign;
      ctl.smYaw += cfg.alpha * (rawYaw - ctl.smYaw);
      ctl.smVert += cfg.alpha * (rawVert - ctl.smVert);

      // 帧间运动量(稳定度):用于判定用户是否已停住头部
      if (ctl.prevRawYaw !== null) {
        const frameMove = Math.abs(rawYaw - ctl.prevRawYaw) + Math.abs(rawVert - ctl.prevRawVert);
        ctl.motion += 0.3 * (frameMove - ctl.motion);
      }
      ctl.prevRawYaw = rawYaw;
      ctl.prevRawVert = rawVert;

      const yawRatio = Math.abs(ctl.smYaw) / cfg.yawTrigger;
      const vertRatio = Math.abs(ctl.smVert) / cfg.pitchTrigger;
      const centered = yawRatio < cfg.releaseRatio && vertRatio < cfg.releaseRatio;

      // 游戏中自动校准:解锁状态且处于中立区时,基准向当前姿态缓慢跟随,
      // 无感吸收传感器漂移和坐姿缓慢变化;刻意的快速偏转不受影响。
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
      let event = null;

      if (!ctl.armed) {
        if (!centered) {
          // 离开中立区:停留计时清零,下次进入重新计
          ctl.centeredSince = 0;
        }
        if (centered) {
          // 回到中立区:需持续停留 centerDwellMs 才算真正回正解锁,
          // 快速"穿过中心"不满足停留,冲到对侧也不会误触发
          if (ctl.centeredSince === 0) {
            ctl.centeredSince = now;
          }
          if (cfg.centerDwellMs <= 0 || now - ctl.centeredSince >= cfg.centerDwellMs) {
            ctl.armed = true;
            ctl.currentDir = null;
            ctl.centeredSince = 0;
            event = 'recentered';
          }
        } else if (cfg.repeatMs > 0 && ctl.currentDir) {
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
        } else if (
          cfg.rescueAfterMs > 0 &&
          cfg.repeatMs === 0 &&
          ctl.lockedAt > 0 &&
          now - ctl.lockedAt >= cfg.rescueAfterMs &&
          ctl.motion < cfg.stableMotionDeg
        ) {
          // 卡死自愈:长时间未回正且头部已停稳,说明基准和用户的"正中"感受
          // 已对不上——以当前姿态重建基准并解锁,相当于自动做了一次校准。
          // 直接返回,避免用重建前的旧偏转比率误触发移动。
          ctl.calibrate(pose);
          return { dir: null, step: false, dYaw: 0, dPitch: 0, armed: true, event: 'rescued', offAxis: null };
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
        ctl.lockedAt = now;
        ctl.centeredSince = 0;
        step = true;
      }

      // 当前偏向(超出中立区时),供"请回正"方向引导显示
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
        event,
        offAxis,
        settling: !ctl.armed && centered,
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
