import { Card, Col, Row, Statistic, Tabs, Typography } from "antd";
import { heatText } from "../research-labels.js";
import { useDocument } from "./use-document.js";
import { Clip, DataTable, PageHeading, Panel } from "./widgets.js";

interface Heat {
  liked: number | null;
  collected: number | null;
  commentCount: number | null;
  shares: number | null;
}

interface OverviewNote {
  noteId: string;
  title: string;
  time: string;
  commenterProblems: number;
  authorProblems: number;
  paymentSignals: number;
  heat: Heat;
  trend: string;
}

interface Overview {
  summary: {
    commenterProblems: number;
    authorProblems: number;
    paymentSignals: number;
    seekingYes: number;
    seekingNo: number;
    seekingUnknown: number;
    demandsWithBoth: number;
    distinctNotes: number;
    skippedComments: number;
    rejected: number;
    stale: number;
  };
  keywords: Array<{ keywordId: number; keyword: string; noteCount: number; commenterProblems: number; authorProblems: number; paymentSignals: number; trend: string }>;
  notes: OverviewNote[];
  demands: Array<{ demandId: number; title: string; commentEvidence: number }>;
  unmerged: Array<{ problem: string; extractionIds: number[] }>;
}

export function OverviewPage() {
  const { data, error, loading } = useDocument<Overview>("/api/overview");
  if (loading && !data) return <Panel>正在读取。</Panel>;
  if (error || !data) return <Panel>{error || "读取失败。"}</Panel>;
  const summary = data.summary;
  return (
    <>
      <PageHeading title="总览">热度与需求信号分列。关键词按评论者问题从高到低排列，点赞不参与排序。本机只读。</PageHeading>
      <Row gutter={[12, 12]} style={{ marginBottom: 16 }}>
        <Stat label="去重笔记" value={summary.distinctNotes} />
        <Stat label="评论者问题" value={summary.commenterProblems} />
        <Stat label="作者自述" value={summary.authorProblems} />
        <Stat label="付费信号" value={summary.paymentSignals} />
        <Stat label="两边都出现" value={summary.demandsWithBoth} />
        <Stat label="已跳过评论" value={summary.skippedComments} />
      </Row>
      <Panel>
        <Tabs
          items={[
            {
              key: "keywords",
              label: `关键词 ${data.keywords.length}`,
              children: (
                <DataTable
                  rows={data.keywords}
                  rowKey="keywordId"
                  columns={[
                    { title: "关键词", dataIndex: "keyword" },
                    { title: "笔记", dataIndex: "noteCount", width: 80 },
                    { title: "评论者问题", dataIndex: "commenterProblems", width: 110 },
                    { title: "作者自述", dataIndex: "authorProblems", width: 100 },
                    { title: "付费信号", dataIndex: "paymentSignals", width: 100 },
                    { title: "趋势", dataIndex: "trend" },
                  ]}
                />
              ),
            },
            {
              key: "notes",
              label: `笔记 ${data.notes.length}`,
              children: (
                <DataTable
                  rows={data.notes}
                  rowKey="noteId"
                  columns={[
                    {
                      title: "笔记",
                      dataIndex: "title",
                      render: (_value, row) => {
                        const title = row.title || row.noteId;
                        return (
                          <div>
                            <Clip text={title}>
                              <Typography.Link href={`/notes/${encodeURIComponent(row.noteId)}`}>{title}</Typography.Link>
                            </Clip>
                            {row.title ? <Clip text={row.noteId}><span style={{ color: "#8c8c8c" }}>{row.noteId}</span></Clip> : null}
                          </div>
                        );
                      },
                    },
                    { title: "评论者问题", dataIndex: "commenterProblems", width: 110 },
                    { title: "作者自述", dataIndex: "authorProblems", width: 100 },
                    { title: "付费信号", dataIndex: "paymentSignals", width: 100 },
                    { title: "点赞", width: 80, render: (_v, row) => heatText(row.heat.liked) },
                    { title: "收藏", width: 80, render: (_v, row) => heatText(row.heat.collected) },
                    { title: "评论", width: 80, render: (_v, row) => heatText(row.heat.commentCount) },
                    { title: "分享", width: 80, render: (_v, row) => heatText(row.heat.shares) },
                    { title: "趋势", dataIndex: "trend" },
                  ]}
                />
              ),
            },
            {
              key: "demands",
              label: `需求 ${data.demands.length}`,
              children: (
                <DataTable
                  rows={data.demands}
                  rowKey="demandId"
                  columns={[
                    {
                      title: "需求",
                      width: 100,
                      render: (_v, row) => <Typography.Link href={`/demands/${row.demandId}`}>需求 {row.demandId}</Typography.Link>,
                    },
                    { title: "标题", dataIndex: "title" },
                    { title: "评论证据", dataIndex: "commentEvidence", width: 100, render: (value: number) => `评论证据 ${value}` },
                  ]}
                />
              ),
            },
            {
              key: "unmerged",
              label: `尚未归并 ${data.unmerged.length}`,
              children: (
                <DataTable
                  rows={data.unmerged.map((group) => ({ ...group, key: group.extractionIds.join("-") }))}
                  rowKey="key"
                  columns={[
                    { title: "问题", dataIndex: "problem" },
                    { title: "抽取", render: (_v, row) => row.extractionIds.join("、") },
                  ]}
                />
              ),
            },
          ]}
        />
      </Panel>
    </>
  );
}

function Stat({ label, value }: { label: string; value: number }) {
  return (
    <Col xs={12} sm={8} lg={4}>
      <Card size="small">
        <Statistic title={label} value={value} />
      </Card>
    </Col>
  );
}
