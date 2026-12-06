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
