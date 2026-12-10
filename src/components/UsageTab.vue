<script setup lang="ts">
import { computed, ref, onMounted } from "vue";
import { useI18n } from "vue-i18n";
import { invoke } from "@tauri-apps/api/core";
import {
  listRecentGatewayUsage,
  gatewayMonthlySummary,
  usageByModel,
  getSetting,
  type RecentGatewayUsageRow,
  type MonthlyUsageRow,
  type ModelUsageRow,
} from "../core/db";
import {
  accounts,
  balances,
  todayByAccount,
  totalBalance as storeTotalBalance,
  fmt,
  displayCost,
  showToast,
} from "../core/dashboardStore";
import { cacheHitRate, fmtRate } from "../core/usageStats";
import UsageHeatmap from "./UsageHeatmap.vue";

const { t } = useI18n();

/** 热力图覆盖的自然月数量（整年 ≈ 53 列，正好铺满加宽后的面板） */
const HEATMAP_MONTHS = 12;

interface RealtimeAccount {
  id: number;
  name: string;
  balance: number;
  currency: string;
  todayCost: number;
}

const recentUsage = ref<RecentGatewayUsageRow[]>([]);
const monthly = ref<MonthlyUsageRow[]>([]);
const modelRank = ref<ModelUsageRow[]>([]);
const exporting = ref(false);
const tokenSyncError = ref("");
const realtime = computed<RealtimeAccount[]>(() =>
  accounts.value.map((a) => {
    const b = balances.value[a.id];
    const u = todayByAccount.value[a.id];
    return {
      id: a.id,
      name: a.name,
      balance: b?.balance ?? 0,
      currency: b?.currency ?? "USD",
      todayCost: u ? displayCost(u.cost, u.cost_estimated) : 0,
    };
  })
);
const totalBalance = storeTotalBalance;
const totalTodayCost = computed(() => realtime.value.reduce((s, a) => s + a.todayCost, 0));

function fmtTok(n: number): string {
  return n.toLocaleString("zh-CN");
}

/**
 * 缓存命中率文案。没有输入 token 时显示「—」而不是 0.0%：
 * 那两种情况含义完全不同（一个是「全部未命中」，一个是「没有数据」）。
 * input_tokens 已包含缓存读取，所以分母直接用它。
 */
function rateText(inputTokens: number, cacheHitTokens: number): string {
  return inputTokens > 0 ? fmtRate(cacheHitRate(inputTokens, cacheHitTokens)) : "—";
}

function isCurrentMonth(month: string): boolean {
  const d = new Date();
  const cur = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
  return month === cur;
}

async function loadUsage(): Promise<void> {
  recentUsage.value = await listRecentGatewayUsage(7);
  monthly.value = await gatewayMonthlySummary(6);
  modelRank.value = await usageByModel(30, 10);
  tokenSyncError.value = (await getSetting("token_sync_error").catch(() => null)) ?? "";
}

function exportCsv(): void {
  void (async () => {
    if (exporting.value) return;
    exporting.value = true;
    try {
      const rows = await listRecentGatewayUsage(90);
      const esc = (s: string | number) => `"${String(s).replace(/"/g, '""')}"`;
      const lines = [
        [
          "utc_date",
          "account",
          "input_tokens",
          "output_tokens",
          "cache_hit_tokens",
          "cache_hit_rate",
          "cost",
        ].join(","),
        ...rows.map(
          (r) =>
            `${esc(r.date)},${esc(r.account_name)},${r.input_tokens},${r.output_tokens},${r.cache_hit_tokens},${cacheHitRate(r.input_tokens, r.cache_hit_tokens).toFixed(4)},${r.cost}`
        ),
      ];
      const path = await invoke<string>("export_usage_csv", { csv: lines.join("\n") });
      showToast(t("dashboard.toast.exportOk", { path }));
    } catch (e) {
      showToast(t("dashboard.toast.exportFail", { err: (e as Error).message || String(e) }));
    } finally {
      exporting.value = false;
    }
  })();
}

onMounted(loadUsage);
</script>

<template>
  <div>
    <div class="panel">
      <div class="panel-head">
        <h3>{{ t("dashboard.realtimeTitle") }}</h3>
        <span class="utc-tag">{{ t("dashboard.localDay") }}</span>
      </div>
      <div class="usage-grid">
        <div class="usage-item">
          <div class="usage-label">{{ t("dashboard.totalBalance") }}</div>
          <div class="usage-value">${{ fmt(totalBalance) }}</div>
        </div>
        <div class="usage-item">
          <div class="usage-label">{{ t("dashboard.todaySpent") }}</div>
          <div class="usage-value">${{ fmt(totalTodayCost) }}</div>
        </div>
      </div>
      <div v-if="realtime.length === 0" class="empty-tip">{{ t("dashboard.noUsage") }}</div>
      <table v-else class="usage-table realtime-table">
        <thead>
          <tr>
            <th>{{ t("dashboard.account") }}</th>
            <th>{{ t("dashboard.accountBalance") }}</th>
            <th>{{ t("dashboard.todaySpent") }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="a in realtime" :key="a.id">
            <td>{{ a.name }}</td>
            <td>{{ fmt(a.balance) }} {{ a.currency }}</td>
            <td>${{ fmt(a.todayCost) }}</td>
          </tr>
        </tbody>
      </table>
      <p class="hint">{{ t("dashboard.realtimeHint") }}</p>
    </div>

    <div class="panel">
      <h3>{{ t("dashboard.heatmapTitle", { months: HEATMAP_MONTHS }) }}</h3>
      <UsageHeatmap :months="HEATMAP_MONTHS" />
    </div>

    <div class="panel">
      <h3>{{ t("dashboard.monthlyTitle") }}</h3>
      <div v-if="monthly.length === 0" class="empty-tip">{{ t("dashboard.noUsage") }}</div>
      <div v-else class="monthly-grid">
        <div
          v-for="m in monthly"
          :key="m.month"
          class="month-card"
          :class="{ current: isCurrentMonth(m.month) }"
        >
          <div class="month-name">{{ m.month }}</div>
          <div class="month-cost">${{ fmt(displayCost(m.cost, m.cost_estimated)) }}</div>
          <div class="month-meta">
            {{ fmtTok(m.input_tokens + m.output_tokens) }} {{ t("dashboard.monthlyTokens") }} ·
            {{ m.days }}
            {{ t("dashboard.monthlyDays") }}
          </div>
          <div class="month-meta">
            {{ t("dashboard.cacheHit") }} {{ fmtTok(m.cache_hit_tokens) }} ·
            {{ rateText(m.input_tokens, m.cache_hit_tokens) }}
          </div>
        </div>
      </div>
    </div>

    <div class="panel">
      <h3>{{ t("dashboard.modelRankTitle") }}</h3>
      <div v-if="modelRank.length === 0" class="empty-tip">{{ t("dashboard.noUsage") }}</div>
      <table v-else class="usage-table">
        <thead>
          <tr>
            <th>{{ t("dashboard.model") }}</th>
            <th>{{ t("dashboard.estimatedCost") }}</th>
            <th>{{ t("dashboard.input") }}</th>
            <th>{{ t("dashboard.output") }}</th>
            <th>{{ t("dashboard.calls") }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="m in modelRank" :key="m.model">
            <td>{{ m.model }}</td>
            <td>${{ fmt(m.cost_estimated) }}</td>
            <td>{{ fmtTok(m.input_tokens) }}</td>
            <td>{{ fmtTok(m.output_tokens) }}</td>
            <td>{{ fmtTok(m.calls) }}</td>
          </tr>
        </tbody>
      </table>
    </div>

    <div class="panel">
      <div class="panel-head">
        <h3>{{ t("dashboard.recent7Utc") }}</h3>
        <button class="btn" :disabled="exporting" @click="exportCsv">
          {{ t("dashboard.exportCsv") }}
        </button>
      </div>
      <p class="hint">{{ t("dashboard.historyUtcHint") }}</p>
      <p v-if="tokenSyncError" class="hint warn">
        {{ t("dashboard.tokenSyncBlocked", { error: tokenSyncError }) }}
      </p>
      <div v-if="recentUsage.length === 0" class="empty-tip">{{ t("dashboard.noUsage") }}</div>
      <table v-else class="usage-table">
        <thead>
          <tr>
            <th>{{ t("dashboard.utcDate") }}</th>
            <th>{{ t("dashboard.account") }}</th>
            <th>{{ t("dashboard.input") }}</th>
            <th>{{ t("dashboard.output") }}</th>
            <th>{{ t("dashboard.cacheHit") }}</th>
            <th>{{ t("dashboard.cacheHitRate") }}</th>
            <th>{{ t("dashboard.cost") }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="u in recentUsage" :key="`${u.account_id}-${u.date}`">
            <td>
              {{ u.date }}
              <span class="utc-tag">{{ u.source === "local" ? t("dashboard.localDay") : "UTC" }}</span>
            </td>
            <td>{{ u.account_name }}</td>
            <td>{{ fmtTok(u.input_tokens) }}</td>
            <td>{{ fmtTok(u.output_tokens) }}</td>
            <td>{{ fmtTok(u.cache_hit_tokens) }}</td>
            <td>{{ rateText(u.input_tokens, u.cache_hit_tokens) }}</td>
            <td>${{ fmt(u.cost) }}</td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>
</template>

<style scoped>
.panel {
  background: var(--c-panel);
  border: 1px solid var(--c-border);
  border-radius: var(--radius);
  padding: 16px;
  margin-bottom: 16px;
}
.panel h3 {
  margin: 0 0 12px;
  font-size: 14px;
  color: var(--c-text-secondary);
}
.panel-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 12px;
}
.panel-head h3 {
  margin: 0;
}
.btn {
  background: var(--c-border-strong);
  border: 1px solid var(--c-border-strong);
  color: var(--c-text);
  border-radius: var(--radius-sm);
  padding: 6px 12px;
  cursor: pointer;
  font-size: 12px;
}
.btn:hover {
  background: rgba(255, 255, 255, 0.14);
}
.btn:disabled {
  opacity: 0.5;
  cursor: default;
}

.monthly-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
  gap: 10px;
}
.month-card {
  background: var(--c-panel);
  border: 1px solid var(--c-border);
  border-radius: 10px;
  padding: 12px;
}
.month-card.current {
  border-color: var(--c-accent-strong);
}
.month-name {
  color: var(--c-text-dim);
  font-size: 12px;
  margin-bottom: 6px;
}
.month-cost {
  font-size: 17px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  color: var(--c-text);
}
.month-meta {
  color: var(--c-text-faint);
  font-size: 11px;
  margin-top: 4px;
}

.usage-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
  gap: 12px;
}
.realtime-table {
  margin-top: 12px;
}
.utc-tag {
  display: inline-block;
  padding: 1px 6px;
  border: 1px solid var(--c-border-strong);
  border-radius: 999px;
  color: var(--c-text-faint);
  font-size: 10px;
  line-height: 1.6;
  vertical-align: middle;
}
.usage-item {
  background: var(--c-panel);
  border-radius: 10px;
  padding: 14px;
}
.usage-label {
  color: var(--c-text-dim);
  font-size: 12px;
  margin-bottom: 6px;
}
.usage-value {
  font-size: 18px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  color: var(--c-text);
}

.hint {
  color: var(--c-text-faint);
  font-size: 12px;
  margin: 6px 0 0;
  line-height: 1.7;
}
.hint.warn {
  color: var(--c-warn);
  border-left: 2px solid var(--c-warn);
  padding-left: 8px;
  white-space: pre-wrap;
}
.empty-tip {
  color: var(--c-text-faint);
  padding: 20px;
  text-align: center;
}

.usage-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 13px;
  color: var(--c-text);
}
.usage-table th,
.usage-table td {
  text-align: left;
  padding: 8px 10px;
  border-bottom: 1px solid var(--c-border);
  font-variant-numeric: tabular-nums;
}
.usage-table th {
  color: var(--c-text-dim);
  font-weight: 500;
  font-size: 12px;
}
.usage-table tr:hover td {
  background: rgba(255, 255, 255, 0.02);
}
</style>
