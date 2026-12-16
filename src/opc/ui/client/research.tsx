import { Alert, Button, Form, Input, InputNumber, Modal, Select, Space, Tabs, Typography, message } from "antd";
import { useMemo, useState } from "react";
import { postResearch } from "./api.js";
import {
  EXPRESSION_LABELS,
  clipText,
  labelJudgment,
  labelReview,
  labelRole,
  labelSignal,
  labelStatus,
  labelStrength,
  RESEARCH_STATUSES,
} from "../research-labels.js";
import { useDocument } from "./use-document.js";
import { Clip, DataTable, PageHeading, Panel, SourceLink } from "./widgets.js";

interface PassRow {
  role: string;
  quote: string;
  why: string;
  href?: string;
  sourceLabel?: string;
  pair: number | null;
}

interface ResearchDocument {
  notice: string | null;
  ai: { ok: true; baseUrl: string; local: boolean; model: string; promptVersion: string } | { ok: false; message: string };
  aiView: {
    pending: Array<{ text: string; href?: string; sourceLabel?: string }>;
    skipped: number;
    results: Array<{ id: number; status: string; problem: string | null; quote: string | null; href?: string; sourceLabel?: string }>;
  } | null;
  pass: {
    summary: string;
    hidden: number;
    emptyLibrary: boolean;
    alreadyJudged: boolean;
    adoptedHeading: string;
    adoptedEmpty: string;
    adoptedNote: string;
    adopted: PassRow[];
    discardedHeading: string;
    discardedEmpty: string;
    discarded: Array<{ why: string; items: PassRow[] }>;
  } | null;
  board: {
    groups: Array<{ problem: string; extractionIds: number[]; sourceHrefs?: Array<{ href: string; label?: string }> }>;
    singles: Array<{ id: number; problem: string; quote: string | null; href?: string; sourceLabel?: string }>;
  };
  candidates: Candidate[];
  suggestions: Suggestion[];
  openDemands: OpenDemand[];
  demands: Array<{ demandId: number; title: string; commentEvidence: number; researchStatus?: string }>;
  opportunities: Array<{ id: number; title: string; status: string }>;
}

interface Candidate {
  id: number;
  evidenceRole: string;
  authorExpression: string | null;
  strength: string;
  reviewStatus: string;
  problem: string | null;
  aiProblem: string | null;
  aiDemandJudgment: string | null;
  ruleJudgment: string | null;
  targetUser: string | null;
  scenario: string | null;
  desiredOutcome: string | null;
  currentSolution: string | null;
  solutionGap: string | null;
  sourceText: string;
  href?: string;
  sourceLabel?: string;
  signals: Array<{ origin: string; kind: string; detail: string | null }>;
}

interface Suggestion {
  id: number;
  recommendation: "merge" | "separate";
  status: string;
  statement: string | null;
  targetUser: string | null;
  scenario: string | null;
  desiredOutcome: string | null;
  similarities: string | null;
  disagreements: string | null;
  reason: string | null;
  notMergeReason: string | null;
  confidence: string | null;
  extractionIds: number[];
  quotes: string[];
}

interface OpenDemand {
  id: number;
  title: string;
  problem: string | null;
  targetUser: string | null;
  scenario: string | null;
  currentSolution: string | null;
  solutionGap: string | null;
  researchStatus: string;
  lastResearchedAt: string | null;
  evidenceCount: number;
  sourceCount: number;
}

const SECTIONS = [
  { key: "signals", title: "规则抽取" },
  { key: "analyze", title: "模型抽取" },
  { key: "demands", title: "收成需求" },
  { key: "opportunities", title: "建成机会" },
] as const;

export function researchSection(search: string, notice: string | null): (typeof SECTIONS)[number]["key"] {
  const params = new URLSearchParams(search);
  const value = params.get("section");
  if (value === "analyze" || value === "demands" || value === "opportunities" || value === "signals") return value;
  if (params.get("done") === "analyze" || notice?.includes("模型抽取")) return "analyze";
  return "signals";
}

export function ResearchPage({ search }: { search: string }) {
  const query = search.startsWith("?") ? search : `?${search}`;
  const { data, error, loading } = useDocument<ResearchDocument>(`/api/research${query}`);
  const section = researchSection(search, data?.notice ?? null);
  if (loading && !data) return <Panel>正在读取。</Panel>;
  if (error || !data) return <Panel>{error || "读取失败。"}</Panel>;
  const title = SECTIONS.find((item) => item.key === section)?.title ?? "整理";
  return (
    <>
      <PageHeading title={title}>把已经入库的笔记和评论收成需求，再建成机会。采集在另一个进程里进行。</PageHeading>
      {data.notice ? <Alert style={{ marginBottom: 16 }} type="success" showIcon message={data.notice} /> : null}
      {section === "signals" ? <Signals data={data} /> : null}
      {section === "analyze" ? <Analyze data={data} openResults={data.notice?.includes("模型抽取") === true} /> : null}
      {section === "demands" ? <Harvest data={data} /> : null}
      {section === "opportunities" ? <Build data={data} /> : null}
    </>
  );
}

function Signals({ data }: { data: ResearchDocument }) {
  const pass = data.pass;
  return (
    <Panel>
      <Space direction="vertical" size={16} style={{ width: "100%" }}>
        <Typography.Paragraph style={{ margin: 0 }}>
          不调用模型。跑完后，下面列出被采用的线索和被抛弃的原文，以及各自的原因。规则标成待确认的评论，会列在模型抽取里。
        </Typography.Paragraph>
        <ActionButton step="signals" label="运行规则" />
        {!pass ? <Typography.Text type="secondary">还没有跑过。点运行规则后，采用和抛弃会列在这里。</Typography.Text> : null}
        {pass ? (
          <>
            <Typography.Paragraph style={{ margin: 0 }}>{pass.summary} 采用的是待确认线索，不会变成已确认需求。</Typography.Paragraph>
            {pass.emptyLibrary ? <Typography.Text type="secondary">库里还没有可判断的正文。</Typography.Text> : null}
            {pass.alreadyJudged ? <Typography.Text type="secondary">这一版已经判过，没有重写，人工审核还在。</Typography.Text> : null}
            {pass.hidden > 0 ? <Typography.Text type="secondary">还有 {pass.hidden} 段没有逐条列在页面上。</Typography.Text> : null}
            <Tabs
              items={[
                {
                  key: "kept",
                  label: pass.adoptedHeading,
                  children: pass.adopted.length === 0 ? <Typography.Text type="secondary">{pass.adoptedEmpty}</Typography.Text> : (
                    <Space direction="vertical" size={8} style={{ width: "100%" }}>
                      {pass.adoptedNote ? <Typography.Text type="secondary">{pass.adoptedNote}</Typography.Text> : null}
                      <DataTable
                        rows={pass.adopted.map((row, index) => ({ ...row, key: `${index}` }))}
                        rowKey="key"
                        columns={[
                          { title: "角色", dataIndex: "role", width: 88 },
                          { title: "原文", dataIndex: "quote", render: (value: string) => (value ? `「${value}」` : "") },
                          { title: "原因", dataIndex: "why" },
                          { title: "来源", width: 140, render: (_v, row) => <SourceLink href={row.href} label={row.pair == null ? row.sourceLabel || "笔记" : `同一原文 · ${row.sourceLabel || "笔记"}`} /> },
                        ]}
                      />
                    </Space>
                  ),
                },
                {
                  key: "dropped",
                  label: pass.discardedHeading,
                  children: pass.discarded.length === 0 ? <Typography.Text type="secondary">{pass.discardedEmpty}</Typography.Text> : (
                    <Space direction="vertical" size={16} style={{ width: "100%" }}>
                      {pass.discarded.map((group) => (
                        <div key={group.why}>
                          <Typography.Paragraph style={{ marginBottom: 8 }}>{group.why}（{group.items.length} 段）。</Typography.Paragraph>
                          <DataTable
                            rows={group.items.map((row, index) => ({ ...row, key: `${group.why}-${index}` }))}
                            rowKey="key"
                            columns={[
                              { title: "角色", dataIndex: "role", width: 88 },
                              { title: "原文", dataIndex: "quote", render: (value: string) => (value ? `「${value}」` : "") },
                              { title: "来源", width: 140, render: (_v, row) => <SourceLink href={row.href} label={row.sourceLabel} /> },
                            ]}
                          />
                        </div>
                      ))}
                    </Space>
                  ),
                },
              ]}
            />
          </>
        ) : null}
      </Space>
    </Panel>
  );
}

function Analyze({ data, openResults }: { data: ResearchDocument; openResults: boolean }) {
  const [limit, setLimit] = useState(20);
  if (!data.ai.ok) return <Panel><Alert type="warning" showIcon message={data.ai.message} /></Panel>;
  const view = data.aiView;
  const pending = view?.pending ?? [];
  const results = view?.results ?? [];
  const where = data.ai.local ? "本机接口" : data.ai.baseUrl;
  return (
    <Panel>
      <Tabs
        defaultActiveKey={openResults && results.length > 0 ? "results" : "queue"}
        items={[
          {
            key: "queue",
            label: `待发送 ${pending.length}`,
            children: (
              <Space direction="vertical" size={16} style={{ width: "100%" }}>
                <Typography.Paragraph style={{ margin: 0 }}>
                  送给 {where} 的是规则状态为待确认的评论，模型 {data.ai.model}。被采用的评论和还不能归类的评论都在内。作者正文留在规则结果里。
                </Typography.Paragraph>
                <Typography.Paragraph type="secondary" style={{ margin: 0 }}>
                  开始分析按条数从列表前面取，默认 20 条，最多 100 条。页面会等到这一批结束再返回。
                </Typography.Paragraph>
                {pending.length === 0 ? (
                  <Typography.Text type="secondary">
                    {results.length > 0 ? `可以发送 0 条。已经分析过 ${results.length} 条，分类在分析结果里。` : "可以发送 0 条。先运行规则。规则标成待确认的评论会出现在这里。"}
                  </Typography.Text>
                ) : (
                  <>
                    <Typography.Text>可以发送 {pending.length} 条。</Typography.Text>
                    {pending.length >= 100 ? <Typography.Text type="secondary">这里先列出 100 条。</Typography.Text> : null}
                    <DataTable
                      rows={pending.map((item, index) => ({ ...item, key: String(index) }))}
                      rowKey="key"
                      columns={[
                        { title: "角色", width: 72, render: () => "评论" },
                        { title: "原文", dataIndex: "text", render: (value: string) => `「${value}」` },
                        { title: "来源", width: 140, render: (_v, row) => <SourceLink href={row.href} label={row.sourceLabel} /> },
                      ]}
                    />
                  </>
                )}
                {view && view.skipped > 0 ? <Typography.Text type="secondary">另有 {view.skipped} 条已经用当前模型和提示词分析过。</Typography.Text> : null}
                <Space>
                  <InputNumber min={1} max={100} value={limit} onChange={(value) => setLimit(typeof value === "number" ? value : 20)} />
                  <ActionButton step="analyze" extra={{ run: "yes", limit: String(limit) }} label="开始分析" />
                </Space>
              </Space>
            ),
          },
          {
            key: "results",
            label: `分析结果 ${results.length}`,
            children: <ResultGroups results={results} />,
          },
        ]}
      />
    </Panel>
  );
}

function ResultGroups({ results }: { results: ResearchDocument["aiView"] extends infer T ? T extends { results: infer R } ? R : never : never }) {
  const groups = [
    { title: "不是需求", status: "not_a_demand" },
    { title: "待确认", status: "unconfirmed" },
    { title: "已确认", status: "confirmed" },
  ];
  if (results.length === 0) return <Typography.Text type="secondary">还没有分析结果。</Typography.Text>;
  return (
    <Space direction="vertical" size={16} style={{ width: "100%" }}>
      <Typography.Paragraph style={{ margin: 0 }}>共 {results.length} 条。不是需求不会进入收成需求。待确认里写出了问题句的，会进入收成需求。</Typography.Paragraph>
      {groups.map((group) => {
        const items = results.filter((item) => item.status === group.status);
        return (
          <div key={group.status}>
            <Typography.Paragraph style={{ marginBottom: 8 }}>{group.title} {items.length} 条。</Typography.Paragraph>
            {items.length === 0 ? null : (
              <DataTable
                rows={items}
                rowKey="id"
                columns={[
                  { title: "抽取", dataIndex: "id", width: 88, render: (value: number) => `抽取 ${value}` },
                  { title: "原文", render: (_v, row) => { const quote = row.quote || row.problem || ""; return quote ? `「${quote}」` : ""; } },
                  { title: "问题", render: (_v, row) => (row.problem && row.quote ? row.problem : "") },
                  { title: "来源", width: 140, render: (_v, row) => <SourceLink href={row.href} label={row.sourceLabel} /> },
                ]}
              />
            )}
          </div>
        );
      })}
    </Space>
  );
}

function Harvest({ data }: { data: ResearchDocument }) {
  const pending = data.candidates.filter((item) => item.reviewStatus === "pending" || item.reviewStatus === "deferred");
  const suggestions = data.suggestions.filter((item) => item.status === "pending" || item.status === "deferred");
  return (
    <Panel>
      <Space direction="vertical" size={16} style={{ width: "100%" }}>
        <Typography.Paragraph style={{ margin: 0 }}>系统只形成待审核候选。开放需求要人工确认后才建立，一条证据就可以建立。模型抽取不会自动写成需求。</Typography.Paragraph>
        <Tabs
          items={[
            { key: "queue", label: `待处理线索 ${pending.length}`, children: <CandidateQueue items={pending} demands={data.openDemands} singles={data.board.singles} groups={data.board.groups} /> },
            { key: "merge", label: `归并建议 ${suggestions.filter((item) => item.status === "pending").length}`, children: <MergePanel suggestions={suggestions} candidates={pending.filter((item) => item.reviewStatus === "pending")} /> },
            { key: "open", label: `开放需求 ${data.openDemands.length}`, children: <DemandPool demands={data.openDemands} /> },
          ]}
        />
      </Space>
    </Panel>
  );
}

function CandidateQueue({
  items,
  demands,
  singles,
  groups,
}: {
  items: Candidate[];
  demands: OpenDemand[];
  singles: ResearchDocument["board"]["singles"];
  groups: ResearchDocument["board"]["groups"];
}) {
  const [role, setRole] = useState<string>("all");
  const shown = items.filter((item) => (role === "all" ? true : role === "weak" ? item.strength === "weak" : item.evidenceRole === role));
  return (
    <Space direction="vertical" size={16} style={{ width: "100%" }}>
      <Select
        style={{ width: 220 }}
        value={role}
        onChange={setRole}
        options={[
          { value: "all", label: "全部待处理" },
          { value: "commenter", label: "评论者表达" },
          { value: "reply", label: "评论回复" },
          { value: "author_voice", label: "作者正文" },
          { value: "weak", label: "弱信号" },
        ]}
      />
      {role === "author_voice" ? <Alert type="info" showIcon message="作者正文里的关键词只说明规则打中了说法。请区分真实问题、经验分享、营销文案和产品宣传，不要把作者身份或关键词直接当成真实需求。" /> : null}
      <DataTable
        rows={shown}
        rowKey="id"
        columns={[
          { title: "角色", width: 96, render: (_v, row) => labelRole(row.evidenceRole) },
          { title: "强度", width: 72, render: (_v, row) => labelStrength(row.strength) },
          { title: "审核", width: 72, render: (_v, row) => labelReview(row.reviewStatus) },
          { title: "原文", render: (_v, row) => `「${row.sourceText}」` },
          { title: "问题", render: (_v, row) => row.problem || row.aiProblem || "还空着" },
          { title: "来源", width: 120, render: (_v, row) => <SourceLink href={row.href} label={row.sourceLabel} /> },
          { title: "操作", width: 196, ellipsis: false, render: (_v, row) => <CandidateActions item={row} demands={demands} /> },
        ]}
      />
      {singles.length > 0 ? (
        <>
          <Typography.Paragraph style={{ margin: 0 }}>另有 {singles.length} 条抽取写了问题句，句子各不相同。它们可以各自成为候选，不必凑成一对。</Typography.Paragraph>
          <DataTable
            rows={singles}
            rowKey="id"
            columns={[
              { title: "抽取", dataIndex: "id", width: 88, render: (value: number) => `抽取 ${value}` },
              { title: "问题", dataIndex: "problem" },
              { title: "引用", dataIndex: "quote", render: (value: string | null) => (value ? `「${value}」` : "") },
              { title: "来源", width: 140, render: (_v, row) => <SourceLink href={row.href} label={row.sourceLabel} /> },
            ]}
          />
        </>
      ) : null}
      {groups.length > 0 ? <Typography.Paragraph>下面 {groups.length} 组问题句相同，只是提示，仍然要人工确认。</Typography.Paragraph> : null}
      {groups.map((group) => (
        <GroupForm key={group.extractionIds.join("-")} group={group} />
      ))}
    </Space>
  );
}

function CandidateActions({ item, demands }: { item: Candidate; demands: OpenDemand[] }) {
  const [open, setOpen] = useState<"promote" | "edit" | null>(null);
  const [demandId, setDemandId] = useState<number | undefined>(demands[0]?.id);
  const [expression, setExpression] = useState(item.authorExpression || "unclassified");
  const ruleSignals = item.signals.filter((signal) => signal.origin === "rule").map((signal) => labelSignal(signal.kind, signal.detail));
  const judgment = `规则 ${labelJudgment(item.ruleJudgment)}${ruleSignals.length > 0 ? ` · ${ruleSignals.join("、")}` : ""} · 模型 ${labelJudgment(item.aiDemandJudgment)}`;
  return (
    <Space direction="vertical" size={4} style={{ width: "100%" }}>
      <Clip text={judgment}>
        <Typography.Text type="secondary">{judgment}</Typography.Text>
      </Clip>
      <Space size={4} wrap>
        <Button size="small" type="primary" onClick={() => setOpen("promote")}>建成需求</Button>
        <Button size="small" onClick={() => setOpen("edit")}>修改</Button>
        <ActionButton size="small" step="defer-candidate" extra={{ candidate: String(item.id) }} label="暂缓" />
        <ActionButton size="small" danger step="exclude-candidate" extra={{ candidate: String(item.id) }} label="排除" />
      </Space>
      {demands.length > 0 ? (
        <Space>
          <Select
            size="small"
            style={{ width: "100%", maxWidth: 148 }}
            value={demandId}
            options={demands.map((demand) => ({ value: demand.id, label: clipText(demand.title, 20) }))}
            onChange={setDemandId}
          />
          <ActionButton size="small" step="link-candidate" extra={{ candidate: String(item.id), demand: String(demandId ?? "") }} label="关联" disabled={demandId == null} />
        </Space>
      ) : null}
      {item.evidenceRole === "author_voice" ? (
        <Space>
          <Select
            size="small"
            style={{ width: "100%", maxWidth: 148 }}
            value={expression}
            options={Object.entries(EXPRESSION_LABELS).map(([value, label]) => ({ value, label }))}
            onChange={setExpression}
          />
          <ActionButton size="small" step="author-expression" extra={{ candidate: String(item.id), expression }} label="记下表达" />
        </Space>
      ) : null}
      <Modal title="建成需求" open={open === "promote"} onCancel={() => setOpen(null)} footer={null} destroyOnClose>
        <PromoteForm item={item} />
      </Modal>
      <Modal title="修改结构化需求" open={open === "edit"} onCancel={() => setOpen(null)} footer={null} destroyOnClose>
        <EditForm item={item} />
      </Modal>
    </Space>
  );
}

function PromoteForm({ item }: { item: Candidate }) {
  return (
    <Form
      layout="vertical"
      initialValues={{ title: clipText(item.problem || item.aiProblem || item.sourceText, 40), problem: item.problem || item.aiProblem || "" }}
      onFinish={(values: { title: string; problem: string }) => {
        postResearch({ step: "promote", candidate: String(item.id), title: values.title, problem: values.problem }).catch((err: unknown) => {
          message.error(err instanceof Error ? err.message : "没有建成。");
        });
      }}
    >
      <Form.Item name="title" label="标题" rules={[{ required: true, message: "请填写需求标题。" }]}><Input /></Form.Item>
      <Form.Item name="problem" label="问题" rules={[{ required: true, message: "请填写问题描述。" }]}><Input.TextArea rows={3} /></Form.Item>
      <Button type="primary" htmlType="submit">建成需求</Button>
    </Form>
  );
}

function EditForm({ item }: { item: Candidate }) {
  return (
    <Form
      layout="vertical"
      initialValues={{
        problem: item.problem ?? "",
        target_user: item.targetUser ?? "",
        scenario: item.scenario ?? "",
        desired_outcome: item.desiredOutcome ?? "",
        current_solution: item.currentSolution ?? "",
        solution_gap: item.solutionGap ?? "",
      }}
      onFinish={(values: Record<string, string>) => {
        postResearch({ step: "edit-candidate", candidate: String(item.id), ...values }).catch((err: unknown) => {
          message.error(err instanceof Error ? err.message : "没有保存。");
        });
      }}
    >
      <Form.Item name="problem" label="问题"><Input /></Form.Item>
      <Form.Item name="target_user" label="目标用户"><Input /></Form.Item>
      <Form.Item name="scenario" label="场景"><Input /></Form.Item>
      <Form.Item name="desired_outcome" label="期望结果"><Input /></Form.Item>
      <Form.Item name="current_solution" label="当前解决方式"><Input /></Form.Item>
      <Form.Item name="solution_gap" label="方案缺口"><Input /></Form.Item>
      <Button type="primary" htmlType="submit">保存修改</Button>
    </Form>
  );
}

function GroupForm({ group }: { group: ResearchDocument["board"]["groups"][number] }) {
  return (
    <Form
      layout="inline"
      initialValues={{ title: group.problem, statement: "", domain: "" }}
      onFinish={(values: { title: string; statement?: string; domain?: string }) => {
        postResearch({
          step: "link",
          title: values.title,
          statement: values.statement ?? "",
          domain: values.domain ?? "",
          extraction: group.extractionIds.map(String),
        }).catch((err: unknown) => message.error(err instanceof Error ? err.message : "没有建成。"));
      }}
    >
      <Clip text={group.problem} maxWidth={240}>相同问题：{group.problem}</Clip>
      <Form.Item name="title" rules={[{ required: true, message: "请填写需求标题。" }]}><Input placeholder="标题" /></Form.Item>
      <Form.Item name="statement"><Input placeholder="陈述" /></Form.Item>
      <Form.Item name="domain"><Input placeholder="领域" /></Form.Item>
      <Button htmlType="submit">建成需求</Button>
    </Form>
  );
}

function MergePanel({ suggestions, candidates }: { suggestions: Suggestion[]; candidates: Candidate[] }) {
  const [picked, setPicked] = useState<number[]>([]);
  const checklist = useMemo(() => candidates, [candidates]);
  return (
    <Space direction="vertical" size={16} style={{ width: "100%" }}>
      {suggestions.length === 0 ? <Typography.Text type="secondary">还没有模型归并建议。建议只供查看，确认之后才会关联证据。</Typography.Text> : null}
      {suggestions.map((item) => <SuggestionCard key={item.id} item={item} />)}
      <Typography.Title level={5}>人工合并</Typography.Title>
      {checklist.length < 2 ? <Typography.Text type="secondary">至少两条待处理候选之后，可以人工合并不同表达。</Typography.Text> : (
        <Form
          layout="vertical"
          onFinish={(values: { title: string; problem: string }) => {
            if (picked.length < 2) {
              message.error("请至少选择两条候选。");
              return;
            }
            postResearch({
              step: "merge-candidates",
              title: values.title,
              problem: values.problem,
              candidate: picked.map(String),
            }).catch((err: unknown) => message.error(err instanceof Error ? err.message : "没有合并。"));
          }}
        >
          <Select
            mode="multiple"
            style={{ width: "100%", marginBottom: 12 }}
            placeholder="选择候选"
            value={picked}
            onChange={setPicked}
            options={checklist.map((item) => ({
              value: item.id,
              label: `${labelRole(item.evidenceRole)} ${clipText(item.problem || item.aiProblem || item.sourceText, 36)}`,
            }))}
          />
          <Form.Item name="title" label="标题" rules={[{ required: true, message: "请填写需求标题。" }]}><Input /></Form.Item>
          <Form.Item name="problem" label="共同问题" rules={[{ required: true, message: "请填写问题描述。" }]}><Input /></Form.Item>
          <Button type="primary" htmlType="submit">人工合并</Button>
        </Form>
      )}
    </Space>
  );
}

function SuggestionCard({ item }: { item: Suggestion }) {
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
  ].filter((entry): entry is [string, string] => Boolean(entry[1]));
  return (
    <div style={{ border: "1px solid #f0f0f0", borderRadius: 8, padding: 12 }}>
      <Typography.Paragraph style={{ marginTop: 0 }}>
        {heading}{item.confidence ? ` · 置信 ${item.confidence}` : ""} · 抽取 {item.extractionIds.join("、")}
      </Typography.Paragraph>
      {item.quotes.map((quote) => <Typography.Paragraph key={quote}>「{clipText(quote, 80)}」</Typography.Paragraph>)}
      {fields.map(([label, value]) => <Typography.Paragraph key={label} type="secondary">{label} {value}</Typography.Paragraph>)}
      <Space wrap>
        {item.recommendation === "separate" ? (
          <ActionButton step="suggestion" extra={{ suggestion: String(item.id), decision: "accept" }} label="确认保持独立" />
        ) : (
          <SuggestionAccept item={item} />
        )}
        <ActionButton danger step="suggestion" extra={{ suggestion: String(item.id), decision: "reject" }} label="拒绝" />
        <ActionButton step="suggestion" extra={{ suggestion: String(item.id), decision: "defer" }} label="暂不处理" />
      </Space>
    </div>
  );
}

function SuggestionAccept({ item }: { item: Suggestion }) {
  return (
    <Form
      layout="inline"
      initialValues={{ title: clipText(item.statement ?? "", 40), problem: item.statement ?? "" }}
      onFinish={(values: { title: string; problem: string }) => {
        postResearch({ step: "suggestion", suggestion: String(item.id), decision: "accept", title: values.title, problem: values.problem }).catch((err: unknown) => {
          message.error(err instanceof Error ? err.message : "没有确认。");
        });
      }}
    >
      <Form.Item name="title" rules={[{ required: true, message: "请填写需求标题。" }]}><Input placeholder="标题" /></Form.Item>
      <Form.Item name="problem" rules={[{ required: true, message: "请填写问题描述。" }]}><Input placeholder="问题" /></Form.Item>
      <Button type="primary" htmlType="submit">确认归并</Button>
    </Form>
  );
}

function DemandPool({ demands }: { demands: OpenDemand[] }) {
  if (demands.length === 0) return <Typography.Text type="secondary">还没有开放需求。候选要人工确认后才会出现在这里。</Typography.Text>;
  return (
    <DataTable
      rows={demands}
      rowKey="id"
      columns={[
        { title: "需求", render: (_v, row) => <Typography.Link href={`/demands/${row.id}`}>{row.title}</Typography.Link> },
        { title: "状态", width: 120, render: (_v, row) => labelStatus(row.researchStatus) },
        { title: "证据", dataIndex: "evidenceCount", width: 80 },
        { title: "来源", dataIndex: "sourceCount", width: 80 },
        { title: "问题", render: (_v, row) => row.problem || "问题描述还空着。" },
        {
          title: "研究状态",
          width: 210,
          ellipsis: false,
          render: (_v, row) => <StatusEditor demand={row} />,
        },
      ]}
    />
  );
}

function StatusEditor({ demand }: { demand: OpenDemand }) {
  const [status, setStatus] = useState(demand.researchStatus);
  return (
    <Space>
      <Select size="small" style={{ width: 120 }} value={status} options={RESEARCH_STATUSES.map((value) => ({ value, label: labelStatus(value) }))} onChange={setStatus} />
      <ActionButton size="small" step="research-status" extra={{ demand: String(demand.id), research_status: status }} label="更新" />
    </Space>
  );
}

function Build({ data }: { data: ResearchDocument }) {
  const ready = data.demands.filter((demand) => demand.researchStatus !== "rejected");
  return (
    <Panel>
      <Space direction="vertical" size={16} style={{ width: "100%" }}>
        <Typography.Paragraph style={{ margin: 0 }}>从一条开放需求建立机会。真实程度和付费意愿会带上客观初稿，其余维度留空。</Typography.Paragraph>
        {data.demands.length === 0 ? <Typography.Text type="secondary">还没有开放需求。把抽取收成需求之后，才会出现在这里。</Typography.Text> : null}
        {data.demands.length > 0 && ready.length === 0 ? <Typography.Text type="secondary">开放需求都已标成不值得继续研究。</Typography.Text> : null}
        {ready.map((demand) => (
          <Form
            key={demand.demandId}
            layout="inline"
            initialValues={{ title: demand.title, summary: "" }}
            onFinish={(values: { title: string; summary?: string }) => {
              postResearch({ step: "opportunity", demand: String(demand.demandId), title: values.title, summary: values.summary ?? "" }).catch((err: unknown) => {
                message.error(err instanceof Error ? err.message : "没有建立。");
              });
            }}
          >
            <Clip text={demand.title} maxWidth={220}>
              <Typography.Link href={`/demands/${demand.demandId}`}>{demand.title}</Typography.Link>
            </Clip>
            <Typography.Text type="secondary">评论证据 {demand.commentEvidence}</Typography.Text>
            <Form.Item name="title" rules={[{ required: true, message: "请填写机会标题。" }]}><Input placeholder="机会标题" /></Form.Item>
            <Form.Item name="summary"><Input placeholder="备注" /></Form.Item>
            <Button type="primary" htmlType="submit">建立机会</Button>
          </Form>
        ))}
        {data.opportunities.length > 0 ? (
          <DataTable
            rows={data.opportunities}
            rowKey="id"
            columns={[
              { title: "机会", render: (_v, row) => <Typography.Link href={`/opportunities/${row.id}`}>{row.title}</Typography.Link> },
              { title: "状态", dataIndex: "status", render: (value: string) => labelStatus(value) },
            ]}
          />
        ) : null}
      </Space>
    </Panel>
  );
}

function ActionButton({
  step,
  extra,
  label,
  danger,
  disabled,
  size,
}: {
  step: string;
  extra?: Record<string, string>;
  label: string;
  danger?: boolean;
  disabled?: boolean;
  size?: "small";
}) {
  const [busy, setBusy] = useState(false);
  return (
    <Button
      size={size}
      danger={danger}
      disabled={disabled}
      loading={busy}
      onClick={() => {
        setBusy(true);
        postResearch({ step, ...extra }).catch((err: unknown) => {
          setBusy(false);
          message.error(err instanceof Error ? err.message : "这次没有完成。");
        });
      }}
    >
      {label}
    </Button>
  );
}
