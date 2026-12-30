-- 默认信任所有官方直连主机策略（`catalog/hosts.json` 中 `category = 'official'` 的主机）：
--   - 新老账户默认 `trust_official_hosts = 1`，避免新用户首次使用即须逐一勾选 30+ 个官方直连主机；
--   - 第三方中转站（`relay`）与未登记主机仍须显式加入 `user_trusted_hosts` 白名单后才参与路由；
--   - 用户可随时通过 `PATCH /api/v1/trusted-hosts` 将 `trust_official_hosts` 设为 `false`，
--     退回仅信任 `user_trusted_hosts` 显式白名单的严格模式。
ALTER TABLE principals
  ADD COLUMN trust_official_hosts INTEGER NOT NULL DEFAULT 1 CHECK (trust_official_hosts IN (0, 1));
