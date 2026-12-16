/**
 * Literal demand phrases for the offline rule pass. This is not a model.
 * RULE_PROMPT_VERSION is stored on analysis_runs. A new version labels the same
 * text again and leaves older rule rows, including their reviews, in place.
 */

export const RULE_PROMPT_VERSION = "lexicon-2";

/** A body or comfort problem. Does not by itself mean the person is asking for help. */
export const PAIN_PHRASES = [
  "不舒服",
  "难受",
  "头疼",
  "头痛",
  "头晕",
  "咳嗽",
  "过敏",
  "超标",
  "刺鼻",
  "睡不着",
  "睡不好",
  "发霉",
  "异味",
  "长痘",
  "掉发",
  "受不了",
  "好痛",
  "好疼",
  "疼死",
  "痛死",
  "鼻塞",
  "爆皮",
  "刺痛",
  "红肿",
  "失眠",
  "霉味",
  "嗓子疼",
  "眼睛干",
  "眼睛痒",
  "皮肤痒",
  "踩坑",
] as const;

/** Explicit ask for help. A question mark alone is not in this list. */
export const HELP_PHRASES = [
  "怎么办",
  "咋办",
  "求助",
  "请教",
  "怎么解决",
  "如何解决",
  "有没有办法",
  "有什么办法",
  "求解",
  "救救",
  "如何是好",
  "有啥办法",
  "求帮助",
  "帮帮我",
  "求支招",
  "咋整",
  "没办法",
] as const;

/** Looking for a method, product, or substitute. */
export const SOLUTION_SEARCH_PHRASES = [
  "求推荐",
  "有没有推荐",
  "有什么推荐",
  "平替",
  "有没有替代",
  "替代方案",
  "有没有好用",
  "用什么好",
  "求方案",
  "换一个",
  "还有别的",
  "有没有教程",
  "求避坑",
  "怎么避坑",
  "有没有免费",
] as const;

/**
 * Money already spent. "想买" and "多少钱" are not in this list.
 * A bare "买了" is handled in rules.ts so "哪里买了" is not treated as paid.
 */
export const PAYMENT_PHRASES = [
  "我买了",
  "购买了",
  "已买",
  "买过",
  "入手了",
  "下单了",
  "已下单",
  "付了款",
  "付了钱",
  "付款了",
  "花了钱",
  "报了班",
  "开了会员",
  "付费咨询",
  "充了会员",
  "已付款",
  "付过费",
] as const;

/** Asking what it costs. Mapped to payment_signal=seeking_paid, detail=inquiry. */
export const PURCHASE_INQUIRY_PHRASES = [
  "多少钱",
  "什么价",
  "什么价格",
  "怎么收费",
  "价格多少",
  "费用多少",
  "贵吗",
  "贵不贵",
] as const;

/** Wanting to buy, or asking where to buy. Not proof that money was spent. */
export const PURCHASE_INTENT_PHRASES = [
  "哪里买",
  "哪儿买",
  "求链接",
  "想买",
  "想入",
  "值得入吗",
  "值得入",
  "有链接吗",
  "怎么买",
  "求购",
  "想下单",
  "有没有链接",
] as const;

/**
 * Asking for something free. A bare "免费" is intentionally absent:
 * "这个是免费的" states a fact and is not a request.
 */
export const SEEKING_FREE_PHRASES = [
  "有没有教程",
  "有没有免费",
  "求资源",
  "求免费",
  "免费教程",
  "白嫖",
  "无偿",
] as const;

/** A solution was tried and did not work. Not a positive review. */
export const FAILURE_PHRASES = [
  "没用",
  "没有用",
  "没效果",
  "没有效果",
  "没什么用",
  "没啥用",
  "白买",
  "没改善",
  "没有改善",
  "效果不好",
  "没作用",
  "踩雷",
  "智商税",
  "还是不行",
  "不好用",
  "没好转",
  "没有好转",
  "一点用没有",
  "不管用",
  "解决不了",
  "没解决",
  "没有缓解",
  "没缓解",
  "越来越差",
  "退款了",
  "退货了",
] as const;

/** Glad the current approach worked. A question such as "好用吗" is not feedback. */
export const POSITIVE_FEEDBACK_PHRASES = [
  "挺好用",
  "很好用",
  "好好用",
  "好用",
  "有好转",
  "好转了",
  "解决了",
  "好多了",
  "管用",
  "有用",
] as const;

/** The writer is offering a method, not describing their own unresolved problem. */
export const SOLUTION_SHARE_PHRASES = ["可以试试", "建议试试", "分享一个", "我的方法", "做法是", "我是这样"] as const;

/**
 * Offer verbs that sit directly in front of a pain word, as in "去除异味".
 * That clause is not recorded as pain; if nothing else matches, it stays unconfirmed.
 */
export const OFFER_VERBS = ["去除", "告别", "根治", "缓解", "消除", "改善", "解决"] as const;

/**
 * Praise, thanks, and check-ins. A clause that is only these words is not a demand.
 * Length is not enough; "好痛" is not in this list.
 */
export const NOT_A_DEMAND_PHRASES = [
  "太好看了",
  "好好看",
  "太棒了",
  "太美了",
  "已收藏",
  "收藏了",
  "哈哈哈",
  "哈哈",
  "好看",
  "催更",
  "求赞",
  "打卡",
  "好美",
  "爱了",
  "不错",
  "喜欢",
  "沙发",
  "马克",
  "笑死",
  "好的",
  "收到",
  "谢谢",
  "感谢",
  "嗯嗯",
  "嗯",
  "哦",
] as const;
