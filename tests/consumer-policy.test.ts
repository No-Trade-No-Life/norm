import { describe, expect, it } from 'vitest';

import {
  budgetUsedRatio,
  consumerSelfStatus,
  consumerStatus,
  formatPercentInput,
  formatUsdInput,
  fromDateTimeLocal,
  parseModelList,
  parsePercentInput,
  parseUsdInput,
  toDateTimeLocal,
  toggleModel,
} from '../web/src/lib/consumer-policy';

/**
 * 策略输入的换算：美元文本 ↔ 纳美元整数、百分比 ↔ 基点。
 *
 * 这里没有一条断言是「大概相等」。金额是账本字段，`19.99 * 1e9` 已经是 19990000000.000004，
 * 落到整数上就少一个纳美元——之后「已用 + 剩余 = 上限」不再成立，而用户只看见两个对不上的数。
 * 所以每个用例都对着**精确整数**：字面量写出来，不是 `toBeCloseTo`。
 */

describe('parseUsdInput：美元文本 → 纳美元整数', () => {
  it('整数与小数都精确落到纳美元', () => {
    expect(parseUsdInput('1')).toEqual({ ok: true, nanos: 1_000_000_000 });
    expect(parseUsdInput('1.5')).toEqual({ ok: true, nanos: 1_500_000_000 });
    expect(parseUsdInput('19.99')).toEqual({ ok: true, nanos: 19_990_000_000 });
    expect(parseUsdInput('0.1')).toEqual({ ok: true, nanos: 100_000_000 });
    expect(parseUsdInput('0.07')).toEqual({ ok: true, nanos: 70_000_000 });
    expect(parseUsdInput('1234567.891')).toEqual({ ok: true, nanos: 1_234_567_891_000_000 });
  });

  it('最细的一位是纳美元：0.000000001 就是 1', () => {
    expect(parseUsdInput('0.000000001')).toEqual({ ok: true, nanos: 1 });
    expect(parseUsdInput('.5')).toEqual({ ok: true, nanos: 500_000_000 });
  });

  it('留空或只有小数点 = 无上限', () => {
    expect(parseUsdInput('')).toEqual({ ok: true, nanos: null });
    expect(parseUsdInput('   ')).toEqual({ ok: true, nanos: null });
    expect(parseUsdInput('.')).toEqual({ ok: true, nanos: null });
  });

  it('人会贴进来的形状：货币符号、千位分隔符、多余空格', () => {
    expect(parseUsdInput('$ 1,234.50')).toEqual({ ok: true, nanos: 1_234_500_000_000 });
    expect(parseUsdInput(' 12.25 ')).toEqual({ ok: true, nanos: 12_250_000_000 });
  });

  it('不是金额就报 invalid，不猜', () => {
    expect(parseUsdInput('abc')).toEqual({ ok: false, reason: 'invalid' });
    expect(parseUsdInput('1.2.3')).toEqual({ ok: false, reason: 'invalid' });
    expect(parseUsdInput('-5')).toEqual({ ok: false, reason: 'invalid' });
    expect(parseUsdInput('1e3')).toEqual({ ok: false, reason: 'invalid' });
  });

  it('超过 9 位小数直接拒绝：四舍五入等于替用户改数', () => {
    expect(parseUsdInput('0.0000000001')).toEqual({ ok: false, reason: 'too_precise' });
    // 末尾多余的零不算精度：它就是同一个金额。
    expect(parseUsdInput('1.500000000000')).toEqual({ ok: true, nanos: 1_500_000_000 });
  });

  it('超出安全整数范围的金额拒绝，而不是悄悄变成浮点', () => {
    expect(parseUsdInput('99999999999999999999')).toEqual({ ok: false, reason: 'too_large' });
  });
});

describe('formatUsdInput：纳美元整数 → 输入框里的文本', () => {
  it('精确还原，不带浮点尾巴', () => {
    expect(formatUsdInput(1_500_000_000)).toBe('1.5');
    expect(formatUsdInput(19_990_000_000)).toBe('19.99');
    expect(formatUsdInput(1_234_567_891_000_000)).toBe('1234567.891');
    expect(formatUsdInput(1)).toBe('0.000000001');
    expect(formatUsdInput(0)).toBe('0');
    expect(formatUsdInput(null)).toBe('');
  });

  it('与 parseUsdInput 互为逆运算（十进制文本 ↔ 纳美元整数）', () => {
    for (const text of ['0', '1', '1.5', '19.99', '0.000000001', '1234567.891', '0.1', '0.07']) {
      const parsed = parseUsdInput(text);
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) continue;
      expect(parseUsdInput(formatUsdInput(parsed.nanos))).toEqual(parsed);
    }
  });

  it('浮点乘法会漂的形状，这里不漂', () => {
    // 1.005 与 8.11 乘 1e9 在 IEEE754 里都落在整数下方，取整就白拿人一个纳美元。
    expect(1.005 * 1_000_000_000).toBe(1_004_999_999.9999999);
    expect(Math.trunc(1.005 * 1_000_000_000)).toBe(1_004_999_999);
    expect(parseUsdInput('1.005')).toEqual({ ok: true, nanos: 1_005_000_000 });
    expect(Math.trunc(8.11 * 1_000_000_000)).toBe(8_109_999_999);
    expect(parseUsdInput('8.11')).toEqual({ ok: true, nanos: 8_110_000_000 });
  });
});

describe('parsePercentInput：百分比 → 基点', () => {
  it('整数百分比就是百分比 × 100', () => {
    expect(parsePercentInput('80')).toEqual({ ok: true, bps: 8000 });
    expect(parsePercentInput('100')).toEqual({ ok: true, bps: 10_000 });
    expect(parsePercentInput('1')).toEqual({ ok: true, bps: 100 });
  });

  it('两位小数刚好落在基点精度上', () => {
    expect(parsePercentInput('33.33')).toEqual({ ok: true, bps: 3333 });
    expect(parsePercentInput('80.5')).toEqual({ ok: true, bps: 8050 });
    expect(parsePercentInput('99.99%')).toEqual({ ok: true, bps: 9999 });
  });

  it('留空 = 继承主账户 BUY LIMIT', () => {
    expect(parsePercentInput('')).toEqual({ ok: true, bps: null });
    expect(parsePercentInput('  ')).toEqual({ ok: true, bps: null });
  });

  it('范围钉在 1%–100%：0 会被读成「不限」，比 1% 更不诚实', () => {
    expect(parsePercentInput('0.5')).toEqual({ ok: false, reason: 'out_of_range' });
    expect(parsePercentInput('0')).toEqual({ ok: false, reason: 'out_of_range' });
    expect(parsePercentInput('100.01')).toEqual({ ok: false, reason: 'out_of_range' });
    expect(parsePercentInput('101')).toEqual({ ok: false, reason: 'out_of_range' });
  });

  it('超过两位小数拒绝', () => {
    expect(parsePercentInput('80.123')).toEqual({ ok: false, reason: 'too_precise' });
  });

  it('不是数就报 invalid', () => {
    expect(parsePercentInput('abc')).toEqual({ ok: false, reason: 'invalid' });
  });
});

describe('formatPercentInput：基点 → 百分比文本', () => {
  it('与 parsePercentInput 互为逆运算', () => {
    expect(formatPercentInput(8000)).toBe('80');
    expect(formatPercentInput(3333)).toBe('33.33');
    expect(formatPercentInput(10_000)).toBe('100');
    expect(formatPercentInput(100)).toBe('1');
    expect(formatPercentInput(null)).toBe('');
    for (const bps of [100, 8050, 3333, 9999, 10_000]) {
      expect(parsePercentInput(formatPercentInput(bps))).toEqual({ ok: true, bps });
    }
  });
});

describe('consumerStatus：谁先拦住这次调用', () => {
  const base = { enabled: true, expires_at: null, budget_nanos: null, spent_nanos: 0 };

  it('都放开时是 active', () => {
    expect(consumerStatus(base, 1000)).toBe('active');
  });

  it('停用先于过期与预算', () => {
    expect(consumerStatus({ ...base, enabled: false, expires_at: 10, budget_nanos: 1, spent_nanos: 5 }, 100)).toBe('disabled');
  });

  it('过期先于预算耗尽', () => {
    expect(consumerStatus({ ...base, expires_at: 100, budget_nanos: 1, spent_nanos: 5 }, 100)).toBe('expired');
  });

  it('到了上限就是耗尽，没到就不是', () => {
    expect(consumerStatus({ ...base, expires_at: 1000, budget_nanos: 100, spent_nanos: 100 }, 500)).toBe('exhausted');
    expect(consumerStatus({ ...base, expires_at: 1000, budget_nanos: 100, spent_nanos: 99 }, 500)).toBe('active');
  });

  it('自查结果用服务端算好的两个标志', () => {
    expect(consumerSelfStatus({ enabled: true, expired: false, budget_exhausted: false })).toBe('active');
    expect(consumerSelfStatus({ enabled: false, expired: false, budget_exhausted: false })).toBe('disabled');
    expect(consumerSelfStatus({ enabled: true, expired: true, budget_exhausted: false })).toBe('expired');
    expect(consumerSelfStatus({ enabled: true, expired: false, budget_exhausted: true })).toBe('exhausted');
  });
});

describe('budgetUsedRatio：进度条的比例', () => {
  it('无上限没有进度可画', () => {
    expect(budgetUsedRatio(100, null)).toBeNull();
  });

  it('比例夹在 0..1，超支画满', () => {
    expect(budgetUsedRatio(0, 1000)).toBe(0);
    expect(budgetUsedRatio(250, 1000)).toBe(0.25);
    expect(budgetUsedRatio(1000, 1000)).toBe(1);
    expect(budgetUsedRatio(1500, 1000)).toBe(1);
    expect(budgetUsedRatio(10, 0)).toBe(1);
  });
});

describe('白名单输入', () => {
  it('逗号与换行都算分隔符，去重且去空白', () => {
    expect(parseModelList('gpt-4o, claude-3\ndeepseek-chat')).toEqual(['gpt-4o', 'claude-3', 'deepseek-chat']);
    expect(parseModelList('a, a,  b ,, c\n\n')).toEqual(['a', 'b', 'c']);
    expect(parseModelList('   ')).toEqual([]);
  });

  it('型号名里的空格保留：那是名字的一部分', () => {
    expect(parseModelList('vendor model-x')).toEqual(['vendor model-x']);
  });

  it('加入是幂等的，移除不存在的型号不会出错', () => {
    expect(toggleModel(['a'], 'a', true)).toEqual(['a']);
    expect(toggleModel(['a'], 'b', true)).toEqual(['a', 'b']);
    expect(toggleModel(['a', 'b'], 'a', false)).toEqual(['b']);
    expect(toggleModel(['a'], 'c', false)).toEqual(['a']);
    expect(toggleModel(['a'], '  ', true)).toEqual(['a']);
  });
});

describe('有效期的本地时间换算', () => {
  it('秒 ↔ datetime-local 往返一致（精确到分钟）', () => {
    const seconds = Math.floor(new Date(2027, 0, 2, 3, 4, 0, 0).getTime() / 1000);
    expect(toDateTimeLocal(seconds)).toBe('2027-01-02T03:04');
    expect(fromDateTimeLocal('2027-01-02T03:04')).toBe(seconds);
  });

  it('空串 = 永不过期，乱填也退回 null 而不是 NaN', () => {
    expect(toDateTimeLocal(null)).toBe('');
    expect(fromDateTimeLocal('')).toBeNull();
    expect(fromDateTimeLocal('not-a-date')).toBeNull();
  });
});
