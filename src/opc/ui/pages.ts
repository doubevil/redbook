import { describeMode } from "../collect/comment-policy.js";
import { SAFE_COMMENT_PAGES, SAFE_MAX_NOTES, SAFE_PACE_MS, SAFE_PAGE_LIMIT, SEARCH_PAGE_SIZE } from "../collect/collector.js";
import { openableWebUrl } from "../../lib/url.js";
import type { RulePassClue, RulePassItem, RulePassReport } from "../db/analysis-repo.js";
import type { CandidateCard, MergeSuggestionCard, OpenDemandCard } from "../analysis/candidates.js";
import type { ClusterCandidate, DemandBoard, DemandDetail, IdenticalProblemGroup } from "../analysis/cluster.js";
import type { AiResearchView } from "../analysis/extract.js";
import { DIMENSIONS, DIMENSION_LABELS, formatScoreSummary, type OpportunityView } from "../analysis/opportunity.js";
import { heatText, type DemandStat, type Heat, type KeywordStat, type NoteStat, type StatsReport } from "../analysis/stats.js";
import { leadingLine, searchResultAnchor, type SearchBatchDetail, type SearchBatchSummary, type SearchEventRow, type SearchNoteRow } from "./read.js";

export interface NoteLabel {
  noteId: string;
  title: string | null;
  body: string | null;
  webUrl: string | null;
}

export interface OpportunitySummary {
  id: number;
  demandId: number;
  demandTitle: string | null;
  title: string;
  status: string;
  summary: string | null;
  scores: (number | null)[];
}

const STATUS_LABELS: Record<string, string> = {
  open: "开放",
  merged: "已合并",
  dropped: "已放弃",
  researching: "研究中",
  pending: "待研究",
  pending_validation: "待验证",
  validated: "已验证",
  rejected: "不值得继续研究",
  validating: "验证中",
  paused: "暂停",
  promising: "可继续",
  not_viable: "不可行",
};

const ORIGIN_LABELS: Record<string, string> = {
  objective: "规则",
  human: "人工",
  ai: "模型",
};

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Only http(s) links become anchors. Other text stays visible as text. */
export function safeUrl(value: string | null | undefined): string | null {
  if (value == null) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.toString();
  } catch {
    return null;
  }
}

export function renderOverview(report: StatsReport, notes: readonly NoteLabel[]): string {
  const labels = new Map(notes.map((note) => [note.noteId, note]));
  const body = [
    "<h1>总览</h1>",
    '<p class="lead">热度与需求信号分列。关键词按评论者问题从高到低排列，点赞不参与排序。</p>',
    summaryTables(report),
    tabset("overview", [
      { label: "关键词", count: report.keywords.length, body: report.keywords.length === 0 ? empty() : keywordTable(report.keywords) },
      { label: "笔记", count: report.notes.length, body: report.notes.length === 0 ? empty() : noteTable(report.notes, labels) },
      { label: "需求", count: report.demands.length, body: report.demands.length === 0 ? empty() : demandTable(report) },
      { label: "尚未归并", count: report.unmerged.length, body: report.unmerged.length === 0 ? empty() : unmergedTable(report.unmerged) },
    ]),
  ].join("\n");
  return layout("总览", "home", body);
}

export interface NoteCommentRunView {
  id: number;
  mode: string;
  reason: string;
  status: string;
  newCount: number;
  collectedCount: number;
  pagesFetched: number;
  replyPages: number;
  startedAt: string;
  errorMessage: string | null;
}

export interface NoteCommentView {
  status: string;
  mode: string | null;
  collectedCount: number;
  availableCount: number | null;
  reason: string | null;
  lastCollectionAt: string | null;
  suggestExtended: boolean;
  suggestReason: string | null;
  errorMessage: string | null;
  runs: NoteCommentRunView[];
  running: boolean;
}

export function renderNotePage(
  note: NoteLabel,
  stat: NoteStat,
  extra?: { token: string | null; comments: NoteCommentView | null },
  role: ConsoleRole = "research"
): string {
  const link = safeUrl(note.webUrl);
  const comments = extra?.comments ?? null;
  const body = [
    `<h1>${text(displayTitle(note.title, note.body) || note.noteId)}</h1>`,
    `<p class="meta">笔记 ${escapeHtml(note.noteId)} · ${escapeHtml(timeBasisLabel(stat.timeBasis))} ${escapeHtml(whenLabel(stat.time))}</p>`,
    link ? `<p><a href="${escapeHtml(link)}">打开笔记页面</a></p>` : "<p class=\"meta\">没有网页链接</p>",
    noteFactTable(stat),
    role === "collect" ? "<h2>评论采集</h2>" : "",
    role === "collect" ? commentCollectionSection(note.noteId, stat, extra?.token ?? null, comments) : "",
    "<h2>正文</h2>",
    note.body ? `<pre class="prose">${escapeHtml(note.body)}</pre>` : empty(),
  ].join("\n");
  return layout(displayTitle(note.title, note.body) || note.noteId, role === "collect" ? "searches" : "home", body, {
    local: extra?.token ? "本机" : undefined,
    refresh: comments?.running === true,
    role,
  });
}

export function renderDemandPage(detail: DemandDetail, notes: readonly NoteLabel[] = []): string {
  const body = [
    `<p class="kicker">需求 ${detail.id}</p>`,
    `<h1>${text(detail.title)}</h1>`,
    `<p class="meta">${escapeHtml(labelStatus(detail.status))} · 研究 ${escapeHtml(labelStatus(detail.researchStatus))}${detail.domain ? ` · ${text(detail.domain)}` : ""} · 来源 ${detail.sourceCount}</p>`,
    detail.mergedIntoId != null
      ? `<p>已合并到 <a href="/demands/${detail.mergedIntoId}">需求 ${detail.mergedIntoId}</a></p>`
      : "",
    detail.statement ? `<p class="prose">${text(detail.statement)}</p>` : "",
    demandProfile(detail),
    "<h2>证据</h2>",
    detail.evidence.length === 0 ? empty() : evidenceTable(detail, notes),
  ].join("\n");
  return layout(detail.title, "home", body);
}

export function renderOpportunityList(items: readonly OpportunitySummary[]): string {
  const body = [
    "<h1>机会</h1>",
    '<p class="lead">每一行是一个机会。空分表示未知，不按 0 分计算。还没有机会时，先到<a href="/research">整理</a>页从已入库的笔记建成。</p>',
    items.length === 0 ? empty() : opportunityTable(items),
  ].join("\n");
  return layout("机会", "opportunities", body);
}

export interface ResearchAiReady {
  ok: true;
  baseUrl: string;
  local: boolean;
  model: string;
  promptVersion: string;
}

export function renderResearchPage(input: {
  token: string;
  board: DemandBoard;
  candidates?: readonly CandidateCard[];
  suggestions?: readonly MergeSuggestionCard[];
  openDemands?: readonly OpenDemandCard[];
  demands: readonly DemandStat[];
  opportunities: readonly OpportunitySummary[];
  ai: ResearchAiReady | { ok: false; message: string };
  aiView: AiResearchView | null;
  notice: string | null;
  pass: RulePassReport | null;
}): string {
  const openModel = input.notice?.includes("模型抽取") === true;
  const body = [
    "<h1>整理</h1>",
    '<p class="lead">把已经入库的笔记和评论收成需求，再建成机会。采集在另一个进程里进行。</p>',
    input.notice ? `<p class="summary average">${escapeHtml(input.notice)}</p>` : "",
    tabset(
      "research",
      [
        {
          label: "规则抽取",
          body: [
            "<p>不调用模型。跑完后，下面列出被采用的线索和被抛弃的原文，以及各自的原因。规则标成待确认的评论，会列在模型抽取里。</p>",
            workForm(input.token, "signals", '<button type="submit">运行规则</button>'),
            input.pass ? renderRulePass(input.pass) : "<p>还没有跑过。点运行规则后，采用和抛弃会列在这里。</p>",
          ].join("\n"),
        },
        { label: "模型抽取", body: analyzeSection(input.token, input.ai, input.aiView, openModel) },
        {
          label: "收成需求",
          body: demandSection(input.token, input.board, input.candidates ?? [], input.suggestions ?? [], input.openDemands ?? []),
        },
        { label: "建成机会", body: opportunitySection(input.token, input.demands, input.opportunities) },
      ],
      openModel ? 1 : 0,
      true
    ),
  ].join("\n");
  return layout("整理", "research", body, { local: "本机" });
}

const PASS_LABELS: Record<string, string> = {
  pain: "痛点",
  help: "求助",
  solution_search: "找方案",
  payment: "已付费",
  "purchase_intent:inquiry": "询价",
  "purchase_intent:intent": "想买",
  purchase_intent: "想买或询价",
  seeking_paid: "想买或询价",
  seeking_free: "找免费资源",
  failure: "效果不佳",
  emotion: "夸奖或寒暄",
  solution_share: "在分享做法",
  positive_feedback: "觉得有用",
  empty: "没有正文",
  not_a_demand: "不是需求",
  unconfirmed: "还不能归类",
  rejected: "没采用",
};

const PASS_LABEL_ORDER = Object.keys(PASS_LABELS);

const ADOPTED_LABELS = new Set([
  "pain",
  "help",
  "solution_search",
  "payment",
  "purchase_intent",
  "purchase_intent:inquiry",
  "purchase_intent:intent",
  "seeking_paid",
  "seeking_free",
  "failure",
]);

const DISCARD_WHY: Record<string, string> = {
  emotion: "整段是夸奖或寒暄，没有需求。",
  solution_share: "这是在分享做法，不是在提需求。",
  positive_feedback: "觉得已经有用，不记成新的需求。",
  empty: "没有正文。",
  not_a_demand: "没有需求信号。",
  unconfirmed: "没有对上痛点、求助、找方案、付费、询价、想买、找免费或效果不佳，所以不记成线索。",
  "unconfirmed:question": "这是在提问，但没有对上具体的需求说法，所以不记成线索。",
  rejected: "引用对不上原文，没有写入。",
};

const DISCARD_ORDER = Object.keys(DISCARD_WHY);

export function renderRulePass(report: RulePassReport): string {
  const adopted: Array<{ item: RulePassItem; clue: RulePassClue }> = [];
  const discarded = new Map<string, RulePassItem[]>();
  for (const item of report.items) {
    const clues = adoptedClues(item);
    if (clues.length > 0) {
      for (const clue of clues) adopted.push({ item, clue });
      continue;
    }
    const key = discardKey(item);
    const group = discarded.get(key);
    if (group) group.push(item);
    else discarded.set(key, [item]);
  }
  adopted.sort((left, right) => labelRank(left.clue.label) - labelRank(right.clue.label));
  const sources = new Set(adopted.map((row) => row.item)).size;
  const discardedCount = [...discarded.values()].reduce((sum, group) => sum + group.length, 0);
  const adoptedBody = [
    `<h3>被采用 ${adopted.length} 条</h3>`,
    adopted.length === 0 ? "<p>没有留下线索。</p>" : "",
    sources > 0 && sources !== adopted.length ? `<p>来自 ${sources} 段原文。同一段里的多条线索分开列出。</p>` : "",
    adopted.length === 0 ? "" : adoptedTable(adopted),
  ].join("\n");
  const discardedBody = [
    `<h3>被抛弃 ${discardedCount} 段</h3>`,
    discardedCount === 0 ? "<p>没有抛开的原文。</p>" : "",
    DISCARD_ORDER.filter((key) => discarded.has(key))
      .map((key) => discardGroup(key, discarded.get(key) ?? []))
      .join("\n"),
  ].join("\n");
  return [
    '<section class="pass">',
    "<h2>采用和抛弃</h2>",
    `<p>读入笔记 ${report.notes} 篇、评论 ${report.comments} 条，用规则 ${escapeHtml(report.version)}。采用的是待确认线索，不会变成已确认需求。</p>`,
    report.notes === 0 && report.comments === 0 ? "<p>库里还没有可判断的正文。</p>" : "",
    report.inserted === 0 && report.skipped > 0 ? "<p>这一版已经判过，没有重写，人工审核还在。</p>" : "",
    report.hidden > 0 ? `<p>还有 ${report.hidden} 段没有逐条列在页面上。</p>` : "",
    tabset(
      "pass",
      [
        { label: "被采用", count: adopted.length, body: adoptedBody },
        { label: "被抛弃", count: discardedCount, body: discardedBody },
      ]
    ),
    "</section>",
  ].join("\n");
}

function adoptedTable(rows: readonly { item: RulePassItem; clue: RulePassClue }[]): string {
  const repeats = new Map<RulePassItem, number>();
  for (const row of rows) repeats.set(row.item, (repeats.get(row.item) ?? 0) + 1);
  const pairOf = new Map<RulePassItem, number>();
  for (const row of rows) {
    if ((repeats.get(row.item) ?? 0) < 2 || pairOf.has(row.item)) continue;
    pairOf.set(row.item, pairOf.size);
  }
  const body = rows
    .map((row) => {
      const role = row.item.role === "author_voice" ? "作者正文" : "评论";
      const quote = row.clue.quote ? `「${escapeHtml(row.clue.quote)}」` : "";
      const pair = pairOf.get(row.item);
      const where = pair == null ? "" : `<span class="pair-where">同一原文</span>`;
      const mark = pair == null ? "" : ` class="hit-pair hit-pair-${pair % 4}"`;
      return `<tr${mark}>
        <td>${escapeHtml(role)}</td>
        <td class="wrap">${quote}</td>
        <td class="wrap">${escapeHtml(adoptedWhy(row.clue))}</td>
        <td>${where}${sourceAnchor(row.item.href, row.item.sourceLabel)}</td>
      </tr>`;
    })
    .join("");
  return reportTable("<thead><tr><th>角色</th><th>原文</th><th>原因</th><th>来源</th></tr></thead>", body);
}

function adoptedWhy(clue: RulePassClue): string {
  const name = PASS_LABELS[clue.label] ?? clue.label;
  const because = clue.phrase ? `因为出现「${clue.phrase}」，记为${name}` : `这句话对上了${name}`;
  return clue.question ? `${because}。提问只是附带标记。` : `${because}。`;
}

function discardGroup(key: string, items: RulePassItem[]): string {
  const why = (DISCARD_WHY[key] ?? "没有记成线索。").replace(/。$/, "");
  const lines = items.map(discardRow);
  const shown = items.length <= 8 ? lines : lines.slice(0, 6);
  const rest = lines.slice(shown.length);
  const head = "<thead><tr><th>角色</th><th>原文</th><th>来源</th></tr></thead>";
  return [
    '<div class="verdict">',
    `<p class="why">${escapeHtml(why)}（${items.length} 段）。</p>`,
    reportTable(head, shown.join("")),
    rest.length === 0
      ? ""
      : `<details><summary>其余 ${rest.length} 段</summary>${reportTable(head, rest.join(""), shown.length + 1)}</details>`,
    "</div>",
  ].join("\n");
}

function discardRow(item: RulePassItem): string {
  const role = item.role === "author_voice" ? "作者正文" : "评论";
  const quote = itemClues(item).find((clue) => clue.quote)?.quote ?? item.quote;
  return `<tr><td>${escapeHtml(role)}</td><td class="wrap">${quote ? `「${escapeHtml(quote)}」` : ""}</td><td>${sourceAnchor(item.href, item.sourceLabel)}</td></tr>`;
}

function adoptedClues(item: RulePassItem): RulePassClue[] {
  return itemClues(item).filter((clue) => ADOPTED_LABELS.has(clue.label));
}

function discardKey(item: RulePassItem): string {
  const labels = itemClues(item).map((clue) => clue.label);
  if (labels.includes("unconfirmed") && item.question && !labels.some((label) => ADOPTED_LABELS.has(label))) return "unconfirmed:question";
  for (const key of DISCARD_ORDER) {
    if (labels.includes(key)) return key;
  }
  return "unconfirmed";
}

function itemClues(item: RulePassItem): RulePassClue[] {
  if (item.clues.length > 0) return item.clues;
  const quotes = shownQuotes(item);
  const labels = item.labels.length > 0 ? item.labels : ["unconfirmed"];
  return labels.map((label, index) => ({
    label,
    quote: quotes[index] ?? quotes[0] ?? item.quote,
    phrase: "",
    question: item.question,
  }));
}

function shownQuotes(item: RulePassItem): string[] {
  const kept: string[] = [];
  for (const quote of [item.quote, ...item.quotes]) {
    if (!quote || kept.includes(quote)) continue;
    kept.push(quote);
    if (kept.length === 3) break;
  }
  return kept;
}

function labelRank(label: string): number {
  const rank = PASS_LABEL_ORDER.indexOf(label);
  return rank === -1 ? PASS_LABEL_ORDER.length : rank;
}

export function renderOpportunityPage(view: OpportunityView, demandTitle: string | null): string {
  const summary = formatScoreSummary(view.dimensions.map((dimension) => dimension.adopted.score));
  const body = [
    `<p class="kicker">机会 ${view.id}</p>`,
    `<h1>${text(view.title)}</h1>`,
    `<p class="meta">${statusTag(view.status, labelStatus(view.status))} · 需求 <a href="/demands/${view.demandId}">${demandTitle ? text(demandTitle) : `需求 ${view.demandId}`}</a></p>`,
    view.summary ? `<p class="prose">${text(view.summary)}</p>` : "",
    summaryBlock(summary),
    tabset("opportunity", [
      { label: "评分", count: view.dimensions.length, body: dimensionTable(view.dimensions) },
      {
        label: "验证",
        count: view.validations.length,
        body: view.validations.length === 0 ? empty() : validationTable(view.validations),
      },
    ]),
  ].join("\n");
  return layout(view.title, "opportunities", body);
}

export function renderClearConfirm(token: string, role: ConsoleRole = "research"): string {
  const collect = role === "collect";
  const body = [
    "<h1>确认清空</h1>",
    collect
      ? "<p>将删除搜索记录、笔记和评论。删掉之后不能恢复。表结构保留。研究里若还有引用这些笔记的抽取，这次清空不会执行。</p>"
      : "<p>将删除规则和模型抽取、需求、机会。笔记、评论和搜索记录保留。删掉之后不能恢复。</p>",
    workForm(
      token,
      "clear",
      '<button class="danger" type="submit" name="confirm" value="yes">确认清空</button>',
      false,
      collect ? "/settings" : "/research"
    ),
    '<p><a href="/settings">返回设置</a></p>',
  ].join("\n");
  return layout("确认清空", "settings", body, { local: "本机", role });
}

export function renderSettingsPage(token: string, notice: string | null, role: ConsoleRole = "research"): string {
  const body = [
    "<h1>设置</h1>",
    notice ? `<p class="summary average">${escapeHtml(notice)}</p>` : "",
    clearSection(token, role),
  ].join("\n");
  return layout("设置", "settings", body, { local: "本机", role });
}

function clearSection(token: string, role: ConsoleRole): string {
  const collect = role === "collect";
  return [
    '<section class="wipe">',
    `<h2>${collect ? "清空采集数据" : "清空研究数据"}</h2>`,
    collect
      ? "<p>删除已入库的搜索、笔记和评论。研究里若还有引用这些笔记的抽取，清空会被拒绝。点下去会先进入确认页。</p>"
      : "<p>删除规则和模型抽取、需求、机会。笔记、评论和搜索记录保留。点下去会先进入确认页。</p>",
    workForm(
      token,
      "clear",
      `<button class="danger" type="submit">${collect ? "清空采集数据" : "清空研究数据"}</button>`,
      false,
      collect ? "/settings" : "/research"
    ),
    "</section>",
  ].join("\n");
}

export function renderMessage(
  heading: string,
  message: string,
  nav: PageNav = "home",
  role: ConsoleRole = "research"
): string {
  return layout(heading, nav, `<h1>${escapeHtml(heading)}</h1><p>${escapeHtml(message)}</p>`, { ...pageOptions(nav), role });
}

export function scrubUrls(value: string | null | undefined): string {
  if (!value) return "";
  return value.replace(/https?:\/\/[^\s<>"']+/g, (found) => {
    try {
      const url = new URL(found);
      if (url.protocol !== "http:" && url.protocol !== "https:") return found;
      return url.pathname || "/";
    } catch {
      return found.split("?")[0] ?? found;
    }
  });
}

/** http(s) note link, keeping the access query Xiaohongshu requires. Other values stay unlinked. */
export function publicWebUrl(value: string | null | undefined): string | null {
  const safe = safeUrl(value);
  if (!safe) return null;
  return openableWebUrl(safe);
}

export function renderSearchList(
  items: readonly SearchBatchSummary[],
  canSubmit: boolean,
  role: ConsoleRole = "research"
): string {
  const body = [
    "<h1>搜索</h1>",
    '<p class="lead">每次搜索只有一个目标。进行中的搜索会留下状态和已经写下的事件。</p>',
    canSubmit ? '<p class="actions"><a class="button" href="/searches/new">提交搜索</a></p>' : "",
    items.length === 0 ? empty() : searchTable(items),
  ].join("\n");
  return layout("搜索", "searches", body, { local: "本机", role });
}

export function renderSearchDetail(batch: SearchBatchDetail, role: ConsoleRole = "research"): string {
  const comments = batch.commentPages > 0 ? `评论页数 ${batch.commentPages}` : "评论关闭";
  const pages = batch.pageLimit == null ? "页数未知" : `页数 ${batch.pageLimit}`;
  const body = [
    `<p class="kicker">搜索 ${batch.id}</p>`,
    `<h1>${shown(batch.target)}</h1>`,
    searchFactTable(batch, pages, comments),
    batch.stopReason ? `<p>停止原因：${shown(batch.stopReason)}</p>` : "",
    batch.status === "running" ? searchEventsBlock(batch) : "",
    "<h2>搜索结果</h2>",
    batch.notes.length === 0 ? '<p class="empty">这次没有入库笔记。</p>' : searchNotes(batch.notes),
    batch.status === "running" ? "" : searchEventsBlock(batch),
  ].join("\n");
  return layout(batch.target, "searches", body, { local: "本机", refresh: batch.status === "running", role });
}

function limitField(label: string, name: string, bound: { min: number; max: number; value: number }, hint: string): string {
  return `<label>${escapeHtml(label)} <input name="${name}" inputmode="numeric" min="${bound.min}" max="${bound.max}" value="${bound.value}"><span class="hint">${escapeHtml(hint)}</span></label>`;
}

export function renderSearchForm(token: string, role: ConsoleRole = "collect"): string {
  const kinds: Array<[string, string]> = [
    ["keyword_search", "关键词"],
    ["topic_name", "话题名"],
    ["note", "笔记"],
    ["author", "作者"],
  ];
  const choices = kinds
    .map(
      ([value, label], index) =>
        `<label><input type="radio" name="kind" value="${value}"${index === 0 ? " checked" : ""}>${label}</label>`
    )
    .join("\n");
  const body = [
    "<h1>提交搜索</h1>",
    '<p class="lead">一次只填写一个目标。数字已按稳妥额度填好。留在提示的区间里改；清空则仍用这些默认值。</p>',
    '<form class="search" method="post" action="/searches">',
    `<input type="hidden" name="token" value="${escapeHtml(token)}">`,
    '<fieldset class="block"><legend>搜什么</legend>',
    `<fieldset class="choices"><legend>目标种类</legend>${choices}</fieldset>`,
    '<label>目标 <input name="target" required><span class="hint">关键词填要搜的词。话题名填话题文字。笔记填链接或编号。作者填用户编号或主页链接。</span></label>',
    "</fieldset>",
    '<fieldset class="block"><legend>翻多少</legend><div class="form-grid">',
    limitField("页数", "pages", SAFE_PAGE_LIMIT, `默认 ${SAFE_PAGE_LIMIT.value}，可填 ${SAFE_PAGE_LIMIT.min}–${SAFE_PAGE_LIMIT.max}。一页大约 ${SEARCH_PAGE_SIZE} 条，笔记数到上限后不再翻页。`),
    limitField("最多笔记", "max_notes", SAFE_MAX_NOTES, `默认 ${SAFE_MAX_NOTES.value}，可填 ${SAFE_MAX_NOTES.min}–${SAFE_MAX_NOTES.max}。作者可以改成 10。每篇都会单独打开。`),
    limitField("间隔毫秒", "pace_ms", SAFE_PACE_MS, `默认 ${SAFE_PACE_MS.value}，也就是 20 秒，可填 ${SAFE_PACE_MS.min}–${SAFE_PACE_MS.max}。短于 10 秒容易出现验证。`),
    "</div></fieldset>",
    '<fieldset class="block"><legend>评论</legend>',
    '<label class="check"><input type="checkbox" name="comments" value="on" checked>采集评论</label>',
    '<p class="hint">默认采集。整理需求主要用评论。取消勾选后只保存笔记正文。</p>',
    limitField("评论页数", "comment_pages", SAFE_COMMENT_PAGES, `默认 ${SAFE_COMMENT_PAGES.value}，可填 ${SAFE_COMMENT_PAGES.min}–${SAFE_COMMENT_PAGES.max}。每篇笔记都会按上面的间隔再请求这些评论页。未采集评论时这个数字不起作用。`),
    "</fieldset>",
    '<button type="submit">开始搜索</button>',
    "</form>",
  ].join("\n");
  return layout("提交搜索", "searches", body, { local: "本机", role });
}

function summaryTables(report: StatsReport): string {
  const row = report.summary;
  return `<div class="pair">${metricTable("需求信号", [
    ["评论者问题", String(row.commenterProblems)],
    ["作者自述", String(row.authorProblems)],
    ["主动寻找", String(row.seekingYes)],
    ["寻找为否", String(row.seekingNo)],
    ["寻找未知", String(row.seekingUnknown)],
    ["两边都出现的需求", String(row.demandsWithBoth)],
  ])}${metricTable("入库", [
    ["去重笔记数", String(row.distinctNotes)],
    ["已跳过评论", String(row.skippedComments)],
    ["已拒绝抽取", String(row.rejected)],
    ["哈希已过期", String(row.stale)],
  ])}</div>`;
}

function commentCollectionSection(
  noteId: string,
  stat: NoteStat,
  token: string | null,
  comments: NoteCommentView | null
): string {
  const status = comments?.status ?? "not_started";
  const available = comments?.availableCount ?? stat.heat.commentCount;
  const collected = comments?.collectedCount ?? 0;
  const lines = [
    `<p>平台评论数 ${escapeHtml(heatText(available))}。已采集 ${collected} 条。状态 ${escapeHtml(commentStatusLabel(status))}。模式 ${escapeHtml(comments?.mode ? commentModeLabel(comments.mode) : "无")}。最近采集 ${escapeHtml(comments?.lastCollectionAt ? clock(comments.lastCollectionAt) : "无")}。</p>`,
    `<p class="meta">评论者问题 ${stat.commenterProblems}，付费信号 ${stat.paymentSignals}，主动寻找 ${stat.seekingYes}。当前策略已完成只表示这次能访问到的评论已经取完，不表示平台上的评论都已入库。</p>`,
    comments?.suggestExtended
      ? `<p>建议进一步采集${comments.suggestReason ? `：${escapeHtml(commentReasons(comments.suggestReason))}` : ""}。这是采集建议，不是需求已经成立。评论数量和点赞不会单独触发扩展。</p>`
      : "<p class=\"meta\">当前没有扩展采集建议。评论数量和点赞不会单独触发扩展。</p>",
    comments?.errorMessage ? `<p class="meta">最近一次错误：${escapeHtml(comments.errorMessage)}</p>` : "",
    comments?.running ? "<p>评论采集正在进行。可以停止，已入库的评论会保留。</p>" : "",
    token ? commentForms(noteId, token, comments?.running === true) : "",
    comments && comments.runs.length > 0 ? commentRunTable(comments.runs) : "",
  ];
  return lines.filter((line) => line !== "").join("\n");
}

function commentForms(noteId: string, token: string, running: boolean): string {
  if (running) {
    return commentForm(noteId, token, "stop", "停止采集", "<p>停止后，这次采集记为已中断，下次可以从上次的分页位置继续。</p>");
  }
  return [
    commentForm(
      noteId,
      token,
      "basic",
      "基础采集",
      `<p>${escapeHtml(describeMode("basic"))}</p><input type="hidden" name="mode" value="basic">`
    ),
    commentForm(
      noteId,
      token,
      "extended",
      "扩展采集",
      `<p>${escapeHtml(describeMode("extended"))}</p><input type="hidden" name="mode" value="extended">${commentReasonField()}`
    ),
    commentForm(
      noteId,
      token,
      "deep",
      "深度采集",
      `<p>${escapeHtml(describeMode("deep"))}</p><input type="hidden" name="mode" value="deep">${commentReasonField()}`
    ),
  ].join("\n");
}

function commentForm(noteId: string, token: string, action: string, label: string, inner: string): string {
  return [
    `<form class="work" method="post" action="/notes/${encodeURIComponent(noteId)}/comments">`,
    `<input type="hidden" name="token" value="${escapeHtml(token)}">`,
    `<input type="hidden" name="action" value="${escapeHtml(action)}">`,
    inner,
    `<p class="actions"><button type="submit">${escapeHtml(label)}</button></p>`,
    "</form>",
  ].join("\n");
}

function commentReasonField(): string {
  return `<label>原因 <select name="reason"><option value="manual_selection">人工指定</option><option value="opportunity_research">机会研究</option></select></label>`;
}

function commentRunTable(runs: readonly NoteCommentRunView[]): string {
  const rows = runs
    .map(
      (run) => `<tr>
        <td>${escapeHtml(clock(run.startedAt))}</td>
        <td>${escapeHtml(commentModeLabel(run.mode))}</td>
        <td>${escapeHtml(commentReasonLabel(run.reason))}</td>
        <td>${escapeHtml(commentStatusLabel(run.status))}</td>
        <td>${run.newCount}</td>
        <td>${run.collectedCount}</td>
        <td>${run.pagesFetched}</td>
        <td>${run.replyPages}</td>
        <td>${run.errorMessage ? escapeHtml(run.errorMessage) : ""}</td>
      </tr>`
    )
    .join("\n");
  return `<h3>采集记录</h3>${reportTable(
    "<thead><tr><th>时间</th><th>模式</th><th>原因</th><th>状态</th><th>新增</th><th>累计</th><th>页数</th><th>回复页</th><th>错误</th></tr></thead>",
    rows
  )}`;
}

function commentStatusLabel(status: string): string {
  return labelOf(
    {
      not_started: "未开始",
      partial: "部分采集",
      completed: "当前策略已完成",
      failed: "失败",
      interrupted: "已中断",
    },
    status
  );
}

function commentModeLabel(mode: string): string {
  return labelOf({ basic: "基础", extended: "扩展", deep: "深度" }, mode);
}

function commentReasonLabel(reason: string): string {
  return labelOf(
    {
      basic_collection: "基础采集",
      demand_signal: "需求信号",
      manual_selection: "人工指定",
      opportunity_research: "机会研究",
      retry: "重试",
      help: "求助",
      purchase_intent: "购买意向",
      payment: "已付费",
      failure: "失败反馈",
      solution_search: "寻找方案",
      seeking_free: "寻找免费",
      multi_user: "多人讨论",
    },
    reason
  );
}

function commentReasons(value: string): string {
  return value
    .split(",")
    .map((part) => commentReasonLabel(part.trim()))
    .join("、");
}

function noteFactTable(stat: NoteStat): string {
  return reportTable(
    `<thead>
      <tr>
        <th colspan="5" class="signal">需求信号</th>
        <th colspan="4" class="heat">热度</th>
        <th rowspan="2">趋势</th>
      </tr>
      <tr>
        <th class="signal">评论者问题</th>
        <th class="signal">作者自述</th>
        <th class="signal">付费信号</th>
        <th class="signal">已跳过评论</th>
        <th class="signal">哈希已过期</th>
        <th class="heat">点赞</th>
        <th class="heat">收藏</th>
        <th class="heat">评论</th>
        <th class="heat">分享</th>
      </tr>
    </thead>`,
    `<tr>
      <td class="signal">${stat.commenterProblems}</td>
      <td class="signal">${stat.authorProblems}</td>
      <td class="signal">${stat.paymentSignals}</td>
      <td class="signal">${stat.skippedComments}</td>
      <td class="signal">${stat.stale}</td>
      ${heatCells(stat.heat)}
      <td>${escapeHtml(stat.trend)}</td>
    </tr>`
  );
}

function metricTable(caption: string, items: readonly (readonly [string, string])[]): string {
  const head = items.map(([name]) => `<th>${escapeHtml(name)}</th>`).join("");
  const body = items.map(([, value]) => `<td>${escapeHtml(value)}</td>`).join("");
  return `<div class="table-wrap"><table class="report"><caption>${escapeHtml(caption)}</caption><thead><tr>${head}</tr></thead><tbody><tr>${body}</tr></tbody></table></div>`;
}

function reportTable(head: string, body: string, start = 1): string {
  const headerRows = head.match(/<tr\b/g)?.length ?? 1;
  const span = headerRows > 1 ? ` rowspan="${headerRows}"` : "";
  const numberedHead = head.replace(/<tr\b([^>]*)>/, `<tr$1><th class="idx"${span}>序号</th>`);
  let index = start - 1;
  const numberedBody = body.replace(/<tr\b([^>]*)>/g, (_match, attrs: string) => {
    index += 1;
    return `<tr${attrs}><td class="idx">${index}</td>`;
  });
  return `<div class="table-wrap"><table class="report">${numberedHead}<tbody>${numberedBody}</tbody></table></div>`;
}

function keywordTable(rows: readonly KeywordStat[]): string {
  const head = `
    <thead>
      <tr>
        <th rowspan="2">关键词</th>
        <th colspan="4" class="signal">需求信号</th>
        <th rowspan="2">笔记数</th>
        <th colspan="4" class="heat">热度</th>
        <th rowspan="2">趋势</th>
      </tr>
      <tr>
        <th class="signal">评论者问题</th>
        <th class="signal">作者自述</th>
        <th class="signal">付费信号</th>
        <th class="signal">主动寻找</th>
        <th class="heat">点赞</th>
        <th class="heat">收藏</th>
        <th class="heat">评论</th>
        <th class="heat">分享</th>
      </tr>
    </thead>`;
  const body = rows
    .map(
      (row) => `<tr>
        <th scope="row">${text(row.keyword)}</th>
        <td class="signal">${row.commenterProblems}</td>
        <td class="signal">${row.authorProblems}</td>
        <td class="signal">${row.paymentSignals}</td>
        <td class="signal">${row.seekingYes}</td>
        <td>${row.noteCount}</td>
        ${heatCells(row.heat)}
        <td>${escapeHtml(row.trend)}</td>
      </tr>`
    )
    .join("\n");
  return reportTable(head, body);
}

function noteTable(rows: readonly NoteStat[], labels: ReadonlyMap<string, NoteLabel>): string {
  const head = `
    <thead>
      <tr>
        <th rowspan="2">笔记</th>
        <th colspan="3" class="signal">需求信号</th>
        <th colspan="4" class="heat">热度</th>
        <th rowspan="2">趋势</th>
      </tr>
      <tr>
        <th class="signal">评论者问题</th>
        <th class="signal">作者自述</th>
        <th class="signal">付费信号</th>
        <th class="heat">点赞</th>
        <th class="heat">收藏</th>
        <th class="heat">评论</th>
        <th class="heat">分享</th>
      </tr>
    </thead>`;
  const body = rows
    .map((row) => {
      const label = labels.get(row.noteId);
      const title = displayTitle(label?.title, label?.body);
      const primary = title ? text(title) : escapeHtml(row.noteId);
      const secondary = title ? `<span class="note-title">${escapeHtml(row.noteId)}</span>` : "";
      return `<tr>
        <th scope="row"><a href="/notes/${encodeURIComponent(row.noteId)}">${primary}</a>${secondary}</th>
        <td class="signal">${row.commenterProblems}</td>
        <td class="signal">${row.authorProblems}</td>
        <td class="signal">${row.paymentSignals}</td>
        ${heatCells(row.heat)}
        <td>${escapeHtml(row.trend)}</td>
      </tr>`;
    })
    .join("\n");
  return reportTable(head, body);
}

function heatCells(heat: Heat): string {
  return [heat.liked, heat.collected, heat.commentCount, heat.shares]
    .map((value) => `<td class="heat">${escapeHtml(heatText(value))}</td>`)
    .join("");
}

function demandTable(report: StatsReport): string {
  const body = report.demands
    .map(
      (row) => `<tr>
        <td><a href="/demands/${row.demandId}">需求 ${row.demandId}</a></td>
        <td class="wrap">${text(row.title)}</td>
        <td>评论证据 ${row.commentEvidence}</td>
      </tr>`
    )
    .join("");
  return reportTable("<thead><tr><th>需求</th><th>标题</th><th>评论证据</th></tr></thead>", body);
}

function unmergedTable(groups: readonly IdenticalProblemGroup[]): string {
  const body = groups
    .map(
      (group) => `<tr>
        <td class="wrap">${text(group.problem)}</td>
        <td>抽取 ${group.extractionIds.map(String).join(", ")}</td>
      </tr>`
    )
    .join("");
  return reportTable("<thead><tr><th>问题</th><th>抽取</th></tr></thead>", body);
}

function evidenceTable(detail: DemandDetail, notes: readonly NoteLabel[]): string {
  const titles = new Map(notes.map((note) => [note.noteId, note.title?.trim() ?? ""]));
  const body = detail.evidence
    .map((item) => {
      const link = safeUrl(item.webUrl);
      const title = item.noteId ? titles.get(item.noteId) : "";
      const note = item.noteId
        ? `<a href="/notes/${encodeURIComponent(item.noteId)}">${title ? text(title) : escapeHtml(item.noteId)}</a>`
        : "无";
      return `<tr>
        <td class="wrap">${item.quote ? text(item.quote) : "无引用"}</td>
        <td>抽取 ${item.extractionId}</td>
        <td>评论 ${escapeHtml(item.commentId ?? "无")}</td>
        <td class="wrap">笔记 ${note}</td>
        <td>${escapeHtml(linkLabel(item.linkedBy))}</td>
        <td>${link ? `<a href="${escapeHtml(link)}">打开原文</a>` : ""}</td>
      </tr>`;
    })
    .join("");
  return reportTable("<thead><tr><th>引用</th><th>抽取</th><th>评论</th><th>笔记</th><th>关联</th><th>原文</th></tr></thead>", body);
}

function opportunityTable(items: readonly OpportunitySummary[]): string {
  const head = `<thead><tr>
    <th>机会</th><th>状态</th><th>需求</th><th>汇总</th>
    ${DIMENSIONS.map((dimension) => `<th>${escapeHtml(DIMENSION_LABELS[dimension])}</th>`).join("")}
  </tr></thead>`;
  const body = items
    .map((item) => {
      const scores = DIMENSIONS.map((_, index) => `<td>${scoreMark(item.scores[index] ?? null)}</td>`).join("");
      const summary = formatScoreSummary(item.scores);
      return `<tr>
        <td class="wrap"><a href="/opportunities/${item.id}">${text(item.title)}</a></td>
        <td>${statusTag(item.status, labelStatus(item.status))}</td>
        <td class="wrap"><a href="/demands/${item.demandId}">${item.demandTitle ? text(item.demandTitle) : `需求 ${item.demandId}`}</a></td>
        <td class="wrap">${summaryBlock(summary)}</td>
        ${scores}
      </tr>`;
    })
    .join("");
  return reportTable(head, body);
}

function dimensionTable(dimensions: OpportunityView["dimensions"]): string {
  const body = dimensions
    .map((view) => {
      const history =
        view.history.length === 0
          ? "无"
          : `<details><summary>历史 ${view.history.length} 条</summary><ul class="plain">${view.history
              .map(
                (row) =>
                  `<li><span class="score">${scoreMark(row.score)}</span> ${escapeHtml(ORIGIN_LABELS[row.origin] ?? row.origin)} ${text(row.rationale)}</li>`
              )
              .join("")}</ul></details>`;
      return `<tr id="${view.dimension}">
        <th scope="row">${escapeHtml(view.label)}<span class="note-title">${escapeHtml(view.dimension)}</span></th>
        <td>${scoreMark(view.adopted.score)}</td>
        <td>${escapeHtml(view.adopted.origin ? ORIGIN_LABELS[view.adopted.origin] ?? view.adopted.origin : "无")}</td>
        <td class="wrap">${view.adopted.rationale ? text(view.adopted.rationale) : "没有客观规则，未人工填写。"}</td>
        <td class="wrap">${sideScore("规则", view.objective, view.adopted.origin)}</td>
        <td class="wrap">${sideScore("模型", view.model, view.adopted.origin)}</td>
        <td class="wrap">${history}</td>
      </tr>`;
    })
    .join("");
  return reportTable(
    "<thead><tr><th>维度</th><th>采用分</th><th>采用来源</th><th>说明</th><th>规则</th><th>模型</th><th>历史</th></tr></thead>",
    body
  );
}

function validationTable(rows: OpportunityView["validations"]): string {
  const body = rows
    .map(
      (row) => `<tr>
        <td>${escapeHtml(kindLabel(row.kind))}</td>
        <td>${escapeHtml(whenLabel(row.happenedAt))}</td>
        <td class="wrap">${text(row.summary)}</td>
        <td>判断 ${escapeHtml(outcomeLabel(row.outcome))}</td>
      </tr>`
    )
    .join("");
  return reportTable("<thead><tr><th>类型</th><th>时间</th><th>记录</th><th>判断</th></tr></thead>", body);
}

function sideScore(
  name: string,
  row: { score: number | null; rationale: string } | null,
  adoptedOrigin: string | null
): string {
  if (!row) return "无";
  if ((name === "规则" && adoptedOrigin === "objective") || (name === "模型" && adoptedOrigin === "ai")) return "已记在采用分";
  return `${escapeHtml(row.score == null ? "空" : String(row.score))} ${text(row.rationale)}`;
}

function validationCard(row: OpportunityView["validations"][number]): string {
  return `<article class="card static">
    <span class="kicker">${escapeHtml(kindLabel(row.kind))} · ${escapeHtml(whenLabel(row.happenedAt))}</span>
    <p>${text(row.summary)}</p>
    <p class="meta">判断 ${escapeHtml(outcomeLabel(row.outcome))}</p>
  </article>`;
}

function summaryBlock(summary: string): string {
  const lack = summary === "汇总: 材料不足";
  const html = escapeHtml(summary).replace(/\n/g, "<br>");
  return `<p class="summary ${lack ? "lack" : "average"}">${html}</p>`;
}

function scoreMark(score: number | null): string {
  if (score == null) return '<b class="mark empty">空</b>';
  return `<b class="mark s${score}">${score}</b>`;
}

const KIND_LABELS: Record<string, string> = {
  interview: "访谈",
  prototype: "原型",
  feedback: "反馈",
  transaction: "交易",
  note: "备忘",
};

const OUTCOME_LABELS: Record<string, string> = {
  supports: "支持",
  weakens: "削弱",
  mixed: "有支持也有削弱",
};

function labelStatus(status: string): string {
  return STATUS_LABELS[status] ?? status;
}

const STATUS_TONES: Record<string, string> = {
  open: "processing",
  researching: "processing",
  validating: "processing",
  running: "processing",
  promising: "success",
  succeeded: "success",
  ok: "success",
  paused: "warning",
  partial: "warning",
  stopped: "warning",
  captcha: "warning",
  dropped: "error",
  not_viable: "error",
  failed: "error",
  error: "error",
  rate_limited: "error",
  merged: "default",
  empty: "default",
  skipped: "default",
};

function statusTag(status: string, label: string): string {
  const tone = STATUS_TONES[status] ?? "default";
  return `<span class="status tone-${tone}">${escapeHtml(label)}</span>`;
}

function linkLabel(value: string): string {
  if (value === "human") return "人工";
  if (value === "ai_suggested") return "模型建议";
  return value;
}

function kindLabel(kind: string): string {
  return KIND_LABELS[kind] ?? kind;
}

function outcomeLabel(outcome: string | null): string {
  if (outcome == null) return "尚未判断";
  return OUTCOME_LABELS[outcome] ?? outcome;
}

function timeBasisLabel(value: NoteStat["timeBasis"]): string {
  return value === "published_at" ? "发布时间" : "首次看到";
}

function whenLabel(value: string): string {
  const date = /^(\d{4}-\d{2}-\d{2})T/.exec(value);
  return date ? date[1]! : value;
}

function empty(): string {
  return '<p class="empty">无</p>';
}

function text(value: string | null | undefined): string {
  if (value == null) return "";
  return escapeHtml(value);
}

export type ConsoleRole = "collect" | "research";

type PageNav = "home" | "opportunities" | "searches" | "research" | "settings";

function pageOptions(nav: PageNav): { local?: string } {
  return nav === "searches" || nav === "research" || nav === "settings" ? { local: "本机" } : {};
}

function workForm(token: string, step: string, inner: string, inline = false, action = "/research"): string {
  return [
    `<form class="work${inline ? " row-form" : ""}" method="post" action="${action}">`,
    `<input type="hidden" name="token" value="${escapeHtml(token)}">`,
    `<input type="hidden" name="step" value="${escapeHtml(step)}">`,
    inner,
    "</form>",
  ].join("\n");
}

function tabset(
  name: string,
  panels: readonly { label: string; count?: number; body: string }[],
  selected = 0,
  side = false
): string {
  const current = selected >= 0 && selected < panels.length ? selected : 0;
  const inputs = panels
    .map(
      (_, index) =>
        `<input type="radio" name="${escapeHtml(name)}" id="${escapeHtml(name)}-${index}"${index === current ? " checked" : ""}>`
    )
    .join("");
  const labels = panels
    .map((panel, index) => {
      const count = panel.count == null ? "" : `<span class="tab-count">${panel.count}</span>`;
      return `<label for="${escapeHtml(name)}-${index}">${escapeHtml(panel.label)}${count}</label>`;
    })
    .join("");
  const bar = side ? `<aside class="sidemenu">${labels}</aside>` : `<div class="tabbar">${labels}</div>`;
  const bodies = panels.map((panel) => `<div class="panel">${panel.body}</div>`).join("\n");
  return `<div class="tabs${side ? " side" : ""}">\n${inputs}\n${bar}\n${bodies}\n</div>`;
}

function analyzeSection(
  token: string,
  ai: ResearchAiReady | { ok: false; message: string },
  view: AiResearchView | null,
  openResults: boolean
): string {
  if (!ai.ok) return `<p>${escapeHtml(ai.message)}</p>`;
  const where = ai.local ? "本机接口" : ai.baseUrl;
  const queue = [
    `<p>送给 ${escapeHtml(where)} 的是规则状态为待确认的评论，模型 ${escapeHtml(ai.model)}。被采用的评论和还不能归类的评论都在内。作者正文留在规则结果里。</p>`,
    "<p>开始分析按条数从列表前面取，默认 20 条，最多 100 条。页面会等到这一批结束再返回。</p>",
    renderAiQueue(view),
    workForm(
      token,
      "analyze",
      [
        '<label>条数 <input name="limit" inputmode="numeric" value="20"></label>',
        '<p class="actions"><button type="submit" name="run" value="yes">开始分析</button></p>',
      ].join("\n")
    ),
  ].join("\n");
  const results = renderAiResults(view);
  if (!results) return queue;
  return tabset(
    "analyze",
    [
      { label: "待发送", count: view?.pending.length ?? 0, body: queue },
      { label: "分析结果", count: view?.results.length ?? 0, body: results },
    ],
    openResults ? 1 : 0
  );
}

function renderAiQueue(view: AiResearchView | null): string {
  const pending = view?.pending ?? [];
  if (pending.length === 0) {
    const done = view?.results.length ?? 0;
    if (done > 0) return `<p>可以发送 0 条。已经分析过 ${done} 条，分类在下面。</p>`;
    return "<p>可以发送 0 条。先运行规则。规则标成待确认的评论会出现在这里。</p>";
  }
  const rows = pending
    .map(
      (item) =>
        `<tr><td>评论</td><td class="wrap">「${escapeHtml(clipText(item.text, 80))}」</td><td>${sourceAnchor(item.href, item.sourceLabel)}</td></tr>`
    )
    .join("");
  const cap = pending.length >= 100 ? "<p>这里先列出 100 条。</p>" : "";
  const already = view && view.skipped > 0 ? `<p>另有 ${view.skipped} 条已经用当前模型和提示词分析过。</p>` : "";
  return [
    `<p>可以发送 ${pending.length} 条。</p>`,
    cap,
    reportTable("<thead><tr><th>角色</th><th>原文</th><th>来源</th></tr></thead>", rows),
    already,
  ].join("\n");
}

function renderAiResults(view: AiResearchView | null): string {
  const results = view?.results ?? [];
  if (results.length === 0) return "";
  const aside = results.filter((item) => item.status === "not_a_demand");
  const waiting = results.filter((item) => item.status === "unconfirmed");
  const confirmed = results.filter((item) => item.status === "confirmed");
  const other = results.filter(
    (item) => item.status !== "not_a_demand" && item.status !== "unconfirmed" && item.status !== "confirmed"
  );
  return [
    "<h3>分析结果</h3>",
    `<p>共 ${results.length} 条。不是需求不会进入收成需求。待确认里写出了问题句的，会进入收成需求。</p>`,
    resultGroup("不是需求", aside),
    resultGroup("待确认", waiting),
    confirmed.length === 0 ? "" : resultGroup("已确认", confirmed),
    other.length === 0 ? "" : resultGroup("其他", other),
  ].join("\n");
}

function resultGroup(title: string, items: AiResearchView["results"]): string {
  if (items.length === 0) return `<p>${escapeHtml(title)} 0 条。</p>`;
  const rows = items
    .map((item) => {
      const quote = clipText(item.quote || item.problem || "", 80);
      const problem = item.problem && item.quote ? clipText(item.problem, 40) : "";
      return `<tr>
        <td>抽取 ${item.id}</td>
        <td class="wrap">${quote ? `「${escapeHtml(quote)}」` : ""}</td>
        <td class="wrap">${problem ? escapeHtml(problem) : ""}</td>
        <td>${sourceAnchor(item.href, item.sourceLabel)}</td>
      </tr>`;
    })
    .join("");
  return [
    `<p>${escapeHtml(title)} ${items.length} 条。</p>`,
    reportTable("<thead><tr><th>抽取</th><th>原文</th><th>问题</th><th>来源</th></tr></thead>", rows),
  ].join("\n");
}

function demandProfile(detail: DemandDetail): string {
  const rows = [
    ["问题", detail.problem],
    ["目标用户", detail.targetUser],
    ["使用场景", detail.scenario],
    ["期望结果", detail.desiredOutcome],
    ["当前解决方式", detail.currentSolution],
    ["现有方案缺口", detail.solutionGap],
    ["最近研究", detail.lastResearchedAt],
  ];
  const body = rows
    .map(
      ([label, value]) =>
        `<tr><td>${escapeHtml(label ?? "")}</td><td class="wrap">${value ? text(value) : "空"}</td></tr>`
    )
    .join("");
  return reportTable("<thead><tr><th>字段</th><th>内容</th></tr></thead>", body);
}

function demandSection(
  token: string,
  board: DemandBoard,
  candidates: readonly CandidateCard[],
  suggestions: readonly MergeSuggestionCard[],
  openDemands: readonly OpenDemandCard[]
): string {
  const intro =
    "<p>系统只形成待审核候选。开放需求要人工确认后才建立，一条证据就可以建立。模型抽取不会自动写成需求。</p>";
  const pending = candidates.filter((item) => item.reviewStatus === "pending" || item.reviewStatus === "deferred");
  const queue = candidateQueue(token, pending, openDemands);
  const merges = mergePanel(token, suggestions, pending);
  const pool = demandPool(token, openDemands);
  const singles =
    board.singles.length === 0
      ? ""
      : [
          `<p>另有 ${board.singles.length} 条抽取写了问题句，句子各不相同。它们可以各自成为候选，不必凑成一对。</p>`,
          singleTable(board.singles),
        ].join("\n");
  const groups =
    board.groups.length === 0
      ? ""
      : `<p>下面 ${board.groups.length} 组问题句相同，只是提示，仍然要人工确认。</p>\n${board.groups.map((group) => linkForm(token, group)).join("\n")}`;
  return [
    intro,
    tabset("harvest", [
      { label: "待处理线索", count: pending.length, body: [queue, singles, groups].filter(Boolean).join("\n") },
      { label: "归并建议", count: suggestions.filter((item) => item.status === "pending").length, body: merges },
      { label: "开放需求", count: openDemands.length, body: pool },
    ]),
  ].join("\n");
}

const ROLE_LABELS: Record<CandidateCard["evidenceRole"], string> = {
  author_voice: "作者正文",
  commenter: "评论者表达",
  reply: "评论回复",
};

const STRENGTH_LABELS: Record<string, string> = {
  clear: "明确信号",
  possible: "可能信号",
  weak: "弱信号",
  none: "无信号",
};

const EXPRESSION_LABELS: Record<string, string> = {
  unclassified: "尚未区分",
  genuine_problem: "真实问题",
  experience_share: "经验分享",
  marketing: "营销文案",
  promotion: "产品宣传",
};

function candidateQueue(token: string, candidates: readonly CandidateCard[], openDemands: readonly OpenDemandCard[]): string {
  const pending = candidates.filter((item) => item.reviewStatus === "pending");
  const deferred = candidates.filter((item) => item.reviewStatus === "deferred");
  const weak = pending.filter((item) => item.strength === "weak");
  const byRole = (role: CandidateCard["evidenceRole"]) => pending.filter((item) => item.evidenceRole === role);
  return tabset("roles", [
    {
      label: "按角色",
      count: pending.length,
      body: [
        roleBlock(token, "评论者表达", byRole("commenter"), openDemands, ""),
        roleBlock(token, "评论回复", byRole("reply"), openDemands, ""),
        roleBlock(
          token,
          "作者正文",
          byRole("author_voice"),
          openDemands,
          "作者正文里的关键词只说明规则打中了说法。请区分真实问题、经验分享、营销文案和产品宣传，不要把作者身份或关键词直接当成真实需求。"
        ),
        deferred.length === 0 ? "" : `<h3>暂缓 ${deferred.length} 条</h3>\n${deferred.map((item) => candidateCard(token, item, openDemands)).join("\n")}`,
      ].join("\n"),
    },
    { label: "弱信号", count: weak.length, body: weak.length === 0 ? "<p>没有弱信号候选。</p>" : weak.map((item) => candidateCard(token, item, openDemands)).join("\n") },
  ]);
}

function roleBlock(
  token: string,
  title: string,
  items: readonly CandidateCard[],
  openDemands: readonly OpenDemandCard[],
  note: string
): string {
  return [
    `<h3>${escapeHtml(title)} ${items.length} 条</h3>`,
    note ? `<p>${escapeHtml(note)}</p>` : "",
    items.length === 0 ? "<p>这一类还没有待处理候选。</p>" : items.map((item) => candidateCard(token, item, openDemands)).join("\n"),
  ].join("\n");
}

function candidateCard(token: string, item: CandidateCard, openDemands: readonly OpenDemandCard[]): string {
  const ruleSignals = item.signals.filter((signal) => signal.origin === "rule").map((signal) => signalLabel(signal.kind, signal.detail));
  const judgments = item.judgments
    .map((judgment) => `${judgment.origin === "rule" ? "规则" : judgment.origin === "ai" ? "模型" : "人工"} ${judgmentLabel(judgment.status)}${judgment.problem ? `：${clipText(judgment.problem, 40)}` : ""}`)
    .join("；");
  const problemValue = item.problem ?? "";
  const titleValue = clipText(problemValue || item.aiProblem || item.sourceText, 40);
  const actions =
    item.reviewStatus === "promoted"
      ? ""
      : [
          '<div class="stack-actions">',
          workForm(
            token,
            "promote",
            [
              `<input type="hidden" name="candidate" value="${item.id}">`,
              `<label>标题 <input name="title" required value="${escapeHtml(titleValue)}"></label>`,
              `<label>问题 <input name="problem" required value="${escapeHtml(problemValue)}"></label>`,
              '<button type="submit">建成需求</button>',
            ].join("\n"),
            true
          ),
          `<details><summary>修改结构化需求</summary>${workForm(
            token,
            "edit-candidate",
            [
              `<input type="hidden" name="candidate" value="${item.id}">`,
              `<label>问题 <input name="problem" value="${escapeHtml(item.problem ?? "")}"></label>`,
              `<label>目标用户 <input name="target_user" value="${escapeHtml(item.targetUser ?? "")}"></label>`,
              `<label>场景 <input name="scenario" value="${escapeHtml(item.scenario ?? "")}"></label>`,
              `<label>期望结果 <input name="desired_outcome" value="${escapeHtml(item.desiredOutcome ?? "")}"></label>`,
              `<label>当前解决方式 <input name="current_solution" value="${escapeHtml(item.currentSolution ?? "")}"></label>`,
              `<label>方案缺口 <input name="solution_gap" value="${escapeHtml(item.solutionGap ?? "")}"></label>`,
              '<button type="submit">保存修改</button>',
            ].join("\n")
          )}</details>`,
          openDemands.length === 0
            ? ""
            : workForm(
                token,
                "link-candidate",
                [
                  `<input type="hidden" name="candidate" value="${item.id}">`,
                  `<label>并入已有需求 <select name="demand">${openDemands.map((demand) => `<option value="${demand.id}">${escapeHtml(clipText(demand.title, 40))}</option>`).join("")}</select></label>`,
                  '<button type="submit">关联</button>',
                ].join("\n"),
                true
              ),
          item.evidenceRole === "author_voice"
            ? workForm(
                token,
                "author-expression",
                [
                  `<input type="hidden" name="candidate" value="${item.id}">`,
                  `<label>作者表达 <select name="expression">${Object.entries(EXPRESSION_LABELS)
                    .map(([value, label]) => `<option value="${value}"${item.authorExpression === value ? " selected" : ""}>${label}</option>`)
                    .join("")}</select></label>`,
                  '<button type="submit">记下表达类型</button>',
                ].join("\n"),
                true
              )
            : "",
          `<div class="actions">${workForm(token, "defer-candidate", `<input type="hidden" name="candidate" value="${item.id}"><button type="submit">暂缓</button>`, true)}${workForm(
            token,
            "exclude-candidate",
            `<input type="hidden" name="candidate" value="${item.id}"><button class="danger" type="submit">确认排除</button>`,
            true
          )}</div>`,
          "</div>",
        ].join("\n");
  return [
    '<article class="row-card stack">',
    "<div>",
    `<p>${escapeHtml(ROLE_LABELS[item.evidenceRole])} · ${escapeHtml(STRENGTH_LABELS[item.strength] ?? item.strength)} · ${escapeHtml(reviewLabel(item.reviewStatus))}</p>`,
    `<p class="wrap">「${escapeHtml(clipText(item.sourceText, 120))}」${sourceLink(item.href, item.sourceLabel)}</p>`,
    `<p class="meta">规则判断 ${escapeHtml(judgmentLabel(item.ruleJudgment ?? "none"))}${ruleSignals.length > 0 ? ` · 信号 ${escapeHtml(ruleSignals.join("、"))}` : ""}</p>`,
    `<p class="meta">模型判断 ${escapeHtml(judgmentLabel(item.aiDemandJudgment ?? "none"))}${item.aiProblem ? ` · 模型问题句「${escapeHtml(clipText(item.aiProblem, 80))}」` : ""}</p>`,
    judgments ? `<p class="meta">抽取记录 ${escapeHtml(judgments)}</p>` : "",
    item.problem ? `<p>结构化问题 ${escapeHtml(clipText(item.problem, 80))}</p>` : "<p class=\"meta\">结构化问题还空着。模型判成不是需求时，问题句只展示，不写入结构化问题。</p>",
    item.evidenceRole === "author_voice" ? `<p class="meta">作者表达 ${escapeHtml(EXPRESSION_LABELS[item.authorExpression ?? "unclassified"] ?? "尚未区分")}</p>` : "",
    "</div>",
    actions,
    "</article>",
  ].join("\n");
}

function mergePanel(token: string, suggestions: readonly MergeSuggestionCard[], candidates: readonly CandidateCard[]): string {
  const pending = suggestions.filter((item) => item.status === "pending" || item.status === "deferred");
  const checklist = candidates.filter((item) => item.reviewStatus === "pending");
  const manual =
    checklist.length < 2
      ? "<p>至少两条待处理候选之后，可以人工合并不同表达。</p>"
      : workForm(
          token,
          "merge-candidates",
          [
            checklist
              .map(
                (item) =>
                  `<label><input type="checkbox" name="candidate" value="${item.id}"> ${escapeHtml(ROLE_LABELS[item.evidenceRole])} ${escapeHtml(clipText(item.problem || item.aiProblem || item.sourceText, 36))}</label>`
              )
              .join("\n"),
            '<label>标题 <input name="title" required></label>',
            '<label>共同问题 <input name="problem" required></label>',
            '<button type="submit">人工合并</button>',
          ].join("\n")
        );
  const listed =
    pending.length === 0
      ? "<p>还没有模型归并建议。建议只供查看，确认之后才会关联证据。</p>"
      : pending.map((item) => suggestionCard(token, item)).join("\n");
  return [listed, "<h3>人工合并</h3>", manual].join("\n");
}

function suggestionCard(token: string, item: MergeSuggestionCard): string {
  const heading = item.recommendation === "separate" ? "建议保持独立" : "建议归并";
  const fields = [
    ["共同问题", item.statement],
    ["目标用户", item.targetUser],
    ["使用场景", item.scenario],
    ["期望结果", item.desiredOutcome],
    ["相似之处", item.similarities],
    ["不一致之处", item.disagreements],
    ["归并理由", item.reason],
    ["不归并理由", item.notMergeReason],
  ];
  const body = fields
    .filter(([, value]) => value)
    .map(([label, value]) => `<p class="meta">${escapeHtml(label ?? "")} ${escapeHtml(value ?? "")}</p>`)
    .join("");
  const quotes = item.quotes.map((quote) => `<p class="wrap">「${escapeHtml(clipText(quote, 80))}」</p>`).join("");
  const accept =
    item.recommendation === "separate"
      ? workForm(
          token,
          "suggestion",
          `<input type="hidden" name="suggestion" value="${item.id}"><input type="hidden" name="decision" value="accept"><button type="submit">确认保持独立</button>`,
          true
        )
      : workForm(
          token,
          "suggestion",
          [
            `<input type="hidden" name="suggestion" value="${item.id}">`,
            '<input type="hidden" name="decision" value="accept">',
            `<label>标题 <input name="title" required value="${escapeHtml(clipText(item.statement ?? "", 40))}"></label>`,
            `<label>问题 <input name="problem" required value="${escapeHtml(item.statement ?? "")}"></label>`,
            '<button type="submit">确认归并</button>',
          ].join("\n"),
          true
        );
  return [
    '<article class="row-card stack">',
    "<div>",
    `<p>${heading}${item.confidence ? ` · 置信 ${escapeHtml(item.confidence)}` : ""} · 抽取 ${item.extractionIds.join("、")}</p>`,
    quotes,
    body,
    "</div>",
    `<div class="stack-actions">${accept}<div class="actions">${workForm(token, "suggestion", `<input type="hidden" name="suggestion" value="${item.id}"><input type="hidden" name="decision" value="reject"><button class="danger" type="submit">拒绝</button>`, true)}${workForm(token, "suggestion", `<input type="hidden" name="suggestion" value="${item.id}"><input type="hidden" name="decision" value="defer"><button type="submit">暂不处理</button>`, true)}</div></div>`,
    "</article>",
  ].join("\n");
}

function demandPool(token: string, demands: readonly OpenDemandCard[]): string {
  if (demands.length === 0) return "<p>还没有开放需求。候选要人工确认后才会出现在这里。</p>";
  return demands
    .map((demand) => {
      const options = ["pending", "researching", "pending_validation", "validated", "rejected"]
        .map((status) => `<option value="${status}"${demand.researchStatus === status ? " selected" : ""}>${escapeHtml(labelStatus(status))}</option>`)
        .join("");
      return [
        '<article class="row-card">',
        "<div>",
        `<p><a href="/demands/${demand.id}">${escapeHtml(demand.title)}</a></p>`,
        `<p class="meta">${escapeHtml(labelStatus(demand.researchStatus))} · 证据 ${demand.evidenceCount} · 来源 ${demand.sourceCount}${demand.lastResearchedAt ? ` · 最近研究 ${escapeHtml(demand.lastResearchedAt)}` : " · 尚未研究"}</p>`,
        `<p>${demand.problem ? escapeHtml(clipText(demand.problem, 120)) : "问题描述还空着。"}</p>`,
        `<p class="meta">用户 ${escapeHtml(demand.targetUser || "空")} · 场景 ${escapeHtml(demand.scenario || "空")}</p>`,
        `<p class="meta">当前做法 ${escapeHtml(demand.currentSolution || "空")} · 缺口 ${escapeHtml(demand.solutionGap || "空")}</p>`,
        "</div>",
        workForm(
          token,
          "research-status",
          `<input type="hidden" name="demand" value="${demand.id}"><label>研究状态 <select name="research_status">${options}</select></label><button type="submit">更新</button>`,
          true
        ),
        "</article>",
      ].join("\n");
    })
    .join("\n");
}

function signalLabel(kind: string, detail: string | null): string {
  if (kind === "purchase_intent" && detail === "inquiry") return "询价";
  if (kind === "purchase_intent") return "想买";
  return PASS_LABELS[kind] ?? kind;
}

function judgmentLabel(status: string): string {
  if (status === "not_a_demand") return "不是需求";
  if (status === "unconfirmed") return "待确认";
  if (status === "confirmed") return "已确认";
  if (status === "rejected") return "已排除";
  if (status === "none") return "没有判断";
  return status;
}

function reviewLabel(status: string): string {
  if (status === "pending") return "待审核";
  if (status === "deferred") return "暂缓";
  if (status === "rejected") return "已人工排除";
  if (status === "promoted") return "已建成";
  return status;
}

function singleTable(items: readonly ClusterCandidate[]): string {
  const body = items
    .map((item) => {
      const quote = item.quote ? `「${escapeHtml(clipText(item.quote, 60))}」` : "";
      return `<tr>
        <td>抽取 ${item.id}</td>
        <td class="wrap">${escapeHtml(clipText(item.problem, 60))}</td>
        <td class="wrap">${quote}</td>
        <td>${sourceAnchor(item.href, item.sourceLabel)}</td>
      </tr>`;
    })
    .join("");
  return reportTable("<thead><tr><th>抽取</th><th>问题</th><th>引用</th><th>来源</th></tr></thead>", body);
}

function sourceAnchor(href: string | undefined, label?: string | null): string {
  if (!href) return "";
  const title = label?.trim();
  const name = title ? clipText(title, 36) : "笔记";
  return `<a href="${escapeHtml(href)}">${escapeHtml(name)}</a>`;
}

function sourceLink(href: string | undefined, label?: string | null): string {
  const anchor = sourceAnchor(href, label);
  return anchor ? ` · ${anchor}` : "";
}

function opportunitySection(
  token: string,
  demands: readonly DemandStat[],
  opportunities: readonly OpportunitySummary[]
): string {
  const intro = "<p>从一条开放需求建立机会。真实程度和付费意愿会带上客观初稿，其余维度留空。</p>";
  const ready =
    demands.length === 0
      ? "<p>还没有开放需求。上面把抽取收成需求之后，才会出现在这里。</p>"
      : demands
          .filter((demand) => demand.researchStatus !== "rejected")
          .map((demand) => opportunityForm(token, demand))
          .join("\n") || "<p>开放需求都已标成不值得继续研究。</p>";
  const existing =
    opportunities.length === 0
      ? ""
      : [
          "<p>已经建立的机会：</p>",
          reportTable(
            "<thead><tr><th>机会</th><th>状态</th></tr></thead>",
            opportunities
              .map(
                (item) =>
                  `<tr><td><a href="/opportunities/${item.id}">${escapeHtml(item.title)}</a></td><td>${escapeHtml(labelStatus(item.status))}</td></tr>`
              )
              .join("")
          ),
        ].join("\n");
  return [intro, ready, existing].join("\n");
}

function clipText(value: string, max: number): string {
  const flat = value.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

function linkForm(token: string, group: IdenticalProblemGroup): string {
  const ids = group.extractionIds
    .map((id) => `<input type="hidden" name="extraction" value="${id}">`)
    .join("\n");
  return [
    '<article class="row-card">',
    `<div><p>${escapeHtml(group.problem)}</p><p class="meta">抽取 ${group.extractionIds.join("、")}${sourceLinks(group.sourceHrefs)}</p></div>`,
    workForm(
      token,
      "link",
      [
        ids,
        `<label>标题 <input name="title" required value="${escapeHtml(group.problem)}"></label>`,
        '<label>陈述 <input name="statement"></label>',
        '<label>领域 <input name="domain"></label>',
        '<button type="submit">建成需求</button>',
      ].join("\n"),
      true
    ),
    "</article>",
  ].join("\n");
}

function opportunityForm(token: string, demand: DemandStat): string {
  return [
    '<article class="row-card">',
    `<div><p><a href="/demands/${demand.demandId}">${escapeHtml(demand.title)}</a></p><p class="meta">评论证据 ${demand.commentEvidence}</p></div>`,
    workForm(
      token,
      "opportunity",
      [
        `<input type="hidden" name="demand" value="${demand.demandId}">`,
        `<label>机会标题 <input name="title" required value="${escapeHtml(demand.title)}"></label>`,
        '<label>备注 <input name="summary"></label>',
        '<button type="submit">建立机会</button>',
      ].join("\n"),
      true
    ),
    "</article>",
  ].join("\n");
}

function layout(
  title: string,
  nav: PageNav,
  body: string,
  options: { refresh?: boolean; local?: string; role?: ConsoleRole } = {}
): string {
  const role = options.role ?? "research";
  const local = options.local ?? "本机只读";
  const refresh = options.refresh ? '<meta http-equiv="refresh" content="3">' : "";
  const brand = role === "collect" ? "采集" : "需求研究";
  const links =
    role === "collect"
      ? [
          ["/", "搜索", nav === "home" || nav === "searches"],
          ["/settings", "设置", nav === "settings"],
        ]
      : [
          ["/", "总览", nav === "home"],
          ["/research", "整理", nav === "research"],
          ["/opportunities", "机会", nav === "opportunities"],
          ["/settings", "设置", nav === "settings"],
        ];
  const navHtml = links
    .map(([href, label, current]) => `<a href="${href}" ${current ? 'aria-current="page"' : ""}>${label}</a>`)
    .join("\n    ");
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
${refresh}
<title>${escapeHtml(title)} · ${brand}</title>
<style>${CSS}</style>
</head>
<body>
<header class="top">
  <a class="brand" href="/">${brand}</a>
  <nav>
    ${navHtml}
  </nav>
  <span class="local">${escapeHtml(local)}</span>
</header>
<main>${body}</main>
</body>
</html>`;
}

const BATCH_STATUS_LABELS: Record<string, string> = {
  running: "进行中",
  succeeded: "完成",
  partial: "部分完成",
  failed: "失败",
  stopped: "已停止",
};

const SEARCH_KIND_LABELS: Record<string, string> = {
  keyword_search: "关键词",
  topic_name: "话题名",
  note: "笔记",
  author: "作者",
};

const OPERATION_LABELS: Record<string, string> = {
  search: "搜索",
  read_note: "读笔记",
  list_comments: "评论",
  user_info: "作者资料",
  user_notes: "作者笔记",
};

const EVENT_STATUS_LABELS: Record<string, string> = {
  ok: "成功",
  empty: "空",
  error: "错误",
  captcha: "验证码",
  rate_limited: "访问受限",
  skipped: "跳过",
};

function searchTable(items: readonly SearchBatchSummary[]): string {
  const rows = items
    .map(
      (item) => `<tr>
        <td><a href="/searches/${item.id}">${shown(item.target)}</a></td>
        <td>${escapeHtml(searchKindLabel(item.kind))}</td>
        <td>${statusTag(item.status, batchStatusLabel(item.status))}</td>
        <td>${escapeHtml(clock(item.startedAt))}</td>
        <td>${item.noteCount}</td>
        <td>${item.stopReason ? shown(item.stopReason) : ""}</td>
      </tr>`
    )
    .join("\n");
  return reportTable(
    "<thead><tr><th>目标</th><th>种类</th><th>状态</th><th>开始</th><th>笔记数</th><th>停止原因</th></tr></thead>",
    rows
  );
}

function eventTable(events: readonly SearchEventRow[]): string {
  const rows = events
    .map(
      (event) => `<tr>
        <td>${escapeHtml(clock(event.collectedAt))}</td>
        <td>${escapeHtml(labelOf(OPERATION_LABELS, event.operation))}</td>
        <td>${statusTag(event.status, labelOf(EVENT_STATUS_LABELS, event.status))}</td>
        <td>${shown(event.requestKey)}</td>
        <td>${shown(event.errorMessage)}</td>
      </tr>`
    )
    .join("\n");
  return reportTable(
    "<thead><tr><th>时间</th><th>操作</th><th>结果</th><th>对象</th><th>说明</th></tr></thead>",
    rows
  );
}

function searchEventsBlock(batch: SearchBatchDetail): string {
  return ["<h2>事件</h2>", batch.events.length === 0 ? empty() : eventTable(batch.events)].join("\n");
}

function searchFactTable(batch: SearchBatchDetail, pages: string, comments: string): string {
  return reportTable(
    "<thead><tr><th>状态</th><th>种类</th><th>开始</th><th>页数</th><th>最多笔记</th><th>间隔</th><th>评论</th><th>入库</th></tr></thead>",
    `<tr>
      <td>${statusTag(batch.status, batchStatusLabel(batch.status))}</td>
      <td>${escapeHtml(searchKindLabel(batch.kind))}</td>
      <td>${escapeHtml(clock(batch.startedAt))}</td>
      <td>${escapeHtml(pages)}</td>
      <td>最多 ${batch.maxNotes} 篇</td>
      <td>间隔 ${batch.paceMs} 毫秒</td>
      <td>${escapeHtml(comments)}</td>
      <td>入库 ${batch.noteCount} 篇</td>
    </tr>`
  );
}

function searchNotes(notes: readonly SearchNoteRow[]): string {
  const body = notes
    .map((note) => {
      const link = publicWebUrl(note.webUrl);
      const heading = displayTitle(note.title, note.body);
      const title = heading ? shown(heading) : escapeHtml(note.noteId);
      return `<tr id="${escapeHtml(searchResultAnchor(note.noteId))}">
        <td class="wrap"><a href="/notes/${escapeHtml(note.noteId)}">${title}</a></td>
        <td>${note.author ? shown(note.author) : "作者未知"}</td>
        <td class="heat">${escapeHtml(heatText(note.liked))}</td>
        <td class="heat">${escapeHtml(heatText(note.collected))}</td>
        <td class="heat">${escapeHtml(heatText(note.commentCount))}</td>
        <td class="heat">${escapeHtml(heatText(note.shares))}</td>
        <td>${link ? `<a href="${escapeHtml(link)}">打开笔记页面</a>` : "没有网页链接"}</td>
      </tr>`;
    })
    .join("");
  return reportTable(
    "<thead><tr><th>笔记</th><th>作者</th><th class=\"heat\">点赞</th><th class=\"heat\">收藏</th><th class=\"heat\">评论</th><th class=\"heat\">分享</th><th>页面</th></tr></thead>",
    body
  );
}

function sourceLinks(hrefs: ReadonlyArray<{ href: string; label?: string }> | undefined): string {
  if (!hrefs || hrefs.length === 0) return "";
  return hrefs.map((item) => sourceLink(item.href, item.label)).join("");
}

function batchStatusLabel(status: string): string {
  return labelOf(BATCH_STATUS_LABELS, status);
}

function searchKindLabel(kind: string | null): string {
  if (!kind) return "未记录";
  return labelOf(SEARCH_KIND_LABELS, kind);
}

function labelOf(labels: Record<string, string>, value: string): string {
  return labels[value] ?? value;
}

function displayTitle(title: string | null | undefined, body: string | null | undefined): string {
  return leadingLine(title) || leadingLine(body);
}

function shown(value: string | null | undefined): string {
  return escapeHtml(scrubUrls(value));
}

function clock(value: string): string {
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})/.exec(value);
  return match ? `${match[1]} ${match[2]}` : value;
}

const CSS = `
:root {
  --primary: #1677ff;
  --primary-hover: #4096ff;
  --primary-active: #0958d9;
  --primary-bg: #e6f4ff;
  --primary-border: #91caff;
  --success: #52c41a;
  --success-bg: #f6ffed;
  --success-border: #b7eb8f;
  --success-text: #389e0d;
  --warning-bg: #fffbe6;
  --warning-border: #ffe58f;
  --warning-text: #d48806;
  --error-bg: #fff2f0;
  --error-border: #ffccc7;
  --error-text: #cf1322;
  --text: rgba(0, 0, 0, 0.88);
  --text-secondary: rgba(0, 0, 0, 0.65);
  --text-tertiary: rgba(0, 0, 0, 0.45);
  --border: #d9d9d9;
  --split: #f0f0f0;
  --fill: #fafafa;
  --layout: #f5f5f5;
  --container: #ffffff;
  --signal: #135200;
  --signal-bg: #f6ffed;
  --heat: #ad4e00;
  --heat-bg: #fff7e6;
  --shadow: 0 1px 2px 0 rgba(0, 0, 0, 0.03), 0 1px 6px -1px rgba(0, 0, 0, 0.02), 0 2px 4px 0 rgba(0, 0, 0, 0.02);
  --font: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, "Noto Sans", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
  --mono: "SFMono-Regular", Consolas, "Liberation Mono", Menlo, Courier, monospace;
}
* { box-sizing: border-box; }
html { scroll-padding-top: 96px; }
body {
  margin: 0;
  color: var(--text);
  background: var(--layout);
  font: 14px/1.5715 var(--font);
}
a { color: var(--primary); text-decoration: none; }
a:hover { color: var(--primary-hover); }
::selection { background: #bae0ff; }
.top {
  display: flex;
  align-items: stretch;
  height: 64px;
  padding: 0 24px;
  background: var(--container);
  box-shadow: 0 1px 4px rgba(0, 21, 41, 0.08);
  position: sticky;
  top: 0;
  z-index: 10;
}
.brand {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  align-self: center;
  margin-right: 8px;
  color: var(--text);
  font-size: 16px;
  font-weight: 600;
  text-decoration: none;
}
.brand:hover { color: var(--text); }
.brand::before {
  content: "";
  width: 28px;
  height: 28px;
  border-radius: 6px;
  background: var(--primary);
}
nav { display: flex; align-items: stretch; }
nav a {
  display: flex;
  align-items: center;
  position: relative;
  padding: 0 16px;
  color: var(--text);
  text-decoration: none;
}
nav a:hover { color: var(--primary); }
nav a[aria-current="page"] { color: var(--primary); }
nav a[aria-current="page"]::after {
  content: "";
  position: absolute;
  left: 16px;
  right: 16px;
  bottom: 0;
  height: 2px;
  background: var(--primary);
}
.local {
  align-self: center;
  margin-left: auto;
  padding: 0 8px;
  border: 1px solid var(--success-border);
  border-radius: 4px;
  background: var(--success-bg);
  color: var(--success-text);
  font-size: 12px;
  line-height: 20px;
}
main {
  max-width: 1440px;
  margin: 16px auto 32px;
  padding: 20px 24px;
  background: var(--container);
  border-radius: 8px;
  box-shadow: var(--shadow);
}
h1 { margin: 0 0 8px; font-size: 20px; font-weight: 600; line-height: 1.4; }
h2 {
  margin: 24px 0 16px;
  padding-bottom: 12px;
  border-bottom: 1px solid var(--split);
  font-size: 16px;
  font-weight: 600;
  line-height: 1.5;
}
h3 { margin: 0; font-size: 16px; font-weight: 600; }
p { margin: 0 0 12px; }
.lead, .meta, .empty { color: var(--text-secondary); }
.empty { color: var(--text-tertiary); }
.kicker { margin: 0 0 4px; color: var(--primary); font-size: 12px; line-height: 20px; }
.stats { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 12px; margin: 16px 0; }
.stat, .card, .opp, .dimension {
  background: var(--container);
  border: 1px solid var(--split);
  border-radius: 8px;
  box-shadow: var(--shadow);
}
.stat { padding: 16px 20px; }
.stat span, .scores span { display: block; color: var(--text-secondary); font-size: 14px; line-height: 1.5; }
.stat strong { display: block; margin-top: 4px; color: var(--text); font-size: 24px; font-weight: 600; line-height: 1.2; font-variant-numeric: tabular-nums; }
.stat.signal { background: var(--signal-bg); border-color: var(--success-border); }
.stat.heat { background: var(--heat-bg); border-color: var(--warning-border); }
.table-wrap { overflow-x: auto; border: 1px solid var(--split); border-radius: 8px; background: var(--container); }
table.report { width: 100%; border-collapse: collapse; font-size: 14px; line-height: 1.5715; }
table.report th, table.report td { padding: 12px 16px; border-bottom: 1px solid var(--split); text-align: left; vertical-align: middle; white-space: nowrap; }
table.report th { background: var(--fill); font-weight: 600; color: var(--text); }
table.report tbody th { background: transparent; font-weight: 400; }
table.report tbody tr:last-child th, table.report tbody tr:last-child td { border-bottom: 0; }
table.report tbody tr:hover td, table.report tbody tr:hover th { background: var(--fill); }
table.report tr[id], table.report tr.hit-pair { scroll-margin-top: 96px; }
table.report tr:target td { background: var(--primary-bg); }
table.report tr.hit-pair-0 { --pair: #d48806; }
table.report tr.hit-pair-1 { --pair: #1677ff; }
table.report tr.hit-pair-2 { --pair: #389e0d; }
table.report tr.hit-pair-3 { --pair: #c41d7f; }
table.report tr.hit-pair td { background: color-mix(in srgb, var(--pair) 14%, #fff); }
table.report tr.hit-pair:hover td,
table.report tr.hit-pair:target td { background: color-mix(in srgb, var(--pair) 24%, #fff); }
table.report tr.hit-pair td.idx { box-shadow: inset 4px 0 0 var(--pair); }
.pair-where { display: block; margin-bottom: 4px; color: var(--text); font-size: 12px; line-height: 1.5; white-space: normal; }
table.report th.signal, table.report td.signal { background: var(--signal-bg); color: var(--signal); }
table.report th.heat, table.report td.heat { background: var(--heat-bg); color: var(--heat); }
table.report tbody tr:hover td.signal { background: var(--signal-bg); }
table.report tbody tr:hover td.heat { background: var(--heat-bg); }
.note-title { display: block; font-weight: 400; color: var(--text-tertiary); white-space: normal; }
.cards, .plain, .evidence, .scores { list-style: none; padding: 0; margin: 0; }
.cards { display: grid; grid-template-columns: repeat(auto-fill, minmax(240px, 1fr)); gap: 16px; }
.card { display: flex; flex-direction: column; gap: 6px; padding: 16px; color: inherit; text-decoration: none; transition: border-color 0.2s, box-shadow 0.2s; scroll-margin-top: 80px; }
.card:target { border-color: var(--primary); background: var(--primary-bg); }
a.card:hover { border-color: var(--primary); color: inherit; text-decoration: none; box-shadow: 0 1px 2px -2px rgba(0, 0, 0, 0.16), 0 3px 6px 0 rgba(0, 0, 0, 0.12), 0 5px 12px 4px rgba(0, 0, 0, 0.09); }
.card.static .meta { word-break: keep-all; }
.card strong { font-size: 16px; font-weight: 600; }
.plain li { padding: 8px 0; border-bottom: 1px solid var(--split); }
.plain li:last-child { border-bottom: 0; }
.evidence li { margin: 0 0 16px; }
blockquote {
  margin: 0 0 8px;
  padding: 12px 16px;
  background: var(--fill);
  border-left: 4px solid var(--primary);
  border-radius: 0 8px 8px 0;
}
.prose { white-space: pre-wrap; }
pre.prose {
  margin: 0;
  padding: 16px;
  background: var(--fill);
  border: 1px solid var(--split);
  border-radius: 8px;
  font-family: var(--mono);
  font-size: 13px;
  line-height: 1.6;
}
.opp, .dimension, .card.static { padding: 16px; margin: 0 0 16px; }
.opp header, .dimension header { display: flex; justify-content: space-between; gap: 12px; align-items: center; }
.status {
  display: inline-block;
  height: 22px;
  padding: 0 7px;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: var(--fill);
  color: var(--text);
  font-size: 12px;
  font-weight: 400;
  line-height: 20px;
  white-space: nowrap;
}
.status.tone-processing { color: #0958d9; background: var(--primary-bg); border-color: var(--primary-border); }
.status.tone-success { color: var(--success-text); background: var(--success-bg); border-color: var(--success-border); }
.status.tone-warning { color: var(--warning-text); background: var(--warning-bg); border-color: var(--warning-border); }
.status.tone-error { color: var(--error-text); background: var(--error-bg); border-color: var(--error-border); }
.pass {
  margin: 16px 0;
  padding: 16px 20px 4px;
  border: 1px solid var(--split);
  border-radius: 8px;
  background: var(--container);
}
.pass h2 { margin-top: 0; border-bottom: 0; padding-bottom: 0; }
.pass h3 { margin: 18px 0 8px; font-size: 18px; }
.pass .why { margin: 2px 0 0; color: var(--text-secondary); }
.pass .verdict { margin: 0 0 12px; }
.pass > ol { list-style: none; margin: 0; padding: 0; counter-reset: step; }
.pass > ol > li {
  position: relative;
  margin: 0 0 0 12px;
  padding: 0 0 16px 28px;
  border-left: 1px solid var(--split);
}
.pass > ol > li:last-child { border-left-color: transparent; padding-bottom: 4px; }
.pass > ol > li::before {
  counter-increment: step;
  content: counter(step);
  position: absolute;
  left: -12px;
  top: 0;
  width: 24px;
  height: 24px;
  border-radius: 50%;
  background: var(--primary);
  color: #fff;
  font-size: 12px;
  font-weight: 600;
  line-height: 24px;
  text-align: center;
}
.pass li strong { display: block; margin-bottom: 4px; }
.pass ul, ul.board { list-style: none; padding: 0; margin: 8px 0 0; }
.pass ul li, ul.board li { margin: 0; padding: 8px 0; border-bottom: 1px solid var(--split); font-size: 14px; line-height: 1.5715; }
.pass details, .dimension details { margin-top: 8px; border: 1px solid var(--split); border-radius: 8px; background: var(--fill); }
.pass summary, .dimension summary { cursor: pointer; padding: 8px 12px; color: var(--primary); }
.pass details[open] summary, .dimension details[open] summary { border-bottom: 1px solid var(--split); }
.pass details ul, .dimension details .plain { margin: 0; padding: 4px 12px 8px; }
.summary { padding: 8px 12px; border: 1px solid var(--primary-border); border-radius: 8px; background: var(--primary-bg); color: var(--text); }
.summary.lack { background: var(--warning-bg); border-color: var(--warning-border); color: var(--text); }
.summary.average { background: var(--primary-bg); border-color: var(--primary-border); color: var(--text); }
.scores { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 8px; margin-top: 12px; }
.mark {
  display: inline-grid;
  place-items: center;
  min-width: 22px;
  height: 22px;
  padding: 0 6px;
  border-radius: 4px;
  background: var(--primary);
  color: #fff;
  font-size: 12px;
  font-weight: 600;
  line-height: 20px;
}
.mark.empty { background: transparent; color: var(--text-tertiary); border: 1px dashed var(--border); }
.mark.s0 { background: #d9d9d9; color: var(--text); }
.mark.s1 { background: #91caff; color: var(--text); }
.mark.s2 { background: var(--primary); color: #fff; }
.mark.s3 { background: var(--primary-active); color: #fff; }
.pair { display: grid; grid-template-columns: 1.4fr 1fr; gap: 12px; align-items: start; margin: 8px 0 16px; }
.tabs { position: relative; margin-top: 8px; min-width: 0; }
.tabs > .panel { min-width: 0; }
.tabs > input {
  position: absolute;
  width: 1px;
  height: 1px;
  margin: 0;
  opacity: 0;
  pointer-events: none;
}
.tabbar {
  display: flex;
  flex-wrap: wrap;
  gap: 0;
  margin: 0 0 16px;
  border-bottom: 1px solid var(--split);
}
.tabbar label {
  margin: 0 0 -1px;
  padding: 8px 16px;
  border-bottom: 2px solid transparent;
  color: var(--text-secondary);
  cursor: pointer;
}
.tabbar label:hover { color: var(--primary); }
.tab-count { margin-left: 6px; color: var(--text-tertiary); font-variant-numeric: tabular-nums; }
.tabs > .panel { display: none; }
.tabs:not(.side) > input:nth-of-type(1):checked ~ .panel:nth-of-type(2),
.tabs:not(.side) > input:nth-of-type(2):checked ~ .panel:nth-of-type(3),
.tabs:not(.side) > input:nth-of-type(3):checked ~ .panel:nth-of-type(4),
.tabs:not(.side) > input:nth-of-type(4):checked ~ .panel:nth-of-type(5),
.tabs:not(.side) > input:nth-of-type(5):checked ~ .panel:nth-of-type(6),
.tabs:not(.side) > input:nth-of-type(6):checked ~ .panel:nth-of-type(7),
.tabs.side > input:nth-of-type(1):checked ~ .panel:nth-of-type(1),
.tabs.side > input:nth-of-type(2):checked ~ .panel:nth-of-type(2),
.tabs.side > input:nth-of-type(3):checked ~ .panel:nth-of-type(3),
.tabs.side > input:nth-of-type(4):checked ~ .panel:nth-of-type(4) { display: block; }
.tabs.side {
  display: grid;
  grid-template-columns: 168px minmax(0, 1fr);
  column-gap: 28px;
  align-items: start;
}
.sidemenu {
  position: sticky;
  top: 80px;
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin: 0;
  padding: 0;
}
.sidemenu label {
  display: block;
  margin: 0;
  padding: 8px 12px;
  border-radius: 6px;
  color: var(--text);
  cursor: pointer;
}
.sidemenu label:hover { color: var(--primary); background: var(--primary-bg); }
.tabs.side:has(> input:nth-of-type(1):checked) > .sidemenu > label:nth-of-type(1),
.tabs.side:has(> input:nth-of-type(2):checked) > .sidemenu > label:nth-of-type(2),
.tabs.side:has(> input:nth-of-type(3):checked) > .sidemenu > label:nth-of-type(3),
.tabs.side:has(> input:nth-of-type(4):checked) > .sidemenu > label:nth-of-type(4) {
  background: var(--primary-bg);
  color: var(--primary);
  font-weight: 600;
}
th.idx, td.idx {
  width: 3.5em;
  padding-right: 12px;
  color: var(--text-tertiary);
  font-variant-numeric: tabular-nums;
  text-align: right;
  white-space: nowrap;
}
.tabs:has(> input:nth-of-type(1):checked) > .tabbar > label:nth-of-type(1),
.tabs:has(> input:nth-of-type(2):checked) > .tabbar > label:nth-of-type(2),
.tabs:has(> input:nth-of-type(3):checked) > .tabbar > label:nth-of-type(3),
.tabs:has(> input:nth-of-type(4):checked) > .tabbar > label:nth-of-type(4),
.tabs:has(> input:nth-of-type(5):checked) > .tabbar > label:nth-of-type(5),
.tabs:has(> input:nth-of-type(6):checked) > .tabbar > label:nth-of-type(6) {
  color: var(--primary);
  border-bottom-color: var(--primary);
  font-weight: 500;
}
.tabs:has(> input:nth-of-type(1):focus-visible) > .tabbar > label:nth-of-type(1),
.tabs:has(> input:nth-of-type(2):focus-visible) > .tabbar > label:nth-of-type(2),
.tabs:has(> input:nth-of-type(3):focus-visible) > .tabbar > label:nth-of-type(3),
.tabs:has(> input:nth-of-type(4):focus-visible) > .tabbar > label:nth-of-type(4) {
  outline: 2px solid rgba(5, 145, 255, 0.2);
  outline-offset: 1px;
}
table.report caption {
  caption-side: top;
  padding: 10px 12px;
  color: var(--text);
  font-weight: 600;
  text-align: left;
}
table.report td.wrap, table.report th.wrap { min-width: 14em; white-space: normal; }
table.report tr:target td, table.report tr:target th { background: var(--primary-bg); }
.row-card {
  display: grid;
  grid-template-columns: minmax(12rem, 18rem) minmax(0, 1fr);
  gap: 16px;
  align-items: start;
  margin: 0 0 12px;
  padding: 12px 16px;
  border: 1px solid var(--split);
  border-radius: 8px;
  background: var(--container);
}
.row-card.stack {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 12px;
}
.stack-actions { display: flex; flex-direction: column; gap: 8px; width: 100%; }
.stack-actions > form.row-form { width: 100%; grid-template-columns: minmax(0, 1fr) minmax(0, 1.6fr) auto; }
.stack-actions > .actions form { display: flex; width: auto; margin: 0; }
a.button {
  display: inline-flex;
  align-items: center;
  height: 32px;
  padding: 0 15px;
  border: 1px solid var(--primary);
  border-radius: 6px;
  background: var(--primary);
  box-shadow: 0 2px 0 rgba(5, 145, 255, 0.1);
  color: #fff;
}
a.button:hover { background: var(--primary-hover); border-color: var(--primary-hover); color: #fff; }
fieldset.block {
  margin: 0;
  padding: 12px 16px 16px;
  border: 1px solid var(--split);
  border-radius: 8px;
}
fieldset.block > legend { padding: 0 6px; font-weight: 600; }
.form-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px 16px; }
form.search, form.work { display: grid; gap: 16px; max-width: none; }
form.work:not(.row-form) { max-width: 32rem; }
form.row-form {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr)) auto;
  gap: 8px 12px;
  align-items: end;
  max-width: none;
  margin-top: 0;
}
form.work { margin-top: 12px; }
form.work.row-form { margin-top: 0; }
form.search label, form.work label { display: grid; gap: 8px; }
form.search .hint, form.search p.hint { color: var(--text-tertiary); font-size: 12px; line-height: 1.5; margin: 0; }
form.search input:not([type="radio"]):not([type="checkbox"]):not([type="hidden"]),
form.work input:not([type="radio"]):not([type="checkbox"]):not([type="hidden"]) {
  width: 100%;
  min-width: 0;
  height: 32px;
  padding: 4px 11px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--container);
  color: var(--text);
  font: inherit;
  transition: border-color 0.2s, box-shadow 0.2s;
}
form.search input:not([type="radio"]):not([type="checkbox"]):focus,
form.work input:not([type="radio"]):not([type="checkbox"]):focus {
  border-color: var(--primary);
  outline: none;
  box-shadow: 0 0 0 2px rgba(5, 145, 255, 0.1);
}
fieldset.choices { border: 0; margin: 0; padding: 0; }
fieldset.choices legend { display: block; margin-bottom: 8px; padding: 0; font-size: 14px; line-height: 1.5715; }
fieldset.choices label {
  display: inline-flex;
  align-items: center;
  height: 32px;
  margin-left: -1px;
  padding: 0 15px;
  border: 1px solid var(--border);
  background: var(--container);
  cursor: pointer;
  user-select: none;
  vertical-align: middle;
  position: relative;
}
fieldset.choices label:first-of-type { margin-left: 0; border-radius: 6px 0 0 6px; }
fieldset.choices label:last-of-type { border-radius: 0 6px 6px 0; }
fieldset.choices label:hover { color: var(--primary); }
fieldset.choices label:has(input:checked) { z-index: 1; color: var(--primary); border-color: var(--primary); }
fieldset.choices input[type="radio"] { position: absolute; opacity: 0; width: 1px; height: 1px; }
fieldset.choices label:focus-within { z-index: 1; outline: 2px solid rgba(5, 145, 255, 0.2); outline-offset: 1px; }
form.search label.check { display: inline-flex; gap: 8px; align-items: center; width: fit-content; cursor: pointer; }
form.search label.check input { width: 16px; height: 16px; margin: 0; accent-color: var(--primary); }
.actions { display: flex; flex-wrap: wrap; gap: 8px; margin: 0; }
button {
  appearance: none;
  justify-self: start;
  white-space: nowrap;
  height: 32px;
  padding: 0 15px;
  border: 1px solid var(--primary);
  border-radius: 6px;
  background: var(--primary);
  box-shadow: 0 2px 0 rgba(5, 145, 255, 0.1);
  color: #fff;
  font: 14px/1.5715 var(--font);
  cursor: pointer;
  transition: background 0.2s, border-color 0.2s;
}
button:hover { background: var(--primary-hover); border-color: var(--primary-hover); }
button:active { background: var(--primary-active); border-color: var(--primary-active); }
button:focus-visible { outline: 2px solid rgba(5, 145, 255, 0.2); outline-offset: 1px; }
button.danger {
  background: var(--container);
  border-color: var(--error-text);
  box-shadow: none;
  color: var(--error-text);
}
button.danger:hover, button.danger:active { background: var(--error-bg); border-color: var(--error-text); color: var(--error-text); }
section.wipe { margin-top: 8px; }
.actions button[value="plan"] {
  background: var(--container);
  border-color: var(--border);
  box-shadow: 0 2px 0 rgba(0, 0, 0, 0.02);
  color: var(--text);
}
.actions button[value="plan"]:hover { color: var(--primary-hover); border-color: var(--primary-hover); background: var(--container); }
@media (max-width: 800px) {
  .stats, .scores, .pair, .form-grid, .row-card, form.row-form, .stack-actions > form.row-form, .tabs.side { grid-template-columns: minmax(0, 1fr); }
  .sidemenu { position: static; flex-direction: row; flex-wrap: wrap; }
  .top { height: auto; flex-wrap: wrap; padding: 8px 12px; gap: 4px; }
  .brand { order: 1; }
  .local { order: 2; }
  nav { order: 3; width: 100%; }
  nav a { padding: 0 12px; height: 40px; }
  main { margin: 12px; padding: 16px; }
  h1 { font-size: 18px; }
}
`;
