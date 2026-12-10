-- 自动 Gas 控制器只追加账本（路径 A）：
--
--   1. 只追加、永不覆写历史：每一行记录一个 24h 整周期的外部权威观测快照
--      （Cloudflare GraphQL + AE/D1）、控制器内部状态（前馈 EWMA 与累计盈亏水库）
--      以及产出并生效的动态 Gas 参数（CPU 乘数 + read_subsidy）。
--   2. 零二级索引：主键 INTEGER PRIMARY KEY AUTOINCREMENT 兼任最新 epoch 逆序点查路径
--      （ORDER BY epoch_id DESC LIMIT 1 仅读 1 行 = 1 纳；每次 Cron 追加仅写 1 行 = 1,000 纳/天）。
--   3. 公开可复算：`/api/v1/gas/epochs` 完整公开历史行与源码超参数，任何外部审计者
--      将上一行状态与本行观测代入开源纯函数 `stepGasController()` 均可逐纳复算。
CREATE TABLE IF NOT EXISTS gas_epochs (
  epoch_id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  effective_at                INTEGER NOT NULL,
  window_start                INTEGER NOT NULL,
  window_end                  INTEGER NOT NULL,

  -- 外部权威观测快照（Cloudflare GraphQL + Analytics Engine / D1）
  cf_invocations              INTEGER NOT NULL,
  cf_cpu_us                   INTEGER NOT NULL,
  cf_d1_rows_read             INTEGER NOT NULL DEFAULT 0,
  cf_d1_rows_written          INTEGER NOT NULL DEFAULT 0,
  billed_inferences           INTEGER NOT NULL,
  billed_output_tokens        INTEGER NOT NULL,
  billed_cpu_nanos            INTEGER NOT NULL,
  billed_read_subsidy_nanos   INTEGER NOT NULL,
  billed_d1_read_nanos        INTEGER NOT NULL DEFAULT 0,
  billed_d1_write_nanos       INTEGER NOT NULL DEFAULT 0,

  -- 正交物理成本核算（纳美元）
  actual_cpu_nanos            INTEGER NOT NULL,
  actual_read_cost_nanos      INTEGER NOT NULL,
  accountable_read_cost_nanos INTEGER NOT NULL,
  read_ratio_bps              INTEGER NOT NULL,
  read_anomaly_clamped        INTEGER NOT NULL DEFAULT 0,

  -- 控制器内部确定性状态
  cpu_ff_bps                  INTEGER NOT NULL,
  cpu_pool_nanos              INTEGER NOT NULL,
  cpu_work_ewma_nanos         INTEGER NOT NULL,
  read_ff_nanos               INTEGER NOT NULL,
  read_pool_nanos             INTEGER NOT NULL,
  inferences_ewma             INTEGER NOT NULL,

  -- 产出并生效的动态 Gas 参数（受代码内硬护栏约束）
  cpu_multiplier_bps          INTEGER NOT NULL,
  cpu_base_nanos              INTEGER NOT NULL,
  cpu_per_kb_nanos            INTEGER NOT NULL,
  cpu_bridge_nanos            INTEGER NOT NULL,
  cpu_stream_nanos            INTEGER NOT NULL,
  read_subsidy_nanos          INTEGER NOT NULL,

  -- 审计元信息
  trigger_source              TEXT NOT NULL DEFAULT 'cron',
  skipped_reason              TEXT,
  created_at                  INTEGER NOT NULL
);
