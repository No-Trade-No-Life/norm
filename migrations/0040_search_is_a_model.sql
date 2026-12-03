-- 搜索是一种型号：`deepseek-search` / `openai-search` 落进 `provider_models`。
--
-- 在这之前，搜索是**协议自带的能力**：`PROTOCOLS` 的 `search` 说这条上游会不会搜索，
-- 选址按方言筛，`/v1/web-search` 的请求里没有型号。于是它只有一条能被别人用到的路——
-- 整条上游进公共池（`providers.scope = 'pool'`），那是正在退场的旧机制。
--
-- 落成一行之后，搜索与聊天型号走同一套：谁能不能调它、按什么价成交，都写在
-- `provider_models` 这一行上（`is_public` / `price_rate_bps`）。名字就是方言名，
-- 模态记成「文本进、文本出」——一次查询进去，一页带 url 的来源出来。
--
-- 只补**没有这一行**的上游：`fetch` 的 `ON CONFLICT` 保护手工删过又不想再挂搜索的那种情况，
-- 拉一次清单会把它补回来（见 `POST /:id/models/apply`）。
INSERT INTO provider_models (provider_id, model, fetched_at, modalities)
SELECT p.id, 'deepseek-search', 0, '{"input":["text"],"output":["text"]}'
  FROM providers p
 WHERE p.protocol = 'deepseek' AND p.revoked_at IS NULL
ON CONFLICT(provider_id, model) DO NOTHING;

INSERT INTO provider_models (provider_id, model, fetched_at, modalities)
SELECT p.id, 'openai-search', 0, '{"input":["text"],"output":["text"]}'
  FROM providers p
 WHERE p.protocol IN ('openai-search', 'openai-oauth') AND p.revoked_at IS NULL
ON CONFLICT(provider_id, model) DO NOTHING;
