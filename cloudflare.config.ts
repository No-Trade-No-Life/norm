import { bindings, defineConfig, exports, triggers } from 'cf/config';

export default defineConfig({
  worker: {
    name: 'norm',
    entrypoint: './src/index.ts',
    compatibilityDate: '2026-10-25',
    compatibilityFlags: ['nodejs_compat'],

    // 关闭每请求自动生成的 invocation_logs（省 1,320 纳/次），保留应用日志（console.error / 异常堆栈）；
    // 临时查线上实时全量流用免费的 cf workers tail。
    observability: {
      logs: {
        enabled: true,
        invocationLogs: false,
      },
    },

    // 单源部署：SPA 与 API 同域同版本，没有跨域，也没有版本错配。
    // 仅 /api/* 与 /v1/* 进 Worker；静态资源（HTML/JS/CSS/SVG）由 Cloudflare 边缘免费直出（0 Worker 调用）。
    assets: {
      runWorkerFirst: ['/api/*', '/v1/*'],
      notFoundHandling: 'none',
    },

    domains: ['norm.ntnl.io'],

    // 每日 UTC 00:00 自动执行一次双通道水库 PI Gas 校准（路径 A：24h 整周期，避开昼夜反相共振）。
    triggers: [triggers.scheduled({ schedule: '0 0 * * *' })],

    // 无权限 Base 代发中继：单实例 SQLite Durable Object 串行分配 Relayer Nonce、广播 EIP-712 提现支票、
    // 金库现金不足时单笔原子 sweepAndWithdraw 归集并出金、通过 alarm 追踪链上回执确认。
    exports: {
      BaseRelayerDO: exports.durableObject({ storage: 'sqlite' }),
    },

    env: {
      DB: bindings.d1({
        id: '0e9f0b7f-0e98-4451-8103-a96a17e5a197',
        name: 'norm',
      }),
      ASSETS: bindings.assets(),
      BASE_RELAYER: bindings.durableObject({
        worker: 'norm',
        exportName: 'BaseRelayerDO',
      }),

      // 请求级分析抄送（Workers Analytics Engine，90 天滚动保留）：
      // 面向用户级与全站级聚合分析，避免给 D1 `requests` 表加二级索引或全表扫描；
      // 单次写入按列表价 250 纳美元计入动态 Gas（见 src/gas.ts）。
      AE: bindings.analyticsEngineDataset({
        name: 'norm_requests',
      }),

      // Analytics SQL 只读绑定：直接从 Worker 查询 norm_requests（无需 CF API Token 或 Account ID），
      // 自动限定到当前 Worker 所属 Cloudflare 账户。
      ANALYTICS_SQL: bindings.analyticsSql(),

      // 原生边缘限速（每 PoP 本地计数、0 D1 写、免费）：
      //   - SITE_RATE_LIMITER：全站级宽限流，防止极端泛洪或恶意递归压垮站点；
      //   - GAS_FRONT_LIMITER：零余额账户「自转自免费垫付 Gas」的全站速率上限，超限后停止垫付、
      //     直接要求账户有余额（有余额的用户完全不经过此桶，不受限制）。
      SITE_RATE_LIMITER: bindings.rateLimit({
        namespace: '1001',
        simple: { limit: 2000, period: 10 },
      }),
      GAS_FRONT_LIMITER: bindings.rateLimit({
        namespace: '1002',
        simple: { limit: 300, period: 60 },
      }),

      // 主 D1 数据库 ID：供自动 Gas 控制器 Cron 在 GraphQL `d1AnalyticsAdaptiveGroups` 中精确过滤本库。
      D1_DATABASE_ID: bindings.text('0e9f0b7f-0e98-4451-8103-a96a17e5a197'),
      // 余额安全阈值（纳美元）：余额低于此值时在转发入口直接 402 拒绝，0 D1 写、0 上游请求。
      // 动态 Gas 操作码单价表写在 src/gas.ts（随代码进入 source_sha256 可复现校验），不放部署变量里。
      MIN_BALANCE_NANOS: bindings.text('10000'),
      // 签名时间窗：只校验请求是否新鲜，浏览器 ↔ Worker 全程走 TLS，不维护服务端 nonce 状态。
      SIGNATURE_WINDOW_SECONDS: bindings.text('60'),
      // 亲和有效期：一个 thread-id / session-id 在这段时间里留在同一条上游上。
      AFFINITY_TTL_SECONDS: bindings.text('604800'),
      // 可以往公共池里放上游的地址（逗号分隔，空 = 谁都不行）。
      // 地址是 Ed25519 公钥，不是秘密；但它决定「谁能让全站用自己的密钥」，所以是显式清单。
      // 这一条是站点主账户：池子里的上游都用它的密钥付钱、替全站兜底。
      POOL_ADMIN_ADDRESSES: bindings.text('75A9RSbK1rvZUQ1ZA8Wp247AwutTJhUdTJ9dt77YtkY5'),

      // 链上资金金库配置（Base 原生 USDC · 不可升级 NormVault；WITHDRAW_SIGNER_KEY 为显式信任例外，见 docs/vault.md）：
      // BASE_VAULT_ADDRESS 与 BASE_SWEEPER_INIT_CODE_HASH 留空时链上接口优雅降级为「未激活」，两项都非空才启用。
      // 当前值指向 2026-11-29 在 Base 主网部署的 NormVault（部署记录见 docs/vault.md 第 6 节）；
      // SIGNER 地址必须与 Secret `WITHDRAW_SIGNER_KEY` 推导出的地址一致，否则签票会被拒绝。
      BASE_CHAIN_ID: bindings.text('8453'),
      BASE_RPC_URL: bindings.text(
        'https://mainnet.base.org,https://base-rpc.publicnode.com,https://base.drpc.org',
      ),
      BASE_USDC_ADDRESS: bindings.text('0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'),
      BASE_VAULT_ADDRESS: bindings.text('0xfa43B9c0202252Ab397F5AcFD7a67Ac807878fD8'),
      BASE_SWEEPER_INIT_CODE_HASH: bindings.text(
        '0xbdea7cd588d706c5cfcf366e457503599c51accdc45c8e223c20ec2387e6aa77',
      ),
      BASE_WITHDRAW_SIGNER_ADDRESS: bindings.text('0x4D0844c9f52523c6b8C0867fEB17C5f55C11A22C'),
      BASE_EXPLORER_URL: bindings.text('https://basescan.org'),

      // Circle CCTP v2 跨链提现路由（部署在 Base，复用上述 NormVault，部署记录见 docs/vault.md 第 7 节）：
      BASE_CCTP_TOKEN_MESSENGER_ADDRESS: bindings.text('0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d'),
      BASE_CCTP_MESSAGE_TRANSMITTER_ADDRESS: bindings.text(
        '0x81D40F21F12A8F0E3252Bccb954D722d4c464B64',
      ),
      BASE_CCTP_ROUTER_ADDRESS: bindings.text('0x807B51E26aac32ff7243DD803492F188c072861e'),

      // 多链同址统一 EVM 充值路由（NormDepositRouter，Base / Arbitrum / OP / Polygon 四链确定性同址，部署记录见 docs/vault.md 第 7 节）：
      DEPOSIT_ROUTER_ADDRESS: bindings.text('0x8601f9C5a12C658ac6aBe7fB1c3D37bfbc6CFAca'),
      DEPOSIT_SWEEPER_INIT_CODE_HASH: bindings.text(
        '0x80bd2bb51c83921cc009a64568d42df6ed59b609b7bbc08a75bc3b00345c790a',
      ),
      DEPOSIT_ENABLED_RAILS: bindings.text('evm-base-usdc,arb-usdc,op-usdc,polygon-usdc'),

      // 有权发起「提取站点实收 Gas 费」的地址（受守恒式严格限制，绝不挪用用户余额，且公开记账）。
      GAS_TREASURY_ADDRESSES: bindings.text('75A9RSbK1rvZUQ1ZA8Wp247AwutTJhUdTJ9dt77YtkY5'),

      // 可信发布证明：CI / release.sh 在 cf build 前通过环境变量注入，固化进构建产物并公开在 /api/v1/attestation。
      ATTEST_COMMIT: bindings.text(process.env.ATTEST_COMMIT || 'dev'),
      ATTEST_BUILT_AT: bindings.text(process.env.ATTEST_BUILT_AT || 'dev'),
      ATTEST_SOURCE_SHA256: bindings.text(process.env.ATTEST_SOURCE_SHA256 || 'dev'),
      ATTEST_ASSETS_SHA256: bindings.text(process.env.ATTEST_ASSETS_SHA256 || 'dev'),
      ATTEST_RUN_URL: bindings.text(process.env.ATTEST_RUN_URL || 'dev'),
    },
  },
});
