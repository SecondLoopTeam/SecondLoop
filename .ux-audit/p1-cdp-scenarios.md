# P1 高交互 CDP 探针剧本（DSL 不支持的动作）

`.ux-audit/flows/p1-*.json` 只使用 `ux_run_flow` 支持的动作（`goto/viewport/click/fill/press/hotkey/wait/assert`），因此只能覆盖静态断言、点击与键盘。下面这些高频交互**无法用流程 DSL 表达**，需要 UX 审计师用 `ux_open` / `ux_act` 配合 CDP（`Runtime.evaluate`、`Input.dispatchMouseEvent`）或 Playwright 的 `page.mouse` 执行。

前置：

```
node .ux-audit/p1-fixtures.mjs seed
node .ux-audit/mock-provider.mjs      # 仅场景 6（重放）需要；seed 已把三个角色 Base URL 指向 http://127.0.0.1:4599/v1
```

页面：`http://127.0.0.1:5174/?graph=p1-workbench`。所有会写草稿（右键菜单的复制/删除/切换、拖线、断开连线、F2 重命名）或新建 Run（重放）的场景跑完都要重新执行 `node .ux-audit/p1-fixtures.mjs seed`；全部结束用 `node .ux-audit/p1-fixtures.mjs clean` 恢复凭据。

> `p1-fixtures.mjs` 写入的图：`p1-brief`（入口产物，Markdown，`sourceInput` 为「P1 验收选题：冷萃咖啡液，冰箱放一夜早上直接喝」）→ `p1-write`（步骤）→ `p1-draft`（产物，`requiresApproval:true`）→ `p1-cover`（步骤）→ `p1-cover-out`（产物，`deliverable:true`）；另有未接输入边的 `p1-polish`（步骤，接收 Markdown）→ `p1-polished`，用于兼容拖线绿环。

## 0. 公共探针与输入序列

`ux_act` 没有右键、拖拽，也没有 `Runtime.evaluate`；下面用 CDP 原语（`ws` 连到页面 target 后发 `Runtime.evaluate` / `Input.dispatchMouseEvent`），或在 Playwright 里用 `page.evaluate` + `page.mouse`。两种写法等价。

```js
// 取元素中心点（视口坐标）
const centerOf = (selector) => {
  const el = document.querySelector(selector);
  if (!el) throw new Error(`missing ${selector}`);
  const r = el.getBoundingClientRect();
  return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
};

// 右键：CDP Input.dispatchMouseEvent，先 pressed 再 released（button: 'right'）
// x/y 取 centerOf('[data-node-id="p1-write"]')
// 若 CDP 右键未触发，可在页面里兜底派发：
const fireContextMenu = (selector) => {
  const el = document.querySelector(selector);
  const r = el.getBoundingClientRect();
  el.dispatchEvent(new MouseEvent('contextmenu', {
    bubbles: true, cancelable: true,
    clientX: r.left + r.width / 2, clientY: r.top + r.height / 2,
  }));
};

// 按住拖拽：mousePressed(left) → 多次 mouseMoved(buttons:1) → mouseReleased(left)
// 拖拽路径至少 6 个中间点，React Flow 才能更新连接线与端口提示。
```

空画布落点（拖到空白打开浮层用）：

```js
const emptyPoint = () => {
  const pane = document.querySelector('.react-flow__pane').getBoundingClientRect();
  const nodes = [...document.querySelectorAll('.react-flow__node')].map((n) => n.getBoundingClientRect());
  for (let y = pane.bottom - 60; y > pane.top + 60; y -= 40) {
    for (let x = pane.left + 60; x < pane.right - 60; x += 40) {
      if (nodes.every((r) => x < r.left - 120 || x > r.right + 120 || y < r.top - 120 || y > r.bottom + 120)) {
        return { x, y };
      }
    }
  }
  throw new Error('no empty point');
};
```

## 1. 右键菜单：产物节点 vs 步骤节点

菜单容器固定为 `[role="menu"][aria-label="节点操作"]`，每项 `[role="menuitem"]`；面板宽 208px，靠近视口边缘会自动回收。**关闭方式**：在菜单外任意处按下指针（window `pointerdown` 监听会关），或先聚焦菜单项再按 `Escape`；直接对页面发 `Escape` 且焦点不在菜单内时不会关闭。

断言项（`document.querySelectorAll('[role="menuitem"]')` 的可见文本数组）：

| 节点 | 选择器 | 菜单项（按顺序） |
| --- | --- | --- |
| 步骤 `p1-write` | `[data-node-id="p1-write"]` | `单步运行`（⏎）、`从此处重跑下游`、`重命名`（F2）、`复制一份`（⌘D）、`删除节点`（⌫，红字 `text-danger-ink`） |
| 非入口产物 `p1-draft`（`requiresApproval:true`） | `[data-node-id="p1-draft"]` | `单步运行`、`从此处重跑下游`、`重命名`、`复制一份`、`设为审批点`（右侧 `已开启`）、`标为交付物`（右侧 `已关闭`）、`删除节点` |
| 入口产物 `p1-brief` | `[data-node-id="p1-brief"]` | `重命名`、`复制一份`、`设为审批点`（`已关闭`）、`标为交付物`（`已关闭`）、`删除节点` —— **没有** `单步运行` / `从此处重跑下游` |
| 交付物 `p1-cover-out`（`deliverable:true`） | `[data-node-id="p1-cover-out"]` | 同非入口产物，但 `设为审批点`（`已关闭`）、`标为交付物`（`已开启`） |

操作序列：

1. `fireContextMenu('[data-node-id="p1-write"]')`（或 CDP 右键 `centerOf('[data-node-id="p1-write"]')`）。
2. 等 150ms，断言 `[role="menu"]` 存在且菜单项文本等于上表；步骤菜单里 `menuText.includes('设为审批点') === false` 且 `includes('标为交付物') === false`。
3. 在空白画布坐标（`emptyPoint()`）执行 `ux_act click x/y` 关闭菜单；断言 `[role="menu"]` 已消失。
4. 对 `p1-brief`、`p1-draft`、`p1-cover-out` 重复，断言各自条目与 `已开启`/`已关闭` 文案。
5. 可选取证：右键 `p1-write` 后点 `重命名`，应出现 `input[aria-label="重命名节点"]` 且值为 `写小红书文案`（与场景 4 同一个编辑器）；按 `Escape` 取消。

注意：不要点击 `单步运行`、`从此处重跑下游`、`复制一份`、`删除节点`、`设为审批点`、`标为交付物`（会真实写草稿或触发运行）；若点了，重新 `seed`。

## 2. 拖线：分组浮层、端口绿环、不兼容暗化与中文拒绝提示

手柄选择器：源手柄 `[data-node-id="<id>"] .react-flow__handle.source`（卡片右侧），目标手柄 `[data-node-id="<id>"] .react-flow__handle.target`（卡片左侧）。连接半径由画布 `connectionRadius` 放大，松手落在目标手柄附近即命中。

### 2A. 兼容拖拽（绿环）并连上新边

- 源：`[data-node-id="p1-brief"] .react-flow__handle.source`（Markdown 产物）
- 目标：`[data-node-id="p1-polish"] .react-flow__handle.target`（接收 Markdown，未连接）

序列：

1. 取源/目标手柄中心点，`mousePressed(left)` 后向目标分 6 步 `mouseMoved(buttons:1)`。
2. **松手前断言**：
   - `document.querySelector('[data-node-id="p1-polish"] .react-flow__handle.target').style.boxShadow` 非空（含 `--sl-success` 绿环）；
   - `document.querySelector('[data-node-id="p1-cover"]').className.includes('opacity-60') === true`（不兼容候选整卡暗化）；
   - `document.querySelector('[data-node-id="p1-write"]').className.includes('opacity-60') === true`（该端口已连过，同样被拒绝）；
   - `document.querySelector('[data-node-id="p1-polish"]').className.includes('opacity-60') === false`。
3. 在目标手柄 `mouseReleased(left)`；等 800ms。
4. 断言新边出现：`document.querySelector('[data-testid="rf__edge-e-p1-brief-p1-polish-brief"]') !== null`（默认边 id 为 `e-<source>-<target>-<slot>`），且 `p1-polish` 卡片不再显示暗化。
5. 重新 `seed` 还原。

### 2B. 不兼容拖拽（暗化 + 拒绝中文轻提示）

- 源：`[data-node-id="p1-brief"] .react-flow__handle.source`
- 目标：`[data-node-id="p1-cover"] .react-flow__handle.target`（只接收 JSON）

序列：

1. 同上按住拖到 `p1-cover` 手柄上方，松手前断言 `[data-node-id="p1-cover"]` 的 `className` 含 `opacity-60`。
2. 松手；等 200ms（提示 2.6s 后自动消失，断言要快）。
3. 断言页面出现中文轻提示：`『文案』无法连入仅接收『结构化文案』的步骤`（`page.innerText` 包含即可）。
4. 断言没有新边：`[data-testid="rf__edge-e-p1-brief-p1-cover-source"]` 不存在；原有 `e-p1-draft-p1-cover-source`（`[data-testid="rf__edge-e-p1-draft-p1-cover-source"]`）仍在。

### 2C. 从步骤手柄拖到空白 → 「选择产物类型」浮层

- 源：`[data-node-id="p1-write"] .react-flow__handle.source`
- 落点：`emptyPoint()`（离所有卡片 ≥120px）

序列：

1. 按住拖到空白点松手（移动距离 > 阈值才会打开浮层；原地点击手柄不会）。
2. 断言 `[role="dialog"][aria-label="选择产物类型"]` 存在；文本含 `选择产物类型`。
3. 断言七个类型按钮存在：`Markdown`、`文本`、`JSON`、`图片`、`音频`、`视频`、`文件包`。
4. 断言推荐项：`p1-write` 的首个输出端口是 JSON，因此 `JSON` 按钮带 `推荐` 文案且 class 含 `border-success`（其余按钮带 `opacity-70`）。
5. 关闭：在浮层外 `pointerdown`（`ux_act click` 空白坐标）或对焦点元素按 `Escape`；断言 `[role="dialog"]` 消失。不要点任何类型按钮（会新增产物节点并连线，写草稿）。

### 2D. 从产物手柄拖到空白 → 「选择技能」浮层

- 源：`[data-node-id="p1-brief"] .react-flow__handle.source`
- 落点：`emptyPoint()`

序列：

1. 按住拖到空白点松手。
2. 断言 `[role="dialog"][aria-label="选择技能"]` 存在；文本含筛选提示 `仅显示可接收『文案』的技能`。
3. 断言 `input[aria-label="搜索技能"]` 存在且自动聚焦（`document.activeElement === input`）。
4. 技能列表按契约分组：`完全匹配`、`需微调字段`、`其他技能 (N)`（`N` 随库内技能数变化，不要写死数字）；无技能时显示 `没有匹配的技能`。
5. 在搜索框输入关键词（`ux_act fill target: 'input[aria-label="搜索技能"]'`）应实时过滤；清空后按 `Escape` 关闭（输入框聚焦，Escape 会冒泡到浮层 `onKeyDown`），断言浮层消失。

## 3. 选中连线中点并「断开连线」

- 目标边：`e-p1-brief-p1-write-brief`（`p1-brief` → `p1-write`），React Flow 边容器 `[data-testid="rf__edge-e-p1-brief-p1-write-brief"]`。
- 连线路径 `.react-flow__edge-interaction`（20px 透明命中区）；用中点取屏幕坐标：

```js
const edgeMidpoint = (edgeId) => {
  const path = document.querySelector(`[data-testid="rf__edge-${edgeId}"] .react-flow__edge-interaction`);
  const len = path.getTotalLength();
  const p = path.getPointAtLength(len / 2);
  const m = path.getScreenCTM();
  return { x: m.a * p.x + m.c * p.y + m.e, y: m.b * p.x + m.d * p.y + m.f };
};
```

序列：

1. 用 `edgeMidpoint('e-p1-brief-p1-write-brief')` 得到坐标，`ux_act click x/y`（或 CDP 左键点击）。
2. 断言 `[data-testid="rf__edge-e-p1-brief-p1-write-brief"]` 的 class 含 `selected`，且页面出现 `button[aria-label="断开连线"]`（`title="断开连线"`），位于中点下方约 20px（`EdgeLabelRenderer` 内 `translate(-50%,-50%) translate(x, y+20)`）。
3. 点该按钮（`ux_act click target: 'button[aria-label="断开连线"]'`）；等 800ms。
4. 断言：
   - `[data-testid="rf__edge-e-p1-brief-p1-write-brief"]` 已从 DOM 消失，`button[aria-label="断开连线"]` 也消失；
   - 卡片仍在（`[data-node-id="p1-brief"]`、`[data-node-id="p1-write"]` 存在）；
   - 顶栏 `button[title="撤销上一次修改工作流"]` 不再 `disabled`；
   - `GET /api/workbench?graphId=p1-workbench` 的 `graph.edges` 不含 `e-p1-brief-p1-write-brief`，`revision` 比操作前 +1。
5. 重新 `seed` 还原。

补充：点击画布空白会清除选中边，`断开连线` 按钮随之消失；只有普通 `data` 边、非 ghost 边才出现该按钮。

## 4. F2 就地重命名（Enter 确认 / Esc 取消 / 空串不提交）

前置：先选中一个节点（点卡片正文，会同时打开右侧详情抽屉；`F2` 只在 `selectedNodeId !== null` 且没有模态框时生效，输入框聚焦时全局快捷键会让位给输入框，所以**不要在详情抽屉的输入框里按 F2**）。

1. `ux_act click target: '[data-node-id="p1-brief"]'`；等 500ms（右侧出现 `aside[data-node-drawer="true"]`，文本含 `入口文本`）。
2. `ux_act press key: "F2"`（或 `hotkey keys:["F2"]`）；等 300ms。
3. 断言 `input[aria-label="重命名节点"]` 存在，`value === '选题简报'`，`document.activeElement === input`，且 `selectionStart === 0 && selectionEnd === value.length`（预填并全选）。
4. **Enter 确认**：`ux_act fill target: 'input[aria-label="重命名节点"]' value: '选题简报（已重命名）'`，再 `press key: "Enter"`；等 800ms。断言：
   - `input[aria-label="重命名节点"]` 消失；
   - `[data-node-id="p1-brief"]` 的文本含 `选题简报（已重命名）`；详情抽屉标题 `h2` 同步更新；
   - `GET /api/workbench?graphId=p1-workbench` 中该节点 `label` 已更新。
5. **Esc 取消**：再按 `F2`，`fill` 成 `不应保存`，`press key: "Escape"`；等 400ms。断言编辑器消失，节点文本仍是 `选题简报（已重命名）`。
6. **空串不提交**：再按 `F2`，`fill` 成空串 `""`，`press key: "Enter"`；等 300ms。断言 `input[aria-label="重命名节点"]` **仍然存在**（空名被 `commit()` 直接忽略，编辑器保持打开），节点文本未变；再按 `Escape` 关闭。
7. 重新 `seed` 还原。

同一边框也可从右键菜单的 `重命名` 打开（锚点是右键坐标），行为一致。

## 5. 命令面板 ↑↓ / ⏎ 执行与跳转居中

打开方式：`ux_act hotkey keys: ["Meta","k"]`（macOS；Linux/Windows 用 `["Control","k"]`，实现同时接受 `metaKey || ctrlKey`）。面板 `[role="dialog"][aria-labelledby="command-palette-title"]`，搜索框 `input[aria-label="搜索命令"]` 自动聚焦。

1. 断言三组标题 `常用操作` / `跳转到节点` / `切换工作流 / 运行历史` 与页脚 `↑↓ 选择 · ⏎ 执行 · Esc 关闭`。
2. 初始高亮 `li[role="option"][aria-selected="true"] button` 的 `data-command-id === 'action:run'`。
3. 依次 `press key: "ArrowDown"`：
   - 一次后高亮 `data-command-id="action:stop"`；
   - 再一次后高亮 `data-command-id="action:tidy"`；
   - `press key: "ArrowUp"` 回到 `action:stop`。
4. **⏎ 执行动作**：`ux_act fill target: 'input[aria-label="搜索命令"]' value: "展开运行数据面板"`（输入变化会把高亮重置到第一条）；`press key: "Enter"`。断言面板消失，`[data-run-data-panel="true"]` 出现（底部面板展开）；随后点 `button[aria-label="收起运行数据"]` 复位。
5. **⏎ 跳转到节点并居中**：再次 `Meta+k` 打开；`fill` 搜索 `选题简报`；等 200ms；断言只剩 `跳转到节点` 组且第一项是 `选题简报`。`press key: "Enter"`；等 900ms。断言：
   - 面板消失；右侧抽屉出现（`[data-node-drawer="true"]` 含 `入口文本`）；
   - React Flow 选中节点：`.react-flow__node.selected [data-node-id="p1-brief"]` 存在；
   - 居中：取 `[data-node-id="p1-brief"]` 与 `.react-flow` 的 `getBoundingClientRect()` 中心点，`|nodeCx - paneCx| < paneWidth * 0.3` 且 `|nodeCy - paneCy| < paneHeight * 0.3`（`fitView` 带 `padding: 0.35`，抽屉打开会收窄画布，留 30% 容差；同时可对比操作前后 `.react-flow__viewport` 的 `style.transform` 已变化）。
6. 关闭方式：`Escape`，或再次 `Meta+k` 切换；不要在没有过滤的空列表上直接按 `Enter`——第一项是 `运行整图`，会真的启动运行。

## 6. 「用这次的输入再跑一遍」生成新 Run 且原 Run 不变

前置：`node .ux-audit/mock-provider.mjs` 已运行（`http://127.0.0.1:4599/v1`），且刚执行过 `seed`（三个角色 Base URL 已被指向 mock，凭据密钥保持不变）。`p1-workbench` 的两个步骤都是 light/fast，只走 mock 的 chat completions，不会请求真实模型或生图；`p1-draft` 的 `requiresApproval:true` 会让新 Run 在 `p1-draft` 处产出后停在 `checkpoint_waiting`，这不影响断言。

1. 打开页面，等 2500ms；断言顶栏含 `第 2 次`，底部胶囊文本含 `运行数据`。
2. 展开面板（`ux_act click target: '运行数据'`），断言标题 `运行数据 · 第 2 次运行`、按钮 `用这次的输入再跑一遍`。
3. 记录基线（在页面上下文里 fetch，同源带 operator token；或由审计师用同一接口读取）：

```js
const beforeRuns = await (await fetch('/api/runs?graphId=p1-workbench')).json();
const beforeRun2 = await (await fetch('/api/runs/p1-run-2')).json();
// beforeRuns.runs.length === 2，顺序为 [p1-run-2(第 2 次·今天·succeeded), p1-run-1(第 1 次·昨天·waiting_approval)]
```

4. `ux_act click target: '用这次的输入再跑一遍'`；轮询 `GET /api/runs?graphId=p1-workbench`（每 500ms，最多 15s）直到 `runs.length === 3`。
5. 断言新 Run：
   - 最新一条 `runId !== 'p1-run-2'`、`runNumber === 3`、`createdAt` 为今天；`runNumber` 只是新 Run 自己的序号，**原 `p1-run-2` 的序号仍是 2**；
   - UI 自动切到新 Run：面板标题 `运行数据 · 第 3 次运行`，顶栏含 `第 3 次`；
   - `GET /api/runs/<newId>` 的 `nodes` 里 `p1-brief` 带 `entrySourceInput.value === 'P1 验收选题：冷萃咖啡液，冰箱放一夜早上直接喝'`（入口输入被冻结进新 Run 的快照）；新 Run 状态属于 `running` / `waiting_approval` / `succeeded` 之一，且 `p1-draft` 节点已有 `artifact`（mock 即时返回）。
6. 断言原 Run 未被改写：
   - `GET /api/runs/p1-run-2` 的 JSON 与 `beforeRun2` 深比较完全相等（`nodes` 的 `state`、`fromCache`、`durationMs`、`artifact.artifactId`、`entrySourceInput` 全部不变）；
   - 打开运行历史下拉仍能看到 `第 2 次 · 今天` 与 `已完成`，`第 1 次 · 昨天` 与 `待拍板`；`GET /api/runs?graphId=p1-workbench` 里 `p1-run-2` 的字段与基线一致；
   - 页面没有出现 `这次运行没有可复用的入口输入` 或 `部分历史输入因流程已调整未带入，已按当前流程启动新运行`（本图入口输入仍全部可复用）。
7. 收尾：`node .ux-audit/p1-fixtures.mjs seed`（会连同新 Run 一起清掉，恢复两条固定历史）或 `clean`。**不要**把 `provider_credentials` 留在 mock 地址上。

## 7. DSL 能力缺口（供后续补 `ux_audit`）

| 缺口 | 影响 | 当前替代 |
| --- | --- | --- |
| 无右键动作 | 节点上下文菜单无法写进 flow JSON | CDP `Input.dispatchMouseEvent(button:'right')` 或 `Runtime.evaluate` 派发 `contextmenu` |
| 无按住拖拽（`swipe` 只用于滚动/平移，起终点固定为画布中心或单点，不能按选择器抓手柄） | 拖线建节点、兼容绿环、不兼容暗化、拒绝提示都无法用 flow 复现 | CDP/Playwright `mousePressed → mouseMoved ×N → mouseReleased` |
| 无元素求值/坐标查询 | 无法计算 SVG 连线中点、无法断言 class / inline style / DOM 是否存在 / 节点是否居中 | `Runtime.evaluate` 探针（本文件 0/3/5 节的 JS） |
| `assert` 只有 `expect.text`（`body.innerText` 子串）与 `probe` | 无法断言“某文案/控件消失”、无法断言输入框值、`aria-selected`、`disabled`、`className`；`expect.text` 命中画布上同名文案时也会假绿 | CDP 场景显式查 DOM；flow JSON 里刻意选只在目标状态出现的文案（如 `↑↓ 选择 · ⏎ 执行 · Esc 关闭`、`运行数据 · 第 2 次运行`、`没有匹配的命令，换个关键词试试。`） |
| `click` 按文本解析会先匹配 `role=button` 的名称子串 | `运行数据` 同时命中胶囊与 `收起运行数据` 时歧义；`第 2 次` 同时命中胶囊与顶栏运行按钮 | flow 中在对应状态只用唯一文案，或用 CSS 选择器（`header button:has(span[title])`、`[data-run-node="p1-write"]`） |
| `hotkey` 修饰键需按平台写 | macOS 用 `["cmd","k"]` / `["Meta","k"]`（归一为 `Meta`），Linux/Windows 需 `["ctrl","k"]` | 三份 `p1-*.json` 按 macOS 写 `cmd`，跨平台运行前替换为 `ctrl` |
