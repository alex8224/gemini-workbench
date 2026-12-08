# Windows Gemini CDP 只读取证

## 副本与隔离

- 原版：`/app-1.24.1`，原主进程 PID 30716，未停止或修改。
- 测试副本：`/windows_debug/app-1.24.1`，当前主进程 PID 11684。
- 独立用户目录：`/windows_debug/profile`，未复制原账号数据。
- CDP 实际监听：`127.0.0.1:9222`，归属 PID 11684；未监听 0.0.0.0 或外网地址。
- 副本内 ASAR 仅 `src/main.js` 内容改变：放行固定 `--remote-debugging-port=9222` 且要求显式回环地址参数，其余原有限制保留。
- 首次启动因 ASAR 头摘要校验失败退出；随后只同步副本 EXE 的 64 字符期望摘要，未改完整性校验代码。EXE 同长、61 字节差异且均在该摘要范围；副本签名可能失效。
- 创建脚本：`/oxygen_protocol/scripts/prepare_windows_debug.py`。
- 未使用 hook、未关闭沙箱/网页安全、未执行审批点击、未读取 Cookie/token/存储或聊天正文。

## CDP 目标

- `https://gemini.google.com/app`：主页面。
- `app://bundle/src/top_bar/top_bar.html`：本地顶栏。
- 初次检查时隔离主页面未登录、无审批卡片；用户随后展示卡片，以下补充记录对应后续页面状态。

## 真实输入区域 DOM

当前主页面以下元素各匹配 1 个：

```css
input-container
input-area-v2
rich-textarea .ql-editor[role="textbox"]
```

编辑器 aria-label 为“为 Gemini 输入提示”，受语言影响，不建议作为首要选择器。

输入正文层级：

```text
input-area-v2
  ... fieldset.input-area-fieldset
    div.text-input-field.with-toolbox-drawer
      ... [data-test-id="textarea-inner"]
        [data-test-id="textarea-wrapper"]
          rich-textarea
            div.ql-editor[role="textbox"]
```

候选控件区：`input-area-v2 .input-buttons-wrapper-bottom`；上传/工具区为 `toolbox-drawer` 相关容器，模式按钮有 `[data-test-id="bard-mode-menu-button"]`。

避免匹配单独 `[contenteditable=true]`：Quill 同时创建 `.ql-clipboard`，会误选隐藏编辑区。不要依赖 `ng-tns-*`、`_ngcontent-*` 或 Angular 生成编号。

## 已读取事件元数据

- 编辑器：keydown（capture 和 bubble）、compositionstart/end、paste、focusin/out 等。
- input-area-v2：animationend、inlineUpgradeBannerAction、micOpened。
- input-container：clickOutside、micOpened、resizeObserver。
- 对应已加载应用脚本 ID 20（CDP 会话局部标识），主包约 5,890,940 字符、11,036 行。
- 编辑器 keydown capture：CDP 0-based line 9799、column 338；paste：line 9673、column 459。
- Angular 通用事件包装器：line 5715、column 277；仅包装器位置，不是业务审批函数。
- 生产页没有 `window.ng.getComponent` 调试接口。

## 后续确认卡片取证

用户展示卡片后，通过同一回环 CDP 只读检查。未点击、dispatch 事件、调用业务处理函数、修改 disabled 或读取命令/聊天正文、Cookie、存储及请求载荷。

### 实测选择器

| 目标 | 选择器 | 当前命中数 |
|---|---|---:|
| 卡片组件 | `remy-confirmation-card-v2` | 7 |
| 主动作按钮 | `remy-confirmation-card-v2 gem-button.primary-button button` | 7 |
| 次动作按钮 | `remy-confirmation-card-v2 gem-button.secondary-button button` | 7 |
| 可用主动作 | `remy-confirmation-card-v2 gem-button.primary-button button:not(:disabled)` | 1 |
| 可用次动作 | `remy-confirmation-card-v2 gem-button.secondary-button button:not(:disabled)` | 1 |

其中三张卡片的动作标签为“允许/不允许”或“Allow/Don't allow”；前两张禁用，第三张可用。其余卡片标签未导出，不能将所有 primary-button 都泛称为“允许”。实际使用需限定目标卡片并核对按钮标签，不应全局取第一个结果。

结构：`remy-confirmation-card-v2 > gem-banner.remy-confirmation-card-v2 … .button-row > .button-group > gem-button.primary-button/secondary-button > button`。本版本 V2 按钮实测没有 `data-test-id`，不要误用旧组件模板中的 `[data-test-id="primary-button"]`。

### 禁用原因

模板表达式为 `disabled = Fx() || !!action.isDisabled`。禁用按钮同时具有原生 `disabled`、`aria-disabled="true"`、宿主 `gem-button-disabled` 和 `pointer-events:none`，不是单纯视觉样式或覆盖层。

只读查看按钮监听器闭包及其 Angular 视图中的组件布尔状态：

| 状态 | 旧卡片一 | 旧卡片二 | 当前卡片 |
|---|---|---|---|
| `isLastTurn()` | false | false | true |
| `Fx()` | true | true | false |
| 认证处理中 `Aa()` | false | false | false |
| 已处理/去重 `qG()` | false | false | false |
| 已选动作 `Ea()` | false | false | false |
| 有子代理会话 | false | false | false |
| 子代理阻塞标记 | false | false | false |
| 需代理认证 | false | false | false |
| 允许/拒绝的 `action.isDisabled` | false | false | false |

因此两张旧卡片因不属于最后一轮而统一禁用；不是动作项自身禁用或认证等待。一般情况下 Fx 还考虑认证中、已处理、已选动作和子代理阻塞，不能把所有禁用一概归因于历史轮次。

### click 业务链

`gem-button` 宿主上有实际 click 监听器，非 capture；内层原生 button 未发现直接 click 监听器。允许和拒绝均经框架包装器进入 V2 组件 `_.ZXf.zS(action)`：

```text
原生 button 的 click 冒泡至 gem-button
  → 性能/事件包装器
  → Angular 事件包装器
  → gTf（主动作）/ fTf（次动作）的模板回调
  → _.ZXf.zS(action)
      guard: !Fx() && !action.isDisabled
      output 分支: UXf(this,true) → action.emit(action.output)
      userQuery 分支:
        必要时认证（本次目标 requiresAgentAuthentication=false）
        → UXf(this,true) 标记已处理/去重
        → YXf(this,action.userQuery)
          有子代理: Eb.lDa(...)
          无子代理: 等待 Sa.Aj / Sa.fAa 均为 false → Sa.sendRequest(h)
```

本次目标两动作均 `hasOutput=false`、`hasUserQuery=true`、无子代理、无需代理认证，因此静态可确定对应 userQuery → 普通 sendRequest 分支。未读取 userQuery 的实际内容或发送请求；这是已注册监听器、闭包和源码的只读追踪，不是点击后的动态调用栈或后端执行成功证据。

### 源码定位

业务 bundle：`BardChatUi.en_GB.O-3IGYAzs2c.2018.O`，8,961,100 字符；本次 CDP scriptId 904（非永久标识）。UTF-8 源码 SHA256：`46a4cfd01ca58ecc4ec6a3f93aa173d78dee35a5f775bfed44652f58e7cd97ea`。

下表行列均为 1-based：

| 内容 | 行:列 |
|---|---|
| fTf 次动作模板，click/disabled 绑定 | 3184:1 |
| gTf 主动作模板，click/disabled 绑定 | 3185:1 |
| UXf 已处理状态更新 | 3546:234 |
| YXf 请求分支 | 3548:1 |
| YXf 内 `Sa.sendRequest(h)` | 3549:270 |
| V2 `qG` | 3555:270 |
| V2 `Fx` | 3555:454 |
| V2 `zS` | 3568:480 |

实际 DOM click 包装器在另一个脚本（本次 scriptId 676），CDP 0-based 10721:498，即 1-based 10722:499；该位置不是业务 handler。已通过其闭包逐层读取到上述 fTf/gTf 模板回调，未调用包装器或 zS。

调试副本及回环端口继续保留；取证结束应退出测试副本，避免长期保留高权限 CDP 入口。原版未修改。
