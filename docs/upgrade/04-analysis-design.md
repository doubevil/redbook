# OPC Demand Discovery Tool — 分析设计

状态：设计稿，尚未实施。
日期：2026-12-12
关联：`02-database-design.md`、`03-data-flow.md`

分析的目的是帮人练习判断，不是自动宣布市场机会。模型输出、规则命中和人的结论分列保存。

## 1. 从每段文字里试图读什么

每条笔记正文和每条评论各自产生抽取，字段对应研究问题。填不出就留 NULL。

| 研究问题 | 字段 | 填值条件 |
|---|---|---|
| 用户是谁 | `persona` | 原文里有自我指称，如职业、阶段、身份。从用词猜测人群则留空 |
| 遇到了什么问题 | `problem` | 有具体障碍，而不只是情绪词 |
| 发生在什么场景 | `scene` | 原文写了时间、地点、任务或工具环境 |
| 希望解决什么 | `desired_outcome` | 原文写了想达到的状态 |
| 频率与严重程度 | `frequency_hint` `severity_hint` | 只在原文有「每次」「一直」「急」这类自述时填写。跨帖次数不写进这里，那是统计层的事 |
| 现在怎么解决 | `current_solution` | 原文提到了正在用的办法、替代品或将就的做法 |
| 现方案哪里不够 | `solution_gap` | 原文指出了现方案的缺陷 |
| 是否在主动找方案 | `seeking_solution` | `yes` / `no` / NULL |
| 是否有商业信号 | `payment_signal` | `none`、`seeking_free`、`seeking_paid`、`paid`，或 NULL |

`quote` 保存支撑上述字段的连续原文。一个字段都无法填写、且没有问题句时，`status=not_a_demand`，`quote` 仍保存被判断的短句，便于抽查规则是否误杀。

`confidence` 只用 `low|medium|high` 三档，表示填写者对这段归类的把握。它不是概率，也不进商业评分。

## 2. 作者和评论者分开

| `speaker_role` | 来源 | 在研究里的位置 |
|---|---|---|
| `author_voice` | 笔记标题和正文 | 创作者的主张、教程或广告。可以描述问题，但不能单独当成「多个用户的需求」 |
| `commenter` | 评论 | 更接近使用者的原话。仍然可能是捧场、抬杠或跟风 |

同一篇笔记上，两边的抽取都保留，用 `note_pk` 连在一起。统计报告分三行：作者自述条数、评论者问题条数、两边都出现的需求数。商业评分里的「需求真实性」只有在评论者证据达到规则门槛时才能拿到客观高分。作者写「很多人都在问」只记为作者自述。

不是每条评论都是需求。下面这些默认 `not_a_demand`，除非整句里同时还带有具体问题：

- 纯表情、纯称赞、催更、求赞、打卡
- 只有「哈哈」「好看」「收藏了」
- 与笔记无关的闲聊

规则拿不准时用 `unconfirmed`，不用 `confirmed`。`confirmed` 只来自人工 review。

## 3. 规则层

`src/opc/analysis/rules.ts` 与 `lexicon.ts` 在不联网时运行。词表用普通数组，方便本人修改，不训练模型。

规则只做三件事：

1. 标出 `not_a_demand` 的明显短评，减少以后送给模型的条数。
2. 标出需要人看的 `unconfirmed` 行，并尽量填 `payment_signal`、`seeking_solution`。
3. 把命中的原句放进 `quote`。

初始词表按意图分组，实施时写在 `lexicon.ts`，并配测试句。方向如下，不是最终词表：

| 意图 | 例词 | 允许写入的字段 |
|---|---|---|
| 求助 | 怎么办、有没有、求推荐、求助、踩坑 | `seeking_solution=yes`，`status=unconfirmed` |
| 找免费办法 | 免费、有没有教程、求资源 | `payment_signal=seeking_free` |
| 价格与购买 | 多少钱、贵吗、哪里买、求链接、值得入吗 | `payment_signal=seeking_paid`，仍是 `unconfirmed` |
| 已经付费 | 我买了、报了班、开了会员、付费咨询 | `payment_signal=paid`，`unconfirmed` |
| 结尾问号 | 复用 `QUESTION_PATTERN` 的思路，但是整句问号，不要求一定在行尾 | 只把状态设为 `unconfirmed`，其他字段留空 |

一句里同时有称赞和「多少钱」时，以商业或求助信号为准，状态仍是 `unconfirmed`。

规则不填 `persona`、`severity_hint`、`solution_gap`。这些很容易从几个词过度推断。

`src/lib/analyze.ts` 的情绪词和爆款钩子不导入。那些词表用来识别标题写法，会把「绝了」当成内容特征，对需求研究是噪音。

## 4. 模型层

### 接口

`analysis/provider.ts`：

```ts
export interface ModelProvider {
  readonly id: string;       // 如 ollama、openai-compatible
  readonly model: string;
  completeJson(input: {
    system: string;
    user: string;
    schemaName: string;
  }): Promise<string>;
}
```

第一期只实现一种调用：用户配置的 HTTP JSON 接口。

| 环境变量 | 含义 |
|---|---|
| `OPC_AI_BASE_URL` | 接口根路径，指向本地 Ollama 或任何兼容 Chat Completions 的服务 |
| `OPC_AI_MODEL` | 模型名 |
| `OPC_AI_API_KEY` | 可选。本地无鉴权时为空 |
| `OPC_AI_PROMPT_VERSION` | 可选。默认用代码里的提示词版本号 |

换模型就是改这三个变量。业务表不绑定厂商。`analysis_runs.provider` 和 `model` 记录当次实际值。提示词改动必须改 `prompt_version`，否则相同哈希会被当成已经分析过而跳过。

不在仓库里放 API Key，不把 Key 写入 MySQL。

### 提示词约束

系统提示要求模型：

- 只根据给定正文作答，输出 JSON；
- 作者正文与评论用不同的 `speaker_role`，不得把作者的「大家都很痛苦」写成评论者证据；
- 无法确定的键返回 `null`；
- `quote` 必须从输入正文逐字复制；
- 不输出市场容量、收入预测或总分。

程序在入库前检查：JSON 可解析、`quote` 是输入的子串、枚举值合法。失败则不插入该抽取。模型若把未知写成空字符串，当成 NULL。

### 成本控制

- 采集命令不调用模型。
- 默认只把规则层标成 `unconfirmed` 的评论，以及用户点名的笔记，送去模型。纯 `not_a_demand` 不送。
- 单次运行有 `--limit`，默认 20 条。
- 相同 `content_hash + model + prompt_version` 已有抽取则跳过。
- 运行前打印条数、字符数和是否使用本地接口。本地接口不估算人民币；远程接口不假装知道单价，只提示「将向该 URL 发送 N 段文本」。
- 用户加上 `--yes` 才发送。没有 `--yes` 时只打印计划。

优先建议使用者把 `OPC_AI_BASE_URL` 指到本机模型。远程模型是同一接口的替换，不是默认路径。

## 5. 需求归类

自动聚类不在第一期默默合并。

`cluster.ts` 做的是建议：对 `status` 为 `unconfirmed` 或 `confirmed`、且 `problem` 非空的抽取，按人工或模型给出的 `problem` 文本做简单规范化（去空白、统一全半角）后，列出完全相同的问题句。这是确定性的重复检测，不是语义聚类。

语义上「租房味道大」和「甲醛超标」是否同一需求，由人在 `opc demand link` 里决定。模型可以在单独一次 `cluster_suggest` 运行里提出配对建议，输出仍要人执行链接命令才写入 `demand_evidence`。

一个需求的 `domain` 由人填写，例如「居住」「求职」。不从关键词自动填领域，因为搜索词不等于行业分类。

## 6. 统计口径

`analysis/stats.ts` 只发只读查询。每份报告都带四个分开的数字，禁止合成一个「热度即需求」的排名。

| 指标 | 计算 | 不属于 |
|---|---|---|
| 内容热度 | 某笔记在最近一批 `note_metrics` 的点赞、收藏、评论数、分享数。缺失显示为未知 | 需求强度 |
| 问题出现次数 | `extractions` 中 `status IN ('unconfirmed','confirmed')` 且 `problem` 非空的行数，按需求或关键词汇总 | 评论总数 |
| 需求信号 | 上述行里 `speaker_role=commenter` 的数量；作者自述单独一列 | 笔记篇数 |
| 付费信号 | `payment_signal IN ('seeking_paid','paid')` 的评论者抽取数 | 收藏数 |
| 主动寻找 | `seeking_solution='yes'` 的条数 | 带问号的全部评论 |
| 重复 | 同一 `demands.id` 下不同 `comment_id` 的证据数；尚未归并的只显示相同 `problem` 文本 | 同一用户的重复回复，第一期无法稳定识别用户，故按评论 id 计 |
| 笔记与评论的关系 | 每篇笔记：作者抽取数、评论者问题数、评论者付费信号数 | 用评论总量代替问题数 |
| 时间 | 优先 `notes.published_at`；该字段为空时用 `first_seen_at`，并在结果里标明用的是哪一种 | 采集当天的时钟当成用户问题的发生时间 |
| 关键词分布 | 经 `note_sources.keyword_id` 连接。一篇笔记被两个关键词找到时，两边都计数，并另给「去重笔记数」 | 把搜索页 20 条都当成需求 |

被 review 拒绝的抽取不进入问题次数。`not_a_demand` 不进入问题次数，但报告可以附带「已跳过的评论数」，让人知道样本里有多少是捧场。

互动趋势来自多批次的 `note_metrics`。只有一个批次时，趋势显示「样本不足」，不画一条假斜率。

关键词报告的排序默认按「评论者问题次数」，热度作为旁边的列。不提供一个默认按点赞排序的「机会榜」。

## 7. 商业机会的八个维度

分数是 0、1、2、3 或 NULL。NULL 表示未知。0 表示现有材料不支持这个维度，不是「忘了打分」。

展示名用中文，库里的 `dimension` 用下面的英文键。

| 键 | 维度 | 3 分需要看到什么 | 不能用来打 3 分的东西 |
|---|---|---|---|
| `authenticity` | 需求真实性 | 至少 3 条不同评论，描述了具体情境中的具体问题，且未被拒绝 | 作者正文、点赞数、单条「有没有推荐」 |
| `intensity` | 需求强度 | 多人描述反复发生或难以绕开，或本人在验证记录里写下严重后果 | 评论很长、表情很多 |
| `audience` | 用户规模 | 人根据领域知识写下的范围估计，理由里写明依据 | 模型根据一篇笔记推算的市场规模；粉丝数 |
| `payment` | 付费信号 | 多条 `seeking_paid` 或 `paid`，或 `validations.kind=transaction` | 「求推荐」本身、收藏数 |
| `competition` | 现有竞争 | 原文点名了正在使用的产品，或人记录了已知竞品 | 模型泛泛说「这个市场很卷」且没有引用 |
| `gap` | 解决方案缺口 | 原文或访谈指出了现有办法的具体不足 | 只是「还不够好」且没有例子 |
| `delivery` | 交付可行性 | 人判断自己能否以可承受的成本做出一版 | 模型单独打分。此维度没有客观规则，未人工填写时保持 NULL |
| `viability` | 商业可行性 | 人基于价格、成本、复购的笔记式判断 | 自动收入预测。未人工填写时保持 NULL |

客观规则能够产生的分数只有 `authenticity` 和 `payment` 的初稿，而且封顶为 2。升到 3 必须有一条 `origin=human` 的当前分，或存在 `validations` 里 `outcome=supports` 的记录并且人据此写了分数。`delivery` 与 `viability` 没有客观规则，避免工具替人做「我能不能做、能不能赚钱」的决定。

当前采用的分数：

1. 该维度最新的 `origin=human` 且 `is_current=1`；
2. 否则最新的 `origin=objective`；
3. 否则最新的 `origin=ai`；
4. 都没有则为 NULL。

报告把三条历史里 `is_current=0` 的理由折叠显示，避免人忘了模型曾经给过另一分。

### 汇总行怎么写

八个当前分里，NULL 不参与平均，也不当成 0。

- 已知维度少于 4 个：汇总写「材料不足」，不显示平均分。
- 已知至少 4 个：显示简单平均，并写「这是已填写维度的平均，不是市场预测」。权重默认相等。第一期不做权重配置，避免又一套看不见的公式。
- `delivery` 或 `viability` 为 NULL 时，即使平均分很高，状态也不能是 `promising`。把机会标成 `promising` 或 `not_viable` 只能由人改 `opportunities.status`。

## 8. 人工修改与验证记录

| 动作 | 写入 |
|---|---|
| 确认抽取 | `extraction_reviews.action=confirm` |
| 改正字段 | `action=edit`，`edited_json` 为改正后的字段 |
| 否定抽取 | `action=reject` |
| 改某一维分数 | 新的 `opportunity_scores` 行，`origin=human`，旧行 `is_current=0` |
| 访谈、原型、反馈、成交 | `validations`，`outcome` 可为 NULL（只记录发生了，还没有判断） |

验证记录的 `summary` 由人写。工具不从评论里自动生成「已成交」。

## 9. 第一期分析命令

这些命令在路线图的后几个阶段才实现，这里固定它们的职责，避免做成一个「全部分析」按钮。

| 命令 | 作用 |
|---|---|
| `opc signals` | 只跑规则 |
| `opc analyze --limit 20 --yes` | 对规则筛出的文本调用模型 |
| `opc review <extraction-id>` | 人工确认或改正 |
| `opc demand link` | 把抽取连到需求 |
| `opc stats` | 打印第 6 节的分列统计 |
| `opc opportunity new` | 从需求建立机会 |
| `opc score` | 查看或写入某一维 |
| `opc validate` | 追加访谈或交易记录 |

没有 `opc auto` 这种从采集一直跑到评分的命令。
