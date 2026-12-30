# Issue #35 建流进度 6 屏 · screenId ↔ 场景 ↔ 明暗 ↔ 组件 ↔ 剧本 对照

给 UX 审计师把定稿 `docs/design/<screenId>.html` 与明暗双主题 `.ux-audit/flows/` 剧本对上号。
6 份 HTML 逐字节原样落盘（SHA-256 见 `design-assets-check.mjs`），不得改写；前端照它还原。

| # | screenId（`docs/design/<id>.html`） | 场景 | 主题 | 关键组件（技术方案 §3） | 对应剧本 | 主要断言 |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | `60122491f1f642298cb980bfa42fb25c` | 场景 1 · 建流初期居中进度卡（首轮通过） | 浅 | `BuildProgressCard`、`BuildStageTimeline`、`ThinkingStream`、`BuildCompletionToast`（微态①） | `flows/issue35-build-progress-scene1-light.json` | 新建工作流 · 生成中 / 需求摘要 / 离开页面不中断 / 已读取可用能力 / AI 正在构思并起草工作流 / AI 思考摘要 / 停止生成 / 工作流已生成并就绪 / 首次校验通过 |
| 2 | `c4a32e8985644bbaa59eeda0254f79aa` | 场景 1 · 同 1 | 深 | 同上 | `flows/issue35-build-progress-scene1-dark.json` | 同上（深色） |
| 3 | `08b251ecb51948e2b2e8ce133c1a811a` | 场景 2 · 画布虚线草图预览 + 第 2 轮自动修复 → 折叠胶囊 | 浅 | `DraftGraphOverlay`、`BuildProgressDock`、`BuildMiniCapsule`（微态②） | `flows/issue35-build-progress-scene2-light.json` | 草稿预览 · 校验与自动修复中（通过后自动定型） / 自动修复中 / 结构校验与自动修复 / 查看思考与轮次详情 / 停止生成 / 折叠后胶囊阶段短文案仍在 |
| 4 | `049d9995da014c65826ef5ca28a98567` | 场景 2 · 同 3 | 深 | 同上 | `flows/issue35-build-progress-scene2-dark.json` | 同上（深色） |
| 5 | `ee8a5649b4ec4162a3bf7072867bb634` | 场景 3/4/6/7 · 连续 3 轮软暂停保留现场恢复态 + 顶栏 2B 续看徽章 | 浅 | `BuildRecoveryCard`、`BuildResumeBadge`、`DraftGraphOverlay` | `flows/issue35-build-progress-scene3-light.json` | 后台建流 · 1 个任务待恢复 / 未通过最终校验 · 仅草稿预览 / 自动修复已暂停 / 微调需求（可选） / 三级行动组 / 展开 3 轮修复记录 |
| 6 | `bb33b8fdb42f49b28162f93c9fd53286` | 场景 3/4/6/7 · 同 5 | 深 | 同上 | `flows/issue35-build-progress-scene3-dark.json` | 同上（深色） |

> 注：任务书里「场景3折叠胶囊」指 Issue 正文 Key Scenarios 的场景 3（折叠浮窗审视大画布），属**设计屏 2** 的子态，由 scene2 两套剧本覆盖；「场景3软暂停/停止恢复态 + 顶栏 2B 徽章」是设计屏 3，由 scene3 两套剧本覆盖。

## 两项微态与 WCAG 待办弱化

- **微态① 生成完成摘要轻浮条**：scene1 剧本在首轮通过后断言「工作流已生成并就绪 / 首次校验通过」（`BuildCompletionToast`，6s 自动淡出、悬停暂停）。
- **微态② 折叠态迷你进度胶囊**：scene2 剧本点「折叠为迷你胶囊」后断言阶段短文案「自动修复中」与独立「停止生成」仍在、overlap 探针为零（`BuildMiniCapsule`）。
- **待办弱化文字 WCAG AA**：定稿浅色场景 2 用语义 Token `#5b6175`、深色用 `#94a3b8`，无低透明度叠加。`node .ux-audit/design-assets-check.mjs` 断言落盘存在性、逐字节一致与两处待办弱化对比度 ≥ 4.5:1。

## 运行前置（两处与后端能力相关）

1. `pixi run dev-local` 起本地免 Docker 栈（内嵌 PGlite，数据目录 `.secondloop/dev/pglite`），打开 <http://127.0.0.1:5174>；Agent / 快速文本 / 生图三处 Base URL 指向 `.ux-audit/mock-provider.mjs`（不花真实额度）。
2. **scene1**：mock 建流模式在提交的一句话建流上流式回放短推理后返回一份可通过首轮校验的草案（WP-A 落地后 mock 的 `/api/build-jobs` 流式分支）。
3. **scene2**：mock 在首轮草案注入一处类型/字段冲突，使校验失败进入第 2 轮自动修复（WP-B 软暂停/修复状态机落地后）。
4. **scene3**：库中恰有 1 个 `paused_max_rounds`（连续 3 轮失败软暂停）的建流任务——由建流后端真实推进到该态，或后续 WP-A/C 的建流夹具 seed。顶栏「后台建流 · 1 个任务待恢复」徽章为本屏入口。
5. 剧本按仓库规范：每套自设 `viewport`（1280×800 与 1440×900），明暗各一套（暗色套先点 `切换到暗色`），`assert` 只用 `expect.text` 与 `probe:['overlap']`，不断言随数据变化的计数。

## 自检

```
node .ux-audit/design-assets-check.mjs   # 6 份 HTML 存在 + 逐字节一致 + WCAG AA token/对比度
```
