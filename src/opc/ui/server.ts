import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Connection, RowDataPacket } from "mysql2/promise";
import {
  decideMergeSuggestion,
  editCandidate,
  linkCandidateToDemand,
  mergeCandidates,
  parseAuthorExpression,
  parseResearchStatus,
  promoteCandidate,
  setAuthorExpression,
  setCandidateReview,
  setResearchStatus,
} from "../analysis/candidates.js";
import { linkDemand, showDemand } from "../analysis/cluster.js";
import { DEFAULT_ANALYZE_LIMIT, runAiExtract } from "../analysis/extract.js";
import { createOpportunity, loadOpportunity } from "../analysis/opportunity.js";
import { createHttpProvider, readAiConfig } from "../analysis/provider.js";
import { loadStats } from "../analysis/stats.js";
import { DEFAULT_COMMENT_PACE_MS } from "../collect/comment-policy.js";
import { collectNoteComments, type CommentPageClient } from "../collect/comments.js";
import { runCollect, type CollectClient, type CollectDeps } from "../collect/collector.js";
import { readRulePass, runRuleSignals, type RulePassReport } from "../db/analysis-repo.js";
import {
  countStoredComments,
  findStoredNoteById,
  listCommentRuns,
  loadCommentCollection,
} from "../db/comment-repo.js";
import { clearAnalysisData, clearCollectData, CollectInUseError } from "../db/clear.js";
import { loadDemandTitle, loadNoteLabels, loadOpportunitySummaries, loadSearchBatch, loadSearchBatches } from "./read.js";
import {
  demandDocument,
  loadResearchModel,
  noteDocument,
  opportunityDocument,
  opportunityListDocument,
  overviewDocument,
  researchDocument,
  searchDocument,
  searchListDocument,
} from "./research-data.js";
import {
  renderClearConfirm,
  renderDemandPage,
  renderMessage,
  type ConsoleRole,
  renderNotePage,
  renderOpportunityList,
  renderOpportunityPage,
  renderOverview,
  renderResearchPage,
  renderSettingsPage,
  renderSearchDetail,
  renderSearchForm,
  renderSearchList,
} from "./pages.js";
import { parseCommentAction } from "./comments-form.js";
import { parseResearch } from "./research.js";
import { checkSubmission, readForm, MAX_BODY_BYTES } from "./submit.js";

const HOST = "127.0.0.1";

export interface UiServer {
  url: string;
  port: number;
  close(): Promise<void>;
}

export interface UiRunner {
  getClient: () => Promise<CollectClient>;
  runCollect?: typeof runCollect;
  sleep?: (ms: number) => Promise<void>;
}

interface ActiveJob {
  kind: "search" | "comments";
  batchId: number | null;
  noteId: string | null;
  stop: boolean;
}

export async function startUiServer(
  port: number,
  connect: () => Promise<Connection>,
  runner?: UiRunner,
  role: ConsoleRole = "research"
): Promise<UiServer> {
  const token = randomBytes(32).toString("hex");
  const state: { active: ActiveJob | null } = { active: null };
  const activeRunner = role === "collect" ? runner : undefined;
  const server = createServer((req, res) => {
    void handle(req, res, connect, activeRunner, token, state, boundOrigin(server), role);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, HOST, () => resolve());
  });
  const address = server.address();
  const actual = typeof address === "object" && address ? address.port : port;
  return {
    url: `http://${HOST}:${actual}/`,
    port: actual,
    close: () =>
      new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
        server.closeAllConnections();
      }),
  };
}

function boundOrigin(server: ReturnType<typeof createServer>): () => string {
  return () => {
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    return `http://${HOST}:${port}`;
  };
}

async function handle(
  req: IncomingMessage,
  res: ServerResponse,
  connect: () => Promise<Connection>,
  runner: UiRunner | undefined,
  token: string,
  state: { active: ActiveJob | null },
  originOf: () => string,
  role: ConsoleRole
): Promise<void> {
  const collectWrites = role === "collect" && runner != null;
  const formsFor = (kind: Route["kind"] | "other"): boolean => {
    if (role === "collect") return kind === "settings" || collectWrites;
    return kind === "research" || kind === "settings" || kind === "opportunities" || kind === "opportunity" || kind === "demand";
  };
  const pathname = pathnameOf(req.url ?? "/");
  const nav = pathname?.startsWith("/searches")
    ? "searches"
    : pathname === "/research" || pathname?.startsWith("/research/")
      ? "research"
      : pathname === "/settings"
        ? "settings"
        : "home";
  try {
    if (pathname == null) {
      send(res, 400, renderMessage("无法打开", "这个地址无法识别。", nav, role), req.method === "HEAD", false);
      return;
    }
    if (role === "research" && (req.method === "GET" || req.method === "HEAD")) {
      if (pathname === "/assets/research.js") {
        serveResearchBundle(res, req.method === "HEAD");
        return;
      }
      if (pathname.startsWith("/api/")) {
        await handleResearchApi(req, res, connect, token, pathname);
        return;
      }
      const early = matchRoute(pathname);
      if (early && routeVisible(role, early)) {
        const head = req.method === "HEAD";
        const ready = await researchReady(connect, early);
        if (!ready) {
          send(res, 404, renderMessage("未找到", "没有这条记录。", nav, role), head, false);
          return;
        }
        sendShell(res, head);
        return;
      }
    }
    if (req.method === "POST" && pathname === "/research") {
      if (role !== "research") {
        send(res, 405, renderMessage("不能写入", "这个进程只做采集。", "home", role), false, false);
        return;
      }
      await handleResearch(req, res, connect, token, originOf());
      return;
    }
    if (req.method === "POST" && pathname === "/settings") {
      if (role !== "collect") {
        send(res, 405, renderMessage("不能写入", "这个页面只接受读取。", "settings", role), false, true);
        return;
      }
      await handleCollectClear(req, res, connect, token, originOf(), state);
      return;
    }
    if (req.method === "POST" && pathname === "/searches") {
      if (role !== "collect" || !runner) {
        send(res, 405, renderMessage("不能写入", "这个页面只接受读取。", "searches", role), false, false);
        return;
      }
      await handleSubmit(req, res, connect, runner, token, state, originOf(), true);
      return;
    }
    const commentPost = /^\/notes\/([A-Za-z0-9_-]{1,64})\/comments$/.exec(pathname);
    if (req.method === "POST" && commentPost) {
      if (role !== "collect" || !runner) {
        send(res, 405, renderMessage("不能写入", "这个页面只接受读取。", "searches", role), false, false);
        return;
      }
      await handleCommentCollect(req, res, connect, runner, token, state, originOf(), commentPost[1]!);
      return;
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      send(res, 405, renderMessage("不能写入", "这个页面只接受读取。", nav, role), false, false);
      return;
    }
    const route = matchRoute(pathname);
    if (!route || !routeVisible(role, route) || (route.kind === "search-new" && !collectWrites)) {
      send(res, 404, renderMessage("未找到", "没有这个页面。", nav, role), req.method === "HEAD", false);
      return;
    }
    if (route.kind === "search-new") {
      send(res, 200, renderSearchForm(token, role), req.method === "HEAD", true);
      return;
    }
    if (route.kind === "note") {
      const conn = await connect();
      try {
        const html = await renderStoredNote(conn, route.noteId, collectWrites ? token : null, state.active, role);
        send(res, 200, html, req.method === "HEAD", formsFor("note"));
      } finally {
        await conn.end();
      }
      return;
    }
    if (route.kind === "settings") {
      send(res, 200, renderSettingsPage(token, clearDoneNotice(req.url ?? "/", role), role), req.method === "HEAD", true);
      return;
    }
    if (route.kind === "research") {
      const conn = await connect();
      try {
        const pass = await loadResearchPass(conn, req.url ?? "/");
        const notice = pass && queryParam(req.url ?? "/", "run") ? null : (researchNotice(req.url ?? "/") ?? missingRunNotice(req.url ?? "/"));
        const html = await renderResearch(conn, token, notice, pass);
        send(res, 200, html, req.method === "HEAD", true);
      } finally {
        await conn.end();
      }
      return;
    }
    const conn = await connect();
    try {
      const html = await renderRoute(conn, route, role, collectWrites);
      send(res, 200, html, req.method === "HEAD", formsFor(route.kind));
    } finally {
      await conn.end();
    }
  } catch (err) {
    if (res.headersSent) return;
    if (isNotFound(err)) {
      send(res, 404, renderMessage("未找到", "没有这条记录。", nav, role), req.method === "HEAD", false);
      return;
    }
    const message = err instanceof Error ? err.message : String(err);
    send(res, 500, renderMessage("读取失败", message, nav, role), req.method === "HEAD", false);
  }
}

async function handleSubmit(
  req: IncomingMessage,
  res: ServerResponse,
  connect: () => Promise<Connection>,
  runner: UiRunner,
  token: string,
  state: { active: ActiveJob | null },
  origin: string,
  forms: boolean
): Promise<void> {
  const fail = (status: number, heading: string, message: string) => {
    send(res, status, renderMessage(heading, message, "searches", "collect"), false, forms);
  };
  let owned = false;
  let tracked = false;
  let conn: Connection | undefined;
  try {
    const body = await readBody(req, MAX_BODY_BYTES);
    if (body == null) {
      fail(400, "无法提交", "提交内容过长。");
      return;
    }
    const decision = checkSubmission({
      contentType: headerValue(req.headers["content-type"]),
      origin: headerValue(req.headers.origin),
      expectedOrigin: origin,
      body,
      expectedToken: token,
    });
    if (!decision.ok) {
      fail(decision.status, decision.status === 403 ? "提交被拒绝" : "无法提交", decision.message);
      return;
    }
    if (state.active) {
      const message = state.active.kind === "comments" ? "已有评论采集在进行。" : "已有搜索在进行。";
      fail(409, message.replace("。", ""), message);
      return;
    }
    state.active = { kind: "search", batchId: null, noteId: null, stop: false };
    owned = true;
    let client: CollectClient;
    try {
      client = await runner.getClient();
    } catch {
      fail(400, "无法读取本机登录状态", "无法读取本机登录状态。");
      return;
    }
    conn = await connect();
    const started = pending<{ batchId: number; taskId: number }>();
    const run = (runner.runCollect ?? runCollect)(collectDeps(runner, client, conn, state, started), decision.request);
    tracked = true;
    const held = conn;
    void run.finally(() => {
      state.active = null;
      return held.end().catch(() => undefined);
    });
    void run.then(
      () => {
        if (!started.done()) started.reject(new Error("Search ended before it was recorded."));
      },
      (err: unknown) => {
        if (!started.done()) started.reject(err);
      }
    );
    const ids = await started.promise;
    send(res, 303, renderMessage("正在打开", "正在打开这次搜索。", "searches", "collect"), false, forms, {
      location: `/searches/${ids.batchId}`,
    });
  } catch {
    if (!res.headersSent) fail(500, "搜索没有开始", "搜索没有开始。");
  } finally {
    if (owned && !tracked) {
      state.active = null;
      await conn?.end().catch(() => undefined);
    }
  }
}

async function handleCommentCollect(
  req: IncomingMessage,
  res: ServerResponse,
  connect: () => Promise<Connection>,
  runner: UiRunner,
  token: string,
  state: { active: ActiveJob | null },
  origin: string,
  noteId: string
): Promise<void> {
  const fail = (status: number, message: string) => {
    send(res, status, renderMessage(status === 403 ? "提交被拒绝" : "无法采集", message, "searches", "collect"), false, true);
  };
  const body = await readBody(req, MAX_BODY_BYTES);
  if (body == null) {
    fail(400, "提交内容过长。");
    return;
  }
  const opened = readForm({
    contentType: headerValue(req.headers["content-type"]),
    origin: headerValue(req.headers.origin),
    expectedOrigin: origin,
    body,
    expectedToken: token,
  });
  if (!opened.ok) {
    fail(opened.status, opened.message);
    return;
  }
  const decision = parseCommentAction(opened.fields);
  if (!decision.ok) {
    fail(decision.status, decision.message);
    return;
  }
  if (decision.action.kind === "stop") {
    if (state.active?.kind === "comments" && state.active.noteId === noteId) state.active.stop = true;
    redirect(res, `/notes/${encodeURIComponent(noteId)}`);
    return;
  }
  if (state.active) {
    fail(409, state.active.kind === "comments" ? "已有评论采集在进行。" : "已有搜索在进行。");
    return;
  }
  let client: CollectClient;
  try {
    client = await runner.getClient();
  } catch {
    fail(400, "无法读取本机登录状态。");
    return;
  }
  const conn = await connect();
  const note = await findStoredNoteById(conn, noteId);
  if (!note) {
    await conn.end();
    send(res, 404, renderMessage("未找到", "没有这条笔记。", "searches", "collect"), false, true);
    return;
  }
  const action = decision.action;
  state.active = { kind: "comments", batchId: null, noteId, stop: false };
  const held = conn;
  const run = collectNoteComments(
    {
      client: client as CommentPageClient,
      conn: held,
      ownBatch: true,
      paceMs: runner.sleep ? 0 : DEFAULT_COMMENT_PACE_MS,
      sleep: runner.sleep,
      log: () => undefined,
      shouldStop: () => state.active?.kind === "comments" && state.active.stop,
    },
    {
      notePk: note.notePk,
      noteId: note.noteId,
      xsecToken: note.xsecToken ?? "",
      mode: action.mode,
      reason: action.reason,
      availableCount: note.availableCount,
      autoExtend: false,
    }
  );
  void run.finally(() => {
    if (state.active?.kind === "comments" && state.active.noteId === noteId) state.active = null;
    return held.end().catch(() => undefined);
  });
  redirect(res, `/notes/${encodeURIComponent(noteId)}`);
}

async function renderStoredNote(
  conn: Connection,
  noteId: string,
  token: string | null,
  active: ActiveJob | null,
  role: ConsoleRole
): Promise<string> {
  const report = await loadStats(conn);
  const notes = await loadNoteLabels(conn);
  const note = notes.find((item) => item.noteId === noteId);
  const stat = report.notes.find((item) => item.noteId === noteId);
  if (!note || !stat) throw new Error(`Note ${noteId} was not found.`);
  if (role !== "collect") return renderNotePage(note, stat, undefined, role);
  const stored = await findStoredNoteById(conn, noteId);
  const collection = stored ? await loadCommentCollection(conn, stored.notePk) : null;
  const runs = stored ? await listCommentRuns(conn, stored.notePk, 8) : [];
  const collected = stored ? await countStoredComments(conn, stored.notePk) : 0;
  return renderNotePage(note, stat, {
    token,
    comments: {
      status: collection?.status ?? "not_started",
      mode: collection?.mode ?? null,
      collectedCount: collection?.collectedCount ?? collected,
      availableCount: collection?.availableCount ?? stat.heat.commentCount,
      reason: collection?.reason ?? null,
      lastCollectionAt: collection?.lastCollectionAt ?? null,
      suggestExtended: collection?.suggestExtended ?? false,
      suggestReason: collection?.suggestReason ?? null,
      errorMessage: collection?.errorMessage ?? null,
      running: active?.kind === "comments" && active.noteId === noteId,
      runs: runs.map((run) => ({
        id: run.id,
        mode: run.mode,
        reason: run.reason,
        status: run.status,
        newCount: run.newCount,
        collectedCount: run.collectedCount,
        pagesFetched: run.pagesFetched,
        replyPages: run.replyPages,
        startedAt: run.startedAt,
        errorMessage: run.errorMessage,
      })),
    },
  }, role);
}

function collectDeps(
  runner: UiRunner,
  client: CollectClient,
  conn: Connection,
  state: { active: ActiveJob | null },
  started: Pending<{ batchId: number; taskId: number }>
): CollectDeps {
  return {
    client,
    conn,
    sleep: runner.sleep,
    log: () => undefined,
    onStarted(batchId, taskId) {
      if (state.active) state.active.batchId = batchId;
      started.resolve({ batchId, taskId });
    },
  };
}

async function handleResearch(
  req: IncomingMessage,
  res: ServerResponse,
  connect: () => Promise<Connection>,
  token: string,
  origin: string
): Promise<void> {
  const json = acceptsJson(req);
  const settle = (location: string) => {
    if (json) sendJson(res, 200, { ok: true, location });
    else redirect(res, location, "research");
  };
  const fail = (status: number, message: string) => {
    if (json) sendJson(res, status, { ok: false, message });
    else send(res, status, renderMessage(status === 403 ? "提交被拒绝" : "无法整理", message, "research", "research"), false, true);
  };
  const body = await readBody(req, MAX_BODY_BYTES);
  if (body == null) {
    fail(400, "提交内容过长。");
    return;
  }
  const opened = readForm({
    contentType: headerValue(req.headers["content-type"]),
    origin: headerValue(req.headers.origin),
    expectedOrigin: origin,
    body,
    expectedToken: token,
  });
  if (!opened.ok) {
    fail(opened.status, opened.message);
    return;
  }
  const decision = parseResearch(opened.fields);
  if (!decision.ok) {
    fail(decision.status, decision.message);
    return;
  }
  const conn = await connect();
  try {
    if (decision.action.kind === "signals") {
      const result = await runRuleSignals(conn);
      settle(`/research?run=${result.runId}`);
      return;
    }
    if (decision.action.kind === "analyze") {
      let config: ReturnType<typeof readAiConfig>;
      try {
        config = readAiConfig();
      } catch (err) {
        fail(400, err instanceof Error ? err.message : "模型尚未配置。");
        return;
      }
      const limit = decision.action.limit || DEFAULT_ANALYZE_LIMIT;
      if (!decision.action.run) {
        const html = await renderResearch(conn, token, null, await loadResearchPass(conn, "/"));
        send(res, 200, html, false, true);
        return;
      }
      const result = await runAiExtract(conn, createHttpProvider(config), {
        noteIds: [],
        limit,
        promptVersion: config.promptVersion,
      });
      settle(
        researchQuery({
          done: "analyze",
          inserted: result.inserted,
          skipped: result.skipped,
          rejected: result.rejected,
          status: result.status,
        })
      );
      return;
    }
    if (decision.action.kind === "link") {
      const linked = await linkDemand(conn, decision.action);
      settle(`/demands/${linked.demandId}`);
      return;
    }
    if (decision.action.kind === "promote") {
      const linked = await promoteCandidate(conn, decision.action);
      settle(`/demands/${linked.demandId}`);
      return;
    }
    if (decision.action.kind === "merge-candidates") {
      const linked = await mergeCandidates(conn, decision.action);
      settle(`/demands/${linked.demandId}`);
      return;
    }
    if (decision.action.kind === "link-candidate") {
      await linkCandidateToDemand(conn, decision.action.candidateId, decision.action.demandId);
      settle(`/demands/${decision.action.demandId}`);
      return;
    }
    if (decision.action.kind === "defer-candidate" || decision.action.kind === "exclude-candidate") {
      await setCandidateReview(conn, decision.action.candidateId, decision.action.kind === "defer-candidate" ? "deferred" : "rejected");
      settle("/research?section=demands");
      return;
    }
    if (decision.action.kind === "edit-candidate") {
      await editCandidate(conn, decision.action);
      settle("/research?section=demands");
      return;
    }
    if (decision.action.kind === "author-expression") {
      const expression = parseAuthorExpression(decision.action.expression);
      if (!expression) {
        fail(400, "请选择作者表达类型。");
        return;
      }
      await setAuthorExpression(conn, decision.action.candidateId, expression);
      settle("/research?section=demands");
      return;
    }
    if (decision.action.kind === "suggestion") {
      const decided = await decideMergeSuggestion(conn, decision.action);
      settle(decided.demandId == null ? "/research?section=demands" : `/demands/${decided.demandId}`);
      return;
    }
    if (decision.action.kind === "research-status") {
      const status = parseResearchStatus(decision.action.researchStatus);
      if (!status) {
        fail(400, "研究状态不正确。");
        return;
      }
      await setResearchStatus(conn, decision.action.demandId, status);
      settle(`/demands/${decision.action.demandId}`);
      return;
    }
    if (decision.action.kind === "clear") {
      if (!decision.action.confirm) {
        send(res, 200, renderClearConfirm(token, "research"), false, true);
        return;
      }
      await clearAnalysisData(conn);
      settle("/settings?done=clear");
      return;
    }
    const id = await createOpportunity(conn, decision.action);
    settle(`/opportunities/${id}`);
  } catch (err) {
    if (!res.headersSent) fail(400, decision.action.kind === "clear" ? "清空没有完成。" : researchError(err));
  } finally {
    await conn.end();
  }
}

async function renderResearch(
  conn: Connection,
  token: string,
  notice: string | null,
  pass: RulePassReport | null
): Promise<string> {
  const model = await loadResearchModel(conn, notice, pass);
  return renderResearchPage({ token, ...model });
}

async function loadResearchPass(conn: Connection, raw: string): Promise<RulePassReport | null> {
  if (queryParam(raw, "run") != null) return loadRulePass(conn, raw);
  const [rows] = await conn.query<Array<RowDataPacket & { input_note: string | null }>>(
    `SELECT input_note FROM analysis_runs
     WHERE kind = 'rule_signal' AND input_note IS NOT NULL
     ORDER BY id DESC LIMIT 1`
  );
  return readRulePass(rows[0]?.input_note);
}

async function loadRulePass(conn: Connection, raw: string): Promise<RulePassReport | null> {
  const run = queryParam(raw, "run");
  if (run == null || !/^\d+$/.test(run)) return null;
  const id = Number(run);
  if (!Number.isSafeInteger(id)) return null;
  const [rows] = await conn.query<Array<RowDataPacket & { input_note: string | null }>>(
    `SELECT input_note FROM analysis_runs WHERE id = ? AND kind = 'rule_signal'`,
    [id]
  );
  return readRulePass(rows[0]?.input_note);
}

function missingRunNotice(raw: string): string | null {
  const run = queryParam(raw, "run");
  return run != null && /^\d+$/.test(run) ? "没有找到这一轮规则抽取。" : null;
}

function queryParam(raw: string, name: string): string | null {
  try {
    return new URL(raw, "http://127.0.0.1").searchParams.get(name);
  } catch {
    return null;
  }
}

function researchNotice(raw: string): string | null {
  let params: URLSearchParams;
  try {
    params = new URL(raw, "http://127.0.0.1").searchParams;
  } catch {
    return null;
  }
  const done = params.get("done");
  const inserted = countParam(params.get("inserted"));
  const skipped = countParam(params.get("skipped"));
  const rejected = countParam(params.get("rejected"));
  if (inserted == null || skipped == null || rejected == null) return null;
  if (done === "signals") return `规则抽取完成。新写入 ${inserted} 条，跳过 ${skipped} 条，拒绝 ${rejected} 条。`;
  if (done === "analyze") {
    const status = params.get("status");
    const label = status === "succeeded" ? "完成" : status === "partial" ? "部分完成" : status === "failed" ? "失败" : null;
    if (!label) return null;
    return `模型抽取${label}。这一批新写入 ${inserted} 条，跳过 ${skipped} 条，拒绝 ${rejected} 条。不是需求和待确认列在模型抽取下面。`;
  }
  return null;
}

function countParam(raw: string | null): number | null {
  if (raw == null || !/^\d+$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : null;
}

function researchQuery(args: {
  done: "signals" | "analyze";
  inserted: number;
  skipped: number;
  rejected: number;
  status?: string;
}): string {
  const params = new URLSearchParams({
    done: args.done,
    inserted: String(args.inserted),
    skipped: String(args.skipped),
    rejected: String(args.rejected),
  });
  if (args.status) params.set("status", args.status);
  return `/research?${params.toString()}`;
}

function researchError(err: unknown): string {
  const message = err instanceof Error ? err.message : "";
  if (/[\u4e00-\u9fff]/.test(message)) return message;
  if (message.includes("must not be empty")) return "请填写标题。";
  if (message.includes("at least one")) return "请至少带上一条抽取。";
  if (message.includes("was not found")) return "没有找到对应的抽取或需求。";
  if (message.includes("is not open")) return "这条需求不是开放状态。";
  if (message.includes("already linked")) return "这些抽取里有的已经连到需求上。";
  return "这次整理没有完成。";
}

function redirect(res: ServerResponse, location: string, role: ConsoleRole = "research"): void {
  const nav = location.startsWith("/settings")
    ? "settings"
    : location.startsWith("/opportunities")
      ? "opportunities"
      : role === "collect"
        ? "searches"
        : "research";
  const message = role === "collect" ? "正在打开采集页面。" : "正在打开整理结果。";
  send(res, 303, renderMessage("正在打开", message, nav, role), false, true, { location });
}

function clearDoneNotice(raw: string, role: ConsoleRole): string | null {
  if (queryParam(raw, "done") !== "clear") return null;
  return role === "collect"
    ? "采集数据已清空。搜索、笔记和评论都已删除。"
    : "研究数据已清空。笔记、评论和搜索记录还在。";
}

function routeVisible(role: ConsoleRole, route: Route): boolean {
  if (role === "collect") {
    return (
      route.kind === "home" ||
      route.kind === "searches" ||
      route.kind === "search" ||
      route.kind === "search-new" ||
      route.kind === "note" ||
      route.kind === "settings"
    );
  }
  return route.kind !== "search-new";
}

async function handleCollectClear(
  req: IncomingMessage,
  res: ServerResponse,
  connect: () => Promise<Connection>,
  token: string,
  origin: string,
  state: { active: ActiveJob | null }
): Promise<void> {
  const fail = (status: number, message: string) => {
    send(res, status, renderMessage(status === 403 ? "提交被拒绝" : "无法清空", message, "settings", "collect"), false, true);
  };
  const body = await readBody(req, MAX_BODY_BYTES);
  if (body == null) {
    fail(400, "提交内容过长。");
    return;
  }
  const opened = readForm({
    contentType: headerValue(req.headers["content-type"]),
    origin: headerValue(req.headers.origin),
    expectedOrigin: origin,
    body,
    expectedToken: token,
  });
  if (!opened.ok) {
    fail(opened.status, opened.message);
    return;
  }
  if (opened.fields.get("step")?.trim() !== "clear") {
    fail(400, "无法识别这次清空。");
    return;
  }
  if (opened.fields.get("confirm") !== "yes") {
    send(res, 200, renderClearConfirm(token, "collect"), false, true);
    return;
  }
  if (state.active) {
    fail(400, state.active.kind === "comments" ? "评论采集还在进行，先停掉再清空。" : "这次搜索还在进行，先停掉再清空。");
    return;
  }
  const conn = await connect();
  try {
    await clearCollectData(conn);
    redirect(res, "/settings?done=clear", "collect");
  } catch (err) {
    if (!res.headersSent) fail(400, err instanceof CollectInUseError ? err.message : "清空没有完成。");
  } finally {
    await conn.end();
  }
}

type Route =
  | { kind: "home" }
  | { kind: "research" }
  | { kind: "settings" }
  | { kind: "opportunities" }
  | { kind: "opportunity"; id: number }
  | { kind: "demand"; id: number }
  | { kind: "note"; noteId: string }
  | { kind: "searches" }
  | { kind: "search-new" }
  | { kind: "search"; id: number };

async function renderRoute(conn: Connection, route: Route, role: ConsoleRole, collectWrites: boolean): Promise<string> {
  if (route.kind === "home" || route.kind === "searches") {
    if (role === "collect" || route.kind === "searches") {
      return renderSearchList(await loadSearchBatches(conn), role === "collect" && collectWrites, role);
    }
    const report = await loadStats(conn);
    const notes = await loadNoteLabels(conn);
    return renderOverview(report, notes);
  }
  if (route.kind === "opportunities") return renderOpportunityList(await loadOpportunitySummaries(conn));
  if (route.kind === "opportunity") {
    const view = await loadOpportunity(conn, route.id);
    return renderOpportunityPage(view, await loadDemandTitle(conn, view.demandId));
  }
  if (route.kind === "demand") {
    const detail = await showDemand(conn, route.id);
    const notes = await loadNoteLabels(conn);
    return renderDemandPage(detail, notes);
  }
  if (route.kind === "search") {
    const detail = await loadSearchBatch(conn, route.id);
    if (!detail) throw new Error(`Batch ${route.id} was not found.`);
    return renderSearchDetail(detail, role);
  }
  if (route.kind !== "note") throw new Error("Page was not found.");
  const report = await loadStats(conn);
  const notes = await loadNoteLabels(conn);
  const note = notes.find((item) => item.noteId === route.noteId);
  const stat = report.notes.find((item) => item.noteId === route.noteId);
  if (!note || !stat) throw new Error(`Note ${route.noteId} was not found.`);
  return renderNotePage(note, stat);
}

function matchRoute(pathname: string): Route | null {
  if (pathname === "/") return { kind: "home" };
  if (pathname === "/research") return { kind: "research" };
  if (pathname === "/settings") return { kind: "settings" };
  if (pathname === "/opportunities") return { kind: "opportunities" };
  if (pathname === "/searches") return { kind: "searches" };
  if (pathname === "/searches/new") return { kind: "search-new" };
  const opportunity = /^\/opportunities\/([1-9]\d*)$/.exec(pathname);
  if (opportunity) return idRoute("opportunity", opportunity[1]!);
  const demand = /^\/demands\/([1-9]\d*)$/.exec(pathname);
  if (demand) return idRoute("demand", demand[1]!);
  const search = /^\/searches\/([1-9]\d*)$/.exec(pathname);
  if (search) return idRoute("search", search[1]!);
  const note = /^\/notes\/([A-Za-z0-9_-]{1,64})$/.exec(pathname);
  if (note) return { kind: "note", noteId: note[1]! };
  return null;
}

function idRoute(kind: "opportunity" | "demand" | "search", raw: string): Route | null {
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id > 2147483647) return null;
  return { kind, id };
}

function pathnameOf(raw: string): string | null {
  if (raw.includes("\\") || raw.includes("\0")) return null;
  try {
    const url = new URL(raw, "http://127.0.0.1");
    return url.pathname;
  } catch {
    return null;
  }
}

function isNotFound(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /was not found/i.test(message);
}

function headerValue(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0];
  return value;
}

function readBody(req: IncomingMessage, limit: number): Promise<string | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = (value: string | null) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    req.on("data", (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buf.length;
      if (size > limit) {
        req.destroy();
        finish(null);
        return;
      }
      chunks.push(buf);
    });
    req.on("end", () => finish(Buffer.concat(chunks).toString("utf8")));
    req.on("error", () => finish(null));
  });
}

interface Pending<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
  done: () => boolean;
}

function pending<T>(): Pending<T> {
  let settled = false;
  let resolvePromise!: (value: T) => void;
  let rejectPromise!: (err: unknown) => void;
  const promise = new Promise<T>((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });
  return {
    promise,
    resolve(value) {
      if (settled) return;
      settled = true;
      resolvePromise(value);
    },
    reject(err) {
      if (settled) return;
      settled = true;
      rejectPromise(err);
    },
    done: () => settled,
  };
}

async function researchReady(connect: () => Promise<Connection>, route: Route): Promise<boolean> {
  if (
    route.kind === "home" ||
    route.kind === "research" ||
    route.kind === "settings" ||
    route.kind === "opportunities" ||
    route.kind === "searches"
  ) {
    return true;
  }
  const conn = await connect();
  try {
    if (route.kind === "note") {
      const notes = await loadNoteLabels(conn);
      return notes.some((note) => note.noteId === route.noteId);
    }
    if (route.kind === "demand") {
      await showDemand(conn, route.id);
      return true;
    }
    if (route.kind === "opportunity") {
      await loadOpportunity(conn, route.id);
      return true;
    }
    if (route.kind === "search") return (await loadSearchBatch(conn, route.id)) != null;
    return false;
  } catch (err) {
    if (isNotFound(err)) return false;
    throw err;
  } finally {
    await conn.end();
  }
}

async function handleResearchApi(
  req: IncomingMessage,
  res: ServerResponse,
  connect: () => Promise<Connection>,
  token: string,
  pathname: string
): Promise<void> {
  const head = req.method === "HEAD";
  if (pathname === "/api/session") {
    sendJson(res, 200, { token }, head);
    return;
  }
  if (pathname === "/api/settings") {
    sendJson(res, 200, { notice: clearDoneNotice(req.url ?? "/", "research") }, head);
    return;
  }
  const conn = await connect();
  try {
    if (pathname === "/api/overview") {
      sendJson(res, 200, await overviewDocument(conn), head);
      return;
    }
    if (pathname === "/api/research") {
      const raw = req.url ?? "/api/research";
      const pass = await loadResearchPass(conn, raw);
      const notice = pass && queryParam(raw, "run") ? null : (researchNotice(raw) ?? missingRunNotice(raw));
      sendJson(res, 200, await researchDocument(conn, notice, pass), head);
      return;
    }
    if (pathname === "/api/opportunities") {
      sendJson(res, 200, await opportunityListDocument(conn), head);
      return;
    }
    if (pathname === "/api/searches") {
      sendJson(res, 200, await searchListDocument(conn), head);
      return;
    }
    const note = /^\/api\/notes\/([A-Za-z0-9_-]{1,64})$/.exec(pathname);
    if (note) {
      const document = await noteDocument(conn, note[1]!);
      if (!document) sendJson(res, 404, { ok: false, message: "没有这条记录。" }, head);
      else sendJson(res, 200, document, head);
      return;
    }
    const demand = /^\/api\/demands\/([1-9]\d*)$/.exec(pathname);
    if (demand) {
      const id = apiId(demand[1]!);
      if (id == null) {
        sendJson(res, 404, { ok: false, message: "没有这条记录。" }, head);
        return;
      }
      sendJson(res, 200, await demandDocument(conn, id), head);
      return;
    }
    const opportunity = /^\/api\/opportunities\/([1-9]\d*)$/.exec(pathname);
    if (opportunity) {
      const id = apiId(opportunity[1]!);
      if (id == null) {
        sendJson(res, 404, { ok: false, message: "没有这条记录。" }, head);
        return;
      }
      sendJson(res, 200, await opportunityDocument(conn, id), head);
      return;
    }
    const search = /^\/api\/searches\/([1-9]\d*)$/.exec(pathname);
    if (search) {
      const id = apiId(search[1]!);
      const document = id == null ? null : await searchDocument(conn, id);
      if (!document) sendJson(res, 404, { ok: false, message: "没有这条记录。" }, head);
      else sendJson(res, 200, document, head);
      return;
    }
    sendJson(res, 404, { ok: false, message: "没有这个页面。" }, head);
  } catch (err) {
    if (res.headersSent) return;
    if (isNotFound(err)) {
      sendJson(res, 404, { ok: false, message: "没有这条记录。" }, head);
      return;
    }
    const message = err instanceof Error ? err.message : String(err);
    sendJson(res, 500, { ok: false, message }, head);
  } finally {
    await conn.end();
  }
}

function apiId(raw: string): number | null {
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id > 2147483647) return null;
  return id;
}

function acceptsJson(req: IncomingMessage): boolean {
  const accept = headerValue(req.headers.accept) ?? "";
  return accept.includes("application/json");
}

function researchBundlePath(): string | null {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(here, "assets", "research.js"),
    join(process.cwd(), "dist", "opc", "ui", "assets", "research.js"),
  ];
  return candidates.find((path) => existsSync(path)) ?? null;
}

function serveResearchBundle(res: ServerResponse, head: boolean): void {
  const path = researchBundlePath();
  if (!path) {
    send(res, 404, renderMessage("未找到", "研究台页面还没有打包。", "home", "research"), head, false);
    return;
  }
  const body = readFileSync(path);
  res.writeHead(200, {
    "content-type": "text/javascript; charset=utf-8",
    "content-length": head ? 0 : body.length,
    "cache-control": "no-store",
    "content-security-policy": "default-src 'none'; base-uri 'none'; frame-ancestors 'none'",
    "x-content-type-options": "nosniff",
    "referrer-policy": "same-origin",
  });
  res.end(head ? undefined : body);
}

const RESEARCH_SHELL = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>需求研究</title>
<style>html,body,#root{margin:0;height:100%}body{background:#f5f5f5}</style>
</head>
<body>
<div id="root"></div>
<script src="/assets/research.js"></script>
</body>
</html>`;

function sendShell(res: ServerResponse, head: boolean): void {
  const body = Buffer.from(RESEARCH_SHELL, "utf8");
  res.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "content-length": head ? 0 : body.length,
    "cache-control": "no-store",
    "content-security-policy":
      "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src data:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    "x-content-type-options": "nosniff",
    "referrer-policy": "same-origin",
  });
  res.end(head ? undefined : body);
}

function sendJson(res: ServerResponse, status: number, value: unknown, head = false): void {
  const body = Buffer.from(JSON.stringify(value), "utf8");
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": head ? 0 : body.length,
    "cache-control": "no-store",
    "content-security-policy": "default-src 'none'; base-uri 'none'; frame-ancestors 'none'",
    "x-content-type-options": "nosniff",
    "referrer-policy": "same-origin",
  });
  res.end(head ? undefined : body);
}

function send(
  res: ServerResponse,
  status: number,
  html: string,
  head = false,
  forms = false,
  extra: Record<string, string> = {}
): void {
  const body = Buffer.from(html, "utf8");
  const formAction = forms ? "form-action 'self'" : "form-action 'none'";
  res.writeHead(status, {
    ...extra,
    "content-type": "text/html; charset=utf-8",
    "content-length": head ? 0 : body.length,
    "cache-control": "no-store",
    "content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; ${formAction}; frame-ancestors 'none'`,
    "x-content-type-options": "nosniff",
    "referrer-policy": "same-origin",
  });
  res.end(head ? undefined : body);
}
