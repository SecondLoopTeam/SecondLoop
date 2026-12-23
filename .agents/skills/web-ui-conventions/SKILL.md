---
name: web-ui-conventions
description: SecondLoop 前端的表单/抽屉/弹窗统一规范——当你要新建、改造或评审 web-ui 里的编辑表单、配置面板、详情抽屉或模态弹窗时先读它，避免自造居中表单弹窗、漏掉焦点陷阱/全局 Esc 栈，或把暗色破坏性文字做成对比度不达标。
---

# Web UI 表单与弹窗规范

## 表单面板一律用右侧全高抽屉

任何「新建 / 编辑 / 配置 / 详情」表单面板，都用 `apps/web-ui/src/shell/SideFormDrawer.tsx`（右侧全高滑出抽屉），不要另造居中的模态表单弹窗。现成参照：`model-center/ModelDrawer.tsx`、`model-center/ProviderDrawer.tsx`。

为什么：抽屉基座把宽度（`w-[460px]`，小屏 `max-w-full`）、遮罩（`bg-text-primary/25 backdrop-blur-[1px]`）、顶栏、独立滚动内容区、吸底操作栏（`h-14 shrink-0`：左下危险操作槽 + 右下「取消 / 保存」）以及明暗配色一次性定义好。模型抽屉和供应商抽屉都骑在同一个基座上，才不会一处改了宽高、另一处忘了改而漂移；也因此键盘行为（焦点陷阱、Esc）只维护一份。

用基座时传这些 props 就够，不要自己再写遮罩、`role="dialog"`、顶栏关闭按钮或底栏按钮：
- `title` + `titleId`：标题，以及 `aria-labelledby` 指到的标题 id。
- `badgeLabel`：标题旁的胶囊徽标，如「供应商渠道」「语言模型」。
- `onClose`。
- `primaryLabel` / `onPrimary` / `primaryBusy` / `primaryDisabled`：保存主按钮；`primaryBusy` 时自动显示「保存中…」并禁用。
- `footerLeft`：编辑态的破坏性操作（如「删除渠道」）；省略则右下按钮组自然靠右。
- 表单主体放进 `children`，由基座提供滚动容器和纵向间距。

## 居中模态只留给「确认 / 阻断 / 轻量单步选择」

只有这几类用居中模态弹窗（`ConfirmDialog`、`ModelGuardDialog` 的 `DisableGuardDialog` / `DeleteBlockedDialog`、运行前体检拦截、`ProbeImportModal` 拉取导入）：
- 二次确认：删除确认、停用确认。
- 阻断拦截：引用/409 护栏、运行前体检。
- 轻量单步选择确认：拉取模型后勾选导入。

判断口径：要让操作者在表单里逐字段录入并保存到后端 → 抽屉；只是让操作者对「已经确定要发生的动作」回答继续/如何处理 → 居中模态。

## 关键红线（会被键盘与无障碍测试抓住）

- 焦点陷阱：抽屉/模态必须接 `useModalFocusTrap`，否则 Tab 会跑到背后页面上。`SideFormDrawer` 已内置。
- 全局 LIFO Esc 栈：用 `modal-escape-scope.ts` 的 `pushEscapeScope` / `isTopEscapeScope` 注册，只让最内层响应 Escape；否则叠起来的弹窗会被一次 Escape 整摞关掉。`SideFormDrawer` 已内置。
- 暗色破坏性文字对比度 ≥ 4.5:1：破坏性或错误小字用 `text-danger-ink`。暗色 `--sl-danger-ink: #fca5a5` 在 `--sl-surface #111827` 上实测 9.35:1，浅色 `#991b1b` 在白底 8.31:1，都过 AA。不要用 `text-danger` 顶替破坏性小字。

## 复用的既有逻辑（不要另起一套）

- 渠道连通测试：走 `ModelCenterPanel.testProvider` → `probe({ scope: 'provider', providerId })`；抽屉通过 `onTest` / `testState` 接收即可。
- 删除渠道的引用保护与 409 拦截：走 `ModelCenterPanel.requestDeleteProvider` → `ConfirmDialog` / `DeleteBlockedDialog` / `blockedFromError`；抽屉只通过 `onDelete` 回调触发，绝不自行调 `deleteProvider` 绕过护栏。

## 落地方式与评审

改完跑 `apps/web-ui` 全量测试 + `typecheck` + `build`。抽屉基座行为由 `SideFormDrawer.test.tsx` 覆盖（Esc LIFO、焦点、底栏）；具体抽屉另建单测（如 `ProviderDrawer.test.tsx`），端到端路径在 `model-center.test.tsx`。
