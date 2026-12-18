-- 异步视频生成任务的最小路由与结算账表（严格 ZDR：不存 prompt、素材 URL 或输出视频链接）。
-- 主键 (address, job_id) 采用 WITHOUT ROWID 聚簇表，0 二级索引：提交 1 行写、轮询按主键 1 行读、终态 CAS 结算 1 行写。
CREATE TABLE IF NOT EXISTS video_jobs (
  address              TEXT NOT NULL,
  job_id               TEXT NOT NULL,
  consumer_id          TEXT NOT NULL,
  provider_id          TEXT NOT NULL,
  provider_user        TEXT NOT NULL,
  protocol             TEXT NOT NULL,
  via                  TEXT NOT NULL,
  listing_rate_bps     INTEGER,
  model                TEXT NOT NULL,
  upstream_job_id      TEXT NOT NULL,
  resolution           TEXT NOT NULL,
  aspect_ratio         TEXT,
  duration_seconds     INTEGER NOT NULL,
  input_video_seconds  INTEGER NOT NULL DEFAULT 0,
  billable_seconds     INTEGER NOT NULL,
  generate_audio       INTEGER NOT NULL DEFAULT 0,
  status               TEXT NOT NULL DEFAULT 'pending',
  settled              INTEGER NOT NULL DEFAULT 0,
  created_at           INTEGER NOT NULL,
  updated_at           INTEGER NOT NULL,
  PRIMARY KEY (address, job_id)
) WITHOUT ROWID;
