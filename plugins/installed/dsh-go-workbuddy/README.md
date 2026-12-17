# dsh-go-workbuddy

WorkBuddy（CodeBuddy 国内版 / 国际版）在 **dsh-go 手机原生界面**里的完整入口：输入框上方
一条积分胶囊、一个登录胶囊，加上「积分 / 自动任务 / 模型」三个原生面板。数据全部来自
本机已登录的 WorkBuddy 账号，模型调用也走同一份登录态。

## 它能做什么

| 位置 | 内容 |
| --- | --- |
| 输入框上方胶囊 `WB` | 检查登录态；未登录则用浏览器打开扫码页，已登录则打开积分面板 |
| 输入框上方状态条 | `WB 余 N 积分`，5 分钟刷新一次 |
| 面板「WorkBuddy 积分」 | 剩余积分、今日签到、连续天数、今日消耗、今日轮次、积分包列表（含到期时间）、刷新 / 签到 / 切区 / 切号 |
| 面板「自动任务」 | 每天自动签到、自动兑换成长奖励、自动点亮今日活跃；改完立即写入 provider，与网页版同一份配置 |
| 面板「模型」 | 当前区域可用模型，显示上下文长度与积分倍率；点一行启用 / 关闭；可单独控制哪些模型能看图 |
| 加号面板 | 直接打开「模型」面板 |

三个面板都出现在对话详情页「插件」页签与「全部功能」里。

## 安装

在 dsh-go App 的插件市场里搜 WorkBuddy，点安装就行；也可以用命令行：

```sh
dsh plugin --profile web add dsh-go-workbuddy
```

**一个包带齐，不用另外装任何东西。** 上游 WorkBuddy 服务端、网页设置卡、手机原生面板、
本地桥全部在这一个包里，`dependencies` 是空的，安装时不会从 npm 下载别的包。

装完重启引擎，输入框上方就会出现 `WB` 胶囊。

## 登录

**点一下输入框上方的 `WB` 胶囊就行**：它会向 WorkBuddy 取一个登录地址，用系统浏览器
直接打开扫码页，扫码完回到 App 就生效了，不用手动复制粘贴。

登录态保存在本机，插件不保存密码：

- 国内版 `$DSH_HOME/.workbuddy-auth.cn.json`
- 国际版 `$DSH_HOME/.workbuddy-auth.global.json`

已经登录过再点胶囊，会直接打开积分面板，不会重复走登录。

## 依赖说明

不需要你做任何事，这一节只是解释为什么「装一个包就够」。

插件用到的 `@deepseek-ai/dsh-llm`、`@deepseek-ai/dsh-llm-pi-ai`、
`@deepseek-ai/schemastery`、`@earendil-works/pi-ai` 这 4 个，**DSH 本身就带着**。
插件只是在加载时把它们链接过来用，不会下载、不会改动宿主的文件，也不会影响其他插件。

所以：装的时候没有额外依赖，装完也不会碰你环境里的东西。

## 本地桥（也可以单独用）

`bridge/bridge.mjs` 是个独立的 OpenAI 兼容服务，默认 `127.0.0.1:8792`（`WB_BRIDGE_PORT` 可改），
Bearer token 在 `$DSH_HOME/.workbuddy-bridge-token`。插件首次用到时会自动拉起它。

路由：

| 路由 | 作用 |
| --- | --- |
| `/v1/models` | 当前区域可用模型 |
| `/v1/chat/completions` | OpenAI 兼容对话（支持流式） |
| `/api/credits` | 剩余积分、积分包 |
| `/api/checkin` | 签到 |
| `/api/accounts` | 账号列表 |
| `/api/usage` | 按天 / 小时 / 账号的用量 |
| `/api/login/start`、`/api/login/poll` | 扫码登录流程 |
| `/api/account/remove` | 移除账号 |
| `/api/cache/clear` | 清缓存 |

手动起：

```sh
cd <插件目录>/bridge && node bridge.mjs
```

## 疑难排查

**装完看不到胶囊**：先看引擎日志里有没有 `[dsh-go-workbuddy]` 开头的报错。

- `找不到 DSH 宿主的 node_modules` → 说明自动探测没命中，按提示设：
  ```sh
  export DSH_HOST_NODE_MODULES=/你的/dsh/node_modules
  ```
- `Cannot find package '@deepseek-ai/...'` → 同上，宿主链接没建起来。
- 报 `缺少 bridge/tools/farm.mjs` → 包不完整，重装一次。

**积分一直是「还没读到」**：桥没起来。检查 `127.0.0.1:8792` 是否在监听，或看
`$DSH_HOME/.workbuddy-bridge-account.json` 是否存在。

**手机「设置 → 能力」里 WorkBuddy 那一栏是只读的**：那是引擎侧配置页，能不能改由 App
环境决定（需要宿主提供 `dshGoAsyncChange` 能力），有时候会整机所有插件都显示「引擎设置是
只读的」。这不影响插件本身，改设置请用下面两种方式之一：

- 手机原生面板：签到、切号、模型开关、自动任务都能直接改
- 网页版：手机浏览器打开 `http://127.0.0.1:3080` → 设置 → 能力 → WorkBuddy

## 卸载

```sh
dsh plugin --profile web remove dsh-go-workbuddy
```

## 免责声明

本项目是**非官方第三方工具**，与腾讯 / WorkBuddy / CodeBuddy 官方没有任何关系，也未获其授权或认可。

- **账号风险**：插件通过本机已登录的凭据访问上游服务，属于非官方客户端接入。上游可能视之为
  违反服务条款，理论上存在限流、功能限制或账号被封禁的可能。请自行评估，建议不要用在重要账号上。
- **请求特征**：为兼容上游网关，插件默认会统一出站请求的身份头（`wireProfile: balanced`），
  并在被拒后对消息做不可见字符扰动（`perturbChannelFingerprints`）。这些设置的目的只是让请求
  能被正常受理，不是绕过计费或权限。如果你不接受，可在网页版设置里改为 `conservative` 并关闭扰动。
- **数据**：插件不收集、不上传你的对话内容。凭据只读写本机文件（`$DSH_HOME` 下），
  积分用量记在本机账本。请自行保管好这些文件。
- **无担保**：软件按「现状」提供，不保证可用性、不保证不被上游拒绝、不保证数据不丢失。
  使用本插件产生的任何后果（包括账号受限、数据丢失、费用产生）由使用者自行承担。
- **合规**：请遵守你所在地区的法律法规以及上游服务的用户协议。是否使用由你自行决定。

## 代码归属

本插件（作者 aploses，MIT）：

| 文件 | 作用 |
| --- | --- |
| `lib/index.js` | 手机原生界面：胶囊、三个面板、切号、自动任务、模型开关 |
| `lib/host.mjs` | 宿主依赖探测与按包链接 |
| `bridge/bridge.mjs` | 本地桥：把登录态包成 HTTP 接口 |
| `bridge/oauth.mjs` | 扫码登录流程 |
| `bridge/tools/farm.mjs` | 补宿主依赖链接 |
| `cordis.patch.yml` | entry 声明 |

上游 WorkBuddy 服务端（作者 dingminhua，MIT）：
`lib/core.js`、`lib/client.js`、`lib/host-heartbeat-BxjdI1KZ.js` 取自
[dsh-connect-workbuddy](https://github.com/dingminhua/dsh-connect-workbuddy) 5.36.1，
已直接并入本包，不再有单独的 vendor 目录，因此**安装时不需要额外下载上游包**。
模型调用、账号登录、积分接口、签到、网页设置卡都由这部分提供；本插件只负责把它们接到
手机原生界面里。上游为 MIT 许可，允许随包分发（许可全文见 `LICENSE-UPSTREAM`，声明见
`THIRD_PARTY_NOTICES`）。相对上游的人为改动：`core.js` 里加了
按天 / 小时 / 账号记录积分消耗的 `recordUsageLedger`。

## 更新记录

见 [CHANGELOG.md](./CHANGELOG.md)。


## 支持

如果这个项目帮到你了，可以请我喝杯咖啡 ☕（非必须）。
[点这里查看收款码](./docs/wechat-donate.jpg)
