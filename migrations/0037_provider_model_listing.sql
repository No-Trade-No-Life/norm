-- 逐模型公开上架：一条上游的**某一个**型号可以单独公开给别的账户调用，不必整条上游进公共池。
--
-- 在这之前，「公开」只有一个粒度：`providers.scope = 'pool'`（整条上游）。而按型号公开才是
-- 上游真正想要的粒度——同一条上游里，有的型号愿意让出来，有的不愿意（额度、成本、合规各不
-- 相同）。所以公开开关挂在 `provider_models` 的每一行上：一行 = 这条上游承认的一个型号。
--
-- `is_public = 1` 的准入条件写在服务端（`GET /api/v1/providers/:id/models` 的 `can_list`）：
-- 模型资料 JSON 里必须同时有**模态**与**按 token 的官方价**。没有官方价就没有可核对的锚点，
-- 没有模态就不知道这次调用该不该接——两样缺一，这一行只能给自己用。
--
-- `price_rate_bps` 是公开成交价相对官方零售价的整数基点倍率：100 bps = 1%，10000 = 1.00×。
-- 正式 Token 费 = price_rate_bps × official_price / 10000，写在 `src/pricing.ts` 的
-- `listingAnchor` 里。上限 10000：公开报价只允许**不高于**官方零售价，买家不必再设价格上限，
-- 也不会因为卖家事后调价而在一次会话里被多收。默认 10000 = 按官方价原价出售。
ALTER TABLE provider_models ADD COLUMN is_public INTEGER NOT NULL DEFAULT 0;
ALTER TABLE provider_models ADD COLUMN price_rate_bps INTEGER NOT NULL DEFAULT 10000;

-- 请求账本记下这一次成交用的倍率：公开模型的价目是**可变的**（卖家随时能改倍率），
-- 只记 token_nanos 的话，事后没人能回答「这笔钱是按哪一档算出来的」。自有上游与公共池
-- 恒为 10000（1.00×），与旧行默认值一致。
ALTER TABLE requests ADD COLUMN price_rate_bps INTEGER NOT NULL DEFAULT 10000;
