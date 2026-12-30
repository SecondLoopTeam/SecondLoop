import type { MigrationChannelScope } from '@secondloop/core';

/**
 * Operator/assistant-facing guide for the loopback migration channel (Issue #204).
 *
 * The guide is generated from the exact bound loopback port and never contains the live bearer
 * token (it uses the `<MIGRATION_TOKEN>` placeholder). It documents the closed endpoint surface,
 * structured error codes, the bipartite graph / JS-only script contract, the blind environment
 * variable strategy, and shell examples for macOS zsh and Windows PowerShell 5.1.
 */

export interface MigrationGuideOptions {
  port: number;
  scope: MigrationChannelScope;
  /** Defaults to `http://127.0.0.1:<port>`; never pass localhost/0.0.0.0 here. */
  baseUrl?: string;
}

export interface MigrationGuideEndpoints {
  method: string;
  path: string;
  purpose: string;
}

export const MIGRATION_ENDPOINTS: readonly MigrationGuideEndpoints[] = [
  { method: 'GET', path: '/api/migration/guide', purpose: '获取本迁移通道使用说明（即本文档）' },
  { method: 'GET', path: '/api/migration/models', purpose: '列出可用模型与默认模型（只读元数据）' },
  { method: 'GET', path: '/api/migration/skills', purpose: '列出已安装技能摘要' },
  { method: 'GET', path: '/api/migration/skills/:skillId', purpose: '读取单个技能说明与脚本清单' },
  { method: 'GET', path: '/api/migration/environment-variables', purpose: '列出环境变量元数据（不含 plainValue）' },
  { method: 'GET', path: '/api/migration/browser/accounts', purpose: '列出浏览器账号元数据（无登录态/凭据）' },
  { method: 'GET', path: '/api/migration/mcp/servers', purpose: '列出 MCP 服务器摘要' },
  { method: 'GET', path: '/api/migration/mcp/servers/:id/tools', purpose: '列出某 MCP 服务器的工具摘要' },
  { method: 'GET', path: '/api/migration/workflows', purpose: '列出作用域内的迁移工作流' },
  { method: 'GET', path: '/api/migration/workbench?graphId=', purpose: '读取工作流草稿（受作用域约束）' },
  { method: 'POST', path: '/api/migration/workflows', purpose: '新建工作流（自动加入 create_only 作用域）' },
  { method: 'POST', path: '/api/migration/workflows/import', purpose: '导入 formatVersion 2 工作流（支持 dryRun 与完整静态门禁）' },
  { method: 'POST', path: '/api/migration/workbench/mutations', purpose: '修改草稿（baseRevision CAS、dryRun、作用域约束）' },
  { method: 'POST', path: '/api/migration/secrets/import-file', purpose: '从本机 .env/JSON 文件盲导入敏感变量（零明文返回）' },
  { method: 'POST', path: '/api/migration/secrets/import-value', purpose: '盲导入单个敏感变量（零明文返回）' },
  { method: 'POST', path: '/api/migration/secrets/placeholders', purpose: '为缺失变量登记 pending 占位符（不填明文）' },
  { method: 'POST', path: '/api/migration/runs', purpose: '发起试跑（校验作用域、缺失环境变量、模型/MCP/账号预检与熔断）' },
  { method: 'GET', path: '/api/migration/runs/:runId', purpose: '读取运行态、步骤进度、脱敏 Trace、产物摘要、未决断点与 baseRunId 追踪链' },
  { method: 'POST', path: '/api/migration/runs/:runId/abort', purpose: '中止一个作用域内的运行（含子 Run）' },
];

export const MIGRATION_ERROR_CODES: readonly { code: string; http: number; meaning: string }[] = [
  { code: 'unauthorized', http: 401, meaning: '缺少或错误的 Authorization: Bearer；?token= 查询参数永远不接受' },
  { code: 'forbidden_host', http: 403, meaning: 'Host 不是精确的 127.0.0.1:<port>' },
  { code: 'forbidden_origin', http: 403, meaning: 'Origin 不是同源（http://127.0.0.1:<port>）' },
  { code: 'unsupported_media_type', http: 415, meaning: '写请求必须使用 application/json' },
  { code: 'invalid_json', http: 400, meaning: 'JSON 语法错误或包含 UTF-8 BOM' },
  { code: 'invalid_request', http: 400, meaning: '请求字段缺失或类型错误' },
  { code: 'scope_forbidden', http: 403, meaning: 'graphId/runId 超出本次通道作用域' },
  { code: 'not_found', http: 404, meaning: '资源不存在或接口不存在' },
  { code: 'secret_already_filled', http: 409, meaning: '目标敏感变量已填写，默认拒绝覆盖' },
  { code: 'expected_version_required', http: 400, meaning: '显式覆盖必须提供 expectedVersion' },
  { code: 'version_conflict', http: 409, meaning: 'baseRevision / expectedVersion 不匹配' },
  { code: 'kind_conflict', http: 409, meaning: '目标环境变量已存在且不是敏感类型' },
  { code: 'invalid_key', http: 400, meaning: '变量名不合法' },
  { code: 'invalid_value', http: 400, meaning: '变量值不合法（空值/非字符串等）' },
  { code: 'invalid_format', http: 400, meaning: '.env/JSON 文件格式不合法（错误不含原文）' },
  { code: 'value_too_large', http: 413, meaning: '单个值超过 32 KiB' },
  { code: 'null_byte', http: 400, meaning: '值包含 NUL 字节' },
  { code: 'file_too_large', http: 413, meaning: '文件超过 1 MiB' },
  { code: 'symlink_forbidden', http: 400, meaning: '拒绝符号链接' },
  { code: 'not_regular_file', http: 400, meaning: '仅允许普通文件' },
  { code: 'path_forbidden', http: 403, meaning: '路径命中高敏感黑名单' },
  { code: 'missing_env_bindings', http: 409, meaning: '试跑前缺少必需环境变量，返回结构化 gaps' },
  { code: 'trial_circuit_open', http: 429, meaning: '试跑熔断或并发超限，需修复后重置熔断' },
  { code: 'model_not_ready', http: 409, meaning: '模型或默认模型未就绪' },
  { code: 'mcp_not_ready', http: 409, meaning: 'MCP 服务器/工具预检未通过' },
  { code: 'mcp_preflight_failed', http: 503, meaning: '无法读取或检查 MCP 状态，可安全重试（未启动运行、未占用试跑名额）' },
  { code: 'account_not_ready', http: 409, meaning: '浏览器账号预检失败' },
  { code: 'channel_closed', http: 401, meaning: '通道已关闭或已重启，旧令牌/在途请求被拒绝' },
];

export function buildMigrationGuide(options: MigrationGuideOptions): string {
  const baseUrl = options.baseUrl ?? `http://127.0.0.1:${String(options.port)}`;
  const scopeText =
    options.scope.mode === 'locked_workflow'
      ? `locked_workflow（锁定 graphId: \`${options.scope.graphId}\`，外加本通道新建的 graphId）`
      : 'create_only（仅本通道通过 POST /api/migration/workflows 或 /workflows/import 新建的 graphId）';

  return `# SecondLoop 本机迁移通道使用说明

本机地址（唯一允许的 Host 与 Origin）：\`${baseUrl}\`
端口：\`${options.port}\`（仅监听 127.0.0.1，不接受 localhost 或 0.0.0.0 别名）
当前作用域：${scopeText}

## 认证与网络边界

- 只接受请求头 \`Authorization: Bearer <MIGRATION_TOKEN>\`。
- \`?token=\` 查询参数永远返回 401 unauthorized；不要把 token 放进 URL、日志或工作流脚本。
- token 由本机 CSPRNG 生成，仅保存在内存、关闭通道即吊销；重启或关闭后旧 token 一律 401。
- 请求 \`Host\` 必须精确等于 \`127.0.0.1:${String(options.port)}\`，否则 403 forbidden_host。
- 若携带 \`Origin\`，必须精确等于 \`${baseUrl}\`，否则 403 forbidden_origin。
- 所有 POST 写请求必须带 \`Content-Type: application/json\`，否则 415 unsupported_media_type。
- JSON 请求体必须是无 BOM 的 UTF-8；检测到 BOM 或语法错误会返回 400 invalid_json 并带中文修复提示。
- 凭据材料永不回显：环境变量列表只返回元数据，敏感导入响应只返回 \`{ targetKey, kind: "secret", status: "ready", filled: true }\`，并带 \`Cache-Control: no-store\`。
- 本接口不支持删除、公开技能写入、模型/MCP/代理配置写入、登录态读取或任何明文密钥揭示接口。

## 作用域隔离

- \`create_only\`：仅可访问、修改、试跑本通道新建的 graphId。
- \`locked_workflow\`：仅可访问启动时指定的 graphId 以及本通道新建的 graphId。
- 任何越界 graphId/runId 一律返回 \`403 scope_forbidden\`。

## 接口清单（均位于 ${baseUrl}）

${MIGRATION_ENDPOINTS.map((endpoint) => `- \`${endpoint.method} ${endpoint.path}\` — ${endpoint.purpose}`).join('\n')}

## 工作流图与脚本规则

- 工作流是二分图：\`step\` 节点与 \`artifact\` 节点交替连接；使用 \`step_to_artifact\` / \`artifact_to_step\` 边，数据边 \`kind: "data"\`。
- 每个产物节点声明 \`slot\`、\`label\`、\`required\`、\`dataType: { media, cardinality }\`；步骤的输入/输出必须与产物节点一致。
- 脚本只允许 JavaScript（\`.mjs\` 模块）；禁止 \`.sh\`、Python 或其他可执行脚本，禁止在脚本里硬编码任何凭据、token 或 API Key。
- 静态门禁限制单个脚本 ≤ 128 KiB、总脚本 ≤ 512 KiB，并拒绝语法错误与敏感字面量。
- 修改草稿必须携带当前 \`baseRevision\`；冲突返回 409 version_conflict，先重新读取 \`GET /api/migration/workbench?graphId=\` 再重试。
- 导入工作流使用 formatVersion 2 的凭据无关导出格式，可传 \`dryRun: true\` 预先验证。

## 请求 Schema（所有请求体均为 UTF-8 无 BOM JSON 对象）

### 新建 / 导入工作流

\`POST /api/migration/workflows\` 请求：

\`\`\`json
{ "name": "迁移工作流" }
\`\`\`

成功返回 \`201 { "graphId": "<uuid>", "name": "...", "title": "...", "workflow": {...} }\`；该 graphId 立即加入当前通道作用域。

\`POST /api/migration/workflows/import\` 请求（\`export\` 为 formatVersion 2 凭据无关导出文档；也兼容 formatVersion 1）：

\`\`\`json
{
  "export": {
    "formatVersion": 2,
    "exportedAt": "2026-01-01T00:00:00.000Z",
    "name": "迁移工作流",
    "graph": {
      "graphId": "source-graph",
      "version": 1,
      "nodes": [
        { "id": "brief", "nodeType": "artifact", "label": "简报", "dataType": { "media": "markdown", "cardinality": "single" } },
        { "id": "write", "nodeType": "step", "label": "写文案", "kind": "light", "executionTier": "fast", "lightSpec": { "mode": "inline_prompt", "prompt": "写一段文案" }, "inputs": [], "outputs": [], "config": {} }
      ],
      "edges": [
        { "id": "e1", "source": "brief", "target": "write", "direction": "artifact_to_step", "slot": "brief", "kind": "data" }
      ],
      "blackboardSchemaVersion": 1
    },
    "blackboard": { "version": 2, "entries": {}, "assetUris": {}, "params": [], "secretRefs": {}, "assets": [] },
    "modelRequirements": {
      "write": { "llm": { "kind": "llm", "modelKey": "gpt-4.1", "displayName": "GPT-4.1", "capabilities": { "vision": false } } }
    }
  },
  "remap": { "gpt-4.1": "本地已启用模型 key" },
  "dryRun": false
}
\`\`\`

- \`export\` 内不得含 \`apiKey\`、\`baseUrl\`、Authorization 等凭据或端点字段；\`modelRequirements\` 只声明需求，导入时按 \`kind + modelKey\` 匹配，未匹配可用 \`remap\` 指定，否则返回 \`422 workflow_model_unmapped\` 与 \`unmapped\`。
- \`dryRun: true\` 只返回 \`200 { "graphId": "...", "name": "...", "matched": [...], "unmapped": [...], "diagnostics": [...] }\`，不落库也不加入作用域。

### 读取与修改草稿

\`GET /api/migration/workbench?graphId=<graphId>\` 返回 \`{ "graphId", "graph", "blackboard", "positions", "revision", "canUndo", "canRedo" }\`；修改必须携带当前 \`revision\` 作为 \`baseRevision\`。

\`POST /api/migration/workbench/mutations\` 请求：

\`\`\`json
{
  "graphId": "<graphId>",
  "baseRevision": 1,
  "dryRun": false,
  "label": "可选变更说明",
  "changeSummary": "可选摘要",
  "mutations": [
    { "kind": "updateStep", "nodeId": "write", "patch": { "label": "写文案 v2" } },
    { "kind": "setSourceInput", "nodeId": "brief", "value": "新的主题" }
  ],
  "scriptsPatches": []
}
\`\`\`

- \`mutations\` 必须是 \`GraphMutation[]\`：常用 \`addArtifact\` / \`addStep\` / \`updateStep\` / \`removeNode\` / \`connect\` / \`disconnect\` / \`setApproval\` / \`setSourceInput\` / \`setBlackboard\`；\`updateStep\` 的 \`patch\` 可含 \`label\`、\`lightPrompt\`、\`config\`、\`models\`、\`mcp\`、\`mcpServers\` 等。
- \`scriptsPatches\` 必须是数组 \`ScriptsPatch[]\`（不是以节点 ID 为键的对象），每项为 \`{ "nodeId": "<步骤ID>", "upsert"?: { "<脚本文件名.mjs>": "<内容>" }, "delete"?: ["<旧脚本.mjs>"] }\`；只允许 \`.mjs\` JavaScript；目标节点必须已有 variant，或同一批使用 \`forkSkillVariant\`（或 \`updateStep.patch.variant\`）写入 variant，静态门禁失败返回 \`400 script_gate_failed\`。脚本补丁数组示例：

\`\`\`json
{
  "graphId": "<graphId>",
  "baseRevision": 1,
  "dryRun": false,
  "mutations": [
    { "kind": "forkSkillVariant", "nodeId": "write", "skillMarkdown": "## 步骤\\n写一段文案" }
  ],
  "scriptsPatches": [
    {
      "nodeId": "write",
      "upsert": { "script.mjs": "export default async function main(ctx) { return ctx.input; }" },
      "delete": ["legacy.mjs"]
    }
  ]
}
\`\`\`

- 成功返回 \`{ "revision": <新版本>, "graph", "blackboard", "diagnostics", ... }\`；\`baseRevision\` 不匹配返回 \`409 { "code": "version_conflict", "currentRevision": <当前版本> }\`，先重新读取草稿再重试。

### 盲导环境变量

\`POST /api/migration/secrets/import-file\` 请求：\`{ "filePath": "/abs/path/.env", "mapping": { "源键": "目标键" }, "targetKey": "可选单键", "format": "env|json", "allowOverwrite": false, "expectedVersion": 1, "expectedVersions": { "KEY": 1 }, "graphId": "可选", "description": "可选" }\`。

\`POST /api/migration/secrets/import-value\` 请求：\`{ "targetKey": "FEISHU_APP_SECRET", "value": "<secret>", "allowOverwrite": false, "expectedVersion": 1, "graphId": "可选", "description": "可选" }\`；成功只返回 \`{ "targetKey", "kind": "secret", "status": "ready", "filled": true }\`（带 \`Cache-Control: no-store\`）。

\`POST /api/migration/secrets/placeholders\` 请求：\`{ "keys": ["FEISHU_APP_SECRET"], "kind": "secret|plain", "graphId": "可选" }\`；新建占位与新建密钥都强制 CAS \`expectedVersion: 0\`，并发创建冲突返回结构化 \`409\`（\`secret_already_filled\` 或 \`version_conflict\`），绝不覆盖已有值或把已填值降级为 \`pending\`。

### 试跑与运行视图

\`POST /api/migration/runs\` 请求：

\`\`\`json
{
  "graphId": "<graphId>",
  "accountSelections": { "browser-step-id": "site.example.com" },
  "modelOverrides": { "write": { "llmModelId": "<model-id>" } },
  "entryInputs": { "brief": { "value": "新的主题" } },
  "startNodeIds": ["write"],
  "fromNodeId": "write",
  "trialScope": { "kind": "sample" },
  "frozenLists": { "items": "item-1,item-2" }
}
\`\`\`

- 仅 \`graphId\` 必填；\`accountSelections\` 为 \`{ 步骤ID: profileKey }\`；\`modelOverrides\` 为 \`{ 步骤ID: { llmModelId?, imageModelId? } }\`；\`entryInputs\` 为 \`{ 入口产物节点ID: SourceInput }\`。
- 成功返回 \`201 { "runId": "<uuid>", "status": "queued" }\`；缺失环境变量返回 \`409 missing_env_bindings\`（含 \`gaps\`）；模型未就绪 \`409 model_not_ready\`；MCP 缺失/禁用等 \`409 mcp_not_ready\`；MCP 状态读取失败返回可重试 \`503 mcp_preflight_failed\`（不创建运行、不占名额）；熔断或并发上限返回 \`429 trial_circuit_open\`。
- \`GET /api/migration/runs/:runId\` 返回：\`{ "runId", "graphId", "status", "storedStatus", "nodes": [...], "steps": [...], "artifacts": [...], "pendingCheckpoints": [...], "trace": [...], "chain": { "rootRunId", "latestRunId", "chainRunIds" } }\`（错误/日志/Trace/产物摘要均已脱敏，不含 storageUri 明文）。
- \`POST /api/migration/runs/:runId/abort\` 请求体 \`{}\`，返回 \`{ "runId", "ok": true, "status": "aborted" }\`；关闭通道会中止所有在途根 Run 及其沿 \`baseRunId\` 产生的全部子 Run（即使从未轮询过运行视图）。

## 环境变量与盲导入策略

1. 先用 \`GET /api/migration/environment-variables\` 查看变量元数据（\`key\`、\`kind\`、\`status\`、\`filled\`、\`referencedWorkflowCount\`）；接口永不返回 \`plainValue/value\`。
2. 试跑时若缺少必需变量，\`POST /api/migration/runs\` 返回 \`409 missing_env_bindings\` 与结构化 \`gaps\`（变量名、引用步骤、修复方式），不会启动运行。
3. 补齐方式（三选一，均不会回显明文）：
   - 登记占位：\`POST /api/migration/secrets/placeholders\`（body: \`{ "keys": ["FEISHU_APP_SECRET"] }\`），随后由操作者在桌面 UI 填写。
   - 文件盲导入：\`POST /api/migration/secrets/import-file\`（body: \`{ "filePath": "/abs/path/.env", "mapping": { "源键": "目标键" }, "targetKey": "可选单键覆盖" }\`）。支持 BOM/CRLF、\`export \` 前缀、单双引号、\`\\n\` 转义、多行引号值；单个文件 ≤ 1 MiB，单个值 ≤ 32 KiB 且不含 NUL；拒绝符号链接、非普通文件以及 SecondLoop 数据目录、\`.secondloop/\`、\`~/.ssh/\`、\`~/.aws/\`、\`/etc/\`、\`C:\\Windows\\System32\` 等高敏感路径。
   - 单值盲导入：\`POST /api/migration/secrets/import-value\`（body: \`{ "targetKey": "FEISHU_APP_SECRET", "value": "<secret>" }\`）。
4. 已填写（\`filled: true\`）的敏感变量默认拒绝覆盖，返回 \`409 secret_already_filled\`；只有显式传 \`allowOverwrite: true\` 且带匹配的 \`expectedVersion\` 才允许覆盖。
5. 不要把明文写入提示词、工作流脚本、事件、日志或临时文件；只通过上述盲导入接口传递。

## 错误码

${MIGRATION_ERROR_CODES.map((item) => `- \`${String(item.http)} ${item.code}\` — ${item.meaning}`).join('\n')}

## macOS / Linux zsh 示例（文件请求体，避免 shell 转义与 BOM）

\`\`\`zsh
export SECONDLOOP_MIGRATION_BASE='${baseUrl}'
export SECONDLOOP_MIGRATION_TOKEN='<MIGRATION_TOKEN>'

# 请求体放本地 UTF-8 无 BOM 文件 body.json：
# { "filePath": "/abs/path/.env" }
curl -sS -X POST "$SECONDLOOP_MIGRATION_BASE/api/migration/secrets/import-file" \\
  -H "Authorization: Bearer $SECONDLOOP_MIGRATION_TOKEN" \\
  -H 'Content-Type: application/json' \\
  --data-binary @body.json
\`\`\`

## Windows PowerShell 5.1 示例（BOM-free UTF-8）

PowerShell 5.1 的 \`Out-File -Encoding UTF8\` 会写入 BOM，\`Invoke-RestMethod\` 直接传字符串时默认编码也可能不是 UTF-8。推荐用 \`curl.exe\` 配合无 BOM 的 UTF-8 文件，或把内容编码为字节再发送：

\`\`\`powershell
$base = '${baseUrl}'
$token = '<MIGRATION_TOKEN>'

# 方式 1：Windows 自带 curl.exe（--data-binary 原样发送无 BOM 的 UTF-8 文件）
curl.exe -sS -X POST "$base/api/migration/secrets/import-file" \`
  -H "Authorization: Bearer $token" \`
  -H "Content-Type: application/json" \`
  --data-binary "@body.json"

# 方式 2：PowerShell 5.1 Invoke-RestMethod（显式 UTF-8 字节，避免 BOM/UTF-16）
$json = '{"filePath":"C:\\\\Users\\\\Operator\\\\secret.env"}'
$body = [System.Text.Encoding]::UTF8.GetBytes($json)
Invoke-RestMethod -Method Post -Uri "$base/api/migration/secrets/import-file" \`
  -Headers @{ Authorization = "Bearer $token" } \`
  -ContentType 'application/json; charset=utf-8' \`
  -Body $body
\`\`\`

## 无回显盲传递脚本：\`$ENV_VAR\` → POST /api/migration/secrets/import-value

以下脚本直接从环境变量读取明文并放进请求体，不落盘、不打印、不进入 shell 历史；不要开启 \`set -x\` 或 \`Set-PSDebug\`。把 \`<MIGRATION_TOKEN>\` 与 \`FEISHU_APP_SECRET\` 替换为实际值；zsh 明文来源变量使用 \`$ENV_VAR\`，PowerShell 5.1 必须使用合法的 \`$env:ENV_VAR\`。

macOS / Linux（zsh，使用 Node 内置 fetch，无需临时文件）：

\`\`\`zsh
export SECONDLOOP_MIGRATION_BASE='${baseUrl}'
export SECONDLOOP_MIGRATION_TOKEN='<MIGRATION_TOKEN>'
export TARGET_KEY='FEISHU_APP_SECRET'
# 直接把待迁移的明文环境变量名填在下面，脚本不会 echo 它：
export SECRET_VALUE="$ENV_VAR"

node --input-type=module -e '
  const response = await fetch(
    process.env.SECONDLOOP_MIGRATION_BASE + "/api/migration/secrets/import-value",
    {
      method: "POST",
      headers: {
        Authorization: "Bearer " + process.env.SECONDLOOP_MIGRATION_TOKEN,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        targetKey: process.env.TARGET_KEY,
        value: process.env.SECRET_VALUE,
      }),
    },
  );
  process.stdout.write(response.status + " " + (await response.text()) + "\\n");
'
unset SECRET_VALUE
\`\`\`

Windows PowerShell 5.1（\`$ENV_VAR\` 直接进入字节请求体，无 echo、无临时文件）：

\`\`\`powershell
$base = '${baseUrl}'
$token = '<MIGRATION_TOKEN>'
$targetKey = 'FEISHU_APP_SECRET'
# 直接把待迁移的明文环境变量名填在下面，不打印、不落盘：
$secret = $env:ENV_VAR

$payload = @{ targetKey = $targetKey; value = $secret } | ConvertTo-Json -Compress
$body = [System.Text.Encoding]::UTF8.GetBytes($payload)
Invoke-RestMethod -Method Post -Uri "$base/api/migration/secrets/import-value" \`
  -Headers @{ Authorization = "Bearer $token" } \`
  -ContentType 'application/json; charset=utf-8' \`
  -Body $body
Remove-Variable secret, payload, body
\`\`\`

## 端到端可执行闭环样例（查元数据 → 盲导密钥 → 预检/修改工作流 → 试跑 → 读报错/断点接续）

以下 zsh 样例假设已导出 \`SECONDLOOP_MIGRATION_BASE\`、\`SECONDLOOP_MIGRATION_TOKEN\` 和待盲导的明文环境变量（例如 \`FEISHU_APP_SECRET\` 的值已在 shell 环境变量 \`$ENV_VAR\` 中，且不要 \`set -x\`）。每一步都会校验 HTTP 状态码，非 2xx 立即 \`exit 1\`；只要响应缺少 \`graphId\` / \`revision\` / \`runId\` 也会立即退出，绝不会拿空 ID 继续循环：

\`\`\`zsh
set -euo pipefail
api="$SECONDLOOP_MIGRATION_BASE/api/migration"
auth="Authorization: Bearer $SECONDLOOP_MIGRATION_TOKEN"
json="Content-Type: application/json"

api_call() {
  local method="$1" route_path="$2" body="\${3:-}"
  local raw http_code payload
  if [ -n "$body" ]; then
    raw=$(curl -sS -w '\\n%{http_code}' -X "$method" "$api$route_path" -H "$auth" -H "$json" --data-binary @"$body")
  else
    raw=$(curl -sS -w '\\n%{http_code}' -X "$method" "$api$route_path" -H "$auth")
  fi
  http_code=$(printf '%s\\n' "$raw" | tail -n 1)
  payload=$(printf '%s\\n' "$raw" | sed '$d')
  if [[ "$http_code" != 2* ]]; then
    printf 'HTTP %s %s failed: %s\\n' "$http_code" "$route_path" "$payload" >&2
    exit 1
  fi
  printf '%s' "$payload"
}

json_field() {
  node --input-type=module -e '
    let input = "";
    for await (const chunk of process.stdin) input += chunk;
    const value = JSON.parse(input);
    let current = value;
    for (const key of process.argv[1].split(".")) current = current?.[key];
    if (current === undefined || current === null || current === "") {
      console.error("响应缺少字段 " + process.argv[1]);
      process.exit(1);
    }
    process.stdout.write(String(current));
  ' "$1"
}

require_nonempty() {
  if [ -z "$2" ]; then
    printf '响应缺少必需字段 %s\\n' "$1" >&2
    exit 1
  fi
}

# 1) 查元数据：环境变量（含 version 用于 CAS）、模型、账号、MCP、技能
api_call GET /environment-variables >/dev/null
api_call GET /models >/dev/null
api_call GET /browser/accounts >/dev/null
api_call GET /mcp/servers >/dev/null
api_call GET /skills >/dev/null

# 2) 盲导密钥：明文只从环境变量读取，不落盘、不 echo；非 2xx 立即退出
export SECRET_VALUE="$ENV_VAR"
TARGET_KEY='FEISHU_APP_SECRET' node --input-type=module -e '
  const response = await fetch(process.env.SECONDLOOP_MIGRATION_BASE + "/api/migration/secrets/import-value", {
    method: "POST",
    headers: { Authorization: "Bearer " + process.env.SECONDLOOP_MIGRATION_TOKEN, "Content-Type": "application/json" },
    body: JSON.stringify({ targetKey: process.env.TARGET_KEY, value: process.env.SECRET_VALUE }),
  });
  const body = await response.text();
  if (!response.ok) {
    console.error(response.status, body);
    process.exit(1);
  }
  console.log(response.status, body);
'
unset SECRET_VALUE

# 3) 新建工作流并从真实响应解析 graphId，再读取 revision
cat > workflow-body.json <<'JSON'
{ "name": "迁移闭环示例" }
JSON
workflow=$(api_call POST /workflows workflow-body.json)
graph_id=$(printf '%s' "$workflow" | json_field graphId)
require_nonempty graphId "$graph_id"
draft=$(api_call GET "/workbench?graphId=$graph_id")
revision=$(printf '%s' "$draft" | json_field revision)
require_nonempty revision "$revision"

# 4) 空图先创建节点再修改：dryRun 预检后去掉 dryRun 真正 apply（CAS 使用真实 revision）
cat > mutations.json <<JSON
{
  "graphId": "$graph_id",
  "baseRevision": $revision,
  "dryRun": true,
  "mutations": [
    { "kind": "addArtifact", "node": { "id": "brief", "nodeType": "artifact", "label": "简报", "dataType": { "media": "markdown", "cardinality": "single" } } },
    { "kind": "addStep", "node": { "id": "write", "nodeType": "step", "label": "写文案", "kind": "light", "executionTier": "fast", "lightSpec": { "mode": "inline_prompt", "prompt": "写一段文案" }, "inputs": [ { "slot": "brief", "label": "Brief", "required": true, "dataType": { "media": "markdown", "cardinality": "single" } } ], "outputs": [ { "slot": "out", "label": "Out", "required": true, "dataType": { "media": "markdown", "cardinality": "single" } } ] } },
    { "kind": "updateStep", "nodeId": "write", "patch": { "label": "写文案 v2" } },
    { "kind": "addArtifact", "node": { "id": "out", "nodeType": "artifact", "label": "结果", "dataType": { "media": "markdown", "cardinality": "single" } } },
    { "kind": "connect", "edge": { "source": "brief", "target": "write", "slot": "brief", "kind": "data" } },
    { "kind": "connect", "edge": { "source": "write", "target": "out", "slot": "out", "kind": "data" } }
  ],
  "scriptsPatches": []
}
JSON
api_call POST /workbench/mutations mutations.json >/dev/null
sed 's/"dryRun": true/"dryRun": false/' mutations.json > mutations-apply.json
applied=$(api_call POST /workbench/mutations mutations-apply.json)
revision=$(printf '%s' "$applied" | json_field revision)
require_nonempty revision "$revision"

# 5) 试跑：从响应解析 runId，空 ID 立即退出
cat > run-body.json <<JSON
{ "graphId": "$graph_id" }
JSON
run=$(api_call POST /runs run-body.json)
run_id=$(printf '%s' "$run" | json_field runId)
require_nonempty runId "$run_id"

# 6) 轮询统一运行视图：HTTP 错误立即退出；失败/中止打印结构化错误后非零退出
while :; do
  view=$(api_call GET "/runs/$run_id")
  run_state=$(printf '%s' "$view" | json_field status)
  printf 'runId=%s status=%s\\n' "$run_id" "$run_state"
  case "$run_state" in
    succeeded) break ;;
    failed|aborted)
      printf '试跑未成功（%s）：%s\\n' "$run_state" "$view" >&2
      exit 1 ;;
    *) ;;
  esac
  case "$view" in
    *'"pendingCheckpoints":[{'*)
      # 有浏览器登录/人工接管/停滞断点：在桌面 UI 处理后继续轮询；resume 子 Run 会沿
      # baseRunId 出现在 chain.chainRunIds 中，并被通道自动纳入关闭时中止集合。
      printf '等待人工断点处理：%s\\n' "$view"
      sleep 2 ;;
    *) sleep 2 ;;
  esac
done
\`\`\`

PowerShell 5.1 对应流程只需将变量改为 \`$base\` / \`$token\` 并用 \`[System.Text.Encoding]::UTF8.GetBytes(...)\` 构造请求体；\`$env:ENV_VAR\` 直接作为盲导来源，不要使用 \`Invoke-RestMethod\` 直接传中文字符串（可能引入 UTF-16/BOM）。所有错误响应都是结构化 JSON（\`code\` / \`message\` / \`error\` / \`detail\`），可据此自动区分 \`409 missing_env_bindings\`、\`409 model_not_ready\`、\`409 mcp_not_ready\`、\`503 mcp_preflight_failed\`、\`409 version_conflict\`、\`429 trial_circuit_open\`。

## 试跑与人工断点

- \`POST /api/migration/runs\` 成功返回 \`201 { "runId": "...", "status": "queued" }\`。
- 运行中遇到 \`browser_login\` / \`operator_takeover\` / \`stalled\` 等人工断点时，\`GET /api/migration/runs/:runId\` 的 \`pendingCheckpoints\` 会列出未决断点；操作者处理并 resume 后，新子 Run 会沿 \`baseRunId\` 出现在 \`chain\`（\`{ rootRunId, latestRunId, chainRunIds }\`）中，请继续轮询原 runId 或 latestRunId。
- 断点处理产生的子 Run 也会被通道跟踪；关闭通道时会连带中止全部在途 Run（含子 Run）。
- 试跑熔断：累计尝试上限 20 次、连续失败上限 5 次、并发上限 2 个；触发时返回 \`429 trial_circuit_open\` 与中文恢复提示，修复后由操作者在桌面 UI 重置熔断再继续。
- 运行响应的错误、日志与 Trace 均已脱敏；产物只返回摘要，不返回明文或未授权下载地址。
`;
}

export interface MigrationGuideResponse {
  baseUrl: string;
  port: number;
  scope: MigrationChannelScope;
  guide: string;
  markdown: string;
  text: string;
  endpoints: MigrationGuideEndpoints[];
  errorCodes: typeof MIGRATION_ERROR_CODES;
}

export function buildMigrationGuideResponse(options: MigrationGuideOptions): MigrationGuideResponse {
  const baseUrl = options.baseUrl ?? `http://127.0.0.1:${String(options.port)}`;
  const guide = buildMigrationGuide({ ...options, baseUrl });
  return {
    baseUrl,
    port: options.port,
    scope:
      options.scope.mode === 'locked_workflow'
        ? { mode: 'locked_workflow', graphId: options.scope.graphId }
        : { mode: 'create_only' },
    guide,
    markdown: guide,
    text: guide,
    endpoints: [...MIGRATION_ENDPOINTS],
    errorCodes: [...MIGRATION_ERROR_CODES],
  };
}
