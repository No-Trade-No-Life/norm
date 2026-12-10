import { describe, expect, it } from 'vitest';

import { compactNumber, nusd, perMillion, requestTps, signedUsd, tokenExact, tokens, tps, usd } from '../web/src/lib/format';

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
 * 逐行速度就是端到端：输出 token ÷ 总耗时。
 *
 * 不扣首字：等首字的时间也是用户等掉的时间。扣掉之后剩下的只是「首字之后的出字速度」，
 * 那个数取决于上游什么时候攒批下发——一帧塞进几百 token 就会读出上千 tok/s 的假数字。
 */
describe('requestTps：逐行的端到端速度', () => {
  it('200 token / 3.00 s，含等首字的时间', () => {
    expect(requestTps(200, 3000)).toBeCloseTo(66.67, 2);
  });

  it('非流式同样有读数：只要真的产出了字', () => {
    expect(requestTps(400, 2000)).toBeCloseTo(200, 6);
  });

  it('没有输出就没有速度：音频行、失败行、0 token 的流', () => {
    expect(requestTps(0, 3000)).toBeNull();
  });

  it('总耗时算不出正数时不读数', () => {
    expect(requestTps(20, 0)).toBeNull();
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

/**
 * Token 计数只给三位有效数字，按量级进位：旧口径只除以 1000，百万级会印成 `1235k`。
 * 精确值另走 `tokenExact()`——紧凑文本答量级，不答账本原值。
 */
describe('tokens / compactNumber：三位有效数字 + 按量级进位', () => {
  it('千以下原样，不折算', () => {
    expect(tokens(0)).toBe('0');
    expect(tokens(11)).toBe('11');
    expect(tokens(999)).toBe('999');
    expect(tokens(null)).toBe('—');
    expect(tokens(undefined)).toBe('—');
  });

  it('k 档按有效数字给位数：1.23k / 12.3k / 123k，整数尾零收掉', () => {
    expect(tokens(1_000)).toBe('1k');
    expect(tokens(1_234)).toBe('1.23k');
    expect(tokens(12_345)).toBe('12.3k');
    expect(tokens(123_456)).toBe('123k');
  });

  it('百万、十亿各进一档，不会出现 1235k', () => {
    expect(tokens(1_234_567)).toBe('1.23M');
    expect(tokens(12_345_678)).toBe('12.3M');
    expect(tokens(1_234_567_890)).toBe('1.23B');
    expect(compactNumber(2_500_000_000_000)).toBe('2.5T');
  });

  it('舍入顶到 1000 时升档：999,950 是 1M，不是 1000k', () => {
    expect(tokens(999_499)).toBe('999k');
    expect(tokens(999_950)).toBe('1M');
    expect(tokens(999_950_000)).toBe('1B');
    expect(tokens(999.6)).toBe('1k');
  });

  it('负数保留符号；非有限值归零给轴用', () => {
    expect(compactNumber(-1_234)).toBe('-1.23k');
    expect(compactNumber(Number.POSITIVE_INFINITY)).toBe('0');
    expect(compactNumber(Number.NaN)).toBe('0');
  });
});

describe('tokenExact：账本原值，不折算、不舍位', () => {
  it('整数加千分位', () => {
    expect(tokenExact(1_234_567)).toBe('1,234,567');
    expect(tokenExact(0)).toBe('0');
    expect(tokenExact(null)).toBe('—');
    expect(tokenExact(undefined)).toBe('—');
  });

  it('与紧凑计数是同一数目的两种读法', () => {
    expect(tokens(1_234_567)).toBe('1.23M');
    expect(tokenExact(1_234_567)).toBe('1,234,567');
  });
});
