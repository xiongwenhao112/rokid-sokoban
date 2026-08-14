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

function solve(rows, maxNodes = 400000) {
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
for (const level of LEVELS) {
  const t0 = Date.now();
  const r = solve(level.rows);
  check(
    'level ' + level.name + ' solvable',
    r.solvable,
    'nodes=' + r.nodes
  );
  if (r.solvable) {
    console.log(
      '       moves=' + r.moves + ' pushes=' + r.pushes + ' (' + (Date.now() - t0) + 'ms)'
    );
  }
}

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

// ---------- 4. 头控状态机 ----------
// 测试固定自己的调参,不依赖 HEAD_TUNING 默认值(默认值属于真机手感,可自由调整)
const TUNE = {
  alpha: 1,
  yawTrigger: 15,
  pitchTrigger: 12,
  releaseRatio: 0.55,
  repeatMs: 0,
  yawSign: 1,
  pitchSign: 1,
  driftAdaptRate: 0,
  rescueAfterMs: 0,
  stableMotionDeg: 0.25,
  centerDwellMs: 0,
};

console.log('[headctl]');
{
  const mk = (yaw, pitch, roll = 0) => ({ roll, pitch, yaw }); // 无 up => 走欧拉回退通道

  // —— 严格单步 + 归位门 ——
  const ctl = createHeadController(TUNE); // alpha=1 关闭平滑便于断言
  ctl.calibrate(mk(100, 0));

  let r = ctl.update(mk(100, 0), 0);
  check('centered => armed, no dir', r.dir === null && !r.step && r.armed);

  r = ctl.update(mk(120, 0), 100); // +20° 超过 15° => left,并锁定
  check('yaw+ => left step & lock', r.dir === 'left' && r.step && !r.armed);

  r = ctl.update(mk(120, 0), 300);
  check('held, no auto-walk', !r.step);

  r = ctl.update(mk(120, 0), 5000);
  check('held long, still no auto-walk', !r.step);

  r = ctl.update(mk(80, 0), 5100); // 未归位直接摆到反向(-20°)
  check('flip without recenter blocked', !r.step && !r.armed);

  r = ctl.update(mk(70, 0), 5150); // 反向压得更深也不触发
  check('deep flip still blocked', !r.step && !r.armed);

  r = ctl.update(mk(100, -20), 5200); // 未归位就低头,同样不触发
  check('vertical while locked blocked', !r.step && !r.armed);

  r = ctl.update(mk(102, 3), 5300); // 双轴都回中立区 => 解锁
  check('recenter unlocks', r.armed && r.dir === null && !r.step);

  r = ctl.update(mk(100, 14), 5400); // 解锁后抬头 => up
  check('vertical fires after recenter', r.dir === 'up' && r.step);

  ctl.update(mk(100, 2), 5500); // 归位
  r = ctl.update(mk(100, -14), 5600); // 低头 => down
  check('down after recenter', r.dir === 'down' && r.step);

  ctl.update(mk(100, 1), 5700); // 归位
  r = ctl.update(mk(120, 0), 5800); // 再次向左 => 又走一步
  check('re-entry steps again', r.dir === 'left' && r.step);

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
  r = ctlR.update(mk(0, 0, 96), 100); // 6° < 6.6 => 归位
  check('fallback roll releases', r.armed && r.dir === null);
  r = ctlR.update(mk(0, 0, 76), 200); // Δroll=-14 => down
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
  const ctl4 = createHeadController(Object.assign({}, TUNE, { yawSign: -1, pitchSign: -1 }));
  ctl4.calibrate(mk(0, 0));
  r = ctl4.update(mk(20, 0), 0);
  check('yawSign flip', r.dir === 'right' && r.step);
  ctl4.update(mk(2, 0), 50); // 归位
  r = ctl4.update(mk(0, 20), 100);
  check('pitchSign flip', r.dir === 'down' && r.step);

  const ctlRS = createHeadController(Object.assign({}, TUNE, { pitchSign: -1 }));
  ctlRS.calibrate(mk(0, 0, 90));
  r = ctlRS.update(mk(0, 0, 104), 0); // +14 * -1 => down
  check('pitchSign applies to roll channel', r.dir === 'down' && r.step);

  // —— 未校准时首帧自动校准 ——
  const ctl5 = createHeadController(TUNE);
  r = ctl5.update(mk(55, 5), 0);
  check('auto calibrate first frame', ctl5.isCalibrated() && r.dir === null);
  r = ctl5.update(mk(75, 5), 100);
  check('auto calibrated baseline works', r.dir === 'left' && r.step);

  // —— setPitchSign:运行时翻转上下方向(低头校准用) ——
  const ctlSP = createHeadController(TUNE);
  ctlSP.calibrate(mk(0, 0));
  ctlSP.setPitchSign(-1);
  r = ctlSP.update(mk(0, 14), 0); // +14 * -1 => down
  check('setPitchSign flips at runtime', r.dir === 'down' && r.step);

  // —— holdUntilCenter:锁定直到归位 ——
  const ctlH = createHeadController(TUNE);
  ctlH.calibrate(mk(0, 0));
  ctlH.holdUntilCenter();
  r = ctlH.update(mk(20, 0), 0); // 未归位,超阈值也不触发
  check('holdUntilCenter blocks', !r.step && !r.armed);
  r = ctlH.update(mk(2, 0), 100); // 归位解锁
  check('holdUntilCenter releases on center', r.armed && !r.step);
  r = ctlH.update(mk(20, 0), 200);
  check('after hold release triggers', r.step && r.dir === 'left');

  // —— 游戏中自动校准(漂移自适应) ——
  const ctlDr = createHeadController(Object.assign({}, TUNE, { driftAdaptRate: 0.5 }));
  ctlDr.calibrate(mk(0, 0));
  for (let i = 0; i < 12; i += 1) {
    ctlDr.update(mk(6, 0), i * 16); // 中立区内的持续小偏移被缓慢吸收
  }
  r = ctlDr.update(mk(6, 0), 300);
  check('drift adapts baseline in neutral', Math.abs(r.dYaw) < 1.5, 'dYaw=' + r.dYaw);
  r = ctlDr.update(mk(26, 0), 400); // 吸收后以新基准触发:26-6=20 => left
  check('adapted baseline still triggers', r.dir === 'left' && r.step);

  const ctlDr2 = createHeadController(Object.assign({}, TUNE, { driftAdaptRate: 0.5 }));
  ctlDr2.calibrate(mk(0, 0));
  ctlDr2.update(mk(20, 0), 0); // 触发并锁定
  for (let i = 1; i < 12; i += 1) {
    ctlDr2.update(mk(20, 0), i * 16); // 锁定且偏转中:不吸收
  }
  r = ctlDr2.update(mk(20, 0), 300);
  check('no drift adapt while deflected', Math.abs(r.dYaw - 20) < 0.5, 'dYaw=' + r.dYaw);

  // —— 状态事件与偏向指示 ——
  const ctlEv = createHeadController(TUNE);
  ctlEv.calibrate(mk(0, 0));
  r = ctlEv.update(mk(20, 0), 100); // 触发并锁定
  check('locked shows offAxis', r.offAxis === 'left' && !r.armed && r.event === null);
  r = ctlEv.update(mk(12, 0), 200); // 仍在中立区外(12 > 8.25)
  check('still locked, offAxis live', r.offAxis === 'left' && !r.armed);
  r = ctlEv.update(mk(2, 0), 300); // 回正
  check('recentered event fires', r.event === 'recentered' && r.armed && r.offAxis === null);
  r = ctlEv.update(mk(2, 0), 400);
  check('event only once', r.event === null && r.armed);

  // —— 卡死自愈:锁定超时 + 头部停稳 => 以当前姿态重建基准 ——
  const ctlRes = createHeadController(Object.assign({}, TUNE, { rescueAfterMs: 400 }));
  ctlRes.calibrate(mk(0, 0));
  r = ctlRes.update(mk(20, 0), 100); // 触发并锁定(lockedAt=100)
  check('rescue: step locks', r.step && !r.armed);
  r = ctlRes.update(mk(20, 0), 300); // 停在 20°,未到超时
  check('rescue: not yet', r.event === null && !r.armed);
  r = ctlRes.update(mk(20, 0), 520); // 超时且稳定 => 自愈
  check('rescue fires', r.event === 'rescued' && r.armed && Math.abs(r.dYaw) < 1e-9, 'dYaw=' + r.dYaw);
  r = ctlRes.update(mk(20, 0), 600); // 新基准 = 20°:不再触发
  check('rescue rebased baseline', !r.step && r.dir === null);
  r = ctlRes.update(mk(40, 0), 700); // 相对新基准 +20 => left
  check('rescue: play continues from new center', r.step && r.dir === 'left');

  // 自愈不打断移动中的头(运动量大时不触发)
  const ctlRes2 = createHeadController(Object.assign({}, TUNE, { rescueAfterMs: 200, alpha: 1 }));
  ctlRes2.calibrate(mk(0, 0));
  ctlRes2.update(mk(20, 0), 0);
  let moved = 12;
  let rescuedWhileMoving = false;
  for (let i = 1; i <= 10; i += 1) {
    moved = moved === 12 ? 28 : 12; // 头一直大幅晃动
    const rr = ctlRes2.update(mk(moved, 0), i * 100);
    if (rr.event === 'rescued') {
      rescuedWhileMoving = true;
    }
  }
  check('rescue waits for stillness', !rescuedWhileMoving);

  // holdUntilCenter 场景不触发自愈(由用户正常回正解锁)
  const ctlRes3 = createHeadController(Object.assign({}, TUNE, { rescueAfterMs: 200 }));
  ctlRes3.calibrate(mk(0, 0));
  ctlRes3.holdUntilCenter();
  r = ctlRes3.update(mk(20, 0), 5000);
  r = ctlRes3.update(mk(20, 0), 9000); // 停稳且远超超时,但 lockedAt=0 不自愈
  check('no rescue after holdUntilCenter', r.event === null && !r.armed);
  r = ctlRes3.update(mk(2, 0), 9100);
  check('holdUntilCenter still unlocks by recenter', r.event === 'recentered' && r.armed);

  // —— 回正停留:快速回摆"穿过中心冲到对侧"不误触发 ——
  const ctlDw = createHeadController(Object.assign({}, TUNE, { centerDwellMs: 250 }));
  ctlDw.calibrate(mk(0, 0));
  r = ctlDw.update(mk(20, 0), 0); // 向左走一步,锁定
  check('dwell: step locks', r.step && !r.armed);
  r = ctlDw.update(mk(2, 0), 100); // 快速回摆穿过中心:开始停留计时,不解锁
  check('dwell: crossing center not unlocked yet', !r.armed && r.settling && r.event === null);
  r = ctlDw.update(mk(-20, 0), 150); // 冲过头到对侧触发区:仍锁定,不走反向
  check('dwell: overshoot fires nothing', !r.step && !r.armed && r.event === null);
  check('dwell: overshoot shows offAxis', r.offAxis === 'right');
  r = ctlDw.update(mk(-2, 0), 300); // 收回中心,重新计时
  check('dwell: settle restarts timer', r.settling && !r.armed);
  r = ctlDw.update(mk(-2, 0), 400); // 停留 100ms,未满
  check('dwell: not enough dwell', !r.armed && r.settling);
  r = ctlDw.update(mk(-2, 0), 560); // 停留 260ms >= 250 => 解锁
  check('dwell: sustained center unlocks', r.armed && r.event === 'recentered');
  r = ctlDw.update(mk(20, 0), 620); // 解锁后正常触发
  check('dwell: next move fires', r.step && r.dir === 'left');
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

  r = g.update(pose0, 100); // 归位
  check('gravity recenter unlocks', r.armed && r.dir === null);

  // 纯抬头低头(绕设备横轴 ±20°):垂直信号 ≈ ±20,yaw 不受影响
  r = g.update(quatToPose(qaxis(1, 0, 0, 110)), 200); // 90+20
  check('pitch magnitude ~20', Math.abs(Math.abs(r.dPitch) - 20) < 0.5, 'dPitch=' + r.dPitch);
  check('pitch triggers vertical', (r.dir === 'up' || r.dir === 'down') && r.step);
  check('pitch leaves yaw ~0', Math.abs(r.dYaw) < 1.0, 'dYaw=' + r.dYaw);
  const firstVertDir = r.dir;

  g.update(pose0, 300); // 归位
  r = g.update(quatToPose(qaxis(1, 0, 0, 70)), 400); // 90-20 反向
  check('opposite pitch flips dir', r.step && (r.dir === 'up' || r.dir === 'down') && r.dir !== firstVertDir);

  g.update(pose0, 500); // 归位
  // 歪头(绕设备自身 z 轴 20°,耳朵向肩膀):垂直信号应被投影剔除
  r = g.update(quatToPose(qmul(q0, qaxis(0, 0, 1, 20))), 600);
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
