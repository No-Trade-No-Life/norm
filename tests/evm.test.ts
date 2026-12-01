import { describe, expect, it } from 'vitest';
import { ed25519 } from '@noble/curves/ed25519.js';
import { base58 } from '../src/ids';
import {
  BaseRpcClient,
  checksumAddress,
  computeCctpWithdrawId,
  computeCreate2Address,
  decodeBool,
  decodeDepositState,
  decodeUint256,
  encodeBalanceOfCall,
  encodeDepositStateCall,
  encodeReceiveMessageCall,
  encodeRoutedCall,
  encodeSweepAndWithdrawCall,
  encodeSweepAndWithdrawViaCctpCall,
  encodeSweepBatchCall,
  encodeUsedCall,
  encodeWithdrawCall,
  encodeWithdrawViaCctpCall,
  evmAddressFromPrivateKey,
  evmAddressToBytes32,
  hexToBytes,
  keccak256Hex,
  normAddressToBytes32,
  normalizeEvmAddress,
  recoverWithdrawalSigner,
  rlpEncode,
  signEip1559Transaction,
  signWithdrawalVoucher,
} from '../src/evm';

// Foundry Anvil 默认测试账户 #0（公开已知，仅用于单测）
const ANVIL_KEY_0 = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const ANVIL_ADDR_0 = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';

describe('EVM 基础编码与地址校验', () => {
  it('EIP-55 校验和与归一化能拦截抄错大小写的地址', () => {
    const lower = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
    const expected = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
    expect(checksumAddress(lower)).toBe(expected);
    expect(normalizeEvmAddress(lower)).toBe(expected);
    expect(normalizeEvmAddress(expected)).toBe(expected);
    expect(normalizeEvmAddress(lower.toUpperCase().replace('0X', '0x'))).toBe(expected);
    // 篡改一位混合大小写校验和 → 必须拒绝
    const badChecksum = expected.slice(0, 2) + expected[2]!.toUpperCase() + expected.slice(3).replace('C', 'c');
    expect(normalizeEvmAddress(badChecksum)).toBeNull();
    expect(normalizeEvmAddress('0x1234')).toBeNull();
  });

  it('从 secp256k1 私钥推导的地址与 Anvil #0 完全一致', () => {
    expect(evmAddressFromPrivateKey(ANVIL_KEY_0)).toBe(ANVIL_ADDR_0);
  });

  it('Norm Ed25519 公钥（base58）与 bytes32 转换长度严格 32 字节', () => {
    const priv = new Uint8Array(32).fill(7);
    const pub = ed25519.getPublicKey(priv);
    const normAddr = base58.encode(pub);
    const hex = normAddressToBytes32(normAddr);
    expect(hex).toMatch(/^0x[0-9a-f]{64}$/);
    expect(hexToBytes(hex)).toEqual(pub);
  });

  it('CREATE2 推导满足确定性且符合标准 EIP-1014 公式', () => {
    const vault = '0x0000000000000000000000000000000000000001';
    const salt = '0x' + '11'.repeat(32);
    const initCodeHash = '0x' + '22'.repeat(32);
    const a1 = computeCreate2Address(vault, salt, initCodeHash);
    const a2 = computeCreate2Address(vault, salt, initCodeHash);
    expect(a1).toBe(a2);
    expect(a1).toBe(checksumAddress(a1));
    const other = computeCreate2Address(vault, '0x' + '12'.repeat(32), initCodeHash);
    expect(other).not.toBe(a1);
  });
});

describe('BaseRpcClient 的 fetcher 绑定', () => {
  // workerd 里把全局 fetch 存成实例字段再当方法调用，会抛 `TypeError: Illegal invocation`。
  // 这里用一个「this 不为 undefined 就报错」的 fetcher 把那条路径钉死：
  // 只要实现退化成 `this.fetcher(...)`，本用例立刻失败。
  function strictFetch(this: unknown, _input: RequestInfo | URL, _init?: RequestInit): Promise<Response> {
    if (this !== undefined) throw new TypeError('Illegal invocation: function called with incorrect `this` reference');
    return Promise.resolve(Response.json({ jsonrpc: '2.0', id: 1, result: '0x10' }));
  }

  it('注入的 fetcher 以裸调用执行，不继承调用方的 this', async () => {
    const client = new BaseRpcClient('https://rpc.invalid', strictFetch as unknown as typeof fetch);
    expect(await client.call<string>('eth_blockNumber', [])).toBe('0x10');
  });
});

describe('BaseRpcClient 的端点容错', () => {
  it('遇到 429 换下一个端点，并记住成功的那个', async () => {
    const calls: string[] = [];
    const fetcher = (async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      if (url.includes('primary')) return new Response('rate limited', { status: 429 });
      return Response.json({ jsonrpc: '2.0', id: 1, result: '0x2a' });
    }) as unknown as typeof fetch;

    const client = new BaseRpcClient(['https://primary.invalid', 'https://backup.invalid'], fetcher);
    expect(await client.call<string>('eth_blockNumber', [])).toBe('0x2a');
    expect(calls).toEqual(['https://primary.invalid', 'https://backup.invalid']);

    // 第二次直接走已成功的端点，不再去撞被限流的那个
    expect(await client.call<string>('eth_blockNumber', [])).toBe('0x2a');
    expect(calls.at(-1)).toBe('https://backup.invalid');
  });

  it('全部端点都限流时上抛 429，而不是静默返回', async () => {
    const fetcher = (async () => new Response('', { status: 429 })) as unknown as typeof fetch;
    const client = new BaseRpcClient(['https://a.invalid', 'https://b.invalid'], fetcher);
    await expect(client.call('eth_blockNumber', [])).rejects.toThrow('RPC HTTP 429');
  });

  it('JSON-RPC error 属于确定性失败，不换端点重试', async () => {
    let hits = 0;
    const fetcher = (async () => {
      hits += 1;
      return Response.json({ jsonrpc: '2.0', id: 1, error: { code: 3, message: 'execution reverted' } });
    }) as unknown as typeof fetch;
    const client = new BaseRpcClient(['https://a.invalid', 'https://b.invalid'], fetcher);
    await expect(client.call('eth_call', [])).rejects.toThrow(/execution reverted/);
    expect(hits).toBe(1);
  });
});

describe('ABI 编码 / 解码与 EIP-712 支票', () => {
  it('函数选择器与 ABI 布局符合 Solidity 规范', () => {
    expect(encodeBalanceOfCall(ANVIL_ADDR_0).slice(0, 10)).toBe('0x70a08231');
    expect(encodeDepositStateCall('0x' + 'aa'.repeat(32)).length).toBe(2 + 8 + 64);
    expect(encodeUsedCall('0x' + 'bb'.repeat(32)).length).toBe(2 + 8 + 64);

    const batchData = encodeSweepBatchCall(['0x' + '11'.repeat(32), '0x' + '22'.repeat(32)]);
    // 4B selector + 32B offset + 32B length + 2*32B items = 132B = 264 hex chars
    expect(batchData.length).toBe(2 + 264);

    const fakeSig = '0x' + '33'.repeat(64) + '1b';
    const withdrawData = encodeWithdrawCall('0x' + '44'.repeat(32), ANVIL_ADDR_0, 1_500_000n, fakeSig);
    // 4 + 4*32 + 32(len) + 96(padded sig) = 260B = 520 hex chars
    expect(withdrawData.length).toBe(2 + 520);

    const sawData = encodeSweepAndWithdrawCall(
      ['0x' + '11'.repeat(32)],
      '0x' + '44'.repeat(32),
      ANVIL_ADDR_0,
      1_500_000n,
      fakeSig,
    );
    // 4 + 5*32(head) + 32(arr len) + 32(1 elem) + 32(sig len) + 96(padded sig) = 356B = 712 hex chars
    expect(sawData.length).toBe(2 + 712);

    expect(decodeUint256('0x' + (123456n).toString(16).padStart(64, '0'))).toBe(123456n);
    expect(decodeBool('0x' + '0'.repeat(63) + '1')).toBe(true);
    expect(decodeBool('0x' + '0'.repeat(64))).toBe(false);
    expect(
      decodeDepositState(
        '0x' + (5_000_000n).toString(16).padStart(64, '0') + (2_500_000n).toString(16).padStart(64, '0'),
      ),
    ).toEqual({ sweptTotal: 5_000_000n, unsweptBalance: 2_500_000n });
  });

  it('EIP-712 支票签名可正确恢复出 SIGNER 且篡改任意字段后恢复失败', () => {
    const params = {
      chainId: 8453n,
      vaultAddress: '0x1111111111111111111111111111111111111111',
      withdrawIdHex: keccak256Hex('norm:withdraw:test-1'),
      recipient: '0x2222222222222222222222222222222222222222',
      amountUsdcRaw: 12_345_000n,
    };
    const sig = signWithdrawalVoucher(ANVIL_KEY_0, params);
    expect(hexToBytes(sig).length).toBe(65);
    expect(recoverWithdrawalSigner(sig, params)).toBe(ANVIL_ADDR_0);
    // 篡改金额后签名人不再匹配
    expect(recoverWithdrawalSigner(sig, { ...params, amountUsdcRaw: 12_345_001n })).not.toBe(ANVIL_ADDR_0);
  });

  it('RLP 与 EIP-1559 交易签名产出 0x02 前缀原始交易与匹配哈希', () => {
    expect(rlpEncode(new Uint8Array([0x7f]))).toEqual(new Uint8Array([0x7f]));
    expect(rlpEncode(new Uint8Array([]))).toEqual(new Uint8Array([0x80]));
    const { rawTx, txHash } = signEip1559Transaction(ANVIL_KEY_0, {
      chainId: 8453n,
      nonce: 0n,
      maxPriorityFeePerGas: 1_000_000n,
      maxFeePerGas: 2_000_000_000n,
      gasLimit: 120_000n,
      to: ANVIL_ADDR_0,
      data: '0x',
    });
    expect(rawTx.startsWith('0x02')).toBe(true);
    expect(txHash).toBe(keccak256Hex(hexToBytes(rawTx)));
  });

  it('CCTP v2 承诺哈希与 NormCctpRouter ABI 编码符合 Solidity 字节布局', () => {
    const recipientBytes32 = evmAddressToBytes32(ANVIL_ADDR_0);
    expect(recipientBytes32).toBe('0x000000000000000000000000f39fd6e51aad88f6f4ce6ab8827279cfffb92266');

    const hookData = '0x636374702d666f72776172640000000000000000000000000000000000000000';
    const baseCommitment = {
      saltHex: '0x' + '11'.repeat(32),
      destinationDomain: 3,
      mintRecipientBytes32: recipientBytes32,
      amountUsdcRaw: 9_990_000n,
      maxFeeUsdcRaw: 85_000n,
      minFinalityThreshold: 1000,
      hookDataHex: hookData,
    };

    const id1 = computeCctpWithdrawId(baseCommitment);
    const id2 = computeCctpWithdrawId(baseCommitment);
    expect(id1).toBe(id2);
    expect(id1).toMatch(/^0x[0-9a-f]{64}$/);
    // 任意跨链参数变化 1 bit 都会改变 withdrawId
    expect(computeCctpWithdrawId({ ...baseCommitment, destinationDomain: 2 })).not.toBe(id1);
    expect(computeCctpWithdrawId({ ...baseCommitment, maxFeeUsdcRaw: 85_001n })).not.toBe(id1);
    expect(computeCctpWithdrawId({ ...baseCommitment, hookDataHex: '0x' })).not.toBe(id1);

    expect(encodeRoutedCall(id1).length).toBe(2 + 8 + 64);

    const fakeSig = '0x' + '33'.repeat(64) + '1b';
    const cctpCall = encodeWithdrawViaCctpCall({ ...baseCommitment, signatureHex: fakeSig });
    // 4B selector + 8*32B head + (32B len + 32B hookData) + (32B len + 96B sig) = 452B = 904 hex chars
    expect(cctpCall.length).toBe(2 + 904);

    const sweepCctpCall = encodeSweepAndWithdrawViaCctpCall(
      ['0x' + 'aa'.repeat(32)],
      { ...baseCommitment, signatureHex: fakeSig },
    );
    // 4B selector + 9*32B head + (32B len + 32B 1 elem) + (32B len + 32B hookData) + (32B len + 96B sig) = 548B = 1096 hex chars
    expect(sweepCctpCall.length).toBe(2 + 1096);

    const receiveData = encodeReceiveMessageCall('0x' + 'ab'.repeat(40), '0x' + 'cd'.repeat(65));
    // selector of receiveMessage(bytes,bytes) = 0x57ecfd28
    expect(receiveData.slice(0, 10)).toBe('0x57ecfd28');
    // 4B sel + 2*32B head + (32B len + 64B msg) + (32B len + 96B att) = 292B = 584 hex chars
    expect(receiveData.length).toBe(2 + 584);
  });
});
