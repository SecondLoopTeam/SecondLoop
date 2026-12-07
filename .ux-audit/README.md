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
| `flows/deliverables-drawer.json` | 交付物抽屉：`Note.json` + `Cover image.` 前缀（`.jpg`/`.png` 均可） | 绿（7/7） |
| `flows/focus-audit.json` | 焦点样式专项探针 | **红**：画布节点与连线的焦点环探针不认 |
| `flows/run-with-mock-provider.json` | 起一次完整 Run 到终态 | 需先接 mock，见下 |
| `flows/novice-blank-start.json` | 新手视角：空图直接点运行应被拦住 | 需换成当前库里的空白图 ID（剧本里的旧图已删除） |
| `flows/keyboard-modal-cycle.json` | 键盘：入口图的结构阻断弹窗、Tab 循环、Esc 关闭 | 指向当前库里的入口图 `59222746-ce8e-41b4-ae59-e067bfc21608`；图被清理时换一张只有入口节点的工作流，不要改断言 |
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

然后在工作台的 设置 → **Agent 模型 / 快速文本模型 / 生图渠道** 三处都把 Base URL 改成 `http://127.0.0.1:4599/v1`（API Key 随便填），再跑 `run-with-mock-provider.json`。**快速文本模型也要指过来**：标题、摘要等 `fast_text` 步骤不走 Agent 通道，漏改这一处会让它们仍然调用真实模型。

它替代不了什么：桩只会返回一段固定 JSON，**agentic 步骤（需要工具调用的那些）仍然会走真实模型**，所以 mock 运行只适合验证「链路能走完、交付物能落盘」，不适合验证生成质量；跑完记得把三处 Base URL 都改回去。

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
