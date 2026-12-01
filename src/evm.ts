/**
 * 极简 EVM（Base）密码学、ABI 编解码、EIP-712 支票与 EIP-1559 交易签名实现。
 *
 * 直接复用仓库已有的 `@noble/curves/secp256k1` 与 `@noble/hashes/sha3`，不引入百 KB 级
 * Web3 SDK：Norm 只和自己的 `NormVault`（几个固定签名函数）与 ERC-20 `balanceOf` 对话，
 * 自己写清每一处字节布局既控制 Worker 包体与 CPU，也能与 Solidity 合约做逐字节交叉验证。
 */
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { base58 } from './ids';

const encoder = new TextEncoder();

export function bytesToHex(bytes: Uint8Array, prefix = true): string {
  let out = prefix ? '0x' : '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i]!.toString(16).padStart(2, '0');
  }
  return out;
}

export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.startsWith('0x') || hex.startsWith('0X') ? hex.slice(2) : hex;
  if (clean.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(clean)) {
    throw new Error(`非法十六进制字符串：${hex.slice(0, 18)}`);
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function concatBytes(...parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

export function keccak256Bytes(data: Uint8Array): Uint8Array {
  return keccak_256(data);
}

export function keccak256Hex(data: Uint8Array | string): string {
  const bytes = typeof data === 'string' ? encoder.encode(data) : data;
  return bytesToHex(keccak_256(bytes));
}

export function isValidEvmAddress(value: string): boolean {
  return /^0x[0-9a-fA-F]{40}$/.test(value);
}

export function isValidBytes32(value: string): boolean {
  return /^0x[0-9a-fA-F]{64}$/.test(value);
}

/** EIP-55 校验和地址格式。 */
export function checksumAddress(address: string): string {
  if (!isValidEvmAddress(address)) throw new Error(`非法 EVM 地址：${address}`);
  const lower = address.slice(2).toLowerCase();
  const hash = bytesToHex(keccak_256(encoder.encode(lower)), false);
  let out = '0x';
  for (let i = 0; i < 40; i += 1) {
    const ch = lower[i]!;
    out += Number.parseInt(hash[i]!, 16) >= 8 ? ch.toUpperCase() : ch;
  }
  return out;
}

/**
 * 校验并归一化 EVM 地址：全小写或全大写直接按 EIP-55 格式化；
 * 混合大小写时严格校验 EIP-55 校验和，防止用户抄错一位把钱提进黑洞。
 */
export function normalizeEvmAddress(raw: string): string | null {
  const trimmed = raw.trim();
  if (!isValidEvmAddress(trimmed)) return null;
  const body = trimmed.slice(2);
  const checksummed = checksumAddress(trimmed);
  if (body !== body.toLowerCase() && body !== body.toUpperCase() && trimmed !== checksummed) {
    return null;
  }
  return checksummed;
}

/** 从 32 字节 secp256k1 私钥推导 EIP-55 EVM 地址。 */
export function evmAddressFromPrivateKey(privateKeyHex: string): string {
  const priv = hexToBytes(privateKeyHex.trim());
  if (priv.length !== 32) throw new Error('EVM 私钥必须是 32 字节');
  const uncompressed = secp256k1.getPublicKey(priv, false);
  // 去掉 0x04 前缀，对 64 字节公钥做 keccak256，取后 20 字节
  const hash = keccak_256(uncompressed.subarray(1));
  return checksumAddress(bytesToHex(hash.subarray(12)));
}

/** 把 Norm 地址（base58 编码的 32 字节 Ed25519 公钥）转为 Solidity bytes32 十六进制。 */
export function normAddressToBytes32(normAddress: string): string {
  const bytes = base58.decode(normAddress);
  if (bytes.length !== 32) {
    throw new Error(`非法 Norm 公钥长度：${bytes.length}`);
  }
  return bytesToHex(bytes);
}

/** 把 20 字节 EVM 地址左补 12 字节零，转为 CCTP v2 / Solidity 的 bytes32 十六进制。 */
export function evmAddressToBytes32(address: string): string {
  return bytesToHex(padAddress(address));
}

/**
 * CREATE2 确定性推导专属充值地址，与 `NormVault.depositAddress(bytes32)` 逐字节一致：
 *   keccak256(0xff || vault(20) || salt(32) || sweeperInitCodeHash(32))[12..32]
 */
export function computeCreate2Address(
  vaultAddress: string,
  normPubkeyBytes32: string,
  sweeperInitCodeHash: string,
): string {
  if (!isValidEvmAddress(vaultAddress)) throw new Error('非法 vaultAddress');
  if (!isValidBytes32(normPubkeyBytes32)) throw new Error('非法 normPubkeyBytes32');
  if (!isValidBytes32(sweeperInitCodeHash)) throw new Error('非法 sweeperInitCodeHash');
  const payload = concatBytes(
    new Uint8Array([0xff]),
    hexToBytes(vaultAddress),
    hexToBytes(normPubkeyBytes32),
    hexToBytes(sweeperInitCodeHash),
  );
  return checksumAddress(bytesToHex(keccak_256(payload).subarray(12)));
}

// ---------------------------------------------------------------------------
// ABI 编码 / 解码（仅覆盖 NormVault 与 ERC-20 所需的极简子集）
// ---------------------------------------------------------------------------

function padUint256(value: bigint): Uint8Array {
  if (value < 0n || value >= 1n << 256n) throw new Error(`uint256 越界：${value}`);
  return hexToBytes(value.toString(16).padStart(64, '0'));
}

function padAddress(address: string): Uint8Array {
  if (!isValidEvmAddress(address)) throw new Error(`非法地址：${address}`);
  const out = new Uint8Array(32);
  out.set(hexToBytes(address), 12);
  return out;
}

function padBytes32(hex: string): Uint8Array {
  if (!isValidBytes32(hex)) throw new Error(`非法 bytes32：${hex}`);
  return hexToBytes(hex);
}

function selectorOf(signature: string): Uint8Array {
  return keccak_256(encoder.encode(signature)).subarray(0, 4);
}

const SEL_BALANCE_OF = selectorOf('balanceOf(address)');
const SEL_DEPOSIT_STATE = selectorOf('depositState(bytes32)');
const SEL_USED = selectorOf('used(bytes32)');
const SEL_ROUTED = selectorOf('routed(bytes32)');
const SEL_SWEEP_BATCH = selectorOf('sweepBatch(bytes32[])');
const SEL_WITHDRAW = selectorOf('withdraw(bytes32,address,uint256,bytes)');
const SEL_SWEEP_AND_WITHDRAW = selectorOf('sweepAndWithdraw(bytes32[],bytes32,address,uint256,bytes)');
const SEL_WITHDRAW_VIA_CCTP = selectorOf(
  'withdrawViaCctp(bytes32,uint32,bytes32,uint256,uint256,uint32,bytes,bytes)',
);
const SEL_SWEEP_AND_WITHDRAW_VIA_CCTP = selectorOf(
  'sweepAndWithdrawViaCctp(bytes32[],bytes32,uint32,bytes32,uint256,uint256,uint32,bytes,bytes)',
);
const SEL_RECEIVE_MESSAGE = selectorOf('receiveMessage(bytes,bytes)');
const CCTP_WITHDRAW_TAG = keccak_256(encoder.encode('NORM_CCTP_V2_WITHDRAW'));

function encodeDynamicBytes(data: Uint8Array): Uint8Array {
  const paddedLen = Math.ceil(data.length / 32) * 32;
  const padded = new Uint8Array(paddedLen);
  padded.set(data, 0);
  return concatBytes(padUint256(BigInt(data.length)), padded);
}

export type CctpWithdrawCommitment = {
  saltHex: string;
  destinationDomain: number;
  mintRecipientBytes32: string;
  amountUsdcRaw: bigint;
  maxFeeUsdcRaw: bigint;
  minFinalityThreshold: number;
  hookDataHex: string;
};

/**
 * 与 `NormCctpRouter.computeWithdrawId` 逐字节一致的跨链提现承诺哈希：
 *   keccak256(abi.encode(CCTP_WITHDRAW_TAG, salt, dstDomain, mintRecipient, amount, maxFee, minFinality, keccak256(hookData)))
 */
export function computeCctpWithdrawId(params: CctpWithdrawCommitment): string {
  const hookHash = keccak_256(hexToBytes(params.hookDataHex));
  const encoded = concatBytes(
    CCTP_WITHDRAW_TAG,
    padBytes32(params.saltHex),
    padUint256(BigInt(params.destinationDomain)),
    padBytes32(params.mintRecipientBytes32),
    padUint256(params.amountUsdcRaw),
    padUint256(params.maxFeeUsdcRaw),
    padUint256(BigInt(params.minFinalityThreshold)),
    hookHash,
  );
  return bytesToHex(keccak_256(encoded));
}

export function encodeBalanceOfCall(account: string): string {
  return bytesToHex(concatBytes(SEL_BALANCE_OF, padAddress(account)));
}

export function encodeDepositStateCall(normPubkeyBytes32: string): string {
  return bytesToHex(concatBytes(SEL_DEPOSIT_STATE, padBytes32(normPubkeyBytes32)));
}

export function encodeUsedCall(withdrawIdBytes32: string): string {
  return bytesToHex(concatBytes(SEL_USED, padBytes32(withdrawIdBytes32)));
}

export function encodeRoutedCall(withdrawIdBytes32: string): string {
  return bytesToHex(concatBytes(SEL_ROUTED, padBytes32(withdrawIdBytes32)));
}

export function encodeSweepBatchCall(normPubkeysBytes32: string[]): string {
  const parts: Uint8Array[] = [
    SEL_SWEEP_BATCH,
    padUint256(32n), // bytes32[] offset
    padUint256(BigInt(normPubkeysBytes32.length)),
  ];
  for (const key of normPubkeysBytes32) {
    parts.push(padBytes32(key));
  }
  return bytesToHex(concatBytes(...parts));
}

export function encodeWithdrawCall(
  withdrawIdBytes32: string,
  recipient: string,
  amountUsdcRaw: bigint,
  signatureHex: string,
): string {
  const sig = hexToBytes(signatureHex);
  if (sig.length !== 65) throw new Error(`支票签名长度必须是 65 字节，收到 ${sig.length}`);
  // 动态参数 bytes 放在第 4 槽之后，偏移 4 * 32 = 128 字节；65 字节补齐到 96 字节（3 个字）
  const paddedSig = new Uint8Array(96);
  paddedSig.set(sig, 0);
  return bytesToHex(
    concatBytes(
      SEL_WITHDRAW,
      padBytes32(withdrawIdBytes32),
      padAddress(recipient),
      padUint256(amountUsdcRaw),
      padUint256(128n),
      padUint256(65n),
      paddedSig,
    ),
  );
}

export function encodeSweepAndWithdrawCall(
  normPubkeysBytes32: string[],
  withdrawIdBytes32: string,
  recipient: string,
  amountUsdcRaw: bigint,
  signatureHex: string,
): string {
  const sig = hexToBytes(signatureHex);
  if (sig.length !== 65) throw new Error(`支票签名长度必须是 65 字节，收到 ${sig.length}`);
  const paddedSig = new Uint8Array(96);
  paddedSig.set(sig, 0);
  // 5 个头槽共 160 字节：
  //   slot 0: bytes32[] offset = 160
  //   slot 1: withdrawId (bytes32)
  //   slot 2: recipient (address)
  //   slot 3: amount (uint256)
  //   slot 4: bytes offset = 160 + 32 + normPubkeysBytes32.length * 32
  const sigOffset = BigInt(160 + 32 + normPubkeysBytes32.length * 32);
  const parts: Uint8Array[] = [
    SEL_SWEEP_AND_WITHDRAW,
    padUint256(160n),
    padBytes32(withdrawIdBytes32),
    padAddress(recipient),
    padUint256(amountUsdcRaw),
    padUint256(sigOffset),
    padUint256(BigInt(normPubkeysBytes32.length)),
  ];
  for (const key of normPubkeysBytes32) {
    parts.push(padBytes32(key));
  }
  parts.push(padUint256(65n), paddedSig);
  return bytesToHex(concatBytes(...parts));
}

export function encodeWithdrawViaCctpCall(
  params: CctpWithdrawCommitment & { signatureHex: string },
): string {
  const sig = hexToBytes(params.signatureHex);
  if (sig.length !== 65) throw new Error(`支票签名长度必须是 65 字节，收到 ${sig.length}`);
  const hookEncoded = encodeDynamicBytes(hexToBytes(params.hookDataHex));
  const sigEncoded = encodeDynamicBytes(sig);
  // 8 个头槽共 256 字节
  const hookOffset = 256n;
  const sigOffset = hookOffset + BigInt(hookEncoded.length);
  return bytesToHex(
    concatBytes(
      SEL_WITHDRAW_VIA_CCTP,
      padBytes32(params.saltHex),
      padUint256(BigInt(params.destinationDomain)),
      padBytes32(params.mintRecipientBytes32),
      padUint256(params.amountUsdcRaw),
      padUint256(params.maxFeeUsdcRaw),
      padUint256(BigInt(params.minFinalityThreshold)),
      padUint256(hookOffset),
      padUint256(sigOffset),
      hookEncoded,
      sigEncoded,
    ),
  );
}

export function encodeSweepAndWithdrawViaCctpCall(
  normPubkeysBytes32: string[],
  params: CctpWithdrawCommitment & { signatureHex: string },
): string {
  const sig = hexToBytes(params.signatureHex);
  if (sig.length !== 65) throw new Error(`支票签名长度必须是 65 字节，收到 ${sig.length}`);
  const hookEncoded = encodeDynamicBytes(hexToBytes(params.hookDataHex));
  const sigEncoded = encodeDynamicBytes(sig);
  // 9 个头槽共 288 字节
  const pubkeysOffset = 288n;
  const hookOffset = pubkeysOffset + BigInt(32 + normPubkeysBytes32.length * 32);
  const sigOffset = hookOffset + BigInt(hookEncoded.length);
  const parts: Uint8Array[] = [
    SEL_SWEEP_AND_WITHDRAW_VIA_CCTP,
    padUint256(pubkeysOffset),
    padBytes32(params.saltHex),
    padUint256(BigInt(params.destinationDomain)),
    padBytes32(params.mintRecipientBytes32),
    padUint256(params.amountUsdcRaw),
    padUint256(params.maxFeeUsdcRaw),
    padUint256(BigInt(params.minFinalityThreshold)),
    padUint256(hookOffset),
    padUint256(sigOffset),
    padUint256(BigInt(normPubkeysBytes32.length)),
  ];
  for (const key of normPubkeysBytes32) {
    parts.push(padBytes32(key));
  }
  parts.push(hookEncoded, sigEncoded);
  return bytesToHex(concatBytes(...parts));
}

/** 编码 Circle CCTP v2 `MessageTransmitterV2.receiveMessage(bytes message, bytes attestation)` 调用。 */
export function encodeReceiveMessageCall(messageHex: string, attestationHex: string): string {
  const messageEncoded = encodeDynamicBytes(hexToBytes(messageHex));
  const attestationEncoded = encodeDynamicBytes(hexToBytes(attestationHex));
  const msgOffset = 64n;
  const attOffset = msgOffset + BigInt(messageEncoded.length);
  return bytesToHex(
    concatBytes(
      SEL_RECEIVE_MESSAGE,
      padUint256(msgOffset),
      padUint256(attOffset),
      messageEncoded,
      attestationEncoded,
    ),
  );
}

export function decodeUint256(hex: string): bigint {
  const bytes = hexToBytes(hex);
  if (bytes.length < 32) throw new Error(`uint256 返回长度不足：${bytes.length}`);
  return BigInt(bytesToHex(bytes.subarray(0, 32)));
}

export function decodeBool(hex: string): boolean {
  return decodeUint256(hex) !== 0n;
}

export function decodeDepositState(hex: string): { sweptTotal: bigint; unsweptBalance: bigint } {
  const bytes = hexToBytes(hex);
  if (bytes.length < 64) throw new Error(`depositState 返回长度不足：${bytes.length}`);
  return {
    sweptTotal: BigInt(bytesToHex(bytes.subarray(0, 32))),
    unsweptBalance: BigInt(bytesToHex(bytes.subarray(32, 64))),
  };
}

// ---------------------------------------------------------------------------
// EIP-712 支票签名（与 NormVault.sol 逐字节一致）
// ---------------------------------------------------------------------------

const DOMAIN_TYPEHASH = keccak_256(
  encoder.encode('EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)'),
);
const NAME_HASH = keccak_256(encoder.encode('NormVault'));
const VERSION_HASH = keccak_256(encoder.encode('1'));
const WITHDRAW_TYPEHASH = keccak_256(
  encoder.encode('Withdraw(bytes32 withdrawId,address recipient,uint256 amount)'),
);

export function domainSeparator(chainId: bigint, vaultAddress: string): Uint8Array {
  return keccak_256(
    concatBytes(DOMAIN_TYPEHASH, NAME_HASH, VERSION_HASH, padUint256(chainId), padAddress(vaultAddress)),
  );
}

export function hashWithdrawalVoucher(params: {
  chainId: bigint;
  vaultAddress: string;
  withdrawIdHex: string;
  recipient: string;
  amountUsdcRaw: bigint;
}): Uint8Array {
  const structHash = keccak_256(
    concatBytes(
      WITHDRAW_TYPEHASH,
      padBytes32(params.withdrawIdHex),
      padAddress(params.recipient),
      padUint256(params.amountUsdcRaw),
    ),
  );
  const dom = domainSeparator(params.chainId, params.vaultAddress);
  return keccak_256(concatBytes(new Uint8Array([0x19, 0x01]), dom, structHash));
}

/** 签发 65 字节 EIP-712 支票（r || s || v，低 s，v 为 27 或 28）。 */
export function signWithdrawalVoucher(
  signerPrivateKeyHex: string,
  params: {
    chainId: bigint;
    vaultAddress: string;
    withdrawIdHex: string;
    recipient: string;
    amountUsdcRaw: bigint;
  },
): string {
  const priv = hexToBytes(signerPrivateKeyHex.trim());
  if (priv.length !== 32) throw new Error('WITHDRAW_SIGNER_KEY 必须是 32 字节十六进制');
  const digest = hashWithdrawalVoucher(params);
  // noble recovered 格式为 [recid(1), r(32), s(32)]，且 lowS 默认开启
  const recovered = secp256k1.sign(digest, priv, { prehash: false, format: 'recovered', lowS: true });
  const v = recovered[0]! + 27;
  const evmSig = new Uint8Array(65);
  evmSig.set(recovered.subarray(1, 65), 0);
  evmSig[64] = v;
  return bytesToHex(evmSig);
}

/** 复算支票签名人（单测与启动自检用）。 */
export function recoverWithdrawalSigner(
  signatureHex: string,
  params: {
    chainId: bigint;
    vaultAddress: string;
    withdrawIdHex: string;
    recipient: string;
    amountUsdcRaw: bigint;
  },
): string {
  const sig = hexToBytes(signatureHex);
  if (sig.length !== 65) throw new Error('支票签名长度必须是 65 字节');
  const v = sig[64]!;
  if (v !== 27 && v !== 28) throw new Error(`非法 v 值：${v}`);
  const nobleSig = new Uint8Array(65);
  nobleSig[0] = v - 27;
  nobleSig.set(sig.subarray(0, 64), 1);
  const digest = hashWithdrawalVoucher(params);
  const pubCompressed = secp256k1.recoverPublicKey(nobleSig, digest, { prehash: false });
  const uncompressed = secp256k1.Point.fromBytes(pubCompressed).toBytes(false);
  return checksumAddress(bytesToHex(keccak_256(uncompressed.subarray(1)).subarray(12)));
}

// ---------------------------------------------------------------------------
// RLP 与 EIP-1559（Type 2）交易签名
// ---------------------------------------------------------------------------

type RlpItem = Uint8Array | RlpItem[];

function bigintToMinimalBytes(value: bigint): Uint8Array {
  if (value < 0n) throw new Error(`RLP 整数不能为负：${value}`);
  if (value === 0n) return new Uint8Array(0);
  let hex = value.toString(16);
  if (hex.length % 2 !== 0) hex = `0${hex}`;
  return hexToBytes(hex);
}

function encodeLength(len: number, offset: number): Uint8Array {
  if (len < 56) return new Uint8Array([len + offset]);
  const lenBytes = bigintToMinimalBytes(BigInt(len));
  return concatBytes(new Uint8Array([offset + 55 + lenBytes.length]), lenBytes);
}

export function rlpEncode(item: RlpItem): Uint8Array {
  if (item instanceof Uint8Array) {
    if (item.length === 1 && item[0]! < 0x80) return item;
    return concatBytes(encodeLength(item.length, 0x80), item);
  }
  const encoded = concatBytes(...item.map((entry) => rlpEncode(entry)));
  return concatBytes(encodeLength(encoded.length, 0xc0), encoded);
}

export type Eip1559TxInput = {
  chainId: bigint;
  nonce: bigint;
  maxPriorityFeePerGas: bigint;
  maxFeePerGas: bigint;
  gasLimit: bigint;
  to: string;
  value?: bigint;
  data: string;
};

/** 构造并签名 EIP-1559 (0x02) 交易，返回原始交易十六进制与预计算的 txHash。 */
export function signEip1559Transaction(
  privateKeyHex: string,
  tx: Eip1559TxInput,
): { rawTx: string; txHash: string } {
  const priv = hexToBytes(privateKeyHex.trim());
  if (priv.length !== 32) throw new Error('RELAYER_ETH_KEY 必须是 32 字节十六进制');
  if (!isValidEvmAddress(tx.to)) throw new Error(`非法目标地址：${tx.to}`);

  const baseFields: RlpItem[] = [
    bigintToMinimalBytes(tx.chainId),
    bigintToMinimalBytes(tx.nonce),
    bigintToMinimalBytes(tx.maxPriorityFeePerGas),
    bigintToMinimalBytes(tx.maxFeePerGas),
    bigintToMinimalBytes(tx.gasLimit),
    hexToBytes(tx.to),
    bigintToMinimalBytes(tx.value ?? 0n),
    hexToBytes(tx.data),
    [], // accessList
  ];

  const unsignedPayload = concatBytes(new Uint8Array([0x02]), rlpEncode(baseFields));
  const sigHash = keccak_256(unsignedPayload);
  const recovered = secp256k1.sign(sigHash, priv, { prehash: false, format: 'recovered', lowS: true });
  const yParity = BigInt(recovered[0]!);
  const r = BigInt(bytesToHex(recovered.subarray(1, 33)));
  const s = BigInt(bytesToHex(recovered.subarray(33, 65)));

  const signedPayload = concatBytes(
    new Uint8Array([0x02]),
    rlpEncode([
      ...baseFields,
      bigintToMinimalBytes(yParity),
      bigintToMinimalBytes(r),
      bigintToMinimalBytes(s),
    ]),
  );

  return {
    rawTx: bytesToHex(signedPayload),
    txHash: bytesToHex(keccak_256(signedPayload)),
  };
}

// ---------------------------------------------------------------------------
// Base JSON-RPC 客户端（极简 fetch 封装，支持单测注入 fetchImpl）
// ---------------------------------------------------------------------------

export type EvmReceipt = {
  transactionHash: string;
  blockNumber: string;
  status: string; // '0x1' = 成功, '0x0' = revert
};

export class EvmRpcError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(`RPC 错误 (${code}): ${message}`);
    this.code = code;
  }
}

/** 公共 RPC 端点返回的「可以换一个端点再试」的 HTTP 状态（限流 / 上游抖动）。 */
export class EvmRpcHttpError extends Error {
  readonly status: number;

  constructor(status: number) {
    super(`RPC HTTP ${status}`);
    this.name = 'EvmRpcHttpError';
    this.status = status;
  }
}

/**
 * 这个失败值不值得换端点重试。
 *
 * - 429 / 5xx：公共端点限流或抖动，换端点通常立刻恢复，是线上真实发生过的那一种。
 * - `TypeError`：fetch 自身失败（DNS、连接重置、超时）。
 * - `EvmRpcError`（JSON-RPC error，例如 execution reverted）是确定性结果，重试只会把同一个错误再问一遍。
 */
function isRetryableRpcFailure(error: unknown): boolean {
  if (error instanceof EvmRpcHttpError) return error.status === 429 || error.status >= 500;
  return error instanceof TypeError;
}

export class BaseRpcClient {
  private readonly urls: string[];
  private readonly fetcher: typeof fetch;
  private nextId = 1;
  /** 上次成功的端点下标：正常时固定走它，失败才轮到下一个。 */
  private preferred = 0;

  constructor(url: string | string[], fetcher: typeof fetch = fetch) {
    const list = (Array.isArray(url) ? url : [url]).map((item) => item.trim()).filter((item) => item.length > 0);
    if (list.length === 0) throw new Error('BaseRpcClient 至少需要一个 RPC 端点');
    this.urls = list;
    // workerd 的全局 fetch 只能在「裸调用」时工作：默认参数拿到的是未绑定的原生函数，
    // 一旦存进字段再以 `this.fetcher(...)` 调用，this 就被绑成 BaseRpcClient 实例，
    // 线上直接抛 `TypeError: Illegal invocation`（单测里因为都注入了自定义 fetcher 而漏掉）。
    // 这里先包一层箭头函数，把 this 永久固定为 undefined。
    this.fetcher = (input, init) => fetcher(input, init);
  }

  /**
   * 依次尝试各端点，第一个成功的端点会被记为优先端点。
   *
   * 公共 Base RPC（mainnet.base.org）会对共享出口 IP 限流，单端点直接把 429 当成业务错误抛给用户，
   * 表现就是「充了钱不入账、页面报服务内部错误」。这里的策略是：单端点只试一次，失败就换下一个，
   * 全部失败才抛最后一个错误——限流窗口不会被踩得更深，也不会把延迟拖长。
   */
  async call<T>(method: string, params: unknown[]): Promise<T> {
    let lastError: unknown = null;
    for (let attempt = 0; attempt < this.urls.length; attempt += 1) {
      const index = (this.preferred + attempt) % this.urls.length;
      const url = this.urls[index]!;
      const id = this.nextId++;
      try {
        const response = await this.fetcher(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
        });
        if (response.status === 429 || response.status >= 500) throw new EvmRpcHttpError(response.status);
        if (!response.ok) throw new Error(`RPC HTTP ${response.status}`);
        const payload = (await response.json()) as {
          result?: T;
          error?: { code?: number; message?: string };
        };
        if (payload.error) {
          throw new EvmRpcError(payload.error.code ?? -1, payload.error.message ?? 'unknown rpc error');
        }
        this.preferred = index;
        return payload.result as T;
      } catch (error) {
        lastError = error;
        if (!isRetryableRpcFailure(error)) throw error;
      }
    }
    throw lastError instanceof Error ? lastError : new Error('所有 Base RPC 端点都不可用');
  }

  async ethCall(to: string, data: string, blockTag: 'safe' | 'latest' | 'finalized' = 'latest'): Promise<string> {
    return this.call<string>('eth_call', [{ to, data }, blockTag]);
  }

  async getDepositState(
    vaultAddress: string,
    normPubkeyBytes32: string,
    blockTag: 'safe' | 'latest' | 'finalized' = 'safe',
  ): Promise<{ sweptTotal: bigint; unsweptBalance: bigint }> {
    const raw = await this.ethCall(vaultAddress, encodeDepositStateCall(normPubkeyBytes32), blockTag);
    return decodeDepositState(raw);
  }

  async getErc20Balance(tokenAddress: string, account: string, blockTag: 'safe' | 'latest' = 'latest'): Promise<bigint> {
    const raw = await this.ethCall(tokenAddress, encodeBalanceOfCall(account), blockTag);
    return decodeUint256(raw);
  }

  async isWithdrawalUsed(vaultAddress: string, withdrawIdHex: string): Promise<boolean> {
    const raw = await this.ethCall(vaultAddress, encodeUsedCall(withdrawIdHex), 'latest');
    return decodeBool(raw);
  }

  async isCctpWithdrawalRouted(routerAddress: string, withdrawIdHex: string): Promise<boolean> {
    const raw = await this.ethCall(routerAddress, encodeRoutedCall(withdrawIdHex), 'latest');
    return decodeBool(raw);
  }

  async getTransactionCount(address: string, blockTag: 'pending' | 'latest' = 'pending'): Promise<bigint> {
    const hex = await this.call<string>('eth_getTransactionCount', [address, blockTag]);
    return BigInt(hex);
  }

  async getFeeParams(): Promise<{ maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }> {
    const [block, priorityHex] = await Promise.all([
      this.call<{ baseFeePerGas?: string } | null>('eth_getBlockByNumber', ['latest', false]),
      this.call<string>('eth_maxPriorityFeePerGas', []).catch(() => '0x5f5e100'), // 0.1 gwei 兜底
    ]);
    const baseFee = block?.baseFeePerGas ? BigInt(block.baseFeePerGas) : 100_000_000n;
    const rawPriority = BigInt(priorityHex);
    // Base 上 tip 极低，给个 0.005 gwei 下限保证尽快进块
    const maxPriorityFeePerGas = rawPriority > 5_000_000n ? rawPriority : 5_000_000n;
    const maxFeePerGas = baseFee * 2n + maxPriorityFeePerGas;
    return { maxFeePerGas, maxPriorityFeePerGas };
  }

  async estimateGas(from: string, to: string, data: string): Promise<bigint> {
    const hex = await this.call<string>('eth_estimateGas', [{ from, to, data }]);
    return BigInt(hex);
  }

  async sendRawTransaction(rawTx: string): Promise<string> {
    return this.call<string>('eth_sendRawTransaction', [rawTx]);
  }

  async getEthBalance(address: string, blockTag: 'latest' | 'safe' = 'latest'): Promise<bigint> {
    const hex = await this.call<string>('eth_getBalance', [address, blockTag]);
    return BigInt(hex);
  }

  async getTransactionReceipt(txHash: string): Promise<EvmReceipt | null> {
    return this.call<EvmReceipt | null>('eth_getTransactionReceipt', [txHash]);
  }
}
