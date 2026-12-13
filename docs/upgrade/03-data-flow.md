# OPC Demand Discovery Tool — 数据流转

状态：设计稿，尚未实施。
日期：2026-12-12
关联：`02-database-design.md`、`04-analysis-design.md`

## 1. 三条分开的数据

| 数据 | 例子 | 产生时机 | 能否在没有模型时存在 |
|---|---|---|---|
| 原始记录 | 笔记正文、评论、互动计数、来源关键词 | 采集 | 能 |
| 结构化观察 | 「评论者在问预算」「这句话还不能确定是需求」 | 规则或模型，且可人工改 | 规则层能；模型层可选 |
| 研究判断 | 归并后的需求、八维评分、访谈记录 | 人确认之后 | 能，而且应由人完成确认 |

原始记录不读取分析表。统计可以同时读两边，但输出里分成「热度」和「需求信号」两块。

## 2. 采集怎么落库

以关键词「租房 甲醛」为例。用户执行的是一次有上限的采集，不是循环监控。

```mermaid
sequenceDiagram
  participant U as 用户
  participant C as collector
  participant X as XhsClient
  participant M as mapper
  participant D as MySQL

  U->>C: opc collect --keyword "租房 甲醛"
  C->>D: 插入 batch=running, task=keyword_search
  C->>X: searchNotes 第 1 页
  X-->>C: items[].note_card
  C->>M: 纯函数映射
  M-->>C: 笔记草稿或 missing note_id
  C->>D: upsert authors/notes，插入 note_sources、note_metrics、collect_events
  loop 最多 15 篇，间隔 20 秒
    C->>X: getNoteById，失败则 getNoteFromHtml
    C->>D: 更新 notes.body 与 raw_json，再写一条 collect_event
  end
  C->>D: batch=succeeded 或 stopped
```

评论默认不进这条链路。用户加上 `--comments` 后，才在每篇详情成功之后调用 `getComments()`，并把评论 upsert 到 `comments`。评论请求同样计入间隔，并占用 `collect_events.operation = list_comments`。

指定笔记时跳过搜索：任务种类为 `note`，`target_url` 保存用户输入，`notes.web_url` 保存 `buildWebUrl()` 的结果。关键词列为空。来源关系仍有一行 `note_sources`，这样「这篇笔记是谁让我采集的」可以追溯。

指定话题名时任务种类为 `topic_name`。实际请求仍是 `searchNotes(话题名)`。`topics` 与 `note_sources.topic_id` 记录这个区别，避免以后把话题搜索和普通关键词搜混成同一个计数。

指定作者时任务种类为 `author`。先 `getUserInfo()`，再 `getUserNotes()`，条数默认不超过 10。这是用户点名的样本，不从评论区作者向外扩展。

## 3. 字段从接口到表

映射只承认当前 CLI 已经在用的形状，其他键名作为别名尝试。实施时用真实 `--json` 响应校对夹具；设计阶段不假装已经见过完整字段表。

笔记：

| 表字段 | 搜索卡片 / 详情中依次尝试的键 |
|---|---|
| `note_id` | `note_id`，`noteId`，`id` |
| `title` | `title`，`display_title`，`displayTitle` |
| `body` | `desc`，`description` |
| `note_type` | `type` |
| `published_at` | `time`，`timestamp`，`last_update_time`。无法解析则 NULL |
| 作者 id | `user.user_id`，`user.userId`，`user_id` |
| 作者昵称 | `user.nickname`，`user.nick_name`，`user.nickName` |
| 点赞 / 收藏 / 评论 / 分享 | `interact_info.liked_count` 等，与 `cli.ts` 第 535–539、607–612 行一致 |
| `web_url` | 已有 `webUrl`，否则用 note id 与 `xsec_token` 调用 `buildWebUrl()` |
| `xsec_token` | `xsec_token`，`xsecToken`，或用户 URL 上的查询参数 |

评论：

| 表字段 | 键 |
|---|---|
| `comment_id` | `id`，`comment_id` |
| `content` | `content` |
| `like_count` | `like_count` |
| 作者 | `user_info.user_id`，`user_info.nickname` |
| `commented_at` | `create_time`，`createTime`。无法解析则 NULL |
| 所属笔记 | 本次请求的 note 主键，不从评论正文猜测 |

计数里的「1.2万」按 `src/lib/reply-strategy.ts` 已有的 `toNum()` 规则理解（万、亿）。映射层复制这一小段换算，不 import 回复执行器，避免 OPC 依赖会发评论的模块。缺数字保持 NULL。

`raw_json` 存映射前的对象。以后键名变了，可以用库存的 JSON 重放 mapper，这就是「不必为了改解析而重新采集」。重放是一条以后的命令，第一阶段只要把 JSON 存下来。

## 4. 重复采集

同一 `note_id` 再次出现时：

- `notes` 仍是一行。`last_seen_at` 更新。新的标题或正文非空时才覆盖正文并重算 `content_hash`；空响应保留原正文。非空响应才替换 `raw_json`。
- `first_seen_at` 不变。
- 新批次写入新的 `note_metrics`，所以点赞变化能按批次看，而不会覆盖上一次计数。
- 新任务写入新的 `note_sources`。同一任务重跑命中唯一约束，不产生第二条来源。
- 评论按 `comment_id` 同样处理。
- 已有的 `extractions` 不删除。若 `content_hash` 变了，旧证据仍指向旧哈希；统计时把「哈希已过期」单独标出，提示需要重新分析，而不是悄悄沿用旧结论。

采集失败的中途数据保留。批次状态为 `partial` 或 `stopped`。用户可以下次再跑同一关键词，upsert 会补齐，不会把已成功的笔记复制一份。

## 5. 从原文到抽取

分析运行读取 `notes` 和 `comments`，不读取平台。

```mermaid
flowchart LR
  raw[notes / comments]
  run[analysis_runs]
  ext[extractions]
  rev[extraction_reviews]
  dem[demands]
  ev[demand_evidence]
  opp[opportunities]
  score[opportunity_scores]
  val[validations]

  raw --> run
  run --> ext
  ext --> rev
  ext --> ev
  ev --> dem
  dem --> opp
  opp --> score
  opp --> val
```

一次规则运行：

1. 插入 `analysis_runs(kind=rule_signal, provider=NULL)`。
2. 选出还没有相同 `content_hash + origin=rule` 抽取的笔记和评论。
3. 每条正文得到一行 `extractions`。多数评论会是 `not_a_demand`（例如只有表情或「好看」）。有问题迹象的行是 `unconfirmed`，字段能确定才填写，其余保持 NULL。
4. `quote` 必须是该行 `content` 或笔记 `title/body` 的连续子串。对不上就不插入这行，并在运行错误里计数。

一次模型运行：

1. 用户先看到将要发送的条数和大约的输入规模，确认后才发请求。
2. 只发送正文、说话人角色（作者或评论者）和所在笔记的标题。不发送 Cookie、`xsec_token`、`raw_json`。
3. 模型输出写入 `extractions.origin=ai`，`raw_result` 保存模型原文。
4. `quote` 校验失败的条目记为该次运行的失败项，不伪造引用。
5. 未配置模型时命令直接退出并说明如何配置。规则层和原始数据不受影响。

人工修订：

- `opc review` 对一条抽取写入 `extraction_reviews`。
- `edit` 的 `edited_json` 只包含被改的字段。展示时覆盖原字段，原 `raw_result` 仍在。
- 人不能通过评审去改 `notes.body`。原文始终以采集表为准。

## 6. 需求归并

模型或规则可以建议「这两条抽取在说同一件事」，建议先打印，不自动写 `demands`。

用户确认后：

1. 插入或选中一个 `demands` 行。`statement` 用用户自己的一句话，可以用模型草稿当输入。
2. 为每条抽取插入 `demand_evidence`。`linked_by` 为 `human`。若将来允许模型直接链接，用 `ai_suggested`，统计默认只计入 `human`，直到人确认。
3. 被合并掉的需求把 `status` 设为 `merged`，`merged_into_id` 指向保留的那条。证据不搬迁复制，查询时沿着合并指针汇总，避免同一条引用算两次。

同一需求出现在不同笔记里，靠多行 `demand_evidence` 表达，不把笔记 id 数组写进需求表。

## 7. 机会、评分与验证

用户对一个需求创建 `opportunities` 行，状态从 `researching` 开始。

每个维度插入 `opportunity_scores`：

- 有确定性计数规则时，`origin=objective`，分数和理由由 SQL 计数生成。
- 模型草稿使用 `origin=ai`。
- 人修改时把旧的 `is_current` 置 0，插入 `origin=human`。旧的客观分和模型分都还在，报告同时显示「规则算出来的」和「我采用的」。

缺计数或没有人看过时，`score` 保持 NULL，`rationale` 写明缺什么，例如「评论区样本只有 4 条，不足以估计人群规模」。

访谈、原型、用户反馈和实际交易写入 `validations`。这些记录不自动改八维分数。人如果因为一次访谈改分，要再写一条 `origin=human` 的分数，理由里引用验证记录的 id。这样交易事实和判断修订是两条记录。

## 8. 追溯一条结论

报告里的每个需求至少能沿这条链回到原文：

```
opportunity
  → demand
    → demand_evidence
      → extraction.quote + speaker_role + status
        → notes.note_id / comments.comment_id
          → notes.web_url
          → note_sources → keywords 或 topics
          → collect_batches.started_at
```

互动数据从 `note_metrics` 按批次另查，不写进 `extraction`。这样「这篇很热」和「这条评论提出了问题」在追溯时是两列。

## 9. 重新分析

重新分析是一次新的 `analysis_runs`。选择范围可以是：

- 某个关键词下的笔记与评论；
- `content_hash` 已经变了的行；
- 用户指定的 note id。

新抽取与旧抽取并存。需求上的 `demand_evidence` 仍指向旧抽取 id。若旧抽取的哈希过期，机会报告显示「证据原文已更新，需要复核」，直到用户把新抽取也链上或明确拒绝。

删除分析运行不是第一期的功能。误跑的模型结果留在库里，状态可被 review 成 `rejected`。原始表没有删除路径，避免一次分析操作把采集成果清掉。
