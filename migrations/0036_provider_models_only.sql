-- 模型清单回到一张表：`provider_models` 就是「这条上游承认哪些模型」。
--
-- 手写的模型名不再是另一份事实（`providers.custom_models`），而是这张表里的行：在「模型」
-- 弹窗里逐条增删，在上游页/模型页按下「拉取」时整份替换。清单只剩一个读法、一个写入口，
-- 读取侧不再做并集；将来上游报价也挂在这张表的行上，按型号取，不用再对两份来源。
--
-- 先把已经写进 `custom_models` 的名字搬进表（并集时代写下的名单，同名以快照那份为准），
-- 再删掉那一列：这次迁移不丢任何人已经写下的名字。
INSERT OR IGNORE INTO provider_models (provider_id, model, fetched_at, modalities)
SELECT p.id,
       trim(j.value),
       CASE WHEN p.models_fetched_at > 0 THEN p.models_fetched_at ELSE CAST(strftime('%s', 'now') AS INTEGER) END,
       NULL
  FROM providers p, json_each(p.custom_models) AS j
 WHERE json_valid(p.custom_models) AND j.type = 'text' AND trim(j.value) <> '';

ALTER TABLE providers DROP COLUMN custom_models;
