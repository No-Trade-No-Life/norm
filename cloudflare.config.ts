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

    // 定时任务：
    //   - 每日 UTC 00:00：执行双通道水库 PI Gas 校准（路径 A：24h 整周期，避开昼夜反相共振）；
    //   - 每 5 分钟：唤醒独立 BaseVault 无状态中继（POST /api/v1/relayer/tick），兜底推进在途提现与 Spoke -> Base CCTP 归集。
    triggers: [
      triggers.scheduled({ schedule: '0 0 * * *' }),
      triggers.scheduled({ schedule: '*/5 * * * *' }),
    ],

    // 声明删除已迁至独立 BaseVault 的历史 BaseRelayerDO Durable Object 类（满足 Cloudflare 10064 删类迁移约束）。
    exports: {
      BaseRelayerDO: exports.durableObject({ state: 'deleted' }),
    },

    env: {
      DB: bindings.d1({
        id: '0e9f0b7f-0e98-4451-8103-a96a17e5a197',
        name: 'norm',
      }),
      ASSETS: bindings.assets(),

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

      // 独立链上 USDC 结算基础设施（BaseVault，https://github.com/zccz14/BaseVault）：
      // Norm 本身不再持有任何链上签名或中继私钥，所有充提与公开储备校验通过 BASEVAULT_URL + Secret BASEVAULT_API_KEY 委托给独立 BaseVault。
      BASEVAULT_URL: bindings.text('https://norm-vault.ntnl.io'),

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
