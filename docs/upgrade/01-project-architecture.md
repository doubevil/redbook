# OPC Demand Discovery Tool — 架构设计

状态：设计稿，尚未实施。确认前不改业务代码。
日期：2026-12-12
名称：OPC Demand Discovery Tool（本地需求研究工具）

本文依据当前仓库源码，不依据 README 的功能清单。行号以本次阅读的源码为准，后续上游提交可能使行号偏移。

## 1. 目标与边界

工具帮助一个人从自己指定的小红书内容里积累原始材料，把用户问题整理成可追溯的需求，再对少量候选做商业机会研究。

本工具是本地、单用户、可间断运行的研究记事本，外加一层受限额的采集。它不是商业信息系统，没有多用户、没有服务端、没有任务队列。

核心链路：

```
需求源采集 → 原始数据存储 → 需求识别与结构化 → 统计分析 → 商业机会初步评估
```

采集和 AI 分析分成两次操作。采集只写原始表。没有配置模型时，研究流程仍然成立。

## 2. 可以直接复用的能力

登录、Cookie、签名、平台选择保持原样。新代码只调用，不改这些文件的算法：

| 能力 | 位置 | 新模块怎么用 |
|---|---|---|
| Cookie → 客户端 | `src/cli.ts` `getClient()`（约第 282–325 行） | 命令注册时把这个函数传进 OPC 模块 |
| 主站 / 创作者签名 | `src/lib/signing.ts`、`src/lib/creator-signing.ts` | 只经过 `XhsClient`，OPC 不直接签名 |
| 大陆站 / 国际站主机 | `src/lib/platform.ts` | 沿用客户端上的 `platformId` |
| 登录探测与平台缓存 | `src/lib/detect.ts` | 仍由 `getClient()` 内部调用 |
| 浏览器 Cookie 与 CDP | `src/lib/cookies.ts`、`src/lib/cdp-cookies.ts` | 不在采集器里再读一次浏览器 |
| 关键词搜索 | `XhsClient.searchNotes()`，`src/lib/client.ts` 第 292–308 行 | 关键词采集的唯一搜索入口 |
| 笔记详情 | `getNoteById()` 第 310–322 行，失败时 `getNoteFromHtml()` 第 461–496 行 | 与 `read` 命令同一顺序：有 `xsec_token` 先走 feed API，失败再解析 HTML |
| 评论分页 | `getComments()` 第 342–353 行 | 默认只取第一页 |
| 子评论 | `getSubComments()` 第 421–433 行 | 数据模型预留父评论字段；第一期采集不调用 |
| 作者资料 | `getUserInfo()` 第 246–255 行 | 默认只保存笔记卡片上的作者摘要；`--with-author` 才请求主页 |
| 作者笔记列表 | `getUserNotes()` 第 257–290 行 | 仅在明确指定作者时使用，并受条数上限约束 |
| 笔记网页链接 | `src/lib/url.ts` `buildWebUrl()` / `enrichWithWebUrl()` | 写入 `notes.web_url` |
| 错误类型 | `XhsApiError`、`NeedVerifyError`，`client.ts` 第 13–32、168–237 行 | 验证码、HTTP 406、`-100`、`-104`、`300012` 时停止本批次并记入采集记录 |
| 互动字段的现有读法 | `src/cli.ts` 搜索结果约第 526–539 行，笔记正文约第 602–613 行 | 映射 `interact_info.liked_count`、`collected_count`、`comment_count`、`share_count` |
| 评论字段的现有读法 | `src/cli.ts` 第 653–659 行，`src/lib/analyze.ts` `analyzeComments()` | 映射 `id`、`content`、`like_count`、`user_info.nickname`、`create_time`（时间字段以实际 JSON 为准，映射层集中处理别名） |

`search`、`read`、`comments`、`user`、`user-posts` 这些命令继续原样可用。OPC 不把它们的终端输出当数据源，而是直接调用 `XhsClient`，避免解析人读文本。

低频方面已有先例，但没有可复用的采集调度器：`user-posts --all` 的页间默认延迟是 3000ms（`src/cli.ts` 第 698–722 行）；`SKILL.md` 把阅读研究的建议节奏写成大约每篇 20 秒。新采集器采用更保守的默认值，不把 3 秒页间延迟当成需求采集的默认速度。

## 3. 不能当成需求研究能力来复用

这些模块解决的是另一件事。调用它们会把热度、爆款或写操作混进需求判断。

| 模块 | 原因 |
|---|---|
| `src/lib/analyze.ts` 的 `computeViralScore`、`computeEngagement` | 分数由点赞、收藏、评论构成，衡量的是内容热度 |
| `analyzeComments()` 的二元组「主题」 | 统计的是汉字对，不是用户问题 |
| `QUESTION_PATTERN`（`analyze.ts` 第 116 行） | 只匹配结尾问号。可以当作规则层的一个弱信号，不能单独认定需求 |
| `src/lib/health.ts` | 判断笔记是否被限流，与市场需求无关 |
| `src/lib/template.ts`、`src/lib/reply-strategy.ts` | 内容模板和自动回复。OPC 不发评论、不点赞、不发布笔记 |
| `src/lib/render.ts` | 离线出图，与研究链路无关 |
| `getHomeFeed()` | 推荐流没有研究范围，默认不采集 |
| `searchTopics()`（`client.ts` 第 719–725 行） | 这是发笔记时搜索话题名的创作者接口，返回的不是该话题下的笔记列表 |

话题采集的范围需要写清楚：仓库里没有「按话题 id 拉取笔记」的方法。第一期的话题任务用话题名称调用已有的 `searchNotes()`，并在来源表记下这是话题名搜索。若 `searchTopics()` 能解析出平台话题 id，只把该 id 存为来源属性，不据此扩大抓取。

`parseNoteUrl()` 目前在 `src/cli.ts` 第 1895–1918 行，只识别含 `xiaohongshu.com` 的路径。第一期研究默认大陆站。实施时把这个函数挪到已有的 `src/lib/url.ts`，`cli.ts` 改为调用，行为保持不变，OPC 与 `read` 共用同一套链接解析。

## 4. 新增模块

新代码放在 `src/opc/`。现有 `src/lib/` 继续只放平台客户端。

```
src/opc/
  register.ts                 向 commander 注册 `redbook opc`，注入 getClient
  paths.ts                    备份与导出目录 ~/.redbook/opc
  collect/
    collector.ts              限额、间隔、顺序执行、遇验证码/封禁即停
    map-note.ts               搜索卡片 / 详情 JSON → 笔记与作者行
    map-comment.ts            评论 JSON → 评论行
    url.ts                    仅再导出 url.ts 中的解析结果，不另写一套规则
  db/
    connection.ts             用 mysql2 连接本机 MySQL，用完关闭
    migrate.ts                按编号执行 schema
    schema.sql                表结构
    collect-repo.ts
    content-repo.ts           笔记、评论、作者、指标、来源
    analysis-repo.ts
  analysis/
    rules.ts                  不联网的信号标注
    provider.ts               模型接口
    extract.ts                调用模型，校验引用片段
    cluster.ts                需求归并建议；归并结果需人工确认后落库
    stats.ts                  只读 SQL 统计
    opportunity.ts            八维评分与验证记录
    lexicon.ts                可编辑的求助/付费用语，不写进模型提示词以外的地方
  export.ts                   备份与导出
```

模块边界：

| 模块 | 允许依赖 | 不允许 |
|---|---|---|
| collect | `XhsClient`、db repos、mapper | 调用模型、写需求表、写机会表 |
| db | `mysql2`、SQL 文件 | 知道小红书 URL 怎么签 |
| analysis/rules、stats | 已入库的原文与计数字段 | 发 HTTP 请求 |
| analysis/extract | provider 接口、原文 | 读取 Cookie、调用 `XhsClient` |
| opportunity | 需求、证据、人工输入 | 在缺数据时填默认高分 |

`register.ts` 是唯一接到 `src/cli.ts` 的地方。

## 5. 需要改动的现有文件

实施阶段才改，而且只做接入，不改原命令行为。

| 文件 | 改动 |
|---|---|
| `src/cli.ts` | 增加一次 `registerOpcCommands(program, { getClient })`。`getClient` 仍留在此文件。既有命令的 action 不改 |
| `src/lib/url.ts` | 迁入现有 `parseNoteUrl()`，逻辑不变 |
| `package.json` | 增加 `test` 脚本，指向 `node --test`。运行时依赖增加 `mysql2` |
| `tsconfig.json` | 已包含 `src/**/*`，一般不用改 |

不改：`signing.ts`、`creator-signing.ts`、`cookies.ts`、`cdp-cookies.ts`、`detect.ts`、`platform.ts`、`client.ts`、`postinstall.js`、既有写操作命令。

## 6. 调用关系

```mermaid
flowchart TD
  user[用户命令 redbook opc]
  reg[src/opc/register.ts]
  gc[cli.ts getClient]
  client[XhsClient]
  col[collector.ts]
  map[map-note / map-comment]
  db[(本机 MySQL opc_demand)]
  rules[analysis/rules.ts]
  ai[analysis/extract.ts]
  provider[provider.ts 可替换]
  stats[analysis/stats.ts]
  opp[analysis/opportunity.ts]

  user --> reg
  reg --> gc
  gc --> client
  reg --> col
  col --> client
  col --> map
  map --> db
  reg --> rules
  rules --> db
  reg --> ai
  ai --> provider
  ai --> db
  reg --> stats
  stats --> db
  reg --> opp
  opp --> db
```

一次关键词采集的顺序：

1. `getClient()` 得到已登录的 `XhsClient`。失败则不建批次。
2. 写入 `collect_batches`（running）和一条 `keyword_search` 任务。
3. `searchNotes()`，只请求允许的页数。每条搜索卡片经 mapper 做 upsert，并写 `note_sources`、`note_metrics`、`collect_events`。
4. 对入选笔记逐条 `getNoteById` / `getNoteFromHtml`，更新正文。两条请求之间等待 `pace_ms`。
5. 若本次显式打开评论，再对每篇笔记调用 `getComments()`，默认一页。
6. 作者主页请求默认不发。
7. 结束时把批次标成 `succeeded`、`partial` 或 `failed`。验证码与 IP 限制记为 `stopped`，已写入的原始行保留。

分析命令只读数据库。统计命令只发 SQL。机会评分读取已确认的需求和人工输入。

日志有两处：`collect_events` 保存每次平台调用的结果；终端只向 stderr 打进度，格式对齐现有 `user-posts` 的 `process.stderr.write`。不把 Cookie 打到日志里。

## 7. 采集的默认限额

默认值写进采集器，命令行可以在当次调低，调高必须显式传参。

| 项 | 默认 |
|---|---|
| 搜索页数 | 1 页（现有客户端每页 20 条） |
| 实际入库笔记数 | 最多 15 篇 |
| 笔记详情间隔 | 20000 ms |
| 评论 | 关闭 |
| 评论页数 | 若打开，则 1 页 |
| 子评论 | 关闭 |
| 作者主页 | 关闭 |
| 作者历史笔记 | 关闭；若指定作者，最多 10 篇 |
| 并发 | 1 |
| 遇到 `NeedVerifyError` 或错误码 `300012` | 停止本批次 |

这些数字是研究时的保护默认值，不是平台官方配额。平台没有在本仓库公布稳定配额。实施时把数字放在 `collector.ts` 顶部的具名常量里，方便以后改，而不散落在命令解析中。

## 8. 与上游接口变化的隔离

小红书字段名已经有两套写法（`note_id` / `noteId`，`xsec_token` / `xsecToken`），见 `client.ts` 专辑解析。映射只发生在 `map-note.ts` 和 `map-comment.ts`：

- 每个业务字段有按顺序尝试的键名列表。
- 映射结果带 `missing` 列表。缺标题仍可入库，缺 `note_id` 则记一条失败的 `collect_events`，不写入 `notes`。
- `raw_json` 保存本次响应，便于以后改映射再跑，而不必立刻重新请求。
- 映射函数是纯函数，用夹具测试，不启动浏览器。

`XhsClient` 的方法签名保持为 OPC 的平台边界。上游若更换搜索路径，只改 `client.ts` 一处；OPC 仍调用 `searchNotes()`。

## 9. 运行形态

继续使用现有 CLI：`redbook opc <子命令>`。不新增常驻进程。研究数据在本机 MySQL 的 `opc_demand` 库。备份 SQL 和 JSONL 导出放在 `~/.redbook/opc/`。模型如果启用，由用户配置的 HTTP 接口访问，OPC 进程本身不监听端口。
