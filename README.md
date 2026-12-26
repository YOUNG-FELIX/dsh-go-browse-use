# dsh-go-browse-use

把桥接服务塞进 dsh-go 引擎，让助手在对话里直接驱动手机上的浏览器 —— Firefox 与支持扩展的 Chromium 系（Vivaldi / Edge 等）都行。输出是同一个 `browser` 工具。

## 它解决什么

没有这个插件时，每次要用桥接都得：

```bash
cd /root/workspace/bb && node bb.js text
```

有了它之后，开关打开时桥接随引擎自启，助手直接调 `browser` 工具：

```
browser({ action: 'tabs' })
browser({ action: 'text', tab: '3' })
browser({ action: 'click', selector: '#submit' })
```

用户不用碰命令行，也不用给每个人写脚本。

## 三块东西

| 组件 | 位置 | 作用 |
|---|---|---|
| 服务核心 | `bridge/bridge.cjs` | HTTP + 长轮询 + 配对 + 吊销。CommonJS，可独立 `node bridge.cjs` |
| 插件入口 | `lib/index.js` | 起服务、注册 `browser` 工具、画面板与胶囊 |
| 浏览器端 | 单独的 `dsh-go-browse-use-1.16.0.xpi` | 装进 Firefox，主动 poll 到 127.0.0.1:8790 |

## 端口

**8790**。不用 8765 是因为 Mika 的 MCP 服务已经占了 8765。

## 开关（默认关）

桥接要占本地端口、让扩展一直长轮询，所以**默认关闭**，不常驻。

- 面板里第一块就是开关按钮：「打开桥接 / 关闭桥接」
- 助手也能开关：`browser({action:'on'})` / `browser({action:'off'})`
- 关掉会立刻 `close()` 监听，8790 端口释放；扩展下次轮询失败后按退避停试
- 开关状态落在 `$DSH_HOME/dsh-go/browser-bridge/enabled.json`，重启引擎后保持
- 改动 `enabled.json` 之外的东西都要重启引擎才生效

## 首次使用

1. 引擎里装好本插件、重启引擎（`lib/` 改动必须重启才生效）
2. 面板（插件入口 → 浏览器桥接）里点「打开桥接」，读配对码，或让助手调 `browser({action:'paircode'})`
3. Firefox 装 `dsh-go-browse-use-1.16.0.xpi` → 扩展图标 → 状态页输配对码
4. 之后自动重连，不用再配；不用时把开关关掉

## 状态语义

| 面板状态 | 含义 |
|---|---|
| 已关闭 | 开关关着，端口没监听（默认就是这个） |
| 桥接没起来 | 开关开着但服务没起来，端口可能被占 |
| 浏览器待配对 | 服务在跑，但没有任何实例配对过 |
| 已连接 · N | 正常，已服务 N 条命令 |
| 浏览器离线 | 配过对但心跳断了（Firefox 关了，或后台页被系统挂起） |

## 快照与稳定引用（省上下文）

`browser({ action: 'snapshot' })` 返回当前页**可交互元素**的精简清单，不是整页 HTML，
也不是截图：

```json
{ "count": 6, "truncated": false,
  "items": [ { "ref": "e1", "role": "searchbox", "name": "搜索网页" },
             { "ref": "e2", "role": "link", "name": "第一个链接", "href": "https://a.example/x" },
             { "ref": "e3", "role": "button", "name": "发送" } ] }
```

- 元素会被打上 `data-bb-ref="eN"`，之后 `click` / `fill` / `wait` / `query` 的
  `selector` 直接写 `aria-ref=e3`（或 `e3`、`[data-bb-ref="e3"]`）
- 为什么这么做：一屏截图 100KB+ 进上下文，手机上视口还只有 400×400；
  快照只挑能点的元素，几十行就够
- 引用**每刷新一次重新编号**；页面结构变了要重新 `snapshot`
- 思路来自 `remorses/playwriter` 的 `screenshotWithAccessibilityLabels()` +
  `aria-ref` 选择器

## 导航会先探活（避免把标签弄没）

`browser({ action: 'goto', url })` 走 `nav.goto`，和以前不一样的两点：

1. **原地跳转**，不再新建标签（以前映射到 `tab.open`，每跳一次多一个标签）
2. **先 `nav.probe` 探活**：HEAD 失败再试 no-cors GET，两次都失败就取消跳转、
   保留当前页

第 2 点是踩出来的：`patents.google.com` 在这台机器上不可达，直接
`location.href=` 会让导航挂住，后台页等不到 load，Android 把渲染进程回收，
**整个标签消失**，之后所有命令都 504。不可达域名不是「报个 404 原地不动」，
是直接杀标签。

## 诊断日志（扩展侧落盘）

以前 `note()` 只 `console.log`，后台页被系统挂起后日志全丢，事后无法复盘。
现在写 `browser.storage.local` 的 `bb.diag`（环形 200 条，单条 ≤300 字）：

```
browser({ action: 'raw', text: 'diag.log' })    # 看最近几十条
browser({ action: 'raw', text: 'diag.clear' })  # 清空
```

## 补齐的交互动作（1.8.0）

对着 Tencent/BrowserSkill 的工具面（约 57 个）补了 9 个手机场景真正用得上的，剩下的（emulate / video / window_resize / hover）场景太少，不做。

| 动作 | 干什么 | 为什么需要 |
|---|---|---|
| `press` | 在元素上按一次键（Enter/Tab/Escape…），Enter 会补一次 `form.requestSubmit()` | 手机没有物理回车键，搜索框、登录框多半要 Enter 才提交 |
| `select` | 选 `<select>` 的下拉项（按 value / label / index） | `fill` 对下拉框无效 |
| `scrollto` | 把某个元素滚到视口中间 | 原来只能整屏滚，长页面找元素靠猜 |
| `waitfor` | 等条件成立：selector / text / gone / url | 替代盲等，慢站点不会读到旧页面 |
| `dialog` | 接管 alert/confirm/prompt：记录 + 按策略应答 | 原生弹窗会同步阻塞页面，注入跟着卡死 |
| `help` | 在页面上放一条「请你接管」横幅，等用户点「继续」 | 登录、验证码只能人做；手机侧的 `handoff` 管不了浏览器里那一步 |
| `observe` | 一次返回 info + snapshot（可选截图） | 少一次往返就少一次「后台页被挂起」的风险 |
| `back` / `forward` | 前进后退，优先 `tabs.goBack`，退化到 `history.back` | 原来只能靠 eval |

授权级别（**1.13.0 起没有审批了**，这条只是历史说明）：

- 免授权：`scrollto`、`waitfor`、`help`、`mark`、`unmark`（只动滚动、等条件、放横幅、改标题）
- 按站点授权 1 小时：`press`、`select`、`dialog`、`observe`、`back`、`forward`、以及原有的读取类
- 每次都要现问：`eval`、`cookies.jar`

配色：被控制标签的 ▲ 标记、以及 `help` 横幅都用 DeepSeek 主题蓝 `#4D6BFE`，没有沿用别人的橙色。

## 怎么知道「现在动的是哪个标签」（1.8.0）

手机上没有分屏也没有侧栏，操作和画面对不上是最费劲的地方。不做页面里的浮层（会挡内容），只做两件不打扰的事：

**① 被控制的标签自己挂标记** —— 只要有一页被读过/点过，它的标题前面多一个 `◆ `，favicon 换成一个橙点，切标签时一眼能认出来。SPA 反复改标题也会被挂回去（只观察 `<title>` 节点，开销可以忽略）。标记只改 DOM，**刷新就还原**；想提前擦掉：

```
browser({ action: 'raw', text: 'mark' })      # 重新打一次
browser({ action: 'raw', text: 'unmark' })    # 擦掉全部
```

`tabs.list` 的每一项多了 `controlled: true/false`。

**② 每次工具返回自带定位行** —— 页面类动作（text/html/links/query/snapshot/meta/eval/click/fill/scroll/wait/shot/goto）成功后在末尾追加：

```
── 当前标签（tab 3）：Example Domain — https://example.com/
```

`page.info` 是免审批的轻量命令，取不到就不加，不拖慢主流程。

## AI 不抢你的前台（1.9.0 起）

### AI 用自己的标签

以前所有命令都落在「当前活动标签」上 —— 你正看着哪个页面，AI 就动哪个，于是两边打架。现在改成：

**扩展自己占一个「AI 专用标签」，所有命令默认落在它身上。**

挑选规则（`pickAgentTab()`）：

1. 上次用的专用标签还在 → 继续用
2. 否则从**非活动标签**里挑一个可注入的（`http(s)` / `file` / `about:`），**不动你正在看的那一个**
3. 只剩你正在看的那一个能用 → 就用它（这时没法避免抢前台，但至少不新建标签）
4. 一个可用的都没有 → 新开一个 `about:blank`（后台开，不切前台）

于是你可以一边看 AI 正在操作的那一页，一边切到别的标签干自己的事，互不干扰。

手动控制：

```
browser({ action: 'agent' })                 # 现在挑一个专用标签
browser({ action: 'agent', op: 'use', tab: '5' })  # 指定用某个标签
browser({ action: 'agent', op: 'release' })   # 放弃专用标签，下次重挑
```

`tabs.list` 的每一项多了 `agent: true/false`（是不是 AI 的专用标签）和 `glowing: true/false`（是不是正挂着光效）。

截图也改成不抢前台：拍完立刻把你原来在看的标签切回来。

### 正在用的那个标签：标签栏上的动画标记（1.12.0）

**先说清楚浏览器的硬限制**：标签栏本身是 `chrome://` 内部界面，扩展**改不了它的样式** ——
不能给那个标签加边框、加光晕、改背景色。任何声称能做到的方案都是在骗你。

但**favicon 是页面自己的**，浏览器会把它画在标签上。所以能做的、也是唯一真能落在「1 号位」的：

**给 AI 正在用的那个标签换成一个 32×32 的动画 GIF favicon**（蓝色短线环绕 + 呼吸白心，16 帧循环），
浏览器会把它画在标签栏那个标签的图标位置，动画也跟着动。

```
  标签栏：
  ┌──────────────┐ ┌──────────────┐ ┌────────────────────────┐
  │ dsh-go-brow… │ │ 搜索结果 - … │ │ ◎  促智药奥拉西坦研究进展 │  ← 动画 favicon
  └──────────────┘ └──────────────┘ └────────────────────────┘
                                          ↑
                              浏览器自己画的 favicon 位置
```

- 16 帧循环，短线环绕 + 中心白心呼吸，主色 DeepSeek 蓝 `#4D6BFE`
- 别的标签（用户自己的）用**静态**小圆点，只表示「这个页面被碰过」
- 标题前缀 `◆ ` 保留（比图标更容易一眼认出来）
- **不需要任何命令，自动开** —— AI 碰过的专用标签自动带动画

### 动画 favicon 在两种内核上的差别（1.14.0 修正）

**Chrome / Chromium 不渲染动画 GIF —— 只画第一帧**，剩下全丢。这是 Chromium 的老 bug
（[crbug 19731](https://code.google.com/p/chromium/issues/detail?id=19731)），一直没修。
所以 1.12.0 那个 GIF 在海泰浏览器上其实**是一张静止的图**。

1.14.0 改成按内核分两份实现（`ext/mark.js` 与 `cr/mark.js`，两边只差一个常量）：

| 内核 | 做法 | 效果 |
|---|---|---|
| Firefox | 直接用动画 GIF（Firefox 支持渲染） | 会动，零额外开销 |
| Chromium | 帧序列：页面内每 90ms 换一次 `<link rel=icon>` 的 href，逐帧播 12 帧 PNG | 也会动，代价是每帧一次 DOM 操作 |

两份的帧内容完全一样（12 帧 16×16 PNG，共 3648 字符 base64），`build.mjs` 有守卫：
`mark.js` 两份必须不同，否则构建失败。

### 页内的光条 / 光环：默认关（1.12.0）

1.9.0 / 1.10.0 那两样（网页顶边的流动光条、页面左上角的呼吸光环）画的是**网页正文区**，
也就是图里的 **2/3 号位**，不是标签栏。既然你要的是 1 号位，这两样**默认关掉了**：

- 页内顶边光条（3 号位）：`browser({ action: 'bar' })` 才会画，`on: false` 撤掉
- 页内呼吸光环（3 号位）：`browser({ action: 'ring' })` 才会画，`on: false` 撤掉

想要更接近 1 号位的观感：**用动画 favicon**，它是唯一真落在标签上的。

### 标签组「收纳」（1.14.0，借鉴 Playwright 扩展）

Playwright 扩展（Microsoft 官方）把 AI 正在用的标签**收进一个标签组**，看起来就像被藏起来了。
这个思路我们抄了过来，但**只在桌面浏览器成立**：

| 浏览器 | `tabs.group` / `tabGroups` | 能不能收纳 |
|---|---|---|
| Chrome 桌面 | 88 / 89 起 | ✅ |
| Firefox 桌面 | 138 / 139 起 | ✅ |
| Chrome Android | `tabs.group` 明确「isn't supported yet on Android」 | ❌ |
| Firefox Android | 全部 `false`（连桌面版都还没上） | ❌ |

**手机上做不了** —— 不是我们不写，是浏览器根本没这个 API。
所以移动端调这个命令会拿到一句清楚的说明，而不是报错。

桌面上的用法：

```
browser({ action: 'group', op: 'group' })     # 收进标签组（组名「DSH · AI」）
browser({ action: 'group', op: 'collapse' })  # 折叠组 —— 标签藏起来，只剩组标题
browser({ action: 'group', op: 'expand' })    # 展开
browser({ action: 'group', op: 'ungroup' })   # 从组里拿出来
browser({ action: 'group', op: 'status' })    # 看当前组状态
```

从 Playwright 那边一并借鉴的：

- **拖动重试**：用户正拖标签时浏览器会拒绝 `group()`，按 0/100/200/400/800ms 退避重试
- **残留组清理**：浏览器重启/扩展更新后旧组会一直占着标签栏，启动时把标题是 `DSH · AI` 的旧组解散掉
- **组名去重**：已经有同名组就自动加序号，不撞名
- **连上就打绿勾**：`✓` 角标表示桥接通了（没配对时是 `!`），一眼能看出状态

## 完全权限：不再有任何审批（1.13.0）

以前每换一个站点读一次页面就要点一次「允许」，很烦；后来加了「宽松模式」，还是留着 `page.eval` 每次问、以及一整套授权表/待批队列/授权文件。**现在整套拆掉了 —— 没有任何审批。**

| 命令 | 1.12.0 | 1.13.0 |
|---|---|---|
| `read`（正文/链接/快照/元数据） | 默认直接执行 | 直接执行 |
| `nav`（goto/back/forward） | 默认直接执行 | 直接执行 |
| `act`（click/fill/press/select/dialog） | 默认直接执行 | 直接执行 |
| `shot` / `history` / `bookmarks` | 默认直接执行 | 直接执行 |
| `net`（fetch，用浏览器身份带 cookie 取数） | 默认直接执行 | 直接执行 |
| `cookies.jar`（导 cookie 真值） | 直接执行 | 直接执行 —— **值落盘 `jar.json`（0600），回模型的只有 `{host,count,names,bytes}`，一个字的值都不进上下文** |
| `page.eval`（页面里跑任意代码） | **每次问** | **也直接执行** |
| 未登记的命令 | 问 | **也直接执行** |

拆掉的东西：插件的 `tools/pre-execute` 审批闸、`approvalChannelUsable`、`approvedCalls`、`mode.json` 宽松开关、`strict` 标记；桥接的待批队列（`grants.ask` / `grants.enqueue` / `deferToQueue`）和 `APPROVAL_REQUIRED` / `APPROVAL_EXPIRED` 分支。

理由：浏览器操控本身没有破坏性，而且**结果已经脱敏**（扩展侧 `redact.js` 掩掉身份证/银行卡/手机号/邮箱/口令/JWT/私钥，桥接侧 `scrubSecrets` 再兜一层删掉 `value/pairs/cookie/set-cookie` 字段）。剩下的两道数据保护**没有跟着拆**：

- **cookie 真值永不出桥接** —— `cookies.jar` 的值写 `jar.json`（0600），回模型的只有元数据
- **正文超阈值就转发到文件** —— 大块正文落盘，只回路径和行数，不进上下文

要更严的管控，用 `fetch` 代替 `page.eval`：前者用浏览器的身份发请求，cookie 由浏览器自己带，值不经过任何一层。

## 体感慢：命令不再白等一分钟（1.13.0 扩展 1.16.0）

实测发现一串命令的耗时全是 40~60 秒的整数倍 —— 不是页面慢，是**命令在桥接队列里干等扩展来取**。
根因：Android 会冻结扩展的后台页，扩展的轮询退避到 60 秒一次；而命令照样等满自己的超时窗口。

三处一起改：

1. **扩展侧**：轮询退避上限从 60 秒压到 20 秒（失败 8 次以上时），桥接关着时也不至于把电耗光
2. **桥接侧**：命令下发前先看心跳 —— 超过 40 秒没动且当前没在轮询，**立刻**返回
   `{ok:false, code:'SUSPENDED', idleSec}`，不再等满 16 秒；从没连上过扩展时只等 5 秒
3. **插件侧**：碰上「扩展被挂起」的信号，最多等 75 秒让系统把它唤醒（每 3 秒探一次），
   醒不了就明说「扩展还被系统冻着，把浏览器切到前台晃一下」—— 不再干等，也不再假装成功

面板底部的日志会标出慢在哪：

```
20:45:09 … nav.goto ⏳48.2s     ← 队列里等了 48 秒（扩展在睡觉）
20:45:12 ✓ page.text ⏱0.3s      ← 扩展自己执行只用了 0.3 秒
```

`⏳` 是排队时长，`⏱` 是执行耗时。两个数一摆出来就知道该怪谁。

## 1.14.0（扩展 1.16.0）：命令不再重复执行，截图能到模型了

这一轮是审计后的集中修复，插件与扩展要一起升：

1. **命令不会再被执行两遍**：桥接把「在轮询」和「有命令在执行」拆成两个状态，
   执行超时报 `TIMEOUT`（插件不重发），只有真挂起（`SUSPENDED`）才走唤醒重发；
   扩展侧再加一道已执行命令 id 去重，重发件直接拒绝。
2. **自动配对按钮修好了**：面板点「自动配对」现在是给桥接开一个 2 分钟窗口，
   不再自己换一枚令牌然后丢弃（那会把扩展的首次自动配对堵死）。
   `/pair` 同时收紧：自动配对只认扩展 Origin，配对码猜错 5 次锁 1 分钟。
3. **超时预算统一成一张表**：工具 120s ≥ 插件 90s ≥ 桥接 90s ≥ 页内执行
   （eval ≤30s、help ≤90s）；扩展主循环加 100s 看门狗，一条命令卡住不再堵死整个桥。
   `page.help` 等待上限随之改为 90s。
4. **截图走文件了**：桥接侧把截图 base64 落盘成图片文件，工具只回路径 + 尺寸，
   不再被文本截断切成不可解码的残片；截图切标签恢复进了 finally，出错也不会把用户留在 AI 标签上。
5. **补齐动作映射**：`emails` / `phones`（抽页面联系方式）、`tabopen` / `tabclose` /
   `tabactivate` / `tabreload` / `tabget`（标签管理）、`diag` / `diagclear`（扩展诊断日志）
   正式进工具，不用再靠 `raw` 绕；`text` 支持 `offset` 分页续读；
   `fetch` 加 `save=true` 走桥接 jar 代取落盘（二进制安全，只回路径）。
6. **版本协商**：扩展低于 1.16.0 连上时，面板与 `status` 会提示版本过旧。
   `/health` 改为分级：没令牌只给公开版（不含操作日志）。
7. **清理**：1.13.0 已决定不要的审批 machinery（授权表/待批队列/面板待批区）
   这次从代码里真正删净；扩展设置页换了新样式（CSS 变量 + 深色模式跟随系统）。

## 面板底部：操作日志（代码块）

面板最下面是一块**代码块**（跟对话里 ```text 代码块一样：等宽、深底、有边框），显示最近的操作记录：

```
20:45:09 ✓ page.text
20:45:12 … nav.goto ⏳48.2s
20:45:30 ✗ page.click · 没有扩展连上来过：浏览器没开，或扩展没配对
```

- `✓` 成功 / `✗` 失败（后面跟原因） / `…` 已下发但结果还没回来
- `⏳` **排队时长**：命令在桥接队列里等了多久（扩展被系统挂起时会很离谱）
- `⏱` **执行耗时**：扩展自己执行了多久
- 最新的在最上面，桥接侧保留最近 200 条，面板只显示最近 12 条
- 高度定死，面板不会被它撑长；要看更多就滚动

## 动作回包带实证（1.10.0）

以前所有动作都回 `ok: true` + `data: null` —— 做成没做成、分不清。这次改成**每个动作都带能核对的字段**，找不到元素一律 `ok: false`：

| 动作 | 回包里的实证 |
|---|---|
| `click` | `hit`（命中几个）、`tag`、`text`、`href`、`beforeUrl`、`afterUrl`、`navigated`、`dispatched` |
| `fill` | `hit`、`before`、`after`、`valueAttribute`、`changed`、`submitted` |
| `press` | `hit`、`key`、`code`、`tag`、`focused`、`prevented`（被页面吃掉就说明这次按键等于没按）、`submitted` |

找不到元素：`{ ok: false, error: 'not found: xxx', hit: 0 }` —— 不再是静默的 `ok:true`。

页面脚本压根没返回结果（比如脚本被 CSP 拦了）时，报明确的错：

```
页面脚本没有返回结果（执行被中断或页面拦截）
```

而不是当成成功。

## 历史：两份授权表必须对齐（1.10.0，1.13.0 已不需要）

插件按**动作名**记一张表（`ACTIONS`），桥接按**命令名**记一张表（`SENSITIVE`）。以前两份对不上：

- 桥接里 `if (!rule) return rpc(...)` —— **表里漏登记的命令直接静默放行**（与表头注释「宁可多问一句」正好相反）。
- 结果 `click` / `fill` 两边都没登记 = 免审批静默直通，能往任意输入框（含密码框、验证码框）填字，能点任意按钮（含删除、支付确认）。

现在：

1. 桥接表外命令一律按 `grant` 兜底（多问一句）。
2. `click` / `fill` 补进两张表，scope `act`、mode `grant`。
3. 插件里两份表来自同一份 `CMD_MAP`，启动时做一次自检：对不齐就写日志报出来。
4. 授权文件 `grants.json` 改成**热加载** —— 改完立刻生效，不用重启桥接（重启会掐掉正在等待的命令）。
5. 已有授权的到期时间**不会被后续调用缩短**：手动给 30 天的 `read@*` 不会被一次调用冲成 1 小时。

## 历史：弹不出审批框时怎么办（1.10.0，1.13.0 已经没有审批框了）

会话策略是 `never-ask`（本机 dsh-purge 默认）时，App 的原生审批框**根本不会弹**，`tools/pre-execute` 返回 `{kind:'ask'}` 会被直接判否，工具收到 `the user rejected tool "browser"` —— 用户其实一次都没点过。

插件现在会先探一下审批通道能不能用：

- **能弹** → 照旧走 App 原生弹窗（最顺）
- **弹不出** → 改走**桥接自己的待批队列**：请求出现在「浏览器桥接」面板的待批列表里，用户在面板上点「批准」即可。

面板本来就是处理授权的地方，不比原生弹窗差。**绝不会被静默执行** —— 桥接那一侧仍然是 grant 级，照样要有人批。

关掉光效：`page.unmark` 会一并把光效条和呼吸光环撤掉（它们和标记是同一块 DOM）。



和 `bar`（顶边流动条）可以同时开：一个是标签那一行在发光，一个是 `◆` 标记在呼吸。

## page.eval 怎么做的（扩展 1.11.0，AMO 零警告）

AMO 的 `addons-linter` 有一条规则叫 `DANGEROUS_EVAL`：源码里出现 `eval` 或 `Function`
构造器就会报一句「eval can be harmful」。它是**警告级，不拦审核**，但既然能干干净净
就没必要留着。

扩展 1.11.0 把求值这件事从 `background.js` 里搬出去了，两边各一份 `eval-host.js`，
对外接口一致（`__bbEvalHost(tabId, code, timeoutMs) -> { result } | { error }`）：

| | Firefox（MV2） | Chromium（MV3） |
|---|---|---|
| 怎么求值 | `tabs.executeScript({ code })` —— 浏览器自己去执行 | 页面主世界（见下） |
| 源码里有求值调用吗 | **没有** | 有，但只在 `cr/eval-host.js` |
| 进 Firefox 包吗 | 是 | **否** |

Firefox 这边根本不需要求值：`tabs.executeScript({code})` 本身就是「让浏览器执行这段代码」，
返回的最后一条语句的值就是结果。于是 Firefox 包里一个求值调用都不留，linter 直接干净。

Chromium 那边不一样：`scripting.executeScript` 只收函数（`func`），没有 `code` 参数，
要跑一段运行时才有的字符串就绕不开求值。所以那边分两步：

1. **主路**：往页面里插一个 `<script>`，它在页面主世界里跑（用户代码是拼进脚本文本的，
   由浏览器解析执行）。页面 CSP 严到连内联脚本都拦时这条路会失败。
2. **兜底**：在 `MAIN` 世界里求值，交给页面自己的 CSP 裁决（允许 `unsafe-eval` 就能用，
   不允许会明确报「这个站点的 CSP 禁止 eval」）。

**为什么不动 `background.js`**：`build.mjs` 有一条守卫 —— 两边的 `background.js` 必须
逐字节相同。为一条警告去破这条守卫不值得，所以差异全部收在平台专属文件里。
守卫也跟着改成两条：`background.js` / `config.js` 必须逐字节相同，
`eval-host.js` 两份必须**不同**（否则说明 Chromium 专用实现漏掉了）。

自检：

```sh
/tmp/lintenv/node_modules/.bin/addons-linter <解压后的 xpi 目录>
# errors 0 / notices 0 / warnings 0
```

## 两个 Firefox 包：公开上架 vs 自己托管（1.11.1 起）

AMO 按**扩展 id** 判重，一个 id 只能对应一个条目 —— 所以公开上架和「自己托管」
必须是两个不同的扩展、两个不同的 id。这就是为什么有两个包：

| 包 | 扩展 id | 传到哪 |
|---|---|---|
| `dsh-go-browse-use-1.16.0.xpi` | `dshgo-browse-use@dsh-go.local` | AMO 公开上架（新条目） |
| `dsh-go-browse-use-1.16.0-selfhosted.xpi` | `browser-bridge@dsh-go.local` | AMO「自己托管」那个已有条目下传新版本 |

两个包**内容完全一样，只差 manifest 里的 id 一行**（`diff -rq` 只会报 manifest.json 不同）。
所以走「自己托管」那条线的老用户升级后仍是同一个扩展，**不用重新配对**。

`build.mjs` 现在自动出这两个包：

```sh
node build.mjs
#   xpi           ...-1.12.0.xpi            公开上架用
#   xpi-self      ...-1.14.0-selfhosted.xpi  自己托管用
```

自己托管那个包的 id 写在 `build.mjs` 的 `SELF_HOSTED_ID` 常量里。

## Firefox 的扩展 id（1.11.1 起）

AMO 按**扩展 id** 判重，不是按显示名 —— 所以 `dsh-go-browse-use` 这个名字能不能用，
跟能不能上传是两回事。1.11.1 起（1.12.0 沿用同样的两个 id）：

| | 值 |
|---|---|
| 显示名 | `dsh-go-browse-use`（不变） |
| Firefox 扩展 id | `dshgo-browse-use@dsh-go.local`（自托管那条线是 `browser-bridge@dsh-go.local`） |
| Chromium 扩展 id | `lababfibcclecbkidodibadppiiicjbg`（由 `manifest.key` 决定，**不能改**） |

Firefox 换 id 的代价：**配对要重来一次**（令牌是按扩展身份存的，装了旧 id 的那个实例
和新 id 的不是同一个扩展）。Chromium 那边没影响 —— 它的 id 由公钥决定，
`build.mjs` 每次构建都会用 `verify-crx.py` 验一遍签名和 id 是否对得上。

「Duplicate add-on ID found」这个报错的含义：该 id 已经被 AMO 登记过
（提交那一刻就占位，不是等公开才占），所以再次以「新扩展」上传就会撞上。
两个选择：回到 Developer Hub 里那个已有的草稿继续传新版本，或者换一个新 id。

## 实测清单里的九条问题，1.12.0 修了六条

对应《浏览器控制问题清单-1.7.2实测.md》。逐条说结论：

| # | 问题 | 1.12.0 的处理 |
|---|---|---|
| 1 | 【高】`approvalChannelUsable()` 读错字段，never-ask 会话仍被判「能弹窗」 | **真凶，已修**。之前读 `approval.config?.policy`（**全局默认**），但会话级 never 是写在会话日志里的覆盖值 → 插件永远读到 "ask" → 以为能弹 → 返回 `{kind:'ask'}` → pipeline 按会话策略判否 → 「the user rejected tool browser」（用户一次都没点过）。现在读 `approval.effectivePolicy(session)` / `overrideOf(session)`；读不到就按「不能弹」处理，宁可让面板的待批队列多问一句 |
| 2 | 【高】挂起的超时文案不触发重试 | **已修**。桥接那句是「扩展**正在轮询**，但这条命令没在超时内返回」，插件正则里的「**不在**轮询」差一个字、语义还是反的 → 永远等不到重试。正则补上「没在超时内返回 / 页面可能被挂起」。桥接另回结构化 `code: SUSPENDED / TIMEOUT / NO_EXTENSION` + `retryable: true` |
| 3 | 【中高】goto 报超时但实际成功，重试导致重复开标签 | **已修**。导航类命令超时不重发（重发 = 多开标签）；改成先查一次 `tabs.list`，目标 URL 已在就报成功，并明确告诉调用方「不要再发一次 goto」。导航超时窗口 16s → 45s，桥接上限 45s → 60s |
| 4 | 【中】正文超 2KB 自动转发，模型看不到内容 | **部分改善**。加了 `file: true` 强制落盘（一个字都不进上下文，只给路径）；预览现在会跳过导航栏/页眉这类没用的行 |
| 5 | 【中】页面加载完成与命令返回之间没有同步点 | **已修**。`nav.goto` 加 `waitUntil: load / domcontentloaded / none`（默认 load），返回 `readyState / title / url / waitedMs / timedOut`。不用再 `sleep(4000)` |
| 6 | 【中】tab 参数不传时行为不明确 | **已修**。`AGENT_TAB` 现在落盘（`storage.local`）—— 后台页被系统挂起/回收后内存里的 id 就丢了，这才是「goto 建的标签和 text 读的标签对不上」的根因。`page.info` 额外回 `tabId / agent / active` |
| 7 | 【中】授权过期静默降级，看不出是授权问题 | **已修**。授权状态分三态 `granted / expired / none`，错误里带 `code: APPROVAL_EXPIRED / APPROVAL_REQUIRED` + `scope` + `site` + `hint`，文案明说「授权已过期」还是「还没授权」 |
| 8 | 【低】`valueAttribute:""` 容易误判 | 不是 bug（valueAttribute 是 HTML 初始值，fill 改的是 DOM property）。保留 `changed/before/after` 三个字段 |
| 9 | 【低】shot 超时 30 秒 | **已修**。桥接超时先看 `polling`：扩展不在轮询就立刻返回可重试错误，不等满 30 秒 |

**#2 里有一半是系统限制**：鸿蒙会冻结扩展的后台页，这个我们改不了 —— 只能让它醒来后重试。

## cookie：值能用来取数，但永远不进上下文（1.12.0 新增 `fetch`）

用户要的是「AI 能把带 cookie 的东西取回来给你，但 cookie 值本身不能进上下文」。做法：

**`browser({ action: 'fetch', url: '...' })`**

- 请求由**浏览器自己**发出（`credentials: 'include'`），cookie 由浏览器自动附上
- 扩展从头到尾没碰过 cookie 的值 —— 值压根没进过 JS 作用域
- 回包只有状态码 / 类型 / 字节数 / 正文；正文超 2KB 照旧落盘
- 按**站点**记一次授权（`net` scope），和读页面同级 —— 因为拿回来的就是登录后的内容

`cookies` 动作仍然只给元数据（name / length / 指纹 / httpOnly / sameSite），一个字的值都没有。

## 1.8.0 复测发现的四条，1.13.0 修了

| # | 问题 | 1.13.0 的处理 |
|---|---|---|
| 15 | 【中高】`net` 未授权时表现为「静默超时 30 秒」 | **已修（1.13.0 彻底不用授权了）**。之前 deferToQueue 分支 `await grants.ask()` 阻塞最长 120 秒，而调用方 16 秒就超时 → 「没授权」表现成「静默挂住」。1.13.0 把审批层整个拆掉，命令直接下发；另加「扩展挂起就立刻失败」的快速判定，不再白等 |
| 16 | 【中】POST 的 body 未按表单编码发送 | **已修**。`net.fetch` 的 body 长得像 `a=1&b=2` 就自动补 `Content-Type: application/x-www-form-urlencoded`，否则按 JSON；也暴露了 `headers` 参数让调用方自己指定。已存在的 Content-Type 不覆盖 |
| 17 | 【中】snapshot 被侧边栏筛选项挤爆 | **已修**。snapshot 现在**按 DOM 区域加权**：正文区（main/article/section）里的元素排前面，侧边栏/筛选容器（aside/nav/filter/sidebar/facet…）里的往后排，权重相同保持 DOM 顺序。另外加了 `scope` 参数（`scope=main` 或任意 CSS 选择器）直接限定区域；回包多一个 `total`（区域里一共多少个） |
| 17 连带 | `aria-ref` 页面重载即失效 | **已修**。所有动作的 selector 都支持 `text=文字` 定位（先找完全相等的，再找「包含且长度接近」的），文字定位不受编号失效影响：`browser({ action:'click', text:'促智药奥拉西坦研究进展' })` |

另外把清单 #4 的另一半也做了：**正文分段取** —— `page.text` 支持 `offset` / `limit`（按行切），回包带 `totalLines / hasMore / nextOffset`，可以一段一段把长文拿完，不用一次性塞满上下文。

## 分发（一个插件 + 两个扩展，全在 `dsh-go-browse-use/` 里）

```
dsh-go-browse-use/
├── README.md
├── plugin/
│   └── dsh-go-browse-use-1.14.0.tgz   插件本体（dsh plugin --profile web add 这个包）
├── firefox/
│   ├── dsh-go-browse-use-1.16.0.xpi            Firefox 公开上架用，需 AMO 签名后安装
│   └── dsh-go-browse-use-1.16.0-selfhosted.xpi  Firefox 自己托管用，同样需 AMO 签名
├── chromium/
│   ├── dsh-go-browse-use-1.16.0-chromium.zip   上架 CWS/Edge 用
│   ├── dsh-go-browse-use-1.16.0.crx            已签名 CRX3，Edge Canary 从文件装
│   └── unpacked/                              Vivaldi 选「加载已解压扩展」直接指这里
├── bridge/
│   ├── bridge.cjs                    引擎侧桥接（插件里已内置一份）
│   └── bb.js                          命令行客户端，调试用
└── src/
    ├── firefox/                       扩展源码（MV2）
    └── chromium/                      扩展源码（MV3 外壳 + polyfill，业务代码同一份）
```

同一个 xpi 发给任何人都行。**令牌不是写死在包里的** —— 每个安装实例首次运行
时用自己的配对码换一对唯一令牌，存在浏览器本地 storage 里。所以：

- 你装 = 你的令牌
- 别人装 = 别人的令牌
- 吊销其中一个不影响其他

配对码 6 位、10 分钟、一次性。所以别人拿不到你的令牌，你也拿不到别人的。

## 令牌存放

`$DSH_HOME/dsh-go/browser-bridge/tokens.json`（0600），配对码在 `paircode.json`。
面板里能逐个吊销，或一次全吊销。

## 安全模型

这一版的重点不是「加个密码」，是把**敏感数据挡在模型上下文之外**。

### 一、分三层，每层管不同的事

| 层 | 管什么 | 不过会怎样 |
|---|---|---|
| 扩展（Firefox 内） | cookie 只出门元数据，真值留在浏览器侧；敏感字段脱敏 | 拿到 `cookies.get` 也只有名字/长度/指纹 |
| 桥接（8790） | cookie 落盘、正文转发、二次脱敏 | 值和大块正文不进上下文 |
| 插件（DSH 内） | 不做审批（1.13.0 起完全权限） | —— |

**1.13.0 起没有审批层了**：所有命令一律直接下发。保护只剩「数据不出上下文」这一侧 ——
cookie 真值落盘、正文转发、字段脱敏。这三条不依赖审批，照常生效。

### 二、cookie 值永远不进上下文

- `cookies.get` 返回 **metadata-only**：`{name, length, fp, domain, path, secure, httpOnly, sameSite, session, expirationDate}`
  —— `fp` 是 FNV-1a 32 位不可逆短哈希，没有 `value` 字段
- 真值走内部命令 `cookies.jar`：扩展把全值交给桥接，桥接 `jar.absorb()`
  写进 `$DSH_HOME/dsh-go/browser-bridge/jar.json`（0600），回给模型的是
  `{host, count, names, bytes}` —— **只有名字和字节数，没有值**
- 需要带 cookie 取页面时用 `jar.fetch(url)`：桥接进程自己发请求、自己落盘，
  页面内容照样过转发与脱敏

### 三、命令分三级（历史：1.13.0 起不再据此拦人）

| 级别 | 哪些命令 | 行为 |
|---|---|---|
| `auto` | `page.info` `page.links` `page.meta` `cookies.get` `tabs.list` `tab.get` `ping` | 只有元数据，直接过 |
| `grant` | `page.text` `page.html` `page.query` `screenshot` `history.search` `bookmarks.search` `extract.*` | 1.13.0 起也直接过 |
| `call` | `cookies.jar`（导出 cookie 值）、`page.eval`（执行任意代码） | 1.13.0 起也直接过 |

这张表还留着，是因为它标明了每条命令「碰不碰敏感数据」——`cookies.jar` 和
`page.eval` 是仅有的两条能碰到凭据原值的通道，也是保护的重点。

### 四、审批层已经拆掉（历史说明）

1.11.0 之前插件注册 `ctx.on('tools/pre-execute', gate)`，敏感动作返回
`{kind:'ask', ...}` 走 App 原生弹窗；1.12.0 加了「宽松模式」让绝大部分命令
直接过；**1.13.0 把整套审批、待批队列、授权文件、宽松开关全部拆掉**。
面板里的「待批准的访问」列表也一并去掉了。

### 五、正文转发：大块内容落盘不进口袋

`page.text` / `page.html` 超过 2000 字节时，桥接把它写进
`$DSH_HOME/dsh-go/browser-bridge/forward/`，上下文里只留：

```
[已转发到文件，未进入上下文] <path>
N 行 / M 字节
首行：…
```

阈值可用 `BB_FORWARD_THRESHOLD` 调。

### 六、令牌有寿命、能轮换

- 令牌 TTL 默认 24 小时（`BB_TOKEN_TTL_MS`），过期自动清出表
- 扩展遇 `403` 自动 `POST /rotate` 换新令牌，旧令牌当场作废
- `/rotate` 失败才真要重新配对
- 面板能逐个吊销或一次全吊销

### 七、边界：这些做不到

- 只监听 `127.0.0.1`，不出本机；`Origin` 必须 `moz-extension://` 开头（防网页 CSRF）
- 脱敏降低暴露面，**不是加密**：掩码规则确定性，部分值可推回
- 没有审批层：**每条命令都真的执行了**。要更严的管控，别用 `page.eval`，用 `fetch`（浏览器自己带 cookie，值不经过任何一层）
- 扩展后台页会被 Android 挂起（实测 74 秒不轮询），这是链路稳定性短板，
  不是安全问题

## Chromium 版（Edge / Chrome / Vivaldi / Kiwi）

同一个桥接服务的第二个前端。产物两份：

- `dsh-go-browse-use-1.16.0-chromium.zip` —— 上传 Chrome Web Store / Edge Add-ons 用
- `browser-bridge-chromium/` —— 解包目录，Vivaldi 安卓「加载已解压扩展」直接选这个文件夹

和 Firefox 版的差别只有外壳，业务代码是**同一份 `background.js`**（构建时原样拷贝，不带任何 Chromium 分支）；
唯一的例外是 `eval-host.js`（求值宿主，见上面那节）—— 那份只在 Chromium 包里：

| 项 | Firefox 版 | Chromium 版 |
|---|---|---|
| Manifest | V2 | V3 |
| 后台 | 常驻后台页 `background.scripts` | Service Worker `bg.js` |
| 命名空间 | `browser.*` 原生 Promise | `polyfill.js` 把 `chrome.*` 的回调垫成 Promise |
| 注入页面 | `tabs.executeScript`（代码字符串） | `scripting.executeScript`（`inPage()` 已有的回退分支） |
| 执行任意字符串 | `tabs.executeScript({code})`（浏览器自己执行） | 页面主世界（`cr/eval-host.js`，不进 Firefox 包） |
| 工具栏 | `browser_action` | `action`（polyfill 做了别名） |
| 主机权限 | `permissions` 里写 `<all_urls>` | `host_permissions` 另开，且必须含 `http://127.0.0.1/*` |

**SW 被杀怎么续跑**：`background.js` 本来就注册了 `bb-keepalive` 闹钟（每 1 分钟）并在 `onAlarm` 里调 `loop()`；SW 被回收后闹钟把它唤醒，唤醒即重新 `importScripts` → 文件末尾的 `loop()` 自动续跑。长轮询本身有一次 20 秒的挂起 fetch，只要它在飞，SW 不会因空闲被回收。

**桥接侧要配合的**：`authOk` 现在同时认 `moz-extension://` 和 `chrome-extension://`；对扩展来源会回 `Access-Control-Allow-Origin`，并在带 `Access-Control-Request-Private-Network` 的预检里回 `Access-Control-Allow-Private-Network: true`。网页来源（带别的 Origin）仍然是 403，防 CSRF 的门没松。

**安装路径**：

- **Vivaldi 安卓**：菜单 → 扩展 → 管理扩展程序 → 右上角开「开发者模式」→「加载已解压扩展」→ 选 `browser-bridge-chromium` 文件夹。也可从 Chrome 应用商店装（需先在设置里开「桌面版网站」）。
- **Edge 安卓**：稳定版走官方移动扩展目录（需上架 Edge Add-ons 并单独申请移动端可用）；`Edge Canary` 可在「关于 Edge」连点版本号开开发者选项，或在 `edge://flags` 打开 `AndroidExtensionSearch` 后从商店搜索安装。
- **桌面 Chrome / Edge**：`chrome://extensions` 开开发者模式 →「加载已解压的扩展程序」→ 选解包目录。
- **Kiwi**：已停止维护，其扩展代码并入 Edge Canary；不建议作为分发目标。

**已知差异**：`file://` 页面注入需要在扩展详情里打开「允许访问文件网址」；`about:` 与商店页仍然注入不了（与 Firefox 版一致）。

## 配对：设置页直连（1.7.1）

设置页的配对不再经过后台 Service Worker 的消息通道——它自己 `fetch` 桥接的 `/pair`，拿到令牌直接写进 `storage.local`，然后发一条不需要回话的 `bb-reload` 让后台重读令牌、拉起轮询。

原因是 1.7.0 里那条链路有两个能把流程卡死的点：后台 SW 里 `fetch` 若被拦或挂起，`pair()` 永不 settle；设置页又在 `await` 后台的回话，于是按钮永远停在「配对中…」，连报错都没有。现在：

- 配对失败会直接显示桥接返回的原因（`paircode 无效或已过期` / `pair http 403` / `桥接 8 秒没回话`）
- `askBackground` 统一加 6 秒超时，消息通道再不回话也只会给出提示，不会钉死

已验证：错码报错、码用后即失效、真码走完全链路拿到令牌并写进 storage、桥接 `paired` 计数递增。

## 许可与分发

MIT License，全文见包内 `LICENSE`（Firefox / Chromium 包都在根目录，插件包是 `LICENSE.txt`）。
`package.json` 已标注 `"license": "MIT"`；源码文件头部写明版权与隐私边界，方便商店审核与后来人接手。

分发前自检（`node build.mjs` 会自动跑）：

1. Chromium 包的 `background.js` 必须与 Firefox 版逐字节相同（防止两套代码分叉）
2. 三处版本号必须一致（ext / cr / 待分发版）
3. CRX3 签名必须 `Verified OK`，且扩展 id 与 `manifest.key` 对得上（id 变了配对会全丢）
