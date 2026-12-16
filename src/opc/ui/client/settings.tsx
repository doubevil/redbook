import { Alert, Button, Modal, Typography } from "antd";
import { useState } from "react";
import { postResearch } from "./api.js";
import { useDocument } from "./use-document.js";
import { PageHeading, Panel } from "./widgets.js";

export function SettingsPage({ search }: { search: string }) {
  const { data, error, loading } = useDocument<{ notice: string | null }>(`/api/settings${search}`);
  const [busy, setBusy] = useState(false);
  if (loading && !data) return <Panel>正在读取。</Panel>;
  if (error || !data) return <Panel>{error || "读取失败。"}</Panel>;
  return (
    <>
      <PageHeading title="设置">研究数据和研究记录分开存放。清空只影响抽取、需求和机会。</PageHeading>
      {data.notice ? <Alert style={{ marginBottom: 16 }} type="success" showIcon message={data.notice} /> : null}
      <Panel>
        <div style={{ display: "flex", alignItems: "baseline", gap: 12, marginBottom: 12, minWidth: 0 }}>
          <Typography.Title level={5} style={{ margin: 0, flex: "none" }}>清空研究数据</Typography.Title>
          <Typography.Text type="secondary" ellipsis={{ tooltip: true }} style={{ flex: 1, minWidth: 0 }}>删除规则和模型抽取、需求、机会。笔记、评论和搜索记录保留。删掉之后不能恢复。</Typography.Text>
        </div>
        <Button
          danger
          loading={busy}
          onClick={() => {
            Modal.confirm({
              title: "确认清空",
              content: "将删除规则和模型抽取、需求、机会。笔记、评论和搜索记录保留。删掉之后不能恢复。",
              okText: "确认清空",
              okButtonProps: { danger: true },
              cancelText: "返回设置",
              onOk: () => {
                setBusy(true);
                return postResearch({ step: "clear", confirm: "yes" }).catch((err: unknown) => {
                  setBusy(false);
                  Modal.error({ title: "无法清空", content: err instanceof Error ? err.message : "清空没有完成。" });
                });
              },
            });
          }}
        >
          清空研究数据
        </Button>
      </Panel>
    </>
  );
}
