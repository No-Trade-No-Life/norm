import type { Me } from '../types';
import {
  deriveUsageShareMetrics,
  getShareCardTemplate,
  NORM_SHARE_HOST,
  NORM_SHARE_URL,
  type ShareCardOptions,
  type UsageShareMetrics,
} from './usage-share-metrics';

export {
  buildShareFileName,
  deriveUsageShareMetrics,
  formatGasRatio,
  getShareCardTemplate,
  NORM_SHARE_HOST,
  NORM_SHARE_URL,
  SHARE_CARD_TEMPLATES,
  type ShareCardOptions,
  type ShareCardTemplateId,
  type ShareCardTemplateMeta,
  type UsageShareMetrics,
} from './usage-share-metrics';

const SANS = 'Inter, -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Segoe UI", sans-serif';
const MONO = '"SF Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "PingFang SC", monospace';

// ── Canvas 2D 基础绘图原语 ─────────────────────────────────────────────────

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

/** 与 `Logo.tsx` 逐像素等价的 Norm 圆环：viewBox 64×64，r=19.5，strokeWidth=9。 */
function drawNormRing(ctx: CanvasRenderingContext2D, cx: number, cy: number, size: number, color: string) {
  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, (19.5 / 64) * size, 0, Math.PI * 2);
  ctx.strokeStyle = color;
  ctx.lineWidth = (9 / 64) * size;
  ctx.stroke();
  ctx.restore();
}

/** 建筑感同心轨道水印，呼应首页 `LandingPage` 的精密轨道视觉语言。 */
function drawOrbitWatermark(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  maxRadius: number,
  strokeColor: string,
) {
  ctx.save();
  const rings = [0.34, 0.56, 0.78, 1];
  for (let i = 0; i < rings.length; i++) {
    const r = maxRadius * rings[i];
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.strokeStyle = strokeColor;
    ctx.lineWidth = i === 1 ? 1.25 : 1;
    if (i === 2) ctx.setLineDash([4, 8]);
    else ctx.setLineDash([]);
    ctx.stroke();
  }
  ctx.setLineDash([]);
  // 十字基准发丝线
  ctx.beginPath();
  ctx.moveTo(cx - maxRadius * 1.08, cy);
  ctx.lineTo(cx + maxRadius * 1.08, cy);
  ctx.moveTo(cx, cy - maxRadius * 1.08);
  ctx.lineTo(cx, cy + maxRadius * 1.08);
  ctx.strokeStyle = strokeColor;
  ctx.globalAlpha = 0.65;
  ctx.lineWidth = 1;
  ctx.stroke();

  // 三个轨道节点
  const nodes = [
    { r: maxRadius * 0.56, a: -Math.PI * 0.22 },
    { r: maxRadius * 0.78, a: Math.PI * 0.68 },
    { r: maxRadius * 1.0, a: Math.PI * 0.14 },
  ];
  ctx.globalAlpha = 1;
  for (const node of nodes) {
    const nx = cx + Math.cos(node.a) * node.r;
    const ny = cy + Math.sin(node.a) * node.r;
    ctx.beginPath();
    ctx.arc(nx, ny, 3.2, 0, Math.PI * 2);
    ctx.fillStyle = strokeColor;
    ctx.fill();
  }
  ctx.restore();
}

function drawSubtleGrid(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  step: number,
  color: string,
) {
  ctx.save();
  ctx.strokeStyle = color;
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let x = step; x < w; x += step) {
    ctx.moveTo(x + 0.5, 0);
    ctx.lineTo(x + 0.5, h);
  }
  for (let y = step; y < h; y += step) {
    ctx.moveTo(0, y + 0.5);
    ctx.lineTo(w, y + 0.5);
  }
  ctx.stroke();
  ctx.restore();
}

/** 自动收缩字号直到完整放进 maxWidth，绝不溢出或裁切长数字。 */
function fitFont(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  startSize: number,
  minSize: number,
  weight: string,
  family: string,
): number {
  let size = startSize;
  while (size > minSize) {
    ctx.font = `${weight} ${size}px ${family}`;
    if (ctx.measureText(text).width <= maxWidth) return size;
    size -= 2;
  }
  ctx.font = `${weight} ${minSize}px ${family}`;
  return minSize;
}

function drawPill(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  text: string,
  opts: {
    bg: string;
    border: string;
    color: string;
    fontSize?: number;
    px?: number;
    height?: number;
    family?: string;
    weight?: string;
  },
): number {
  const fontSize = opts.fontSize ?? 12;
  const px = opts.px ?? 12;
  const height = opts.height ?? 28;
  const family = opts.family ?? SANS;
  const weight = opts.weight ?? '600';

  ctx.save();
  ctx.font = `${weight} ${fontSize}px ${family}`;
  const width = Math.ceil(ctx.measureText(text).width) + px * 2;
  roundRect(ctx, x, y, width, height, height / 2);
  ctx.fillStyle = opts.bg;
  ctx.fill();
  ctx.strokeStyle = opts.border;
  ctx.lineWidth = 1;
  ctx.stroke();

  ctx.fillStyle = opts.color;
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  ctx.fillText(text, x + px, y + height / 2 + 0.5);
  ctx.restore();
  return width;
}

/** 绘制带留白安静区的高清二维码卡片，关闭平滑插值保证每个模块锐利可扫。 */
function drawQrCard(
  ctx: CanvasRenderingContext2D,
  qrSource: CanvasImageSource | null,
  x: number,
  y: number,
  boxSize: number,
  opts?: {
    pad?: number;
    radius?: number;
    bg?: string;
    border?: string;
  },
) {
  const pad = opts?.pad ?? Math.round(boxSize * 0.11);
  const radius = opts?.radius ?? 12;
  const bg = opts?.bg ?? '#ffffff';

  ctx.save();
  roundRect(ctx, x, y, boxSize, boxSize, radius);
  ctx.fillStyle = bg;
  ctx.fill();
  if (opts?.border) {
    ctx.strokeStyle = opts.border;
    ctx.lineWidth = 1;
    ctx.stroke();
  }

  const inner = boxSize - pad * 2;
  if (qrSource) {
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(qrSource, x + pad, y + pad, inner, inner);
  } else {
    // 兜底占位框（测试环境无 qrSource 时）
    ctx.strokeStyle = '#d4d4d8';
    ctx.lineWidth = 1.5;
    ctx.strokeRect(x + pad, y + pad, inner, inner);
  }
  ctx.restore();
}

// ── Template 1: 账单暴击 · Bill Shock (1200×675 · 16:9) ────────────────────

function drawBillShock(
  ctx: CanvasRenderingContext2D,
  qrSource: CanvasImageSource | null,
  m: UsageShareMetrics,
  opts: ShareCardOptions,
) {
  const W = 1200;
  const H = 675;
  const zh = opts.lang === 'zh';

  // 深曜石底色 + 微弱径向质感
  ctx.fillStyle = '#09090B';
  ctx.fillRect(0, 0, W, H);

  const glow = ctx.createRadialGradient(930, 210, 20, 930, 210, 480);
  glow.addColorStop(0, 'rgba(52, 211, 153, 0.08)');
  glow.addColorStop(0.55, 'rgba(255, 255, 255, 0.025)');
  glow.addColorStop(1, 'rgba(9, 9, 11, 0)');
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, W, H);

  drawSubtleGrid(ctx, W, H, 60, 'rgba(255, 255, 255, 0.032)');
  drawOrbitWatermark(ctx, 1020, 205, 260, 'rgba(255, 255, 255, 0.065)');

  // 外边框精装发丝线
  roundRect(ctx, 18, 18, W - 36, H - 36, 22);
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.09)';
  ctx.lineWidth = 1;
  ctx.stroke();

  // ── 顶栏 ──
  const padX = 56;
  drawNormRing(ctx, padX + 15, 62, 32, '#FAFAFA');
  ctx.font = `700 22px ${SANS}`;
  ctx.fillStyle = '#FAFAFA';
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  ctx.fillText('Norm', padX + 40, 63);

  drawPill(
    ctx,
    padX + 114,
    48,
    zh ? 'TOKEN 0% 抽成 · 零数据留存' : '0% TOKEN MARKUP · ZDR',
    {
      bg: 'rgba(255, 255, 255, 0.05)',
      border: 'rgba(255, 255, 255, 0.13)',
      color: '#D4D4D8',
      fontSize: 12,
      height: 28,
      px: 12,
    },
  );

  // 右上角时间戳与可选尾号
  ctx.font = `500 13px ${MONO}`;
  ctx.fillStyle = '#71717A';
  ctx.textAlign = 'right';
  const rightMeta = opts.showAddress ? `${m.shortAddress}  ·  ${m.dateStamp}` : m.dateStamp;
  ctx.fillText(rightMeta, W - padX, 62);

  // ── 主体对比区（左右大数字暴击）──
  const heroY = 122;
  const heroH = 228;
  const leftW = 520;
  const gap = 28;
  const rightX = padX + leftW + gap;
  const rightW = W - padX - rightX;

  // 左卡：Token 用量估值
  roundRect(ctx, padX, heroY, leftW, heroH, 18);
  ctx.fillStyle = 'rgba(255, 255, 255, 0.025)';
  ctx.fill();
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.10)';
  ctx.lineWidth = 1;
  ctx.stroke();

  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  ctx.font = `600 13px ${SANS}`;
  ctx.fillStyle = '#A1A1AA';
  ctx.fillText(zh ? 'TOKEN 用量估值（市场实付 + 自有上游）' : 'TOKEN USAGE VALUE (MARKET + BYOK)', padX + 28, heroY + 26);

  const heroValLeft = m.tokenValueText;
  fitFont(ctx, heroValLeft, leftW - 56, 82, 42, '700', SANS);
  ctx.fillStyle = '#FAFAFA';
  ctx.fillText(heroValLeft, padX + 26, heroY + 64);

  ctx.font = `500 15px ${MONO}`;
  ctx.fillStyle = '#A1A1AA';
  const leftSub = zh
    ? `${m.inputTokensText} 输入  ·  ${m.outputTokensText} 输出  ·  ${m.requestsText} 次请求`
    : `${m.inputTokensText} in  ·  ${m.outputTokensText} out  ·  ${m.requestsText} reqs`;
  ctx.fillText(leftSub, padX + 28, heroY + 178);

  // 中间箭头徽章
  const midX = padX + leftW + gap / 2;
  const midY = heroY + heroH / 2;
  ctx.beginPath();
  ctx.arc(midX, midY, 20, 0, Math.PI * 2);
  ctx.fillStyle = '#18181B';
  ctx.fill();
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.18)';
  ctx.lineWidth = 1;
  ctx.stroke();
  ctx.font = `600 16px ${SANS}`;
  ctx.fillStyle = '#FAFAFA';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('→', midX, midY + 1);

  // 右卡：付给 Norm 的 Gas 支出（视觉暴击焦点）
  roundRect(ctx, rightX, heroY, rightW, heroH, 18);
  const rightGrad = ctx.createLinearGradient(rightX, heroY, rightX + rightW, heroY + heroH);
  rightGrad.addColorStop(0, 'rgba(16, 185, 129, 0.12)');
  rightGrad.addColorStop(1, 'rgba(255, 255, 255, 0.03)');
  ctx.fillStyle = rightGrad;
  ctx.fill();
  ctx.strokeStyle = 'rgba(52, 211, 153, 0.32)';
  ctx.lineWidth = 1.2;
  ctx.stroke();

  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  ctx.font = `600 13px ${SANS}`;
  ctx.fillStyle = '#6EE7B7';
  ctx.fillText(zh ? '付给 NORM 的全部费用（GAS）' : 'TOTAL PAID TO NORM (GAS)', rightX + 28, heroY + 26);

  fitFont(ctx, m.gasSpendText, rightW - 56, 82, 42, '700', SANS);
  ctx.fillStyle = '#34D399';
  ctx.fillText(m.gasSpendText, rightX + 26, heroY + 64);

  // 底部反差徽章
  const punchText = m.gasRatioText
    ? zh
      ? `平台费仅占 ${m.gasRatioText}  ·  自有上游不扣余额`
      : `Only ${m.gasRatioText} platform fee · $0 markup`
    : zh
      ? '按实际执行成本计费 · 0% Token 抽成'
      : 'At-cost execution Gas · 0% Token markup';
  drawPill(ctx, rightX + 28, heroY + 170, punchText, {
    bg: 'rgba(16, 185, 129, 0.14)',
    border: 'rgba(52, 211, 153, 0.35)',
    color: '#A7F3D0',
    fontSize: 13,
    height: 32,
    px: 14,
  });

  // ── 中部 4 格指标条 ──
  const gridY = 374;
  const gridH = 114;
  const cellGap = 16;
  const cellW = (W - padX * 2 - cellGap * 3) / 4;

  const fourthCell =
    opts.showEarnings && m.hasSupplyActivity
      ? {
          label: zh ? '市场净收支' : 'MARKET NET P&L',
          value: m.netSupplyText,
          sub: zh ? `上游供给 ${m.earnText}` : `Supply ${m.earnText}`,
          accent: m.isNetPositive,
        }
      : {
          label: zh ? 'TOKEN 平台抽成' : 'TOKEN MARKUP',
          value: '0%',
          sub: zh ? '100% 直达上游提供方' : '100% direct to providers',
          accent: true,
        };

  const cells = [
    {
      label: zh ? '缓存命中率' : 'CACHE HIT RATE',
      value: m.cacheRateText,
      sub: zh ? `命中 ${m.cachedTokensText} / ${m.inputTokensText}` : `${m.cachedTokensText} / ${m.inputTokensText}`,
      accent: m.cacheRatePct >= 80,
    },
    {
      label: zh ? '端到端速度' : 'END-TO-END SPEED',
      value: m.tpsText,
      sub: zh ? `首字 ${m.ttftText} · 总耗时 ${m.totalLatencyText}` : `TTFT ${m.ttftText} · Avg ${m.totalLatencyText}`,
      accent: false,
    },
    {
      label: zh ? '累计请求' : 'TOTAL REQUESTS',
      value: m.requestsText,
      sub:
        opts.showEarnings && m.servedOthersCount > 0
          ? zh
            ? `另为他人服务 ${m.servedOthersText} 次`
            : `plus ${m.servedOthersText} served`
          : zh
            ? `输出 ${m.outputTokensText} Token`
            : `${m.outputTokensText} output tokens`,
      accent: false,
    },
    fourthCell,
  ];

  for (let i = 0; i < cells.length; i++) {
    const cx = padX + i * (cellW + cellGap);
    const cell = cells[i];
    roundRect(ctx, cx, gridY, cellW, gridH, 14);
    ctx.fillStyle = '#121215';
    ctx.fill();
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.085)';
    ctx.lineWidth = 1;
    ctx.stroke();

    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.font = `600 11px ${SANS}`;
    ctx.fillStyle = '#71717A';
    ctx.fillText(cell.label, cx + 18, gridY + 16);

    fitFont(ctx, cell.value, cellW - 36, 30, 18, '700', MONO);
    ctx.fillStyle = cell.accent ? '#34D399' : '#FAFAFA';
    ctx.fillText(cell.value, cx + 18, gridY + 40);

    ctx.font = `500 12px ${SANS}`;
    ctx.fillStyle = '#A1A1AA';
    ctx.fillText(cell.sub, cx + 18, gridY + 84);
  }

  // ── 底部品牌与二维码区 ──
  const footerLineY = 514;
  ctx.beginPath();
  ctx.moveTo(padX, footerLineY);
  ctx.lineTo(W - padX, footerLineY);
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.09)';
  ctx.lineWidth = 1;
  ctx.stroke();

  const qrSize = 108;
  const qrX = W - padX - qrSize;
  const qrY = 532;
  drawQrCard(ctx, qrSource, qrX, qrY, qrSize, { pad: 10, radius: 12, bg: '#FFFFFF' });

  // 二维码左侧引导文案
  ctx.textAlign = 'right';
  ctx.textBaseline = 'top';
  ctx.font = `600 14px ${SANS}`;
  ctx.fillStyle = '#E4E4E7';
  ctx.fillText(zh ? '扫码体验 Norm' : 'Scan to try Norm', qrX - 18, qrY + 24);
  ctx.font = `500 13px ${MONO}`;
  ctx.fillStyle = '#34D399';
  ctx.fillText(NORM_SHARE_HOST, qrX - 18, qrY + 50);
  ctx.font = `400 12px ${SANS}`;
  ctx.fillStyle = '#71717A';
  ctx.fillText(zh ? '无需注册 · 浏览器即开即用' : 'No signup · Browser Ed25519', qrX - 18, qrY + 74);

  // 左下品牌标语
  drawNormRing(ctx, padX + 20, 586, 40, '#FAFAFA');
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  ctx.font = `700 22px ${SANS}`;
  ctx.fillStyle = '#FAFAFA';
  ctx.fillText(zh ? '年轻人的第一个 API 网关。' : 'AI API Gateway for everyone.', padX + 52, 554);

  ctx.font = `400 13px ${SANS}`;
  ctx.fillStyle = '#A1A1AA';
  ctx.fillText(
    zh
      ? 'P2P AI 算力市场  ·  个人订阅托管（BYOK）  ·  四方言互通  ·  Base USDC 结算'
      : 'Verifiable P2P AI Model Exchange  ·  Private BYOK Gateway  ·  4 Native Dialects  ·  Base USDC',
    padX + 52,
    590,
  );
}

// ── Template 2: 算力小票 · Compute Receipt (900×1200 · 3:4) ────────────────

function drawSawtoothEdge(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  toothW: number,
  toothH: number,
  direction: 'up' | 'down',
  fillColor: string,
) {
  const count = Math.floor(width / toothW);
  const actualW = width / count;
  ctx.save();
  ctx.beginPath();
  ctx.moveTo(x, y);
  for (let i = 0; i < count; i++) {
    const x1 = x + i * actualW;
    const mid = x1 + actualW / 2;
    const x2 = x1 + actualW;
    ctx.lineTo(mid, direction === 'up' ? y - toothH : y + toothH);
    ctx.lineTo(x2, y);
  }
  ctx.closePath();
  ctx.fillStyle = fillColor;
  ctx.fill();
  ctx.restore();
}

function drawDottedRow(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  label: string,
  value: string,
  opts?: {
    labelColor?: string;
    valueColor?: string;
    fontSize?: number;
    boldValue?: boolean;
  },
) {
  const fontSize = opts?.fontSize ?? 18;
  ctx.save();
  ctx.textBaseline = 'middle';

  ctx.font = `500 ${fontSize}px ${MONO}`;
  ctx.fillStyle = opts?.labelColor ?? '#3F3F46';
  ctx.textAlign = 'left';
  ctx.fillText(label, x, y);
  const labelW = ctx.measureText(label).width;

  ctx.font = `${opts?.boldValue ? '700' : '600'} ${fontSize}px ${MONO}`;
  ctx.fillStyle = opts?.valueColor ?? '#111111';
  ctx.textAlign = 'right';
  ctx.fillText(value, x + width, y);
  const valueW = ctx.measureText(value).width;

  const dotStart = x + labelW + 12;
  const dotEnd = x + width - valueW - 12;
  if (dotEnd > dotStart + 10) {
    ctx.strokeStyle = '#C7C3B8';
    ctx.lineWidth = 1.5;
    ctx.setLineDash([2, 6]);
    ctx.beginPath();
    ctx.moveTo(dotStart, y + 2);
    ctx.lineTo(dotEnd, y + 2);
    ctx.stroke();
  }
  ctx.restore();
}

function drawReceipt(
  ctx: CanvasRenderingContext2D,
  qrSource: CanvasImageSource | null,
  m: UsageShareMetrics,
  opts: ShareCardOptions,
) {
  const W = 900;
  const H = 1200;
  const zh = opts.lang === 'zh';

  // 深色摄影棚桌面背景
  ctx.fillStyle = '#111113';
  ctx.fillRect(0, 0, W, H);
  drawSubtleGrid(ctx, W, H, 48, 'rgba(255, 255, 255, 0.025)');

  // 顶部桌面微标
  ctx.font = `600 12px ${MONO}`;
  ctx.fillStyle = '#52525B';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('NORM.NTNL.IO  //  VERIFIABLE COMPUTE RECEIPT', W / 2, 28);

  // 纸张尺寸与阴影
  const paperW = 736;
  const paperX = (W - paperW) / 2;
  const paperTop = 54;
  const paperBottom = H - 48;
  const paperH = paperBottom - paperTop;
  const paperBg = '#F7F5EF';

  ctx.save();
  ctx.shadowColor = 'rgba(0, 0, 0, 0.55)';
  ctx.shadowBlur = 44;
  ctx.shadowOffsetY = 18;
  ctx.fillStyle = paperBg;
  ctx.fillRect(paperX, paperTop, paperW, paperH);
  ctx.restore();

  // 上下锯齿撕纸边
  drawSawtoothEdge(ctx, paperX, paperTop, paperW, 18, 9, 'up', paperBg);
  drawSawtoothEdge(ctx, paperX, paperBottom, paperW, 18, 9, 'down', paperBg);

  const innerX = paperX + 48;
  const innerW = paperW - 96;

  // ── 小票抬头 ──
  drawNormRing(ctx, W / 2, paperTop + 48, 44, '#111111');
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  ctx.font = `800 26px ${MONO}`;
  ctx.fillStyle = '#111111';
  ctx.fillText('N O R M', W / 2, paperTop + 80);

  ctx.font = `500 13px ${MONO}`;
  ctx.fillStyle = '#52525B';
  ctx.fillText(
    zh ? 'AI 算力账本凭据  ·  0% TOKEN 抽成' : 'AI COMPUTE LEDGER RECEIPT  ·  0% MARKUP',
    W / 2,
    paperTop + 116,
  );

  // 虚线分割
  const drawDashed = (y: number, thick = false) => {
    ctx.save();
    ctx.strokeStyle = thick ? '#111111' : '#B8B3A7';
    ctx.lineWidth = thick ? 2 : 1.5;
    if (!thick) ctx.setLineDash([6, 6]);
    ctx.beginPath();
    ctx.moveTo(innerX, y);
    ctx.lineTo(innerX + innerW, y);
    ctx.stroke();
    ctx.restore();
  };

  drawDashed(paperTop + 146);

  // 元信息行
  ctx.font = `500 14px ${MONO}`;
  ctx.fillStyle = '#52525B';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText(`DATE: ${m.dateStamp}`, innerX, paperTop + 168);
  ctx.textAlign = 'right';
  const receiptNo = opts.showAddress ? `KEY: ${m.shortAddress}` : `REQ #${m.requestsText}`;
  ctx.fillText(receiptNo, innerX + innerW, paperTop + 168);

  drawDashed(paperTop + 190);

  // ── Section 1: 算力消耗明细 ──
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  ctx.font = `700 13px ${MONO}`;
  ctx.fillStyle = '#71717A';
  ctx.fillText(zh ? '01 // 算力消耗明细' : '01 // COMPUTE CONSUMPTION', innerX, paperTop + 208);

  const itemRows: Array<{ label: string; value: string; accent?: boolean }> = [
    { label: zh ? '输入 TOKEN' : 'INPUT TOKENS', value: m.inputTokensText },
    {
      label: zh ? `缓存命中 (${m.cacheRateText})` : `CACHE HITS (${m.cacheRateText})`,
      value: m.cachedTokensText,
      accent: m.cacheRatePct >= 80,
    },
    { label: zh ? '输出 TOKEN' : 'OUTPUT TOKENS', value: m.outputTokensText },
    { label: zh ? '累计请求数' : 'TOTAL REQUESTS', value: m.requestsText },
  ];

  if (opts.showEarnings && m.servedOthersCount > 0) {
    itemRows.push({
      label: zh ? '为他人提供服务' : 'SERVED FOR OTHERS',
      value: zh ? `${m.servedOthersText} 次` : `${m.servedOthersText} reqs`,
    });
  }

  itemRows.push(
    { label: zh ? '端到端生成速度' : 'AVG SPEED', value: m.tpsText },
    { label: zh ? '平均首字 / 总耗时' : 'AVG TTFT / TOTAL', value: `${m.ttftText} / ${m.totalLatencyText}` },
  );

  let rowY = paperTop + 244;
  const rowStep = itemRows.length >= 7 ? 35 : 39;
  for (const row of itemRows) {
    drawDottedRow(ctx, innerX, rowY, innerW, row.label, row.value, {
      fontSize: 17,
      valueColor: row.accent ? '#047857' : '#111111',
      boldValue: Boolean(row.accent),
    });
    rowY += rowStep;
  }

  // 双实线分隔
  const sepY = rowY + 8;
  drawDashed(sepY, true);
  drawDashed(sepY + 5, true);

  // ── Section 2: 费用结算 ──
  const setY = sepY + 24;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  ctx.font = `700 13px ${MONO}`;
  ctx.fillStyle = '#71717A';
  ctx.fillText(zh ? '02 // 账单结算' : '02 // FEE SETTLEMENT', innerX, setY);

  let billY = setY + 34;
  drawDottedRow(ctx, innerX, billY, innerW, zh ? 'TOKEN 用量估值' : 'TOKEN VALUE (REF)', m.tokenValueText, {
    fontSize: 17,
    boldValue: true,
  });
  billY += 35;
  drawDottedRow(ctx, innerX, billY, innerW, zh ? 'NORM 平台抽成' : 'NORM TOKEN MARKUP', '0.00%', {
    fontSize: 17,
    valueColor: '#047857',
    boldValue: true,
  });
  billY += 35;

  if (opts.showEarnings && m.hasSupplyActivity) {
    drawDottedRow(ctx, innerX, billY, innerW, zh ? '上游供给估值' : 'UPSTREAM SUPPLY', m.earnText, {
      fontSize: 17,
      valueColor: m.earnNanos > 0 ? '#047857' : '#111111',
      boldValue: true,
    });
    billY += 35;
    drawDottedRow(ctx, innerX, billY, innerW, zh ? '市场净收支' : 'MARKET NET P&L', m.netSupplyText, {
      fontSize: 17,
      valueColor: m.isNetPositive ? '#047857' : '#111111',
      boldValue: true,
    });
    billY += 35;
  }

  // 重点反白黑条：实付 Norm Gas 费
  const totalBoxY = billY + 8;
  const totalBoxH = 84;
  roundRect(ctx, innerX, totalBoxY, innerW, totalBoxH, 10);
  ctx.fillStyle = '#111111';
  ctx.fill();

  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  ctx.font = `700 14px ${MONO}`;
  ctx.fillStyle = '#A1A1AA';
  ctx.fillText(zh ? '实付 NORM 平台费（GAS）' : 'TOTAL PAID TO NORM (GAS)', innerX + 20, totalBoxY + 18);

  ctx.font = `500 13px ${SANS}`;
  ctx.fillStyle = '#6EE7B7';
  const ratioLine = m.gasRatioText
    ? zh
      ? `仅占 Token 估值 ${m.gasRatioText} · 自有上游不扣余额`
      : `${m.gasRatioText} of token value · Own upstream $0`
    : zh
      ? '按实际执行成本计费 · 自有上游不扣余额'
      : 'At-cost execution Gas · Own upstream $0';
  ctx.fillText(ratioLine, innerX + 20, totalBoxY + 50);

  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  fitFont(ctx, m.gasSpendText, 240, 42, 24, '800', MONO);
  ctx.fillStyle = '#FFFFFF';
  ctx.fillText(m.gasSpendText, innerX + innerW - 20, totalBoxY + totalBoxH / 2 + 1);

  // ── 底部二维码核验区（固定锚定小票底部，绝不重叠）──
  const qrAreaTop = paperBottom - 176;
  drawDashed(qrAreaTop - 16);

  const qrSize = 128;
  drawQrCard(ctx, qrSource, innerX, qrAreaTop + 6, qrSize, {
    pad: 10,
    radius: 8,
    bg: '#FFFFFF',
    border: '#D6D3C9',
  });

  const qrTextX = innerX + qrSize + 24;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  ctx.font = `700 20px ${SANS}`;
  ctx.fillStyle = '#111111';
  ctx.fillText(zh ? '年轻人的第一个 API 网关。' : 'AI API Gateway for everyone.', qrTextX, qrAreaTop + 14);

  ctx.font = `600 16px ${MONO}`;
  ctx.fillStyle = '#047857';
  ctx.fillText(NORM_SHARE_URL, qrTextX, qrAreaTop + 48);

  ctx.font = `500 13px ${SANS}`;
  ctx.fillStyle = '#52525B';
  ctx.fillText(
    zh ? '扫码打开 Norm · 接入自有订阅或 P2P 市场' : 'Scan to open Norm · BYOK or P2P exchange',
    qrTextX,
    qrAreaTop + 80,
  );

  ctx.font = `500 12px ${MONO}`;
  ctx.fillStyle = '#71717A';
  ctx.fillText('ED25519 · ZDR · 0% MARKUP · BASE USDC', qrTextX, qrAreaTop + 108);

  // 极简装饰条形码底纹
  const barY = paperBottom - 28;
  ctx.fillStyle = '#27272A';
  let bx = innerX;
  const pattern = [3, 2, 1, 4, 2, 1, 3, 1, 2, 4, 1, 2, 3, 2, 1, 1, 4, 2, 3, 1, 2, 2, 4, 1, 3, 2, 1, 3, 2, 4, 1, 2, 3, 1];
  let idx = 0;
  while (bx < innerX + innerW - 6) {
    const bw = pattern[idx % pattern.length];
    if (idx % 2 === 0) ctx.fillRect(bx, barY, bw, 12);
    bx += bw + 3;
    idx++;
  }
}

// ── Template 3: 黑卡勋章 · Obsidian Poster (960×1200 · 4:5) ────────────────

function drawPoster(
  ctx: CanvasRenderingContext2D,
  qrSource: CanvasImageSource | null,
  m: UsageShareMetrics,
  opts: ShareCardOptions,
) {
  const W = 960;
  const H = 1200;
  const zh = opts.lang === 'zh';

  // 深黑曜石底 + 顶部金属柔光
  ctx.fillStyle = '#060608';
  ctx.fillRect(0, 0, W, H);

  const topSheen = ctx.createRadialGradient(W * 0.5, 160, 30, W * 0.5, 220, 560);
  topSheen.addColorStop(0, 'rgba(255, 255, 255, 0.06)');
  topSheen.addColorStop(0.5, 'rgba(16, 185, 129, 0.035)');
  topSheen.addColorStop(1, 'rgba(6, 6, 8, 0)');
  ctx.fillStyle = topSheen;
  ctx.fillRect(0, 0, W, H);

  drawSubtleGrid(ctx, W, H, 64, 'rgba(255, 255, 255, 0.028)');
  drawOrbitWatermark(ctx, W * 0.5, 360, 340, 'rgba(255, 255, 255, 0.065)');

  // 外精装框线
  roundRect(ctx, 22, 22, W - 44, H - 44, 28);
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.10)';
  ctx.lineWidth = 1;
  ctx.stroke();

  const padX = 56;

  // ── 顶部品牌 + 勋章 ──
  drawNormRing(ctx, padX + 16, 72, 34, '#FAFAFA');
  ctx.font = `700 22px ${SANS}`;
  ctx.fillStyle = '#FAFAFA';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText('Norm', padX + 42, 73);

  // 右上角成就徽章（从右向左排）
  let badgeRight = W - padX;
  const badges: Array<{ text: string; emerald?: boolean }> = [{ text: m.rankBadge }];
  if (opts.showEarnings && m.isNetPositive) {
    badges.unshift({ text: zh ? '算力净盈利' : 'NET EARNER', emerald: true });
  } else if (m.cacheRatePct >= 80) {
    badges.unshift({ text: zh ? `缓存率 ${m.cacheRateText}` : `CACHE ${m.cacheRateText}`, emerald: true });
  }

  for (const badge of badges) {
    ctx.font = `600 12px ${SANS}`;
    const bw = Math.ceil(ctx.measureText(badge.text).width) + 26;
    badgeRight -= bw;
    drawPill(ctx, badgeRight, 57, badge.text, {
      bg: badge.emerald ? 'rgba(16, 185, 129, 0.14)' : 'rgba(255, 255, 255, 0.06)',
      border: badge.emerald ? 'rgba(52, 211, 153, 0.35)' : 'rgba(255, 255, 255, 0.16)',
      color: badge.emerald ? '#6EE7B7' : '#E4E4E7',
      fontSize: 12,
      height: 30,
      px: 13,
    });
    badgeRight -= 10;
  }

  // ── 居中视觉图腾：超大输入 Token ──
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  ctx.font = `600 14px ${MONO}`;
  ctx.fillStyle = '#71717A';
  ctx.fillText(zh ? 'ALL-TIME INPUT TOKENS  ·  累计输入 TOKEN' : 'ALL-TIME INPUT TOKENS', W / 2, 178);

  const heroNum = m.inputTokensText;
  fitFont(ctx, heroNum, W - 140, 152, 76, '800', SANS);
  ctx.fillStyle = '#FAFAFA';
  ctx.fillText(heroNum, W / 2, 206);

  // 副标题宣言：一句把“震撼反差”讲透
  const statement = zh
    ? `跑了 ${m.tokenValueText} 算力，只付 ${m.gasSpendText} Gas。`
    : `${m.tokenValueText} in tokens. Only ${m.gasSpendText} in Gas.`;
  fitFont(ctx, statement, W - 120, 28, 18, '600', SANS);
  ctx.fillStyle = '#E4E4E7';
  ctx.fillText(statement, W / 2, 392);

  // 小胶囊补充说明
  const subPill = m.gasRatioText
    ? zh
      ? `Norm 平台费率仅 ${m.gasRatioText}  ·  Token 费 0% 抽成`
      : `Effective Norm fee ${m.gasRatioText} · 0% Token markup`
    : zh
      ? 'Token 费 0% 抽成 · 自有上游不扣余额'
      : '0% Token markup · Own upstream $0';
  ctx.font = `500 14px ${MONO}`;
  const spW = Math.ceil(ctx.measureText(subPill).width) + 32;
  drawPill(ctx, (W - spW) / 2, 444, subPill, {
    bg: 'rgba(16, 185, 129, 0.12)',
    border: 'rgba(52, 211, 153, 0.30)',
    color: '#6EE7B7',
    fontSize: 14,
    height: 36,
    px: 16,
    family: MONO,
    weight: '500',
  });

  // ── 2×2 Bento 战绩格 ──
  const bentoY = 532;
  const gap = 18;
  const cardW = (W - padX * 2 - gap) / 2;
  const cardH = 196;

  const fourthBento =
    opts.showEarnings && m.hasSupplyActivity
      ? {
          eyebrow: zh ? 'P2P 市场净收支' : 'P2P MARKET NET',
          value: m.netSupplyText,
          desc: zh ? `上游供给估值 ${m.earnText}` : `Upstream supply ${m.earnText}`,
          emerald: m.isNetPositive,
        }
      : {
          eyebrow: zh ? '实付平台 GAS 费' : 'PLATFORM GAS PAID',
          value: m.gasSpendText,
          desc: zh ? `Token 估值 ${m.tokenValueText} · 0 抽成` : `${m.tokenValueText} token value · 0% fee`,
          emerald: true,
        };

  const bento = [
    {
      eyebrow: zh ? '缓存命中率' : 'CACHE HIT RATE',
      value: m.cacheRateText,
      desc: zh ? `${m.cachedTokensText} 命中 / ${m.inputTokensText} 输入` : `${m.cachedTokensText} cached of ${m.inputTokensText}`,
      emerald: m.cacheRatePct >= 80,
    },
    {
      eyebrow: zh ? '端到端生成速度' : 'END-TO-END SPEED',
      value: m.tpsText,
      desc: zh ? `首字 ${m.ttftText} · 总耗时 ${m.totalLatencyText}` : `TTFT ${m.ttftText} · Total ${m.totalLatencyText}`,
      emerald: false,
    },
    {
      eyebrow: zh ? '累计推理请求' : 'TOTAL REQUESTS',
      value: m.requestsText,
      desc:
        opts.showEarnings && m.servedOthersCount > 0
          ? zh
            ? `输出 ${m.outputTokensText} · 服务他人 ${m.servedOthersText} 次`
            : `${m.outputTokensText} out · ${m.servedOthersText} served`
          : zh
            ? `累计输出 ${m.outputTokensText} Token`
            : `${m.outputTokensText} output tokens`,
      emerald: false,
    },
    fourthBento,
  ];

  for (let i = 0; i < bento.length; i++) {
    const col = i % 2;
    const row = Math.floor(i / 2);
    const bx = padX + col * (cardW + gap);
    const by = bentoY + row * (cardH + gap);
    const item = bento[i];

    roundRect(ctx, bx, by, cardW, cardH, 20);
    ctx.fillStyle = '#101014';
    ctx.fill();
    ctx.strokeStyle = item.emerald ? 'rgba(52, 211, 153, 0.24)' : 'rgba(255, 255, 255, 0.085)';
    ctx.lineWidth = 1;
    ctx.stroke();

    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.font = `600 13px ${SANS}`;
    ctx.fillStyle = '#71717A';
    ctx.fillText(item.eyebrow, bx + 28, by + 26);

    fitFont(ctx, item.value, cardW - 56, 56, 30, '700', MONO);
    ctx.fillStyle = item.emerald ? '#34D399' : '#FAFAFA';
    ctx.fillText(item.value, bx + 26, by + 62);

    ctx.font = `500 14px ${SANS}`;
    ctx.fillStyle = '#A1A1AA';
    ctx.fillText(item.desc, bx + 28, by + 148);
  }

  // ── 底部品牌 + 二维码栏 ──
  const footY = 978;
  ctx.beginPath();
  ctx.moveTo(padX, footY);
  ctx.lineTo(W - padX, footY);
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.10)';
  ctx.lineWidth = 1;
  ctx.stroke();

  const qrSize = 132;
  const qrX = W - padX - qrSize;
  const qrY = footY + 32;
  drawQrCard(ctx, qrSource, qrX, qrY, qrSize, { pad: 11, radius: 14, bg: '#FFFFFF' });

  drawNormRing(ctx, padX + 24, footY + 96, 48, '#FAFAFA');
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  ctx.font = `700 26px ${SANS}`;
  ctx.fillStyle = '#FAFAFA';
  ctx.fillText(zh ? '年轻人的第一个 API 网关。' : 'AI API Gateway for everyone.', padX + 62, footY + 48);

  ctx.font = `500 15px ${MONO}`;
  ctx.fillStyle = '#34D399';
  ctx.fillText(NORM_SHARE_URL, padX + 62, footY + 88);

  ctx.font = `400 13px ${SANS}`;
  ctx.fillStyle = '#71717A';
  const metaLine = opts.showAddress
    ? `${m.shortAddress}  ·  ${m.dateStamp}  ·  ${zh ? '扫码体验' : 'Scan to try'}`
    : `${m.dateStamp}  ·  ${zh ? 'P2P 算力市场 · 个人订阅托管 · 零数据留存' : 'P2P AI Exchange · Private BYOK · ZDR'}`;
  ctx.fillText(metaLine, padX + 62, footY + 122);
}

// ── Template 4: 极客终端 · Terminal Telemetry (1200×675 · 16:9) ────────────

function drawTerminal(
  ctx: CanvasRenderingContext2D,
  qrSource: CanvasImageSource | null,
  m: UsageShareMetrics,
  opts: ShareCardOptions,
) {
  const W = 1200;
  const H = 675;
  const zh = opts.lang === 'zh';

  // 外框暗底
  ctx.fillStyle = '#050506';
  ctx.fillRect(0, 0, W, H);

  // 终端主窗口
  const winX = 28;
  const winY = 24;
  const winW = W - 56;
  const winH = H - 48;
  roundRect(ctx, winX, winY, winW, winH, 18);
  ctx.fillStyle = '#0C0D10';
  ctx.fill();
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.12)';
  ctx.lineWidth = 1;
  ctx.stroke();

  // 终端标题栏
  const barH = 48;
  ctx.beginPath();
  ctx.moveTo(winX, winY + barH);
  ctx.lineTo(winX + winW, winY + barH);
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.08)';
  ctx.lineWidth = 1;
  ctx.stroke();

  // 三枚单色窗口点
  const dots = ['#52525B', '#3F3F46', '#27272A'];
  for (let i = 0; i < 3; i++) {
    ctx.beginPath();
    ctx.arc(winX + 26 + i * 20, winY + barH / 2, 5.5, 0, Math.PI * 2);
    ctx.fillStyle = dots[i];
    ctx.fill();
  }

  ctx.font = `500 13px ${MONO}`;
  ctx.fillStyle = '#A1A1AA';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('norm ledger --summary --verified', W / 2, winY + barH / 2);

  ctx.textAlign = 'right';
  ctx.fillStyle = '#52525B';
  ctx.fillText(opts.showAddress ? `${m.shortAddress} · ${m.dateStamp}` : m.dateStamp, winX + winW - 24, winY + barH / 2);

  // 左右分割线（左 70% 遥测数据，右 30% QR 铭牌）
  const splitX = winX + 786;
  ctx.beginPath();
  ctx.moveTo(splitX, winY + barH);
  ctx.lineTo(splitX, winY + winH);
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.08)';
  ctx.lineWidth = 1;
  ctx.stroke();

  // ── 左侧终端内容 ──
  const lx = winX + 36;
  const lw = splitX - lx - 32;

  // 命令行提示符
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  ctx.font = `600 15px ${MONO}`;
  ctx.fillStyle = '#34D399';
  ctx.fillText('$', lx, winY + 74);
  ctx.fillStyle = '#E4E4E7';
  ctx.fillText('norm stats --all-time --format=ledger', lx + 18, winY + 74);

  // 核心双指标终端块
  const statY = winY + 114;
  const statH = 112;
  const halfW = (lw - 18) / 2;

  // Block 1: Token Value
  roundRect(ctx, lx, statY, halfW, statH, 12);
  ctx.fillStyle = 'rgba(255, 255, 255, 0.025)';
  ctx.fill();
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.09)';
  ctx.stroke();

  ctx.font = `600 12px ${MONO}`;
  ctx.fillStyle = '#71717A';
  ctx.fillText(zh ? 'TOKEN_VALUE // 用量估值' : 'TOKEN_VALUE', lx + 18, statY + 16);
  fitFont(ctx, m.tokenValueText, halfW - 36, 46, 26, '700', MONO);
  ctx.fillStyle = '#FAFAFA';
  ctx.fillText(m.tokenValueText, lx + 18, statY + 46);

  // Block 2: Gas Paid
  const b2x = lx + halfW + 18;
  roundRect(ctx, b2x, statY, halfW, statH, 12);
  ctx.fillStyle = 'rgba(16, 185, 129, 0.09)';
  ctx.fill();
  ctx.strokeStyle = 'rgba(52, 211, 153, 0.28)';
  ctx.stroke();

  ctx.font = `600 12px ${MONO}`;
  ctx.fillStyle = '#6EE7B7';
  const gasLabel = m.gasRatioText
    ? zh
      ? `NORM_GAS // 仅占 ${m.gasRatioText}`
      : `NORM_GAS // ${m.gasRatioText} FEE`
    : zh
      ? 'NORM_GAS // 平台执行费'
      : 'NORM_GAS // PLATFORM FEE';
  ctx.fillText(gasLabel, b2x + 18, statY + 16);
  fitFont(ctx, m.gasSpendText, halfW - 36, 46, 26, '700', MONO);
  ctx.fillStyle = '#34D399';
  ctx.fillText(m.gasSpendText, b2x + 18, statY + 46);

  // ── 缓存命中分段进度条 ──
  const barBlockY = winY + 252;
  ctx.font = `600 12px ${MONO}`;
  ctx.fillStyle = '#A1A1AA';
  ctx.textAlign = 'left';
  ctx.fillText(zh ? 'CACHE_HIT_RATIO // 缓存命中率' : 'CACHE_HIT_RATIO', lx, barBlockY);
  ctx.textAlign = 'right';
  ctx.fillStyle = '#34D399';
  ctx.fillText(`${m.cacheRateText}  (${m.cachedTokensText} / ${m.inputTokensText})`, lx + lw, barBlockY);

  const segments = 32;
  const filledSegments = Math.round((m.cacheRatePct / 100) * segments);
  const segGap = 5;
  const segW = (lw - segGap * (segments - 1)) / segments;
  const segY = barBlockY + 26;
  const segH = 22;
  for (let i = 0; i < segments; i++) {
    roundRect(ctx, lx + i * (segW + segGap), segY, segW, segH, 3);
    ctx.fillStyle = i < filledSegments ? '#34D399' : '#1E1F24';
    ctx.fill();
  }

  // ── 2×3 键值遥测表 ──
  const kvY = winY + 330;
  const kvRows: Array<[string, string, string, string]> = [
    ['INPUT_TOKENS', m.inputTokensText, 'REQUESTS', m.requestsText],
    [
      'OUTPUT_TOKENS',
      m.outputTokensText,
      opts.showEarnings && m.servedOthersCount > 0 ? 'SERVED_OTHERS' : 'TOKEN_MARKUP',
      opts.showEarnings && m.servedOthersCount > 0 ? m.servedOthersText : '0.00%',
    ],
    ['AVG_SPEED', m.tpsText, 'AVG_TTFT', `${m.ttftText} / ${m.totalLatencyText}`],
  ];

  const colGap = 36;
  const colW = (lw - colGap) / 2;
  for (let r = 0; r < kvRows.length; r++) {
    const ry = kvY + r * 44;
    const [k1, v1, k2, v2] = kvRows[r];

    // 细分隔线
    ctx.beginPath();
    ctx.moveTo(lx, ry + 32);
    ctx.lineTo(lx + lw, ry + 32);
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.055)';
    ctx.lineWidth = 1;
    ctx.stroke();

    ctx.textBaseline = 'top';
    ctx.font = `500 14px ${MONO}`;
    ctx.fillStyle = '#71717A';
    ctx.textAlign = 'left';
    ctx.fillText(k1, lx, ry + 4);
    ctx.font = `700 16px ${MONO}`;
    ctx.fillStyle = '#FAFAFA';
    ctx.textAlign = 'right';
    ctx.fillText(v1, lx + colW, ry + 3);

    const c2x = lx + colW + colGap;
    ctx.font = `500 14px ${MONO}`;
    ctx.fillStyle = '#71717A';
    ctx.textAlign = 'left';
    ctx.fillText(k2, c2x, ry + 4);
    ctx.font = `700 16px ${MONO}`;
    ctx.fillStyle = k2 === 'TOKEN_MARKUP' ? '#34D399' : '#FAFAFA';
    ctx.textAlign = 'right';
    ctx.fillText(v2, c2x + colW, ry + 3);
  }

  // 市场净收支 / 0 抽成状态行
  const statusY = winY + 482;
  roundRect(ctx, lx, statusY, lw, 46, 10);
  ctx.fillStyle = 'rgba(255, 255, 255, 0.03)';
  ctx.fill();
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.08)';
  ctx.stroke();

  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.font = `600 14px ${MONO}`;
  if (opts.showEarnings && m.hasSupplyActivity) {
    ctx.fillStyle = m.isNetPositive ? '#34D399' : '#E4E4E7';
    const marketLine = `> P2P_MARKET   supply=${m.earnText}   net=${m.netSupplyText}   markup=0%`;
    fitFont(ctx, marketLine, lw - 32, 14, 11, '600', MONO);
    ctx.fillText(marketLine, lx + 16, statusY + 23);
  } else {
    ctx.fillStyle = '#34D399';
    const okLine = '> SETTLEMENT   token_markup=0%   byok_balance_deduction=$0   zdr=true';
    fitFont(ctx, okLine, lw - 32, 14, 11, '600', MONO);
    ctx.fillText(okLine, lx + 16, statusY + 23);
  }

  // 最底部校验条
  ctx.font = `500 12px ${MONO}`;
  ctx.fillStyle = '#52525B';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  ctx.fillText('[OK] zero-data-retention · reproducible-build · 4-dialects · base-usdc', lx, winY + 554);

  // ── 右侧二维码铭牌区 ──
  const rxCenter = splitX + (winX + winW - splitX) / 2;

  drawOrbitWatermark(ctx, rxCenter, winY + 300, 145, 'rgba(255, 255, 255, 0.045)');

  drawNormRing(ctx, rxCenter - 46, winY + 114, 34, '#FAFAFA');
  ctx.font = `700 26px ${SANS}`;
  ctx.fillStyle = '#FAFAFA';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText('Norm', rxCenter - 18, winY + 115);

  const qrSize = 188;
  drawQrCard(ctx, qrSource, rxCenter - qrSize / 2, winY + 166, qrSize, {
    pad: 14,
    radius: 16,
    bg: '#FFFFFF',
  });

  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  ctx.font = `700 18px ${MONO}`;
  ctx.fillStyle = '#34D399';
  ctx.fillText(NORM_SHARE_HOST, rxCenter, winY + 382);

  ctx.font = `600 16px ${SANS}`;
  ctx.fillStyle = '#FAFAFA';
  ctx.fillText(zh ? '年轻人的第一个 API 网关。' : 'AI API Gateway for everyone.', rxCenter, winY + 418);

  ctx.font = `400 12px ${SANS}`;
  ctx.fillStyle = '#71717A';
  ctx.fillText(zh ? '扫码立即接入 · 0% Token 抽成' : 'Scan to start · 0% Token markup', rxCenter, winY + 452);

  const termPillText = zh ? 'Ed25519 · 无需注册' : 'Ed25519 · No signup';
  ctx.font = `600 12px ${MONO}`;
  const termPillW = Math.ceil(ctx.measureText(termPillText).width) + 32;
  drawPill(ctx, rxCenter - termPillW / 2, winY + 498, termPillText, {
    bg: 'rgba(255, 255, 255, 0.04)',
    border: 'rgba(255, 255, 255, 0.12)',
    color: '#A1A1AA',
    fontSize: 12,
    height: 30,
    px: 16,
    family: MONO,
  });
}

/**
 * 将用量与账本战绩卡以 2× 高清倍率绘制到目标 `<canvas>`。
 * 预览、复制剪贴板与下载 PNG 共用同一份绘制函数，所见即所得。
 */
export function drawUsageShareCard(
  canvas: HTMLCanvasElement,
  qrSource: CanvasImageSource | null,
  me: Me,
  options: ShareCardOptions,
): void {
  const tpl = getShareCardTemplate(options.template);
  const dpr = 2;
  if (canvas.width !== tpl.width * dpr || canvas.height !== tpl.height * dpr) {
    canvas.width = tpl.width * dpr;
    canvas.height = tpl.height * dpr;
  }

  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  ctx.save();
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, tpl.width, tpl.height);

  const metrics = deriveUsageShareMetrics(me, options.lang, options.date);
  switch (options.template) {
    case 'bill-shock':
      drawBillShock(ctx, qrSource, metrics, options);
      break;
    case 'receipt':
      drawReceipt(ctx, qrSource, metrics, options);
      break;
    case 'poster':
      drawPoster(ctx, qrSource, metrics, options);
      break;
    case 'terminal':
      drawTerminal(ctx, qrSource, metrics, options);
      break;
  }
  ctx.restore();
}

