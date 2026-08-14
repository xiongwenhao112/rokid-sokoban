# 推箱子(头控版)

运行在 Rokid Glasses 上的沉浸式 AIUI 推箱子游戏:**左右转头**控制小人左右移动,**抬头/低头**控制上下移动,把所有箱子推到目标点过关,共 5 关(全部经 BFS 求解器验证可通关)。

## 操作方式

### 头控模式(眼镜真机,默认)

单击开始后进入 **3 秒校准倒计时**(界面提示「请目视前方,保持头部不动」),以倒计时期间的平均姿态为零点,结束后自动开始游戏。

| 动作 | 效果 |
| --- | --- |
| 左右转头超过 15° | 向左/右走一步(保持偏转约 0.5s 连走) |
| 抬头/低头超过 12° | 向上/下走一步 |
| 单击镜腿 | 重新校准(2 秒倒计时,期间目视前方) |
| 前滑 | 撤销一步 |
| 后滑 | 重开本关 |
| 双击 | 退出(系统默认) |

### 按键模式(无姿态传感器时自动兜底,如 Craft 网页调试)

| 动作 | 效果 |
| --- | --- |
| 前滑(ArrowUp) | 朝当前朝向前进一步 |
| 后滑(ArrowDown) | 顺时针转向(小人圆环上的亮条指示朝向) |
| 单击(Enter) | 撤销一步 |

## 调试与发布

1. **Web 调试**:打开 Craft(<https://js.rokid.com/craft>),导入本目录。网页环境无姿态传感器,会自动进入按键模式,用右侧模拟按键(单击/前后滑动)即可试玩全部关卡。
2. **打包**:`npx @yodaos-pkg/aix-cli pack . -o sokoban.aix`(`.aixignore` 已排除测试与工程文件)。
3. **上传**:在 AIUI Studio(<https://aiui.rokid.com/space>)创建智能体并绑定上传。
4. **真机**:眼镜端 设置 → 开发者 → AIUI → 更新眼镜资源包,唤醒助手后说出智能体名称。

## 真机调参(lib/headctl.js 顶部 HEAD_TUNING)

HUD 右上角实时显示 `Y±xx P±xx`(相对校准基准的偏转角)和方向指示器,便于对照调参:

- **方向反了**(看左走右/抬头走下):把 `yawSign` / `pitchSign` 取反即可,无需改其他逻辑。
- **太灵敏/太迟钝**:调 `yawTrigger`(默认 15°)、`pitchTrigger`(默认 12°)。
- **连走太快/太慢**:调 `repeatMs`(默认 520ms)。
- **抖动误触**:调小 `alpha`(EMA 平滑,默认 0.35)或调低 `releaseRatio`(回中迟滞,默认 0.55)。

四元数转欧拉角公式与官方 `samples/capabilities/pages/absolute-orientation-sensor` 示例完全一致(pitch = 抬头低头,yaw = 面朝方向)。

## 项目结构

```
sokoban/
  AGENTS.md            # 智能体清单(OAF)
  app.json             # 页面路由(沉浸式,无 lifetime: cut)
  app.js
  lib/
    sokoban.js         # 纯游戏引擎:关卡/移动/推箱/撤销/死角检测
    headctl.js         # 头控:四元数→欧拉角→方向触发状态机(含调参项)
  pages/game/index.ink # 唯一页面:HUD + 棋盘 + 开始/过关/通关覆盖层
  test/
    run-tests.mjs      # 单元测试 + BFS 求解器验证 5 关可通关(38 项)
    page-smoke.mjs     # 页面流程冒烟测试(21 项)
```

运行测试:`node test/run-tests.mjs && node test/page-smoke.mjs`

## 设计说明

界面遵循 AIUI 单绿显示设计规范(design-system-green):480×352 画布、6 级绿色亮度阶梯、1px 结构线、开放式棋盘无卡片堆叠;箱子=12% 填充+72% 描边,入位后升为 100% 并出现实心菱形标记,死角箱子转虚线框并弹出 DEADLOCK 提示;小人=2px 全亮圆环(全局唯一强焦点)。状态均为"文字+图形"双重编码,全程仅使用 transition 动效。
