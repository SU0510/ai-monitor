import { ref, computed } from "vue";
import {
  initDb,
  listAccounts,
  latestBalances,
  latestQuotas,
  todayUsageTotal,
  todayUsageByAccount,
  accountTotalEstimatedCost,
  type AccountRow,
} from "../core/db";
import { collectAll } from "../core/collector";
import { windowMinutes } from "./quota";
import { syncCustomProviders, getCustomConfig } from "../providers";
import type { QuotaWindow } from "../providers/types";

/**
 * Dashboard 共享数据存储（单例）
 * Overlay/Dashboard 各视图通过 useDashboard() 共享同一份账户/余额/今日数据。
 */
export interface BalanceEntry {
  balance: number;
  currency: string;
  fetched_at: string;
  available?: number | null;
  granted?: number | null;
}

const accounts = ref<AccountRow[]>([]);
const balances = ref<Record<number, BalanceEntry>>({});
const today = ref<{
  input_tokens: number;
  output_tokens: number;
  cache_hit_tokens: number;
  cost: number;
  cost_estimated: number;
}>({
  input_tokens: 0,
  output_tokens: 0,
  cache_hit_tokens: 0,
  cost: 0,
  cost_estimated: 0,
});
const todayByAccount = ref<
  Record<
    number,
    {
      input_tokens: number;
      output_tokens: number;
      cache_hit_tokens: number;
      cost: number;
      cost_estimated: number;
    }
  >
>({});
const collecting = ref(false);
const toast = ref("");
const lastErrors = ref<string[]>([]);
/** 各账户的时间窗口额度（如 3 小时限额），按账户 id 索引 */
const quotas = ref<Record<number, QuotaWindow[]>>({});
let toastTimer: ReturnType<typeof setTimeout> | null = null;

const totalBalance = computed(() =>
  Object.values(balances.value).reduce((s, b) => s + b.balance, 0)
);

function showToast(msg: string): void {
  toast.value = msg;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (toast.value = ""), 3500);
}

function fmt(n: number): string {
  return n.toLocaleString("zh-CN", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

/** 显示消耗金额：余额差值有效用差值，否则回退 token×单价估算 */
function displayCost(cost: number, costEstimated: number): number {
  return cost > 0.0001 ? cost : costEstimated;
}

export async function ensureData(): Promise<void> {
  await initDb();
  await syncCustomProviders();
  await loadData();
}

export async function loadData(): Promise<void> {
  accounts.value = await listAccounts();
  const lbs = await latestBalances();
  const map: Record<number, BalanceEntry> = {};
  for (const lb of lbs) {
    map[lb.account_id] = {
      balance: lb.balance,
      currency: lb.currency,
      fetched_at: lb.fetched_at,
      available: lb.available,
      granted: lb.granted,
    };
  }
  // 实时今日花费取最新快照里的预算窗口读数，不再依赖可能滞后的 daily_usage。
  // 优先 granted（info.spend）；没有时用 available - balance。
  const liveSpendByAccount: Record<number, number> = {};
  for (const lb of lbs) {
    let spend: number | null = null;
    if (lb.granted !== null && Number.isFinite(lb.granted)) {
      spend = Math.max(0, lb.granted);
    } else if (
      lb.available !== null &&
      Number.isFinite(lb.available) &&
      Number.isFinite(lb.balance)
    ) {
      spend = Math.max(0, lb.available - lb.balance);
    }
    if (spend !== null) liveSpendByAccount[lb.account_id] = spend;
  }
  // 聚合平台余额推算：充值余额 - 累计估算消耗
  for (const acc of accounts.value) {
    if (acc.provider_id === "siliconflow") {
      const cur = map[acc.id];
      if (cur) {
        const est = await accountTotalEstimatedCost(acc.id);
        cur.balance = Math.max(0, cur.balance - est);
      }
    }
  }
  // 自定义日额度账户的余额要等今天的 usage 算完再覆盖，见下方 dailyLimit 循环
  const qRows = await latestQuotas();
  const qMap: Record<number, QuotaWindow[]> = {};
  for (const q of qRows) {
    const list = (qMap[q.account_id] ??= []);
    list.push({
      window: q.window,
      limit: q.limit_amount,
      spent: q.spent,
      remaining: q.limit_amount - q.spent,
      ratio: q.limit_amount > 0 ? q.spent / q.limit_amount : 0,
      resetAt: q.reset_at ?? undefined,
    });
  }
  // 短窗口在前（3h 在 12h/24h 之前），保证 [0] 就是最紧的那条限额
  for (const list of Object.values(qMap)) {
    list.sort((a, b) => windowMinutes(a.window) - windowMinutes(b.window));
  }
  quotas.value = qMap;

  today.value = await todayUsageTotal();
  const byAcc = await todayUsageByAccount();
  const accMap: Record<
    number,
    {
      input_tokens: number;
      output_tokens: number;
      cache_hit_tokens: number;
      cost: number;
      cost_estimated: number;
    }
  > = {};
  for (const u of byAcc) {
    accMap[u.account_id] = {
      input_tokens: u.input_tokens,
      output_tokens: u.output_tokens,
      cache_hit_tokens: u.cache_hit_tokens,
      cost: u.cost,
      cost_estimated: u.cost_estimated,
    };
  }
  // daily_usage 的金额可能因为历史负数采样而停更；实时面板和菜单栏统一改用
  // 最新快照里的本地预算窗口读数。历史表仍只读 gateway_daily_usage。
  for (const [idStr, live] of Object.entries(liveSpendByAccount)) {
    const id = Number(idStr);
    const cur = accMap[id] ?? {
      input_tokens: 0,
      output_tokens: 0,
      cache_hit_tokens: 0,
      cost: 0,
      cost_estimated: 0,
    };
    const oldCost = cur.cost;
    const oldEst = cur.cost_estimated;
    cur.cost = live;
    cur.cost_estimated = 0;
    accMap[id] = cur;
    today.value.cost += live - oldCost;
    today.value.cost_estimated = Math.max(0, today.value.cost_estimated - oldEst);
  }
  // 自定义日额度网关（USTC/LiteLLM）：卡片显示「日额度 - 当日真实消耗」。
  for (const acc of accounts.value) {
    const limit = Number(getCustomConfig(acc.provider_id)?.dailyLimit);
    const cur = map[acc.id];
    if (!Number.isFinite(limit) || limit <= 0 || !cur) continue;
    const live = liveSpendByAccount[acc.id];
    const usage = accMap[acc.id];
    cur.balance = Math.max(
      0,
      live !== undefined ? limit - live : limit - displayCost(usage?.cost ?? 0, usage?.cost_estimated ?? 0)
    );
  }
  balances.value = map;
  todayByAccount.value = accMap;
}

/** 托盘下拉菜单「全部刷新」的广播事件名（与 Rust 侧 tray.rs 的常量一致） */
export const EVENT_REFRESH_ALL_REQUESTED = "refresh-all-requested";

export async function refreshAll(): Promise<{ ok: number; failed: number; errors: string[] }> {
  if (collecting.value) return { ok: 0, failed: 0, errors: [] };
  collecting.value = true;
  try {
    const result = await collectAll();
    await loadData();
    lastErrors.value = result.errors;
    return result;
  } finally {
    collecting.value = false;
  }
}

export {
  accounts,
  balances,
  quotas,
  today,
  todayByAccount,
  collecting,
  toast,
  lastErrors,
  totalBalance,
  showToast,
  fmt,
  displayCost,
};
