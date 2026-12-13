# OPC Demand Discovery Tool — 实施路线

状态：设计稿。确认前不写业务代码、不安装依赖、不跑迁移。
日期：2026-12-12
关联：`01` 至 `04` 与 `06-risk-assessment.md`

每个阶段结束时，工具都比上一阶段多一块可以单独检查的能力。后一阶段不需要重做前一阶段的表。现有 `redbook search`、`read` 等命令在每个阶段结束后行为不变。

测试用 Node 自带的 `node --test`，放在 `test/opc/`。测试不读 Chrome、不发小红书请求、不调用真实模型。需要客户端的测试传入一个假的对象，只实现被调用的方法。数据库测试连接本机 MySQL 里的独立库，库名必须是 `opc_demand_test`（由测试自己设置 `OPC_MYSQL_DATABASE`）。测试拒绝在 `opc_demand` 上删表。MySQL 没启动时，这些测试失败并说明原因。映射、规则、评分的纯函数测试不连接数据库。

实施仍使用 `package.json` 要求的 Node 22 及以上。

## 阶段 1 — 本地库

目标：有一个可初始化、可重复迁移、可备份的空库。还不能采集。

涉及文件：

- 新增 `src/opc/paths.ts`
- 新增 `src/opc/db/connection.ts`、`migrate.ts`、`schema.sql`
- 新增 `src/opc/register.ts`，只注册 `opc init`、`opc backup`、`opc export`
- 修改 `src/cli.ts`：调用 `registerOpcCommands`
- 修改 `package.json`：增加 `"test": "node --test"`，并加入依赖 `mysql2`
- 新增 `test/opc/migrate.test.ts`、`test/opc/export.test.ts`

验收：

- `redbook opc init` 在本机 MySQL 中建好 `opc_demand`（或连上已有的这个库）并执行迁移。
- 再执行一次 init，迁移不重复，表还在。
- 外键生效：插入一条 `note_sources` 指向不存在的笔记会失败。
- `opc backup` 在 `~/.redbook/opc/backups/` 生成一份 `mysqldump` SQL，并能被导回测试库。
- `opc export` 在空库上生成 JSONL 文件，且文件里没有 Cookie 路径。
- `redbook search --help` 仍只显示原有选项。

测试：迁移执行两遍；唯一约束 `(platform, note_id)` 拒绝重复插入；导出文件不含 `xsec_token` 键。

## 阶段 2 — 受限额的采集

目标：用现有客户端把关键词、指定笔记、话题名、指定作者写入原始表，重复运行不产生重复笔记。

涉及文件：

- 新增 `src/opc/collect/collector.ts`、`map-note.ts`、`map-comment.ts`
- 新增 `src/opc/db/collect-repo.ts`、`content-repo.ts`
- 修改 `src/lib/url.ts`：迁入 `parseNoteUrl()`，`cli.ts` 的 `read` / `comments` 改为调用它，解析结果与现在一致
- `register.ts` 增加 `opc collect`
- 新增 `test/opc/map-note.test.ts`、`map-comment.test.ts`、`collector.test.ts`
- 夹具 `test/opc/fixtures/search-page.json`、`note-detail.json`、`comments.json`，形状对齐 `cli.ts` 里已经读取的 `note_card`、`interact_info`、`user_info`

验收：

- `--keyword` 默认只搜索 1 页，最多入库 15 篇，详情请求之间的等待使用注入的时钟，测试里可以断言调用次数和间隔，不真的睡 20 秒。
- 不传 `--comments` 时假客户端的评论方法不会被调用。
- 同一 `note_id` 采集两次，`notes` 仍为一行，`note_metrics` 为两行（两个批次）。
- 缺 `note_id` 的卡片写入 `collect_events.status=error`，不插入 `notes`。
- 假客户端抛出 `NeedVerifyError` 后批次变为 `stopped`，已写入的笔记还在，后续详情不再请求。
- 不修改 `signing.ts` 与 `cookies.ts`。

测试：映射「1.2万」；缺失的点赞保持 NULL 而不是 0；话题任务的 `note_sources.topic_id` 非空而关键词任务为空。

此阶段不跑规则、不调用模型。

## 阶段 3 — 规则信号

目标：离线标出「不像需求」和「值得人看」的句子，并留下原文引用。

涉及文件：

- 新增 `src/opc/analysis/lexicon.ts`、`rules.ts`
- 新增 `src/opc/db/analysis-repo.ts`
- `register.ts` 增加 `opc signals`
- 新增 `test/opc/rules.test.ts`

验收：

- 「哈哈太好看了」成为 `not_a_demand`。
- 「这个检测仪多少钱」成为 `unconfirmed`，`payment_signal=seeking_paid`，`quote` 等于原句。
- 笔记正文即使包含「多少钱」也是 `author_voice`。
- 规则不写 `demands` 和 `opportunity_scores`。
- 同一内容再跑一次不插入第二行规则抽取。
- 没有网络调用。测试可以用一个会抛错的 provider 占位，确认规则路径根本不 import 它。更直接的做法是 rules 模块的依赖图里不出现 `provider.ts`。

## 阶段 4 — 可替换的模型抽取

目标：在人确认后，把少量文本发给配置的模型，并拒绝没有原文依据的结果。

涉及文件：

- 新增 `src/opc/analysis/provider.ts`、`extract.ts`
- `register.ts` 增加 `opc analyze`、`opc review`
- 新增 `test/opc/extract.test.ts`、`provider-http.test.ts`（HTTP 用本地假服务器，只监听测试端口）

验收：

- 未设置 `OPC_AI_BASE_URL` 时，命令说明缺少配置并以非零状态结束，数据库不变。
- 没有 `--yes` 时不发请求。
- 假模型返回的 `quote` 若不在原文中，该条不入库，运行状态为 `partial`。
- 请求体里没有 `a1`、`web_session`、`xsec_token`。
- `prompt_version` 变化后，相同正文可以再分析一次；版本不变则跳过。
- `opc review` 写入 review 后，原 `raw_result` 仍可查到。

## 阶段 5 — 需求归并

目标：人可以把多条抽取收成一个需求，并沿链接回到评论。

涉及文件：

- 新增 `src/opc/analysis/cluster.ts`（只做完全相同问题句的列表）
- `register.ts` 增加 `opc demand`
- 新增 `test/opc/demand.test.ts`

验收：

- 链接两条不同笔记下的评论抽取后，需求详情能打印两条 `quote` 和两个 `web_url`。
- 模型建议不会自己插入 `demand_evidence`。
- 合并需求后，统计只算保留的那个需求 id。
- 删除不是本阶段的功能；丢弃用 `demands.status=dropped`。

## 阶段 6 — 统计

目标：按第 4 份设计文档的口径打印报告。

涉及文件：

- 新增 `src/opc/analysis/stats.ts`
- `register.ts` 增加 `opc stats`
- 新增 `test/opc/stats.test.ts`

验收用一套固定夹具：

- 笔记 A 点赞很高，评论都是「好看」，问题次数为 0，热度列有数字。
- 笔记 B 点赞为空，两条评论含「多少钱」，付费信号为 2，热度显示未知。
- 排序第一的是笔记 B 所在的关键词，而不是笔记 A。
- 只有一个指标批次时，趋势文案为样本不足。

## 阶段 7 — 机会研究记事

目标：对一个需求做八维记录、人工改分和验证日志。

涉及文件：

- 新增 `src/opc/analysis/opportunity.ts`
- `register.ts` 增加 `opc opportunity`、`opc score`、`opc validate`
- 新增 `test/opc/opportunity.test.ts`

验收：

- 没有评论者证据时，`authenticity` 的客观分为 NULL 或不超过规则允许的低分，绝不为 3。
- 四个以上维度为空时，汇总是「材料不足」，没有平均分。
- `delivery` 为空时，不能通过评分命令把状态改成 `promising`。状态命令与评分命令分开，测试断言状态命令不填充分数。
- 人工改分后，旧的模型分仍能按 `is_current=0` 查到。
- 插入一条 `transaction` 验证不会自动把 `payment` 改成 3。

## 阶段之间的依赖

```mermaid
flowchart LR
  p1[1 数据库]
  p2[2 采集]
  p3[3 规则]
  p4[4 模型]
  p5[5 归并]
  p6[6 统计]
  p7[7 机会记事]
  p1 --> p2
  p2 --> p3
  p3 --> p4
  p3 --> p6
  p4 --> p5
  p5 --> p7
  p6 --> p7
```

阶段 6 可以在阶段 4 之前做：统计对 `unconfirmed` 的规则结果已经有意义。阶段 4 失败或用户不用模型时，阶段 5 仍可用人工把规则抽取连成需求。

## 整个升级不做的事

- 不改签名、Cookie、CDP、`postinstall.js`。
- 不增加发帖、评论、点赞、批量回复。
- 不采集推荐流，不从评论用户向外扩散抓取。
- 不实现话题 id 的笔记流（现有客户端没有这个方法）。
- 不把 `analyze.ts` 的爆款分接进统计。
- 不引入队列和账号系统。采集和写入仍走 CLI。本地只读展示页见 `07-local-ui.md`。在网页上提交搜索、看执行状态和本批次结果另见 `08-search-console.md`，不属于这七个阶段。

## 确认后再做

请先看这六份文档。确认范围、默认限额和本机 MySQL 8 之后，从阶段 1 开始实现。阶段 1 不连接小红书。
