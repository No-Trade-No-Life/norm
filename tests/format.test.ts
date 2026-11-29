import { describe, expect, it } from 'vitest';

import { decodeTps, nusd, perMillion, signedUsd, tps, usd } from '../web/src/lib/format';

/**
 * 金额按**有效数字**给位数（三位），不按固定小数位：同一个账本里既有 $0.00075 的一次搜索、
 * $0.08 的一张图，也有 $44.66 的累计消费。固定小数位会让小额只剩一位有效数字——750,000
 * 纳美元（$0.00075）会被印成 $0.0008，读起来像多收了 7%，而那不是账本里的事实。
 */
describe('usd：三位有效数字', () => {
  it('小额保留三位有效数字，而不是按档位截断', () => {
    expect(usd(750_000)).toBe('$0.00075');
    expect(usd(752_000)).toBe('$0.000752');
    expect(usd(6_566_000)).toBe('$0.00657');
    expect(usd(2_000)).toBe('$0.000002');
    expect(usd(1)).toBe('$0.000000001');
  });

  it('已经是三位以内的值原样呈现：末尾的零是补出来的，收掉', () => {
    expect(usd(6_500_000)).toBe('$0.0065');
    expect(usd(80_000_000)).toBe('$0.08');
    expect(usd(300)).toBe('$0.0000003');
  });

  it('不小于一分时至少给到分：钱不印成整元', () => {
    expect(usd(950_000_000)).toBe('$0.95');
    expect(usd(1_500_000_000)).toBe('$1.50');
    expect(usd(44_660_000_000)).toBe('$44.66');
    expect(usd(1_234_000_000)).toBe('$1.23');
  });

  it('零、缺值与负数：零是 $0，缺值是破折号，符号在 signedUsd 里', () => {
    expect(usd(0)).toBe('$0');
    expect(usd(null)).toBe('—');
    expect(usd(undefined)).toBe('—');
    expect(signedUsd(-750_000)).toBe('−$0.00075');
    expect(signedUsd(750_000)).toBe('+$0.00075');
  });

  it('价目表的单价用同一条格式：$0.075 不会被舍成 $0.08', () => {
    expect(perMillion(75_000_000)).toBe('$0.075');
    expect(perMillion(15_000_000_000)).toBe('$15.00');
    expect(perMillion(400_000)).toBe('$0.0004');
    expect(perMillion(0)).toBe('$0');
  });
});

/**
 * 请求列表里 Token 费与 Gas 费给的是账本原值：这两列相加就该等于总消费，折算成美元
 * （750,000 → $0.0008）会让读的人拿两列相加对不上总额。
 */
describe('nusd：整数纳美元（只用在请求列表的两个构成列）', () => {
  it('不舍位、不折算，只加千分位与单位', () => {
    expect(nusd(750_000)).toBe('750,000 nUSD');
    expect(nusd(2_000)).toBe('2,000 nUSD');
    expect(nusd(6_500_000)).toBe('6,500,000 nUSD');
    expect(nusd(1)).toBe('1 nUSD');
    expect(nusd(0)).toBe('0 nUSD');
  });

  it('缺值仍是破折号；非整数不做二次舍入以外的动作', () => {
    expect(nusd(null)).toBe('—');
    expect(nusd(undefined)).toBe('—');
    expect(nusd(999.6)).toBe('1,000 nUSD');
  });

  it('合计仍走 usd()：同一个数在总消费那一列是美元', () => {
    expect(usd(752_000)).toBe('$0.000752');
    expect(nusd(750_000)).toBe('750,000 nUSD');
  });
});

/**
 * 速度两个口径的分工：逐行只给「扣掉首字」的那个。
 *
 * 首字是等待、出字才是速度；两者在明细里已经分列展示，速度若再把等待算进分母，
 * 同一段时间就被说了第三遍，短回答还会被压成个位数。
 */
describe('decodeTps：逐行的出字速度', () => {
  it('扣掉首字：200 token / (3.00 s − 200 ms)', () => {
    expect(decodeTps(200, 3000, 200)).toBeCloseTo(71.43, 2);
  });

  it('非流式没有首字可扣，给不出这个口径', () => {
    expect(decodeTps(200, 3000, null)).toBeNull();
  });

  it('生成时间不足 200 ms 时不给读数：抖动与收尾开销会主导结果', () => {
    expect(decodeTps(20, 250, 200)).toBeNull();
    expect(decodeTps(20, 400, 200)).toBeCloseTo(100, 6);
  });

  it('没有输出就没有速度：音频行、失败行、0 token 的流', () => {
    expect(decodeTps(0, 3000, 200)).toBeNull();
  });
});

describe('tps：读数形态', () => {
  it('一位小数起步，两位数以上取整；单位随数字一起给', () => {
    expect(tps(71.43)).toBe('71 tok/s');
    expect(tps(7.14)).toBe('7.1 tok/s');
    expect(tps(0.5)).toBe('0.5 tok/s');
  });

  it('没有样本是破折号，不是 0 tok/s', () => {
    expect(tps(null)).toBe('—');
    expect(tps(undefined)).toBe('—');
  });
});
