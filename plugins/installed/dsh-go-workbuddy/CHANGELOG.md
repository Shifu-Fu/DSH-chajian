# 更新记录













## 1.9.22

**修切换区域后自动任务/模型面板不刷新。**

两个面板的 `data()` 原来只在打开时跑一次，区域切换后不会重新读取：
自动任务要等用户点一下开关才更新，模型列表可能停在旧区域甚至空白。

现在：
- 自动任务面板每 3 秒重新读当前区域配置；
- 模型面板每 3 秒重新拉当前区域模型列表；
- 切区时主动刷新 `wb-main` / `wb-accounts` / `wb-models` 三个面板；
- 有写入排队时暂停轮询回填，避免旧配置把刚点出来的乐观值弹回去。

## 1.9.21

**空池修复后立即刷新池内合计。**

启动修复「已启用但成员为空」的池之后，主动刷新该区域逐号积分缓存并刷新主面板，
不等到下一次 60 秒慢周期才显示合计。

## 1.9.20

**启动修复空池的延时兜底。**

`dshGo` 注入可能早于 settings 服务就绪，启动时的空池修复会拿不到配置。
现在启动 5 秒后再补一次 `syncAccountIds()`（幂等，已对齐时不写），
确保国际版/国内版历史上「已启用但成员为空」的账号池会在重启后自动补成员，
池内合计能显示。

## 1.9.19

**修「国际版开启账号池后没有池内合计」。**

根因：开启账号池只写了 `pool.enabled=true`，但 `pool.memberAccountIds` 还是空的。
空成员表示池里没有任何账号，`computePoolTotal()` 按设计返回 `null`，所以不显示合计。

现在：
- 从原生面板第一次开启账号池时，自动把本区域现有账号全部加入 `memberAccountIds`；
- 启动时会修复历史上「已开启但成员为空」的池（国内版、国际版都修）；
- 池内合计按区域缓存，国际版和国内版各算各的。

## 1.9.18

**修区域切换串数据，并把模型/账号切换改成不等配置写入。**

### 1. 切回国内版还显示国际版

原因有两个：
- `buildPatch()` 用全局 `region` / `accountId` 取数，异步请求返回时如果用户
  已经切区，旧区域的数据会晚到并覆盖新面板。
- 逐号积分缓存 `slowAcct` 是全局的，国内版和国际版共用一份。

现在 `buildPatch()` 在开头快照区域和账号，返回前再核对一次；期间切过区就
丢弃旧结果。逐号积分缓存按 `cn` / `global` 分开存，池内合计不会串区。
切区时主面板先清空旧区域的账号/积分，再异步加载新区域。

### 2. 自动任务、模型切换太慢

模型开关以前 `await writeRegionPath()`，要等 `settings.mutate` 2–3 秒。
现在和自动任务一样：本地先算好、立即回 patch，写入丢到后台串行队列。
切号也改成先切显示，账号钉选后台写。

### 3. 国际版 / 国内版账号池彻底分开

- `slowAcctByRegion.cn` / `.global` 两套缓存
- `uiPoolBySlot` 按区域保存
- 账号列表始终按 `region` 请求，旧区域结果不会覆盖新区域
- 配置里本来就是 `accounts.cn` / `accounts.global` 与
  `regions.cn.pool.memberAccountIds` / `regions.global.pool.memberAccountIds` 分开

## 1.9.17

**修掉 1.9.16 留下的「保存被拒」和「还会冲突」。**

### 1. 网页版设置卡保存必失败

1.9.16 删掉了 8 个扁平镜像字段，但 `core.js` 的 `/__save` 仍会在写
`regions` 时顺手写 `poolEnabled` 等 8 个字段。字段已经不存在，`settings.mutate`
直接以 `Config field "poolEnabled" is not volatile` 拒绝整次保存。
现在 `__save` 只写 `regions`，不再有任何镜像写入。

### 2. `settings.mutate` 的 revision 冲突

面板写入的 `expectedRevision` 来自 `describe()` 快照；快照过期时 dsh 抛
`SETTINGS_CONFLICT`，界面会提示「配置已发生变化」。现在统一走
`mutateProvider()`：捕获冲突后重新 `describe()` 再写，最多重试 3 次。
所有原生写入路径（区域开关、模型开关、切号、启动账号校正）都走这一条。

### 3. 写队列不再假超时

以前 `enqueueWrite` 用 `Promise.race` 设 20 秒超时，但 `mutate` 不会被取消——
超时后队列放行，下一笔写入和仍在跑的上一笔重叠，反而制造 revision 冲突。
现在队列真正串行，等上一笔彻底结束再开始下一笔。

### 4. 自动任务面板不再被旧快照弹回

点开关时不再重新读 `describe()` 的旧快照，改用按区域保存的本地乐观值；
只有面板打开/刷新时才用真实配置覆盖。点一个开关不会把刚点亮的另一个弹回去。

### 5. 切换区域后写入不串区

排队的写入会捕获点击时的区域，不再等执行时读全局 `region`。

## 1.9.16

**删掉「双份存储」，开关不再互相串。**

### 根因

之前同一组开关存在两个地方：
- `regions.<slot>.pool.*`（provider 真正读的，面板与网页版写这里）
- 扁平镜像字段 `poolEnabled` 等 8 个（能力页写这里）

`apply()` 每次都跑 `syncRegionMirrors`，用扁平字段去覆盖 `regions.*`。而扁平字段
早已不再随面板更新（面板只写 `regions.*`），于是**每点一次开关、插件一重载，
就被陈旧的扁平值覆盖回去** —— 表现就是「点一个开关，其它几个跟着变」，配置里
也能看到两边值互相矛盾（`poolEnabled=false` 但 `regions.cn.pool.enabled=true`）。

### 修复

- 删除 Config 里 8 个扁平镜像字段（`regionEnabled` / `regionShowCredits` /
  `regionShowNewModels` / `regionCreditPosition` / `poolEnabled` / `poolAutoCheckin` /
  `poolGrowthRedeem` / `poolGrowthActivity`）。
- 删除 `REGION_MIRROR_MAP`、`flatKeyForPath`、`rawEntryConfig`、`syncRegionMirrors`、
  `writeRegionPaths` 以及 `apply()` 里的同步调用。
- 清理 `cordis.patch.yml` 里残留的扁平键。

现在 **`regions.<slot>.*` 是唯一真相**：面板写它、网页版设置卡写它，没有任何
反向覆盖逻辑。开关点一下就是一下，不会再串。

### 代价

App「设置 → 能力」里的这 8 个开关消失了。改这些请用：
- 账号池 4 项（启用账号池 / 自动签到 / 兑换 / 活跃）→ 原生「自动任务」面板
- 区域 4 项（启用区域 / 显示积分 / 新模型标记 / 积分位置）→ 网页版
  「设置 → 能力 → WorkBuddy」

## 1.9.15

把 1.9.9 起越改越复杂的那套「扁平字段双向同步」整个拆掉，回到最简。

### 为什么之前点开关会「第一次没响应，第二次才有」

面板写入走 `settings.mutate`，它会加文件锁、解析并重写 125KB / 3584 行的
`cordis.patch.yml`，还可能触发插件重载。1.9.9 起我让写入顺带改扁平镜像字段
（`poolEnabled` 等）——这些键**原本不在** patch 里，第一次写等于**新增结构**，
重载更重，直接超过 dsh-go 的 3 秒 handler 上限。

现在：
- **面板只写 `regions.<slot>.*`**——这些键本来就在 patch 里，改值不新增结构。
- **action 改成乐观更新**：立刻回填 UI 并返回，真正写入丢到串行队列后台跑。
  不管落盘多慢，点击都是一瞬间响应。写失败会自动刷新面板回滚。
- **删掉 `internal/config` 钩子**：在配置解析事务里再写配置会嵌套加锁
  （`HMR transactions cannot be nested`），是 1.9.12「没有响应」的来源。
- **8 个扁平字段去掉 `.volatile()`**：不再通过 mutate 写它们，标记没有意义。
- 设置页改的扁平字段，在下一次插件重载（重启引擎 / 装插件）时由
  `syncRegionMirrors` 单向同步一次。

### 池内合计不再等 60 秒

点「启用账号池」时立刻用**已有的**逐号积分算一遍合计并刷新主面板，不用等
慢周期。写入完成后再拉一次最新数据覆盖。


## 1.9.13

两个 bug，都是前面版本改动引入的，这里一次修掉。

### 1. 点开关提示「WorkBuddy 没有响应」

1.9.9 加的 `internal/config` 钩子会在配置解析时直接 `settings.mutate`。
但那一刻正处在 configEditor 的编辑事务里，再写一次会嵌套获取 HMR 锁
（`HMR transactions cannot be nested`）→ action 3 秒超时 → 提示「没有响应」，
配置也没真正写进去。

现在改成延后 800ms 执行：等事务提交完再同步，不再嵌套。

### 2. 点「启用账号池」把其它开关关了

自动任务面板原来用 `options(multi)`，App 的 onChange 只回传**它自己渲染的**
selected 数组。那个数组一旦与真实配置不同步（面板刚渲染、区域切换、快照延迟），
点任意一项都会把「没带上」的项一并写成 false——表现就是点账号池，签到和兑换被关掉。

现在改成**逐行开关**：每行一个 `toggle-auto` action，只写自己那一个字段，
完全不依赖 App 回传的整表。样式从复选框变成列表行（右侧显示「开 / 关」）。

## 1.9.12

修 1.9.11 的一个严重问题：**面板里所有开关都保存失败，提示「保存失败：Config field」**。

根因：1.9.9 起的双向同步会在写 `regions.*` 时同一次 `mutate` 里带上扁平镜像字段
（`poolEnabled` / `poolAutoCheckin` 等）。但 settings 服务只允许写 **volatile** 字段，
而这些扁平字段没标 volatile，于是整个 `mutate` 被拒：

```
Config field "poolEnabled" is not volatile
```

现在给 8 个扁平镜像字段都加上 `.volatile()`，并在读取时拆开 volatile 的
`{get(): T}` 包装（否则 `typeof v === 'boolean'` 全部失败，同步失效）。

另外：账号列表每行只显示「剩多少 · 哪天到期」，去掉了后面会被截断的
「当前使用 / 点一下切换」——当前号由右侧的「当前」标记表示。

## 1.9.11

面板能直接看到每个账号的积分和到期时间；账号池启用时多一行池内合计（issue #6）。

- **账号列表每行显示「剩多少 · 哪天到期」**：不用切过去才知道哪个号快过期。
  例：`剩 3,040.76 积分 12月20日到期 · 当前使用`
- **池内合计**（issue #6）：`pool.enabled === true` 且 `memberAccountIds` 非空时，
  主面板「剩余积分」下面补一行 `2 个号 · 5,253.20 积分`。单个号读取失败不整体归零，
  标成 `（2/3 已读到）`，保留能读到的部分之和。池关闭时不显示、也不多打请求。
- 桥新增 `/api/pool-credits`：一次拿整区每个号的积分/到期，`Promise.allSettled`
  并发，走 `creditCache` 的 5 分钟缓存（不带 `force`），命中约 3ms。
- 性能：逐号积分和池内合计走独立的 **60 秒慢周期**，不跟主面板 3 秒重绘走，
  避免 N 个号 × 3 秒把上游打爆。

## 1.9.10

补上 issue #5 指出的两个残留场景（1.9.9 的双向同步没覆盖到）：

- **网页版设置卡改 regions 时不同步扁平字段**：`core.js` 的 `__save` 直接
  `settings.mutate('regions')`，不写 `poolAutoCheckin` 等扁平镜像。下次 apply 时
  `syncRegionMirrors` 会拿旧的扁平值把 regions 覆盖回去。现在 `__save` 在写
  `regions` 时同一次 mutate 里把对应扁平字段一起写成同样的值（8 个字段全同步）。
- **`apply()` 拿到的 rawConfig 已被 Schema 默认值填满**：无法靠 `undefined` 判断
  「用户有没有显式写过这个扁平字段」。新增 `rawEntryConfig(ctx)`，从 Loader entry
  的原始 config 判断，没写过的键不再同步到 regions（避免默认值覆盖用户设置）。

至此三条写入路径全部同步：原生面板 / 网页版设置卡 / App 设置页(能力页)。

## 1.9.9

**三个界面真正同步**（原生面板 / 网页版设置卡 / App 设置页-能力页）。

之前三处写的是同一份配置的不同字段：面板与网页版写 `regions.<slot>.*`，
设置页写扁平镜像字段（`poolAutoCheckin` 等）。两个方向互不相知，后写的覆盖先写的。

现在：
- **面板 / 网页版写 `regions.*` 时，同一次 mutate 顺带写对应扁平字段**，
  设置页立刻显示一致。
- **设置页改扁平字段时，通过 `internal/config` 钩子检测到变化，异步写回 `regions.*`**，
  面板与网页版立刻生效。
- 两个方向都只在「值确实不同」时才写，并加了并发守卫，不会互相触发死循环。

修复了 1.9.8 的一个副作用：1.9.8 改成「regions 有值就不再同步」，会让设置页里
这 8 个开关改了没反应。本版恢复双向同步。

## 1.9.8

**自动签到不再被自己关掉**（真正根因修复）。

根因：`syncRegionMirrors()` 每次插件加载时，把 Config 的扁平镜像字段
（`poolAutoCheckin` 等）写回 `regions.<slot>.*`。而这些字段在 Schema 里带
`.default(false)`，所以**永远**有值——你在面板里勾上「每天自动签到」
（写进 `regions.cn.pool.autoCheckin=true`）后，下一次加载又被扁平字段的
false 覆盖回去。表现就是签完到过一会儿自己变成未勾选。

修复：镜像同步改为**单向迁移**——只在 `regions.*` 还没有值时用扁平字段
补一次初值，之后以 `regions.*` 为唯一权威，不再反向覆盖。面板、网页版
都写 `regions.*`，两边不会再互相冲掉。

同时把 `cordis.patch.yml` 里 cn 区的 `poolAutoCheckin` 与
`regions.cn.pool.autoCheckin` 校正为 true。

## 1.9.7

适配 **dsh 0.3.0-rc.1**（App 升级后插件全部失效的问题）。

- `engines.dsh` 从 `>=0.2.1-rc.2 <0.3.0-0` 放宽为 `>=0.2.1-rc.2 <0.4.0-0`：
  旧范围明确排除 0.3.x，引擎因此把插件判为不兼容并直接跳过，表现为所有功能消失。
- 移除 client 注入的 `@deepseek-ai/dsh-client-ui-settings-plugins`：该包已随 DSH
  0.2.2-rc.3 删除（「设置 → 内置插件」分区整体移除），继续声明会导致加载告警。
- 实测 0.3.0-rc.1 下 `dsh --dump-config` exit 0、插件不再被跳过、`settings.describe/mutate`
  与 pi-ai 两个 import 均可用，原生界面三个面板与本地桥（积分/账号/模型）全部正常。

## 1.9.6

- 随包附上上游 `dsh-connect-workbuddy` 的 MIT 许可全文（`LICENSE-UPSTREAM`）与
  第三方声明（`THIRD_PARTY_NOTICES`），满足 MIT「分发时保留许可与署名」的要求。

## 1.9.5

- README 增加免责声明：非官方第三方工具、账号风险、出站请求特征（wireProfile / 扰动）说明、
  数据本地化与无担保条款。

## 1.9.4

- 修「自动任务点了没反应 / 延时很大」：原来每改一个字段就单独 `describe()` + `mutate()`，
  3–4 个字段串行写，每次都重新读 revision，既慢又容易冲突。现在一次 `mutate` 批量写完。

## 1.9.3

- 修国际版面板「区域 / 账号 / 即将过期」显示空白：`headItems` 里又套了一层
  `{ $: 'data.xxx' }`，那是视图层的绑定语法，放进 data 会被当字面对象渲染成空。
  改成直接放最终字符串。
- 主面板「退出账号」下面新增「设置」按钮，直达「设置 › 能力 › 插件 › WorkBuddy」。

## 1.9.2

- 撤销上一版的独立「设置」面板（那是加错了位置），改为把配置加进
  **设置 › 能力 › WorkBuddy** 那个页面本身——新增 8 个扁平开关：
  `regionEnabled`、`regionShowCredits`、`regionShowNewModels`、`regionCreditPosition`、
  `poolEnabled`、`poolAutoCheckin`、`poolGrowthRedeem`、`poolGrowthActivity`。
  它们在 `apply()` 里同步进 `regions.<当前区域>.*`，与网页版同一份配置。
- **修正国际版能力判断**：上游 `growthRedeem` / `growthActivity` 明确支持两个区域，
  之前误以为国际版没有；现在只有「每天自动签到」是国际版专属排除项
  （上游 checkin 对国际版返回 `active:false`）。

## 1.9.1

原生界面新增**设置**面板（主面板「设置」按钮进入），把网页版设置卡里适合在手机上改的项
搬了过来。全部写入 `regions.<当前区域>.*` 或顶层，与网页版共用同一份配置，改完立即生效：

- 区域：启用本区域、侧栏显示积分、显示新模型标记、积分显示位置
- 账号池：启用账号池、每天自动签到（仅国内版）、自动兑换成长奖励、自动点亮今日活跃
- 全局：侧栏显示 WorkBuddy 面板、出站带对话 id、路线 A、路线 B、出站身份档位

国际版和国内版各改各的（区域级项按当前区域写），全局项两区共用——与网页版行为一致。

## 1.9.0

- **国际版去掉签到**：上游 `checkin` 对国际版账号返回 `active:false`（该区没有签到活动），
  面板里「今日签到 / 连续天数 / 今日获得」三行和「签到」按钮在国际版不再显示；
  「自动任务」里的「每天自动签到」也只在国内版出现，自动签到逻辑直接跳过国际版。
- **账号 id 自动同步**：启动时把配置里的 `accounts.<区域>` 对齐到 vault 里真实存在的账号。
  重新登录后上游会给新 id，旧 id 留在配置里会让 provider 找不到凭据、回退去读桌面版
  auth 文件并报「密钥无效或已过期」——现在会自动纠正。国内版同样受益（它之前没暴露
  这个问题只是因为账号没重登过）。
- 思考深度改成写完后本地重算列表并 patch（1.8.14 已含，这里一并说明）。

## 1.8.14

- 修思考深度「点了提示变了、列表还是跟随默认」：改成写完后本地重算整段列表并 patch，
  不再依赖 `refresh` 重读（`describe()` 有快照延迟，会拿到旧值）。

## 1.8.13

原生「模型」面板新增**思考深度**调节：支持多档的模型下面会列出一行，点一下按
「跟随默认 → 低 → 中 → 高 → 超高 → 最高 → 跟随默认」循环（只在该模型实际支持的档位间切）。
写入 `regions.<区域>.defaultThinkingEfforts[模型id]`，与网页设置卡共用同一份配置，
下一条聊天请求即生效。只有一个档位的模型（比如 Hy4 只有 high）不显示，因为没有可调意义。

## 1.8.12

修「模型面板点一行没反应」。

`enabledModelIds` 为空表示「全部启用」（上游按全量处理）。关闭某个模型时若配置本来就是空的，
`filter` 之后仍是空列表，重算时又按「空 = 全开」判定成已启用，所以点下去看起来毫无变化。

现在空列表先展开成本区域的全集，再增删——和「可看图」开关（`toggle-vision`）一直以来的
做法保持一致。

## 1.8.11

支持国内版 / 国际版切换（1.8.10 加了按钮，这一版把数据隔离补齐）。

- 原生面板新增「切到国际版 / 切到国内版」按钮，登录、账号、积分、签到、模型都跟着区域走。
- 区域选择写入 `~/.workbuddy-bridge-region.json`，重启引擎后保持。
- **用量账本按区域隔离**：`/api/usage` 原来不带 region，切到国际版会显示国内版的轮次和积分；
  现在按本区域现有的账号 id 求和，指定的账号也会校验是否属于本区，跨区传 id 返回空。
- **账号选择按区域分开存**：改成 `~/.workbuddy-bridge-account.cn.json` / `.global.json`，
  切区不再清掉对方的选择，切回来恢复各自上次用的账号。


## 1.8.9

- 面板底部说明文字改为「详细参数（诊断、SDK等）请回到 网页版「我的→设置→ WorkBuddy」修改——原生界面不支持该格式。」

## 1.8.8

- 网页版「设置 → 能力 → WorkBuddy」里的「鼓励一下 ★」原来指向上游作者
  （`dingminhua`），现在改到本插件仓库 `aploses/dsh-go-workbuddy`。
- 手机原生「WorkBuddy 积分」面板底部新增「鼓励一下 ★」按钮，点了在浏览器打开同一个仓库。

## 1.8.7

修两个和「切账号」有关的问题。

### 一、两个账号显示同一份数据

本地桥的 `/api/usage` 在指定 `account` 时，如果账本里没有这个号当天的记录，会**回落到
当天全部账号的合计**：

```js
const row = wantAcct !== '' && d.accounts && d.accounts[wantAcct] ? d.accounts[wantAcct] : d
```

于是切到一个今天没用过的号，「今日轮次 / 今日消耗 / 柱状图」显示的其实是另一个号的数，
看起来就是两个账号串在一起。

现在改成：指定了账号但这个号没有记录时返回空，不再回落。不传 `account` 时仍返回当天合计
（自动任务和总览要用）。

验证（账本里只有星未落的 14 轮）：

| 查询 | 修复前 | 修复后 |
| --- | --- | --- |
| 不知星落（无记录） | 14 轮 | **0 轮** |
| 星未落（有记录） | 14 轮 | 14 轮 |
| 不传 account | 14 轮 | 14 轮 |

### 二、登录失效的账号只显示「—」

某个号的登录态被上游拒绝（HTTP 401）时，面板原来只显示一个破折号，分不清是「还没读到」
还是「这个号已经失效」。现在会把失败原因区分开，直接提示：

> 这个账号的登录已失效，请点「退出账号」后重新添加

并且数值色调转为警示色。

注意：这种情况代码修不了，只能重新登录该账号。

## 1.8.6

README 大改，把技术细节挪走，只留用户要看的：

- **安装**：一句话——市场里点安装，一个包带齐，`dependencies` 为空，不会下载别的包。
- **登录**：更正为「点 `WB` 胶囊直接用浏览器打开扫码页」，之前写的「复制地址到剪贴板」
  是错的（代码是 `return { link: verificationUri }`，直接跳转）；也说明已登录时点胶囊
  会直接打开积分面板。
- **依赖说明**：改成「不需要你做任何事」，用几句话解释那 4 个包 DSH 自带、插件只是链接
  过来用，不会动宿主也不影响别的插件。移除了「不要在插件目录跑 npm install」这类
  面向开发者的叮嘱。

功能无变化。

## 1.8.3

修 1.8.2 引入的回归：**本地桥起不来，积分/账号一直读不到**。

1.8.2 改成逐包软链后，桥仍然用 `--preserve-symlinks` 启动。这个开关会让 Node 按软链
所在的位置解析依赖，于是 `@earendil-works/pi-ai` 内部再引用 `@earendil-works/pi-telemetry`
时，会在插件目录里找——那里只链了 pi-ai 一个包，直接报：

```
Cannot find package '@earendil-works/pi-telemetry'
```

现在桥不再带 `--preserve-symlinks`，按真实路径解析（软链会跟到宿主目录，兄弟包自然找得到），
并删掉了桥内部那段「带开关自我重启」的重试逻辑。

验证：新包装好后 `node bridge.mjs` 正常监听 8792，`/api/credits`、`/api/accounts`、
`/v1/models` 全部 200。

## 1.8.2

修 1.8.0 / 1.8.1 引入的一个**危险副作用**：给宿主依赖建链接时，原来是把整个宿主
`node_modules` 软链到 `包/node_modules`。只要有人在插件目录里跑一次 `npm install`，
npm 就会顺着这条软链把宿主依赖当成自己的树来清理，**把宿主的 node_modules 清空**，
整个 DSH 起不来。

现在改成**逐个包建软链**：只为插件真正 import 的那几个包（`@deepseek-ai/dsh-llm`、
`dsh-llm-pi-ai`、`schemastery`、`@earendil-works/pi-ai`）在包内建指向宿主对应包目录的
链接。npm 再清理也只会删掉这几个链接，宿主本体不受影响。

已在隔离环境实测：故意在插件目录跑 `npm install`，假宿主的 4 个包全部幸存。

## 1.8.1

与 1.8.0 内容相同，仅版本号递进（1.8.0 发布时遇到 npm 暂存延迟）。

## 1.8.0

这一版修的是**装不上**：之前所有版本在干净环境里都起不来，只是本地因为链接早就手工建过，
所以看不出来。

### 根因

`lib/index.js` 顶上有 `import Schema from '@deepseek-ai/schemastery'`。ESM 的静态
import 会被提升到模块最前面执行，而给宿主依赖建链接的 `__ensureHostDeps()` 排在它后面
几十行——链接还没建，import 就已经解析失败：

```
Cannot find package '@deepseek-ai/schemastery'
```

1.3.5 / 1.4.0 / 1.4.5 / 1.5.0 / 1.6.0 / 1.7.0 / 1.7.1 全部命中，只有本地那种
「链接已存在」的环境才正常。

### 修复

- **schemastery 改成动态载入**，放在 `__ensureHostDeps()` 之后，和 `core.js` 一起
  用 try/catch 包住，失败时报出可读原因与排查建议。
- **宿主位置不再写死**。原来只认 `/opt/dsh/node_modules`、`/opt/dsh-go/node_modules`，
  用户装在 `/usr/lib`、`~/.npm-global`、nvm、snap 等位置就直接找不到。新增
  `lib/host.mjs`，按「环境变量 → argv 反推 → require.resolve → /opt 兜底」四级探测，
  并且要求 `@deepseek-ai/dsh-llm` 与 `@earendil-works/pi-ai` 同时存在，避免链到半残目录。
- **补回 `bridge/tools/farm.mjs`**。这个文件在改结构时丢了，目录是空的，打包也没带上，
  但代码仍会去 spawn 它。现在按通用探测重建，结尾校验条件从已不存在的
  `dsh-connect-workbuddy` 改成 `@deepseek-ai/dsh-llm`。
- **找不到宿主时直接报错**，不再静默跳过让人只看到「插件没出现」。报错里会列出已尝试的
  路径，并提示设置 `DSH_HOST_NODE_MODULES`。
- `startBridge()` 增加 farm 存在性与结果的校验，缺文件或链接没建成都会明确抛错。

### 文档

README 全面重写，原来那份是写给自己的实现笔记，很多内容已经和代码脱节（见 1.8.0 之前的
说明）。CHANGELOG 补齐 1.1.6 以来的全部版本。

### 验证

- 干净安装 + 宿主在 `/opt/dsh`：加载成功，胶囊 1 · 状态条 1 · 面板 3 · 宿主半侧 5 项
- 干净安装 + 整份宿主 `node_modules` 换到别的位置：加载成功，链接自动指向新位置
- 真 `dsh plugin add`：698ms 装完，六个关键文件齐全
- 宿主彻底缺失：抛出中文排查提示

## 1.7.1

- 原「账号」面板改名为「**自动任务**」，账号切换挪回主面板（`当前使用中` 会标出来）。
- 自动任务勾选状态改成写完后本地回填，不再出现「勾上又弹回」的闪动。
- 顺手修了切换账号失败时提示语被截断的问题。

## 1.7.0

- 模型开关、看图开关改成**本地重算列表**：点一下立即生效，不再先刷回旧状态再更新。
- 账号列表按当前区域过滤，不会混进另一区的号。

## 1.6.2

- 切换账号后，「自动任务」面板按新账号所在的区域重新读取。

## 1.6.1

- 自动任务改完直接回填勾选状态，不再「闪一下又消失」。

## 1.6.0

- 账号池开关统一写进 `regions.<slot>.pool.*`，与网页版「设置 → 能力」读同一份配置；
  删掉顶层重复的 `poolAutoCheckin` 等字段，避免两处各写各的。
- 面板文案区分「切换账号」与「改自动任务」，减少误操作。

## 1.5.0 – 1.5.3

- 看图模型从「多选列表」改成**逐行开关**，和模型开关的操作方式统一。
- 模型行显示上下文长度、积分倍率、是否可看图。
- 修复早期版本里开关切换后列表闪回旧值的问题。

## 1.4.0 – 1.4.9

- 上游 WorkBuddy 服务端整份并入 `lib/core.js`（此前是 `bridge/vendor/` 副本），
  同时去掉 `dependencies`，安装零外部依赖。
- 面板内直接切号（`pick-account`），不用回网页版。
- 新增账号池总开关与刷新按钮。

## 1.2.x – 1.3.4

内部迭代，没有保留构建产物，不再逐条列出。

## 1.1.5

修 1.1.4 引入的回归：**「设置 → 能力 → WorkBuddy」那一栏消失**。

### 原因

1.1.4 把 provider 从 `dependencies: dsh-connect-workbuddy@^5.36.1` 改成包内 vendor 副本时，
只拷了服务端，漏了 client 半边：

- vendor 里没有 `lib/client.js`（上游 974 KB）
- 副本 `package.json` 的 `exports` 只有 `"."`，缺 `"./client"` / `"./locale/*.json"`
- 副本 `package.json` 没有 `dsh.client` 声明（上游有 4 个 inject + `platform:web`）

服务端照常注册，client 端 UI 不加载，所以设置里那一栏没了。模型调用、积分、签到不受影响。

还有一个连带问题：`cordis.patch.yml` 里 provider 的 `name` 写成了子路径
`dsh-go-workbuddy/vendor`。`@deepseek-ai/dsh-client-modules` 的 `exactPackageSpecifier()`
只接受裸包名或路径式 specifier，含 `/` 的子路径直接返回 `undefined` —— 即使把
`client.js` 补回来，那条 entry 的 client 半边也永远扫不到。

### 修复

- vendor 补成完整包：`lib/client.js`、`locale/{en,zh}.json`、`cordis.patch.yml`、
  完整 `package.json`（含 `exports ./client` 与 `dsh.client`）。
- provider entry 的 `name` 改成裸包名 `dsh-connect-workbuddy`；本插件加载时创建
  `node_modules/dsh-connect-workbuddy → bridge/vendor/dsh-connect-workbuddy` 链接，
  让 client 端能按裸包名解析到。
- `package.json` 的 `repository` / `author` / `homepage` 改正为 `aploses/dsh-go-workbuddy`
  （原来错写成 `YG`，仓库 404）。

感谢用户 wgszyywszh 的详细报告，五条全部命中。



## 1.1.4

这一版几乎全是修 bug，其中前两条是**装不上**和**装上了也用不了**级别的。

### 修复

- **装不上**：原来把 `dsh-connect-workbuddy` 声明成 `dependencies`，但它的
  peer 要求 `@deepseek-ai/dsh-home-paths >=0.1.7`，npm 上最新只有 `0.0.1-rc.3`，
  pnpm 安装直接报 `ERR_PNPM_NO_MATCHING_VERSION`。现在 provider 改用包内
  vendor 副本，**一个外部依赖都不声明**，`dsh plugin add` 一次装好。
- **装上了插件起不来**：`cordis.patch.yml` 里的 `name` 写的是开发目录名
  （`local-workbuddy`），实际包名是 `dsh-go-workbuddy`，loader 解析不到模块。
  已改成真实包名。
- **本地桥起不来**：`bridge/bridge.mjs` 硬编码 `import 'dsh-connect-workbuddy'`，
  自包含后该包不存在了。改为优先加载包内 `./vendor/` 副本。
- **provider 缺宿主依赖**：`@deepseek-ai/dsh-llm`、`@earendil-works/pi-ai` 等由
  宿主提供，装包时不会落到 provider 目录。现在插件加载时自动补链接，补过就跳过。

### 新增

- **今日消耗积分**：provider 在处理每一次请求时记录上游结算的积分，按
  「天 / 小时 / 账号」写入 `~/.dsh/.workbuddy-usage.json`。
  面板新增「今日消耗」和「今日轮次」。
- **分账号统计**：切换账号后，「今日消耗 / 今日轮次 / 柱状图」都只看当前账号。
- **单位**：今日获得、即将过期、今日消耗显示「积分」，轮次显示「轮」。
- **日期格式**：即将过期显示「1月5日」而不是「1/5」。

### 说明

- 为什么必须由 provider 记账：本地桥（8792）只统计**走桥**的请求，而 DSH 聊天
  直连 provider 进程内的 shim，那条路桥看不见 —— 这也是旧版「今日请求」永远是
  0 的原因。
