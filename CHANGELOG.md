# Changelog

## 0.7.0 — 2026-12-02

登录流程里加入「先领取 10 亿 tokens」，因为之前默认每个人都会自己去领。

- 环境本身不带成长计划额度 —— 那 10 亿 tokens 要在微信公众平台「开发计划」里
  点一次领取。跳过它的人会得到一个能通、但每次调用都报额度不足的网关，
  而整个过程没有任何地方会告诉他原因。
- 登录方式第一项改为 **「首次使用：先领取 10 亿 tokens（微信公众平台）」**，
  直接打开领取页。
- **链接不能带 token**：你自己浏览器里那个地址的 `token=` 是你的会话，
  抄给别人只会以你的身份打开、或者被弹回登录。这里用的是同一个页面的裸路径，
  谁打开谁登录、看到的是自己的开发计划。
- 领取本身不产生任何凭据，所以这项无法完成登录。它的 callback 会：
  本机已登录过就直接把网关配好（回头用户一步搞定）；否则明确说明
  「领取完成后请选『用 CloudBase 账号登录』」。
- 领取页之后要去的控制台页面按 **每个用户自己的 envId** 生成：
  `https://tcb.cloud.tencent.com/dev?envId=<自己的>#/ai?tab=quick-start`。
  它写进这项的说明、以及登录成功后的 `note` 里 —— 刚部署完就能看到去哪查额度。
- 主登录方式的说明里也加了这句提醒：漏领是唯一一个要到第一次请求失败
  才暴露的错误。
- 31 个用例 / 95 个断言、检查器 0 fail、隐私扫描干净。

## 0.6.1 — 2026-12-02
## 0.6.1 — 2026-12-02

修 `setup.mjs` 的两个真 bug：脚本的第 6 步一直是失败的。

- **`magpie plugin options` 要的是插件名，不是 provider 名**：脚本传的是 `cloudbase`，
  magpie 回「no plugin "cloudbase"」，选项从未写入；连它给出的提示也是错的。
  现在从 `plugin list --json` 的 `providers[].spec` 读出真实插件名。
- **`plugin list --json` 超过 1 MB 被截断**：`spawnSync` 默认 `maxBuffer` 是 1 MB，
  装了十几个插件后输出就已越过，JSON 从字符串中间断开，报的是
  「Unterminated string」而不是大小错误。上限提到 64 MB。
- **自动登录拿不到密钥**：现在有三种登录方式，`plugin login` 会先开菜单，
  只喂密钥会被当成菜单选择。改为按 `providers[].methods` 找到「手动填密钥」的序号，
  显式传给 CLI。
- 手动填密钥时不再重复询问网关地址（已写进 options 就不问），
  否则脚本化登录会被一个多余的提示挡住。
- 实测：`✓ plugin options written` → `✓ signed in` → `✓ chat 2230 ms`，全程无需手工。
- 31 个用例 / 93 个断言、检查器 0 fail。

## 0.6.0 — 2026-12-02
## 0.6.0 — 2026-12-02

来自 [@MYCF711](https://github.com/MYCF711) 的 [PR #1](https://github.com/ki11a-Conton/magpie-cloudbase/pull/1)，
十条问题逐条复核后并入（其中一条不适用，见下）。他在真实环境里发现并复现了这些问题。

### 会吊销密钥的三处

- **`setup/setup.mjs` 重新部署会吊销函数里所有其它钥匙**：`GATEWAY_KEYS` 是整体替换的，
  写一把等于删掉其余，而本文件恰好写着「要轮换钥匙就重跑这个脚本」。
  0.4.2 修了插件那一路，命令行这一路漏了。现在先读回再合并，**读失败是硬停**，
  并新增 `--reset-keys` 作为显式清空开关。
- **`findGateway` 把「没有函数」和「读不出来」都返回 `null`**，于是 `?.keys ?? []`
  把「读不到」当成「没有」，瞬时故障就会静默吊销全部钥匙。
  新增三值 `readGateway`（found / missing / unreadable），部署路径遇到 unreadable 直接拒绝。
- **`setup/.gitignore` 的路径基准写错了**：该文件相对 `setup/` 生效，
  所以 `setup/cloudbaserc.json` 实际匹配 `setup/setup/cloudbaserc.json`。
  真实带明文密钥的文件从来没被忽略，`git check-ignore` 修复前不命中、修复后命中。

### 网关正确性

- **403 有两种意思，之前报成一种**：`AI_MODEL_NOT_SUPPORTED`（模型未开启套餐抵扣，换模型即可）
  与 `AI_CHANNEL_NOT_ALLOWED`（来源不被允许，整条渠道不可用）。前者现在映射成 404，
  magpie 只搁置这一个模型，不会把整个 provider 判死。
- **SDK 会丢掉上游响应体**：实测 3.18.7 在真实 403 时只给 `message: "Request failed with
  status code 403"`、`code: "403"`、无 body —— 响应体里的 `code` 因此无从分辨。
  改为用同一份凭证、同一组请求头直打同一 URL（认证路径与 SDK 的
  `getClientCredential()` + `Bearer` 一致，只多一点：把响应体留下）。
- **token 账本一直是 0**：`doc().update()` 对不存在的文档返回 `{updated:0}` 且不创建，
  而 `hitBreaker` 在 `DAILY_LIMIT<=0`（默认）时根本不建文档。改为未命中时 `set()` 补建。
- **伪流式丢了 `reasoning_content`**：拼 SSE 帧时只搬 `content`，思考模型流式下只剩空内容。
- **漏了 `hy4-flash`**，成长计划二期文本模型是六个，白名单与插件模型表都只有五个。
- **`magpie.icon` 改成 `data:image/`**：清单里相对路径不被 magpie 采用
  （`release.md` 也写明只认 `https://` 或 `data:image/`，或干脆不写）。

### 复核时发现并修的两处

- `X-Client-Timestamp` 写成了秒，SDK 用的是 `new Date().valueOf()`，即**毫秒**。
- 少了 SDK 在有 region 时会发的 `X-TCB-Region`。
  上面这段的意义就是「与 SDK 逐字节一致」，两处偏差都补上了。

### 未采纳

- `CLIENT` 常量改成 `0.4.0`：本仓库在 0.5.0 已改成从 `package.json` 读取，不再手写，取本仓库的写法。

### 我的验证（与 PR 的差异）

PR 里两项「没验到」的，本机环境恰好可以验，均通过：

- **token 记账端到端**：`/v1/debug` 的 `breaker.tokens` 从 0 变成 **223**（真实累计值）。
- **直连是否仍被认作云函数来源**：部署后 `hy3` 返回 **200**（若请求头不对会是
  `403 AI_CHANNEL_NOT_ALLOWED`）。
- 另测：`hy4-flash` 真实可用（200）；白名单为 6 个模型；
  流式帧序为 `role → reasoning_content → content → finish`；
  `setup.mjs` 部署时 `✓ 2 existing key(s) carried over`，原 2 把全部保留。

> 注意：`hy4-preview` 在本环境返回 **402**（免费额度已耗尽、需开通报后付费），
> 上游 `code: 401008`。这是额度问题不是 bug，换个模型或开通后付费即可。

## 0.5.0 — 2026-12-02

改为发布到 npm 作为公开包。

- 包名定为 `@ki11a-conton/magpie-cloudbase`：
  magpie 的规范要求 `@scope/name`（裸名会在检查器里判 fail，
  理由是裸名看不出归属、发布后又改不了名）；
  同时沿用 `magpie-cloudbase` 这个已在你 magpie 里使用的名字。
- 用户代理不再写死：以前固定成 `.../0.1.0`，四个版本没跟上；
  现在从 `package.json` 读取名称与版本。
- 29 个用例 / 84 个断言、检查器 0 fail、隐私扫描干净。

## 0.4.5 — 2026-12-02
## 0.4.5 — 2026-12-02

修「点了登录但什么都不弹」。

- **原因**：那台机器已经配置过（本机有 CloudBase 凭据 + `state.json` 缓存），
  「用 CloudBase 账号登录」命中了快路径，2 秒内直接返回成功、不打开浏览器。
  功能是对的，但**没有任何可见反馈**，看起来就像没反应。
- 快路径现在返回一句明确说明，告诉用户是复用了已有网关，而不是失败。
- 新增第 2 个登录方式「重新登录（强制走浏览器授权，可换账号/环境）」：
  每次都真的走设备码授权，并且**自动先退出当前登录**
  （否则 CLI 会说「您已登录」而不给链接，以前要用户自己去终端跑 `tcb logout`）。
- 已知：宿主的 `authorize()` 只给 60 秒，所以「弹浏览器」依赖宿主打开返回的 url；
  插件侧始终把 url 和用户码放进日志，浏览器没起来也能手动打开。
- 29 个用例 / 84 个断言通过。

## 0.4.4 — 2026-12-02
## 0.4.4 — 2026-12-02

修 0.4.2 引入的一个死路：用户在浏览器里授权成功了，插件却卡到超时。

- **问题**：0.4.2 改成「自己用 HTTP 轮询设备码」，授权成功后才调 `tcb login`
  去写凭据 —— 但那次 `tcb login` 会**发起一个全新的登录**、
  生成**新的用户码**，而用户已经用旧码授权完了，没人会去输新码。
  于是它必然挂到超时。
- **修法**：回到「让 CLI 自己做完整流程」——
  `tcb login --flow device` 同时负责轮询**和**写凭据，插件只等它结束。
- 之所以现在能回去：CLI 已是随插件安装的依赖（0.4.3），
  实测 **4.4 秒**就能打印授权链接，只占 `authorize` 60 秒预算的 7.3%；
  而当初放弃 CLI 是因为首次要下载 20MB（31 秒）。
- 找不到 CLI 时给出明确指引（重新安装插件），不再静默失败。
- 29 个用例 / 81 个断言全部通过。

## 0.4.3 — 2026-12-02

把 CloudBase CLI 变成插件的普通依赖：装插件时就装好，不必等到登录。

- `package.json` 增加 `dependencies: { "@cloudbase/cli": "^3.9.5" }`。
  magpie 用的是 `bun add <spec>`，会正常解析并安装这个依赖，
  落点是 `plugins/node_modules`（与插件包同级），插件直接找得到。
- 意义在于**把 6.3MB 下载从登录流程里彻底拿走**：
  以前首次登录要在 `authorize` 的 60 秒预算里下 20MB CLI，实测耗掉 31 秒，
  一半以上预算没了，网络一慢就超时；现在这段时间挪到了「用户本来就在等安装」的时候。
- `resolveTcb` 增加「依赖」来源：从包所在位置向上找
  `node_modules/@cloudbase/cli`（兼容 `.bin` 有/无 shim 两种布局）。
  顺序为 PATH（用户自己装的）→ 依赖 → 缓存 → npx。
- `ensureTcb` 的下载逻辑保留，但降级为「依赖缺失时的修复」，
  且它只会在 callback 里被调用（那里有数分钟预算），不在 authorize 里。
- 测试同步更新来源枚举，29 个用例 / 81 个断言全部通过。

## 0.4.2 — 2026-12-02

修一个让一键登录完全不可用的问题：浏览器刚弹出，插件那端就结束了。

- **根因**：`authorize()` 里做完了全部慢操作（等浏览器授权 + 141 秒部署），
  耗时数分钟才返回。而 magpie 的 oauth 契约是两阶段的 ——
  它同步 `await m.authorize()`（预算 **60 秒**，硬编码 `time.Minute`，不可配置），
  拿到返回的指令对象之后才去 `await r.callback()`（预算 **600 秒**）。
  于是宿主在 authorize 阶段就超时（`context deadline exceeded`，Go 原生报错，
  即 `context.DeadlineExceeded`），而此时浏览器还开着，用户根本没机会登录。
  注意：单是 141 秒的部署就是 60 秒预算的 2.3 倍，**必然失败**，不是偶发。
- **修法**：`authorize()` 只做「快」的事，**立即返回**
  `{url, instructions, method:'auto', opened:false, callback}`；
  等授权、部署、读密钥全部搬进 `callback`（600 秒预算）。
- **首次登录提速 146 倍**：不再用 `tcb login` 子进程取授权链接
  （首次要下载 20MB CLI，实测耗时 31 秒，超过 60 秒预算一半；
  且该 60 秒还包含 Bun host 冷启动）。
  改用 CLI 自己也在调的设备码接口 `POST /qcloud-tcb/v1/oauth/device/code`，
  实测 **213 毫秒**返回同样的 url + 用户码。
  实测走真实 magpie GUI：`authorize` 从 3 分钟降到 **241 毫秒**。
- **不再弹两次浏览器**：CLI 设 `TCB_NO_BROWSER=1`（由 magpie 打开返回的 url），
  并正确置 `opened: false`。写反会变成两边都不开、浏览器根本不出现。
- 已登录本机且已配置过时走缓存快路径，不弹浏览器；
  新增 `state.json` 记住 envId/key/baseURL，避免每次都探测＋部署。
- `authorize` 内不再触发 CLI 安装（`findInstalledTcb` 只查不装），
  把 20MB 下载彻底移出 60 秒预算。
- `signal` 贯通到子进程：magpie 取消时 kill `tcb`，否则它会继续轮询满 10 分钟。
- 测试增至 29 个用例 / 81 个断言，新增「authorize 必须快速返回」「只查不装」
  「state 完整性」「设备码 URL 构造」四类回归。

## 0.4.1 — 2026-12-02

重画图标：云在上、向下收窄的三道流在下，表达「请求穿过网关落到模型」。
修两个渲染问题：直线笔画的包围盒宽度为零导致 `objectBoundingBox` 渐变不显示
（改用 `userSpaceOnUse`）；云描边超出圆角矩形被裁切（内收并加内描边）。
已核对 16/32/48 px 下可辨识。

## 0.4.0 — 2026-12-01

一键登录：浏览器授权后自动部署网关并取密钥，用户全程不碰密钥。

- 新增 `bootstrap.mjs`：插件内的自动配置（登录、选环境、部署、读密钥、推导地址）；
- 登录方式改为两种：`oauth`（一键，浏览器授权）与 `api`（手动粘贴，保留给已有网关）；
- 已登录时跳过浏览器，直接复用已部署的网关；
- 没有 CLI 时自动装到 magpie 配置目录（约 20MB，仅一次）；
- **修（严重）**：部署会整体替换 `GATEWAY_KEYS`，用单把钥匙部署会吊销函数里其余的钥匙
  —— 实测导致正在使用的第二把钥匙立刻 401。现在部署接受完整列表，且一键流程会先读回
  已有钥匙再合并，不会因为一次检测失败而静默吊销；
- 修：`packageRoot` 用 `URL.pathname` 会得到 `%20` 编码路径，改用 `fileURLToPath`；
- 测试增至 25 个用例 / 65 个断言。

## 0.3.0 — 2026-12-01

一条命令从零到能用：`node setup/setup.mjs`。

- 新增 `setup/`：网关云函数 + 部署脚本；
- 脚本自动完成：检查登录 → 选环境 → 生成本机专属密钥 → 部署函数 →
  建 `/ai` 访问服务 → 推导网关地址 → 写入 magpie 插件配置 → 登录 → 发一次真实请求；
- 密钥现场随机生成，每台机器一把，不入库、不回显明文（只打指纹）；
- 支持 `--dry-run`（只看不做）与 `--env <id>`（跳过选择）；
- 修：Windows 上含空格路径导致 CLI 调用失败（`.cmd` 走单条命令行，`.exe` 关掉 shell）；
- 修：`tcb service list` 不返回域名，改由 `env detail` 的 StaticDomain + Region 推导；
- 修：部署时可能弹出「是否使用默认配置」把脚本挂死，改为喂入确认；
- 从公开版网关移除 `trymodel` / `probeurl` 两个诊断端点（可绕白名单 / 可对外发请求）。

## 0.2.0 — 2026-12-01

按 magpie 插件规范重做，成为标准的 provider 插件。

- 包名改为带作用域的 `@ki11a-conton/opencode-cloudbase-auth`；
- 通过官方检查器：0 fail / 0 warn，`--load` 真实 import 通过；
- 提供 `icon.svg`、`registry.json` 条目、MIT 许可证、publish 工作流；
- 本机清洗改为在 `loader` 的 `fetch` 中执行，出网前抹掉身份词；
- 修：`/v1` 段缺失导致 404 —— magpie 只拼 API 路径，插件现在自行补全；
- 修：`authorize` 拿不到密钥（magpie 只传 prompts 答案），改为交给 magpie 原生保存 key；
- 修：额度窗口把绝对值塞进 `used` 会被读成百分比并挂起 provider，改为百分比 + `amount`；
- 测试从 15 项扩到 14 个用例 / 41 个断言，全部离线。

## 0.1.0

首个可有可无的版本，未发 npm。




