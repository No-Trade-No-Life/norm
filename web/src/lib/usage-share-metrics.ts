import type { Lang } from '../copy';
import type { Me } from '../types';
import { latency, percent, shortKey, signedUsd, tokens, tps, usd } from './format';

export const NORM_SHARE_URL = 'https://norm.ntnl.io';
export const NORM_SHARE_HOST = 'norm.ntnl.io';

export type ShareCardTemplateId = 'bill-shock' | 'receipt' | 'poster' | 'terminal';

export type ShareCardTemplateMeta = {
  id: ShareCardTemplateId;
  width: number;
  height: number;
  aspectLabel: string;
};

export const SHARE_CARD_TEMPLATES: readonly ShareCardTemplateMeta[] = [
  { id: 'bill-shock', width: 1200, height: 675, aspectLabel: '16:9' },
  { id: 'receipt', width: 900, height: 1200, aspectLabel: '3:4' },
  { id: 'poster', width: 960, height: 1200, aspectLabel: '4:5' },
  { id: 'terminal', width: 1200, height: 675, aspectLabel: '16:9' },
] as const;

export type ShareCardOptions = {
  template: ShareCardTemplateId;
  lang: Lang;
  showEarnings: boolean;
  showAddress: boolean;
  date?: Date;
};

export type UsageShareMetrics = {
  tokenValueText: string;
  gasSpendText: string;
  gasRatioText: string | null;
  inputTokensText: string;
  cachedTokensText: string;
  outputTokensText: string;
  cacheRatePct: number;
  cacheRateText: string;
  requestsCount: number;
  requestsText: string;
  servedOthersCount: number;
  servedOthersText: string;
  earnNanos: number;
  earnText: string;
  netSupplyNanos: number;
  netSupplyText: string;
  isNetPositive: boolean;
  hasSupplyActivity: boolean;
  tpsText: string;
  ttftText: string;
  totalLatencyText: string;
  rankBadge: string;
  shortAddress: string;
  dateStamp: string;
};

/** 格式化「Gas ÷ Token 估值」的平台费占比：只在有消费估值时展示。 */
export function formatGasRatio(gasNanos: number, tokenSpendNanos: number): string | null {
  if (!Number.isFinite(tokenSpendNanos) || tokenSpendNanos <= 0) return null;
  if (!Number.isFinite(gasNanos) || gasNanos <= 0) return '0%';
  const pct = (gasNanos / tokenSpendNanos) * 100;
  if (pct < 0.001) return '<0.001%';
  if (pct < 0.01) return `${Number(pct.toFixed(4))}%`;
  if (pct < 0.1) return `${Number(pct.toFixed(3))}%`;
  if (pct < 10) return `${Number(pct.toFixed(2))}%`;
  return `${Math.round(pct)}%`;
}

export function formatShareDateStamp(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function pickRankBadge(me: Me, lang: Lang): string {
  const input = me.usage?.input_tokens ?? 0;
  if (input >= 10_000_000_000) return lang === 'zh' ? '百亿级 TOKEN 玩家' : '10B+ TOKEN CLUB';
  if (input >= 1_000_000_000) return lang === 'zh' ? '十亿级 TOKEN 俱乐部' : 'BILLION-TOKEN CLUB';
  if (input >= 100_000_000) return lang === 'zh' ? '亿级 TOKEN 玩家' : '100M+ TOKEN BUILDER';
  if (me.requests >= 1000) return lang === 'zh' ? '重度 AI 算力玩家' : 'POWER AI BUILDER';
  return lang === 'zh' ? 'NORM 算力先锋' : 'NORM EARLY ADOPTER';
}

export function deriveUsageShareMetrics(me: Me, lang: Lang, date: Date = new Date()): UsageShareMetrics {
  const inputTokens = me.usage?.input_tokens ?? 0;
  const cachedTokens = me.usage?.cached_tokens ?? 0;
  const outputTokens = me.usage?.output_tokens ?? 0;
  const cacheRatePct = inputTokens > 0 ? Math.min(100, Math.max(0, Math.round((cachedTokens / inputTokens) * 100))) : 0;
  const servedOthersCount = me.earned?.requests ?? 0;

  return {
    tokenValueText: usd(me.token_spend_nanos),
    gasSpendText: usd(me.gas_spend_nanos),
    gasRatioText: formatGasRatio(me.gas_spend_nanos, me.token_spend_nanos),
    inputTokensText: tokens(inputTokens),
    cachedTokensText: tokens(cachedTokens),
    outputTokensText: tokens(outputTokens),
    cacheRatePct,
    cacheRateText: percent(cachedTokens, inputTokens),
    requestsCount: me.requests,
    requestsText: me.requests.toLocaleString('en-US'),
    servedOthersCount,
    servedOthersText: servedOthersCount.toLocaleString('en-US'),
    earnNanos: me.earn_nanos,
    earnText: me.earn_nanos > 0 ? signedUsd(me.earn_nanos) : usd(0),
    netSupplyNanos: me.net_supply_nanos,
    netSupplyText: me.net_supply_nanos === 0 ? usd(0) : signedUsd(me.net_supply_nanos),
    isNetPositive: me.net_supply_nanos > 0,
    hasSupplyActivity: me.earn_nanos > 0 || me.net_supply_nanos !== 0 || servedOthersCount > 0,
    tpsText: tps(me.latency?.tps),
    ttftText: latency(me.latency?.avg_first_token_ms),
    totalLatencyText: latency(me.latency?.avg_latency_ms),
    rankBadge: pickRankBadge(me, lang),
    shortAddress: shortKey(me.address),
    dateStamp: formatShareDateStamp(date),
  };
}

export function getShareCardTemplate(id: ShareCardTemplateId): ShareCardTemplateMeta {
  return SHARE_CARD_TEMPLATES.find((item) => item.id === id) ?? SHARE_CARD_TEMPLATES[0];
}

export function buildShareFileName(template: ShareCardTemplateId, date: Date = new Date()): string {
  return `norm-${template}-${formatShareDateStamp(date)}.png`;
}
