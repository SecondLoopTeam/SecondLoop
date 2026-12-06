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

## 剧本清单

| 文件 | 覆盖 | 现状 |
| --- | --- | --- |
| `flows/smoke-navigation.json` | 画布加载、设置弹窗开合、Esc 关闭 | 绿（9/9） |
| `flows/responsive-overlap-guard.json` | 桌面/平板/手机三档 overlap 探针 | 绿（6/6） |
| `flows/keyboard-only.json` | 纯键盘 Tab 走查 + Esc 关模态 | 绿（14/14） |
| `flows/deliverables-drawer.json` | 交付物抽屉与真实扩展名/MIME | 绿（7/7） |
| `flows/focus-audit.json` | 焦点样式专项探针 | **红**：画布节点与连线的焦点环探针不认 |
| `flows/run-with-mock-provider.json` | 起一次完整 Run 到终态 | 需先接 mock，见下 |
| `flows/novice-blank-start.json` | 新手视角：空图直接点运行应被拦住 | 绿（拦截图已实测） |
| `flows/keyboard-modal-cycle.json` | 键盘：阻断弹窗 Esc 关闭 | 待复验（凭据缺失时弹窗被设置框遮住） |
| `flows/mobile-composer.json` | 手机宽度：胶囊展开、输入、左滑平移画布 | 绿（8/8） |
| `flows/pending-approval-focus.json` | 待拍板徽标点击聚焦节点 | 跑不了：本地无活跃待拍板 Run（见下） |
| `flows/run-history-pagination.json` | 运行历史「加载更早」翻页 | 绿：追加在列表末尾，按钮与末行重叠已修 |
| `flows/run-failure-surface.json` | 失败节点红框与「重试」 | 需先把 Agent 通道指向死端口 |

`overflow` 没有放进回归剧本：画布是可拖拽的无限平面，探针会把它的内部滚动宽度当成「内容被裁切且无法滚动」，属于稳定误报。

## 不花真实额度地跑 Run

`mock-provider.mjs` 是一个 OpenAI 兼容桩，聊天与生图都即时返回固定内容：

```
node .ux-audit/mock-provider.mjs          # http://127.0.0.1:4599/v1
```

然后在工作台的 设置 → Agent 模型 / 生图渠道 里把 Base URL 改成 `http://127.0.0.1:4599/v1`（API Key 随便填），再跑 `run-with-mock-provider.json`。

它替代不了什么：桩只会返回一段固定 JSON，**agentic 步骤（需要工具调用的那些）仍然会走真实模型**，所以 mock 运行只适合验证「链路能走完、交付物能落盘」，不适合验证生成质量；跑完记得把 Base URL 改回去。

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

## 待拍板聚焦为什么还没跑通

`App.tsx` 的 `focusNextApproval` 会在点徽标时切到该 Run 并选中 `artifactNodeId`，机制在代码里是通的。但本地拿不到可点的目标：

1. 顶栏徽标按设计过滤掉已中止/失败的 Run，而运行列表仍给失败的 Run #111 标「1 处待拍板」——两处口径不一致，徽标被禁用。
2. 用 mock 桩重跑模板时两个步骤都命中产物缓存，`pendingApprovals` 恒为 0，也不会产生新的待审产物。

要跑通这条，需要一个 `requiresApproval: true` 的产物节点**成功**产出——检查点在
`interpreter.ts:327` 只在产物成功且该节点要求审校时才发。实测：笔记步骤用 mock 能成功
（13 ms，产物进缓存），但封面是 agentic 步骤，mock 给不出工具调用，步骤直接失败，于是
永远走不到检查点。本地要造出待拍板，必须有一条真实可用的模型通道。

## mock 桩必须会流式

工作台的对话请求带 `stream: true`。桩最初只回普通 JSON，被读成
「model returned an empty response (0 completion tokens)」；补上 SSE 分块后才算真正可用。

## 连点「运行」的实测对比

`ux_stress` 的 `rapid-click` 不是剧本动作，单独跑。修复前 10 次点击 → 35 个请求、7 条 Run（列表里一条「排队中」）；加了启动重入锁 + 1.5 秒冷却后，同样 10 次点击 → 6 个请求、只新增 1 条 Run。探针仍会报「多次提交」，因为它只数请求数、不看实际建了几条 Run，这条以 Run 计数为准。
