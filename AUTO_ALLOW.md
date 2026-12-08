# 确认模式开关（Zig 原生启动器）

## 使用

### 已授权的原版补丁（本次已安装）

原安装 `app-1.24.1/Gemini.exe` 和 `resources/app.asar` **已打补丁**，仅放行固定回环 CDP 启动参数并同步资源摘要。原账号资料未修改。签名可能失效；普通 Gemini 快捷方式依旧可启动，但不会自行开放 CDP 或加载增强控件。

| 操作 | 双击入口 |
|---|---|
| 使用已补丁原安装＋已有登录＋增强控件 | `Start-Original-Enhanced.cmd` |
| 回退到独立登录目录 | `Start-Original-Isolated.cmd` |
| 安装或校验原版补丁 | `Patch-Original.cmd` |
| 还原原始 EXE 和 ASAR | `Restore-Original.cmd` |

以上原版入口使用 **`Gemini-Enhanced-Release.exe`**（Zig ReleaseFast）。默认 `Gemini-Enhanced.exe` 无参数仍走隔离副本模式。

使用原版增强入口前，请完全退出正常原版、独立实例、测试副本和其他增强启动器；不要同时运行两种模式。`Start-Original-Enhanced.cmd` 现使用 `--original --default-profile`，不传 `--user-data-dir`，由 Gemini 使用自己的默认用户目录及已有登录，不复制、迁移或删除账号资料。原版会正常读写其用户目录（如会话刷新），并非只读 profile。普通原版仍运行时启动器会拒绝启动，避免单实例转发造成调试参数未生效。

**真实账号 CDP 风险：** 9222 即使仅绑定 127.0.0.1，也不是认证边界。本机恶意程序或能访问该端口的其他进程可能读取页面、账号会话数据、执行页面脚本或以已登录身份发起操作。不要做端口转发或对外暴露；仅在可信机器和必要时使用。自动允许模式另有批准命令风险，启动仍默认手动。

**回退方式：** 先切回“默认”，在增强启动器窗口 Ctrl+C 卸载控件，再从 Gemini 菜单退出应用并确认 9222 不再监听。仅关闭启动器不等于关闭 CDP。之后可用普通 Gemini 快捷方式继续使用已有登录（不带 CDP 参数），或运行 `Start-Original-Isolated.cmd` 回到独立 `original-debug-profile`；两种回退均不删除默认用户目录。彻底撤销程序补丁则在原版退出后运行 `Restore-Original.cmd`。

这里只修改“能否接受调试启动参数”，没有把功能注入永久写入原包，所以仍需保持启动器窗口打开。

备份位于 **`original-backup-1.24.1/Gemini.exe`** 和 **`original-backup-1.24.1/resources/app.asar`**，内容必须匹配清单里的原始摘要。不要删除或覆盖备份。补丁与还原前必须退出原版进程；工具检查进程及文件占用，不会自动杀应用。

```powershell
.\windows_debug\Gemini-Enhanced-Release.exe --patch-original
.\windows_debug\Gemini-Enhanced-Release.exe --original
# 使用默认用户目录及原有登录（明确接受真实会话的本地 CDP 风险）
.\windows_debug\Gemini-Enhanced-Release.exe --original --default-profile
.\windows_debug\Gemini-Enhanced-Release.exe --original --check
.\windows_debug\Gemini-Enhanced-Release.exe --restore-original
# 临时目录中验证安装、重复安装、还原、半完成恢复、文件占用与未知改动拒绝
# 要求原始未补丁源；可以先还原后测试
.\windows_debug\Gemini-Enhanced-Release.exe --original-test
```

原版两个文件不是跨文件原子事务：普通替换错误会尝试回滚，崩溃/断电可能留下半完成状态。查看 `original-transaction.json`，退出原版后执行还原入口；恢复只接受已知原始/补丁摘要，未知文件或更新后的版本会拒绝覆盖。真正的原安装已验证一次还原并重新安装成功，最终保持已打补丁。

### 隔离副本模式

推荐双击 **`Gemini-Enhanced.exe`**；`Start-Gemini-Enhanced.cmd` 现在也仅调用该 EXE（失败时保留窗口）。也可在工作区根目录运行：

```powershell
.\windows_debug\Gemini-Enhanced.exe
```

启动器自动寻找工作区内版本最高的 `app-*` 安装目录；目前仅支持已经验证的 **Windows 1.24.1 x64 构建**。发现较新的未知版本时停止，不自动退回旧版。可显式指定 `--source app-1.24.1`。

流程：构建版本和原始 EXE/ASAR SHA256 校验 → 创建或校验隔离副本 → 确认 CDP 仅由该副本监听 `127.0.0.1:9222` → 启动应用与常驻功能加载器。创建时先写临时副本，校验通过才发布；未知或被修改的文件一律拒绝，不覆盖现有副本。

隔离副本模式自身不修改原安装，原版已修改状态来自上述显式原版补丁操作。独立 profile 位于 `windows_debug/profile`，首次需要自行登录。保留原完整性检查逻辑，补丁副本的 Authenticode 签名可能失效。

运行要求仅为 **Windows x64（建议 Windows 10/11）及受支持的 Gemini 安装**。运行时不需要 Python、pip、PowerShell、Node.js、Zig、.NET 或其他附加运行时。HTTP/WebSocket 使用 Windows WinHTTP，端口与进程检查使用 IP Helper/Win32 API，不启动外部脚本解释器。复制应用约需额外 400 MB 磁盘空间，首次构建期间占用可能更高。

EXE 放在 `windows_debug` 中，父目录包含 `app-1.24.1` 原安装目录。JavaScript 控件、版本白名单、ASAR 适配头资源均编译内嵌；运行时无需旁边的 `.py`、`.js`、`.zig` 或 `adapters.json` 文件。修改这些源码不会改变已有 EXE，需重新编译。目录不可随意移动到原安装目录外。

```powershell
# 只检查已有文件（仍记录检查状态），不创建副本或启动应用
.\windows_debug\Gemini-Enhanced.exe --check
# 只准备或校验副本
.\windows_debug\Gemini-Enhanced.exe --prepare
# 启动并运行 6 秒后卸载功能，用于验证；应用保留
.\windows_debug\Gemini-Enhanced.exe --verify-seconds 6
# 在额外临时目录完整复制、打补丁并校验，再移除临时目录（不碰现有副本）
.\windows_debug\Gemini-Enhanced.exe --patch-test
```

日志与适配状态：

| 文件 | 内容 |
|---|---|
| `adapters.json` | 编译时使用的版本与摘要清单，已经内嵌 EXE |
| `state/status-zig.json` | 原生启动器最近事件及状态 |
| `state/logs/zig-*.jsonl` | 原生结构化运行日志，最多保留最近 10 次运行 |

日志仅写版本、事件、错误类别、模式及控件/模型锚点是否存在；不写页面 URL、标题、命令、聊天正文、Cookie 或请求载荷。`ready` 表示控件已挂载，不代表批准请求或后端命令执行成功。时间为 Windows FILETIME（100ns，自 1601 UTC 起）。

启动器每轮重新检查 CDP 监听地址和所属 EXE；端口被其他程序占用或暴露到非回环地址时拒绝连接。重复启动会报告单实例冲突；已有旧版 `run_auto_allow.py` 加载器时请先在原窗口 Ctrl+C 退出，不自动杀进程。启动器重新接管页面时会将残留控件重置为手动模式。

旧的 Python 文件保留作历史实现与参考；新入口完全不调用它们。不要同时运行原生和旧 Python 加载器，两者共享单实例保护端口 19222。

页面模型选择按钮旁显示紧凑“确认模式”控件，风险与状态信息在悬停提示中：

| 选项 | 行为 |
|---|---|
| 默认（初始选中） | 保持手动确认，不点击任何卡片 |
| 自动允许 | 自动点击唯一有效卡片上的“允许”或“Allow”按钮 |

启用自动允许会批准当前已显示及后续的有效卡片，可能触发命令执行。仅在可信任务中开启。切回“默认”立即停止尚未执行的点击。

- 刷新、重新启动或 URL 切换对话后恢复默认，不持久化开关。
- 仅处理 `remy-confirmation-card-v2 gem-button.primary-button button`；要求标签严格为“允许”或“Allow”。不处理其他类型弹框、其他语言标签或身份认证。
- 跳过 disabled、aria-disabled、inert、隐藏及 pointer-events:none 的按钮；不会解除历史卡片禁用，不直接调用业务方法。
- 多个有效候选时暂停，等待只剩一个；每个卡片 DOM 元素最多点击一次。失败不自动重复审批。
- 同一卡片节点若被上游复用为新请求，保守地不再次点击，需要手动确认。
- 模式只在当前页生效；新页面/刷新默认手动。选择状态不跨页同步。

## 停止及重新启动

在启动器窗口按 Ctrl+C，卸载控件并停止观察，测试 Gemini 本身保留。随后退出测试 Gemini 以关闭 9222。不要用任务管理器强杀来代替正常退出；强制终止可能遗留当前页脚本。

若强制结束加载器，当前页脚本可能仍存在：先在页面切回“默认”，再刷新页面，或重新运行加载器后按 Ctrl+C 正常卸载。完全结束调试请退出测试 Gemini 副本以关闭 CDP 端口；不要误关原版应用。

控件通过回环 CDP 加载，不是写入正式安装包的设置项；页面 JavaScript 由 Gemini 内置 Chromium 执行，与本机是否安装 Node.js 无关。

## 构建与验证（仅开发者需要 Zig）

```powershell
.\windows_debug\Build-Zig.cmd
# 可选：页面逻辑的模拟回归测试，仅测试时需要 Node.js
node --test windows_debug/test_auto_allow.cjs
```

构建工具链：Zig 0.17.1，日常版 ReleaseSafe、发布版 ReleaseFast，链接系统 WinHTTP/IP Helper/Winsock/Shell32/ntdll 和静态 libc。`zig_windows_api.zig` 由 `zig translate-c zig_windows.h` 生成，不是另一种实现语言的启动器。

适配层使用 `zig_adapter.bin` 中已经验证的 ASAR 头/偏移资源，仅适配固定源摘要；不是泛用的未知版本补丁器。新增版本需要重新审查、生成适配资源、更新摘要并编译，不能只改版本号。

原生测试覆盖 SHA256、补丁唯一锚点、版本格式、精确 origin 和 CDP 参数对象编码。已实机验证完整临时副本生成与补丁后摘要一致、已有副本校验、进程/profile/启动参数验证、CDP 加载、默认手动控件和定时卸载。页面模拟回归 25 项通过；未自动批准真实命令。

若安装过原版补丁，完全卸载前先退出原版并运行 `Restore-Original.cmd`，确认恢复成功后再删除工具及备份。仅使用隔离副本模式时无需还原原安装。各 profile 可能包含登录资料，是否保留由用户决定，启动器不会自动删除。
