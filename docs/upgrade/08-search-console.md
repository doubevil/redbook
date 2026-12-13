# 本地搜索台

状态：已实现。
日期：2026-12-13
关联：`03-data-flow.md`、`06-risk-assessment.md`、`07-local-ui.md`

## 1. 目标

在已经监听 `127.0.0.1` 的研究页上，完成三件事：

1. 提交一次搜索需求。一次需求只有一个目标：关键词、话题名、笔记链接或笔记 id、作者。这是 `opc collect` 的同一种输入，不是 `demands` 表里的需求陈述。
2. 监控这次搜索的执行状态。批次还在跑时，页面能看到当前状态、停止原因和已经写下的事件。
3. 查看这次搜索的结果。结果是本批次入库的笔记，链回已有的笔记页。

`07` 的总览、笔记、需求和机会页保持只读。搜索台是旁边的一组路径，不把研究判断搬进网页。

## 2. 边界

- 仍只绑定 `127.0.0.1`。不接受局域网地址，不加账号。
- 搜索仍调用现有 `runCollect()`。网页不另写一套请求、映射或限额。
- 默认限额不变：1 页、最多 15 篇（作者任务 10 篇）、详情间隔 20 秒、评论关闭、并发 1。留空就是这些默认值。要更高的页数或篇数，必须在表单里填数字，和命令行显式传参同一含义。
- 进程里同时只跑一次采集。第二次提交得到「已有搜索在进行」，不排队、不并行。这不是任务队列。
- 页面不出现 Cookie、`xsec_token`、`raw_json`，也不提供填写 Cookie 的输入框。
- 不在搜索过程中跑规则、模型或评分。
- 页面不提供中途停止。采集器遇到验证码或 IP 限制仍会自己停。关掉 `opc ui` 会中断进行中的那一次，已经入库的笔记保留。
- 不引入前端框架，不执行页面脚本。刷新用 HTML 的 meta refresh。

## 3. 页面

导航增加「搜索」。进行中的详情页头部仍写「本机」，因为这时页面已经不只是只读。

| 路径 | 方法 | 内容 |
|---|---|---|
| `/searches` | GET | 批次列表：目标、种类、状态、开始时间、笔记数、停止原因 |
| `/searches/<id>` | GET | 这一次的限额、状态、事件、以及阶段 10 的结果 |
| `/searches/new` | GET | 提交表单。阶段 8、阶段 10 不提供此页 |
| `/searches` | POST | 校验后启动一次采集，然后重定向到详情 |

状态用中文：进行中、完成、部分完成、失败、已停止。事件操作用中文：搜索、读笔记、评论、作者资料、作者笔记。事件结果用中文：成功、空、错误、验证码、访问受限、跳过。

进行中的详情页每 3 秒刷新自身。结束后去掉这段刷新。

事件里的 `request_key` 若是网址，只显示路径，去掉查询串。笔记链接继续用已有的 `web_url` 白名单：只允许 `http` 和 `https`。

结果区列出本批次 `note_metrics` 连上的笔记：标题、作者昵称、本批次的点赞、收藏、评论、分享。缺计数写「未知」，不写 0。每条链到 `/notes/<note-id>`。这里不按评论者问题排序，排序是研究总览的口径。

## 4. 提交

表单字段：

| 字段 | 规则 |
|---|---|
| 目标种类 | 四选一：关键词、话题名、笔记、作者 |
| 目标 | 必填，去掉首尾空白后非空 |
| 页数 | 可空。填写时为大于等于 1 的整数 |
| 最多笔记 | 可空。填写时为大于等于 1 的整数 |
| 间隔毫秒 | 可空。填写时为大于等于 0 的整数 |
| 采集评论 | 默认不勾选 |
| 评论页数 | 只有勾选评论时才读取，默认 1 |

种类和目标以外的数字交给 `runCollect()` 已有的限额判断。网页不另设一套上限。

登录沿用 `getClient()`，在每次提交时调用，不在页面上收集 Cookie。`opc ui` 增加与 `opc collect` 相同的 `--cookie-source`、`--chrome-profile`、`--platform`、`--global`。不增加 `--cookie-string`。帮助文本可以出现这些选项，但响应 HTML 里不出现 cookie 字样。

读登录失败时，页面只写「无法读取本机登录状态」，不转述原始异常。此时不建批次。

```mermaid
sequenceDiagram
  participant B as 浏览器
  participant S as ui server
  participant C as runCollect
  participant D as MySQL

  B->>S: POST /searches
  S->>S: 校验来源、表单令牌、字段、是否已有进行中的搜索
  S->>S: getClient
  S->>C: 启动采集，连接单独持有
  C->>D: 插入 running 批次和任务
  C-->>S: 批次 id
  S-->>B: 303 /searches/id
  loop 直到批次结束
    B->>S: GET /searches/id
    S->>D: 读取已提交的批次、事件、笔记
    S-->>B: 状态页
  end
```

HTTP 请求不等待采集结束。`CollectDeps` 增加可选的 `onStarted(batchId, taskId)`，在任务行插入之后调用。详情页拿到 id 时，批次状态已经是 `running`。

采集使用自己的数据库连接，用完关闭。页面每次读取另开连接。笔记和事件今天是短事务或自动提交，所以刷新能看见已经写完的行。不要把整次采集包进一个长事务。

同一进程用一个槽位记下进行中的批次。槽位清空发生在 `runCollect` 的 finally 之后。两个标签同时提交时，只有先进入槽位的那一次会启动。

## 5. 本机写入的约束

阶段 9 才接受 POST。在此之前，非 GET、HEAD 仍是 405。

POST 同时满足下面四条才处理：

- `Content-Type` 是 `application/x-www-form-urlencoded`，正文不超过 8KB。
- `Origin` 存在且等于 `http://127.0.0.1:<本端口>`。没有 `Origin` 的请求拒绝。
- 隐藏字段里的令牌与进程启动时生成的令牌一致。比较用恒定时间。令牌不入库。
- 响应头 `content-security-policy` 的 `form-action` 在有表单之后改为 `'self'`。阶段 8 保持 `form-action 'none'`。

其它头：`cache-control: no-store`、`x-content-type-options: nosniff`、`referrer-policy: same-origin`、`default-src 'none'`。`no-referrer` 会让浏览器把表单的 `Origin` 写成 `null`，来源校验会拒绝这次提交。

## 6. 模块

不新增表。

| 文件 | 职责 |
|---|---|
| `src/opc/ui/read.ts` | 增加批次列表、批次详情、事件、本批次笔记的只读查询 |
| `src/opc/ui/pages.ts` | 渲染列表、状态、时间线、结果和表单 |
| `src/opc/ui/server.ts` | 路由、刷新、POST、槽位、重定向 |
| `src/opc/ui/submit.ts` | 解析表单、校验目标与数字、判断来源和令牌 |
| `src/opc/collect/collector.ts` | 只增加可选的 `onStarted` |
| `src/opc/register.ts` | `opc ui` 增加登录来源选项；把 `getClient` 传进服务 |

`submit.ts` 不 import 客户端，也不写 SQL。测试可以换成一个假的 `runCollect`。

## 7. 实施阶段

阶段 8 先做。它只读，已有的 `opc collect` 跑完就能在网页里核对。阶段 10 把结果放上同一张详情页。阶段 9 最后做，因为那时页面才会去读浏览器登录态并请求小红书。

```mermaid
flowchart LR
  p8[8 状态页]
  p10[10 本批次结果]
  p9[9 提交并启动]
  p8 --> p10
  p8 --> p9
```

### 阶段 8 — 搜索状态页

目标：网页列出已有批次，并打开一次搜索的状态和事件。不能提交。

涉及文件：

- `src/opc/ui/read.ts`
- `src/opc/ui/pages.ts`
- `src/opc/ui/server.ts`
- `test/opc/ui.test.ts`

验收：

- 库里有一次 `running` 和一次 `stopped` 时，列表能区分「进行中」和「已停止」，并显示停止原因。
- 详情按时间列出事件。网址形态的 `request_key` 不带查询串。
- 页面正文不含 `xsec_token`、`raw_json` 和测试用的令牌值。
- POST 仍返回 405。服务仍只在 `127.0.0.1`。
- 总览、机会、需求页的现有断言保持通过。
- 进行中的详情含 3 秒刷新；已结束的详情不含。

此阶段不调用 `getClient`。

### 阶段 10 — 本批次结果

目标：在阶段 8 的详情页上看到这次入库的笔记。

涉及文件：

- `src/opc/ui/read.ts`
- `src/opc/ui/pages.ts`
- `test/opc/ui.test.ts`

验收：

- 同一笔记有两个批次的计数时，这次详情只显示本批次的点赞。
- 点赞为 NULL 时显示「未知」。
- 笔记标题中的 `<` 被转义。网页链接只在 `http` 或 `https` 时成为链接。
- 没有笔记时，页面保留状态和停止原因，并写明这次没有入库笔记。
- 结果链到已有的 `/notes/<note-id>`。

此阶段仍然拒绝 POST。

### 阶段 9 — 提交并启动

目标：在本机页面提交一次搜索，并在采集尚未结束时打开它的状态页。

涉及文件：

- `src/opc/ui/submit.ts`
- `src/opc/ui/server.ts`
- `src/opc/ui/pages.ts`
- `src/opc/collect/collector.ts`
- `src/opc/register.ts`
- `test/opc/ui.test.ts`
- 新增 `test/opc/submit.test.ts`

验收：

- 空目标、同时填两种目标、负数页数都拒绝，且假客户端不被调用。
- 留空限额时，传给 `runCollect` 的请求不带 `pageLimit`、`maxNotes`、`paceMs`，评论为关闭。
- 正确提交返回 303，地点是 `/searches/<新批次 id>`。假采集在 `onStarted` 之后仍未结束时，详情已是「进行中」。
- 进行中再次 POST，返回 409，假客户端的搜索只被调用一轮。
- 错误的 `Origin` 或令牌返回 403，不建批次。
- 响应和不含 `--full` 的页面里没有 Cookie、`xsec_token`、`raw_json`。
- `opc collect` 的原有测试不改行为。`opc ui` 帮助文本不提供 `--cookie-string`。
- 测试使用假客户端和注入的等待，不读 Chrome，不发小红书请求，不真的睡 20 秒。

## 8. 不做的事

- 不把 `demands` 的新建、归并、评分做成表单。
- 不加停止按钮、定时搜索、多关键词批量、并发采集。
- 不提高默认页数，不采集推荐流。
- 不在网页里展示或编辑原始 JSON。
- 不把搜索台监听改到 `127.0.0.1` 以外。
