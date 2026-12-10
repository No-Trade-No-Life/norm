/**
 * Vite 插件：在 `vite build` 期间把源码权威数据编译为确定性 SEO / GEO 静态资产。
 *
 * 产出清单（全部落入 `dist/`，纳入 `scripts/attest.mjs` 的 `assets_sha256` 校验，
 * 且经 Cloudflare Workers Static Assets 边缘免费直出，0 Worker 调用、0 D1 读）：
 *   - `dist/index.html`             完整 OG / Twitter / hreflang / JSON-LD + 无 JS 语义首屏
 *   - `dist/zh/index.html`          中文概览页（与 `/` 互指 hreflang）
 *   - `dist/models/index.html`      全部模型目录与官方参考价表
 *   - `dist/pricing/index.html`     动态 Gas 操作码与全量计费规则
 *   - `dist/docs/index.html`        API 契约、4×4 协议矩阵、12 上游协议与 SDK 接入
 *   - `dist/security/index.html`    零留存、可复现构建与 Base 不可升级金库
 *   - `dist/robots.txt`             搜索引擎与 AI 爬虫友好指令 + Sitemap
 *   - `dist/sitemap.xml`            含 hreflang 与确定性 lastmod 的站点地图
 *   - `dist/llms.txt`               llmstxt.org 规范精简索引
 *   - `dist/llms-full.txt`          全量自包含 AI 技术说明书
 *   - `dist/_headers`               Cloudflare 静态安全头、缓存头与防 workers.dev 索引
 *   - `dist/${INDEXNOW_KEY}.txt`    IndexNow 站点验证文件
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { Plugin } from 'vite';

import { buildSeoSnapshot, type SeoSnapshot } from './data';
import {
  renderCfHeaders,
  renderIndexNowKeyFile,
  renderLlmsFullTxt,
  renderLlmsTxt,
  renderRobotsTxt,
  renderSitemapXml,
} from './files';
import {
  renderDocsPage,
  renderModelsPage,
  renderPricingPage,
  renderSecurityPage,
  renderZhOverviewPage,
} from './pages';
import { transformRootIndexHtml } from './root-index';
import {
  renderAgentSpendCapPage,
  renderClaudeCodeCopilotPage,
  renderComparePage,
  renderUseCasesPage,
} from './use-cases';

export function buildStaticSeoArtifacts(snap: SeoSnapshot): Record<string, string> {
  return {
    'robots.txt': renderRobotsTxt(),
    'sitemap.xml': renderSitemapXml(snap),
    'llms.txt': renderLlmsTxt(snap),
    'llms-full.txt': renderLlmsFullTxt(snap),
    '_headers': renderCfHeaders(),
    [`${snap.indexNowKey}.txt`]: renderIndexNowKeyFile(),
    'zh/index.html': renderZhOverviewPage(snap),
    'use-cases/index.html': renderUseCasesPage(snap),
    'use-cases/claude-code-copilot/index.html': renderClaudeCodeCopilotPage(snap),
    'use-cases/agent-spend-cap/index.html': renderAgentSpendCapPage(snap),
    'compare/index.html': renderComparePage(snap),
    'models/index.html': renderModelsPage(snap),
    'pricing/index.html': renderPricingPage(snap),
    'docs/index.html': renderDocsPage(snap),
    'security/index.html': renderSecurityPage(snap),
  };
}

export function normSeoPlugin(repoRoot: string): Plugin {
  const configPath = join(repoRoot, 'cloudflare.config.ts');
  let snapshot: SeoSnapshot | null = null;
  let outDir = resolve(repoRoot, '.cloudflare/output/v1/workers/default/assets');

  const getSnapshot = (): SeoSnapshot => {
    if (snapshot === null) {
      snapshot = buildSeoSnapshot(readFileSync(configPath, 'utf8'));
    }
    return snapshot;
  };

  return {
    name: 'norm-seo-geo',
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir);
    },
    transformIndexHtml(html) {
      return transformRootIndexHtml(html, getSnapshot());
    },
    closeBundle() {
      // @cloudflare/vite-plugin@2 使用 Vite Environment API，会分别构建 worker 与 client 环境；
      // SEO 静态资产只应写入 client（Workers Static Assets）输出目录。
      if (this.environment && this.environment.name !== 'client') return;
      const targetOutDir = this.environment
        ? resolve(this.environment.config.root, this.environment.config.build.outDir)
        : outDir;
      const snap = getSnapshot();
      const files = buildStaticSeoArtifacts(snap);
      // 按 ASCII 排序写入，确保构建行为确定性。
      for (const relPath of Object.keys(files).sort()) {
        const target = join(targetOutDir, relPath);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, files[relPath], 'utf8');
      }
    },
  };
}
