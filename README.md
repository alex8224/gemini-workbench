# Gemini Workbench V2

**Windows 版 Gemini 桌面客户端的无侵入式效率增强启动器**——让你在后台挂机跑长任务、排队连发追问、随时掌握额度余量，同时**完全不修改官方原版程序**。

- 支持官方客户端版本：`1.24.1` / `1.26.0` / `1.27.4` / `1.29.3`（`x64`）
- 仓库仅包含增强源码与适配索引，不包含任何官方应用文件或个人数据

---

## 为什么用它？

| 原版体验痛点 | 使用 Gemini Workbench V2 后 |
|---|---|
| 跑 Agent 任务必须盯着点「允许」，切到后台或切对话就卡住 | 输入框右下角一键开启**自动允许**，支持**跨会话自动巡检**，窗口最小化也能后台继续审批 |
| AI 还在生成时想补充需求，只能干等或手动打断重来 | 内置 **FIFO 追问队列**，生成中可直接排队追加指令，或一键打断插队引导 |
| 不知道还剩多少额度，每次都要专门跳去 `/usage` 查看 | 左下角常驻**用量微环**，点击弹出 5 小时与每周额度详情及重置时间，空闲零占位 |
| 担心第三方工具篡改官方安装文件、污染原版账号数据 | 官方安装目录**始终只读**，按版本自动创建隔离副本与独立配置目录，随时可删 |

---

## 实机演示

### 自动审批、跨会话托管与工作台体验

![自动审批与工作台演示](docs/demo-part1.gif)

### 追问队列、状态胶囊与用量微环

![追问队列与用量微环演示](docs/demo-part2.gif)

---

## 3 步快速上手

1. **下载**：从 [GitHub Releases](https://github.com/alex8224/gemini-workbench/releases) 下载 `Gemini-Workbench-V2.exe` 与 `Start-Workbench-V2.cmd`，放到任意独立文件夹（需先在本机安装官方 Windows 版 Gemini 客户端）。
2. **启动**：双击 `Start-Workbench-V2.cmd`（或直接运行 `Gemini-Workbench-V2.exe`）。程序会自动识别本机最高版本的受支持安装，在当前目录生成隔离副本 `app-<version>` 并启动。
3. **使用**：
   - 默认处于**手动确认**模式，需要挂机时手动拨动输入框右下角的**自动允许**滑块（开启后可按需打开二级「跨会话」开关）。
   - 左下角**用量微环**自动同源只读拉取额度信息；侧栏提供 `New task` 快捷入口。
   - 需要 Gemini 1.27.4+ 的**本地文件夹（Connected folders）**功能时，右键托盘图标勾选「本地文件夹功能」，或启动时加 `--local-fs`（关闭用 `--no-local-fs`）。该开关写入 `state/options.json`，下次启动 Gemini 时以 `GEMINI_ENABLE_LOCAL_FILE_SYSTEM` 传入，不影响系统环境变量。

---

## 安全与隔离机制

```mermaid
flowchart LR
    A["官方安装目录<br/>%LOCALAPPDATA%\Google\Gemini<br/>(始终只读)"] -->|复制并校验 SHA-256| B["隔离副本 app-&lt;ver&gt;<br/>仅放行 127.0.0.1:9222"]
    B -->|独立用户目录| C["profile-&lt;ver&gt;<br/>不与原版或其他版本混用"]
    B -->|仅限 https://gemini.google.com 顶层页| D["CDP 注入增强脚本<br/>auto_allow / workbench / steer_queue"]
```

- **不改原版**：所有补丁仅作用于隔离副本 `app-<version>`，官方原版目录始终只读。
- **不混数据**：每个版本使用独立的 `profile-<version>`，不会跨版本覆盖或损坏登录状态。
- **仅限本机回环**：仅放行 `--remote-debugging-port=9222` 与 `--remote-debugging-address=127.0.0.1` 的组合，其余调试与网络覆盖开关继续保持拦截。
- **交互可信校验**：所有敏感交互均校验真实用户点击（`event.isTrusted`），不读取 Cookie/凭据，不伪造用量或状态数值。

---

<details>
<summary>开发者与构建说明（模块版本、编译、测试与新版本适配）</summary>

### 模块与文档索引

- **注入模块**：`auto_allow.js`（`2.3.0`）、`ui_workbench_v2.js`（`2.2.1`）、`steer_queue.js`（`1.0.2`）
- **原生启动器**：`launcher.zig`、`zig_adapter.zig`、`zig_cdp.zig`、`zig_gui.zig`、`zig_win.zig`
- **版本适配资源**：`adapters.json`、`zig_adapter.bin`（1.24.1）、`zig_adapter_1_26_0.bin`（1.26.0）、`zig_adapter_1_27_4.bin`（1.27.4）、`zig_adapter_1_29_3.bin`（1.29.3）
- **协作文档**：[`AGENTS.md`](AGENTS.md)（含新版本适配 SOP）

### 本地构建（Windows + Zig 0.17.1）

先生成 Windows API 绑定：

```powershell
zig translate-c zig_windows.h -lc | Out-File -Encoding utf8 zig_windows_api.zig
```

编译可执行文件：

```powershell
zig build-exe launcher.zig -lc -lwinhttp -liphlpapi -lws2_32 -lshell32 -luser32 -lntdll --subsystem windows -O ReleaseSafe '-femit-bin=Gemini-Workbench-V2.exe' --cache-dir .zig-cache --global-cache-dir .zig-global-cache
```

### 运行测试（Node.js + Python + Zig）

```powershell
$env:NODE_OPTIONS = ''
node --test test_auto_allow.cjs test_ui_workbench_v2.cjs test_steer_queue.cjs
python -B -m unittest test_derive_adapter.py -q
zig test launcher.zig -lc -lwinhttp -liphlpapi -lws2_32 -lshell32 -luser32 -lntdll -O ReleaseSafe --cache-dir .zig-cache --global-cache-dir .zig-global-cache
```

### 仓库边界

- `.gitignore` 采用顶层白名单，新增源码、文档或测试需显式加入白名单；`app-*`、`profile-*`、`*.exe`、`*.pdb`、`zig_windows_api.zig` 等均不纳入版本控制。
- `--patch-original` / `--restore-original` / `--original` / `--original-test` 仅支持 `1.24.1`；更高版本均通过隔离副本增强。

</details>
