import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { Connection } from "mysql2/promise";
import { linkDemand, listIdenticalProblems, showDemand } from "../analysis/cluster.js";
import { DEFAULT_ANALYZE_LIMIT, planAiExtract, runAiExtract } from "../analysis/extract.js";
import { createOpportunity, loadOpportunity } from "../analysis/opportunity.js";
import { createHttpProvider, readAiConfig } from "../analysis/provider.js";
import { loadStats } from "../analysis/stats.js";
import { runCollect, type CollectClient, type CollectDeps } from "../collect/collector.js";
import { runRuleSignals } from "../db/analysis-repo.js";
import { loadDemandTitle, loadNoteLabels, loadOpportunitySummaries, loadSearchBatch, loadSearchBatches } from "./read.js";
import {
  renderDemandPage,
  renderMessage,
  renderNotePage,
  renderOpportunityList,
  renderOpportunityPage,
  renderOverview,
  renderResearchPage,
  renderSearchDetail,
  renderSearchForm,
  renderSearchList,
  type ResearchPlan,
} from "./pages.js";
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

interface ActiveSearch {
  batchId: number | null;
}

export async function startUiServer(
  port: number,
  connect: () => Promise<Connection>,
  runner?: UiRunner
): Promise<UiServer> {
  const token = randomBytes(32).toString("hex");
  const state: { active: ActiveSearch | null } = { active: null };
  const server = createServer((req, res) => {
    void handle(req, res, connect, runner, token, state, boundOrigin(server));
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
  state: { active: ActiveSearch | null },
  originOf: () => string
): Promise<void> {
  const forms = runner != null;
  const pathname = pathnameOf(req.url ?? "/");
  const nav = pathname?.startsWith("/searches")
    ? "searches"
    : pathname === "/research" || pathname?.startsWith("/research/")
      ? "research"
      : "home";
  try {
    if (pathname == null) {
      send(res, 400, renderMessage("无法打开", "这个地址无法识别。", nav), req.method === "HEAD", forms);
      return;
    }
    if (req.method === "POST" && pathname === "/research") {
      await handleResearch(req, res, connect, token, originOf());
      return;
    }
    if (req.method === "POST" && pathname === "/searches") {
      if (!runner) {
        send(res, 405, renderMessage("不能写入", "这个页面只接受读取。"), false, forms);
        return;
      }
      await handleSubmit(req, res, connect, runner, token, state, originOf(), forms);
      return;
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      send(res, 405, renderMessage("不能写入", "这个页面只接受读取。"), false, forms);
      return;
    }
    const route = matchRoute(pathname);
    if (!route || (route.kind === "search-new" && !forms)) {
      send(res, 404, renderMessage("未找到", "没有这个页面。"), req.method === "HEAD", forms);
      return;
    }
    if (route.kind === "search-new") {
      send(res, 200, renderSearchForm(token), req.method === "HEAD", forms);
      return;
    }
    if (route.kind === "research") {
      const conn = await connect();
      try {
        const html = await renderResearch(conn, token, researchNotice(req.url ?? "/"), null);
        send(res, 200, html, req.method === "HEAD", true);
      } finally {
        await conn.end();
      }
      return;
    }
    const conn = await connect();
    try {
      const html = await renderRoute(conn, route, forms);
      send(res, 200, html, req.method === "HEAD", forms);
    } finally {
      await conn.end();
    }
  } catch (err) {
    if (res.headersSent) return;
    if (isNotFound(err)) {
      send(res, 404, renderMessage("未找到", "没有这条记录。", nav), req.method === "HEAD", forms);
      return;
    }
    const message = err instanceof Error ? err.message : String(err);
    send(res, 500, renderMessage("读取失败", message, nav), req.method === "HEAD", forms);
  }
}

async function handleSubmit(
  req: IncomingMessage,
  res: ServerResponse,
  connect: () => Promise<Connection>,
  runner: UiRunner,
  token: string,
  state: { active: ActiveSearch | null },
  origin: string,
  forms: boolean
): Promise<void> {
  const fail = (status: number, heading: string, message: string) => {
    send(res, status, renderMessage(heading, message, "searches"), false, forms);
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
      fail(409, "已有搜索在进行", "已有搜索在进行。");
      return;
    }
    state.active = { batchId: null };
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
    send(res, 303, renderMessage("正在打开", "正在打开这次搜索。", "searches"), false, forms, {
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

function collectDeps(
  runner: UiRunner,
  client: CollectClient,
  conn: Connection,
  state: { active: ActiveSearch | null },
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
  const fail = (status: number, message: string) => {
    send(res, status, renderMessage(status === 403 ? "提交被拒绝" : "无法整理", message, "research"), false, true);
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
      redirect(res, researchQuery({ done: "signals", inserted: result.inserted, skipped: result.skipped, rejected: result.rejected }));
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
        const plan = await planAiExtract(conn, {
          noteIds: [],
          limit,
          model: config.model,
          promptVersion: config.promptVersion,
        });
        const html = await renderResearch(conn, token, null, {
          items: plan.items.length,
          charCount: plan.charCount,
          skipped: plan.skipped,
          limit,
        });
        send(res, 200, html, false, true);
        return;
      }
      const result = await runAiExtract(conn, createHttpProvider(config), {
        noteIds: [],
        limit,
        promptVersion: config.promptVersion,
      });
      redirect(
        res,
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
      redirect(res, `/demands/${linked.demandId}`);
      return;
    }
    const id = await createOpportunity(conn, decision.action);
    redirect(res, `/opportunities/${id}`);
  } catch (err) {
    if (!res.headersSent) fail(400, researchError(err));
  } finally {
    await conn.end();
  }
}

async function renderResearch(
  conn: Connection,
  token: string,
  notice: string | null,
  plan: ResearchPlan | null
): Promise<string> {
  const report = await loadStats(conn);
  return renderResearchPage({
    token,
    groups: await listIdenticalProblems(conn),
    demands: report.demands,
    ai: aiReady(),
    notice,
    plan,
  });
}

function aiReady(): { ok: true; baseUrl: string; local: boolean } | { ok: false; message: string } {
  try {
    const config = readAiConfig();
    return { ok: true, baseUrl: config.baseUrl, local: config.local };
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : "模型尚未配置。" };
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
    return `模型抽取${label}。新写入 ${inserted} 条，跳过 ${skipped} 条，拒绝 ${rejected} 条。`;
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
  if (message.includes("must not be empty")) return "请填写标题。";
  if (message.includes("at least one")) return "请至少带上一条抽取。";
  if (message.includes("was not found")) return "没有找到对应的抽取或需求。";
  if (message.includes("is not open")) return "这条需求不是开放状态。";
  if (message.includes("already linked")) return "这些抽取里有的已经连到需求上。";
  return "这次整理没有完成。";
}

function redirect(res: ServerResponse, location: string): void {
  send(res, 303, renderMessage("正在打开", "正在打开整理结果。", "research"), false, true, { location });
}

type Route =
  | { kind: "home" }
  | { kind: "research" }
  | { kind: "opportunities" }
  | { kind: "opportunity"; id: number }
  | { kind: "demand"; id: number }
  | { kind: "note"; noteId: string }
  | { kind: "searches" }
  | { kind: "search-new" }
  | { kind: "search"; id: number };

async function renderRoute(conn: Connection, route: Route, forms: boolean): Promise<string> {
  if (route.kind === "home") {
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
  if (route.kind === "searches") return renderSearchList(await loadSearchBatches(conn), forms);
  if (route.kind === "search") {
    const detail = await loadSearchBatch(conn, route.id);
    if (!detail) throw new Error(`Batch ${route.id} was not found.`);
    return renderSearchDetail(detail);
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
