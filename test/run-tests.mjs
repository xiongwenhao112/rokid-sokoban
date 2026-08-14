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

// ---------- 3. 欧拉角换算 ----------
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

  check('averageEuler empty => null', averageEuler([]) === null && averageEuler(null) === null);
  check(
    'averageEuler skips bad samples',
    Math.abs(averageEuler([null, { yaw: 8, pitch: 2 }, {}]).yaw - 8) < 1e-9
  );
}

// ---------- 4. 头控状态机 ----------
console.log('[headctl]');
{
  const mk = (yaw, pitch, roll = 0) => ({ roll, pitch, yaw });

  // 默认单步模式:偏转一次走一步,回中后才能再走
  const ctl = createHeadController({ alpha: 1 }); // alpha=1 关闭平滑便于断言
  ctl.calibrate(mk(100, 0)); // 基准 yaw=100

  let r = ctl.update(mk(100, 0), 0);
  check('centered => no dir', r.dir === null && !r.step);

  r = ctl.update(mk(120, 0), 100); // +20° 超过 15° 阈值 => left
  check('yaw+ => left step', r.dir === 'left' && r.step);

  r = ctl.update(mk(120, 0), 300); // 保持偏转:单步模式不连走
  check('held, no auto-walk', r.dir === 'left' && !r.step);

  r = ctl.update(mk(120, 0), 5000); // 保持再久也不连走
  check('held long, still no auto-walk', r.dir === 'left' && !r.step);

  r = ctl.update(mk(104, 0), 5100); // 4° < 15*0.55=8.25 => 回中解锁
  check('release resets', r.dir === null && !r.step);

  r = ctl.update(mk(120, 0), 5200); // 回中后再次偏转 => 再走一步
  check('re-entry steps again', r.dir === 'left' && r.step);

  r = ctl.update(mk(104, 0), 5300);
  r = ctl.update(mk(100, -14), 5400); // 垂直 -14 超过 12 => down
  check('pitch- => down step', r.dir === 'down' && r.step);

  r = ctl.update(mk(100, 14), 5500); // 反向直接切换 => up 并立即触发
  check('flip to up steps immediately', r.dir === 'up' && r.step);

  // 连走模式(显式开启 repeatMs)
  const ctlRep = createHeadController({ alpha: 1, repeatMs: 520 });
  ctlRep.calibrate(mk(100, 0));
  r = ctlRep.update(mk(120, 0), 100);
  check('repeat mode: entry step', r.dir === 'left' && r.step);
  r = ctlRep.update(mk(120, 0), 300);
  check('repeat mode: not yet', r.dir === 'left' && !r.step);
  r = ctlRep.update(mk(120, 0), 700); // 700-100 >= 520 => 连发
  check('repeat mode: fires after interval', r.dir === 'left' && r.step);

  // 垂直双通道:roll 通道(真机竖直佩戴,基线约 90°)
  const ctlR = createHeadController({ alpha: 1 });
  ctlR.calibrate(mk(0, 0, 90));
  r = ctlR.update(mk(0, 0, 104), 0); // Δroll=+14 => up
  check('roll channel drives up', r.dir === 'up' && r.step, 'dPitch=' + r.dPitch);
  r = ctlR.update(mk(0, 0, 96), 100); // 6° < 6.6 => 回中
  check('roll channel releases', r.dir === null && !r.step);
  r = ctlR.update(mk(0, 0, 76), 200); // Δroll=-14 => down
  check('roll channel drives down', r.dir === 'down' && r.step);

  // 双通道取幅度大的
  const ctlD = createHeadController({ alpha: 1 });
  ctlD.calibrate(mk(0, 0, 0));
  r = ctlD.update(mk(0, 13, 5), 0); // |pitch|13 > |roll|5 => pitch 通道 => up
  check('pitch dominates when larger', r.dir === 'up' && r.step);
  const ctlD2 = createHeadController({ alpha: 1 });
  ctlD2.calibrate(mk(0, 0, 0));
  r = ctlD2.update(mk(0, 3, -20), 0); // |roll|20 > |pitch|3 => roll 通道 => down
  check('roll dominates when larger', r.dir === 'down' && r.step);

  // 主导轴:左右 vs 垂直,取归一化比例大的
  const ctl2 = createHeadController({ alpha: 1 });
  ctl2.calibrate(mk(0, 0));
  r = ctl2.update(mk(30, 13), 0); // yaw 30/15=2.0 vs 垂直 13/12≈1.08 => left
  check('dominant axis wins', r.dir === 'left' && r.step);

  // yaw 环绕:基准 179,当前 -175 => wrap(+6) 不触发;-160 => wrap(+21) 触发 left
  const ctl3 = createHeadController({ alpha: 1 });
  ctl3.calibrate(mk(179, 0));
  r = ctl3.update(mk(-175, 0), 0);
  check('yaw wrap small delta', r.dir === null, 'dYaw=' + r.dYaw);
  r = ctl3.update(mk(-160, 0), 100);
  check('yaw wrap crosses 180', r.dir === 'left' && r.step, 'dYaw=' + r.dYaw);

  // 符号翻转配置
  const ctl4 = createHeadController({ alpha: 1, yawSign: -1, pitchSign: -1 });
  ctl4.calibrate(mk(0, 0));
  r = ctl4.update(mk(20, 0), 0);
  check('yawSign flip', r.dir === 'right' && r.step);
  r = ctl4.update(mk(0, 20), 100);
  check('pitchSign flip', r.dir === 'down' && r.step);

  // pitchSign 对 roll 通道同样生效
  const ctlRS = createHeadController({ alpha: 1, pitchSign: -1 });
  ctlRS.calibrate(mk(0, 0, 90));
  r = ctlRS.update(mk(0, 0, 104), 0); // +14 * -1 => down
  check('pitchSign applies to roll channel', r.dir === 'down' && r.step);

  // 未校准时首帧自动校准
  const ctl5 = createHeadController({ alpha: 1 });
  r = ctl5.update(mk(55, 5), 0);
  check('auto calibrate first frame', ctl5.isCalibrated() && r.dir === null);
  r = ctl5.update(mk(75, 5), 100);
  check('auto calibrated baseline works', r.dir === 'left' && r.step);
}

console.log('');
console.log(passed + ' passed, ' + failed + ' failed');
process.exit(failed > 0 ? 1 : 0);
