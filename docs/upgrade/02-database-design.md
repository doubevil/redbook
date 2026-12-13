# OPC Demand Discovery Tool — 数据库设计

状态：设计稿，尚未实施。
日期：2026-12-12
关联：`01-project-architecture.md`、`03-data-flow.md`

## 1. 选型

使用 **本机 MySQL 8**。表、字段、空值含义、去重规则和「原始数据与分析分开」都与原先的研究模型相同，只换存储引擎。

范围：

- MySQL 8.0.16 及以上。从这个版本起 `CHECK` 才会真正生效。
- 字符集 `utf8mb4`，排序规则 `utf8mb4_0900_ai_ci`。关键词的唯一约束因此不区分大小写，中文不受影响。
- 存储引擎 InnoDB，用它的事务和外键。
- 驱动是 `mysql2`。阶段 1 把它加进 `package.json`。不用 ORM，不使用云数据库，工具进程里也不再嵌一个文件库。
- 数据库跑在使用者自己的机器上，绑定 `127.0.0.1`。OPC 仍然是短生命周期的 CLI，不随工具启动一个数据库服务。

时间戳继续存 ISO 文本（`VARCHAR(32)`），计数字段用整数。应用层看到的值与原先设计一致。

Node 版本仍遵循 `package.json` 的 `>=22`。数据库不再依赖 `node:sqlite`。

## 2. 连接、库名与备份目录

| 环境变量 | 默认 | 含义 |
|---|---|---|
| `OPC_MYSQL_HOST` | `127.0.0.1` | 只接受本机 |
| `OPC_MYSQL_PORT` | `3306` | |
| `OPC_MYSQL_USER` | 无默认，必须提供 | 仅拥有这一个库的权限 |
| `OPC_MYSQL_PASSWORD` | 空则视为无密码 | 只来自环境变量，不写入仓库和业务表 |
| `OPC_MYSQL_DATABASE` | `opc_demand` | 研究库 |
| `OPC_DATA_DIR` | `~/.redbook/opc` | 备份 SQL 与 JSONL 导出的目录，不是数据文件本身 |

研究库和 `~/.redbook/cookies.json` 仍然分开。备份目录与 Cookie 文件不要打进同一个压缩包。

`opc init` 连接 MySQL，在目标库不存在且账号有建库权限时执行：

```sql
CREATE DATABASE IF NOT EXISTS opc_demand
  CHARACTER SET utf8mb4
  COLLATE utf8mb4_0900_ai_ci;
```

然后执行 `schema.sql`。连不上时直接报错并说明要先启动本机 MySQL，不改落到其他引擎。

每次命令使用 `mysql2` 的一个连接，用完关闭。不为这个单用户 CLI 建连接池。InnoDB 默认检查外键，不需要额外的开关。

## 3. 表的分组

| 分组 | 表 | 谁可以写 |
|---|---|---|
| 来源与批次 | `keywords` `topics` `collect_batches` `collect_tasks` `collect_events` | 采集器 |
| 原始内容 | `authors` `notes` `note_metrics` `note_sources` `comments` | 采集器 |
| 分析过程 | `analysis_runs` `extractions` `extraction_reviews` | 规则、模型、人工确认 |
| 研究结论 | `demands` `demand_evidence` `opportunities` `opportunity_scores` `validations` | 人工确认后的归并与评分 |

原始表没有指向 `demands` 或 `opportunities` 的外键。删除或重跑分析不会删除笔记和评论。

## 4. 表关系

```mermaid
erDiagram
  keywords ||--o{ collect_tasks : scopes
  topics ||--o{ collect_tasks : scopes
  collect_batches ||--|{ collect_tasks : contains
  collect_batches ||--o{ collect_events : logs
  collect_tasks ||--o{ note_sources : finds
  notes ||--o{ note_sources : found_in
  notes ||--o{ note_metrics : measured
  notes ||--o{ comments : has
  authors ||--o{ notes : writes
  authors ||--o{ comments : writes
  collect_batches ||--o{ note_metrics : at
  analysis_runs ||--o{ extractions : produces
  notes ||--o{ extractions : cited
  comments ||--o{ extractions : cited
  extractions ||--o{ extraction_reviews : reviewed
  demands ||--o{ demand_evidence : supported_by
  extractions ||--o{ demand_evidence : supports
  demands ||--o{ opportunities : studied_as
  opportunities ||--o{ opportunity_scores : scored
  opportunities ||--o{ validations : verified_by
```

一篇笔记可以来自多个关键词任务。一条抽取可以支持一个需求，一个需求由多条抽取支撑。一个需求在第一期只对应一个商业机会草稿；如果以后要拆成多个方案，再加行，不把方案 JSON 塞进需求表。

## 5. 表结构

迁移文件放在 `src/opc/db/schema.sql`。`schema_migrations` 记录已执行版本。第一期只有版本 1。

相对通用写法，MySQL 有三处落点不同，逻辑不变：

- 自增主键写成 `INT NOT NULL AUTO_INCREMENT`。
- 出现在唯一约束或普通索引里的短文本用 `VARCHAR`。正文、`raw_json`、引用和评分理由仍用 `TEXT`。MySQL 不允许无前缀长度的 `TEXT` 做索引。
- MySQL 没有「只对 `is_current = 1` 唯一」的部分索引。`opportunity_scores.current_key` 是生成列：当前行等于 `机会id:维度`，历史行为 NULL。唯一约束加在这一列上。MySQL 的唯一索引允许多个 NULL，所以历史行可以有多条。
- MySQL 会忽略写在列定义里的 `REFERENCES`。可执行的 `src/opc/db/schema.sql` 把这些关系写成单独的 `FOREIGN KEY` 约束，引用列用 `INT`，与主键类型一致。下面的示意 SQL 若仍把 `REFERENCES` 写在列上，以 `schema.sql` 为准。

```sql
CREATE TABLE schema_migrations (
  version INTEGER PRIMARY KEY,
  applied_at VARCHAR(32) NOT NULL
);

CREATE TABLE keywords (
  id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  `text` VARCHAR(255) NOT NULL,
  created_at VARCHAR(32) NOT NULL,
  UNIQUE (`text`)
);

CREATE TABLE topics (
  id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  platform VARCHAR(32) NOT NULL,
  name VARCHAR(255) NOT NULL,
  platform_topic_id TEXT,
  created_at VARCHAR(32) NOT NULL,
  UNIQUE (platform, name)
);

CREATE TABLE collect_batches (
  id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  label TEXT,
  status VARCHAR(32) NOT NULL
    CHECK (status IN ('running', 'succeeded', 'partial', 'failed', 'stopped')),
  pace_ms INTEGER NOT NULL,
  max_notes INTEGER NOT NULL,
  comment_pages INTEGER NOT NULL,
  with_author INTEGER NOT NULL DEFAULT 0,
  started_at VARCHAR(32) NOT NULL,
  finished_at VARCHAR(32),
  stop_reason TEXT,
  created_at VARCHAR(32) NOT NULL
);

CREATE TABLE collect_tasks (
  id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  batch_id INTEGER NOT NULL REFERENCES collect_batches(id),
  kind VARCHAR(32) NOT NULL
    CHECK (kind IN ('keyword_search', 'topic_name', 'note', 'author')),
  keyword_id INTEGER REFERENCES keywords(id),
  topic_id INTEGER REFERENCES topics(id),
  target_url TEXT,
  target_key TEXT,
  page_limit INTEGER NOT NULL,
  status VARCHAR(32) NOT NULL
    CHECK (status IN ('running', 'succeeded', 'partial', 'failed', 'stopped')),
  error_message TEXT,
  created_at VARCHAR(32) NOT NULL
);

CREATE TABLE collect_events (
  id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  batch_id INTEGER NOT NULL REFERENCES collect_batches(id),
  task_id INTEGER REFERENCES collect_tasks(id),
  operation VARCHAR(32) NOT NULL
    CHECK (operation IN ('search', 'read_note', 'list_comments', 'user_info', 'user_notes')),
  status VARCHAR(32) NOT NULL
    CHECK (status IN ('ok', 'empty', 'error', 'captcha', 'rate_limited', 'skipped')),
  request_key TEXT,
  error_code TEXT,
  error_message TEXT,
  collected_at VARCHAR(32) NOT NULL
);

CREATE TABLE authors (
  id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  platform VARCHAR(32) NOT NULL,
  user_id VARCHAR(64) NOT NULL,
  nickname TEXT,
  red_id TEXT,
  profile_url TEXT,
  raw_json TEXT,
  profile_fetched_at VARCHAR(32),
  first_seen_at VARCHAR(32) NOT NULL,
  last_seen_at VARCHAR(32) NOT NULL,
  UNIQUE (platform, user_id)
);

CREATE TABLE notes (
  id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  platform VARCHAR(32) NOT NULL,
  note_id VARCHAR(64) NOT NULL,
  author_id INTEGER REFERENCES authors(id),
  title TEXT,
  body TEXT,
  note_type TEXT,
  published_at VARCHAR(32),
  web_url TEXT,
  xsec_token TEXT,
  content_hash CHAR(64) NOT NULL,
  raw_json TEXT NOT NULL,
  first_seen_at VARCHAR(32) NOT NULL,
  last_seen_at VARCHAR(32) NOT NULL,
  UNIQUE (platform, note_id)
);

CREATE TABLE note_metrics (
  id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  note_id INTEGER NOT NULL REFERENCES notes(id),
  batch_id INTEGER NOT NULL REFERENCES collect_batches(id),
  liked_count INTEGER,
  collected_count INTEGER,
  comment_count INTEGER,
  share_count INTEGER,
  collected_at VARCHAR(32) NOT NULL,
  UNIQUE (note_id, batch_id)
);

CREATE TABLE note_sources (
  id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  note_id INTEGER NOT NULL REFERENCES notes(id),
  task_id INTEGER NOT NULL REFERENCES collect_tasks(id),
  keyword_id INTEGER REFERENCES keywords(id),
  topic_id INTEGER REFERENCES topics(id),
  discovered_at VARCHAR(32) NOT NULL,
  UNIQUE (note_id, task_id)
);

CREATE TABLE comments (
  id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  platform VARCHAR(32) NOT NULL,
  comment_id VARCHAR(64) NOT NULL,
  note_id INTEGER NOT NULL REFERENCES notes(id),
  parent_platform_comment_id TEXT,
  author_id INTEGER REFERENCES authors(id),
  content TEXT NOT NULL,
  commented_at VARCHAR(32),
  like_count INTEGER,
  content_hash CHAR(64) NOT NULL,
  raw_json TEXT NOT NULL,
  first_seen_at VARCHAR(32) NOT NULL,
  last_seen_at VARCHAR(32) NOT NULL,
  UNIQUE (platform, comment_id)
);

CREATE TABLE analysis_runs (
  id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  kind VARCHAR(32) NOT NULL
    CHECK (kind IN ('rule_signal', 'ai_extract', 'cluster_suggest')),
  provider TEXT,
  model TEXT,
  prompt_version TEXT,
  status VARCHAR(32) NOT NULL
    CHECK (status IN ('running', 'succeeded', 'partial', 'failed')),
  item_count INTEGER NOT NULL DEFAULT 0,
  input_note TEXT,
  error_message TEXT,
  started_at VARCHAR(32) NOT NULL,
  finished_at VARCHAR(32)
);

CREATE TABLE extractions (
  id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  run_id INTEGER NOT NULL REFERENCES analysis_runs(id),
  source_kind VARCHAR(16) NOT NULL CHECK (source_kind IN ('note', 'comment')),
  note_pk INTEGER REFERENCES notes(id),
  comment_pk INTEGER REFERENCES comments(id),
  speaker_role VARCHAR(16) NOT NULL CHECK (speaker_role IN ('author_voice', 'commenter')),
  content_hash CHAR(64) NOT NULL,
  persona TEXT,
  problem TEXT,
  scene TEXT,
  desired_outcome TEXT,
  frequency_hint TEXT
    CHECK (frequency_hint IS NULL OR frequency_hint IN ('once', 'recurring', 'chronic')),
  severity_hint TEXT
    CHECK (severity_hint IS NULL OR severity_hint IN ('low', 'medium', 'high')),
  current_solution TEXT,
  solution_gap TEXT,
  seeking_solution TEXT
    CHECK (seeking_solution IS NULL OR seeking_solution IN ('no', 'yes')),
  payment_signal TEXT
    CHECK (payment_signal IS NULL OR payment_signal IN ('none', 'seeking_free', 'seeking_paid', 'paid')),
  quote TEXT,
  status VARCHAR(32) NOT NULL
    CHECK (status IN ('not_a_demand', 'unconfirmed', 'confirmed', 'rejected')),
  origin VARCHAR(16) NOT NULL CHECK (origin IN ('rule', 'ai', 'human')),
  confidence TEXT
    CHECK (confidence IS NULL OR confidence IN ('low', 'medium', 'high')),
  raw_result TEXT,
  created_at VARCHAR(32) NOT NULL,
  CHECK (
    (source_kind = 'note' AND note_pk IS NOT NULL AND comment_pk IS NULL)
    OR (source_kind = 'comment' AND comment_pk IS NOT NULL AND note_pk IS NOT NULL)
  )
);

CREATE TABLE extraction_reviews (
  id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  extraction_id INTEGER NOT NULL REFERENCES extractions(id),
  action VARCHAR(32) NOT NULL CHECK (action IN ('confirm', 'reject', 'edit')),
  edited_json TEXT,
  note TEXT,
  created_at VARCHAR(32) NOT NULL
);

CREATE TABLE demands (
  id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  title TEXT NOT NULL,
  statement TEXT,
  domain TEXT,
  status VARCHAR(32) NOT NULL CHECK (status IN ('open', 'merged', 'dropped')),
  merged_into_id INTEGER REFERENCES demands(id),
  created_at VARCHAR(32) NOT NULL,
  updated_at VARCHAR(32) NOT NULL
);

CREATE TABLE demand_evidence (
  id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  demand_id INTEGER NOT NULL REFERENCES demands(id),
  extraction_id INTEGER NOT NULL REFERENCES extractions(id),
  linked_by VARCHAR(32) NOT NULL CHECK (linked_by IN ('human', 'ai_suggested')),
  created_at VARCHAR(32) NOT NULL,
  UNIQUE (demand_id, extraction_id)
);

CREATE TABLE opportunities (
  id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  demand_id INTEGER NOT NULL REFERENCES demands(id),
  title TEXT NOT NULL,
  status VARCHAR(32) NOT NULL
    CHECK (status IN ('researching', 'validating', 'paused', 'dropped', 'promising', 'not_viable')),
  summary TEXT,
  created_at VARCHAR(32) NOT NULL,
  updated_at VARCHAR(32) NOT NULL
);

CREATE TABLE opportunity_scores (
  id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  opportunity_id INTEGER NOT NULL REFERENCES opportunities(id),
  dimension VARCHAR(32) NOT NULL
    CHECK (dimension IN (
      'authenticity', 'intensity', 'audience', 'payment',
      'competition', 'gap', 'delivery', 'viability'
    )),
  score INTEGER CHECK (score IS NULL OR score BETWEEN 0 AND 3),
  rationale TEXT NOT NULL,
  origin VARCHAR(16) NOT NULL CHECK (origin IN ('objective', 'ai', 'human')),
  is_current TINYINT NOT NULL DEFAULT 1 CHECK (is_current IN (0, 1)),
  current_key VARCHAR(96)
    GENERATED ALWAYS AS (
      IF(is_current = 1, CONCAT(opportunity_id, ':', dimension), NULL)
    ) STORED,
  created_at VARCHAR(32) NOT NULL,
  UNIQUE KEY opportunity_scores_current (current_key)
);

CREATE TABLE validations (
  id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  opportunity_id INTEGER NOT NULL REFERENCES opportunities(id),
  kind VARCHAR(32) NOT NULL
    CHECK (kind IN ('interview', 'prototype', 'feedback', 'transaction', 'note')),
  happened_at VARCHAR(32) NOT NULL,
  summary TEXT NOT NULL,
  outcome TEXT CHECK (outcome IS NULL OR outcome IN ('supports', 'weakens', 'mixed')),
  created_at VARCHAR(32) NOT NULL
);

CREATE INDEX notes_author ON notes (author_id);
CREATE INDEX notes_published ON notes (published_at);
CREATE INDEX comments_note ON comments (note_id);
CREATE INDEX note_sources_keyword ON note_sources (keyword_id);
CREATE INDEX note_metrics_note_time ON note_metrics (note_id, collected_at);
CREATE INDEX extractions_note ON extractions (note_pk, speaker_role, status);
CREATE INDEX extractions_comment ON extractions (comment_pk);
CREATE INDEX extractions_hash ON extractions (source_kind, content_hash, origin);
CREATE INDEX demand_evidence_demand ON demand_evidence (demand_id);
CREATE INDEX validations_opportunity ON validations (opportunity_id, happened_at);
```

空值的含义是「未知」，不是「没有这个问题」或「零分」。`seeking_solution IS NULL` 与 `seeking_solution = 'no'` 在统计里分成两列。

`notes.xsec_token` 用来以后按原链接重新读取。它不是密码，但能配合浏览器会话再次打开笔记。导出默认不包含它。

`comments.parent_platform_comment_id` 先留空。第一期不请求子评论，避免以后为了补这个关系改主键。

## 6. 主键、去重与更新

| 对象 | 身份 | 再次采集时 |
|---|---|---|
| 关键词 | `keywords.text` 大小写不敏感唯一 | 复用同一行 |
| 话题名 | `(platform, name)` | 复用；后拿到的 `platform_topic_id` 只填空字段 |
| 笔记 | `(platform, note_id)` | 不新插一行。新的标题或正文非空时才覆盖 `title`、`body` 并重算 `content_hash`；空响应只更新 `last_seen_at`，避免详情接口失败把已有正文擦掉。`raw_json` 仅在本次响应非空时替换。作者外键在新数据带有 user id 时更新 |
| 评论 | `(platform, comment_id)` | 更新内容和 `last_seen_at`。不新插一行 |
| 作者 | `(platform, user_id)` | 更新昵称。没有 user id 时不建作者行，笔记仍可保存，`author_id` 为空，昵称留在 `raw_json` |
| 来源 | `(note_id, task_id)` | 同一任务重复执行不插入第二下来源 |
| 互动快照 | `(note_id, batch_id)` | 同一批次只留一份计数 |
| 抽取 | 不按笔记唯一 | 每次分析运行插入新行。同一 `content_hash + origin + prompt_version` 已存在则跳过，避免同一次配置重复扣费或重复刷规则 |

`content_hash` 是标题、正文或评论正文的 SHA-256。原文没变时，AI 抽取直接跳过。原文变了时保留旧抽取，新运行再写一行。旧抽取仍然指向当时的 `content_hash`；对照当前 `notes.content_hash` 就能知道证据是否还对得上现文。

`first_seen_at` 只在插入时写入。研究时要看「我们第一次看见它」，而不是平台可能改过的最新文案。最新文案在 `title` / `body` / `raw_json`。

互动计数允许为空。搜索卡片有时没有 `interact_info`，映射层不把缺失写成 0。统计「热度未知」和「热度为 0」分开。

## 7. 分析行为什么不覆盖

`extractions` 追加写入。人工确认写入 `extraction_reviews`，不改原始的 `quote` 和 `raw_result`。

展示「当前结论」时的顺序：

1. 若最新一条 review 是 `reject`，该抽取不进入需求和统计中的「需求信号」。
2. 若最新一条 review 是 `edit` 或 `confirm`，展示编辑后的字段，并保留原抽取 id。
3. 若没有 review，规则或模型的 `status` 保持 `unconfirmed` 或 `not_a_demand`。

`opportunity_scores` 同样追加。把旧行的 `is_current` 置 0，再插入新行。`current_key` 的唯一约束保证每个维度只有一条当前分。历史理由还在。

## 8. 导出与备份

`opc backup`：调用本机 `mysqldump`，把 `opc_demand` 导出到 `backups/demand-<时间>.sql`。口令通过仅本次进程可读的临时配置文件传给 `mysqldump`，结束后删除，不出现在命令行参数里。恢复是用同一账号把该 SQL 导回一个空库。

`opc export --out <dir>` 生成这些 JSONL，供表格或以后换库：

- `notes.jsonl`、`comments.jsonl`、`note_metrics.jsonl`、`note_sources.jsonl`
- `extractions.jsonl`、`demands.jsonl`、`opportunities.jsonl`、`scores.jsonl`、`validations.jsonl`

默认去掉 `raw_json` 里的整包响应和 `xsec_token`。`--full` 才包含它们，并在命令输出里说明文件等同于本地研究档案。

导出不包含 `~/.redbook/cookies.json`。

## 9. 故意不建的结构

- 不为点赞、收藏单独建事实表。它们是笔记在某个批次的属性，放在 `note_metrics`。
- 不把八个维度收成一个总行。缺维度时总行会逼出虚假平均分。
- 不启用 MySQL 全文索引，直到真实数据证明 `LIKE` 不够用。
- 不做跨平台同步表。`platform` 列已经能区分 `xhs` 与 `rednote`，第一期采集只承诺大陆站链接。
