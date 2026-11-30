import { vendorIconUrl } from '../lib/vendor-logos';
import { cn } from '../lib/utils';

/**
 * 一个厂商的品牌标记，跟着文字颜色走。
 *
 * 用 mask 而不是 `<img>`：资源里的 `fill` 一律被忽略，颜色由 `bg-current` 决定。
 * 图标于是和它旁边那行字同色——浅色主题、深色主题、分组头、徽章里都不必各备一份。
 * 没配图标的厂商返回 null，由调用方继续显示文字；不拿一个通用图形冒充品牌。
 */
export function VendorLogo({ vendor, className }: { vendor: string; className?: string }) {
  const url = vendorIconUrl(vendor);
  if (url === null) return null;
  return (
    <span
      aria-hidden="true"
      data-vendor-logo={vendor}
      className={cn('inline-block size-3.5 shrink-0 bg-current', className)}
      style={{
        maskImage: `url(${url})`,
        WebkitMaskImage: `url(${url})`,
        maskSize: 'contain',
        WebkitMaskSize: 'contain',
        maskRepeat: 'no-repeat',
        WebkitMaskRepeat: 'no-repeat',
        maskPosition: 'center',
        WebkitMaskPosition: 'center',
      }}
    />
  );
}
