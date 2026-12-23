// 推箱子核心引擎(纯逻辑,无 UI 依赖,可在 Node 中单测)
//
// 关卡字符约定:
//   '#' 墙  ' ' 地板  '@' 小人  '$' 箱子  '.' 目标点
//   '*' 箱子在目标点上  '+' 小人在目标点上

// optimal = BFS 求解器算出的最少推箱数,用于选关页显示"最优 N 推"
export const LEVELS = [
  {
    name: 'INTRO',
    optimal: 1,
    rows: [
      '#######',
      '#     #',
      '# @$. #',
      '#     #',
      '#######',
    ],
  },
  {
    name: 'TWIN',
    optimal: 2,
    rows: [
      '#######',
      '#  .  #',
      '#  $  #',
      '# @$. #',
      '#     #',
      '#######',
    ],
  },
  {
    name: 'TRIPLET',
    optimal: 3,
    rows: [
      '#########',
      '#  ...  #',
      '#  $$$  #',
      '#   @   #',
      '#       #',
      '#########',
    ],
  },
  {
    name: 'CORRIDOR',
    optimal: 6,
    rows: [
      '########',
      '#   #  #',
      '# @$   #',
      '#  #$  #',
      '#  #.  #',
      '#    . #',
      '########',
    ],
  },
  {
    name: 'NUDGE',
    optimal: 7,
    rows: [
      '#########',
      '#   .   #',
      '# $ $ $ #',
      '#  @    #',
      '#  . .  #',
      '#########',
    ],
  },
  {
    name: 'WAREHOUSE',
    optimal: 9,
    rows: [
      '##########',
      '#   #    #',
      '# $ # $  #',
      '# . #.   #',
      '#   ###  #',
      '#  $   . #',
      '#   @    #',
      '##########',
    ],
  },
  {
    name: 'CLAMP',
    optimal: 10,
    rows: [
      '###########',
      '#    #    #',
      '# $  #   .#',
      '#    #    #',
      '#  @   $  #',
      '#  ####   #',
      '# .    $  #',
      '#     .   #',
      '###########',
    ],
  },
  {
    name: 'TURNSTILE',
    optimal: 12,
    rows: [
      '#########',
      '# .  $+ #',
      '#  $#   #',
      '# #   # #',
      '#   #   #',
      '# .$    #',
      '#########',
    ],
  },
  {
    name: 'LATCH',
    optimal: 13,
    rows: [
      '###########',
      '#  .  #   #',
      '#  $  #  .#',
      '#     #   #',
      '# ### #   #',
      '#   @ $   #',
      '# $     . #',
      '###########',
    ],
  },
  {
    name: 'SWITCHBACK',
    optimal: 14,
    rows: [
      '###########',
      '#         #',
      '#  .    $ #',
      '#  #####  #',
      '#     @   #',
      '#  $  .   #',
      '#  #####  #',
      '# $     . #',
      '###########',
    ],
  },
  {
    name: 'SLALOM',
    optimal: 16,
    rows: [
      '###########',
      '# .     $ #',
      '#   ###   #',
      '# $   .   #',
      '#   ### @ #',
      '# .     $ #',
      '###########',
    ],
  },
  {
    name: 'STAGING',
    optimal: 18,
    rows: [
      '#############',
      '# .       $ #',
      '# ### ###   #',
      '#     @     #',
      '#   ### ### #',
      '# $       . #',
      '#   $ .     #',
      '#############',
    ],
  },
  {
    name: 'DEPOT',
    optimal: 20,
    rows: [
      '##############',
      '# .        $ #',
      '# ##### #### #',
      '#      @     #',
      '# #### ##### #',
      '# $        . #',
      '#    $ .     #',
      '##############',
    ],
  },
  {
    name: 'VAULT',
    optimal: 22,
    rows: [
      '###############',
      '# .         $ #',
      '# ###### #### #',
      '#      @      #',
      '# #### ###### #',
      '# $         . #',
      '#    $ .      #',
      '###############',
    ],
  },
  {
    name: 'MARATHON',
    optimal: 36,
    rows: [
      '##################',
      '#@ $           . #',
      '#  ###############',
      '#  $           . #',
      '#  ###############',
      '#  $           . #',
      '##################',
    ],
  },
];

export function key(x, y) {
  return x + ',' + y;
}

export function parseLevel(rows) {
  const walls = new Set();
  const targets = new Set();
  const boxes = [];
  let player = null;
  const height = rows.length;
  let width = 0;

  for (let y = 0; y < rows.length; y += 1) {
    const row = rows[y];
    width = Math.max(width, row.length);
    for (let x = 0; x < row.length; x += 1) {
      const ch = row[x];
      if (ch === '#') {
        walls.add(key(x, y));
      } else if (ch === '$' || ch === '*') {
        boxes.push({ id: 'b' + boxes.length, x, y });
      }
      if (ch === '.' || ch === '*' || ch === '+') {
        targets.add(key(x, y));
      }
      if (ch === '@' || ch === '+') {
        player = { x, y };
      }
    }
  }

  if (!player) {
    throw new Error('level has no player');
  }
  if (boxes.length !== targets.size) {
    throw new Error('box count (' + boxes.length + ') != target count (' + targets.size + ')');
  }

  const state = {
    width,
    height,
    walls,
    targets,
    boxes,
    player,
    moves: 0,
    pushes: 0,
  };
  rebuildBoxIndex(state);
  return state;
}

export function rebuildBoxIndex(state) {
  state.boxAt = new Map();
  for (let i = 0; i < state.boxes.length; i += 1) {
    const b = state.boxes[i];
    state.boxAt.set(key(b.x, b.y), b);
  }
}

export function isWall(state, x, y) {
  return state.walls.has(key(x, y));
}

export function boxAt(state, x, y) {
  return state.boxAt.get(key(x, y)) || null;
}

export function isTarget(state, x, y) {
  return state.targets.has(key(x, y));
}

export function isWin(state) {
  for (let i = 0; i < state.boxes.length; i += 1) {
    const b = state.boxes[i];
    if (!state.targets.has(key(b.x, b.y))) {
      return false;
    }
  }
  return true;
}

// 简单死角检测:箱子被推进两面相邻实墙的角落且不在目标点上,则永远推不出来
export function isCornerDeadlock(state, x, y) {
  if (isTarget(state, x, y)) {
    return false;
  }
  const up = isWall(state, x, y - 1);
  const down = isWall(state, x, y + 1);
  const left = isWall(state, x - 1, y);
  const right = isWall(state, x + 1, y);
  return (up && left) || (up && right) || (down && left) || (down && right);
}

export function snapshot(state) {
  return {
    player: { x: state.player.x, y: state.player.y },
    boxes: state.boxes.map((b) => ({ id: b.id, x: b.x, y: b.y })),
    moves: state.moves,
    pushes: state.pushes,
  };
}

export function restore(state, snap) {
  state.player = { x: snap.player.x, y: snap.player.y };
  state.boxes = snap.boxes.map((b) => ({ id: b.id, x: b.x, y: b.y }));
  state.moves = snap.moves;
  state.pushes = snap.pushes;
  rebuildBoxIndex(state);
}

// 尝试向 (dx, dy) 走一步。返回:
//   { moved, pushed, boxId, deadlock, win }
// moved=false 时表示被挡住,state 未变化。
export function tryMove(state, dx, dy) {
  const nx = state.player.x + dx;
  const ny = state.player.y + dy;
  const result = { moved: false, pushed: false, boxId: null, deadlock: false, win: false };

  if (isWall(state, nx, ny)) {
    return result;
  }

  const box = boxAt(state, nx, ny);
  if (box) {
    const bx = nx + dx;
    const by = ny + dy;
    if (isWall(state, bx, by) || boxAt(state, bx, by)) {
      return result;
    }
    state.boxAt.delete(key(box.x, box.y));
    box.x = bx;
    box.y = by;
    state.boxAt.set(key(bx, by), box);
    result.pushed = true;
    result.boxId = box.id;
    result.deadlock = isCornerDeadlock(state, bx, by);
    state.pushes += 1;
  }

  state.player = { x: nx, y: ny };
  state.moves += 1;
  result.moved = true;
  result.win = isWin(state);
  return result;
}

// 当前是否存在任何死角箱子(用于持续显示死锁提示)
export function hasDeadlockedBox(state) {
  for (let i = 0; i < state.boxes.length; i += 1) {
    const b = state.boxes[i];
    if (isCornerDeadlock(state, b.x, b.y)) {
      return true;
    }
  }
  return false;
}
