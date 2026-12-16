import { Descriptions, Tabs, Tag, Typography } from "antd";
import { useEffect, useRef, useState } from "react";
import { clock, heatText, labelBatchStatus, labelEventStatus, labelOperation, labelSearchKind, leadingLine, RUNNING_POLL_MS } from "../research-labels.js";
import { useDocument } from "./use-document.js";
import { Clip, DataTable, OpenLink, PageHeading, Panel } from "./widgets.js";

interface SearchItem {
  id: number;
  kind: string | null;
  target: string;
  status: string;
  startedAt: string;
  stopReason: string | null;
  noteCount: number;
}

interface SearchDetail extends SearchItem {
  pageLimit: number | null;
  maxNotes: number;
  paceMs: number;
  commentPages: number;
  events: Array<{ operation: string; status: string; requestKey: string | null; errorMessage: string | null; collectedAt: string }>;
  notes: Array<{
    noteId: string;
    title: string | null;
    body: string | null;
    author: string | null;
    webUrl: string | null;
    liked: number | null;
    collected: number | null;
    commentCount: number | null;
    shares: number | null;
  }>;
}

export function SearchListPage() {
  const { data, error, loading } = useDocument<{ items: SearchItem[] }>("/api/searches");
  if (loading && !data) return <Panel>正在读取。</Panel>;
  if (error || !data) return <Panel>{error || "读取失败。"}</Panel>;
  return (
    <>
      <PageHeading title="搜索记录">每次搜索只有一个目标。这里只查看已经入库的搜索，采集在另一个进程里提交。</PageHeading>
      <Panel>
        <DataTable
          rows={data.items}
          rowKey="id"
          columns={[
            { title: "目标", dataIndex: "target", render: (value: string, row) => <Typography.Link href={`/searches/${row.id}`}>{value}</Typography.Link> },
            { title: "种类", dataIndex: "kind", width: 88, render: (value: string | null) => labelSearchKind(value) },
            { title: "状态", dataIndex: "status", width: 88, render: (value: string) => <Tag color={value === "running" ? "processing" : undefined}>{labelBatchStatus(value)}</Tag> },
            { title: "开始", dataIndex: "startedAt", width: 168, render: (value: string) => clock(value) },
            { title: "笔记数", dataIndex: "noteCount", width: 80 },
            { title: "停止原因", dataIndex: "stopReason", render: (value: string | null) => value || "" },
          ]}
        />
      </Panel>
    </>
  );
}

function focusedNoteId(): string | null {
  const raw = window.location.hash.replace(/^#/, "");
  if (!raw) return null;
  let hash = raw;
  try {
    hash = decodeURIComponent(raw);
  } catch {
    hash = raw;
  }
  return hash.startsWith("note-") ? hash.slice("note-".length) : null;
}

export function SearchDetailPage({ id }: { id: string }) {
  const { data, error, loading, reload } = useDocument<SearchDetail>(`/api/searches/${id}`);
  const focusNoteId = focusedNoteId();
  const [tab, setTab] = useState(focusNoteId ? "notes" : "events");
  const jumped = useRef(false);
  useEffect(() => {
    if (data?.status !== "running") return;
    const timer = window.setInterval(() => reload(), RUNNING_POLL_MS);
    return () => window.clearInterval(timer);
  }, [data?.status, reload]);
  useEffect(() => {
    if (!data || !focusNoteId || jumped.current) return;
    let frame = 0;
    let tries = 0;
    const tick = () => {
      const el = document.getElementById(`note-${focusNoteId}`);
      if (el) {
        jumped.current = true;
        el.scrollIntoView({ block: "center" });
        return;
      }
      if (tries++ < 12) frame = window.requestAnimationFrame(tick);
    };
    tick();
    return () => window.cancelAnimationFrame(frame);
  }, [data, focusNoteId, tab]);
  if (loading && !data) return <Panel>正在读取。</Panel>;
  if (error || !data) return <Panel>{error || "没有这条记录。"}</Panel>;
  return (
    <>
      <PageHeading title={data.target}>
        搜索 {data.id} · {labelBatchStatus(data.status)} · {labelSearchKind(data.kind)}
      </PageHeading>
      <Panel>
        <Descriptions bordered size="small" column={{ xs: 1, sm: 2, lg: 4 }} style={{ marginBottom: 16 }}>
          <Descriptions.Item label="状态">{labelBatchStatus(data.status)}</Descriptions.Item>
          <Descriptions.Item label="开始">{clock(data.startedAt)}</Descriptions.Item>
          <Descriptions.Item label="页数">{data.pageLimit == null ? "未知" : data.pageLimit}</Descriptions.Item>
          <Descriptions.Item label="最多笔记">{data.maxNotes}</Descriptions.Item>
          <Descriptions.Item label="间隔">{data.paceMs} 毫秒</Descriptions.Item>
          <Descriptions.Item label="评论">{data.commentPages > 0 ? `${data.commentPages} 页` : "关闭"}</Descriptions.Item>
          <Descriptions.Item label="入库">{data.noteCount}</Descriptions.Item>
          <Descriptions.Item label="停止原因">{data.stopReason || "无"}</Descriptions.Item>
        </Descriptions>
        <Tabs
          activeKey={tab}
          onChange={setTab}
          items={[
            {
              key: "events",
              label: `事件 ${data.events.length}`,
              children: (
                <DataTable
                  rows={data.events.map((event, index) => ({ ...event, key: String(index) }))}
                  rowKey="key"
                  columns={[
                    { title: "时间", dataIndex: "collectedAt", width: 168, render: (value: string) => clock(value) },
                    { title: "操作", dataIndex: "operation", width: 88, render: (value: string) => labelOperation(value) },
                    { title: "结果", dataIndex: "status", width: 72, render: (value: string) => labelEventStatus(value) },
                    { title: "对象", dataIndex: "requestKey", render: (value: string | null) => value || "" },
                    { title: "说明", dataIndex: "errorMessage", render: (value: string | null) => value || "" },
                  ]}
                />
              ),
            },
            {
              key: "notes",
              label: `搜索结果 ${data.notes.length}`,
              children: data.notes.length === 0 ? <Typography.Text type="secondary">这次没有入库笔记。</Typography.Text> : (
                <DataTable
                  rows={data.notes}
                  rowKey="noteId"
                  focusKey={focusNoteId ?? undefined}
                  columns={[
                    {
                      title: "笔记",
                      render: (_v, row) => {
                        const title = leadingLine(row.title) || leadingLine(row.body) || row.noteId;
                        const focused = row.noteId === focusNoteId;
                        return (
                          <div id={`note-${row.noteId}`} style={focused ? { background: "#e6f4ff", borderRadius: 6, padding: "2px 6px" } : undefined}>
                            <Clip text={title}>
                              <Typography.Link href={`/notes/${encodeURIComponent(row.noteId)}`}>{title}</Typography.Link>
                            </Clip>
                            {row.author ? <Clip text={row.author}><span style={{ color: "#8c8c8c" }}>{row.author}</span></Clip> : null}
                          </div>
                        );
                      },
                    },
                    { title: "点赞", width: 80, render: (_v, row) => heatText(row.liked) },
                    { title: "收藏", width: 80, render: (_v, row) => heatText(row.collected) },
                    { title: "评论", width: 80, render: (_v, row) => heatText(row.commentCount) },
                    { title: "分享", width: 80, render: (_v, row) => heatText(row.shares) },
                    { title: "原文", width: 120, render: (_v, row) => <OpenLink href={row.webUrl}>打开笔记页面</OpenLink> },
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
