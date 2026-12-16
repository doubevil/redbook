/** Labels for the research app. Plain text, safe to bundle into the browser. */

export const RUNNING_POLL_MS = 3000;

const STATUS_LABELS: Record<string, string> = {
  open: "开放",
  merged: "已合并",
  dropped: "已放弃",
  researching: "研究中",
  pending: "待研究",
  pending_validation: "待验证",
  validated: "已验证",
  rejected: "不值得继续研究",
  validating: "验证中",
  paused: "暂停",
  promising: "可继续",
  not_viable: "不可行",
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

const ORIGIN_LABELS: Record<string, string> = {
  objective: "规则",
  human: "人工",
  ai: "模型",
};

const ROLE_LABELS: Record<string, string> = {
  author_voice: "作者正文",
  commenter: "评论者表达",
  reply: "评论回复",
};

const STRENGTH_LABELS: Record<string, string> = {
  clear: "明确信号",
  possible: "可能信号",
  weak: "弱信号",
  none: "无信号",
};

export const EXPRESSION_LABELS: Record<string, string> = {
  unclassified: "尚未区分",
  genuine_problem: "真实问题",
  experience_share: "经验分享",
  marketing: "营销文案",
  promotion: "产品宣传",
};

const JUDGMENT_LABELS: Record<string, string> = {
  not_a_demand: "不是需求",
  unconfirmed: "待确认",
  confirmed: "已确认",
  rejected: "已排除",
  none: "没有判断",
};

const REVIEW_LABELS: Record<string, string> = {
  pending: "待审核",
  deferred: "暂缓",
  rejected: "已人工排除",
  promoted: "已建成",
};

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

export const RESEARCH_STATUSES = ["pending", "researching", "pending_validation", "validated", "rejected"] as const;

export function heatText(value: number | null | undefined): string {
  return value == null ? "未知" : String(value);
}

export function labelStatus(status: string): string {
  return STATUS_LABELS[status] ?? status;
}

export function labelBatchStatus(status: string): string {
  return labelStatus(status);
}

export function labelSearchKind(kind: string | null): string {
  if (!kind) return "未记录";
  return SEARCH_KIND_LABELS[kind] ?? kind;
}

export function labelOperation(operation: string): string {
  return OPERATION_LABELS[operation] ?? operation;
}

export function labelEventStatus(status: string): string {
  return EVENT_STATUS_LABELS[status] ?? status;
}

export function labelOrigin(origin: string | null | undefined): string {
  if (!origin) return "无";
  return ORIGIN_LABELS[origin] ?? origin;
}

export function labelRole(role: string): string {
  return ROLE_LABELS[role] ?? role;
}

export function labelStrength(strength: string): string {
  return STRENGTH_LABELS[strength] ?? strength;
}

export function labelJudgment(status: string | null | undefined): string {
  if (!status) return "没有判断";
  return JUDGMENT_LABELS[status] ?? status;
}

export function labelReview(status: string): string {
  return REVIEW_LABELS[status] ?? status;
}

export function labelValidationKind(kind: string): string {
  return KIND_LABELS[kind] ?? kind;
}

export function labelOutcome(outcome: string | null | undefined): string {
  if (!outcome) return "未判断";
  return OUTCOME_LABELS[outcome] ?? outcome;
}

export function labelSignal(kind: string, detail: string | null): string {
  if (kind === "purchase_intent" && detail === "inquiry") return "询价";
  if (kind === "purchase_intent") return "想买";
  const names: Record<string, string> = {
    pain: "痛点",
    help: "求助",
    solution_search: "找方案",
    payment: "已付费",
    seeking_paid: "想买或询价",
    seeking_free: "找免费资源",
    failure: "效果不佳",
  };
  return names[kind] ?? kind;
}

export function clock(value: string | null | undefined): string {
  if (!value) return "无";
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})/.exec(value);
  return match ? `${match[1]} ${match[2]}` : value;
}

export function leadingLine(value: string | null | undefined): string {
  const line = (value ?? "")
    .split(/\n/)
    .map((part) => part.trim())
    .find((part) => part.length > 0);
  return line ? line.replace(/\s+/g, " ") : "";
}

export function clipText(value: string, max: number): string {
  const flat = value.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/** In-app path only. Anything else stays unlinked. */
export function internalHref(href: string | null | undefined): string | undefined {
  if (!href || !href.startsWith("/") || href.startsWith("//")) return undefined;
  return href;
}

/** http(s) only. The server already stripped unexpected schemes. */
export function externalHref(href: string | null | undefined): string | undefined {
  if (!href) return undefined;
  try {
    const url = new URL(href);
    if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
    return url.toString();
  } catch {
    return undefined;
  }
}
