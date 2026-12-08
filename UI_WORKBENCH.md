# Gemini 工作台 V2（当前版本 2.1.0）

以 `UI_DESIGN_V2.md` 与 `UI_DESIGN_V2.html` 为规范，生产入口 `ui_workbench_v2.js`。

## V2 当前行为

- 空闲为零占位：宿主高度 0，按钮全部隐藏。不再展示 Task、Hydrogen、审批、深度或一排禁用按钮。
- 按优先级互斥显示：待确认琥珀胶囊；生成中任务详情/最新回复；原生“Scroll to bottom”可见且有回复时显示回到底部/复制。
- 缺失的原生动作直接隐藏，无重复停止键。所有动作均要求可信用户事件；工作台不批准/拒绝操作。
- 输入框内审批使用按钮式滑块开关（非下拉菜单），默认关闭为“手动确认”；开启为“自动允许”，采用琥珀底色、边框、文字及 CSS 闪电图形。不增加顶部占位，支持键盘及 switch 可访问状态，刷新或切换对话恢复关闭。
- New task 与 New chat 按钮和外层均对齐到 272×32px（当前展开侧栏）；保留账号前缀和离开保护。
- 用量微环读取原生 `/usage`（或 `/u/N/usage`）已显示的 Current usage、Weekly limit 百分比与重置文本；不发送后台请求，不读凭据或持久存储。
- 只有访问过原生用量页并在同一文档返回输入区，才有可展示的快照。`quotaSource` 为 `native-usage-page-snapshot`；未读取、格式不识别或过期时为 `unavailable`，不伪造数值。
- 浮层明确标记“非实时”，按原生 Updated 时间回溯快照年龄，5 分钟过期隐藏；窄于 480px 的输入区隐藏。账号菜单/账号链接清空快照。
- 当前只识别已核验的英文标签；未知本地化格式不采集。页面整页导航/刷新后不会保留内存快照；需重新访问原生用量页。

## 2.1.0 用量核验与部署状态

- 原生页面本次读取：Current usage 19%，Resets at 16:17；Weekly limit 17%，Resets on 10 Dec at 22:17。这些只是核验时的值，代码没有硬编码它们。
- 原生静态实现确认 GXU_FIVE_HOURLY / GXU_WEEKLY 池，以及 percentageUsed 的百分比舍入和 windowRefreshesAt 字段。尚未确认固定自动请求刷新周期；Updated 文本变化不等同于新请求。
- 最新 JavaScript 91 项（含审批 27 项、V2 30 项）、Python 31 项、Zig 6 项回归通过。已重建并替换 V2 与默认启动器。
- 应用退出曾导致 CDP 无响应及 ProcessQueryFailed；重启后已确认工作台与审批模块 2.1.0 加载，真实审批 DOM 为 button + role="switch" + aria-checked，无 select。**用量微环显示、整页刷新持久注入及固定请求刷新周期仍未完成实机验收**，不能将以下 2.0.0 历史验收当作新版本证据。

## V2 启动与缓存

当前窗口使用 `windows_debug/app-1.24.1` 隔离副本与其 profile，推荐入口 **`Start-Workbench-V2.cmd`**。
它运行 `Gemini-Workbench-V2.exe`，不带原安装参数，不切换账号数据。

`Start-Original-Workbench.cmd` 仅用于原安装/默认 profile，与隔离副本并非同一模式；端口归属不匹配时会安全拒绝。不能同时运行两个增强启动器。

V2 脚本被编译进启动器，修改 JS 文件本身不等于更新正在运行的 EXE。升级需重建、关闭旧启动器、启动新版并刷新。
以下是此前 2.0.0 的验收记录：曾清理旧实例、重建 V2 和默认 `Gemini-Workbench.exe`，真实执行 `Page.reload(ignoreCache=true)` 后验证：

- `__geminiWorkbenchV1.version === '2.0.0'`，审批模块也带版本标记。
- 空闲工作台宿主高度 **0px**，输入框位置与之重合，无额外行高。
- New task 与 New chat 均为 **272×32px**，相邻且无溢出。
- 320px 宿主内三种胶囊及明暗主题用增强 shadow DOM 临时预览测量，无原生业务状态伪造；无真实审批、生成请求或剪贴板操作。
- 测试：V1/审批/V2 共 70 项 JavaScript、31 项 Python 加载器、6 项 Zig；未真实触发审批场景来冒充运行验证。

下方为 V1 历史记录，仅供回退；不再代表 V2 布局或功能。

---

# V1 输入区工作台（历史）

## 范围与调查依据

适用于当前已调试的 Windows Gemini 1.24.1 网页界面。独立注入 `ui_workbench.js`，不修改 app.asar、不改审批脚本、不使用 Angular 私有业务 API。

实测结构：

- `input-area-v2` 位于 `.input-area-container`；新增工作台作为其前一个同级元素，不重排原生内部节点。
- `chat-window.is-remy-mode` 显示 Task；无此标记时仅显示“对话”，不推断其他功能模式。
- 模型入口为 `[data-test-id="bard-mode-menu-button"]`。
- 原生停止入口为 `input-area-v2 button[aria-label="Stop response"]`。该标签在其他语言中可能不同；无法识别时不声称任务完成。
- 输入容器上层可能有 `pointer-events:none`，但子控件恢复 `auto`；不能据父层这一属性断定子控件不可点击。
- 确认卡片为 `remy-confirmation-card-v2`；只计数唯一、可见、可用且主按钮文本为 Allow/允许的卡片，工作台绝不点击审批动作。
- 模型菜单为 `gem-menu`；Task 本次菜单未提供深度入口。深度不猜测、不写入请求，也不从 macOS schema 推断 Windows 能力。
- 侧栏 `[data-test-id="new-chat-button"]` 为原生 New chat 项。当前网页深链解析明确处理 `feature=agent` 并进入 Task；新增同域 `/app?feature=agent` 链接，保留原 New chat 的 `/u/N` 账号路径前缀，不复制旧 query 参数。服务端能力门控仍可拒绝该模式。

## 当前功能

| 功能 | 行为 |
|---|---|
| 模式、模型摘要 | 观察原生 DOM；模型摘要本身可点击，打开原生菜单 |
| New task | 在侧栏 New chat 下方直接打开干净的 Task 深链，不提交消息；检测到草稿、生成或待确认卡片时先询问是否离开 |
| 审批状态 | 读取现有 `__geminiAutoAllowV1.mode`；自动允许明确警示；模块缺失显示未核验 |
| 深度 | 仅在原生深度菜单可见且 Low/Medium/High 唯一选中时显示；菜单关闭即回到未核验，不缓存 |
| 执行状态 | 待确认优先，其次原生停止按钮；其余显示“未检测到进行中的生成”，不声称任务已完成 |
| 输入 | 用户点击后聚焦唯一原生编辑器；不改草稿 |
| 任务详情 | 用户点击后打开唯一原生 plan pill；不存在则禁用 |
| 待确认 | 只滚动定位第一张有效卡片，绝不代替允许/拒绝 |
| 最新回复 | 滚动定位最新可见 `model-response`，不复制或重写正文 |
| 复制回复 | 复用最新回复唯一原生复制按钮；检测到生成时禁用，不声称复制成功 |
| 停止 | 仅在真实用户点击工作台按钮后，点击唯一可用原生停止按钮 |

所有动作需 `event.isTrusted`；定时刷新不会点击原生控件、切模式或发送消息。只有自身 DOM 与运行时对象发生写入，无网络、存储、正文日志。卸载会移除工作台、断开观察器、清除定时器。

## 当前页面与后续启动

当前页面已经通过 CDP 热加载；未重启 Gemini。**单次热加载不承诺跨刷新持久化**，正在运行的旧启动器仍嵌入旧脚本。

已构建独立 `Gemini-Workbench.exe`，其 `launcher.zig` 同时嵌入原审批脚本与工作台，沿用已有的精确 origin、回环 CDP、版本校验和单实例保护。

后续使用：

1. 在空闲时退出旧增强启动器（不要在任务执行期间替换）。
2. 运行 `Start-Original-Workbench.cmd`。
3. 使用原安装和已有登录。不能与旧增强启动器同时运行。

新启动器初始化时会按原有约定先卸载旧实例，审批模块以手动模式重新安装。Ctrl+C 会卸载两个增强脚本，但不关闭 Gemini 或 CDP 端口。只有退出 Gemini 才关闭该调试监听。

原 `Gemini-Enhanced.exe`、`Gemini-Enhanced-Release.exe` 和旧启动命令均未覆盖。Python 旧加载器不包含工作台，行为保持不变。

## 回退

当前文档可在调试上下文执行：

```js
window.__geminiWorkbenchV1?.dispose?.()
```

它仅移除工作台，不修改原审批模块模式。后续若不使用新版，关闭工作台启动器并改用 `Start-Original-Enhanced.cmd`。不必还原 ASAR 或账号数据。

## 验证

```powershell
# 当前机器的 NODE_OPTIONS 含无效路径；只在本次测试进程清空，不修改系统设置。
$env:NODE_OPTIONS=''
node --test windows_debug/test_auto_allow.cjs windows_debug/test_ui_workbench.cjs
python -B -m unittest discover -s windows_debug -p test_run_auto_allow.py -q

Push-Location windows_debug
zig test launcher.zig -lc -lwinhttp -liphlpapi -lws2_32 -lshell32 -lntdll -O ReleaseSafe --cache-dir .zig-cache --global-cache-dir .zig-global-cache
zig build-exe launcher.zig -lc -lwinhttp -liphlpapi -lws2_32 -lshell32 -lntdll -O ReleaseSafe '-femit-bin=Gemini-Workbench.exe' --cache-dir .zig-cache --global-cache-dir .zig-global-cache
Pop-Location
```

真实页面已验证：安装、单实例、卸载/重装、模型快捷入口打开原生菜单、320px 宿主宽度无横向溢出、草稿不变、审批模式不变。未发送测试消息、未点击允许/拒绝、未实际测试停止正在运行的任务或向剪贴板复制用户回复；这些动作由离线 fixture 覆盖，不冒充真实运行证据。

New task 的位置、干净路径、账号前缀、非可信事件阻断、草稿/运行状态离开确认均有离线测试。当前页面只验证入口及链接，没有替用户点击并离开当前会话；实际模式进入仍受服务器权限及版本影响。新建会导致网页导航，若当前仍使用旧启动器，导航后需使用新版启动器才能持续提供工作台。

## 尚未实施

- Chat/Task 切换与独立深度选择：未确认安全原生入口，不伪造选择状态。
- 每轮服务端模型/深度快照、文件差异摘要：需要稳定数据来源，不从 DOM 猜测。
- 全局命令面板和快捷键：本批不添加，避免干扰 Quill/输入法及已有快捷键。
- 侧栏、项目系统和整体主题重构：不在本批范围。
