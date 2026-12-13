import type { IdenticalProblemGroup, DemandDetail } from "../analysis/cluster.js";
import { DIMENSIONS, DIMENSION_LABELS, formatScoreSummary, type OpportunityView } from "../analysis/opportunity.js";
import { heatText, type DemandStat, type Heat, type KeywordStat, type NoteStat, type StatsReport } from "../analysis/stats.js";
import type { SearchBatchDetail, SearchBatchSummary, SearchEventRow, SearchNoteRow } from "./read.js";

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
    summaryGrid(report),
    "<h2>关键词</h2>",
    report.keywords.length === 0 ? empty() : keywordTable(report.keywords),
    "<h2>笔记</h2>",
    report.notes.length === 0 ? empty() : noteTable(report.notes, labels),
    "<h2>需求</h2>",
    report.demands.length === 0 ? empty() : demandList(report),
    "<h2>尚未归并</h2>",
    report.unmerged.length === 0 ? empty() : unmergedList(report.unmerged),
  ].join("\n");
  return layout("总览", "home", body);
}

export function renderNotePage(note: NoteLabel, stat: NoteStat): string {
  const link = safeUrl(note.webUrl);
  const body = [
    `<h1>${text(note.title) || escapeHtml(note.noteId)}</h1>`,
    `<p class="meta">笔记 ${escapeHtml(note.noteId)} · ${escapeHtml(timeBasisLabel(stat.timeBasis))} ${escapeHtml(whenLabel(stat.time))}</p>`,
    link ? `<p><a href="${escapeHtml(link)}">打开笔记页面</a></p>` : "<p class=\"meta\">没有网页链接</p>",
    "<h2>需求信号</h2>",
    signalGrid(stat),
    "<h2>热度</h2>",
    heatGrid(stat.heat, stat.trend),
    "<h2>正文</h2>",
    note.body ? `<pre class="prose">${escapeHtml(note.body)}</pre>` : empty(),
  ].join("\n");
  return layout(note.title || note.noteId, "home", body);
}

export function renderDemandPage(detail: DemandDetail, notes: readonly NoteLabel[] = []): string {
  const body = [
    `<p class="kicker">需求 ${detail.id}</p>`,
    `<h1>${text(detail.title)}</h1>`,
    `<p class="meta">${escapeHtml(labelStatus(detail.status))}${detail.domain ? ` · ${text(detail.domain)}` : ""}</p>`,
    detail.mergedIntoId != null
      ? `<p>已合并到 <a href="/demands/${detail.mergedIntoId}">需求 ${detail.mergedIntoId}</a></p>`
      : "",
    "<h2>陈述</h2>",
    detail.statement ? `<p class="prose">${text(detail.statement)}</p>` : empty(),
    "<h2>证据</h2>",
    detail.evidence.length === 0 ? empty() : evidenceList(detail, notes),
  ].join("\n");
  return layout(detail.title, "home", body);
}

export function renderOpportunityList(items: readonly OpportunitySummary[]): string {
  const body = [
    "<h1>机会</h1>",
    '<p class="lead">每个格子是该维度当前采用的分数。空表示未知，不按 0 分计算。还没有机会时，先到<a href="/research">整理</a>页从已入库的笔记建成。</p>',
    items.length === 0 ? empty() : items.map(opportunityCard).join("\n"),
  ].join("\n");
  return layout("机会", "opportunities", body);
}

export interface ResearchAiReady {
  ok: true;
  baseUrl: string;
  local: boolean;
}

export interface ResearchPlan {
  items: number;
  charCount: number;
  skipped: number;
  limit: number;
}

export function renderResearchPage(input: {
  token: string;
  groups: readonly IdenticalProblemGroup[];
  demands: readonly DemandStat[];
  ai: ResearchAiReady | { ok: false; message: string };
  notice: string | null;
  plan: ResearchPlan | null;
}): string {
  const body = [
    "<h1>整理</h1>",
    '<p class="lead">把已经入库的笔记和评论收成需求，再建成机会。搜索仍在搜索页提交。</p>',
    input.notice ? `<p class="summary average">${escapeHtml(input.notice)}</p>` : "",
    "<h2>1. 规则抽取</h2>",
    "<p>对已入库的正文运行离线规则，不调用模型。</p>",
    workForm(input.token, "signals", '<button type="submit">运行规则</button>'),
    "<h2>2. 模型抽取</h2>",
    analyzeSection(input.token, input.ai, input.plan),
    "<h2>3. 收成需求</h2>",
    "<p>下面是问题句完全相同、还没有归并的抽取。模型建议不会自动写入。</p>",
    input.groups.length === 0 ? empty() : input.groups.map((group) => linkForm(input.token, group)).join("\n"),
    "<h2>4. 建成机会</h2>",
    "<p>从一条开放需求建立机会。真实程度和付费意愿会带上客观初稿，其余维度留空。</p>",
    input.demands.length === 0 ? empty() : input.demands.map((demand) => opportunityForm(input.token, demand)).join("\n"),
  ].join("\n");
  return layout("整理", "research", body, { local: "本机" });
}

export function renderOpportunityPage(view: OpportunityView, demandTitle: string | null): string {
  const summary = formatScoreSummary(view.dimensions.map((dimension) => dimension.adopted.score));
  const body = [
    `<p class="kicker">机会 ${view.id}</p>`,
    `<h1>${text(view.title)}</h1>`,
    `<p class="meta"><span class="status">${escapeHtml(labelStatus(view.status))}</span> · 需求 <a href="/demands/${view.demandId}">${demandTitle ? text(demandTitle) : `需求 ${view.demandId}`}</a></p>`,
    view.summary ? `<p class="prose">${text(view.summary)}</p>` : "",
    summaryBlock(summary),
    "<h2>八个维度</h2>",
    view.dimensions.map(dimensionCard).join("\n"),
    "<h2>验证</h2>",
    view.validations.length === 0 ? empty() : view.validations.map(validationCard).join("\n"),
  ].join("\n");
  return layout(view.title, "opportunities", body);
}

export function renderMessage(heading: string, message: string, nav: PageNav = "home"): string {
  return layout(heading, nav, `<h1>${escapeHtml(heading)}</h1><p>${escapeHtml(message)}</p>`, pageOptions(nav));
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

/** http(s) links without a query or fragment. Other values stay unlinked. */
export function publicWebUrl(value: string | null | undefined): string | null {
  const safe = safeUrl(value);
  if (!safe) return null;
  const url = new URL(safe);
  url.search = "";
  url.hash = "";
  return url.toString();
}

export function renderSearchList(items: readonly SearchBatchSummary[], canSubmit: boolean): string {
  const body = [
    "<h1>搜索</h1>",
    '<p class="lead">每次搜索只有一个目标。进行中的搜索会留下状态和已经写下的事件。</p>',
    canSubmit ? '<p><a href="/searches/new">提交搜索</a></p>' : "",
    items.length === 0 ? empty() : searchTable(items),
  ].join("\n");
  return layout("搜索", "searches", body, { local: "本机" });
}

export function renderSearchDetail(batch: SearchBatchDetail): string {
  const comments = batch.commentPages > 0 ? `评论页数 ${batch.commentPages}` : "评论关闭";
  const pages = batch.pageLimit == null ? "页数未知" : `页数 ${batch.pageLimit}`;
  const body = [
    `<p class="kicker">搜索 ${batch.id}</p>`,
    `<h1>${shown(batch.target)}</h1>`,
    `<p class="meta"><span class="status">${escapeHtml(batchStatusLabel(batch.status))}</span> · ${escapeHtml(searchKindLabel(batch.kind))} · ${escapeHtml(clock(batch.startedAt))}</p>`,
    `<p class="meta">${escapeHtml(pages)} · 最多 ${batch.maxNotes} 篇 · 间隔 ${batch.paceMs} 毫秒 · ${escapeHtml(comments)} · 入库 ${batch.noteCount} 篇</p>`,
    batch.stopReason ? `<p>停止原因：${shown(batch.stopReason)}</p>` : "",
    "<h2>事件</h2>",
    batch.events.length === 0 ? empty() : eventTable(batch.events),
    "<h2>搜索结果</h2>",
    batch.notes.length === 0 ? '<p class="empty">这次没有入库笔记。</p>' : searchNotes(batch.notes),
  ].join("\n");
  return layout(batch.target, "searches", body, { local: "本机", refresh: batch.status === "running" });
}

export function renderSearchForm(token: string): string {
  const kinds: Array<[string, string]> = [
    ["keyword_search", "关键词"],
    ["topic_name", "话题名"],
    ["note", "笔记"],
    ["author", "作者"],
  ];
  const choices = kinds
    .map(
      ([value, label], index) =>
        `<label><input type="radio" name="kind" value="${value}"${index === 0 ? " checked" : ""}> ${label}</label>`
    )
    .join("\n");
  const body = [
    "<h1>提交搜索</h1>",
    '<p class="lead">一次只填写一个目标。留空的限额与命令行相同。</p>',
    '<form class="search" method="post" action="/searches">',
    `<input type="hidden" name="token" value="${escapeHtml(token)}">`,
    `<fieldset class="choices"><legend>目标种类</legend>${choices}</fieldset>`,
    '<label>目标 <input name="target" required></label>',
    '<label>页数 <input name="pages" inputmode="numeric"></label>',
    '<label>最多笔记 <input name="max_notes" inputmode="numeric"></label>',
    '<label>间隔毫秒 <input name="pace_ms" inputmode="numeric"></label>',
    '<label class="check"><input type="checkbox" name="comments" value="on"> 采集评论</label>',
    '<label>评论页数 <input name="comment_pages" inputmode="numeric"></label>',
    '<button type="submit">开始搜索</button>',
    "</form>",
  ].join("\n");
  return layout("提交搜索", "searches", body, { local: "本机" });
}

function summaryGrid(report: StatsReport): string {
  const row = report.summary;
  const items: Array<[string, string]> = [
    ["评论者问题", String(row.commenterProblems)],
    ["作者自述", String(row.authorProblems)],
    ["去重笔记数", String(row.distinctNotes)],
    ["两边都出现的需求", String(row.demandsWithBoth)],
    ["主动寻找", String(row.seekingYes)],
    ["寻找为否", String(row.seekingNo)],
    ["寻找未知", String(row.seekingUnknown)],
    ["已跳过评论", String(row.skippedComments)],
    ["已拒绝抽取", String(row.rejected)],
    ["哈希已过期", String(row.stale)],
  ];
  return `<section class="stats">${items.map(([name, value]) => statCard(name, value)).join("")}</section>`;
}

function signalGrid(stat: NoteStat): string {
  const items: Array<[string, string]> = [
    ["评论者问题", String(stat.commenterProblems)],
    ["作者自述", String(stat.authorProblems)],
    ["付费信号", String(stat.paymentSignals)],
    ["已跳过评论", String(stat.skippedComments)],
    ["哈希已过期", String(stat.stale)],
  ];
  return `<section class="stats">${items.map(([name, value]) => statCard(name, value, "signal")).join("")}</section>`;
}

function heatGrid(heat: Heat, trend: string): string {
  const items: Array<[string, string]> = [
    ["点赞", heatText(heat.liked)],
    ["收藏", heatText(heat.collected)],
    ["评论", heatText(heat.commentCount)],
    ["分享", heatText(heat.shares)],
  ];
  return [
    `<section class="stats">${items.map(([name, value]) => statCard(name, value, "heat")).join("")}</section>`,
    `<p class="meta">趋势 ${escapeHtml(trend)}</p>`,
  ].join("\n");
}

function statCard(name: string, value: string, tone = ""): string {
  return `<article class="stat ${tone}"><span>${escapeHtml(name)}</span><strong>${escapeHtml(value)}</strong></article>`;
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
  return `<div class="table-wrap"><table class="report">${head}<tbody>${body}</tbody></table></div>`;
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
      const title = label?.title?.trim() ?? "";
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
  return `<div class="table-wrap"><table class="report">${head}<tbody>${body}</tbody></table></div>`;
}

function heatCells(heat: Heat): string {
  return [heat.liked, heat.collected, heat.commentCount, heat.shares]
    .map((value) => `<td class="heat">${escapeHtml(heatText(value))}</td>`)
    .join("");
}

function demandList(report: StatsReport): string {
  return `<ul class="cards">${report.demands
    .map(
      (row) => `<li><a class="card" href="/demands/${row.demandId}">
        <span class="kicker">需求 ${row.demandId}</span>
        <strong>${text(row.title)}</strong>
        <span>评论证据 ${row.commentEvidence}</span>
      </a></li>`
    )
    .join("")}</ul>`;
}

function unmergedList(groups: readonly IdenticalProblemGroup[]): string {
  return `<ul class="plain">${groups
    .map(
      (group) =>
        `<li><strong>${text(group.problem)}</strong><span class="meta">抽取 ${group.extractionIds.map(String).join(", ")}</span></li>`
    )
    .join("")}</ul>`;
}

function evidenceList(detail: DemandDetail, notes: readonly NoteLabel[]): string {
  const titles = new Map(notes.map((note) => [note.noteId, note.title?.trim() ?? ""]));
  return `<ol class="evidence">${detail.evidence
    .map((item) => {
      const link = safeUrl(item.webUrl);
      const title = item.noteId ? titles.get(item.noteId) : "";
      const note = item.noteId
        ? `<a href="/notes/${encodeURIComponent(item.noteId)}">${title ? text(title) : escapeHtml(item.noteId)}</a>`
        : "无";
      return `<li>
        <blockquote>${item.quote ? text(item.quote) : "无引用"}</blockquote>
        <p class="meta">抽取 ${item.extractionId} · 评论 ${escapeHtml(item.commentId ?? "无")} · 笔记 ${note} · ${escapeHtml(linkLabel(item.linkedBy))}</p>
        ${link ? `<p><a href="${escapeHtml(link)}">打开原文</a></p>` : ""}
      </li>`;
    })
    .join("")}</ol>`;
}

function opportunityCard(item: OpportunitySummary): string {
  const scores = DIMENSIONS.map((dimension, index) => {
    const score = item.scores[index] ?? null;
    return `<li><span>${escapeHtml(DIMENSION_LABELS[dimension])}</span>${scoreMark(score)}</li>`;
  }).join("");
  const summary = formatScoreSummary(item.scores);
  return `<article class="opp">
    <header>
      <a href="/opportunities/${item.id}"><strong>${text(item.title)}</strong></a>
      <span class="status">${escapeHtml(labelStatus(item.status))}</span>
    </header>
    <p class="meta">需求 <a href="/demands/${item.demandId}">${item.demandTitle ? text(item.demandTitle) : `需求 ${item.demandId}`}</a></p>
    ${summaryBlock(summary)}
    <ol class="scores">${scores}</ol>
  </article>`;
}

function dimensionCard(view: OpportunityView["dimensions"][number]): string {
  const history =
    view.history.length === 0
      ? ""
      : `<details><summary>历史 ${view.history.length} 条</summary><ul class="plain">${view.history
          .map(
            (row) =>
              `<li><span class="score">${scoreMark(row.score)}</span> ${escapeHtml(ORIGIN_LABELS[row.origin] ?? row.origin)} ${text(row.rationale)}</li>`
          )
          .join("")}</ul></details>`;
  return `<article class="dimension" id="${view.dimension}">
    <header><h3>${escapeHtml(view.label)}</h3>${scoreMark(view.adopted.score)}</header>
    <p class="meta">${escapeHtml(view.dimension)} · 采用来源 ${escapeHtml(view.adopted.origin ? ORIGIN_LABELS[view.adopted.origin] ?? view.adopted.origin : "无")}</p>
    <p>${view.adopted.rationale ? text(view.adopted.rationale) : "没有客观规则，未人工填写。"}</p>
    ${extraLine("规则", view.objective, view.adopted.origin)}
    ${extraLine("模型", view.model, view.adopted.origin)}
    ${history}
  </article>`;
}

function extraLine(
  name: string,
  row: { score: number | null; rationale: string } | null,
  adoptedOrigin: string | null
): string {
  if (!row) return "";
  if ((name === "规则" && adoptedOrigin === "objective") || (name === "模型" && adoptedOrigin === "ai")) return "";
  return `<p class="meta">${escapeHtml(name)} ${escapeHtml(row.score == null ? "空" : String(row.score))} ${text(row.rationale)}</p>`;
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

type PageNav = "home" | "opportunities" | "searches" | "research";

function pageOptions(nav: PageNav): { local?: string } {
  return nav === "searches" || nav === "research" ? { local: "本机" } : {};
}

function workForm(token: string, step: string, inner: string): string {
  return [
    '<form class="work" method="post" action="/research">',
    `<input type="hidden" name="token" value="${escapeHtml(token)}">`,
    `<input type="hidden" name="step" value="${escapeHtml(step)}">`,
    inner,
    "</form>",
  ].join("\n");
}

function analyzeSection(
  token: string,
  ai: ResearchAiReady | { ok: false; message: string },
  plan: ResearchPlan | null
): string {
  if (!ai.ok) return `<p>${escapeHtml(ai.message)}</p>`;
  const where = ai.local ? "本机接口" : ai.baseUrl;
  const planned = plan
    ? `<p class="summary average">计划向 ${escapeHtml(where)} 发送 ${plan.items} 段文本（${plan.charCount} 字）。已跳过 ${plan.skipped} 条。尚未发送。</p>`
    : `<p>将向 ${escapeHtml(where)} 发送尚未分析的评论。先查看计划，再开始分析。</p>`;
  return [
    planned,
    workForm(
      token,
      "analyze",
      [
        '<label>条数 <input name="limit" inputmode="numeric" value="20"></label>',
        '<p class="actions"><button type="submit" name="run" value="plan">查看计划</button> <button type="submit" name="run" value="yes">开始分析</button></p>',
      ].join("\n")
    ),
  ].join("\n");
}

function linkForm(token: string, group: IdenticalProblemGroup): string {
  const ids = group.extractionIds
    .map((id) => `<input type="hidden" name="extraction" value="${id}">`)
    .join("\n");
  return [
    '<article class="card static">',
    `<p>${escapeHtml(group.problem)}</p>`,
    `<p class="meta">抽取 ${group.extractionIds.join("、")}</p>`,
    workForm(
      token,
      "link",
      [
        ids,
        `<label>标题 <input name="title" required value="${escapeHtml(group.problem)}"></label>`,
        '<label>陈述 <input name="statement"></label>',
        '<label>领域 <input name="domain"></label>',
        '<button type="submit">建成需求</button>',
      ].join("\n")
    ),
    "</article>",
  ].join("\n");
}

function opportunityForm(token: string, demand: DemandStat): string {
  return [
    '<article class="card static">',
    `<p><a href="/demands/${demand.demandId}">${escapeHtml(demand.title)}</a></p>`,
    `<p class="meta">评论证据 ${demand.commentEvidence}</p>`,
    workForm(
      token,
      "opportunity",
      [
        `<input type="hidden" name="demand" value="${demand.demandId}">`,
        `<label>机会标题 <input name="title" required value="${escapeHtml(demand.title)}"></label>`,
        '<label>备注 <input name="summary"></label>',
        '<button type="submit">建立机会</button>',
      ].join("\n")
    ),
    "</article>",
  ].join("\n");
}

function layout(title: string, nav: PageNav, body: string, options: { refresh?: boolean; local?: string } = {}): string {
  const local = options.local ?? "本机只读";
  const refresh = options.refresh ? '<meta http-equiv="refresh" content="3">' : "";
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
${refresh}
<title>${escapeHtml(title)} · 需求研究</title>
<style>${CSS}</style>
</head>
<body>
<header class="top">
  <a class="brand" href="/">需求研究</a>
  <nav>
    <a href="/" ${nav === "home" ? 'aria-current="page"' : ""}>总览</a>
    <a href="/searches" ${nav === "searches" ? 'aria-current="page"' : ""}>搜索</a>
    <a href="/research" ${nav === "research" ? 'aria-current="page"' : ""}>整理</a>
    <a href="/opportunities" ${nav === "opportunities" ? 'aria-current="page"' : ""}>机会</a>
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
        <td>${escapeHtml(batchStatusLabel(item.status))}</td>
        <td>${escapeHtml(clock(item.startedAt))}</td>
        <td>${item.noteCount}</td>
        <td>${item.stopReason ? shown(item.stopReason) : ""}</td>
      </tr>`
    )
    .join("\n");
  return `<div class="table-wrap"><table class="report">
    <thead><tr><th>目标</th><th>种类</th><th>状态</th><th>开始</th><th>笔记数</th><th>停止原因</th></tr></thead>
    <tbody>${rows}</tbody>
  </table></div>`;
}

function eventTable(events: readonly SearchEventRow[]): string {
  const rows = events
    .map(
      (event) => `<tr>
        <td>${escapeHtml(clock(event.collectedAt))}</td>
        <td>${escapeHtml(labelOf(OPERATION_LABELS, event.operation))}</td>
        <td>${escapeHtml(labelOf(EVENT_STATUS_LABELS, event.status))}</td>
        <td>${shown(event.requestKey)}</td>
        <td>${shown(event.errorMessage)}</td>
      </tr>`
    )
    .join("\n");
  return `<div class="table-wrap"><table class="report">
    <thead><tr><th>时间</th><th>操作</th><th>结果</th><th>对象</th><th>说明</th></tr></thead>
    <tbody>${rows}</tbody>
  </table></div>`;
}

function searchNotes(notes: readonly SearchNoteRow[]): string {
  return `<ul class="cards">${notes.map(searchNote).join("")}</ul>`;
}

function searchNote(note: SearchNoteRow): string {
  const link = publicWebUrl(note.webUrl);
  const title = note.title?.trim() ? shown(note.title) : escapeHtml(note.noteId);
  return `<li class="card static">
    <h3><a href="/notes/${escapeHtml(note.noteId)}">${title}</a></h3>
    <p class="meta">${note.author ? shown(note.author) : "作者未知"}</p>
    <p class="meta">点赞 ${escapeHtml(heatText(note.liked))} · 收藏 ${escapeHtml(heatText(note.collected))} · 评论 ${escapeHtml(heatText(note.commentCount))} · 分享 ${escapeHtml(heatText(note.shares))}</p>
    ${link ? `<p><a href="${escapeHtml(link)}">打开笔记页面</a></p>` : '<p class="meta">没有网页链接</p>'}
  </li>`;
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

function shown(value: string | null | undefined): string {
  return escapeHtml(scrubUrls(value));
}

function clock(value: string): string {
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})/.exec(value);
  return match ? `${match[1]} ${match[2]}` : value;
}

const CSS = `
:root {
  --paper: #f3efe4;
  --ink: #241c16;
  --muted: #6d6256;
  --line: #e3d8c6;
  --red: #8d2f2b;
  --signal: #1f3d2a;
  --signal-bg: #e5f0e4;
  --heat: #3e525c;
  --heat-bg: #e4eef1;
  --lack: #7a4e12;
  --lack-bg: #f6e7cf;
  --card: #fffaf2;
}
* { box-sizing: border-box; }
body {
  margin: 0;
  color: var(--ink);
  background:
    linear-gradient(90deg, var(--red) 0 8px, transparent 8px),
    var(--paper);
  font: 16px/1.5 "Iowan Old Style", Palatino, "Palatino Linotype", "Songti SC", serif;
}
a { color: var(--red); }
.top {
  display: flex;
  align-items: center;
  gap: 24px;
  padding: 18px 28px 18px 32px;
  border-bottom: 1px solid var(--line);
  background: rgba(243, 239, 228, 0.92);
  position: sticky;
  top: 0;
}
.brand { color: var(--ink); font-weight: 700; text-decoration: none; letter-spacing: 0.04em; }
nav { display: flex; gap: 16px; }
nav a { color: var(--ink); text-decoration: none; }
nav a[aria-current="page"] { color: var(--red); border-bottom: 2px solid var(--red); }
.local { margin-left: auto; color: var(--muted); font: 13px/1.2 ui-sans-serif, system-ui, sans-serif; }
main { max-width: 1120px; margin: 0 auto; padding: 28px 28px 64px 36px; }
h1 { font-size: 34px; line-height: 1.2; margin: 0 0 8px; }
h2 { font-size: 22px; margin: 32px 0 12px; }
h3 { margin: 0; font-size: 18px; }
.lead, .meta, .empty { color: var(--muted); }
.kicker { color: var(--red); font: 12px/1.2 ui-sans-serif, system-ui, sans-serif; letter-spacing: 0.08em; }
.stats { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 10px; margin: 18px 0; }
.stat, .card, .opp, .dimension {
  background: var(--card);
  border: 1px solid var(--line);
  border-radius: 8px;
}
.stat { padding: 12px 14px; }
.stat span, .scores span { display: block; color: var(--muted); font: 12px/1.3 ui-sans-serif, system-ui, sans-serif; }
.stat strong { font-size: 26px; }
.stat.signal { background: var(--signal-bg); }
.stat.heat { background: var(--heat-bg); }
.table-wrap { overflow-x: auto; border: 1px solid var(--line); border-radius: 8px; background: var(--card); }
table.report { width: 100%; border-collapse: collapse; font: 14px/1.4 ui-sans-serif, system-ui, sans-serif; }
table.report th, table.report td { padding: 8px 10px; border-bottom: 1px solid var(--line); text-align: left; vertical-align: top; white-space: nowrap; }
table.report th.signal, table.report td.signal { background: var(--signal-bg); color: var(--signal); }
table.report th.heat, table.report td.heat { background: var(--heat-bg); color: var(--heat); }
.note-title { display: block; font-weight: 400; color: var(--muted); white-space: normal; }
.cards, .plain, .evidence, .scores { list-style: none; padding: 0; margin: 0; }
.cards { display: grid; grid-template-columns: repeat(auto-fill, minmax(240px, 1fr)); gap: 12px; }
.card { display: flex; flex-direction: column; gap: 6px; padding: 14px; color: inherit; text-decoration: none; }
.card.static .meta { word-break: keep-all; }
.card strong { font-size: 18px; }
.plain li { padding: 8px 0; border-bottom: 1px solid var(--line); }
.evidence li { margin: 0 0 16px; }
blockquote { margin: 0; padding: 10px 14px; background: var(--card); border-left: 3px solid var(--red); }
.prose { white-space: pre-wrap; }
.opp, .dimension, .card.static { padding: 16px; margin: 0 0 14px; }
.opp header, .dimension header { display: flex; justify-content: space-between; gap: 12px; align-items: center; }
.status { font: 12px/1 ui-sans-serif, system-ui, sans-serif; border: 1px solid var(--line); border-radius: 99px; padding: 4px 8px; }
.summary { padding: 10px 12px; border-radius: 8px; }
.summary.lack { background: var(--lack-bg); color: var(--lack); }
.summary.average { background: var(--signal-bg); color: var(--signal); }
.scores { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 8px; margin-top: 12px; }
.mark { display: inline-grid; place-items: center; min-width: 28px; height: 28px; border-radius: 6px; background: var(--ink); color: white; font: 700 14px/1 ui-sans-serif, system-ui, sans-serif; }
.mark.empty { background: transparent; color: var(--muted); border: 1px dashed var(--muted); }
.mark.s0 { background: #8d8174; }
.mark.s1 { background: #a56b2f; }
.mark.s2 { background: #2f6f4e; }
.mark.s3 { background: var(--red); }
form.search, form.work { display: grid; gap: 12px; max-width: 36rem; }
form.work { margin-top: 10px; }
form.search label, form.work label { display: grid; gap: 4px; }
form.search input:not([type="radio"]):not([type="checkbox"]),
form.work input:not([type="radio"]):not([type="checkbox"]) {
  font: inherit;
  padding: 8px 10px;
  border: 1px solid var(--line);
  border-radius: 6px;
  background: white;
}
fieldset.choices { border: 1px solid var(--line); border-radius: 8px; display: flex; flex-wrap: wrap; gap: 12px; }
fieldset.choices label, form.search label.check { display: flex; gap: 6px; align-items: center; }
.actions { display: flex; flex-wrap: wrap; gap: 8px; margin: 0; }
button {
  font: 15px/1.2 ui-sans-serif, system-ui, sans-serif;
  background: var(--red);
  color: white;
  border: 0;
  border-radius: 6px;
  padding: 10px 16px;
  width: fit-content;
}
@media (max-width: 800px) {
  .stats, .scores { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .top { padding-left: 20px; }
  main { padding: 20px 16px 48px 20px; }
  h1 { font-size: 28px; }
}
`;
