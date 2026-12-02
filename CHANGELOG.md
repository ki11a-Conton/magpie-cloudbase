# Changelog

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
