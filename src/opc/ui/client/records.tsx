import { Alert, Button, Descriptions, Select, Space, Tabs, Tag, Tooltip, Typography, message } from "antd";
import { useState } from "react";
import { postResearch } from "./api.js";
import {
  clock,
  heatText,
  labelOrigin,
  labelOutcome,
  labelStatus,
  labelValidationKind,
  RESEARCH_STATUSES,
} from "../research-labels.js";
import { useDocument } from "./use-document.js";
import { Clip, DataTable, OpenLink, PageHeading, Panel } from "./widgets.js";

interface Heat {
  liked: number | null;
  collected: number | null;
  commentCount: number | null;
  shares: number | null;
}

interface NoteDocument {
  noteId: string;
  title: string;
  body: string | null;
  webUrl: string | null;
  stat: {
    time: string;
    timeBasis: string;
    commenterProblems: number;
    authorProblems: number;
    paymentSignals: number;
    seekingYes: number;
    heat: Heat;
    trend: string;
  };
}

export function NotePage({ noteId }: { noteId: string }) {
  const { data, error, loading } = useDocument<NoteDocument>(`/api/notes/${encodeURIComponent(noteId)}`);
  if (loading && !data) return <Panel>正在读取。</Panel>;
  if (error || !data) return <Panel>{error || "没有这条记录。"}</Panel>;
  const stat = data.stat;
  return (
    <>
      <PageHeading title={data.title}>
        笔记 {data.noteId} · {stat.timeBasis === "published_at" ? "发布时间" : "首次见到"} {clock(stat.time)}
      </PageHeading>
      <Panel>
        <Space direction="vertical" size={16} style={{ width: "100%" }}>
          <OpenLink href={data.webUrl}>打开笔记页面</OpenLink>
          <Descriptions bordered size="small" column={{ xs: 1, sm: 2, lg: 4 }}>
            <Descriptions.Item label="评论者问题">{stat.commenterProblems}</Descriptions.Item>
            <Descriptions.Item label="作者自述">{stat.authorProblems}</Descriptions.Item>
            <Descriptions.Item label="付费信号">{stat.paymentSignals}</Descriptions.Item>
            <Descriptions.Item label="主动寻找">{stat.seekingYes}</Descriptions.Item>
            <Descriptions.Item label="点赞">{heatText(stat.heat.liked)}</Descriptions.Item>
            <Descriptions.Item label="收藏">{heatText(stat.heat.collected)}</Descriptions.Item>
            <Descriptions.Item label="评论">{heatText(stat.heat.commentCount)}</Descriptions.Item>
            <Descriptions.Item label="分享">{heatText(stat.heat.shares)}</Descriptions.Item>
          </Descriptions>
          <Typography.Paragraph type="secondary" style={{ margin: 0 }}>
            趋势 {stat.trend}
          </Typography.Paragraph>
          <Typography.Title level={5} style={{ margin: 0 }}>
            正文
          </Typography.Title>
          {data.body ? <Typography.Paragraph style={{ whiteSpace: "pre-wrap", margin: 0 }}>{data.body}</Typography.Paragraph> : <Typography.Text type="secondary">没有正文。</Typography.Text>}
        </Space>
      </Panel>
    </>
  );
}

interface DemandDocument {
  id: number;
  title: string;
  statement: string | null;
  status: string;
  researchStatus: string;
  domain: string | null;
  mergedIntoId: number | null;
  sourceCount: number;
  problem: string | null;
  targetUser: string | null;
  scenario: string | null;
  desiredOutcome: string | null;
  currentSolution: string | null;
  solutionGap: string | null;
  lastResearchedAt: string | null;
  evidence: Array<{
    extractionId: number;
    quote: string | null;
    webUrl: string | null;
    noteId: string | null;
    noteTitle: string | null;
    commentId: string | null;
    linkedBy: string;
  }>;
}

export function DemandPage({ id }: { id: string }) {
  const { data, error, loading } = useDocument<DemandDocument>(`/api/demands/${id}`);
  const [status, setStatus] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  if (loading && !data) return <Panel>正在读取。</Panel>;
  if (error || !data) return <Panel>{error || "没有这条记录。"}</Panel>;
  const current = status ?? data.researchStatus;
  return (
    <>
      <PageHeading
        title={data.title}
        extra={
          <Space>
            <Select
              style={{ width: 180 }}
              value={current}
              options={RESEARCH_STATUSES.map((value) => ({ value, label: labelStatus(value) }))}
              onChange={setStatus}
            />
            <Button
              type="primary"
              loading={busy}
              onClick={() => {
                setBusy(true);
                postResearch({ step: "research-status", demand: String(data.id), research_status: current }).catch((err: unknown) => {
                  setBusy(false);
                  message.error(err instanceof Error ? err.message : "没有更新。");
                });
              }}
            >
              更新状态
            </Button>
          </Space>
        }
      >
        需求 {data.id} · {labelStatus(data.status)} · 研究 {labelStatus(data.researchStatus)}
        {data.domain ? ` · ${data.domain}` : ""} · 来源 {data.sourceCount}
      </PageHeading>
      <Panel>
        <Space direction="vertical" size={16} style={{ width: "100%" }}>
          {data.mergedIntoId != null ? <Alert type="info" showIcon message={<span>已合并到 <Typography.Link href={`/demands/${data.mergedIntoId}`}>需求 {data.mergedIntoId}</Typography.Link></span>} /> : null}
          {data.statement ? <Typography.Paragraph style={{ margin: 0 }}>{data.statement}</Typography.Paragraph> : null}
          <Descriptions bordered size="small" column={1}>
            <Descriptions.Item label="问题">{data.problem || "空"}</Descriptions.Item>
            <Descriptions.Item label="目标用户">{data.targetUser || "空"}</Descriptions.Item>
            <Descriptions.Item label="使用场景">{data.scenario || "空"}</Descriptions.Item>
            <Descriptions.Item label="期望结果">{data.desiredOutcome || "空"}</Descriptions.Item>
            <Descriptions.Item label="当前解决方式">{data.currentSolution || "空"}</Descriptions.Item>
            <Descriptions.Item label="现有方案缺口">{data.solutionGap || "空"}</Descriptions.Item>
            <Descriptions.Item label="最近研究">{data.lastResearchedAt ? clock(data.lastResearchedAt) : "尚未研究"}</Descriptions.Item>
          </Descriptions>
          <Typography.Title level={5} style={{ margin: 0 }}>
            证据
          </Typography.Title>
          <DataTable
            rows={data.evidence}
            rowKey="extractionId"
            columns={[
              { title: "引用", dataIndex: "quote", render: (value: string | null) => value || "无引用" },
              { title: "抽取", dataIndex: "extractionId", width: 88, render: (value: number) => `抽取 ${value}` },
              { title: "评论", dataIndex: "commentId", width: 120, render: (value: string | null) => value || "无" },
              {
                title: "笔记",
                render: (_v, row) => {
                  if (!row.noteId) return "无";
                  const title = row.noteTitle || row.noteId;
                  return (
                    <Clip text={title}>
                      <Typography.Link href={`/notes/${encodeURIComponent(row.noteId)}`}>{title}</Typography.Link>
                    </Clip>
                  );
                },
              },
              { title: "关联", width: 80, dataIndex: "linkedBy", render: (value: string) => (value === "human" ? "人工" : value) },
              { title: "原文", width: 100, render: (_v, row) => <OpenLink href={row.webUrl}>打开原文</OpenLink> },
            ]}
          />
        </Space>
      </Panel>
    </>
  );
}

interface OpportunityList {
  dimensions: Array<{ key: string; label: string }>;
  items: Array<{ id: number; demandId: number; demandTitle: string | null; title: string; status: string; scores: Array<number | null>; summaryText: string }>;
}

export function OpportunityListPage() {
  const { data, error, loading } = useDocument<OpportunityList>("/api/opportunities");
  if (loading && !data) return <Panel>正在读取。</Panel>;
  if (error || !data) return <Panel>{error || "读取失败。"}</Panel>;
  return (
    <>
      <PageHeading title="机会">每一行是一个机会。空分表示未知，不按 0 分计算。还没有机会时，先到整理页从已入库的笔记建成。</PageHeading>
      <Panel>
        <DataTable
          rows={data.items}
          rowKey="id"
          columns={[
            { title: "机会", dataIndex: "title", render: (value: string, row) => <Typography.Link href={`/opportunities/${row.id}`}>{value}</Typography.Link> },
            { title: "状态", dataIndex: "status", width: 100, render: (value: string) => <Tag>{labelStatus(value)}</Tag> },
            {
              title: "需求",
              render: (_v, row) => {
                const title = row.demandTitle || `需求 ${row.demandId}`;
                return <Clip text={title}><Typography.Link href={`/demands/${row.demandId}`}>{title}</Typography.Link></Clip>;
              },
            },
            { title: "汇总", dataIndex: "summaryText", width: 120, render: (value: string) => <SummaryText text={value} /> },
            {
              title: "评分",
              ellipsis: false,
              render: (_v, row) => (
                <div style={{ whiteSpace: "normal", lineHeight: 1.8 }}>
                  {data.dimensions.map((dimension, index) => (
                    <Tooltip key={dimension.key} title={dimension.label}>
                      <span style={{ display: "inline-block", marginRight: 10 }}>
                        {scoreShort(dimension.key)} {scoreText(row.scores[index] ?? null)}
                      </span>
                    </Tooltip>
                  ))}
                </div>
              ),
            },
          ]}
        />
      </Panel>
    </>
  );
}

interface OpportunityDocument {
  demandTitle: string | null;
  summaryText: string;
  view: {
    id: number;
    demandId: number;
    title: string;
    status: string;
    summary: string | null;
    dimensions: Array<{
      dimension: string;
      label: string;
      adopted: { score: number | null; origin: string | null; rationale: string | null };
      objective: { score: number | null; rationale: string } | null;
      model: { score: number | null; rationale: string } | null;
      history: Array<{ origin: string; score: number | null; rationale: string }>;
    }>;
    validations: Array<{ id: number; kind: string; happenedAt: string; summary: string; outcome: string | null }>;
  };
}

export function OpportunityPage({ id }: { id: string }) {
  const { data, error, loading } = useDocument<OpportunityDocument>(`/api/opportunities/${id}`);
  if (loading && !data) return <Panel>正在读取。</Panel>;
  if (error || !data) return <Panel>{error || "没有这条记录。"}</Panel>;
  const view = data.view;
  return (
    <>
      <PageHeading title={view.title}>
        机会 {view.id} · {labelStatus(view.status)} · 需求{" "}
        <Typography.Link href={`/demands/${view.demandId}`}>{data.demandTitle || `需求 ${view.demandId}`}</Typography.Link>
      </PageHeading>
      <Panel>
        <Space direction="vertical" size={16} style={{ width: "100%" }}>
          {view.summary ? <Typography.Paragraph style={{ margin: 0 }}>{view.summary}</Typography.Paragraph> : null}
          <SummaryText text={data.summaryText} />
          <Tabs
            items={[
              {
                key: "scores",
                label: `评分 ${view.dimensions.length}`,
                children: (
                  <DataTable
                    rows={view.dimensions}
                    rowKey="dimension"
                    columns={[
                      { title: "维度", dataIndex: "label", width: 120 },
                      { title: "采用分", width: 72, render: (_v, row) => scoreText(row.adopted.score) },
                      { title: "采用来源", width: 88, render: (_v, row) => labelOrigin(row.adopted.origin) },
                      { title: "说明", render: (_v, row) => row.adopted.rationale || "没有客观规则，未人工填写。" },
                      {
                        title: "规则",
                        render: (_v, row) => sideScore("规则", row.objective, row.adopted.origin),
                      },
                      {
                        title: "模型",
                        render: (_v, row) => sideScore("模型", row.model, row.adopted.origin),
                      },
                      {
                        title: "历史",
                        render: (_v, row) =>
                          row.history.length === 0
                            ? "无"
                            : row.history.map((item) => `${scoreText(item.score)} ${labelOrigin(item.origin)} ${item.rationale}`).join("；"),
                      },
                    ]}
                  />
                ),
              },
              {
                key: "checks",
                label: `验证 ${view.validations.length}`,
                children: (
                  <DataTable
                    rows={view.validations}
                    rowKey="id"
                    columns={[
                      { title: "类型", dataIndex: "kind", render: (value: string) => labelValidationKind(value) },
                      { title: "时间", dataIndex: "happenedAt", render: (value: string) => clock(value) },
                      { title: "记录", dataIndex: "summary" },
                      { title: "判断", dataIndex: "outcome", render: (value: string | null) => labelOutcome(value) },
                    ]}
                  />
                ),
              },
            ]}
          />
        </Space>
      </Panel>
    </>
  );
}

function SummaryText({ text }: { text: string }) {
  const lack = text.includes("材料不足");
  return lack ? <Tag color="warning">材料不足</Tag> : <Typography.Paragraph style={{ margin: 0, whiteSpace: "pre-wrap" }}>{text}</Typography.Paragraph>;
}

function scoreText(score: number | null): string {
  return score == null ? "空" : String(score);
}

const SCORE_SHORT: Record<string, string> = {
  authenticity: "真实",
  intensity: "强度",
  audience: "规模",
  payment: "付费",
  competition: "竞争",
  gap: "缺口",
  delivery: "交付",
  viability: "商业",
};

function scoreShort(key: string): string {
  return SCORE_SHORT[key] || key;
}

function sideScore(
  name: string,
  row: { score: number | null; rationale: string } | null,
  adoptedOrigin: string | null
): string {
  if (!row) return "无";
  if ((name === "规则" && adoptedOrigin === "objective") || (name === "模型" && adoptedOrigin === "ai")) return "已记在采用分";
  return `${row.score == null ? "空" : row.score} ${row.rationale}`;
}
