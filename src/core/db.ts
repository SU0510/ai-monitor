import Database from "@tauri-apps/plugin-sql";

export interface AccountRow {
  id: number;
  provider_id: string;
  name: string;
  enabled: number;
  created_at: string;
}

export interface BalanceRow {
  id: number;
  account_id: number;
  balance: number;
  currency: string;
  available: number | null;
  granted: number | null;
  fetched_at: string;
}

export interface DailyUsageRow {
  id: number;
  account_id: number;
  date: string;
  input_tokens: number;
  output_tokens: number;
  cache_hit_tokens: number;
  cost: number;
  source: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  provider_id TEXT NOT NULL,
  name TEXT NOT NULL,
  enabled INTEGER DEFAULT 1,
  created_at TEXT DEFAULT (datetime('now', 'localtime'))
);

CREATE TABLE IF NOT EXISTS balance_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL,
  balance REAL NOT NULL,
  currency TEXT DEFAULT 'USD',
  available REAL,
  granted REAL,
  fetched_at TEXT DEFAULT (datetime('now', 'localtime'))
);

CREATE TABLE IF NOT EXISTS daily_usage (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL,
  date TEXT NOT NULL,
  input_tokens INTEGER DEFAULT 0,
  output_tokens INTEGER DEFAULT 0,
  cache_hit_tokens INTEGER DEFAULT 0,
  cost REAL DEFAULT 0,
  cost_estimated REAL DEFAULT 0,
  source TEXT DEFAULT 'manual',
  UNIQUE(account_id, date)
);

CREATE TABLE IF NOT EXISTS gateway_daily_usage (
  account_id INTEGER NOT NULL,
  gateway_date TEXT NOT NULL,
  input_tokens INTEGER DEFAULT 0,
  output_tokens INTEGER DEFAULT 0,
  cache_hit_tokens INTEGER DEFAULT 0,
  spend REAL DEFAULT 0,
  api_requests INTEGER DEFAULT 0,
  total_tokens INTEGER DEFAULT 0,
  raw_json TEXT NOT NULL,
  fetched_at TEXT DEFAULT (datetime('now', 'localtime')),
  PRIMARY KEY (account_id, gateway_date)
);

CREATE TABLE IF NOT EXISTS usage_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL,
  model TEXT,
  input_tokens INTEGER DEFAULT 0,
  output_tokens INTEGER DEFAULT 0,
  cost_estimated REAL DEFAULT 0,
  created_at TEXT DEFAULT (datetime('now', 'localtime'))
);

-- 时间窗口额度快照（如 LiteLLM 每 3h / 12h 的 budget），每次采集覆盖式追加
CREATE TABLE IF NOT EXISTS quota_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL,
  window TEXT NOT NULL,
  limit_amount REAL NOT NULL,
  spent REAL NOT NULL,
  currency TEXT DEFAULT 'USD',
  reset_at TEXT,
  fetched_at TEXT DEFAULT (datetime('now', 'localtime'))
);

CREATE INDEX IF NOT EXISTS idx_quota_account_window ON quota_snapshots (account_id, window, id);

CREATE TABLE IF NOT EXISTS price_table (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  provider_id TEXT NOT NULL,
  model TEXT NOT NULL,
  input_price REAL DEFAULT 0,
  output_price REAL DEFAULT 0,
  cache_hit_price REAL DEFAULT 0,
  currency TEXT DEFAULT 'USD',
  UNIQUE(provider_id, model)
);

CREATE TABLE IF NOT EXISTS alert_rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER,
  type TEXT DEFAULT 'balance_low',
  threshold REAL,
  enabled INTEGER DEFAULT 1,
  channels TEXT DEFAULT '[]'
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT
);

-- 模型单价种子（元/百万 tokens，可在设置中修改）
INSERT OR IGNORE INTO price_table (provider_id, model, input_price, output_price, cache_hit_price, currency) VALUES
('deepseek', 'deepseek-chat', 2.0, 3.0, 0.2, 'CNY'),
('deepseek', 'deepseek-v4-flash', 2.0, 3.0, 0.2, 'CNY'),
('deepseek', 'deepseek-v4-pro', 2.0, 3.0, 0.2, 'CNY');
`;

// 一次性迁移：回填历史费用（按默认 DeepSeek 单价估算历史 proxy 记录）
// 旧版 SCHEMA 每次启动都执行这个 UPDATE，可能用写死的单价覆盖实际费用；
// 改为仅首次建库后执行一次（通过 settings.migration_backfill_v1 标记）。
const MIGRATION_BACKFILL_V1 = `
-- 回填历史费用（按默认 DeepSeek 单价估算历史 proxy 记录）
UPDATE daily_usage
SET cost = (input_tokens - cache_hit_tokens) * 2.0 / 1000000
        + cache_hit_tokens * 0.2 / 1000000
        + output_tokens * 3.0 / 1000000
WHERE cost = 0 AND source = 'proxy' AND date >= date('now', 'localtime', '-30 days');
`;

let db: Database | null = null;

export async function initDb(): Promise<Database> {
  if (db) return db;
  db = await Database.load("sqlite:ai-monitor.db");
  await db.execute(SCHEMA);
  // 老库迁移：补充 cost_estimated 列
  try {
    await db.execute("ALTER TABLE daily_usage ADD COLUMN cost_estimated REAL DEFAULT 0");
  } catch {
    // 列已存在，忽略
  }
  // 一次性历史费用回填（仅首次，避免每次启动都用死单价覆盖）
  try {
    const rows = await db.select<{ value: string }[]>(
      "SELECT value FROM settings WHERE key = 'migration_backfill_v1'"
    );
    if (rows.length === 0) {
      await db.execute(MIGRATION_BACKFILL_V1);
      await db.execute(
        "INSERT INTO settings (key, value) VALUES ('migration_backfill_v1', 'done') ON CONFLICT(key) DO UPDATE SET value = excluded.value"
      );
    }
  } catch {
    // 迁移失败不阻塞启动
  }
  // 限额快照只需最新值，清掉 7 天前的历史（占比小于余额快照，无需按天聚合）
  await db
    .execute(
      "DELETE FROM quota_snapshots WHERE fetched_at < datetime('now', 'localtime', '-7 days')"
    )
    .catch(() => undefined);
  return db;
}

export function getDb(): Database {
  if (!db) throw new Error("数据库尚未初始化，请先调用 initDb()");
  return db;
}

// ---------------- accounts ----------------

export async function listAccounts(): Promise<AccountRow[]> {
  const d = getDb();
  return d.select<AccountRow[]>("SELECT * FROM accounts ORDER BY id ASC");
}

export async function addAccount(providerId: string, name: string): Promise<number> {
  const d = getDb();
  // 注意：不能用 SELECT last_insert_rowid()（连接池下可能拿到其他连接的 0），
  // 必须用 execute 返回的 lastInsertId（插件在同一连接内获取）
  const result = await d.execute("INSERT INTO accounts (provider_id, name) VALUES ($1, $2)", [
    providerId,
    name,
  ]);
  return result.lastInsertId ?? 0;
}

export async function deleteAccount(id: number): Promise<void> {
  const d = getDb();
  await d.execute("DELETE FROM accounts WHERE id = $1", [id]);
  await d.execute("DELETE FROM balance_snapshots WHERE account_id = $1", [id]);
  await d.execute("DELETE FROM daily_usage WHERE account_id = $1", [id]);
  await d.execute("DELETE FROM gateway_daily_usage WHERE account_id = $1", [id]);
  await d.execute("DELETE FROM quota_snapshots WHERE account_id = $1", [id]);
  // 代理记账写的事件也带 account_id：不删的话删掉账户后这些用量会一直留在库里，
  // 「模型用量排行」是直接聚合 usage_events 的，会继续把这些已删账户的量算进去。
  await d.execute("DELETE FROM usage_events WHERE account_id = $1", [id]);
  await d.execute("DELETE FROM alert_rules WHERE account_id = $1", [id]);
}

export async function setAccountEnabled(id: number, enabled: boolean): Promise<void> {
  const d = getDb();
  await d.execute("UPDATE accounts SET enabled = $1 WHERE id = $2", [enabled ? 1 : 0, id]);
}

/** 重命名账户：同一 baseUrl 的多把 key 靠名字区分（菜单栏也用它做标签） */
export async function renameAccount(id: number, name: string): Promise<void> {
  const d = getDb();
  await d.execute("UPDATE accounts SET name = $1 WHERE id = $2", [name, id]);
}

// ---------------- balance snapshots ----------------

export interface BalanceInfo {
  balance: number;
  currency: string;
  available?: number;
  granted?: number;
}

export async function saveBalanceSnapshot(accountId: number, info: BalanceInfo): Promise<void> {
  const d = getDb();
  await d.execute(
    "INSERT INTO balance_snapshots (account_id, balance, currency, available, granted) VALUES ($1, $2, $3, $4, $5)",
    [accountId, info.balance, info.currency, info.available ?? null, info.granted ?? null]
  );
}

/** 每个账户的最新余额 */
export async function latestBalances(): Promise<
  {
    account_id: number;
    balance: number;
    currency: string;
    fetched_at: string;
    available: number | null;
    granted: number | null;
  }[]
> {
  const d = getDb();
  return d.select<
    {
      account_id: number;
      balance: number;
      currency: string;
      fetched_at: string;
      available: number | null;
      granted: number | null;
    }[]
  >(
    `SELECT s.account_id, s.balance, s.currency, s.fetched_at, s.available, s.granted
     FROM balance_snapshots s
     INNER JOIN (
       SELECT account_id, MAX(id) AS max_id
       FROM balance_snapshots GROUP BY account_id
     ) m ON s.id = m.max_id`
  );
}

/** 某账户最近 N 天的余额趋势 */
export async function balanceSeries(accountId: number, days = 30): Promise<BalanceRow[]> {
  const d = getDb();
  return d.select<BalanceRow[]>(
    `SELECT * FROM balance_snapshots
     WHERE account_id = $1 AND fetched_at >= datetime('now', 'localtime', ?)
     ORDER BY fetched_at ASC`,
    [accountId, `-${days} days`]
  );
}

/** 某账户从指定日期起的余额趋势（自定义范围） */
export async function balanceSeriesFrom(
  accountId: number,
  startDate: string
): Promise<BalanceRow[]> {
  const d = getDb();
  return d.select<BalanceRow[]>(
    `SELECT * FROM balance_snapshots
     WHERE account_id = $1 AND date(fetched_at) >= $2
     ORDER BY fetched_at ASC`,
    [accountId, startDate]
  );
}

/** 某账户每日 token 用量（近 N 天） */
export async function dailyUsageSeries(
  accountId: number,
  days = 30
): Promise<{ date: string; tokens: number }[]> {
  const d = getDb();
  return d.select<{ date: string; tokens: number }[]>(
    `SELECT date, COALESCE(SUM(input_tokens + output_tokens), 0) AS tokens
     FROM daily_usage
     WHERE account_id = $1 AND date >= date('now', 'localtime', $2)
     GROUP BY date
     ORDER BY date ASC`,
    [accountId, `-${days} days`]
  );
}

/** 每次调用的 token 事件（分钟级，近 N 天） */
export async function usageEventsSeries(
  accountId: number,
  days = 30
): Promise<{ created_at: string; input_tokens: number; output_tokens: number }[]> {
  const d = getDb();
  return d.select<{ created_at: string; input_tokens: number; output_tokens: number }[]>(
    `SELECT created_at, input_tokens, output_tokens
     FROM usage_events
     WHERE account_id = $1 AND created_at >= datetime('now', 'localtime', $2)
     ORDER BY created_at ASC`,
    [accountId, `-${days} days`]
  );
}

/** 每次调用的 token 事件（分钟级，从指定日期起） */
export async function usageEventsFrom(
  accountId: number,
  startDate: string
): Promise<{ created_at: string; input_tokens: number; output_tokens: number }[]> {
  const d = getDb();
  return d.select<{ created_at: string; input_tokens: number; output_tokens: number }[]>(
    `SELECT created_at, input_tokens, output_tokens
     FROM usage_events
     WHERE account_id = $1 AND date(created_at) >= $2
     ORDER BY created_at ASC`,
    [accountId, startDate]
  );
}

/** 某账户累计估算消耗（token×单价，用于聚合平台余额推算） */
export async function accountTotalEstimatedCost(accountId: number): Promise<number> {
  const d = getDb();
  const rows = await d.select<{ total: number }[]>(
    "SELECT COALESCE(SUM(cost_estimated), 0) AS total FROM daily_usage WHERE account_id = $1",
    [accountId]
  );
  return rows[0]?.total ?? 0;
}

// ---------------- quota snapshots（时间窗口额度） ----------------

export interface QuotaRow {
  account_id: number;
  window: string;
  limit_amount: number;
  spent: number;
  currency: string;
  reset_at: string | null;
  fetched_at: string;
}

/** 覆盖式写入某账户各窗口的最新额度（每次采集调用） */
export async function saveQuotaSnapshot(
  accountId: number,
  quota: { window: string; limit: number; spent: number; resetAt?: string },
  currency: string
): Promise<void> {
  const d = getDb();
  await d.execute(
    `INSERT INTO quota_snapshots (account_id, window, limit_amount, spent, currency, reset_at)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [accountId, quota.window, quota.limit, quota.spent, currency, quota.resetAt ?? null]
  );
}

/** 每个账户每个窗口的最新一条额度快照 */
export async function latestQuotas(): Promise<QuotaRow[]> {
  const d = getDb();
  return d.select<QuotaRow[]>(
    `SELECT q.account_id, q.window, q.limit_amount, q.spent, q.currency, q.reset_at, q.fetched_at
     FROM quota_snapshots q
     INNER JOIN (
       SELECT account_id, window, MAX(id) AS max_id
       FROM quota_snapshots GROUP BY account_id, window
     ) m ON q.id = m.max_id`
  );
}

// ---------------- daily usage ----------------

export async function upsertDailyUsage(
  accountId: number,
  date: string,
  usage: { input?: number; output?: number; cacheHit?: number; cost?: number; source?: string }
): Promise<void> {
  const d = getDb();
  const cols = ["account_id", "date", "input_tokens", "output_tokens", "cache_hit_tokens", "cost"];
  const vals: (number | string)[] = [
    accountId,
    date,
    usage.input ?? 0,
    usage.output ?? 0,
    usage.cacheHit ?? 0,
    usage.cost ?? 0,
  ];
  // source 仅在显式提供时写入：新行用给定值（缺省走表 DEFAULT 'manual'），
  // 冲突更新时 COALESCE(excluded.source, 旧值) 即「未提供则保留原值」。
  if (usage.source !== undefined) {
    cols.push("source");
    vals.push(usage.source);
  }
  const placeholders = cols.map((_, i) => `$${i + 1}`).join(", ");
  await d.execute(
    `INSERT INTO daily_usage (${cols.join(", ")}) VALUES (${placeholders})
     ON CONFLICT(account_id, date) DO UPDATE SET
       input_tokens = daily_usage.input_tokens + excluded.input_tokens,
       output_tokens = daily_usage.output_tokens + excluded.output_tokens,
       cache_hit_tokens = daily_usage.cache_hit_tokens + excluded.cache_hit_tokens,
       cost = daily_usage.cost + excluded.cost,
       source = COALESCE(excluded.source, daily_usage.source)`,
    vals
  );
}

/**
 * 写入网关同步来的逐日用量（**覆盖**式，不是累加）。
 *
 * 与 upsertDailyUsage 的累加语义刻意不同：网关给的是「那一天的总量」，
 * 重复同步同一天必须得到同一个结果，累加会让每次采集都把数字翻一倍。
 *
 * cost 只在调用方真的给到数字时才写：接口没返回金额字段时传 undefined，
 * 这样不会把已有的金额（余额差值算出来的）抹成 0。
 *
 * source 跟着金额走：真的写入了网关金额才标成 gateway（此后余额差值不再覆盖它，
 * 见 collector.syncCostFromBalance）。只同步到 token 而没同步到金额时，source 保持原样 ——
 * 那一行的金额仍归余额差值维护，标成 gateway 会让它再也不更新。
 */
export async function setDailyUsage(
  accountId: number,
  date: string,
  usage: { input: number; output: number; cacheHit: number; cost?: number }
): Promise<void> {
  const d = getDb();
  const cost = usage.cost !== undefined && Number.isFinite(usage.cost) ? usage.cost : null;
  const source = cost === null ? null : "gateway";
  await d.execute(
    `INSERT INTO daily_usage (account_id, date, input_tokens, output_tokens, cache_hit_tokens, cost, source)
     VALUES ($1, $2, $3, $4, $5, COALESCE($6, 0), COALESCE($7, 'gateway'))
     ON CONFLICT(account_id, date) DO UPDATE SET
       input_tokens = excluded.input_tokens,
       output_tokens = excluded.output_tokens,
       cache_hit_tokens = excluded.cache_hit_tokens,
       cost = COALESCE($6, daily_usage.cost),
       source = COALESCE($7, daily_usage.source)`,
    [accountId, date, usage.input, usage.output, usage.cacheHit, cost, source]
  );
}

export async function listDailyUsage(accountId: number, days = 30): Promise<DailyUsageRow[]> {
  const d = getDb();
  return d.select<DailyUsageRow[]>(
    `SELECT * FROM daily_usage
     WHERE account_id = $1 AND date >= date('now', 'localtime', ?)
     ORDER BY date ASC`,
    [accountId, `-${days} days`]
  );
}

export async function todayUsageTotal(): Promise<{
  input_tokens: number;
  output_tokens: number;
  cache_hit_tokens: number;
  cost: number;
  cost_estimated: number;
}> {
  const d = getDb();
  const rows = await d.select<
    {
      input_tokens: number;
      output_tokens: number;
      cache_hit_tokens: number;
      cost: number;
      cost_estimated: number;
    }[]
  >(
    `SELECT COALESCE(SUM(input_tokens), 0) AS input_tokens,
            COALESCE(SUM(output_tokens), 0) AS output_tokens,
            COALESCE(SUM(cache_hit_tokens), 0) AS cache_hit_tokens,
            COALESCE(SUM(cost), 0) AS cost,
            COALESCE(SUM(cost_estimated), 0) AS cost_estimated
     FROM daily_usage WHERE date = date('now', 'localtime')`
  );
  return (
    rows[0] ?? {
      input_tokens: 0,
      output_tokens: 0,
      cache_hit_tokens: 0,
      cost: 0,
      cost_estimated: 0,
    }
  );
}

/** 今日每个账户的用量与消耗 */
export async function todayUsageByAccount(): Promise<
  {
    account_id: number;
    input_tokens: number;
    output_tokens: number;
    cache_hit_tokens: number;
    cost: number;
    cost_estimated: number;
  }[]
> {
  const d = getDb();
  return d.select<
    {
      account_id: number;
      input_tokens: number;
      output_tokens: number;
      cache_hit_tokens: number;
      cost: number;
      cost_estimated: number;
    }[]
  >(
    `SELECT account_id,
            COALESCE(SUM(input_tokens), 0) AS input_tokens,
            COALESCE(SUM(output_tokens), 0) AS output_tokens,
            COALESCE(SUM(cache_hit_tokens), 0) AS cache_hit_tokens,
            COALESCE(SUM(cost), 0) AS cost,
            COALESCE(SUM(cost_estimated), 0) AS cost_estimated
     FROM daily_usage
     WHERE date = date('now', 'localtime')
     GROUP BY account_id`
  );
}

/** 最近 N 天各账户用量（跨账户联表） */
export interface RecentUsageRow {
  id: number;
  account_id: number;
  date: string;
  input_tokens: number;
  output_tokens: number;
  cache_hit_tokens: number;
  cost: number;
  source: string;
  account_name: string;
  provider_id: string;
}

export async function listRecentUsage(days = 7): Promise<RecentUsageRow[]> {
  const d = getDb();
  return d.select<RecentUsageRow[]>(
    `SELECT u.id, u.account_id, u.date, u.input_tokens, u.output_tokens, u.cache_hit_tokens,
            u.cost, u.source, a.name AS account_name, a.provider_id
     FROM daily_usage u
     INNER JOIN accounts a ON u.account_id = a.id
     WHERE u.date >= date('now', 'localtime', $1)
     ORDER BY u.date DESC, u.account_id ASC`,
    [`-${days} days`]
  );
}

// ---------------- 网关逐日原始历史（UTC 日） ----------------

export interface GatewayDailyInput {
  date: string;
  input: number;
  output: number;
  cacheHit: number;
  spend: number;
  apiRequests: number;
  totalTokens: number;
  rawJson: string;
}

/** 原样保存网关逐日接口的结果；历史表只读这张表，不跟本地费用混写。 */
export async function saveGatewayDailyUsage(
  accountId: number,
  rows: readonly GatewayDailyInput[]
): Promise<void> {
  const d = getDb();
  for (const r of rows) {
    await d.execute(
      `INSERT INTO gateway_daily_usage
         (account_id, gateway_date, input_tokens, output_tokens, cache_hit_tokens,
          spend, api_requests, total_tokens, raw_json, fetched_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, datetime('now','localtime'))
       ON CONFLICT(account_id, gateway_date) DO UPDATE SET
         input_tokens = excluded.input_tokens,
         output_tokens = excluded.output_tokens,
         cache_hit_tokens = excluded.cache_hit_tokens,
         spend = excluded.spend,
         api_requests = excluded.api_requests,
         total_tokens = excluded.total_tokens,
         raw_json = excluded.raw_json,
         fetched_at = excluded.fetched_at`,
      [
        accountId,
        r.date,
        r.input,
        r.output,
        r.cacheHit,
        r.spend,
        r.apiRequests,
        r.totalTokens,
        r.rawJson,
      ]
    );
  }
}

export interface RecentGatewayUsageRow {
  account_id: number;
  date: string;
  input_tokens: number;
  output_tokens: number;
  cache_hit_tokens: number;
  cost: number;
  account_name: string;
  provider_id: string;
  /** gateway = 网关原始 UTC 日；local = 网关不可用时用本地预算日金额兜底 */
  source: "gateway" | "local";
}

/**
 * 最近 N 个“已结束”的历史日。
 *
 * 优先用网关原始 UTC 日；若网关逐日接口不可用（例如虚拟 key 没有
 * /user/daily/activity 权限），用本地 daily_usage 的金额补上缺失的日期。
 * 兜底行的 token 恒为 0、日期为本地日，UI 会标注来源。
 */
export async function listRecentGatewayUsage(days = 7): Promise<RecentGatewayUsageRow[]> {
  const d = getDb();
  return d.select<RecentGatewayUsageRow[]>(
    `WITH gateway AS (
       SELECT g.account_id, g.gateway_date AS date,
              g.input_tokens, g.output_tokens, g.cache_hit_tokens,
              g.spend AS cost, 'gateway' AS source
       FROM gateway_daily_usage g
       WHERE g.gateway_date >= date('now', $1)
         AND g.gateway_date < date('now')
     ), local_rows AS (
       SELECT u.account_id, u.date,
              0 AS input_tokens, 0 AS output_tokens, 0 AS cache_hit_tokens,
              u.cost, 'local' AS source
       FROM daily_usage u
       WHERE u.date >= date('now', 'localtime', $1)
         AND u.date < date('now', 'localtime')
         AND NOT EXISTS (
           SELECT 1 FROM gateway_daily_usage g
           WHERE g.account_id = u.account_id AND g.gateway_date = u.date
         )
     )
     SELECT m.account_id, m.date, m.input_tokens, m.output_tokens, m.cache_hit_tokens,
            m.cost, a.name AS account_name, a.provider_id, m.source
     FROM (SELECT * FROM gateway UNION ALL SELECT * FROM local_rows) m
     INNER JOIN accounts a ON m.account_id = a.id
     ORDER BY m.date DESC, m.account_id ASC`,
    [`-${days} days`]
  );
}

// ---------------- 日粒度热力图 ----------------

/** 单日全账户合计（供日历热力图使用；只返回有记录的日期） */
export interface DailyTotalRow {
  date: string;
  tokens: number;
  input_tokens: number;
  cache_hit_tokens: number;
  cost: number;
  cost_estimated: number;
  accounts: number;
}

export async function dailyTotals(months = 6): Promise<DailyTotalRow[]> {
  const d = getDb();
  return d.select<DailyTotalRow[]>(
    `SELECT date,
            COALESCE(SUM(input_tokens + output_tokens), 0) AS tokens,
            COALESCE(SUM(input_tokens), 0) AS input_tokens,
            COALESCE(SUM(cache_hit_tokens), 0) AS cache_hit_tokens,
            COALESCE(SUM(cost), 0) AS cost,
            COALESCE(SUM(cost_estimated), 0) AS cost_estimated,
            COUNT(DISTINCT account_id) AS accounts
     FROM daily_usage
     WHERE date >= date('now', 'localtime', $1)
     GROUP BY date
     ORDER BY date ASC`,
    [`-${Math.max(1, months) * 31 + 7} days`]
  );
}

/**
 * 热力图用的日合计：网关 UTC 日优先，网关不可用时用本地预算日金额补齐。
 * 兜底行的 token 恒为 0；只统计已结束的日（本地日以本机 0 点为准）。
 */
export async function gatewayDailyTotals(months = 6): Promise<DailyTotalRow[]> {
  const d = getDb();
  return d.select<DailyTotalRow[]>(
    `WITH merged AS (
       SELECT gateway_date AS date,
              input_tokens + output_tokens AS tokens,
              input_tokens, cache_hit_tokens, spend AS cost,
              0 AS cost_estimated, account_id
       FROM gateway_daily_usage
       WHERE gateway_date >= date('now', $1)
         AND gateway_date < date('now')
       UNION ALL
       SELECT u.date, 0 AS tokens, 0 AS input_tokens, 0 AS cache_hit_tokens,
              u.cost, u.cost_estimated, u.account_id
       FROM daily_usage u
       WHERE u.date >= date('now', 'localtime', $1)
         AND u.date < date('now', 'localtime')
         AND NOT EXISTS (
           SELECT 1 FROM gateway_daily_usage g
           WHERE g.account_id = u.account_id AND g.gateway_date = u.date
         )
     )
     SELECT date,
            COALESCE(SUM(tokens), 0) AS tokens,
            COALESCE(SUM(input_tokens), 0) AS input_tokens,
            COALESCE(SUM(cache_hit_tokens), 0) AS cache_hit_tokens,
            COALESCE(SUM(cost), 0) AS cost,
            COALESCE(SUM(cost_estimated), 0) AS cost_estimated,
            COUNT(DISTINCT account_id) AS accounts
     FROM merged
     GROUP BY date
     ORDER BY date ASC`,
    [`-${Math.max(1, months) * 31 + 7} days`]
  );
}

// ---------------- 月度账单 & 模型排行 ----------------

/** 最近 N 个月的月度汇总（费用取权威值 cost，token 为合计） */
export interface MonthlyUsageRow {
  month: string;
  cost: number;
  cost_estimated: number;
  input_tokens: number;
  output_tokens: number;
  cache_hit_tokens: number;
  days: number;
}

export async function monthlyUsageSummary(months = 6): Promise<MonthlyUsageRow[]> {
  const d = getDb();
  return d.select<MonthlyUsageRow[]>(
    `SELECT substr(date, 1, 7) AS month,
            COALESCE(SUM(cost), 0) AS cost,
            COALESCE(SUM(cost_estimated), 0) AS cost_estimated,
            COALESCE(SUM(input_tokens), 0) AS input_tokens,
            COALESCE(SUM(output_tokens), 0) AS output_tokens,
            COALESCE(SUM(cache_hit_tokens), 0) AS cache_hit_tokens,
            COUNT(DISTINCT date) AS days
     FROM daily_usage
     WHERE date >= date('now', 'localtime', $1)
     GROUP BY month
     ORDER BY month ASC`,
    [`-${Math.max(1, months) * 30} days`]
  );
}

/**
 * 月度账单的日历史：网关 UTC 日优先，网关不可用时用本地预算日金额补齐。
 * 兜底行 token 为 0，费用来自本地 daily_usage。
 */
export async function gatewayMonthlySummary(months = 6): Promise<MonthlyUsageRow[]> {
  const d = getDb();
  return d.select<MonthlyUsageRow[]>(
    `WITH merged AS (
       SELECT gateway_date AS date, spend AS cost, 0 AS cost_estimated,
              input_tokens, output_tokens, cache_hit_tokens, account_id
       FROM gateway_daily_usage
       WHERE gateway_date >= date('now', $1)
         AND gateway_date < date('now')
       UNION ALL
       SELECT u.date, u.cost, u.cost_estimated,
              0 AS input_tokens, 0 AS output_tokens, 0 AS cache_hit_tokens, u.account_id
       FROM daily_usage u
       WHERE u.date >= date('now', 'localtime', $1)
         AND u.date < date('now', 'localtime')
         AND NOT EXISTS (
           SELECT 1 FROM gateway_daily_usage g
           WHERE g.account_id = u.account_id AND g.gateway_date = u.date
         )
     )
     SELECT substr(date, 1, 7) AS month,
            COALESCE(SUM(cost), 0) AS cost,
            COALESCE(SUM(cost_estimated), 0) AS cost_estimated,
            COALESCE(SUM(input_tokens), 0) AS input_tokens,
            COALESCE(SUM(output_tokens), 0) AS output_tokens,
            COALESCE(SUM(cache_hit_tokens), 0) AS cache_hit_tokens,
            COUNT(DISTINCT date) AS days
     FROM merged
     GROUP BY month
     ORDER BY month ASC`,
    [`-${Math.max(1, months) * 30} days`]
  );
}

/** 近 N 天各模型用量排行（源数据来自代理记录的 usage_events） */
export interface ModelUsageRow {
  model: string;
  input_tokens: number;
  output_tokens: number;
  cost_estimated: number;
  calls: number;
}

export async function usageByModel(days = 30, limit = 10): Promise<ModelUsageRow[]> {
  const d = getDb();
  return d.select<ModelUsageRow[]>(
    `SELECT COALESCE(model, 'unknown') AS model,
            COALESCE(SUM(input_tokens), 0) AS input_tokens,
            COALESCE(SUM(output_tokens), 0) AS output_tokens,
            COALESCE(SUM(cost_estimated), 0) AS cost_estimated,
            COUNT(*) AS calls
     FROM usage_events
     WHERE created_at >= datetime('now', 'localtime', $1)
     GROUP BY model
     ORDER BY cost_estimated DESC
     LIMIT $2`,
    [`-${days} days`, limit]
  );
}

// ---------------- settings ----------------
export async function getSetting(key: string): Promise<string | null> {
  const d = getDb();
  const rows = await d.select<{ value: string }[]>("SELECT value FROM settings WHERE key = $1", [
    key,
  ]);
  return rows.length > 0 ? rows[0].value : null;
}

export async function setSetting(key: string, value: string): Promise<void> {
  const d = getDb();
  await d.execute(
    `INSERT INTO settings (key, value) VALUES ($1, $2)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    [key, value]
  );
}

// ---------------- price_table --------------

export interface PriceRow {
  id: number;
  provider_id: string;
  model: string;
  input_price: number;
  output_price: number;
  cache_hit_price: number;
  currency: string;
}

export async function listPrices(): Promise<PriceRow[]> {
  const d = getDb();
  return d.select<PriceRow[]>("SELECT * FROM price_table ORDER BY provider_id, model");
}

export async function upsertPrice(p: {
  providerId: string;
  model: string;
  inputPrice: number;
  outputPrice: number;
  cacheHitPrice: number;
  currency?: string;
}): Promise<void> {
  const d = getDb();
  await d.execute(
    `INSERT INTO price_table (provider_id, model, input_price, output_price, cache_hit_price, currency)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT(provider_id, model) DO UPDATE SET
       input_price = excluded.input_price,
       output_price = excluded.output_price,
       cache_hit_price = excluded.cache_hit_price,
       currency = excluded.currency`,
    [p.providerId, p.model, p.inputPrice, p.outputPrice, p.cacheHitPrice, p.currency ?? "USD"]
  );
}
