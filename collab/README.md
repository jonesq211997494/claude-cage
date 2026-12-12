# Cage-Claude 项目组成员：完整协同版（VPS 沙箱 + 后台常驻挂载 + Web 管理面板）

已打通完整链路：AgentCollab 固定成员项目组 → Windows ACP 子进程 (`cage-acp.mjs`，自动拉起独立后台挂载守护进程 + 写锁冲突保护) → SSH 两阶段交接 (`ssh-transport.mjs`) → 远端 VPS 受控入口 (`/usr/local/libexec/claude-cage-collab --stdio-v1`) → `bwrap` 项目沙箱 + Claude Code `--restricted` → 项目组时间线（含思考流、读写/搜索/子代理卡片与 Token/费用用量）。

## 已完成并验证的全部组件

### 1. Windows 端（`claude-cage-ui/`）
- **独立后台挂载守护进程（`mount-daemon.mjs` + `mount-client.mjs`）**：
  - 独立于 Claude Cage 界面进程运行，托管 `127.0.0.1:18925` WebDAV 服务、SSH 反向隧道与 VPS `rclone mount`，并通过带随机令牌鉴权的 `127.0.0.1:18926` 控制接口提供状态/刷新/安全停止。
  - 当 `collab-projects.json` 非空或远端 Collab 运行中时，关闭 Claude Cage 窗口不会卸载挂载；即使 Cage 未打开，AgentCollab 调用 `cage-acp.mjs` 也会按需自动拉起后台挂载守护进程。
- **`win-webdav.mjs`**：逐段 `lstatSync` + `fs.realpathSync.native` 校验，拦截 NTFS 联接、符号链接、`..` 遍历与 ADS，并在 `PROPFIND` 中隐藏联接条目。测试：`test/win-webdav.test.mjs`。
- **`collab/acp-server.mjs` + `projection.mjs` + `identity.mjs` + `write-guard.mjs` + `ssh-transport.mjs` + `cage-acp.mjs`**：
  - **可控只读 / 可读写双模式（RO / RW）**：需挂载非只读 + 双端白名单均授权 `rw` + AgentCollab 成员请求 `acceptEdits` 三者同时满足才开放写模式；写模式执行前自动检测 Office 锁文件（`~$*.docx` 等）并获取项目级写锁（`write-guard.mjs`），拦截并发写冲突。
  - **模型、权限模式、思考强度与用量回传**：实现 `session/set_mode`、`session/set_model`、`session/set_config_option`（支持 `model`、`effort` 及 `opus:high` 简写，也支持 `CAGE_CLAUDE_MODEL` / `CAGE_CLAUDE_EFFORT` 环境变量）；回合结束自动发送 `usage_update` 费用与 `usage`（输入/输出/缓存 Token）到 AgentCollab。
  - **思考流与子代理工具投影**：`thinking` 块实时投影为 `agent_thought_chunk`，顶层与子代理（`parent_tool_use_id`）的 `Read` / `Glob` / `Grep` / `Edit` / `Write` / `MultiEdit` / `NotebookEdit` / `Agent` 均结构化上时间线，绝不泄露文件正文、编辑 diff、搜索词或项目外路径。
  - **Windows 本地槽位查看与重置**：`identity.mjs` 记录槽位元数据（`listBindings` / `resetBinding`，无提示词与密钥），支持命令行与网页一键解绑。
- **Cage 网页可视化管理面板（`server.mjs` + `public/index.html`）**：
  - 侧栏新增「**多 Agent 协同**」视图：实时显示 VPS 互斥锁状态灯、CLI 登录状态、独立后台挂载守护进程启停控制、项目 RO/RW 双端白名单授权与撤销、远端 `unknown` 回合人工恢复（`Accept`/`Reset`）、Windows 本地绑定槽位解绑，以及 AgentCollab ACP 接入配置一键复制。
- **命令行运维工具（`collab/cage-collab-ctl.mjs`）**：
  ```powershell
  node .\claude-cage-ui\collab\cage-collab-ctl.mjs status [session-uuid]
  node .\claude-cage-ui\collab\cage-collab-ctl.mjs allow <本机已挂载目录> --mode ro|rw
  node .\claude-cage-ui\collab\cage-collab-ctl.mjs revoke <本机目录>
  node .\claude-cage-ui\collab\cage-collab-ctl.mjs bindings
  node .\claude-cage-ui\collab\cage-collab-ctl.mjs unbind <绑定键|session-uuid>
  node .\claude-cage-ui\collab\cage-collab-ctl.mjs resolve <session-uuid> accept|reset [--force]
  node .\claude-cage-ui\collab\cage-collab-ctl.mjs mount-daemon status|start|remount|stop
  ```

### 2. 远端 VPS 端（源码位于 `collab/remote/`，通过 `collab/remote/deploy-vps.mjs` 部署）
- **`/usr/local/libexec/claude-cage-seat`**（`root:root 0755`）：全入口共享互斥锁（`collab` / `Desktop` / `PTY` / 交互式 `.bashrc` / 本地 VM 切换），永不强杀正在执行的协同任务。
- **`/usr/local/libexec/claude-cage-collab`**（`root:root 0755`）：
  - 独立校验 root 属主 `/etc/claude-cage/collab-projects.json`（默认空 `[]`，区分 `ro`/`rw` 上限）、FUSE 挂载与 `127.0.0.1:18925` 上游连通性、Track 1 启动门禁与 Claude CLI 登录态。
  - `ro` 模式使用 `bwrap --ro-bind` + `--tools Read,Glob,Grep --permission-mode dontAsk`；`rw` 模式使用 `bwrap --bind <唯一允许项目>` + `--tools Read,Glob,Grep,Edit,Write --permission-mode acceptEdits`（根目录 `/` 仍只读、同级挂载目录/`~/.ssh`/Desktop 配置不可见、始终 `--restricted` 禁用 `Bash`/`WebFetch`/MCP/斜杠命令），并启用 `--forward-subagent-text` 与 `--model`/`--effort` 透传。
  - 回合账本 `/home/dev/.local/state/claude-cage/collab-sessions/<uuid>.json` 区分 `failed_before_exec`、`interrupted_during_turn`、`result_undelivered` 与 `completed`，断连/取消立即终止子进程组并释放锁。

### 3. AgentCollab 端
- 基线 `9b7d409` 上保留 4 个文件的固定成员支持（`CAGE_PINNED_MEMBER=1`），已在隔离构建目录 `%LOCALAPPDATA%\AgentCollab-build` 完成 `typecheck`、核心单测和 `electron-vite build`（未改动共享给 Linux 的 `node_modules`）。

## 复测命令

```powershell
# 1. 本地单元、WebDAV 联接隔离、写冲突守卫、ACP 协议与后台挂载守护进程测试
node --test .\claude-cage-ui\test\collab.test.mjs .\claude-cage-ui\test\win-webdav.test.mjs .\claude-cage-ui\test\mount-daemon.test.mjs .\claude-cage-ui\test\browser-transport.test.mjs

# 2. 32 轮项目组离线冒烟测试
node ./collab/smoke/collab-group-smoke.cjs '<AgentCollab-root>' '<typescript-directory>'

# 3. 远端 VPS 实机非破坏性验收（含 RO/RW 沙箱与全向互斥，使用独立临时目录，不动样例目录）
node .\claude-cage-ui\collab\smoke\verify-vps-live.mjs
```
