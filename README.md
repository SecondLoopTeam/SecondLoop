# SecondLoop

SecondLoop 是面向 macOS（Apple Silicon / Intel）与 Windows（x64）的纯桌面端 AI 协作工作台——双击安装即用，**无需 Docker**。

## 文档导航

- [安装、备份与换机恢复](docs/desktop-install-and-backup.md)：支持平台、安装与未签名包提示、应用内更新、本地数据目录、一键备份与恢复。
- [Windows 真机验收清单](docs/windows-manual-qa.md)：在真实 Windows 10/11 机器上执行安装、IME、托盘、浏览器与备份恢复验收。
- [环境管理说明](docs/environment-management.md)：环境变量、网站账号登录态与运行前环境确认。
- [开发者协作说明](AGENTS.md)：本地开发、数据库迁移与 CI 约定。

## 本地开发速览

```sh
# 启动 SecondLoop 桌面端开发窗口：自动构建 skill-runner、控制平面、Web UI 与桌面壳；
# 控制平面使用动态回环端口，状态隔离在 .secondloop/dev/desktop/，不碰系统全局应用数据
pixi run dev-local

# 纯网页热更新模式：内嵌 PGlite、本地沙箱、本地浏览器运行时、控制平面 3099、Vite 5174
pixi run dev-web
# 打开 http://127.0.0.1:5174
```

`dev-web` 可用 `SECONDLOOP_DEV_API_PORT` / `SECONDLOOP_DEV_WEB_PORT` 覆盖端口；两种模式均无需 Docker，所有开发态数据都留在当前 checkout 的 `.secondloop/` 内。

打包入口（产物输出到 `apps/desktop/release/`）：

```sh
pnpm --filter @secondloop/desktop run dist:mac:arm64   # macOS Apple Silicon
pnpm --filter @secondloop/desktop run dist:mac:x64     # macOS Intel
pnpm --filter @secondloop/desktop run dist:win:x64     # Windows x64 NSIS 安装包
```

以上 `dist:*` 命令均会先执行 `dist:prepare`，按顺序构建 `@secondloop/core`、`@secondloop/db`、`@secondloop/skill-runner`、`@secondloop/web-ui`、`@secondloop/selfhost-server` 与桌面端自身，再暂存运行时资源并调用 `electron-builder`；在干净 checkout 上无需手动预先构建依赖。构建完成后可用 `pnpm --filter @secondloop/desktop run smoke:packaged` 对 `release/` 中的真实产物执行启动烟测。
