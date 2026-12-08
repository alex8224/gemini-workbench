# Gemini Workbench V2

Windows Gemini 1.24.1 的本地增强源码。当前工作台与审批模块版本为 2.1.0。

- 审批使用滑块开关，默认手动；仅真实用户交互可开启自动允许，刷新或切换对话恢复手动。
- 用量读取原生 Usage limits 页面中的百分比及重置文本，显示为非实时内存快照，5 分钟后隐藏。
- 输入区按需展示待确认、执行中与历史回看胶囊，侧栏提供 New task。

行为及限制见 `UI_WORKBENCH.md`，设计见 `UI_DESIGN_V2.md` / `UI_DESIGN_V2.html`。

## 仓库边界

此仓库仅包含增强源码、测试、静态适配资源及说明，不包含 Gemini 应用副本、用户 profile、登录数据、运行日志、事务记录或 EXE/PDB。`.gitignore` 使用顶层文件白名单，新增源码需显式加入白名单。

`zig_adapter.bin` 是 `zig_adapter.zig` 编译所需的静态版本适配资源，不是运行状态文件。`zig_windows_api.zig` 是生成文件，不跟踪。

原生启动器依赖受支持的 Gemini 1.24.1 安装位于本目录的父目录；源码仓库本身不包含应用，也不保证移动到任意目录后可运行。运行前阅读 `AUTO_ALLOW.md` 的 CDP 与账号安全说明。

## 构建

需要 Windows、Zig 与系统头文件。先运行 `zig translate-c zig_windows.h -lc > zig_windows_api.zig` 生成 Windows API 绑定。PowerShell 用户应使用支持 UTF-8 重定向的 PowerShell 7，或通过现有 `Build-Zig.cmd` 生成。

在仓库目录执行：

```powershell
zig build-exe launcher.zig -lc -lwinhttp -liphlpapi -lws2_32 -lshell32 -lntdll -O ReleaseSafe '-femit-bin=Gemini-Workbench-V2.exe' --cache-dir .zig-cache --global-cache-dir .zig-global-cache
```

`Start-Workbench-V2.cmd` 是当前 V2 隔离应用入口。其他启动脚本属于原安装或旧入口，使用前核对参数，不要同时运行多个增强启动器。

## 测试

在仓库目录执行（Node.js、Python 及 Zig 需已安装；Python 加载器测试需要 requests / websockets）：

```powershell
node --test test_auto_allow.cjs test_ui_workbench.cjs test_ui_workbench_v2.cjs
python -B -m unittest discover -s . -p test_run_auto_allow.py -q
zig test launcher.zig -lc -lwinhttp -liphlpapi -lws2_32 -lshell32 -lntdll -O ReleaseSafe --cache-dir .zig-cache --global-cache-dir .zig-global-cache
```

本次已通过 91 项 JavaScript、31 项 Python 加载器及 6 项 Zig 测试。`test_launcher.py` 作为既有源码保留，不计入上述验证结果。真实窗口已确认审批控件为 `role="switch"` 且无下拉选择器；用量微环的整页刷新与固定请求周期验收尚未完成。
