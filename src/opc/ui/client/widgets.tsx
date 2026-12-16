import { Table, Tooltip, Typography } from "antd";
import type { ColumnsType } from "antd/es/table";
import { isValidElement, useEffect, useState, type CSSProperties, type ReactNode } from "react";
import { externalHref, internalHref } from "../research-labels.js";

const clipStyle: CSSProperties = {
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
};

export function Clip({ text, children, maxWidth }: { text: string; children?: ReactNode; maxWidth?: number }) {
  const body = (
    <span
      style={{
        ...clipStyle,
        maxWidth,
        width: maxWidth ? undefined : "100%",
        display: maxWidth ? "inline-block" : "block",
        verticalAlign: maxWidth ? "middle" : undefined,
      }}
    >
      {children ?? text}
    </span>
  );
  if (!text || text.length <= 8) return body;
  return (
    <Tooltip title={text} mouseEnterDelay={0.1}>
      {body}
    </Tooltip>
  );
}

function presentCell(node: ReactNode): ReactNode {
  if (typeof node === "string" || typeof node === "number") {
    const text = String(node);
    return text ? <Clip text={text} /> : "";
  }
  if (isValidElement(node) && node.type === Typography.Link && typeof node.props.children === "string") {
    return <Clip text={node.props.children}>{node}</Clip>;
  }
  return node;
}

export function PageHeading({
  title,
  extra,
  children,
}: {
  title: string;
  extra?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div style={{ display: "flex", justifyContent: "space-between", gap: 16, alignItems: "baseline", marginBottom: 16, minWidth: 0 }}>
      <div style={{ display: "flex", alignItems: "baseline", gap: 12, minWidth: 0, flex: 1 }}>
        <Typography.Title level={3} ellipsis={{ tooltip: title }} style={{ margin: 0, flex: "0 1 auto", maxWidth: "46%", minWidth: 0 }}>
          {title}
        </Typography.Title>
        {children ? (
          <Typography.Text type="secondary" ellipsis={{ tooltip: true }} style={{ flex: "1 1 auto", minWidth: 0 }}>
            {children}
          </Typography.Text>
        ) : null}
      </div>
      {extra ? <div style={{ flex: "none" }}>{extra}</div> : null}
    </div>
  );
}

function rowIdentity<T extends object>(row: T, rowKey: keyof T | ((row: T) => string)): string {
  return typeof rowKey === "function" ? rowKey(row) : String(row[rowKey]);
}

export function DataTable<T extends object>({
  rows,
  columns,
  rowKey,
  focusKey,
}: {
  rows: readonly T[];
  columns: ColumnsType<T>;
  rowKey: keyof T | ((row: T) => string);
  focusKey?: string;
}) {
  const pageSize = 20;
  const focusIndex = focusKey == null ? -1 : rows.findIndex((row) => rowIdentity(row, rowKey) === focusKey);
  const focusPage = focusIndex < 0 ? 1 : Math.floor(focusIndex / pageSize) + 1;
  const [page, setPage] = useState(focusPage);
  useEffect(() => {
    if (focusIndex >= 0) setPage(focusPage);
  }, [focusIndex, focusPage]);
  const indexed: ColumnsType<T> = [
    {
      title: "序号",
      width: 64,
      ellipsis: { showTitle: false },
      render: (_value, _row, index) => (page - 1) * pageSize + index + 1,
    },
    ...columns.map((column) => {
      if (column.ellipsis === false) return column;
      const render = column.render;
      return {
        ...column,
        ellipsis: { showTitle: false },
        render: (value: unknown, record: T, index: number) => presentCell(render ? render(value, record, index) : (value as ReactNode)),
      };
    }),
  ];
  return (
    <div style={{ maxWidth: "100%", overflow: "hidden" }}>
      <Table<T>
        size="middle"
        tableLayout="fixed"
        style={{ width: "100%" }}
        rowKey={rowKey}
        columns={indexed}
        dataSource={[...rows]}
        pagination={
          rows.length > pageSize
            ? {
                current: page,
                pageSize,
                showSizeChanger: false,
                onChange: setPage,
                showTotal: (total) => `共 ${total} 条`,
              }
            : false
        }
      />
    </div>
  );
}

export function SourceLink({ href, label }: { href?: string | null; label?: string | null }) {
  const path = internalHref(href);
  if (!path) return null;
  const text = label?.trim() || "笔记";
  return (
    <Clip text={text}>
      <Typography.Link href={path}>{text}</Typography.Link>
    </Clip>
  );
}

export function OpenLink({ href, children }: { href?: string | null; children: ReactNode }) {
  const url = externalHref(href);
  if (!url) return <Typography.Text type="secondary">没有网页链接</Typography.Text>;
  return (
    <Typography.Link href={url} target="_blank" rel="noreferrer">
      {children}
    </Typography.Link>
  );
}

export function Panel({ children }: { children: ReactNode }) {
  return <div style={{ background: "#fff", borderRadius: 8, padding: 16, minWidth: 0 }}>{children}</div>;
}
