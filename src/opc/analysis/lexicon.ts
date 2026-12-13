/**
 * Editable demand phrases. These are literal substrings, not a trained model.
 * Bump RULE_PROMPT_VERSION when the lists change so unchanged text can be labeled again.
 */

export const RULE_PROMPT_VERSION = "lexicon-1";

/** Help-seeking. Sets seeking_solution=yes and status=unconfirmed. */
export const HELP_PHRASES = ["怎么办", "有没有", "求推荐", "求助", "踩坑"] as const;

/** Looking for a free option. Sets payment_signal=seeking_free. */
export const SEEKING_FREE_PHRASES = ["免费", "有没有教程", "求资源"] as const;

/** Price or purchase. Sets payment_signal=seeking_paid. Still unconfirmed. */
export const SEEKING_PAID_PHRASES = ["多少钱", "贵吗", "哪里买", "求链接", "值得入吗"] as const;

/** Already paid. Sets payment_signal=paid. Still unconfirmed. */
export const PAID_PHRASES = ["我买了", "报了班", "开了会员", "付费咨询"] as const;

/**
 * Praise, nudges, and check-ins. A sentence that is only these words is not_a_demand.
 * A commercial or help phrase in the same sentence wins.
 */
export const NOT_A_DEMAND_PHRASES = [
  "太好看了",
  "好好看",
  "太棒了",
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
] as const;
