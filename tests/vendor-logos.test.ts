import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import { VENDOR_ICONS, vendorIconUrl } from '../web/src/lib/vendor-logos';
import { VENDOR_KEYS } from '../web/src/lib/labels';

const fileOf = (slug: string) => new URL(`../web/public/vendors/${slug}.svg`, import.meta.url);

/**
 * 厂商图标是静态资源，缺一个不会让构建失败——只会在页面上留一个空洞。
 * 所以在这里把「标签表 ↔ 图标表 ↔ 文件」三份钉在一起。
 */
describe('厂商图标', () => {
  it('每个有标签的厂商都配了图标（unknown 除外）', () => {
    for (const vendor of Object.keys(VENDOR_KEYS)) {
      if (vendor === 'unknown') continue;
      expect(VENDOR_ICONS[vendor], `${vendor} 有标签但没有图标`).toBeDefined();
    }
  });

  it('每个图标文件都在，且是 24×24 的单色 SVG', () => {
    for (const [vendor, slug] of Object.entries(VENDOR_ICONS)) {
      const svg = readFileSync(fileOf(slug).pathname, 'utf8');
      expect(svg.startsWith('<svg'), `${vendor} 不是 SVG`).toBe(true);
      expect(svg, `${vendor} 缺 24×24 视框`).toContain('viewBox="0 0 24 24"');
      expect(svg.includes('<image'), `${vendor} 内嵌了位图，mask 会糊`).toBe(false);
    }
  });

  it('没有图标的厂商不硬造一个', () => {
    expect(vendorIconUrl('unknown')).toBeNull();
    expect(vendorIconUrl('brand-new-vendor')).toBeNull();
    expect(vendorIconUrl('openai')).toBe('/vendors/openai.svg');
  });
});
