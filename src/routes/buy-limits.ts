import { Hono } from 'hono';
import type { Env } from '../env';
import type { Identity } from '../auth';
import { fail } from '../http';
import { nowSeconds } from '../ids';
import { normalizeModelName } from '../model-names';
import { MAX_PRICE_RATE_BPS } from '../pricing';
import { deleteBuyLimit, listBuyLimits, setBuyLimit } from '../store';

/**
 * 买家限价单（BUY LIMIT）：`/api/v1/buy-limits`（仅认 Ed25519 签名）。
 *
 * 按型号管理买方的最高可接受倍率（`max_rate_bps`，整数基点 1..10000，100 bps = 1%）：
 *   - `GET /api/v1/buy-limits`             列出当前账户全部已设定的买方限价；
 *   - `PUT /api/v1/buy-limits/:model`      设定或更新某型号的 BUY LIMIT；
 *   - `DELETE /api/v1/buy-limits/:model`   取消该型号的 BUY LIMIT（恢复为接受任意 ≤100% 卖单）。
 *
 * 型号名里可能带斜杠（例如 `openai/gpt-5`、`meta-llama/Llama-3`），所以路径参数用 `{.+}`。
 */
export const buyLimitRoutes = new Hono<{ Bindings: Env; Variables: { principal: Identity } }>();

buyLimitRoutes.get('/', async (c) => {
  const address = c.get('principal').address;
  return c.json({ items: await listBuyLimits(c.env, address) });
});

buyLimitRoutes.put('/:model{.+}', async (c) => {
  const rawModel = decodeURIComponent(c.req.param('model') ?? '');
  const parsed = normalizeModelName(rawModel);
  if (!parsed.ok) fail(400, 'model_invalid', parsed.message);

  const body = await c.req.json<{ max_rate_bps?: unknown }>();
  const bps = body.max_rate_bps;
  if (typeof bps !== 'number' || !Number.isInteger(bps) || bps < 1 || bps > MAX_PRICE_RATE_BPS) {
    fail(400, 'max_rate_bps_invalid', `max_rate_bps 必须是 1..${MAX_PRICE_RATE_BPS} 的整数（100 bps = 1%）`);
  }

  const address = c.get('principal').address;
  const item = await setBuyLimit(c.env, address, parsed.name, bps, nowSeconds());
  return c.json(item);
});

buyLimitRoutes.delete('/:model{.+}', async (c) => {
  const rawModel = decodeURIComponent(c.req.param('model') ?? '');
  const parsed = normalizeModelName(rawModel);
  if (!parsed.ok) fail(400, 'model_invalid', parsed.message);

  const address = c.get('principal').address;
  const deleted = await deleteBuyLimit(c.env, address, parsed.name);
  return c.json({ model: parsed.name, deleted });
});
