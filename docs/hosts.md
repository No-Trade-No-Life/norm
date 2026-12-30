# 主机名片目录（`catalog/hosts.json`）接入指南

> **Host Directory Submission Guide (`catalog/hosts.json`)**

Norm 的主机名片目录（[`catalog/hosts.json`](../catalog/hosts.json)）是一份随代码仓库公开评审、随构建哈希一起发布的受监督 JSON 资源，并通过 `GET /api/v1/host-catalog` 匿名可读。

## 它解决什么问题（与个人白名单的边界）

- **默认策略与个人白名单的分工**：
  - 账户默认开启 `trust_official_hosts = true` 策略，自动信任目录中全部 `official`（官方直连）主机，避免新用户上手即须逐一勾选 30+ 个官方端点；用户可随时在「可信主机」页或通过 `PATCH /api/v1/trusted-hosts` 关闭该策略，退回纯手动白名单。
  - 任何 `relay`（认证路由 / 中转站）合入 `catalog/hosts.json` **不会**自动放进用户的白名单，始终须由每个用户在 `/api/v1/trusted-hosts` 中显式授权后才参与转发。
- **两档认证展示**：
  - `official`（官方直连）：基座模型厂商或官方产品直连推理端点，全站展示品牌名 + 实心认证对勾徽章，悬停名片展示定位、说明、实际域名与官网/文档链接；默认受 `trust_official_hosts` 策略信任。
  - `relay`（认证路由 / 中转站）：经 Pull Request 自我介绍审核收录的第三方中转站或聚合路由平台，全站展示站点名 + 认证对勾徽章，悬停名片展示站点介绍、实际域名、官网/文档链接与就地信任开关。
- **未登记主机**：不在目录中的域名以原始等宽主机名展示，悬停卡片中会提示未登记并引导前往本仓提交 PR。

---

## 如何为你的中转站 / 路由平台提交 PR

如果你正在运营中转站、聚合路由或模型推理服务，并希望在 Norm 的「可信主机」「市场盘口」「模型目录」中拥有专属名片与认证徽章，只需向本仓库提交一个修改 `catalog/hosts.json` 的 Pull Request：

1. Fork [`No-Trade-No-Life/norm`](https://github.com/No-Trade-No-Life/norm)，编辑 `catalog/hosts.json`。
2. 在 `hosts` 数组中按 **`host` 字母严格升序** 插入你的条目，并更新顶层 `updated_at`（如必要）。
3. 本地运行 `pnpm test` 验证格式与约束（CI 的 `pr-check` 会自动跑 `parseHostCatalog` 严格校验）。
4. 提交 Pull Request，简要说明站点运营主体、支持的协议与实际可用的公开验证方式。

### 示例条目（Example Entry）

```json
{
  "host": "api.your-router.example",
  "name": "YourRouter",
  "name_zh": "你的路由站",
  "category": "relay",
  "tagline": {
    "zh": "一句话介绍你的站点定位（最多 80 字）",
    "en": "One-line summary of your service (max 80 chars)"
  },
  "description": {
    "zh": "详细介绍支持的模型、协议特性、透传/缓存策略与服务特点（最多 320 字）。",
    "en": "Detailed introduction covering supported models, protocols, caching, and key characteristics (max 320 chars)."
  },
  "website": "https://your-router.example",
  "docs_url": "https://your-router.example/docs",
  "tags": ["Multi-Protocol", "Claude", "GPT"],
  "checked_at": "2026-12-27"
}
```

### 字段规范（Schema Rules）

| 字段 | 必填 | 校验规则 |
|---|---|---|
| `host` | 是 | 精确归一化的小写主机名（不含 `https://`、路径或空格）；全表必须唯一且按 ASCII 字典序严格升序 |
| `name` | 是 | 通用 / 英文品牌名，1–60 字 |
| `name_zh` | 否 | 中文品牌名，1–60 字；与 `name` 相同时必须省略 |
| `category` | 是 | `official`（仅限模型厂商/官方产品域名）或 `relay`（中转站/聚合路由） |
| `vendor` | 否 | 单色品牌图标 slug（须命中 `web/public/vendors/*.svg`，通常仅官方厂商填写） |
| `tagline` | 是 | `{ zh, en }` 双语一句话定位，各 1–80 字 |
| `description` | 是 | `{ zh, en }` 双语详细介绍，各 1–320 字（客观中立，禁止夸大宣传或贬低竞品） |
| `website` | 是 | 合法 `https://` 官方网站链接 |
| `docs_url` | 否 | 合法 `https://` 文档 / 定价 / 隐私政策链接 |
| `tags` | 否 | 最多 4 个短标签，每项 1–24 字且不可重复 |
| `checked_at` | 是 | `YYYY-MM-DD`，不得晚于顶层 `updated_at` |
