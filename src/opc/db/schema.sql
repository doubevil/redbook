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
  batch_id INT NOT NULL,
  kind VARCHAR(32) NOT NULL
    CHECK (kind IN ('keyword_search', 'topic_name', 'note', 'author', 'comments')),
  keyword_id INT,
  topic_id INT,
  target_url TEXT,
  target_key TEXT,
  page_limit INTEGER NOT NULL,
  status VARCHAR(32) NOT NULL
    CHECK (status IN ('running', 'succeeded', 'partial', 'failed', 'stopped')),
  error_message TEXT,
  created_at VARCHAR(32) NOT NULL,
  CONSTRAINT fk_collect_tasks_batch FOREIGN KEY (batch_id) REFERENCES collect_batches (id),
  CONSTRAINT fk_collect_tasks_keyword FOREIGN KEY (keyword_id) REFERENCES keywords (id),
  CONSTRAINT fk_collect_tasks_topic FOREIGN KEY (topic_id) REFERENCES topics (id)
);

CREATE TABLE collect_events (
  id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  batch_id INT NOT NULL,
  task_id INT,
  operation VARCHAR(32) NOT NULL
    CHECK (operation IN ('search', 'read_note', 'list_comments', 'user_info', 'user_notes')),
  status VARCHAR(32) NOT NULL
    CHECK (status IN ('ok', 'empty', 'error', 'captcha', 'rate_limited', 'skipped')),
  request_key TEXT,
  error_code TEXT,
  error_message TEXT,
  collected_at VARCHAR(32) NOT NULL,
  CONSTRAINT fk_collect_events_batch FOREIGN KEY (batch_id) REFERENCES collect_batches (id),
  CONSTRAINT fk_collect_events_task FOREIGN KEY (task_id) REFERENCES collect_tasks (id)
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
  author_id INT,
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
  UNIQUE (platform, note_id),
  CONSTRAINT fk_notes_author FOREIGN KEY (author_id) REFERENCES authors (id)
);

CREATE TABLE note_metrics (
  id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  note_id INT NOT NULL,
  batch_id INT NOT NULL,
  liked_count INTEGER,
  collected_count INTEGER,
  comment_count INTEGER,
  share_count INTEGER,
  collected_at VARCHAR(32) NOT NULL,
  UNIQUE (note_id, batch_id),
  CONSTRAINT fk_note_metrics_note FOREIGN KEY (note_id) REFERENCES notes (id),
  CONSTRAINT fk_note_metrics_batch FOREIGN KEY (batch_id) REFERENCES collect_batches (id)
);

CREATE TABLE note_sources (
  id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  note_id INT NOT NULL,
  task_id INT NOT NULL,
  keyword_id INT,
  topic_id INT,
  discovered_at VARCHAR(32) NOT NULL,
  UNIQUE (note_id, task_id),
  CONSTRAINT fk_note_sources_note FOREIGN KEY (note_id) REFERENCES notes (id),
  CONSTRAINT fk_note_sources_task FOREIGN KEY (task_id) REFERENCES collect_tasks (id),
  CONSTRAINT fk_note_sources_keyword FOREIGN KEY (keyword_id) REFERENCES keywords (id),
  CONSTRAINT fk_note_sources_topic FOREIGN KEY (topic_id) REFERENCES topics (id)
);

CREATE TABLE comments (
  id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  platform VARCHAR(32) NOT NULL,
  comment_id VARCHAR(64) NOT NULL,
  note_id INT NOT NULL,
  parent_platform_comment_id TEXT,
  author_id INT,
  content TEXT NOT NULL,
  commented_at VARCHAR(32),
  like_count INTEGER,
  content_hash CHAR(64) NOT NULL,
  raw_json TEXT NOT NULL,
  first_seen_at VARCHAR(32) NOT NULL,
  last_seen_at VARCHAR(32) NOT NULL,
  UNIQUE (platform, comment_id),
  CONSTRAINT fk_comments_note FOREIGN KEY (note_id) REFERENCES notes (id),
  CONSTRAINT fk_comments_author FOREIGN KEY (author_id) REFERENCES authors (id)
);

CREATE TABLE comment_collections (
  id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  note_id INT NOT NULL,
  collection_mode VARCHAR(16) NOT NULL
    CHECK (collection_mode IN ('basic', 'extended', 'deep')),
  collection_status VARCHAR(16) NOT NULL
    CHECK (collection_status IN ('not_started', 'partial', 'completed', 'failed', 'interrupted')),
  collected_count INTEGER NOT NULL DEFAULT 0,
  available_count INTEGER,
  collection_reason VARCHAR(32) NOT NULL
    CHECK (collection_reason IN ('basic_collection', 'demand_signal', 'manual_selection', 'opportunity_research', 'retry')),
  last_collection_at VARCHAR(32),
  last_cursor TEXT,
  has_more TINYINT CHECK (has_more IS NULL OR has_more IN (0, 1)),
  error_message TEXT,
  rule_version VARCHAR(64) NOT NULL,
  suggest_extended TINYINT NOT NULL DEFAULT 0 CHECK (suggest_extended IN (0, 1)),
  suggest_reason TEXT,
  retry_count INTEGER NOT NULL DEFAULT 0,
  created_at VARCHAR(32) NOT NULL,
  updated_at VARCHAR(32) NOT NULL,
  UNIQUE (note_id),
  CONSTRAINT fk_comment_collections_note FOREIGN KEY (note_id) REFERENCES notes (id)
);

CREATE TABLE comment_collection_runs (
  id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  note_id INT NOT NULL,
  batch_id INT,
  task_id INT,
  collection_mode VARCHAR(16) NOT NULL
    CHECK (collection_mode IN ('basic', 'extended', 'deep')),
  collection_reason VARCHAR(32) NOT NULL
    CHECK (collection_reason IN ('basic_collection', 'demand_signal', 'manual_selection', 'opportunity_research', 'retry')),
  collection_status VARCHAR(16) NOT NULL
    CHECK (collection_status IN ('not_started', 'partial', 'completed', 'failed', 'interrupted')),
  collected_count INTEGER NOT NULL DEFAULT 0,
  new_count INTEGER NOT NULL DEFAULT 0,
  available_count INTEGER,
  pages_fetched INTEGER NOT NULL DEFAULT 0,
  reply_pages INTEGER NOT NULL DEFAULT 0,
  elapsed_ms INTEGER,
  last_cursor TEXT,
  has_more TINYINT CHECK (has_more IS NULL OR has_more IN (0, 1)),
  error_message TEXT,
  rule_version VARCHAR(64) NOT NULL,
  suggest_extended TINYINT NOT NULL DEFAULT 0 CHECK (suggest_extended IN (0, 1)),
  suggest_reason TEXT,
  started_at VARCHAR(32) NOT NULL,
  finished_at VARCHAR(32),
  CONSTRAINT fk_comment_collection_runs_note FOREIGN KEY (note_id) REFERENCES notes (id),
  CONSTRAINT fk_comment_collection_runs_batch FOREIGN KEY (batch_id) REFERENCES collect_batches (id),
  CONSTRAINT fk_comment_collection_runs_task FOREIGN KEY (task_id) REFERENCES collect_tasks (id)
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
  run_id INT NOT NULL,
  source_kind VARCHAR(16) NOT NULL CHECK (source_kind IN ('note', 'comment')),
  note_pk INT,
  comment_pk INT,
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
  ),
  CONSTRAINT fk_extractions_run FOREIGN KEY (run_id) REFERENCES analysis_runs (id),
  CONSTRAINT fk_extractions_note FOREIGN KEY (note_pk) REFERENCES notes (id),
  CONSTRAINT fk_extractions_comment FOREIGN KEY (comment_pk) REFERENCES comments (id)
);

CREATE TABLE extraction_reviews (
  id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  extraction_id INT NOT NULL,
  action VARCHAR(32) NOT NULL CHECK (action IN ('confirm', 'reject', 'edit')),
  edited_json TEXT,
  note TEXT,
  created_at VARCHAR(32) NOT NULL,
  CONSTRAINT fk_extraction_reviews_extraction FOREIGN KEY (extraction_id) REFERENCES extractions (id)
);

CREATE TABLE demands (
  id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  title TEXT NOT NULL,
  statement TEXT,
  domain TEXT,
  status VARCHAR(32) NOT NULL CHECK (status IN ('open', 'merged', 'dropped')),
  merged_into_id INT,
  target_user TEXT,
  scenario TEXT,
  problem TEXT,
  desired_outcome TEXT,
  current_solution TEXT,
  solution_gap TEXT,
  research_status VARCHAR(32) NOT NULL DEFAULT 'pending'
    CHECK (research_status IN ('pending', 'researching', 'pending_validation', 'validated', 'rejected')),
  last_researched_at VARCHAR(32),
  created_at VARCHAR(32) NOT NULL,
  updated_at VARCHAR(32) NOT NULL,
  CONSTRAINT fk_demands_merged_into FOREIGN KEY (merged_into_id) REFERENCES demands (id)
);

CREATE TABLE demand_evidence (
  id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  demand_id INT NOT NULL,
  extraction_id INT NOT NULL,
  linked_by VARCHAR(32) NOT NULL CHECK (linked_by IN ('human', 'ai_suggested')),
  created_at VARCHAR(32) NOT NULL,
  UNIQUE (demand_id, extraction_id),
  CONSTRAINT fk_demand_evidence_demand FOREIGN KEY (demand_id) REFERENCES demands (id),
  CONSTRAINT fk_demand_evidence_extraction FOREIGN KEY (extraction_id) REFERENCES extractions (id)
);

CREATE TABLE demand_signals (
  id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  extraction_id INT NOT NULL,
  origin VARCHAR(16) NOT NULL CHECK (origin IN ('rule', 'ai')),
  kind VARCHAR(32) NOT NULL
    CHECK (kind IN (
      'pain', 'help', 'solution_search', 'payment', 'purchase_intent', 'seeking_free', 'failure'
    )),
  detail VARCHAR(32) CHECK (detail IS NULL OR detail IN ('inquiry', 'intent')),
  quote TEXT,
  created_at VARCHAR(32) NOT NULL,
  signal_key VARCHAR(96)
    GENERATED ALWAYS AS (
      CONCAT(extraction_id, ':', kind, ':', IFNULL(detail, ''))
    ) STORED,
  UNIQUE KEY demand_signals_key (signal_key),
  CONSTRAINT fk_demand_signals_extraction FOREIGN KEY (extraction_id) REFERENCES extractions (id)
);

CREATE TABLE demand_candidates (
  id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  source_kind VARCHAR(16) NOT NULL CHECK (source_kind IN ('note', 'comment')),
  note_pk INT NOT NULL,
  comment_pk INT,
  source_key VARCHAR(80) NOT NULL,
  evidence_role VARCHAR(16) NOT NULL CHECK (evidence_role IN ('author_voice', 'commenter', 'reply')),
  author_expression VARCHAR(32)
    CHECK (author_expression IS NULL OR author_expression IN (
      'unclassified', 'genuine_problem', 'experience_share', 'marketing', 'promotion'
    )),
  target_user TEXT,
  scenario TEXT,
  problem TEXT,
  desired_outcome TEXT,
  current_solution TEXT,
  solution_gap TEXT,
  extraction_confidence VARCHAR(16)
    CHECK (extraction_confidence IS NULL OR extraction_confidence IN ('low', 'medium', 'high')),
  ai_problem TEXT,
  ai_demand_judgment VARCHAR(32)
    CHECK (ai_demand_judgment IS NULL OR ai_demand_judgment IN ('not_a_demand', 'unconfirmed', 'confirmed', 'rejected')),
  rule_judgment VARCHAR(32)
    CHECK (rule_judgment IS NULL OR rule_judgment IN ('not_a_demand', 'unconfirmed', 'none')),
  strength VARCHAR(16) NOT NULL CHECK (strength IN ('clear', 'possible', 'weak', 'none')),
  review_status VARCHAR(32) NOT NULL DEFAULT 'pending'
    CHECK (review_status IN ('pending', 'deferred', 'rejected', 'promoted')),
  promoted_demand_id INT,
  created_at VARCHAR(32) NOT NULL,
  updated_at VARCHAR(32) NOT NULL,
  UNIQUE KEY demand_candidates_source (source_key),
  CONSTRAINT fk_demand_candidates_note FOREIGN KEY (note_pk) REFERENCES notes (id),
  CONSTRAINT fk_demand_candidates_comment FOREIGN KEY (comment_pk) REFERENCES comments (id),
  CONSTRAINT fk_demand_candidates_demand FOREIGN KEY (promoted_demand_id) REFERENCES demands (id),
  CHECK (
    (source_kind = 'note' AND comment_pk IS NULL)
    OR (source_kind = 'comment' AND comment_pk IS NOT NULL)
  )
);

CREATE TABLE candidate_extractions (
  candidate_id INT NOT NULL,
  extraction_id INT NOT NULL,
  judgment_role VARCHAR(16) NOT NULL CHECK (judgment_role IN ('rule', 'ai')),
  created_at VARCHAR(32) NOT NULL,
  PRIMARY KEY (candidate_id, extraction_id),
  CONSTRAINT fk_candidate_extractions_candidate FOREIGN KEY (candidate_id) REFERENCES demand_candidates (id),
  CONSTRAINT fk_candidate_extractions_extraction FOREIGN KEY (extraction_id) REFERENCES extractions (id)
);

CREATE TABLE merge_suggestions (
  id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  run_id INT NOT NULL,
  recommendation VARCHAR(16) NOT NULL CHECK (recommendation IN ('merge', 'separate')),
  status VARCHAR(16) NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'accepted', 'rejected', 'deferred')),
  statement TEXT,
  target_user TEXT,
  scenario TEXT,
  desired_outcome TEXT,
  similarities TEXT,
  disagreements TEXT,
  reason TEXT,
  not_merge_reason TEXT,
  confidence VARCHAR(16)
    CHECK (confidence IS NULL OR confidence IN ('low', 'medium', 'high')),
  accepted_demand_id INT,
  created_at VARCHAR(32) NOT NULL,
  updated_at VARCHAR(32) NOT NULL,
  CONSTRAINT fk_merge_suggestions_run FOREIGN KEY (run_id) REFERENCES analysis_runs (id),
  CONSTRAINT fk_merge_suggestions_demand FOREIGN KEY (accepted_demand_id) REFERENCES demands (id)
);

CREATE TABLE merge_suggestion_members (
  suggestion_id INT NOT NULL,
  extraction_id INT NOT NULL,
  created_at VARCHAR(32) NOT NULL,
  PRIMARY KEY (suggestion_id, extraction_id),
  CONSTRAINT fk_merge_members_suggestion FOREIGN KEY (suggestion_id) REFERENCES merge_suggestions (id),
  CONSTRAINT fk_merge_members_extraction FOREIGN KEY (extraction_id) REFERENCES extractions (id)
);

CREATE TABLE data_migrations (
  name VARCHAR(64) PRIMARY KEY,
  applied_at VARCHAR(32) NOT NULL
);

CREATE TABLE opportunities (
  id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  demand_id INT NOT NULL,
  title TEXT NOT NULL,
  status VARCHAR(32) NOT NULL
    CHECK (status IN ('researching', 'validating', 'paused', 'dropped', 'promising', 'not_viable')),
  summary TEXT,
  created_at VARCHAR(32) NOT NULL,
  updated_at VARCHAR(32) NOT NULL,
  CONSTRAINT fk_opportunities_demand FOREIGN KEY (demand_id) REFERENCES demands (id)
);

CREATE TABLE opportunity_scores (
  id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  opportunity_id INT NOT NULL,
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
  UNIQUE KEY opportunity_scores_current (current_key),
  CONSTRAINT fk_opportunity_scores_opportunity FOREIGN KEY (opportunity_id) REFERENCES opportunities (id)
);

CREATE TABLE validations (
  id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  opportunity_id INT NOT NULL,
  kind VARCHAR(32) NOT NULL
    CHECK (kind IN ('interview', 'prototype', 'feedback', 'transaction', 'note')),
  happened_at VARCHAR(32) NOT NULL,
  summary TEXT NOT NULL,
  outcome TEXT CHECK (outcome IS NULL OR outcome IN ('supports', 'weakens', 'mixed')),
  created_at VARCHAR(32) NOT NULL,
  CONSTRAINT fk_validations_opportunity FOREIGN KEY (opportunity_id) REFERENCES opportunities (id)
);

CREATE INDEX notes_author ON notes (author_id);
CREATE INDEX notes_published ON notes (published_at);
CREATE INDEX comments_note ON comments (note_id);
CREATE INDEX comment_collection_runs_note ON comment_collection_runs (note_id, started_at);
CREATE INDEX note_sources_keyword ON note_sources (keyword_id);
CREATE INDEX note_metrics_note_time ON note_metrics (note_id, collected_at);
CREATE INDEX extractions_note ON extractions (note_pk, speaker_role, status);
CREATE INDEX extractions_comment ON extractions (comment_pk);
CREATE INDEX extractions_hash ON extractions (source_kind, content_hash, origin);
CREATE INDEX demand_evidence_demand ON demand_evidence (demand_id);
CREATE INDEX demand_candidates_role ON demand_candidates (evidence_role, strength, review_status);
CREATE INDEX merge_suggestions_status ON merge_suggestions (status, id);
CREATE INDEX validations_opportunity ON validations (opportunity_id, happened_at);
