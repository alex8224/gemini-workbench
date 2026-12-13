# AGENTS.md

本文件用于指导在本仓库（`Gemini-Workbench` / Windows Gemini 1.24.1 增强注入端）中工作的 Coding Agent。

## 1. 仓库定位与文件结构

- **核心生产代码**（由 `launcher.zig` 通过 `@embedFile` 编译进 EXE）：
  - `auto_allow.js`（当前 `2.3.0`）：输入框右下角内联审批滑块开关（`手动确认` / `自动允许`）与二级「跨会话」瞬切审批开关，仅在用户真实可信点击时启用并持久化到 `localStorage`；支持监听侧栏 `remy-goal-status-badge .needs-input` 自动瞬切审批并切回（含草稿/输入保护与防死循环冷却），暴露只读 `tick()` 供启动器后台唤醒。
  - `ui_workbench_v2.js`（当前 `2.2.1`）：V2 零冗余工作台（侧栏 `New task`、输入框上方按需动态胶囊、左下角用量微环与详情浮层）；`New task` 锚点同时兼容 1.24.1 的 `[data-test-id="new-chat-button"]` 与 1.26.0 的侧栏 `<a href="/app">`。
  - `steer_queue.js`（当前 `1.0.2`）：FIFO 追问与打断引导队列（Follow-up / Interrupt Steer Queue）。
  - `launcher.zig` + `zig_win.zig` + `zig_adapter.zig` + `zig_cdp.zig` + `zig_gui.zig`：原生 Zig 0.17.1 Win32 GUI 托盘 CDP 启动器，负责校验目标客户端、管理单实例锁、通过 CDP 注入脚本，并在 `auto` 模式下按需启用 `Emulation.setFocusEmulationEnabled` + `Page.setWebLifecycleState` 后台焦点保活（切回手动或退出时无痕关闭）。
  - 版本适配：`adapters.json` 按版本登记源文件与补丁后文件的 SHA-256；`zig_adapter.bin`（1.24.1）、`zig_adapter_1_26_0.bin`（1.26.0）与 `zig_adapter_1_27_4.bin`（1.27.4）分别固定该版本 asar 头的补丁结果。当前支持 1.24.1、1.26.0 与 1.27.4，默认选择版本号最高的受支持版本，可用 `--source app-<ver>` 显式指定。
- **测试文件**：
  - `test_auto_allow.cjs`、`test_ui_workbench.cjs`、`test_ui_workbench_v2.cjs`、`test_steer_queue.cjs`（Node `node:test`，无浏览器依赖）
  - `test_run_auto_allow.py`（Python `unittest`）
  - `launcher.zig` 内联 `zig test`
- **设计与说明文档**：
  - `UI_DESIGN_V2.md` / `UI_DESIGN_V2.html`：V2 视觉与交互规范基准
  - `UI_WORKBENCH.md`、`AUTO_ALLOW.md`、`DOM_FINDINGS.md`、`README.md`
- **历史/辅助脚本**：`ui_workbench.js`（V1 历史）、`launcher.py` / `run_auto_allow.py`（旧版 Python 加载器，除非明确要求，不要破坏其兼容测试）。

---

## 2. 必须遵守的工程红线

1. **绝不修改原始 `app.asar` 或账号运行目录**：所有增强逻辑均通过启动器 CDP 注入顶层页面实现；不得将 `profile/`、`state/`、`app-1.24.1/`、`*.exe`、`*.pdb` 等运行时目录或产物纳入 git。
2. **仅限精确顶层页面**：注入脚本必须在首行校验 `location.origin === 'https://gemini.google.com' && window.top === window`。
3. **动作安全与反伪造**：
   - 所有交互动作（开关切换、点击任务详情、滚动定位、复制回复、刷新用量、`New task` 离开拦截）必须严格校验 `event.isTrusted === true`。
   - **工作台（`ui_workbench_v2.js`）绝不代点任何确认卡片的允许/拒绝按钮**；自动允许逻辑仅由 `auto_allow.js` 在用户显式开启后执行，且多张卡片同时有效时必须 fail-closed（暂停点击）。
   - **严禁伪造状态或数据**：不得编造模型思考深度、完成状态或用量百分比/重置时间；解析失败或未获取时保持隐藏或明确降级。
4. **用量数据源边界**：
   - `ui_workbench_v2.js` 仅允许同源只读 `GET ${accountScope()}/usage`（`credentials: 'same-origin'`, `cache: 'no-store'`）解析 SSR 内嵌的 `getUsageInfo.pools`（`GXU_FIVE_HOURLY` / `GXU_WEEKLY`），并保留原生 `/usage` DOM 快照回退。
   - **禁止**发送 POST/写请求、访问跨源 URL、读取 `document.cookie` / `Authorization` / `at` 凭据或写入本地存储。
5. **可逆性与版本热升级**：
   - 两个脚本均须提供幂等升级（比较 `VERSION`，先调用旧实例 `dispose()` 再挂载）与完整的 `dispose()` 清理（断开 `MutationObserver`、清除所有 `setTimeout`/`setInterval`、移除事件监听、中止 `AbortController` 在途请求、移除注入 DOM 与全局钩子）。
6. **UI 兼容底线**：
   - 空闲态输入框上方保持 **0 占位**（`height: 0!important`），不重复原生已有的模型/停止/输入按钮。
   - 必须支持 `light-dark()` 跟随宿主明暗主题、`prefers-contrast: more`、`prefers-reduced-motion: reduce` 与 `320px` 窄屏无溢出；浮层使用 `popover="auto"` + `position: fixed` 防止被宿主容器裁切。
7. **版本适配与原始安装边界**：
   - 新版本只能走隔离副本（`prepare` → 工作区 `app-<ver>`）；原始安装始终只读。
   - `--patch-original` / `--restore-original` / `--original` / `--original-test` 仅允许 1.24.1，其他版本必须返回 `OriginalOperationSupportedFor1241Only`，不得复用 `original-backup-1.24.1` 与 `original-transaction.json`。
   - 新增版本必须同时提交清单条目、该版本适配资源、锚点与替换文本及单元测试；不得把未知文件指纹加入白名单来"放行"。

---

## 3. 常用验证、构建与重启命令

> **关键提醒**：`auto_allow.js`、`ui_workbench_v2.js` 与 `steer_queue.js` 是通过 `@embedFile` 编译进 EXE 的。**仅修改 `.js` 文件不会更新正在运行的程序**；改完后必须跑完测试、重新编译 EXE 并重启 `Gemini-Workbench-V2.exe`。

### 运行全套自动化测试

```powershell
# 1. 清空可能含无效路径的 NODE_OPTIONS 后运行 JS 测试
$env:NODE_OPTIONS = ''
node --test test_auto_allow.cjs test_ui_workbench.cjs test_ui_workbench_v2.cjs test_steer_queue.cjs

# 2. Python 加载器测试
python -B -m unittest discover -s . -p test_run_auto_allow.py -q

# 3. Zig 单元测试
zig test launcher.zig -lc -lwinhttp -liphlpapi -lws2_32 -lshell32 -luser32 -lntdll -O ReleaseSafe --cache-dir .zig-cache --global-cache-dir .zig-global-cache
```

### 编译与热替换重启（Windows）

若 `zig_windows_api.zig` 缺失，先运行 `Build-Zig.cmd` 或 `zig translate-c zig_windows.h -lc > zig_windows_api.zig`（需支持 UTF-8 的 PowerShell 7）。

```powershell
# 编译新版到临时文件名，避免正在运行的 EXE 被占用锁死
zig build-exe launcher.zig -lc -lwinhttp -liphlpapi -lws2_32 -lshell32 -luser32 -lntdll --subsystem windows -O ReleaseSafe '-femit-bin=Gemini-Workbench-V2-next.exe' --cache-dir .zig-cache --global-cache-dir .zig-global-cache

# 停掉旧增强启动器（不关闭 Gemini 主窗口）并替换启动
Get-Process -Name 'Gemini-Workbench-V2','Gemini-Workbench' -ErrorAction SilentlyContinue | Stop-Process -Force
Start-Sleep -Milliseconds 600
Copy-Item -LiteralPath 'Gemini-Workbench-V2-next.exe' -Destination 'Gemini-Workbench-V2.exe' -Force
Remove-Item -LiteralPath 'Gemini-Workbench-V2-next.exe','Gemini-Workbench-V2-next.pdb' -ErrorAction SilentlyContinue
Start-Process -FilePath "$PWD\Gemini-Workbench-V2.exe" -WorkingDirectory "$PWD"
```

---

## 4. 环境与提交注意事项

- **本地 CDP 调试代理坑点**：本机环境变量可能带有全局代理（如 `127.0.0.1:7892`），通过脚本访问 `http://127.0.0.1:9222/json/list` 前务必清空 `HTTP_PROXY` / `HTTPS_PROXY` 或设置 `NO_PROXY=127.0.0.1,localhost`（PowerShell 使用 `Invoke-WebRequest -NoProxy`）。
- **`.gitignore` 白名单机制**：本仓库使用 `/*` 全忽略 + `!白名单` 机制。**新增任何源码、测试或文档文件时，必须同步将其路径添加到 `.gitignore`**，否则无法被 `git add` 跟踪。
- **改完同步版本与文档**：修改 `auto_allow.js` 或 `ui_workbench_v2.js` 的对外行为时，应同步更新对应脚本内的 `VERSION` 常量、`.cjs` 单元测试以及必要的文档说明。
