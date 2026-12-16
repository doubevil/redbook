import { Layout, Menu, Typography } from "antd";
import { DemandPage, NotePage, OpportunityListPage, OpportunityPage } from "./records.js";
import { OverviewPage } from "./overview.js";
import { ResearchPage, researchSection } from "./research.js";
import { SearchDetailPage, SearchListPage } from "./search.js";
import { SettingsPage } from "./settings.js";

const { Header, Sider, Content } = Layout;

export function ResearchApp() {
  const path = window.location.pathname;
  const search = window.location.search;
  const selected = selectedKey(path, search);
  return (
    <Layout style={{ minHeight: "100%" }}>
      <Sider breakpoint="lg" collapsedWidth={0} width={220} theme="light" style={{ borderRight: "1px solid #f0f0f0" }}>
        <div style={{ height: 48, display: "flex", alignItems: "center", padding: "0 20px", fontWeight: 600 }}>需求研究</div>
        <Menu
          mode="inline"
          selectedKeys={[selected]}
          defaultOpenKeys={["research"]}
          items={[
            { key: "/", label: <a href="/">总览</a> },
            {
              key: "research",
              label: "整理",
              children: [
                { key: "/research?section=signals", label: <a href="/research?section=signals">规则抽取</a> },
                { key: "/research?section=analyze", label: <a href="/research?section=analyze">模型抽取</a> },
                { key: "/research?section=demands", label: <a href="/research?section=demands">收成需求</a> },
                { key: "/research?section=opportunities", label: <a href="/research?section=opportunities">建成机会</a> },
              ],
            },
            { key: "/opportunities", label: <a href="/opportunities">机会</a> },
            { key: "/searches", label: <a href="/searches">搜索记录</a> },
            { key: "/settings", label: <a href="/settings">设置</a> },
          ]}
        />
      </Sider>
      <Layout style={{ minWidth: 0 }}>
        <Header style={{ background: "#fff", padding: "0 24px", borderBottom: "1px solid #f0f0f0", display: "flex", alignItems: "center", justifyContent: "space-between" }}>
          <Typography.Text strong>研究台</Typography.Text>
          <Typography.Text type="secondary">本机</Typography.Text>
        </Header>
        <Content style={{ padding: 24, minWidth: 0 }}>{pageFor(path, search)}</Content>
      </Layout>
    </Layout>
  );
}

function selectedKey(path: string, search: string): string {
  if (path === "/research") return `/research?section=${researchSection(search, null)}`;
  if (path.startsWith("/opportunities")) return "/opportunities";
  if (path.startsWith("/searches")) return "/searches";
  if (path === "/settings") return "/settings";
  return "/";
}

function pageFor(path: string, search: string) {
  if (path === "/") return <OverviewPage />;
  if (path === "/research") return <ResearchPage search={search} />;
  if (path === "/opportunities") return <OpportunityListPage />;
  if (path === "/searches") return <SearchListPage />;
  if (path === "/settings") return <SettingsPage search={search} />;
  const opportunity = /^\/opportunities\/([1-9]\d*)$/.exec(path);
  if (opportunity) return <OpportunityPage id={opportunity[1]!} />;
  const demand = /^\/demands\/([1-9]\d*)$/.exec(path);
  if (demand) return <DemandPage id={demand[1]!} />;
  const searchId = /^\/searches\/([1-9]\d*)$/.exec(path);
  if (searchId) return <SearchDetailPage id={searchId[1]!} />;
  const note = /^\/notes\/([A-Za-z0-9_-]{1,64})$/.exec(path);
  if (note) return <NotePage noteId={note[1]!} />;
  return <PanelFallback />;
}

function PanelFallback() {
  return <div style={{ background: "#fff", borderRadius: 8, padding: 16 }}>没有这个页面。</div>;
}
