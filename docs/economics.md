# 动态 Gas、资源成本与定价原则

本文只写**单价与用量结构**，不写任何一次真实账单。表里每个 Cloudflare 侧的数字都是**列表价**——
谁都能去 [Workers 定价](https://developers.cloudflare.com/workers/platform/pricing/) 与
[Observability 定价](https://developers.cloudflare.com/observability/pricing/) 逐项核对，
再按 `src/gas.ts` 的操作码单价表把「一次推理请求」自己算一遍。

钱的单位一律是**纳美元**（nanodollar，$0.000000001，即十亿分之一美元）：一笔云端成本只有几纳
到几千纳美元，换成「分」会四舍五入成 0。换算是十进制：1,000 纳 = $0.000001，
1,000,000 纳 = $0.001，1,000,000,000 纳 = $1。

## 动态 Gas 机制（`src/gas.ts`）

Norm 在每次推理请求内维护一个纯内存 `GasMeter`：**从 300 纳（Worker 调用）起步，每经过一个真实产生费用的付费点就按列表价累加**，结算前调用 `finalizeForSettlement()` 冻结。

四条硬约束同时落进代码：

1. **不允许计费后再事后获取计费信息**：`finalizeForSettlement()` 在扣款（`chargeSettlement`）与落账（`writeSettlement`）之前冻结计量器，之后任何 `charge()` 直接抛错。
2. **不允许少收漏收**：Worker 调用、异常日志摊销、CPU 保守估、D1 读上界与每次实际发生的 D1 行写（含所有受影响二级索引）全部按列表价入账。**写侧不查表、不猜**：除下面说明的两行，每一行都按该语句返回的 `meta.rows_written` 收（Cloudflare 的计费计数器就是它，表行与每条受影响的二级索引各算一行）——扣款走 **D1 批事务里的原子 SQL**（单写者，读到的余额就是写时的余额，截断与「先 Gas 后 Token」全在那一条 `UPDATE` 的表达式里算完，高并发只排队、不会失败，因此不再有「乐观锁没命中」的那一态），转账没发生就收 0。
3. **余额不足提前中止以省费**：入口安全余额阈值 `MIN_BALANCE_NANOS = 10,000`（$0.00001），低于该值直接 402 拒绝（**0 次 D1 写、0 次上游请求**）；写亲和前、发往上游前与纠偏重试前同样用内存余额快照做预算熔断。
4. **零计费 Overhead**：纯内存整数累加，不发起任何额外的 D1 或网络调用；通过 `consumers JOIN principals` 合并鉴权与余额读、按 UTC 自然日节流 `consumers.last_used_at`、`WITHOUT ROWID` 聚簇表消除冗余索引写入，把工程降本直接变成更低的 Gas。

### 付费点价目表（`GAS_SCHEDULE` & `D1_ROW_WRITES`）

当前 `GAS_MARGIN_BPS = 0`（**1.0× 纯成本价，维持不亏本**），完整明细同步公开在 `GET /api/v1/pricing`：

| 阶段 | 付费点 | Cloudflare 列表价 / 行写构成 | 单次累加（纳美元） |
|---|---|---|---:|
| **固有起步** | `worker_invocation` | Workers Paid $0.30 / 1M 次 | 300 |
| | `log_event` | 已关闭 `invocation_logs`（只留 `console.error` 异常日志），留 10 纳作偶发错误日志摊销 | 10 |
| | `cpu_per_kb` | 与**出站**体积成正比的 CPU（按 `output_tokens × 4 B` 折算，结算前计入）：Worker 的 CPU 花在把上游的流逐帧读进来再吐出去，长度由输出决定——24 小时逐小时回归里入站 token 解释力为零（系数为负），输出 token 的 R²=0.993 | +448 / KB |
| | `d1_reads` | D1 行读保守上界（$0.001 / 1M 行，5 纳覆盖 5,000 行读） | 5 |
| | `read_subsidy_bps` | 免费只读与公共开销的**等比摊销乘数**（**仅含非 CPU 部分**，按本次 DirectGas 乘以 `1 + read_subsidy_bps / 10,000`，硬封顶 +50%） | +0%–+50%（动态） |
| **执行路径** | `consumer_touch` | `UPDATE consumers SET last_used_at`（非索引列，按 UTC 自然日节流：当日首次 1 行，同日后续 +0；按 `meta.rows_written` 实测） | +0 或 +1,000 |
| | `affinity_write` | 首次/过期 `UPSERT affinities`（`WITHOUT ROWID`，0 二级索引 = 1 行写；7 天内命中 +0；按 `meta.rows_written` 实测） | +0 或 +1,000 |
| | `cpu_base` | 基础 CPU 定额（≈ 27.9 CPU-ms × $0.02 / 1M CPU-ms，按 `scripts/cpu-drift.mjs` 的 CF 实测 CPU 校准）。**只在真正发往上游的那次转发才计**：被闸门挡下、路径不存在、鉴权失败的请求没做推理，不付这笔；二次重试再计一次 | +558 |
| | `cpu_bridge` | 跨方言协议与工具调用桥接 CPU（≈ +5 CPU-ms；直通 +0） | +100 |
| | `cpu_stream` | 流式 SSE 拆帧与用量嗅探 CPU（≈ +3 CPU-ms；非流式 +0） | +60 |
| **纠偏重试** | `retry_drop_model` | `isModelNotServed` 删 `provider_models`（表行 + 每条受影响的二级索引；按 `meta.rows_written` 实测，不再是「×3」的估算） | 实测 |
| | `retry_forget_affinity` | 忘掉错误会话粘性 `DELETE affinities`（`WITHOUT ROWID` = 1 行写；按 `meta.rows_written` 实测） | 实测 |
| | `retry_attempt` | 二次候选转发基础 CPU | +100 |
| **结算入账** | `settle` | `UPDATE principals`（消费方，按主键命中 1 行，**按 `meta.rows_written` 实测**）+ `INSERT requests`（`WITHOUT ROWID`，0 二级索引 = **结构 1 行**）= 2 行写 | 实测 + 1,000 |
| | `ae_write` | Workers Analytics Engine 抄送 1 个请求数据点（`$0.25 / 1M` data points，供用户级与全站级分析，由下游用户承担） | +250 |
| | `token_transfer` | 跨用户公开市场 Token 价值转移时额外 `UPDATE principals`（上游提供方 `earn_nanos`）；自有上游的自转自与扣款同一条 `UPDATE`、失败不计；**真扣到 Token 费才发生，按实测收** | +0 或 +1,000 |
| | `consumer_budget` | 消费者预算累计：只有设了 `budget_nanos` 的钥匙才在结算额外 `UPDATE consumers SET spent_nanos = spent_nanos + ?`（按主键命中、`spent_nanos` 不在任何二级索引里 = **严格 1 行**）；没设预算的钥匙**完全不执行**这条语句 | +0 或 +1,000 |

> **为什么请求行那 1,000 纳是结构行数而不是实测**：请求行里写的那个 Gas 数字包含写这一行本身的成本——先有价才能写、先写才有价，这个环只能在「按表结构算」处闭合（`requests` 是 `WITHOUT ROWID` 聚簇表、主键 `(address, id)`，线上 `sqlite_master` 里 0 条二级索引，恒为 1 行）。写完仍会用 `meta.rows_written` 核对，不等于 1 就报 `d1_settle_write_drift`——给这张表加索引会立刻暴露，而不是默默少收。结算拆成 `chargeSettlement`（扣款，交出实测行数）+ `writeSettlement`（落账）两段，就是为了让请求行以外的每一行都能按实测收。

### 消费者预算帽：只有设了帽的钥匙才多写一行

`consumer_budget` 是**条件付费点**，不是固定开销：只有 `budget_nanos` 不为 `null` 的消费者钥匙，结算时才多做一条
`UPDATE consumers SET spent_nanos = spent_nanos + ? WHERE id = ?`——按主键命中、`spent_nanos` 不在任何二级索引里，
**严格 1 行写、1,000 纳**，按 `meta.rows_written` 实测计入这一单的 Gas。

- 累计的是**实收**（`gas_billed_nanos + token_billed_nanos`）：自转自的 Token 价值也计入——否则一把针对自有上游的
  预算帽会被「自转自不花钱」绕过，预算就名存实亡。
- **没设预算帽的钥匙（默认，也是绝大多数）这条 UPDATE 一次都不执行**：0 额外写、0 额外 Gas，稳态 Gas 结构与引入
  预算帽之前一字不变。
- 这 1,000 纳同时进了闸门 B 的预留与结算扣款的算式，所以「先有价才能写」的环仍然闭着：预算帽不会让一笔已承诺的
  写入在事后找不到钱。

### 典型请求总 Gas 一览

| 路径 | 累加项 | 总 Gas（纳美元） | 折合美元 |
|---|---|---:|---:|
| 自有上游 · 同方言直通 · 非流式（同日稳态） | `315 + 558 + 2,000 + 250` | **3,123** | $0.000003123 |
| 自有上游 · 同方言直通 · 流式（同日稳态） | `3,123 + 60` | **3,183** | $0.000003183 |
| 自有上游 · 跨方言桥接 · 非流式（同日稳态） | `3,123 + 100` | **3,223** | $0.000003223 |
| 自有上游 · 跨方言桥接 · 流式（同日稳态） | `3,123 + 100 + 60` | **3,283** | $0.000003283 |
| 公开市场/他人上游 · 同方言直通 · 非流式（同日稳态，含 Token 转账） | `3,123 + 1,000` | **4,123** | $0.000004123 |
| 自有上游 · 同方言直通 · 非流式（同日稳态，钥匙设了 `budget_nanos` 预算帽） | `3,123 + 1,000` | **4,123** | $0.000004123 |
| 跨方言桥接 · 流式 + 当日首次 + 新会话写亲和（自有上游） | `3,283 + 1,000 + 1,000` | **5,283** | $0.000005283 |

> **不做推理就不收推理的 CPU**：被入口闸门挡下或直接 4xx 的请求只付那 315 纳（Worker 调用 + 日志摊销 + D1 行读），既不付 `cpu_base` 也没有出站可计。

> **预算帽的 1,000 纳只落在设了帽的钥匙上**：没设 `budget_nanos` 的钥匙那一项恒为 0，上表其余各行不受影响；设了帽的
> 钥匙每单多 1 行写（`consumer_budget`），与「调的是自有还是市场上游」无关——预算记的是这把钥匙花了多少，不是钱去了哪里。

> **Gas 与 Token 价值分离**：Norm 只收取上述 Gas 费。Token 费一律按真价记：调用自有上游时是同账户**自转自**（`token_spend_nanos` 与 `earn_nanos` 同增，余额只减 Gas，也不额外收转账 Gas——它和结算同一条 `UPDATE`），响应里 `token_self_nanos` 标出这部分；调用他人公开上架上游时，Token 费直接从调用方转入上游提供方的 `earn_nanos`（价值转移，Norm 0 抽成）。两条路的账本都留下真实金额，**不会因为「上游是自己的」就把这笔钱记成 0**——否则「这一次实际花了多少钱」就无从回答。

默认入口安全阈值 `MIN_BALANCE_NANOS = 10,000` 余裕覆盖最贵的一次单发路径（跨方言流式 + 当日首次 touch + 新会话写亲和 = 5,283 纳），含纠偏重试的更贵路径由发往上游前的预算熔断兜底；阈值本身相当于约 3 次稳态直通调用（3,123 纳 / 次）的余量，低于它直接 402、0 次写库、0 次上游调用。

## 只读操作零写库与读写交叉补贴原则

Norm **不给任何只读操作单独计费**，原因同时落在工程与经济两面：

1. **忌讳「读导致写」**：在 Cloudflare D1 上，1 行读仅 0.001 纳美元，而为读操作记一笔账至少需要 2 行写（**2,000 纳美元**）——计量成本是业务成本的上万倍。同时 SQLite / D1 是单写者模型，读触发写会破坏 GET 幂等性、制造 `principals` 热点行锁竞争，并放大滥用杠杆。
2. **全站纯读零写库与免费直出落地**：
   - 静态资源（HTML / JS / CSS / SVG）：`wrangler.jsonc` 配置 `"run_worker_first": ["/api/*", "/v1/*"]`，由 Cloudflare 边缘免费直出（**0 Worker 调用、0 日志**）；
   - 管理面读鉴权（`GET /api/v1/*`）不写去重表（#49）；
   - 模型总表刷新（`GET /api/v1/models`）改为集合 diff 更新 `provider_models`，清单未变时 **0 行写**；
   - 转发面模型清单（`GET /v1/models`、`GET /v1/models/:model`）走 `resolveProvider(..., { readOnly: true })` 且不更新 `consumers.last_used_at`，严格 **0 次 D1 写**；
   - 转发面自查（`GET /v1/consumer`）只回答这把钥匙自己：读的是鉴权那一次 `consumers JOIN principals` 已取到的字段（`allowlist` 时多一次白名单查询），**0 次 D1 写、0 Gas、不更新 `consumers.last_used_at`**；停用 / 过期 / 超预算也照样回 200，否则最需要自查的那几次调用反而拿不到答案；
   - 公开只读接口按属性加缓存（`/api/v1/stats` 60s 边缘缓存，`/api/v1/pricing` 与 `/api/v1/protocols` 300s 缓存，`/api/v1/base-urls` 60s 缓存；`/api/v1/attestation` 保持 `no-store`）。
3. **写全体补贴读全体**：关闭 `invocation_logs` 后，未命中缓存的免费读请求单次基础设施成本已从 1,670 纳压降至约 **360 纳**（Worker 300 + CPU ~50 + 异常日志摊销 10）。这笔公共读成本原则上由**计费的写/推理操作全体按实际读写比交叉补贴**：

```
单次推理总 Gas = ⌈DirectGas × (1 + read_subsidy_bps / 10,000)⌉
  其中 read_subsidy_bps ≈ (非 CPU 公共开销 ÷ 全站直接 Gas 总额) × 10,000
```

- API 自动化为主（如 `R = 0.2`）：每次推理仅需摊约 **72 纳**（约占稳态 Gas 的 3%）；
- Web 控制台与 API 1:1（`R = 1.0`）：每次推理约摊 **360 纳**（约占稳态 Gas 的 15%）。

`src/gas.ts` 为这项摊销提供公开槽位 `GAS_SCHEDULE.read_subsidy_bps`（冷启动初始 `0`，即 1.00×），并与四项难以在请求内精确观测的 CPU 定额（`cpu_base` / `cpu_per_kb` / `cpu_bridge` / `cpu_stream`）一起交由开源自动闭环控制器每日自动校准。

## 自动 Gas 双通道水库 PI 控制器（`src/gas-controller.ts`）

由于 Cloudflare Workers 运行时内无法读取当前请求真实消耗的 CPU 毫秒数，且上游 SSE 分帧粒度、非推理免费读流量比例会随时间漂移，Norm 在 Worker 内生每日 UTC 00:00 Cron Trigger（`cloudflare.config.ts` 的 `triggers.scheduled`）中运行确定性的**双通道水库 PI 控制器**（`dual_channel_reservoir_pi_v2`），将不可观测的 CPU 漂移与免费只读公共开销闭环归零，同时守住「无特权人工改价、零热路径开销、防恶意刷读毒化」三条底线：

1. **严格正交拆分（杜绝重复计费）**：
   - **通道 A（`cpu_multiplier_bps`）**：直接对账 Cloudflare GraphQL 全站实测 `workersInvocationsAdaptive.sum.cpuTimeUs`（$0.02 / 1M CPU-ms = 20 纳/ms），按统一乘数缩放 `cpu_base` / `cpu_per_kb` / `cpu_bridge` / `cpu_stream`。因为全站 CPU 天然已涵盖推理、只读、管理面与拒单的全部 CPU，所以通道 B 绝不再计一次 CPU。
   - **通道 B（`read_subsidy_bps`）**：以**严格现金口径**对账**非 CPU** 的未落账公共基础设施成本（未收费调用 `(cf_invocations - billed_inferences) × 300 纳`、全库与推理侧的 D1 行读/行写差值、D1 存储日均成本）以及自用零余额垫付产生的负余额净变化 `ΔD_t = D_t − D_{t-1}`：新增垫付白条（`ΔD_t > 0`）从付费分母中剥离并把对应直接成本并入通道 B，由真实付费请求按直接 Gas（DirectGas）等比乘数分摊；若欠费用户后续充值或卖单冲销（`ΔD_t < 0`），回流现金自动计入通道 B 水库，在未来 5 天平缓压低 `read_subsidy_bps` 退还全站用户（绝不双收，也不需要人工核销坏账）。
2. **为什么是「24h 整周期 + 前馈 EWMA + 累计盈亏水库 PI」而非经典位置式 PID**：
   - Workers CPU 在 6h 窗口内的自然观测噪声高达 ±40%，加入原始微分项 D 只会放大抖动；
   - 6h 调价与昼夜不对称流量/分帧周期会产生反相共振，改为 **24h 整周期** 消除昼夜耦合；
   - 财务守恒目标是**累计净盈亏水库 `B_cum → 0`**，而非单窗瞬时比率恰好为 1.0：前馈 EWMA（带 Huber 截断与样本量加权）追踪稳态成本中枢，累计盈亏水库在未来 5 天内平缓消化历史欠收或退还多收。
3. **四道防毒化与防抖动硬护栏（写死在 `GAS_CONTROLLER_PARAMS`，进 `source_sha256`）**：
   - CPU 乘数硬边界 `[35%, 250%]`（`3,500–25,000 bps`），单日最大步幅 `|ln(next/prev)| ≤ 0.15`（约 ±16%）；
   - `read_subsidy_bps` 硬封顶 `[0, 5000]` bps（+0%–+50%，即 1.00×–1.50×），单日最大步幅 `±300` bps（±3.00%）；
   - **异常读写比与自用坏账 Anti-Windup**：当窗口非推理/推理比超过 `3.0×`（`30,000 bps`）、单窗新增自用垫付直接成本超过现金直接 Gas 的 `20%`（`max_accountable_overdraft_bps = 2,000`），或两者合计突破 `+50%` 硬封顶时，超额部分直接截断不计入水库，杜绝恶意刷读或刷零余额自用白条事后持续转嫁给正常付费用户；
   - **低流量与 Fail-Closed**：单窗落账推理 `< 20` 时冻结费率（仍诚实累加水库）；未配置只读凭据（`CF_ANALYTICS_READ_TOKEN` / `CF_ACCOUNT_ID`）或外部 GraphQL 异常时安静保持上一合法 epoch，绝不阻断转发。
4. **零热路径开销与公开独立复算**：
   - 每次调价纯追加写入 D1 只追加表 `gas_epochs`（迁移 `0043_gas_epochs.sql`）；推理热路径走 Isolate 5 分钟内存缓存（命中 **0 次 D1 读**，过期仅 1 行主键逆序点查）；
   - `GET /api/v1/gas/epochs` 公开全部超参数、当前生效费率与历史只追加快照（含 Cloudflare 原始指标与水库状态），任何人把相邻两行代入开源纯函数 `stepGasController()` 即可逐纳美元独立验算，不存在任何特权人工改价入口。

## 边缘限速与免费 Gas 垫付保护

两层保护都落在 Cloudflare 原生 Workers Rate Limiting Binding 上（`wrangler.jsonc` 的 `ratelimits`）：
**每 PoP 本地计数、0 次 D1 读、0 次 D1 写、不额外计费**，拒单发生在鉴权、选址与任何写库之前。

| 绑定 | 窗口 | 保护什么 |
|---|---:|---|
| `SITE_RATE_LIMITER` | 2,000 次 / 10 秒 | 全站级宽限流：挡住极端泛洪与恶意递归，超限回 `429 rate_limited`（带 `Retry-After: 10`）；`GET /api/v1/health` 与 `GET /api/v1/attestation` 豁免，部署 smoke test 与线上自检不会被误拦 |
| `GAS_FRONT_LIMITER` | 30 次 / 60 秒 | 零余额账户「自转自免费垫付 Gas」的全站速率上限 |

`GAS_FRONT_LIMITER` 只保护站点替**零余额账户**垫付的那部分 Gas：余额不低于安全阈值的账户完全不经过
这个桶（调用次数为 0），正常付费用户不受任何影响。超限后站点停止垫付，请求在入口闸门 A 直接
`402 insufficient_balance`（0 次 D1 选址、0 次写库、0 次上游请求），提示里说明垫付已达速率上限、
充值后即可无限制调用；账户余额恢复正值后立刻不再受限。

限流器是保护层，不是正确性依赖：未绑定（单测 / 自部署）或 runtime 偶发异常时一律 **fail-open**，
绝不因为限流器自己抖动而误杀全站。计数按 PoP 本地、不跨机房同步，所以它挡的是「单个机房的极端速率」，
不是精确的全站配额——精确配额要靠 D1，而 D1 写正是这两层要保护的东西。

## Workers Logs 策略

`wrangler.jsonc` 配置为：

```jsonc
"observability": {
  "logs": { "enabled": true, "invocation_logs": false }
}
```

- **正常请求不生成 4.84 KB invocation log**（省掉 2026-12-01 体积口径下 1,320 纳/次的日志税），正常推理的完整审计事实已落在 D1 `requests` 表中；
- **应用日志（`console.error` 与异常堆栈）100% 保留**，不影响 500 故障排查；临时查看线上实时请求流可使用免费的 `wrangler tail`。

## Analytics Engine 请求抄送（`norm_requests`）

为支持**用户级**与**全站级**低成本多维聚合（趋势、按能力/模型/上游/协议/方言拆分、缓存命中率、P50/P95 首字与总延迟、TPS），又不给 D1 `requests` 表加二级索引（每条索引 +1,000 纳写费）或触发 D1 全表扫描，Norm 在 `writeSettlement()` 落库后同步调用 `env.AE.writeDataPoint(...)` 抄送一条纯元数据点（见 `src/analytics.ts`）：

- **成本**：按 Workers Analytics Engine 超额列表价 `$0.25 / 1M data points`（**250 纳/次**）计入 `GAS_SCHEDULE.ae_write`，由下游用户承担；查询侧按次计费（`$1.00 / 1M` 次，与扫描行数无关）且不占 D1 读写资源。未来允许按用户配置开关。
- **边界**：AE 默认 90 天滚动保留、best-effort 异步落盘、高流量下按 `index1`（用户地址）自适应采样（SQL 查询需统一乘 `_sample_interval`）；财务权威账本仍以 D1 `requests` 为准。
- **两级分析覆盖**：`index1 = address` 负责按户隔离与单用户查询加速；`blob1..14` 与 `double1..17` 完整覆盖文本/音频/图像/搜索四类能力的维度、用量、延迟/首字标记与实收/未收金额。

## 已经做过的降本记录

- **#49 签名鉴权不再写库**：管理面读请求 D1 写入 2 → **0**，删除 `nonces` 表。
- **#50 `requests` 砍掉 4 条冗余索引**：单条请求写入 7 → **3 行**；`/stats` 改成 `SUM(spend_nanos)` + 边缘缓存。
- **动态 Gas + 鉴权合并 JOIN（#53）**：`consumers JOIN principals` 合并读、拒单 0 写库、三级余额提前熔断。
- **纯读零写库 + 公开读缓存（#54）**：`GET /v1/models` 彻底 0 写库，公开只读端点补齐 `Cache-Control`。
- **成本结构全面清理（本版）**：
  - `run_worker_first` 收窄为 `["/api/*", "/v1/*"]`（静态资源免费直出）；
  - 关闭 `invocation_logs`（单次推理省 1,310 纳，免费读成本 1,670 → 360 纳）；
  - `consumers.last_used_at` 按 UTC 自然日节流（每把钥匙每天最多 1 行写，稳态省 1,000 纳/次）；
  - 结算扣款改 **D1 批事务原子 SQL**（#181）：去掉 3 次乐观锁重试上限，同一账户的高并发只排队、不失败，重试落空那几次的写费彻底消失；消费者预算累计按「设了帽才写」计费（#182），未设帽的钥匙稳态 Gas 0 增长；
  - `recordProviderModels` 改集合 diff（清单未变 0 行写）；
  - 迁移 `0022`：`requests` 与 `affinities` 重建为 `WITHOUT ROWID` 聚簇表、0 二级索引（`INSERT requests` 3 → **1 行**，`UPSERT affinities` 3 → **1 行** 且取消顺手 GC），稳态直通 Gas 从 **6,730 → 2,420 纳（-64%）**。

## 定价原则

> 原则上 Norm 只赚取合理的毛利率，会在技术手段上最小化用户的使用成本，但绝对不会做贴钱留用户的不可持续的事情。

1. **当前 1.0× 成本价，只维持不亏本**：`GAS_MARGIN_BPS = 0`，所有单价写在 `src/gas.ts` 与 `src/pricing.ts` 里，随构建哈希公开，改价 = 一次可审查的代码提交。
2. **工程降本直接反哺用户**：付费点与真实资源一一对应，省掉一条索引、一次写库或一项日志，用户 Gas 自动下降。
3. **不贴钱留客**：边际成本全额覆盖，余额低于安全阈值提前 402 熔断，靠可持续的工程能力而非补贴运行。
