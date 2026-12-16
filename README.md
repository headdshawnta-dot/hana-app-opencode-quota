# API 额度

一个 Hana v2 App。打开卡片就能看到手上几家 AI 编码服务的额度用量，不用再逐个登录网页控制台。

![cover](ui/assets/cover.svg)

![卡片界面](docs/screenshot-card.png)

## 支持的服务

| 服务 | 额度窗口 | 额外信息 |
|---|---|---|
| **OpenCode Go** | 5 小时 / 本周 / 本月 | 纯百分比，无金额 |
| **Command Code** | 5 小时 / 本周 / 本月 | 剩余余额、当前套餐、周期结束时间 |

两段上下排列，各自独立取数：某一家没配 key 或接口出错，另一家照常显示。

## OpenCode Go 显示什么

三个进度条，对应三档额度窗口：

| 窗口 | 含义 |
|---|---|
| 5 小时 | 滚动窗口，占月额度的 20%，用满会立刻卡住 |
| 本周 | 占月额度的 50% |
| 本月 | 月额度基准，100% |

每条下面跟着倒计时，告诉你还有多久重置。用量过 70% 转黄，过 90% 转红，阈值可在设置里改。

## Command Code 显示什么

两个窗口进度条（5 小时 / 本周），再加一条本月的金额进度：

- **本月**这一行不是接口直接给的窗口，而是 `已用金额 ÷（已用 + 剩余）` 算出来的池子
- 标题右侧同时显示余额和套餐名，例如 `余额 $38.20 / $60.00，套餐 pro`
- 订阅周期结束时重置

窗口空着（`used = 0` 且没有排定的重置点）时，倒计时位置写「未开始」，不当成数据缺失。

## 输出速度

额度下面还有一块「输出速度」，输入区那一行也会跟着显示。它回答的问题是：这条回答现在跑多快。

- **流式中**：每秒刷新一次估算速度，以及本段已出的 token 数
- **停下来**：换成上一段的实测值，带 token 数、耗时、缓存命中率、模型名

两个数来源不同，所以分开写：

| 场景 | 来源 | 性质 |
|---|---|---|
| 流式中 | `message_update` 的文本增量，按中英分别折算 token | 估算，实时 |
| 结束后 | `llm_usage` 账目里的真实输出 token | 实测 |

估算不是死系数。每次请求结束后拿真实 token 数回来校正折算系数（指数平滑），所以中文英文混排不会一直偏。卡片上会写「估算已按 N 次真实用量校准」，N 是从装上到现在校准过的次数。

账目里的 `durationMs` 有时是 0 或个位数毫秒，那种值一律不采信，改用自己观测到的这段流的起讫时间。分子仍然是真实 token 数。

没测到数的时候这一项会收起来，不拿横杠占位。

code 模式的会话也能显示。那些会话不在 `session:list` 的默认命名空间里，要靠 `session:get` 带 `scope: "all"` 按路径解析会话 id。

## 它同时是一个工具

除了卡片，它还注册了一个 `api_quota` 工具给 Agent 用。意义在于：人看到 62% 只能决定「省着点」，Agent 看到同一个数能决定「这个任务换便宜模型跑，把额度留给关键判断」。

在 Hana 设置里给对应 Agent 开启这个 App 的工具权限后，Agent 就能在跑长任务前自己先查一次。

## 安装

1. 在 Hana 的应用管理里导入这个目录，或 `dist/` 下的安装包
2. 确认安装卡（它申请五样：访问 `opencode.ai` 与 `api.commandcode.ai` 两个域名、把工具暴露给模型、读用量账目、读会话列表、写输入区状态）
3. 打开 Hana 设置页，左侧导航里找「API 额度」，把要用的 key 填进去；只填一家也能跑

## 拿 key

**OpenCode**：登录 [opencode.ai/console](https://opencode.ai/console)，账户菜单里找 **Personal API keys**，新建一把。权限选只读，有效期按需选，30 天也够用，到期重建即可。不需要付费、预算或写权限。

**Command Code**：在 commandcode.ai 后台建 key，通常以 `user_` 开头。卡片会先用它请求 `/alpha/whoami` 确认身份，再取额度。

## 数据从哪来

**OpenCode**：`GET https://opencode.ai/zen/go/v1/usage`，Bearer 认证，返回三段窗口的百分比和重置时间。

**这个端点没有官方文档。** 官方公开的 Console API 只有 budgets 那一条（见 [opencode.ai/v2/docs/console/api](https://opencode.ai/v2/docs/console/api)），返回的是月度花费而不是套餐窗口；套餐窗口的接口只喂给控制台页面，社区是从页面实现里摸出来的（相关请求：[anomalyco/opencode#31084](https://github.com/anomalyco/opencode/issues/31084)）。

**Command Code**：`/alpha/*` 一组内测路由，四个请求：

| 路由 | 取什么 |
|---|---|
| `/alpha/whoami` | 组织 id 与账号，后续请求用它拼 `orgId` |
| `/alpha/billing/credits` | 剩余额度拆分（月付 / 购买 / 赠送）与窗口上限 |
| `/alpha/billing/subscriptions` | 套餐名、状态、当前计费周期起止 |
| `/alpha/usage/summary` | 周期内已用金额 |

同样是 `alpha` 前缀的未公开接口。这个 App 的设计原则是：**接口一坏就明确说坏了，不拿上一次的数据装作还在工作。**

## 已知的边界

- **OpenCode 只有百分比，没有金额。** 端点不返回美元数，做不出「还剩 12 美元」。Command Code 那边有金额。
- **没有按模型的明细。** 两家都只给账号整体视角，传 `?model=` 无效。文档里额度是按模型定义的，但接口层面拿不到那个切面。
- **Command Code 的四个请求里，三个是「失败就降级」**：余额、套餐、汇总任一拿不到，只是对应信息缺失，不会让整段变红；只有 whoami 失败才判定这一段不可用。
- **速度是估算加校正，不是逐 token 计时。** 流式中那一段按字符折算，误差靠真实用量往回校；只有请求结束后的那个数才是实测。

## 挂久了会怎样

卡片和后台之间靠一张宿主签发的票据。票据有两种失活方式，都不受应用控制：

| 情况 | 什么时候发生 |
|---|---|
| `app_surface_session_expired` | 票据签发满 12 小时 |
| `app_surface_session_revoked` | 卡片视图被关掉或重建（重载应用、重开同一张卡），旧票据立刻作废，跟挂了多久没关系 |

所以「挂不到 12 小时就过期」是正常的，第二种失效不按时间算。

票据一断，`/quota` 就只回 403。这个应用的处理是：**数据走应用存储，不走票据。**

1. 每次取数成功，后端把结果写一份快照进应用存储（`ctx.storage.global`，需 owner 身份代发，不受票据影响）
2. 卡片拿到 403 就转成存储模式：读快照渲染，标注读数时间；快照超过 4 分钟就写一个请求键，后端的存储监听收到就去取一次数
3. 新快照落盘时卡片订阅到变化，直接刷新；之后每 5 分钟重复一次

结果是票据过期后卡片继续按 5 分钟一颗的节奏更新，页脚写着读数时间。要回到实时通道只能关掉卡片重开（宿主会签新票）。

应用存储里一条快照都没有时，卡片才会整面报错。那种情况只会发生在刚装好还没成功取过数就断票。

## 错误怎么读

卡片不会只说「失败」，每种失败都有对应的话：

| 代码 | 意思 |
|---|---|
| `NO_KEY` | 这一家还没填 key |
| `KEY_MALFORMED` | 那一栏里有中文或全角符号，不像 key（会指出是第几个字符） |
| `KEY_MASKED` | 读到的是 `********` 掩码，真正的值没存进去 |
| `KEY_INVALID` | 401，key 失效或过期 |
| `NO_SUBSCRIPTION` | 403，这把 key 没有对应计划权限 |
| `ENDPOINT_MOVED` | 404，接口搬家了，需要更新这个 App |
| `EMPTY_PAYLOAD` | 接口通了但没有可显示字段，多半是字段改名 |
| `NETWORK` | 请求真的没发出去 |

## 设置项

| 字段 | 说明 |
|---|---|
| `apiKey` | OpenCode API key，敏感字段，读回时宿主会掩码 |
| `commandCodeKey` | Command Code API key（`user_` 开头），留空则不显示这一段 |
| `warnPercent` | 转黄阈值，默认 70 |
| `dangerPercent` | 转红阈值，默认 90 |

## 开发

```sh
# 静态校验
node <hana-app-creator>/scripts/validate_app.mjs --dir . --json

# 启动冒烟（需要 Electron 运行时）
node <hana-app-creator>/scripts/validate_app.mjs --dir . --smoke --json

# 打包
node <hana-app-creator>/scripts/pack_app.mjs --dir . --publisher "You" --out ./dist
```

目录结构：

- `index.js` 后端入口：取数、错误分类、注册工具与路由
- `ui/panel.html` + `ui/assets/panel.js` 卡片界面
- `sdk/` 随包携带的 Hana App SDK，运行时不依赖宿主 `node_modules`

## 许可

MIT
