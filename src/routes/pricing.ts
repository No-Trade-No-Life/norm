import { Hono } from 'hono';
import type { Env } from '../env';
import { minBalanceNanos } from '../env';
import { D1_ROW_WRITES, GAS_MARGIN_BPS, gasFloorFor, gasScheduleFor } from '../gas';
import { GAS_CONTROLLER_PARAMS, loadActiveGasRates } from '../gas-controller';
import { AUDIO_RATES, DEFAULT_RATES, IMAGE_RATES, MODEL_RATES, VIDEO_RATES } from '../pricing';
import { PROTOCOLS, protocolFor } from '../protocols';

/**
 * 价目表公开：账单要能被用户自己核对。
 *
 * 价格写死在代码里（随代码发布、进构建哈希），这里只是把它读出来。单位是纳美元 /
 * 每百万 token，与账本里的整数单位一致。
 *
 * 四段，回答四个不同的问题：
 *   - `models`：通用价目表，一个型号一个价。谁挂在通用协议上，就按这一张算。
 *   - `protocols`：协议自带的定价模式。目前只有 `deepseek`——同一批型号两档价，按请求
 *     开始的时刻选档。通用表里它只有高峰价（上界），折扣只在这段里发生。
 *   - `audio`：音频价目。单位不是 token（按秒 / 按字符 / 按 token），所以单独一段，
 *     `unit` 由每一行自己说。
 *   - `image`：图像价目。单位是**每张图**，按质量分档——上游的图片 token 不出现在用量里，
 *     一张图的价钱没法从 token 推出来。
 */
export const pricingRoutes = new Hono<{ Bindings: Env }>();

pricingRoutes.get('/', async (c) => {
  const rates = await loadActiveGasRates(c.env);
  const schedule = gasScheduleFor(rates);
  const floorNanos = gasFloorFor(rates);
  return c.json(
    {
      unit: 'nanos per 1M tokens',
      default: DEFAULT_RATES,
      models: MODEL_RATES.map(({ match, input, cached, output }) => ({ match, input, cached, output })),
      protocols: PROTOCOLS.flatMap((protocol) => {
        const pricing = protocolFor(protocol).pricing;
        if (!pricing) return [];
        return [
          {
            protocol,
            ...pricing.mode,
            models: pricing.tariffs.map(({ match, peak, off_peak }) => ({ match, peak, off_peak })),
          },
        ];
      }),
      audio: AUDIO_RATES,
      image: {
        unit: 'nanos per image',
        note: '每张 1024×1024 的价，按质量分档；更大的尺寸按像素数等比折算。',
        models: IMAGE_RATES,
      },
      video: {
        unit: 'nanos per second',
        note: '按输出分辨率分档计费（每秒纳美元）；含参考视频时按官方规则累加输入视频计费秒数。',
        models: VIDEO_RATES,
      },
      gas_fee: {
        nanos: floorNanos,
        base_nanos: schedule.worker_invocation,
        floor_nanos: floorNanos,
        min_balance_nanos: minBalanceNanos(c.env, floorNanos),
        margin_bps: GAS_MARGIN_BPS,
        schedule: {
          ...schedule,
          d1_writes: D1_ROW_WRITES,
        },
        controller: {
          mode: 'auto_pi',
          algorithm: GAS_CONTROLLER_PARAMS.algorithm,
          epoch_id: rates.epoch_id,
          effective_at: rates.effective_at,
          cpu_multiplier_bps: rates.cpu_multiplier_bps,
          read_subsidy_nanos: rates.read_subsidy,
          window_seconds: GAS_CONTROLLER_PARAMS.window_seconds,
          bounds: {
            cpu_multiplier_bps: [
              GAS_CONTROLLER_PARAMS.cpu.min_multiplier_bps,
              GAS_CONTROLLER_PARAMS.cpu.max_multiplier_bps,
            ],
            read_subsidy_nanos: [
              GAS_CONTROLLER_PARAMS.read_subsidy.min_nanos,
              GAS_CONTROLLER_PARAMS.read_subsidy.max_nanos,
            ],
          },
          epochs_endpoint: '/api/v1/gas/epochs',
        },
        note: 'Gas 与 Token 分开计费：Gas 从 300 纳美元（Worker 调用）起步，按实际经过的 Cloudflare 资源付费点逐项累加，付给 Norm（当前 1.0× 成本价）；其中难以在请求内观测的 CPU 定额与免费只读公共摊销由开源双通道水库 PI 控制器按 24h 整周期自动校准并公开记录在 /api/v1/gas/epochs；Token 费是上游那边的 Token 价值——调用自有上游时按真价记成自转自，调用公共池/他人上游时转入上游提供方账户。',
      },
    },
    200,
    {
      // 与 Isolate 5 分钟内存缓存同口径，压低免费读成本并及时反映最新 epoch。
      'Cache-Control': 'public, max-age=300',
    },
  );
});
