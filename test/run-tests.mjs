// Node 测试:BFS 求解器验证关卡可通关 + 引擎/头控单元测试
// 运行: node test/run-tests.mjs
import {
  LEVELS,
  parseLevel,
  tryMove,
  isWin,
  snapshot,
  restore,
  isCornerDeadlock,
  hasDeadlockedBox,
  key,
} from '../lib/sokoban.js';
import {
  quatToEulerDeg,
  quatToPose,
  wrapDeg,
  createHeadController,
  createStillnessTracker,
  averageEuler,
} from '../lib/headctl.js';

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

// ---------- BFS 求解器(仅测试用) ----------
function stateKey(player, boxes) {
  const parts = boxes.map((b) => b.x + ',' + b.y).sort();
  return player.x + ',' + player.y + '|' + parts.join(';');
}

function solve(rows, maxNodes = 1200000) {
  const start = parseLevel(rows);
  if (isWin(start)) {
    return { solvable: true, pushes: 0, moves: 0 };
  }
  const dirs = [
    [0, -1],
    [0, 1],
    [-1, 0],
    [1, 0],
  ];
  const seen = new Set([stateKey(start.player, start.boxes)]);
  let frontier = [snapshot(start)];
  let depth = 0;
  let nodes = 0;

  while (frontier.length > 0 && nodes < maxNodes) {
    depth += 1;
    const next = [];
    for (const snap of frontier) {
      for (const [dx, dy] of dirs) {
        restore(start, snap);
        const r = tryMove(start, dx, dy);
        if (!r.moved) continue;
        nodes += 1;
        const k = stateKey(start.player, start.boxes);
        if (seen.has(k)) continue;
        seen.add(k);
        if (r.win) {
          return { solvable: true, moves: depth, pushes: start.pushes, nodes };
        }
        // 剪枝:死角箱子的分支不再扩展
        if (r.pushed && r.deadlock) continue;
        next.push(snapshot(start));
      }
    }
    frontier = next;
  }
  return { solvable: false, nodes };
}

// ---------- 1. 关卡可解性 ----------
console.log('[levels]');
check('15 levels defined', LEVELS.length === 15, 'count=' + LEVELS.length);
const allPushes = [];
for (const level of LEVELS) {
  const t0 = Date.now();
  const r = solve(level.rows);
  check(
    'level ' + level.name + ' solvable',
    r.solvable,
    'nodes=' + r.nodes
  );
  if (r.solvable) {
    allPushes.push(r.pushes);
    // 选关页会把 optimal 当作"最优 N 推"展示给玩家,必须与求解器一致
    check(
      'level ' + level.name + ' optimal matches solver',
      level.optimal === r.pushes,
      'declared=' + level.optimal + ' solver=' + r.pushes
    );
    console.log(
      '       moves=' + r.moves + ' pushes=' + r.pushes + ' (' + (Date.now() - t0) + 'ms)'
    );
  }
}
check(
  'all 15 levels increase in push difficulty',
  allPushes.length === 15 && allPushes.every((count, index) => index === 0 || count > allPushes[index - 1]),
  'pushes=' + allPushes.join(',')
);

// ---------- 2. 引擎行为 ----------
console.log('[engine]');
{
  const s = parseLevel(LEVELS[0].rows); // # @$. #  player(2,2) box(3,2) target(4,2)
  check('parse player', s.player.x === 2 && s.player.y === 2);
  check('parse box', s.boxAt.has(key(3, 2)));
  check('parse target', s.targets.has(key(4, 2)));

  let r = tryMove(s, 0, -1); // 向上,空地
  check('move to floor', r.moved && !r.pushed && s.player.y === 1);
  r = tryMove(s, 0, -1); // 向上,墙
  check('wall blocks', !r.moved && s.player.y === 1 && s.moves === 1);

  restore(s, snapshot(parseLevel(LEVELS[0].rows)));
  const undoSnap = snapshot(s);
  r = tryMove(s, 1, 0); // 推箱子到目标点
  check('push box', r.moved && r.pushed && s.boxAt.has(key(4, 2)));
  check('win detected', r.win && isWin(s));
  check('counters', s.moves === 1 && s.pushes === 1);

  restore(s, undoSnap);
  check('undo restores', s.player.x === 2 && s.boxAt.has(key(3, 2)) && s.moves === 0 && s.pushes === 0);
}
{
  // 推箱撞墙 / 推箱撞箱
  const s = parseLevel([
    '######',
    '#@$$.#',
    '#.   #',
    '######',
  ]);
  let r = tryMove(s, 1, 0);
  check('box-into-box blocked', !r.moved);
  const s2 = parseLevel([
    '#####',
    '#@$##',
    '#  .#',
    '#####',
  ]);
  r = tryMove(s2, 1, 0);
  check('box-into-wall blocked', !r.moved);
}
{
  // 死角检测:角落非目标 => 死锁;角落是目标 => 不算
  const s = parseLevel([
    '#####',
    '# $@#',
    '#   #',
    '#.  #',
    '#####',
  ]);
  const r = tryMove(s, -1, 0); // 把箱子推进左上角 (1,1)
  check('corner deadlock flagged', r.pushed && r.deadlock && hasDeadlockedBox(s));
  check('corner target not deadlock', !isCornerDeadlock(parseLevel([
    '#####',
    '#*@ #',
    '#   #',
    '#####',
  ]), 1, 1));
}

// ---------- 3. 姿态换算 ----------
console.log('[euler]');
{
  const e0 = quatToEulerDeg([0, 0, 0, 1]);
  check('identity => 0,0,0', Math.abs(e0.roll) < 1e-9 && Math.abs(e0.pitch) < 1e-9 && Math.abs(e0.yaw) < 1e-9);

  const h = Math.SQRT1_2;
  const ez = quatToEulerDeg([0, 0, h, h]); // 绕 z 轴 90°
  check('rot z 90 => yaw 90', Math.abs(ez.yaw - 90) < 1e-6, 'yaw=' + ez.yaw);
  const ey = quatToEulerDeg([0, h, 0, h]); // 绕 y 轴 90°
  check('rot y 90 => pitch 90', Math.abs(ey.pitch - 90) < 1e-6, 'pitch=' + ey.pitch);

  check('wrap 350 => -10', wrapDeg(350) === -10);
  check('wrap -190 => 170', wrapDeg(-190) === 170);
  check('bad quat => null', quatToEulerDeg([0, 0, 1]) === null && quatToEulerDeg(null) === null);

  const p0 = quatToPose([0, 0, 0, 1]);
  check('identity pose up=(0,0,1)', Math.abs(p0.up.z - 1) < 1e-9 && Math.abs(p0.up.x) < 1e-9);

  // 校准采样平均
  const avg = averageEuler([
    { yaw: 10, pitch: 4 },
    { yaw: 20, pitch: 6 },
  ]);
  check('averageEuler simple mean', Math.abs(avg.yaw - 15) < 1e-9 && Math.abs(avg.pitch - 5) < 1e-9);

  const wrapAvg = averageEuler([
    { yaw: 179, pitch: 0 },
    { yaw: -179, pitch: 0 },
  ]);
  check('averageEuler wraps at 180', Math.abs(Math.abs(wrapAvg.yaw) - 180) < 1e-6, 'yaw=' + wrapAvg.yaw);

  const rollWrapAvg = averageEuler([
    { yaw: 0, pitch: 0, roll: 179 },
    { yaw: 0, pitch: 0, roll: -179 },
  ]);
  check('averageEuler roll wraps at 180', Math.abs(Math.abs(rollWrapAvg.roll) - 180) < 1e-6, 'roll=' + rollWrapAvg.roll);

  const avgUp = averageEuler([
    { yaw: 0, pitch: 0, up: { x: 0, y: 1, z: 0 } },
    { yaw: 0, pitch: 0, up: { x: 0.02, y: 0.98, z: 0 } },
  ]);
  check('averageEuler averages up vector', !!avgUp.up && avgUp.up.y > 0.99, JSON.stringify(avgUp.up));

  check('averageEuler empty => null', averageEuler([]) === null && averageEuler(null) === null);
  check(
    'averageEuler skips bad samples',
    Math.abs(averageEuler([null, { yaw: 8, pitch: 2 }, {}]).yaw - 8) < 1e-9
  );
}

// ---------- 4. 头控状态机(自动校准制) ----------
// 测试固定自己的调参,不依赖 HEAD_TUNING 默认值
const TUNE = {
  alpha: 1,
  yawTrigger: 15,
  pitchTrigger: 12,
  releaseRatio: 0.55,
  repeatMs: 0,
  yawSign: 1,
  pitchSign: 1,
  driftAdaptRate: 0,
  rescueAfterMs: 500,
  recenterMs: 250,
  stableMotionDeg: 0.4,
};

// 持续喂同一姿态,直到自动校准触发;返回 { r, t }
function settle(ctl, pose, from) {
  let t = from;
  for (let i = 0; i < 80; i += 1) {
    t += 50;
    const r = ctl.update(pose, t);
    if (r.event === 'rescued') {
      return { r, t };
    }
  }
  return { r: null, t };
}

console.log('[headctl]');
{
  const mk = (yaw, pitch, roll = 0) => ({ roll, pitch, yaw }); // 无 up => 欧拉回退通道

  // —— 基本循环:触发 -> 锁定 -> 停稳 0.5s 自动校准 -> 再触发 ——
  const ctl = createHeadController(TUNE);
  ctl.calibrate(mk(0, 0));

  let r = ctl.update(mk(0, 0), 0);
  check('centered => armed, no dir', r.dir === null && !r.step && r.armed);

  r = ctl.update(mk(20, 0), 50); // 超阈值 => left,并锁定
  check('step fires and locks', r.dir === 'left' && r.step && !r.armed);
  check('locked shows offAxis', r.offAxis === 'left');

  r = ctl.update(mk(20, 0), 100);
  check('held, no auto-walk', !r.step && !r.armed);

  r = ctl.update(mk(-20, 0), 150); // 锁定期间摆到反向:不触发
  check('opposite swing while locked blocked', !r.step && !r.armed);
  check('offAxis tracks live deflection', r.offAxis === 'right');

  const s1 = settle(ctl, mk(-20, 0), 200); // 停在 -20°,连续停稳 => 自动校准
  check('auto-calib fires after stillness', s1.r !== null && s1.r.event === 'rescued' && s1.r.armed);
  check('auto-calib zeroes at current pose', s1.r !== null && Math.abs(s1.r.dYaw) < 1e-9 && Math.abs(s1.r.dPitch) < 1e-9);
  check('auto-calib takes at least rescueAfterMs', s1.t - 200 >= 500, 't=' + s1.t);

  r = ctl.update(mk(-20, 0), s1.t + 50); // 新零点就在这里:不触发
  check('event fires only once', r.event === null && !r.step && r.armed);

  r = ctl.update(mk(-40, 0), s1.t + 100); // 相对新零点 -20 => right
  check('next step from new zero', r.step && r.dir === 'right');

  // —— 移动中不计时:持续晃动永不自动校准 ——
  const ctlMv = createHeadController(TUNE);
  ctlMv.calibrate(mk(0, 0));
  ctlMv.update(mk(20, 0), 0); // 锁定
  let rescuedWhileMoving = false;
  let wob = 20;
  for (let i = 1; i <= 60; i += 1) {
    wob = wob === 20 ? 22 : 20; // 每帧 2° 抖动 => 运动量约 2 > 0.4
    const rr = ctlMv.update(mk(wob, 0), i * 50);
    if (rr.event === 'rescued') {
      rescuedWhileMoving = true;
    }
  }
  check('no auto-calib while moving', !rescuedWhileMoving);

  // —— holdUntilCenter:需先观察到明显运动,停稳计时才生效 ——
  const ctlH = createHeadController(TUNE);
  ctlH.calibrate(mk(0, 0));
  ctlH.holdUntilCenter();
  let rescuedTooEarly = false;
  for (let i = 0; i < 30; i += 1) {
    const rr = ctlH.update(mk(5, 0), i * 50); // 一直保持不动
    if (rr.event === 'rescued') {
      rescuedTooEarly = true;
    }
  }
  check('holdUntilCenter waits for motion first', !rescuedTooEarly);
  ctlH.update(mk(25, 0), 2000); // 明显运动一次
  const s2 = settle(ctlH, mk(25, 0), 2000); // 然后停稳 => 自动校准
  check('holdUntilCenter releases after move+still', s2.r !== null && s2.r.armed);

  // —— 连走模式(显式开启 repeatMs)——
  const ctlRep = createHeadController(Object.assign({}, TUNE, { repeatMs: 520 }));
  ctlRep.calibrate(mk(100, 0));
  r = ctlRep.update(mk(120, 0), 100);
  check('repeat mode: entry step', r.step);
  r = ctlRep.update(mk(120, 0), 300);
  check('repeat mode: not yet', !r.step);
  r = ctlRep.update(mk(120, 0), 700); // 700-100 >= 520
  check('repeat mode: fires after interval', r.step && r.dir === 'left');

  // —— 欧拉回退:roll 通道(样本无 up 向量,基线约 90°)——
  const ctlR = createHeadController(TUNE);
  ctlR.calibrate(mk(0, 0, 90));
  r = ctlR.update(mk(0, 0, 104), 0); // Δroll=+14 => up
  check('fallback roll drives up', r.dir === 'up' && r.step, 'dPitch=' + r.dPitch);
  const s3 = settle(ctlR, mk(0, 0, 104), 0); // 停稳 => 零点移到 104
  check('fallback roll re-arms', s3.r !== null && s3.r.armed);
  r = ctlR.update(mk(0, 0, 90), s3.t + 50); // 相对新零点 -14 => down
  check('fallback roll drives down', r.dir === 'down' && r.step);

  // —— 欧拉回退:双通道取幅度大的 ——
  const ctlD = createHeadController(TUNE);
  ctlD.calibrate(mk(0, 0, 0));
  r = ctlD.update(mk(0, 13, 5), 0);
  check('fallback pitch dominates', r.dir === 'up' && r.step);
  const ctlD2 = createHeadController(TUNE);
  ctlD2.calibrate(mk(0, 0, 0));
  r = ctlD2.update(mk(0, 3, -20), 0);
  check('fallback roll dominates', r.dir === 'down' && r.step);

  // —— 主导轴:左右 vs 垂直,取归一化比例大的 ——
  const ctl2 = createHeadController(TUNE);
  ctl2.calibrate(mk(0, 0));
  r = ctl2.update(mk(30, 13), 0); // yaw 30/15=2.0 vs 垂直 13/12≈1.08 => left
  check('dominant axis wins', r.dir === 'left' && r.step);

  // —— yaw 环绕 ——
  const ctl3 = createHeadController(TUNE);
  ctl3.calibrate(mk(179, 0));
  r = ctl3.update(mk(-175, 0), 0);
  check('yaw wrap small delta', r.dir === null, 'dYaw=' + r.dYaw);
  r = ctl3.update(mk(-160, 0), 100);
  check('yaw wrap crosses 180', r.dir === 'left' && r.step, 'dYaw=' + r.dYaw);

  // —— 符号翻转 ——
  const ctl4 = createHeadController(Object.assign({}, TUNE, { yawSign: -1 }));
  ctl4.calibrate(mk(0, 0));
  r = ctl4.update(mk(20, 0), 0);
  check('yawSign flip', r.dir === 'right' && r.step);

  const ctl4b = createHeadController(Object.assign({}, TUNE, { pitchSign: -1 }));
  ctl4b.calibrate(mk(0, 0));
  r = ctl4b.update(mk(0, 20), 0);
  check('pitchSign flip', r.dir === 'down' && r.step);

  const ctlRS = createHeadController(Object.assign({}, TUNE, { pitchSign: -1 }));
  ctlRS.calibrate(mk(0, 0, 90));
  r = ctlRS.update(mk(0, 0, 104), 0); // +14 * -1 => down
  check('pitchSign applies to roll channel', r.dir === 'down' && r.step);

  // —— setPitchSign:运行时翻转(低头校准用) ——
  const ctlSP = createHeadController(TUNE);
  ctlSP.calibrate(mk(0, 0));
  ctlSP.setPitchSign(-1);
  r = ctlSP.update(mk(0, 14), 0);
  check('setPitchSign flips at runtime', r.dir === 'down' && r.step);

  // —— 未校准时首帧自动校准 ——
  const ctl5 = createHeadController(TUNE);
  r = ctl5.update(mk(55, 5), 0);
  check('auto calibrate first frame', ctl5.isCalibrated() && r.dir === null);
  r = ctl5.update(mk(75, 5), 100);
  check('auto calibrated baseline works', r.dir === 'left' && r.step);

  // —— 漂移自适应(解锁等待期,中立区内) ——
  const ctlDr = createHeadController(Object.assign({}, TUNE, { driftAdaptRate: 0.5, rescueAfterMs: 0 }));
  ctlDr.calibrate(mk(0, 0));
  for (let i = 0; i < 12; i += 1) {
    ctlDr.update(mk(6, 0), i * 16);
  }
  r = ctlDr.update(mk(6, 0), 300);
  check('drift adapts baseline in neutral', Math.abs(r.dYaw) < 1.5, 'dYaw=' + r.dYaw);
  r = ctlDr.update(mk(26, 0), 400); // 相对吸收后的基准 +20 => left
  check('adapted baseline still triggers', r.dir === 'left' && r.step);

  // —— 快速解锁通道:收回中立区只需停稳 recenterMs;中立区外仍需完整 rescueAfterMs ——
  // 同一输入序列(触发 -> 一帧收回原位 -> 保持不动)在两套参数下对比解锁时刻
  const seqRescueAt = (tuning) => {
    const c = createHeadController(Object.assign({}, TUNE, tuning));
    c.calibrate(mk(0, 0));
    c.update(mk(20, 0), 0); // 触发并锁定
    for (let t = 50; t <= 4000; t += 50) {
      if (c.update(mk(0, 0), t).event === 'rescued') {
        return t;
      }
    }
    return null;
  };
  const tFast = seqRescueAt({ recenterMs: 250 });
  const tNoFast = seqRescueAt({ recenterMs: 0 });
  check('recenter fast path unlocks sooner', tFast !== null && tNoFast !== null && tFast < tNoFast, tFast + ' vs ' + tNoFast);
  check('recenterMs=0 keeps full rescue wait', tNoFast !== null && tNoFast >= 500, 't=' + tNoFast);

  // 中立区外(把 rescueAfterMs 拉到不可及)不允许走快速通道
  const ctlOut = createHeadController(Object.assign({}, TUNE, { rescueAfterMs: 60000, recenterMs: 250 }));
  ctlOut.calibrate(mk(0, 0));
  ctlOut.update(mk(20, 0), 0); // 触发并锁定,之后停在 +20°(中立区外)不动
  let outRescued = false;
  for (let t = 50; t <= 3000; t += 50) {
    if (ctlOut.update(mk(20, 0), t).event === 'rescued') {
      outRescued = true;
    }
  }
  check('fast path only inside neutral zone', !outRescued);
  // 同参数、同时长,收回中立区则解锁(证明上面不是被 60s 挡住的假阴性)
  const ctlIn = createHeadController(Object.assign({}, TUNE, { rescueAfterMs: 60000, recenterMs: 250 }));
  ctlIn.calibrate(mk(0, 0));
  ctlIn.update(mk(20, 0), 0);
  let inRescuedAt = null;
  for (let t = 50; t <= 3000 && inRescuedAt === null; t += 50) {
    if (ctlIn.update(mk(0, 0), t).event === 'rescued') {
      inRescuedAt = t;
    }
  }
  check('fast path works with huge rescueAfterMs', inRescuedAt !== null, 't=' + inRescuedAt);

  // 快速解锁同样是定零:解锁后当前姿态就是新零点
  const rIn = ctlIn.update(mk(0, 0), 3050);
  check('fast unlock zeroes at current pose', rIn.armed && Math.abs(rIn.dYaw) < 1e-9 && !rIn.step);
  const rIn2 = ctlIn.update(mk(20, 0), 3100); // 相对新零点 +20 => left
  check('next step fires from fast-unlock zero', rIn2.step && rIn2.dir === 'left');
}

// ---------- 4b. 停稳观测器(自适应定零) ----------
console.log('[stillness]');
{
  const mk = (yaw, pitch) => ({ roll: 0, pitch, yaw });

  // 连续停稳满 stableMs 且样本足够 => 提前完成,基准为稳定段平均
  const tr = createStillnessTracker({ stableMs: 500, minSamples: 6, motionDeg: 0.4 });
  let done = null;
  for (let i = 0; i <= 20 && !done; i += 1) {
    const st = tr.push(mk(10, 5), i * 50);
    if (st.stable) {
      done = { t: i * 50, baseline: st.baseline };
    }
  }
  check('tracker finishes right at stableMs', done !== null && done.t === 500, done ? 't=' + done.t : 'never');
  check(
    'tracker baseline is the held pose',
    done !== null && Math.abs(done.baseline.yaw - 10) < 1e-9 && Math.abs(done.baseline.pitch - 5) < 1e-9
  );

  // 中途大动作重置计时,且基准只取动作之后的稳定段(不混入之前的姿态)
  const tr2 = createStillnessTracker({ stableMs: 500, minSamples: 6, motionDeg: 0.4 });
  for (let i = 0; i <= 8; i += 1) {
    tr2.push(mk(0, 0), i * 50); // 先在 0° 停 400ms(不满 stableMs)
  }
  check('motion resets tracker', tr2.push(mk(15, 0), 450).stable === false);
  let done2 = null;
  for (let t = 500; t <= 2500 && !done2; t += 50) {
    const st = tr2.push(mk(15, 0), t);
    if (st.stable) {
      done2 = { t, baseline: st.baseline };
    }
  }
  check('tracker restarts timing after motion', done2 !== null && done2.t - 450 >= 500, done2 ? 't=' + done2.t : 'never');
  check('baseline excludes pre-motion samples', done2 !== null && Math.abs(done2.baseline.yaw - 15) < 1e-9);

  // 时长够但样本太少不提前完成;垃圾输入不计入
  const tr3 = createStillnessTracker({ stableMs: 100, minSamples: 6, motionDeg: 0.4 });
  const a = tr3.push(mk(0, 0), 0);
  const b = tr3.push(mk(0, 0), 200);
  check('tracker waits for minSamples', !a.stable && !b.stable);
  check('tracker ignores garbage pose', tr3.push(null, 300).stable === false && tr3.push({}, 350).stable === false);
}

// ---------- 5. 重力向量法(真实四元数) ----------
console.log('[gravity]');
{
  // Hamilton 乘法,[x,y,z,w] 存储;qmul(a,b) 表示先转 b 再转 a(R = Ra·Rb)
  function qmul(a, b) {
    const [x1, y1, z1, w1] = a;
    const [x2, y2, z2, w2] = b;
    return [
      w1 * x2 + x1 * w2 + y1 * z2 - z1 * y2,
      w1 * y2 - x1 * z2 + y1 * w2 + z1 * x2,
      w1 * z2 + x1 * y2 - y1 * x2 + z1 * w2,
      w1 * w2 - x1 * x2 - y1 * y2 - z1 * z2,
    ];
  }
  function qaxis(ax, ay, az, deg) {
    const h = (deg * Math.PI) / 360;
    const s = Math.sin(h);
    return [ax * s, ay * s, az * s, Math.cos(h)];
  }

  const q0 = qaxis(1, 0, 0, 90); // 竖直佩戴基准位(设备绕 x 轴 90°)
  const pose0 = quatToPose(q0);
  check('worn pose up = device y', Math.abs(pose0.up.y - 1) < 1e-9, JSON.stringify(pose0.up));

  const g = createHeadController(TUNE);
  g.calibrate(pose0);

  // 纯左右转头(绕世界竖直轴 30°):垂直信号必须为 0,水平触发
  let r = g.update(quatToPose(qmul(qaxis(0, 0, 1, 30), q0)), 0);
  check('pure yaw keeps vertical 0', Math.abs(r.dPitch) < 1e-6, 'dPitch=' + r.dPitch);
  check('pure yaw triggers horizontal', (r.dir === 'left' || r.dir === 'right') && r.step);

  let s = settle(g, pose0, 0); // 收回基准位停稳 => 自动校准解锁
  check('gravity re-arms via auto-calib', s.r !== null && s.r.armed);

  // 纯抬头低头(绕设备横轴 ±20°):垂直信号 ≈ ±20,yaw 不受影响
  r = g.update(quatToPose(qaxis(1, 0, 0, 110)), s.t + 50); // 90+20
  check('pitch magnitude ~20', Math.abs(Math.abs(r.dPitch) - 20) < 0.5, 'dPitch=' + r.dPitch);
  check('pitch triggers vertical', (r.dir === 'up' || r.dir === 'down') && r.step);
  check('pitch leaves yaw ~0', Math.abs(r.dYaw) < 1.0, 'dYaw=' + r.dYaw);
  const firstVertDir = r.dir;

  s = settle(g, pose0, s.t + 50); // 回基准位停稳
  r = g.update(quatToPose(qaxis(1, 0, 0, 70)), s.t + 50); // 90-20 反向
  check('opposite pitch flips dir', r.step && (r.dir === 'up' || r.dir === 'down') && r.dir !== firstVertDir);

  s = settle(g, pose0, s.t + 50); // 回基准位停稳
  // 歪头(绕设备自身 z 轴 20°,耳朵向肩膀):垂直信号应被投影剔除
  r = g.update(quatToPose(qmul(q0, qaxis(0, 0, 1, 20))), s.t + 50);
  check('ear tilt gives no vertical', Math.abs(r.dPitch) < 1e-6, 'dPitch=' + r.dPitch);

  // 设备平放(up ≈ 设备 z):俯仰轴退化,自动回退欧拉通道
  const flat = createHeadController(TUNE);
  flat.calibrate(quatToPose([0, 0, 0, 1]));
  r = flat.update({ yaw: 0, pitch: 14, roll: 0, up: { x: 0, y: 0, z: 1 } }, 0);
  check('flat pose falls back to euler', r.dir === 'up' && r.step, 'dPitch=' + r.dPitch);
}

console.log('');
console.log(passed + ' passed, ' + failed + ' failed');
process.exit(failed > 0 ? 1 : 0);
