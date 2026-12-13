# Gemini Workbench V2

Windows Gemini 1.24.1 / 1.26.0 / 1.27.4 的本地增强源码。当前模块版本：审批模块 `auto_allow.js 2.3.0`、工作台 `ui_workbench_v2.js 2.2.1`、追问队列 `steer_queue.js 1.0.2`。

- 审批使用滑块开关，默认手动；仅真实用户可信交互可开启自动允许并持久化到 `localStorage`。开启后支持二级「跨会话」开关（监听侧栏 `needs-input` 徽章在空闲无草稿时自动瞬切审批并切回），启动器按需通过 CDP 开启后台焦点保活（`Emulation.setFocusEmulationEnabled`），窗口切到后台或最小化仍可自动审批。
- 用量优先通过同源只读 `GET /usage` 解析 SSR 内嵌额度（保留原生 `/usage` DOM 快照回退），不伪造数值。
- 输入区按需展示待确认、执行中与历史回看胶囊，并支持 FIFO 追问/打断引导队列；侧栏提供 `New task`。

行为及限制见 `UI_WORKBENCH.md`，设计见 `UI_DESIGN_V2.md` / `UI_DESIGN_V2.html`。

## 仓库边界

此仓库仅包含增强源码、测试、静态适配资源及说明，不包含 Gemini 应用副本、用户 profile、登录数据、运行日志、事务记录或 EXE/PDB。`.gitignore` 使用顶层文件白名单，新增源码需显式加入白名单。

`zig_adapter.bin`（1.24.1）、`zig_adapter_1_26_0.bin`（1.26.0）与 `zig_adapter_1_27_4.bin`（1.27.4）是 `zig_adapter.zig` 编译所需的静态版本适配资源，各自固定该版本 asar 头的补丁结果，不是运行状态文件。`adapters.json` 为每个受支持版本登记源文件与补丁后文件的 SHA-256。`zig_windows_api.zig` 是生成文件，不跟踪。

原生启动器依赖受支持的 Gemini 安装位于本目录的父目录或默认安装目录（`%LOCALAPPDATA%\Google\Gemini`），并默认选择其中版本号最高的受支持版本；也可用 `--source app-1.24.1` / `--source app-1.26.0` 显式指定。源码仓库本身不包含应用，也不保证移动到任意目录后可运行。运行前阅读 `AUTO_ALLOW.md` 的 CDP 与账号安全说明。

### 版本适配

每个版本只通过隔离副本增强：`prepare` 把安装目录复制到工作区的 `app-<version>`，再对副本打补丁（放行仅限 `--remote-debugging-port=9222` + 显式 `--remote-debugging-address=127.0.0.1` 的组合，其余调试与网络覆盖开关仍然拒绝），并用副本内 `Gemini.exe` 中固定的 asar 头摘要校验值同步改写。原始安装始终只读。

Chromium 用户目录同样按版本隔离：隔离副本使用 `profile-<version>`，原版模式使用 `original-debug-profile`，`--default-profile` 则不传 `--user-data-dir`。不同客户端版本共用一份 profile 会让较新的 Chromium 迁移数据，旧版本随后可能要求重新登录甚至拒绝启动，因此不要手工合并这些目录。

`--patch-original`、`--restore-original`、`--original`、`--original-test` 仍只支持 1.24.1：其备份目录 `original-backup-1.24.1`、事务标记与崩溃后混合状态恢复都是按该版本验证的，对 1.26.0 会直接返回 `OriginalOperationSupportedFor1241Only`，不会猜测或覆盖。

新增版本时需同时提供：`adapters.json` 条目（`source`/`patched` 各两个文件哈希）、该版本的 `zig_adapter_<ver>.bin` 资源、`zig_adapter.zig` 中的锚点与替换文本，以及对应的单元测试。

## 构建

需要 Windows、Zig 与系统头文件。先运行 `zig translate-c zig_windows.h -lc > zig_windows_api.zig` 生成 Windows API 绑定。PowerShell 用户应使用支持 UTF-8 重定向的 PowerShell 7，或通过现有 `Build-Zig.cmd` 生成。

在仓库目录执行：

```powershell
zig build-exe launcher.zig -lc -lwinhttp -liphlpapi -lws2_32 -lshell32 -luser32 -lntdll --subsystem windows -O ReleaseSafe '-femit-bin=Gemini-Workbench-V2.exe' --cache-dir .zig-cache --global-cache-dir .zig-global-cache
```

`Start-Workbench-V2.cmd` 是当前 V2 隔离应用入口。其他启动脚本属于原安装或旧入口，使用前核对参数，不要同时运行多个增强启动器。

## 测试

在仓库目录执行（Node.js、Python 及 Zig 需已安装；Python 加载器测试需要 requests / websockets）：

```powershell
node --test test_auto_allow.cjs test_ui_workbench.cjs test_ui_workbench_v2.cjs test_steer_queue.cjs
python -B -m unittest discover -s . -p test_run_auto_allow.py -q
zig test launcher.zig -lc -lwinhttp -liphlpapi -lws2_32 -lshell32 -luser32 -lntdll -O ReleaseSafe --cache-dir .zig-cache --global-cache-dir .zig-global-cache
```

当前已通过 115 项 JavaScript、31 项 Python 加载器及 6 项 Zig 测试，并在真实窗口验证了 `auto_allow.js 2.3.0` 与后台焦点保活。`test_launcher.py` 作为既有源码保留，不计入上述验证结果。
