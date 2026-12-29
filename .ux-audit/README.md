# UX 审计剧本

给 `ux_audit` 插件用的可复用操作序列。剧本的价值在对比：同一份剧本、同一套探针，修复前后各跑一次，红转绿才算修好。

## 怎么跑

`ux_run_flow` 只接受**步骤数组**，不直接读文件——把 JSON 里的 `steps` 原样传进去：

```
ux_open({ targetType: 'web', url: 'http://127.0.0.1:5174/?graph=xhs-card-pipeline' })
ux_run_flow({ steps: <flows/xxx.json 的 steps 数组> })
ux_close()
```

步骤动作只有这些：`goto` / `viewport` / `click` / `fill` / `press` / `scroll` / `hover` / `hotkey` / `swipe` / `wait` / `assert`。
`assert` 两种用法：`{ expect: { text: '…' } }` 断言页面上出现该文案；`{ probe: ['overlap'] }` 断言该类探针零发现。

## 夹具脚本历史归档

`.ux-audit/*-fixtures.mjs`（`p0` / `p1` / `p15` / `p20` / `p23` / `p25` / `p26` / `p57` / `legacy-config` / `issue95`）原先是直连外部 PostgreSQL（`postgres-js` 驱动、旧默认本地端口）的种子脚本。阶段 B0 已移除 `postgres-js`；本地环境统一为 `pixi run dev-local` + 内嵌单进程 PGlite（数据目录 `.secondloop/dev/pglite`，对应 `SECONDLOOP_DATABASE_URL=pglite:.secondloop/dev/pglite`）。内嵌 PGlite 不能由外部进程在 `dev-local` 运行时并发写入，因此这些夹具脚本保留为**历史归档**：库内 SQL 仅作参考，执行 `seed`/`clean` 会直接报错并提示免 Docker 用法，不再保留对已删除依赖的坏调用。下文凡写「需先 `*-fixtures.mjs seed`」之处均为历史记录；`.ux-audit/flows/*.json` 的 UI 断言逻辑不受影响，`mock-provider.mjs`、`issue95-mock-provider.mjs`、`design-assets-check.mjs` 不依赖数据库，仍可正常使用。

## 剧本清单

| 文件 | 覆盖 | 现状 |
| --- | --- | --- |
| `flows/smoke-navigation.json` | 画布加载、设置弹窗开合、Esc 关闭 | 绿（9/9） |
| `flows/responsive-overlap-guard.json` | 桌面/平板/手机三档 overlap 探针 | 绿（6/6） |
| `flows/keyboard-only.json` | 纯键盘 Tab 走查 + Esc 关模态 | 绿（14/14） |
| `flows/deliverables-drawer.json` | 交付物抽屉：`Note.json` + `Cover image.` 前缀（`.jpg`/`.png` 均可） | 绿（7/7） |
| `flows/focus-audit.json` | 焦点样式专项探针 | **红**：画布节点与连线的焦点环探针不认 |
| `flows/run-with-mock-provider.json` | 起一次完整 Run 到终态 | 需先接 mock，见下 |
| `flows/novice-blank-start.json` | 新手视角：p0-empty 空图直接点运行被「运行前检查」拦住，再点空白入口出现入口节点 | 需先 `p0-fixtures seed`；剧本会写入入口节点，重跑前重新 seed |
| `flows/keyboard-modal-cycle.json` | 键盘：p0-empty 的「运行前检查」阻断弹窗、Tab 循环、Esc 关闭 | 需先 `p0-fixtures seed` |
| `flows/mobile-composer.json` | 手机宽度：胶囊展开、输入、左滑平移画布 | 绿（8/8） |
| `flows/pending-approval-focus.json` | 待拍板徽标点击聚焦节点 | 跑不了：本地无活跃待拍板 Run（见下） |
| `flows/run-history-pagination.json` | 运行历史「加载更早」翻页 | 绿：追加在列表末尾，按钮与末行重叠已修 |
| `flows/run-failure-surface.json` | 失败产物卡与抽屉：错误文案、「仅重试此步」「重跑下游」「去检查模型设置」 | 需先 `p0-fixtures seed`；不点真实重跑 |
| `flows/p1-cmdk.json` | P1 命令面板：`Cmd/Ctrl+K` 三组标题、搜索过滤/空结果、Esc 关闭、输入框聚焦按 Backspace 不误删节点；1280/1440 × 明暗双主题 | 需先 `p1-fixtures.mjs seed`；不触发真实运行 |
| `flows/p1-run-data-panel.json` | P1 运行数据面板：底部胶囊、顶栏「整理画布」中文化、展开后输入/产出/「用这次的输入再跑一遍」/总耗时/缓存命中与左栏节点、入口内容与产出归属预览；明暗双主题 + overlap | 需先 `p1-fixtures.mjs seed`；不点重放 |
| `flows/p1-topbar-history.json` | P1 顶栏运行历史：「第 N 次 · 今天/昨天」序号、中文状态徽标与待拍板计数、切换历史 Run 后面板/画布同步；明暗双主题 + overlap | 需先 `p1-fixtures.mjs seed`；不触发真实运行 |
| `flows/legacy-config-compat.json` | Issue #30 旧版浏览器参数兼容：旧工作流（含 `targetUrl`/`maxPages`/自然语言 `scope`）打开与运行不报错，抽屉只显示单一 objective（含说明）；明暗双主题 + overlap | 需先 `legacy-config-fixtures.mjs seed`；不触发真实运行 |
| `flows/proxy-settings-crud.json` | Issue #57 M6 设置中心「网络代理与反爬」增删改查：五项导航、空态、粘贴解析、保存/测速失败/编辑不回显/停用/删除；明暗双主题 + overlap | 绿（70/70），见 Issue #57 一节；每条前清 7 张代理表 |
| `flows/proxy-pool-site-rule.json` | Issue #57 M6 代理池与站点规则：静态池成员/权重、dynamic_template 的 `{session}` 提示、douyin.com 规则绑定池、轻度拟人；明暗双主题 + overlap | 绿（65/65）；会留下 1 节点 + 1 池 + 1 规则（无自清），重跑前清表 |
| `flows/preflight-proxy-unavailable.json` | Issue #57 M6 预检衔接：站点规则绑不可用代理时点运行 → 「站点代理不可用」阻断项 + 「去配代理」落到第 5 分区 | 绿（59/59）；需先 `legacy-config-fixtures.mjs seed` |
| `flows/liveview-challenge-handoff.json` | Issue #57 M5 Live Watch 安全验证接管：琥珀条、两个继续按钮、页脚隐私说明与「放弃等待」、完整 URL；明暗 × 1280/1440 + overlap | 绿（31/31）；需先 `p57-fixtures.mjs seed`，局限见 Issue #57 一节 |

`overflow` 没有放进回归剧本：画布是可拖拽的无限平面，探针会把它的内部滚动宽度当成「内容被裁切且无法滚动」，属于稳定误报。

## P0 验收剧本（Issue #12）

这一组剧本依赖固定夹具，不依赖库里恰好剩下的某张图。夹具只写 `.ux-audit` 需要的表，并在 `clean` 时删除。

```
node .ux-audit/p0-fixtures.mjs seed    # 写入 4 张图、3 条 Run、账号与 3 张 PNG
node .ux-audit/p0-fixtures.mjs clean   # 删除夹具并恢复 provider_credentials
```

数据库由 `pixi run dev-local` 提供（内嵌 PGlite 默认目录 `.secondloop/dev/pglite`，可用 `SECONDLOOP_DATABASE_URL=pglite:…` 覆盖；原 `p0-fixtures.mjs` 已归档，见「夹具脚本历史归档」）。存储默认解析到仓库根的 `.secondloop/storage/p0-fixtures`。

| graphId | 剧本 | 覆盖 |
| --- | --- | --- |
| `p0-empty` | `flows/p0-empty-templates.json`、`flows/keyboard-modal-cycle.json`、`flows/novice-blank-start.json` | 空画布入口（Issue #42 起无内置模板，模板区不出现）、示例胶囊、空白入口；键盘阻断弹窗 |
| `p0-preflight` | `flows/p0-preflight.json` | 类型阻断、生图渠道缺失、网站账号未登录、字段提醒；画布定位、去配模型、去登录 |
| `p0-run-path` | `flows/p0-run-path.json`、`flows/run-failure-surface.json` | 缓存命中/3 张配图药丸、failed/running/skipped 节点、失败抽屉、2 处待拍板轮跳 |
| `p0-diff` | `flows/p0-diff-dual-mode.json` | 有跑运行 vs 旧终态运行的「只改本次结果」双态；`UXP0DIFF` 方案预览、未应用条与快照隔离条 |
| 全部 | `flows/p0-pain-points.json` | 一次串走空画布、运行前检查、运行态与 AI 改动前状态 |

前置：

1. `pixi run dev-local` 起本地栈，打开 `http://127.0.0.1:5174`。
2. `node .ux-audit/p0-fixtures.mjs seed`；Agent 与快速文本凭据必须已配置。seed 只把 image 角色的密钥临时清空，让体检显示「缺生图渠道」；原值备份在 `.ux-audit/.p0-fixtures-backup.json`，`clean` 会恢复。
3. `p0-diff-dual-mode` 需要 `node .ux-audit/mock-provider.mjs`，并在设置里把 Agent / 快速文本 / 生图三个 Base URL 都改成 `http://127.0.0.1:4599/v1`。mock 会识别 `UXP0DIFF`，对 `p0-diff` 返回合法方案；一句话的新建工作流请求（system/user 含 GraphMutation 契约）也会返回可解析的 `{summary, mutations}`。

`p0-empty-templates` 和 `novice-blank-start` 最后会向 `p0-empty` 写入一个入口节点，重跑前必须重新 `seed`。`p0-preflight`、`p0-run-path`、`p0-diff-dual-mode`、`p0-pain-points` 不写入草稿（`p0-diff-dual-mode` 最后点「放弃」，不应用）。

每个 P0 剧本自己设 1280 与 1440 两档 viewport，并在 1280/1440 各做一次明暗切换：按钮 `aria-label` 为 `切换到暗色` / `切换到明色`。`assert` 只允许 `expect.text` 或 `probe:['overlap']`，不写会随数据变化的数字；断言文案取自固定夹具或稳定的控件文案。

清理：`node .ux-audit/p0-fixtures.mjs clean`。它删除 4 张图、3 条 Run 及其 artifacts/events/approvals 和 `p0-needs-login` 账号、PNG 目录，并恢复 seed 前的 provider_credentials；重复执行不会报错。

## P1 验收夹具与剧本（Issue #14）

```
node .ux-audit/p1-fixtures.mjs seed    # 写入 p1-workbench、今天/昨天两条 Run 与 draft.json / cover.png
node .ux-audit/p1-fixtures.mjs clean   # 删除夹具并恢复 provider_credentials
```

数据库与存储路径约定同 P0（`SECONDLOOP_DATABASE_URL` / `SECONDLOOP_STORAGE_ROOT`；`p1-fixtures.mjs` 已归档，见上）。`seed` 会先备份 `provider_credentials` 到 `.ux-audit/.p1-fixtures-backup.json`，再把 Agent / 快速文本 / 生图三个角色的 Base URL 指向 `http://127.0.0.1:4599/v1`（保留原密钥密文），以便 CDP 重放场景不花真实额度；`clean` 恢复原值。前置：`pixi run dev-local`，且 Agent / 快速文本凭据已配置。

| graphId | 剧本 | 覆盖 |
| --- | --- | --- |
| `p1-workbench` | `flows/p1-cmdk.json`、`flows/p1-run-data-panel.json`、`flows/p1-topbar-history.json` | 命令面板三组与搜索/Esc/Backspace 安全、运行数据面板与入口内容/产出预览、顶栏运行历史「第 N 次 · 今天/昨天」与切换同步；1280/1440 × 明暗双主题与 overlap |
| `p1-workbench` | `.ux-audit/p1-cdp-scenarios.md` | 流程 DSL 不支持的动作：右键节点菜单差异、拖线分组浮层/绿环/暗化/中文拒绝提示、连线中点断开、F2 重命名（Enter/Esc/空串）、命令面板 ↑↓/⏎ 与跳转居中、用本次输入重放生成新 Run 且原 Run 不变 |

夹具写入的固定数据：`p1-workbench`（`p1-brief` 入口 → `p1-write` → `p1-draft`（审批点）→ `p1-cover` → `p1-cover-out`（交付物）；`p1-polish` 输入未连接，用于兼容拖线绿环）；`p1-run-2`（今天，`succeeded`，缓存命中 + 耗时 + 2 个产物）与 `p1-run-1`（昨天，`waiting_approval`，1 处待拍板）。默认打开页面选中 `p1-run-2`。

运行 `p1-cdp-scenarios.md` 里的重放场景前需先 `node .ux-audit/mock-provider.mjs`；该场景会新建第 3 条 Run，跑完重新 `seed` 恢复两条固定历史。任何写草稿的 CDP 场景（拖线、断开连线、F2 重命名、右键菜单的复制/删除/切换）结束后同样重新 `seed`。

## P1.5 验收夹具与剧本（Issue #16）

```
node .ux-audit/p15-fixtures.mjs seed    # 写入三张图、三条固定 Run 与产物/事件/执行态
node .ux-audit/p15-fixtures.mjs clean   # 删除夹具并恢复 provider_credentials
```

数据库与存储路径约定同 P0/P1（`SECONDLOOP_DATABASE_URL` / `SECONDLOOP_STORAGE_ROOT`；`p15-fixtures.mjs` 已归档，见上）。`seed` 先备份 `provider_credentials` 到 `.ux-audit/.p15-fixtures-backup.json`，再把 Agent / 快速文本 / 生图三个角色的 Base URL 指向 `http://127.0.0.1:4599/v1`（保留原密钥密文），`clean` 恢复原值。前置：`pixi run dev-local`，且 Agent / 快速文本凭据已配置。

| graphId | 剧本 | 覆盖 |
| --- | --- | --- |
| `p15-manual` | `flows/p15-artifact-card-actions.json`、`flows/p15-diff-compare.json` | 手动改稿文案卡：悬浮条「复制文案 / 对比 AI 原稿 / 恢复 AI 原稿」、页脚「已手动改稿」徽标；「对比 AI 原稿」的「共修改」计数、红删绿增图例与差异正文，恢复后卡片回到 AI 原稿正文 |
| `p15-branches` | `flows/p15-artifact-card-actions.json` | 同生产者两张候选图片卡：「并排比稿 (2 方案)」与「替换本地图」 |
| `p15-failure` | `flows/p15-retry-instruction.json`、`flows/p15-relay-skip.json` | 失败抽屉三区：「带修改意见重试」两枚按钮、填入意见后重试跟随新 Run；「跳过此步 · 用我手填的替代内容继续跑」粘贴替代内容后提交，产物出现「已人工接力」、下游跑出、跟随新 Run |

夹具固定数据：`p15-manual`（`p15m-brief` 入口 → `p15m-write` → `p15m-note`，`p15m-note` 同时有 `origin=run` 的 AI 原稿行与 `origin=manual`、`inputHash=manual:p15m-note-ai:1` 的手动行）；`p15-failure`（`p15f-brief` → `p15f-write`（失败，`node_failed` 事件 + `node_executions` 失败态）→ `p15f-draft` → `p15f-polish` → `p15f-final`，下游待执行）；`p15-branches`（`p15c-brief` → `p15c-gen` → `p15c-a` / `p15c-b` 两张 `step_to_artifact` 候选图片）。

跑法与分辨率/主题：四个剧本都自带 `viewport` 步骤，默认从 1280 起；只读剧本（`p15-artifact-card-actions`、`p15-diff-compare`）在内部已切到暗色并升到 1440 再断言，可直接一次跑完。两个会真实起 Run 的剧本（`p15-retry-instruction`、`p15-relay-skip`）只在 1280 明色跑交互，**每换一档分辨率或明暗主题重跑前都要重新 `node .ux-audit/p15-fixtures.mjs seed`**（它们会新增 Run 并自动跟随）。四个剧本都在栈上按上述方式跑，全程走 mock，不花外部模型额度。

已知限制（用真实栈才能确认，故先记于此）：

1. **禁用态无法用 DSL 断言**：`assert` 只有 `expect.text` 与 `probe`，「空输入时按钮 `disabled`」要用 CDP 读 `button.disabled` / `opacity-50` 复核（见 `p1-cdp-scenarios.md` 的能力缺口）。
2. **「原失败 Run 仍失败」**：DSL 没有「断言不出现」，需在切到新 Run 后用 `GET /api/runs?graphId=p15-failure` 或运行历史核对第 1 次仍为 `failed`。
2b. **「恢复后无差异空态」在弹窗内看不到**：`TextReviewModal.handleRestore` 在手动改稿时执行 `onRestore()` 后随即 `onClose()` 关闭审校弹窗，所以点「恢复 AI 原稿」后回到画布、看不到 `ArtifactDiffView` 的空态（「当前内容与 AI 原稿一致，暂无改动差异」）。`p15-diff-compare` 因此断言卡片正文已回到 AI 原稿（「也不用找店」）来验证恢复生效；空态渲染由 `ArtifactDiffView.test.tsx` 单测覆盖，若要浏览器内看到空态，可用 CDP 打开一个手动行内容与 AI 原稿相同的产物（无差异时展示中文空态）。
3. **接力提交的步骤→产物映射（已修正）**：单产出失败步时 `FailureRelayPanel` 不传 `artifactNodeId`，`handleRelayStep` 把失败**步骤** id 直接当作 URL 的 `nodeId` 交给 `submitRelay`；`POST /runs/:runId/nodes/:nodeId/relay` 现已按 `RelayStepRequest` 注释里的约定把步骤 id 解析到其 `step_to_artifact` 产出（多产出步骤需显式 `artifactNodeId`），不再返回 400。`p15-relay-skip` 可正常转绿；夹具无需改。

## Issue #23 验收夹具与剧本（WP6 · 实时观看 / 2A 卡住决策 / 全动作执行记录）

```
node .ux-audit/p23-fixtures.mjs seed    # 写入 7 张 p23-* 固定图、7 条 Run 与事件/产物/存储文件
node .ux-audit/p23-fixtures.mjs clean   # 删除全部 p23 夹具行与 .secondloop/storage/p23-fixtures
```

数据库与存储路径约定同 P0/P1/P1.5（内嵌 PGlite 默认 `.secondloop/dev/pglite`，`SECONDLOOP_DATABASE_URL=pglite:…` 可覆盖；`p23-fixtures.mjs` 已归档，见上；存储默认 `.secondloop/storage/p23-fixtures`）。`seed` 只写 `p23-*` 固定 graphId/runId（`p23-live`、`p23-takeover`、`p23-stalled`、`p23-timeout`、`p23-log`、`p23-fail`、`p23-resumed`），**不触碰**生产会话 `douyin-test`、工作流 `8d6f8b04-221a-4535-b642-27b63c3b8cd5`、真实 `provider_credentials`，也不启动真实模型或浏览器；重复 `seed` 幂等，`clean` 后夹具行归零并删除存储目录（凭据未改动即保持原样）。

前置：`pixi run dev-local`，打开 `http://127.0.0.1:5174`。全部剧本只读断言，不点运行/重试/重放/交回/停止，不写草稿；每换一档 viewport 或明暗主题无需重新 seed。

| graphId | 剧本 | 覆盖 |
| --- | --- | --- |
| `p23-live` | `flows/p23-live-entry.json`、`flows/p23-live-watch.json` | 场景 A 实时观看入口：运行中浏览器步骤 + `browser_session_started`（`{browserSessionId,currentUrl}`）→ 步骤卡与抽屉显示「观看实时画面」、运行指示与中文动作摘要；场景 B 只读 Live Watch：浮窗/全屏顶栏步骤名、「只读观看中」胶囊、超长 URL 单行省略（`title` 保留全文、悬停可见）且不挤出「暂停并接管」等右侧按钮，中文动作摘要；1280×800 / 1440×900 × 明暗双主题 + overlap |
| `p23-takeover` | `flows/p23-takeover.json` | 场景 C 暂停并接管状态：卡片「人工接管中 / 打开接管画面」→ 交互式视窗「人工接管中」提示文案、可选提示输入框、「交回 AI 继续」「停止运行」；1280/1440 × 明暗双主题 + overlap |
| `p23-stalled` | `flows/p23-stalled-decision.json` | 场景 D 2A 决策窗：`checkpoint_waiting(kind=stalled)` 含中文 `stallReason` / `recentActions` / `browserSessionId` / `currentUrl` / `deadlineAtMs` → 自动弹出决策窗，中文原因 + 最近动作 + 「人工接管 / 给一句提示继续 / 停止运行」+ `自动安全停止该步骤` deadline；点「给一句提示继续」出现提示输入与「带着提示继续」；关闭后卡片/抽屉保留「需要人工介入 / 处理 / 打开决策窗口」 |
| `p23-timeout` | `flows/p23-stalled-decision.json` | 场景 D 关闭/超时留痕：`checkpoint_resolved`（`decision=stalled_timeout`）+ `node_failed` 中文超时错误 → 卡片失败原因与「执行记录」中「疑似卡住，等待人工介入 → 人工处理已完成 → 执行失败」完整留痕；1280/1440 × 明暗双主题 + overlap |
| `p23-log` | `flows/p23-execution-log.json` | 场景 E 全动作中文执行记录：同一 run 含浏览器 `browser_goto` / `browser_snapshot`、沙箱 `read_file` / `write_file` / `copy_file`（失败）/ `check_control`（带 `path`/`ok`/`error`）与四阶段 `assistant_delta`（analyzing / generating / tool_call / waiting_human）；断言「打开网页 / 读取输入内容 / 保存中间结果 / 整理输出文件失败 / 检查人工指令 / 检查页面 / 正在分析下一步 / 模型正在生成内容… / 正在调用工具 / 等待人工介入 / 保存产出」等中文留痕与 usage（耗时 4.2 秒 · 480 Token · 费用 $0.0012）；1280/1440 × 明暗双主题 + overlap |
| `p23-fail` | `flows/p23-failure-log.json` | 场景 E 失败自证：失败 run（`node_failed` 带完整 `usage`/metrics 与上游 500 原始错误）→ 卡片/抽屉中文错误「模型服务返回 500，请稍后重试或检查设置里的模型地址」、「仅重试此步 / 重跑下游 / 去检查模型设置」、执行记录留痕到「执行失败」、运行数据面板「总耗时 12.0 秒」；1280/1440 × 明暗双主题 + overlap |
| `p23-resumed` | `flows/p23-resumed.json` | 返工补充 P2-6 正常交回：`operator_takeover` `checkpoint_waiting` → `checkpoint_resolved(decision=resumed)` → `tool_end(ok=true)` → `artifact_ready`；断言的「执行记录」为「人工接管中」→「人工处理已完成」→「打开网页完成 / 模型正在生成内容… / 检查页面完成 / 保存产出」，无失败条目（`checkpoint_resolved` 为 success tone，正常 hand-back 的 `tool_end` 保持 `ok=true`），概览显示 usage「耗时 5.2 秒 · 580 Token · 费用 $0.0015」 |

场景映射：A=`p23-live-entry`，B=`p23-live-watch`，C=`p23-takeover`，D=`p23-stalled`+`p23-timeout`（同一个 `p23-stalled-decision` 剧本），E=`p23-log`+`p23-fail`；返工补充：P2-6=`p23-resumed`。（Issue #30 已删除累计 Token 软上限，原 `p23-budget` 夹具与 `flows/p23-budget-limit.json` 剧本一并移除。）

终态复验（Issue #23 返工 R1）：`pixi run dev-local` 可正常启动（3099/5174 均可用），已用固定夹具页面在无头浏览器核对只读胶囊「只读观看中」/「暂停并接管」、接管胶囊「人工接管中」/「交回 AI 继续」/「停止运行」、2A 决策窗原因/最近动作/执行记录中文条目、执行记录全中文无原始工具标识、P2-6 正常交回（`人工处理已完成` 为绿点，执行记录无失败行）。真实 Live View iframe 取票仍依赖活浏览器会话，留交 UX 动态验收（见下方已知限制 1/2）。

已知限制（供 UX 动态验收对照）：

1. **实时画面 iframe**：`seed` 按“不跑真实浏览器”约束不放真实会话。点开 Live Watch 会向 `/api/browser/sessions/:id/live-view-ticket` 取票；没有网关内存中的活会话时画面区域显示取票错误（当前接口返回 `session not found`），但顶栏步骤名、「只读观看中 / 人工接管中」胶囊、长 URL 省略与 `title` 全文、中文动作摘要、引导文案、提示输入与底部按钮均由固定事件完整渲染并可断言。要看真实画面需另有活浏览器会话。
2. **只读→暂停并接管的状态转换**：从只读顶栏点「暂停并接管」会调用 `request-takeover`，同样依赖活网关会话；夹具因此用 `operator_takeover` 断点直接呈现交互式接管态（场景 C），只读顶栏常驻「暂停并接管」入口由场景 B 覆盖；两者拼起来即完整状态机。
3. **失败步的 Token/费用行**：当前 UI 仅对 `succeeded` 步骤在概览渲染 `usageLine`，失败步骤只显示错误与重试/接力；夹具已把完整 `usage`（含 prompt/completion tokens、estimatedCostUsdMicros、durationMs、sandboxSeconds）写入 `node_failed`，`运行数据`面板用其展示「总耗时 12.0 秒」，Token/费用不被丢失，可通过 API/事件日志复核。
4. **“不出现英文工程词”**：DSL 只能断言出现文本、不能断言不存在；各流程逐条断言中文译文，原始 `read_file`/`tool_start`/`assistant_delta` 等标识到中文标题的折叠由 `apps/web-ui/src/shell/node-detail-helpers.ts` 的 `buildTraceTimeline` 负责（对应单测 `Issue #23 full-action Chinese log`），产品经理可在页面上目视复核无英文工程词。
5. **P2-6 非标红无法用 DSL 断言颜色**：`p23-resumed` 剧本断言正常条目（「人工接管中」→「人工处理已完成」→「打开网页完成 / 检查页面完成 / 保存产出」）；「非失败/非标红」由实现静态核对：`buildTraceTimeline` 的 `checkpoint_resolved` 固定 `tone: 'success'`，正常交回的 `tool_end` 保持 `ok: true`（无 `error`），流程中无 `node_failed`。产品经理运行 `p23-resumed` 时可目视确认绿色成功点、无红色失败行。

## Issue #26 验收夹具与剧本（实时观看落点高亮）

```
node .ux-audit/p26-fixtures.mjs seed    # 写入 p26-live 图、p26-live-run 运行中 Run 与事件
node .ux-audit/p26-fixtures.mjs clean   # 删除 p26 夹具行与 .secondloop/storage/p26-fixtures
```

数据库与存储路径约定同 P0/P1/P1.5/P23（内嵌 PGlite 默认 `.secondloop/dev/pglite`，`SECONDLOOP_DATABASE_URL=pglite:…` 可覆盖；`p26-fixtures.mjs` 已归档，见上；存储默认 `.secondloop/storage/p26-fixtures`）。`seed` 只写固定的 `p26-live` graph/run，**不触碰**任何真实工作流、真实 `provider_credentials`，也不启动真实模型或浏览器；重复 `seed` 幂等，`clean` 后夹具行归零并删除存储目录。

Issue #26 的服务端能力（结构化快照扩容/Shadow/iframe/世代快失败、SoM 标注、受控坐标点击）由**真实 Chromium 契约测试** `packages/adapters/selfhost/test/browser-mcp-gateway.contract.test.ts`（`describe.skipIf(!available)`）覆盖，不走 UI。唯一操作员可见面是只读 **Live Watch 叠加层**与点击**落点高亮圈**，故本目录只保留这一条双主题剧本。

| graphId | 剧本 | 覆盖 |
| --- | --- | --- |
| `p26-live` | `flows/p26-live-watch.json` | 运行中浏览器步骤 + `browser_session_started`（含 `browser_pointer` 落点）→ 步骤卡「观看实时画面」打开只读 Live Watch 叠加层：顶栏步骤名、「只读观看中」胶囊、超长 URL 单行省略（`title` 保留全文）且不挤出「暂停并接管」、中文动作摘要；1280×800 / 1440×900 × 明暗双主题 + overlap |

前置：`pixi run dev-local`，打开 `http://127.0.0.1:5174`。全部只读断言，不点运行/重试/重放/接管，不写草稿；每换一档 viewport 或明暗主题无需重新 seed。

已知限制（供 UX 动态验收对照，与 Issue #23 同类）：

1. **落点高亮圈需活浏览器帧**：高亮环由 embed 页 `renderLiveViewHtml` 在收到同源 `secondloop-live-view-highlight` 后绘制到 `#hl` 画布，仅在有真实浏览器画面流时可见。夹具按「不跑真实浏览器」约束不放真实会话，点「观看实时画面」时画面区显示取票错误（`session not found`），叠加层顶栏/胶囊/URL/按钮仍由固定事件完整渲染并可断言。要看真实高亮圈需另有活浏览器会话。
2. **落点事件用未来时间戳造「新鲜态」**：`App.tsx` 的 `latestPointerHighlight` 只认 `now - ts < 1500ms` 的 `browser_pointer`（避免 SSE 重放历史点亮旧点击）。静态夹具的 `ts` 必然早于验收时刻，故 `p26-fixtures` 把该事件 `ts` 置于未来一天：`now - ts` 为负即恒新鲜，叠加层会持续把落点转发进 embed 页——有活浏览器帧时即可看到高亮圈；无帧时无处绘制。此仅影响高亮演示，不影响事件本身的时间语义之外其他逻辑。
3. **几何/像素断言用 CDP evaluate**（DSL 只有 `expect.text` 与 `probe`）。示例（`p1-cdp-scenarios.md` 同法，`Runtime.evaluate`）：

```js
// 叠加层几何：面板完整落在视口内，且顶栏右侧按钮不被长 URL 挤出。
(() => {
  const panel = document.querySelector('[data-live-watch="true"] [role="dialog"]');
  const r = panel.getBoundingClientRect();
  const btn = document.querySelector('[data-live-watch="true"] [data-live-watch-takeover="true"]');
  const b = btn.getBoundingClientRect();
  return { inViewport: r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight,
           takeoverVisible: b.width > 0 && b.right <= innerWidth };
})()

// 落点高亮像素（需活帧）：切到 embed iframe 的执行上下文读 #hl 画布是否在 (nx,ny) 附近着墨。
(() => {
  const hl = document.querySelector('#hl');
  const d = hl.getContext('2d').getImageData(Math.round(0.42 * hl.width), Math.round(0.58 * hl.height), 1, 1).data;
  return { alpha: d[3] };   // 高亮环经过时 alpha > 0
})()
```

## Issue #30 验收夹具与剧本（旧版浏览器参数兼容）

```
node .ux-audit/legacy-config-fixtures.mjs seed    # 写入 legacy-config 固定图与一条已完成 Run
node .ux-audit/legacy-config-fixtures.mjs clean   # 删除 legacy-config 夹具行
```

数据库与存储路径约定同前（内嵌 PGlite 默认 `.secondloop/dev/pglite`，`SECONDLOOP_DATABASE_URL=pglite:…` 可覆盖；`legacy-config-fixtures.mjs` 已归档，见上）。`seed` 只写固定 `legacy-config` graph/run，不触碰真实 `provider_credentials`，不启动真实模型或浏览器；重复 `seed` 幂等，`clean` 后夹具行归零。

| graphId | 剧本 | 覆盖 |
| --- | --- | --- |
| `legacy-config` | `flows/legacy-config-compat.json` | 旧工作流步骤 config 仍带 `targetUrl`/`maxPages`/自然语言 `scope` 与 `objective`：打开工作流与已完成 Run 不报错；步骤抽屉「设置与指令」只显示单一 Objective 输入框及其 description，旧三键不作为 JSON 字段渲染、不触发「格式不正确」；1280×800 / 1440×900 × 明暗双主题 + overlap |

说明：Issue #30 把浏览器技能参数收敛为单一 `objective`（运行时由 `packages/core/src/graph/config-compat.ts` 将旧键投影进 `objective`，`maxPages` 丢弃，`scope` 不转域名白名单）。UI 过滤由 `packages/ui-canvas/src/skill-variant.ts` 的 `LEGACY_CONFIG_KEYS` 负责，字段计数与「旧键不出现」由 `packages/ui-canvas/src/skill-variant.test.ts` 与 `apps/web-ui/src/shell/node-drawer.test.tsx` 单测锁定（DSL 只能断言出现文本）；`flows/legacy-config-compat.json` 在真实栈上断言 objective 说明可见与无布局重叠。

前置：`pixi run dev-local`，打开 `http://127.0.0.1:5174`。剧本只读断言，不点运行/重试，不写草稿；每换一档 viewport 或明暗主题无需重新 seed。

## Issue #57 验收夹具与剧本（网络代理与反爬 / Live Watch 安全验证接管）

```
node .ux-audit/p57-fixtures.mjs seed    # p57-challenge-handoff 图 + 运行中 Run + challenge 遥测事件
node .ux-audit/p57-fixtures.mjs clean   # 删除 p57 夹具行（图/草稿/撤销/Run/事件）
```

数据库路径约定同前（内嵌 PGlite 默认 `.secondloop/dev/pglite`，`SECONDLOOP_DATABASE_URL=pglite:…` 可覆盖；`p57-fixtures.mjs` 已归档，见上）。`seed` 只写固定 `p57-*` graph/run/`canvas_events`，不触碰 `provider_credentials`、代理 7 张表与浏览器档案；重复 `seed` 幂等，`clean` 后夹具行归零。它把该图 `workflows.updated_at` 钉在 2026-01-01，避免成为 `GET /workbench` 的兜底工作流（`packages/db/src/workflows.ts` 的 `latest()`），否则从 `{{baseUrl}}/` 进入的代理剧本会被带到本场景、面板浮在设置中心上。Run 与事件保持新时间（Run 按 `created_at` 被保留策略清理），故 `?graph=p57-challenge-handoff&run=p57-challenge-handoff-run` 才进得来。

局限（先读再信这 31 步）：种子 session 背后没有真实浏览器容器——视频帧为空（`session not found`）、三个继续按钮点了只会 404。所以剧本只断言接管条/两个按钮/页脚隐私说明/「放弃等待」/完整 URL 与布局，**不点**这三个按钮；「记住信任态并继续」落库与续跑由 `apps/web-ui/src/shell/live-watch-challenge.test.tsx` 覆盖。真实挑战需要真实容器与真实外部站点，不适合做回归剧本。

代理三条剧本的前置：库里至少有一张工作流且它是「最近更新」的那张（否则工作台进「还没有任何工作流」，顶栏没有「设置」入口）。先 `node .ux-audit/legacy-config-fixtures.mjs seed`。每条代理剧本重跑前清空代理 7 张表（在你的库里执行一次）：

```sql
TRUNCATE proxy_rules, proxy_bindings, proxy_pool_nodes, proxy_pools, proxy_nodes,
         proxy_test_results, browser_antibot_settings RESTART IDENTITY CASCADE;
```

**引擎适配（ux-audit 0.2.1 实测）**，四条剧本都只用了 0.2.1 真正支持的集合：

- `FLOW_ACTIONS`：`goto/viewport/colorScheme/click/fill/select/press/scroll/hover/hotkey/swipe/rotate/wait/assert`；`Expectation` 只有 `visible/text/url/noError`，**没有否定式**，所以「无倒计时」不能用 `notText`。
- `PROBE_NAMES`：`overflow/truncation/overlap/contrast/focus/console/touch-target/safe-area`，**没有** `title-attr`/`no-overlap`；用 `overlap`（零 findings = 无重叠），「title 悬停回显」改为断言整条 URL 出现在 `body.innerText`（组件把同一个 `props.currentUrl` 既写文本又写 `title`；Chromium 的 title 气泡不进截图）。
- probe findings **不会**让步骤失败，只会进报告的 findings：地址栏与页脚隐私说明的省略号截断是设计本意，所以不挂 `truncation` 探针，免得把预期行为报成 P1。
- 截图按插件 `targetLongEdge`（默认 1280）归一化长边：1440×900 档的 JPEG 也是 1280×800，但页面 viewport 确已切到 1440（布局随之变化）。
- 「测速中…」是瞬时态，回环 `127.0.0.1:8080` 的 ECONNREFUSED 在几毫秒内返回，短于引擎单步耗时（点击 + 截图 + 取元素表），flow 断不到；只断稳定终态「最近探测失败：」，loading 文案由 `apps/web-ui/src/shell/proxy-settings.test.tsx` 单测覆盖。

本项目四条剧本在 Issue #57 当时的独立验收栈上的实测：`proxy-settings-crud` 70/70、`proxy-pool-site-rule` 65/65、`preflight-proxy-unavailable` 59/59、`liveview-challenge-handoff` 31/31，`overlap` 探针零 findings、`truncatedByTimeBudget=false`。旧验收栈（独立 API/Web 端口、外部数据库与事件队列）已随阶段 A 移除，现统一使用 `pixi run dev-local` 免 Docker + 内嵌 PGlite（`.secondloop/dev/pglite`）。

## 不花真实额度地跑 Run

`mock-provider.mjs` 是一个 OpenAI 兼容桩，聊天与生图都即时返回固定内容：

```
node .ux-audit/mock-provider.mjs          # http://127.0.0.1:4599/v1
```

然后在工作台的 设置 → **Agent 模型 / 快速文本模型 / 生图渠道** 三处都把 Base URL 改成 `http://127.0.0.1:4599/v1`（API Key 随便填），再跑 `run-with-mock-provider.json`。**快速文本模型也要指过来**：标题、摘要等 `fast_text` 步骤不走 Agent 通道，漏改这一处会让它们仍然调用真实模型。

它替代不了什么：桩只返回固定内容与最小工具调用，**真实技能的生成质量、需要真实浏览器或网络的步骤仍要走真实环境**，所以 mock 运行只适合验证「链路能走完、交付物能落盘」，不适合验证生成质量；跑完记得把三处 Base URL 都改回去。

`run-with-mock-provider.json` 不满足于页面上出现「已完成」「交付物」这类既有文案——那在 0 产物时也会通过。它跑完会打开交付物抽屉，断言本次 Run 的 `Note.json` 与 `Cover image.png` 条目真的存在（桩返回 1×1 PNG，服务端按字节嗅探为 `.png`）；`deliverables-drawer.json` 只锁 `Cover image.` 前缀，所以真实模型产出的 `.jpg` 与桩的 `.png` 都能通过，抽屉为空时两条剧本都会红。

`novice-blank-start.json` 仍写死旧图 ID `d7ce220a-a4ac-4f0c-95e6-7956a1ac6ae2`，该工作流已随验收残留清理被删除。它需要一张当前库里的空图；跑之前把 URL 换成自己的空图 ID，不要改剧本里的断言来迁就环境。`keyboard-modal-cycle.json` 已改指当前库里的入口图 `59222746-ce8e-41b4-ae59-e067bfc21608`（1 个入口节点、0 条边），断言的是结构阻断弹窗而非类型错误弹窗；这张图若被清理，同样换一张只有入口节点的工作流即可。

## 加新剧本的规矩

1. 每个剧本自己设 `viewport`，不要依赖上一个剧本留下的视口。
2. 断言用页面上稳定出现的文案（顶栏、标题），不要断言会随数据变化的数字。
3. 涉及真实生成、下载落盘、删除的步骤不要写进剧本。

## 压测不进剧本

`ux_stress` 的三种模式（空提交 / 超长输入 / 连点）不是 `ux_run_flow` 的动作，只能单独调。跑之前先想清楚它会不会写进真实状态：设置弹窗的字段是**输入即保存**的，`long-input` 和 `empty-submit` 会把 Base URL 与已存密钥一起改掉。要压测这一屏，先备份 `GET /api/settings`，压完用 `PUT /api/settings`（`{role, protocol, baseUrl, defaultModel}`，不传 `apiKey` 表示保留）写回去——密钥若已被清空则只能重新填。

## 拖拽建节点的正确手法（此前记成「不存在」是错的）

从**步骤卡右侧的源手柄**按住拖到空白画布，松手会弹出「选择产物类型」（Markdown／文本／JSON／图片／音频／视频／文件包）。
拖错起点（落在卡片内部）只会平移画布——我上一轮就是这样误判成「没有这个交互」的。

新建的产物卡若类型对不上上游，卡片立刻标「不匹配」，底部差异面板同时列出后果
（实测：`image 产物无法被接受 json 的端口读取`），可以「放弃」或「应用到画布」二选一。

## 待拍板徽标聚焦：已跑通（复现步骤）

实测：选中 Run #118（已完成）后点顶栏「1 处待拍板」，界面切到 Run #121 · 待拍板，并选中产出待审产物的 Note 卡，卡片展开「采纳放行／全屏审校／驳回重跑／下载」。

要造出这个状态，三个条件缺一不可：

1. 产物节点带 `requiresApproval: true`。模板图的三个产物节点都是 `false`，直接跑永远不会停。本地可直接改草稿：
   `update workbench_drafts set graph = jsonb_set(graph,'{nodes}',(select jsonb_agg(case when n->>'id'='note' then n || '{"requiresApproval": true}'::jsonb else n end) from jsonb_array_elements(graph->'nodes') n)) where graph_id='xhs-card-pipeline';`
2. 该步骤必须**真的重算**。命中产物缓存时 `interpreter.ts` 在检查点之前就 return 了（源码注释写明了这一点），所以改了 brief 还要点「应用到画布」，让输入哈希变化。
3. agentic 步骤要能被桩应答，见下一节。

## mock 桩必须会流式

工作台的对话请求带 `stream: true`。桩最初只回普通 JSON，被读成
「model returned an empty response (0 completion tokens)」；补上 SSE 分块后才算真正可用。

## 连点「运行」的实测对比

`ux_stress` 的 `rapid-click` 不是剧本动作，单独跑。修复前 10 次点击 → 35 个请求、7 条 Run（列表里一条「排队中」）；加了启动重入锁 + 1.5 秒冷却后，同样 10 次点击 → 6 个请求、只新增 1 条 Run。探针仍会报「多次提交」，因为它只数请求数、不看实际建了几条 Run，这条以 Run 计数为准。

## 本轮（20:00 之后）新增的实测结论

1. **待拍板决策全链路**：`采纳并放行` → Run 继续跑下游并最终 `succeeded`；`驳回重跑` → 上游重算、下游重跑（卡片从「待拍板」变「运行中」，封面步骤重新执行）。两条都在浏览器点过，并用 `/api/runs` 复核状态。
2. **上游 5xx 降级**：给桩加了 `UXFAIL` 开关（brief 含该串时返回 500），失败卡片显示「模型服务返回 500，请稍后重试或检查设置里的模型地址」。第一次实测时它是英文原文 `llm upstream responded 500: …`，说明只按 `LLM stream failed:` 前缀翻译并不够，补了 `llm/image upstream responded <status>` 两族后才对上。
3. **审校弹窗焦点陷阱**：三个审校弹窗接入 `useModalFocusTrap`，Tab 只在弹窗内循环，Esc 可关。
4. **上传边界**：缺 `fileName` 400、超 64 MiB 413、签名篡改 403；缺/错 Token 全部 401。**无 MIME/扩展名白名单**——声明 `text/plain` 却上传图片字节仍返回 200，属已确认未修。
5. **分页到底**：服务端游标翻到最后一页返回 `nextCursor=null`，UI 的「加载更早」按 `runCursor !== null` 消失（代码核对，未逐页点到末尾）。

仍无法在本机实测：真机软键盘遮挡、真实多点触控、Safari/Firefox、浏览器文件选择器上传（自动化工具没有 setInputFiles）。409 并发冲突只核对了代码路径与 409 映射，未构造双写。

## 慢响应与残留清理（本轮收尾）

- **慢响应**：桩加 `UXSLOW`（brief 含该串时把应答压后 9 秒）。实测 Run 在飞行中时卡片显示「正在执行…」并给出「取消/中止」，9 秒后该步完成（卡片记 9.0 s），界面全程可操作、没有被锁住，也没误判超时。
- **验收残留清理**：删掉本轮与前几轮建的 7 个临时工作流（待拍板走查、新手走查、模板验收、模板验收 2、验收空白图、验收空白图 2、探针 1），`DELETE /api/workflows/:id` 只删工作流本体，其 24 条 Run 需另行删除（已删）。库内仍留 154 条指向已删 Run 的 artifacts 行，未动。

## 复审后又修的两条（21:30）

1. **「恢复 AI 原图」后卡片显示 not found**：两个原因叠在一起。其一，恢复后客户端拿闭包里的旧 artifactId 去拉预览，拉的是刚被删掉的手动版本，接口 404；其二，失败被记进 `previewErrors` 后再不清除，而卡片在「有错误记录」时直接跳过预览加载，于是错误永久粘住，只有重新选 Run 才恢复。修法：`useRunView.refresh()` 改成返回 Promise 并带 fetch 代次（在途请求的响应不算数），恢复/替换先等新视图再按它指的名字拉预览；写入与成功加载时都清掉旧错误。
2. **检查器/技能抽屉焦点**：打开时把焦点移进面板、关闭时还给打开前的元素。实测点开「Write the note」后焦点落在「步骤名称」输入框，按一次 Tab 落到面板内的关闭按钮，不再跑到顶栏。

## 上传类型绑定（21:40）

上传目标此前只签 `key/expires/maxBytes`，PUT 的 `content-type` 从不校验，声明的类型只是回显到响应头：声明 `text/plain` 的目标可以塞进图片字节，仍然 200。现在 mime 一起进 HMAC，PUT 时比对（忽略 `charset` 等参数），不符返回 415，改 `mime` 参数即签名失效返回 403。

判据记在这里而不是代码注释里：**上传 URL 的签名必须覆盖它授权的全部维度**——漏掉任何一个，那个维度就退化成客户端的自我声明。同类维度还有大小（已签）与过期（已签）。

## Issue #35 验收夹具与剧本（建流进度 1B/2B）

6 份定稿设计 HTML 逐字节落盘于 `docs/design/<screenId>.html`，配套明暗双主题 flow 剧本。完整对照见 `.ux-audit/build-progress-map.md`（screenId ↔ 场景 ↔ 明暗 ↔ 组件 ↔ 剧本）。

| 场景 | 剧本（浅 / 深） | 覆盖 |
| --- | --- | --- |
| 场景 1 · 建流初期居中进度卡（首轮通过） | `flows/issue35-build-progress-scene1-light.json` / `-scene1-dark.json` | 顶栏「新建工作流 · 生成中」、需求摘要、离开页面不中断、已读取可用能力、AI 构思起草、AI 思考摘要、停止生成；首轮通过后「工作流已生成并就绪 / 首次校验通过」摘要轻浮条（微态①） |
| 场景 2 · 画布虚线草图预览 + 第 2 轮自动修复 → 折叠胶囊 | `flows/issue35-build-progress-scene2-light.json` / `-scene2-dark.json` | 草稿预览顶栏轻提示、自动修复中、结构校验与自动修复、查看思考与轮次详情、停止生成；点「折叠为迷你胶囊」后胶囊阶段短文案与独立停止仍在（微态②） |
| 场景 3/4/6/7 · 连续 3 轮软暂停保留现场恢复态 + 顶栏 2B 续看徽章 | `flows/issue35-build-progress-scene3-light.json` / `-scene3-dark.json` | 顶栏「后台建流 · 1 个任务待恢复」徽章、「未通过最终校验 · 仅草稿预览」横条、恢复卡「自动修复已暂停」、微调需求输入、三级行动组、展开 3 轮修复记录 |

每套剧本自设 1280×800 与 1440×900 两档 viewport、明暗各一套（暗色套先点「切换到暗色」）、`assert` 只用 `expect.text` 与 `probe:['overlap']`，不断言随数据变化的计数。

前置：`pixi run dev-local`，三处 Base URL 指向 `.ux-audit/mock-provider.mjs`；scene1 需 mock 流式回放短推理后返回通过首轮校验的草案，scene2 需 mock 首轮注入类型冲突进入第 2 轮修复，scene3 需库中恰有 1 个 `paused_max_rounds` 建流任务（真实推进或后续 WP-A/C 夹具 seed）。这些剧本依赖 WP-A/B/C/D 的建流后端与前端，落地后由 `bot:UX 审计师` 动态验收执行。

静态自检（无需起栈）：

```
node .ux-audit/design-assets-check.mjs   # 6 份 HTML 存在 + 逐字节一致 + 待办弱化 WCAG AA token/对比度
```

WCAG 待办弱化：浅色场景 2 用语义 Token `#5b6175`、深色用 `#94a3b8`，无低透明度叠加；浅色场景 1 居中卡的待办步仍用 `text-on-surface-variant/75`（约 4.64:1，仍 ≥ AA 4.5:1），因设计逐字节冻结未擅改，校验脚本以 advisory 报告给 owner 裁定。

## 模型与外观 · 拉取模型反馈回归（S 级快修）

| 剧本 | 覆盖 | 前置 |
| --- | --- | --- |
| `flows/model-pull-feedback.json` | 渠道行「拉取模型」点击立即 disabled +「拉取中…」、弹窗立即出现「正在从渠道拉取模型列表…」、延迟渠道返回模型列表；失败渠道展示中文网络错误、弹窗「重试」期间进入加载态并禁用、再次失败后仍展示中文错误；不导入模型，可重复运行 | 隔离环境预置「UX 延迟 Mock 渠道」（本地 `http://127.0.0.1:4601/v1`，`/v1/models` 延迟约 1.2s 返回 `ux-delayed-chat` / `ux-delayed-image`）与「UX 失败渠道」（本地 `http://127.0.0.1:4598/v1`，约 1.2s 后断开连接）；模型库为空 |
