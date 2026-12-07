# Norm — Three.js Product Launch Film v2 (`promo/`)

97 秒 1080p 60fps 横屏产品宣发视频与实时 Three.js 交互片场，围绕 Norm 全新品牌定位打造：

- 中文主标：**「年轻人的第一个 API 网关。」**
- 英文主标：**`AI API Gateway for everyone.`**
- 声音与字幕：**程序化配乐 + 拟音 Foley（自动人声闪避） + 接地气带梗英文解说 + 中英双语硬/软字幕**

严格遵循 Norm 的黑白极简建筑美学，仅在 `.env` 账单惊魂与 Agent 硬上限熔断（`429 BUDGET_EXCEEDED`）两处克制点亮 `--destructive` 警示红。

## 七幕结构（按 FCB 方格漏斗编排）

| 幕 | 时间 | 核心镜头与隐喻 |
|---|---|---|
| `01` 破局 · 告别碎片 | `00:00 – 00:17.7` | 散落 `.env` Key 卡片、YAML 运维成本与 `$412.80` 账单告警在 `10.65s` 被纯白光环横切坍缩，拉丝钛金 Norm 环（`○`）现身 |
| `02` 聚合 · 全品类 API | `00:17.7 – 00:29.9` | 一把 `sk-norm-…` 穿过主环，扇出 **大模型 / 联网搜索 / 图像生成 / 语音** 四组差异化三维精密模块 |
| `03` 订阅 · 变身 API | `00:29.9 – 00:43.1` | `ChatGPT Plus` 与 `GitHub Copilot` 金属卡磁吸卡入 Mode B 私有内轨，即时点亮 `Claude Code`、`Cursor`、`Your Agents`（自用 Gas 站点请客） |
| `04` 限额 · 硬预算熔断 | `00:43.1 – 00:54.2` | 三把独立子钥匙并跑，`Agent #1` 液态光柱飙至 `$5.00` 顶线时在 `49.65s` 触发重金属闸门物理拉闸（`429 BUDGET_EXCEEDED`），主 Key 稳锁金库 |
| `05` 互通 · 四方言棱镜 | `00:54.2 – 01:07.3` | 四大原生协议经环心八面体水晶棱镜无损折射至五家上游：`4 + 4 ≠ 4 × N`，凌晨两点换模型零改代码 |
| `06` 市场 · 0% 抽成 P2P | `01:07.3 – 01:21.5` | 切换 Mode A 交易刻度盘：闲置额度挂牌 + `BUY LIMIT` / 主机白名单撮合，随后升起 `5%–30% 隐性加价` vs `0% Token 抽成 · 1.0× 云成本 Gas` 对比柱 |
| `07` 终章 · 开源可复算 | `01:21.5 – 01:37.2` | 高速穿行 ZDR 零留存真空孔径 → SHA-256 激光扫描锁定无管理员/无抵扣券/Base USDC 验资 → 回正纯白 `○` 终章定格 |

## 实时预览与成片导出

```bash
cd promo
pnpm install

# 0) 如修改了 src/data/script.json，重新合成英文解说并刷新时间轴
uv run --with edge-tts --with av --with numpy python3 scripts/voiceover.py

# 1) 启动实时 Three.js 交互片场（含配乐+英文解说同步播放、时间轴拖拽、7 幕跳转）
pnpm dev

# 2) 构建并仅导出 12 张关键帧高清截图（promo/output/snapshots/）
pnpm build && pnpm snapshots

# 3) 多进程并行渲染 1920×1080 60fps 最终成片 MP4（混音 -16 LUFS + 中英双语硬/软字幕 + SRT）
pnpm build && pnpm render
```
