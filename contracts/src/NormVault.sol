// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

interface IERC20 {
    function balanceOf(address account) external view returns (uint256);
    function transfer(address to, uint256 value) external returns (bool);
}

/**
 * @title NormSweeper
 * @notice 无私钥专属充值地址上部署的极简归集合约。
 *         它只认部署它的 NormVault，唯一能力是把本地址上的全部 USDC 扫进 NormVault。
 */
contract NormSweeper {
    address public immutable VAULT;
    address public immutable USDC;

    error OnlyVault();
    error TransferFailed();

    constructor(address usdc) {
        VAULT = msg.sender;
        USDC = usdc;
    }

    function sweep() external returns (uint256 amount) {
        if (msg.sender != VAULT) revert OnlyVault();
        amount = IERC20(USDC).balanceOf(address(this));
        if (amount == 0) return 0;
        (bool ok, bytes memory ret) = USDC.call(abi.encodeWithSelector(IERC20.transfer.selector, VAULT, amount));
        if (!ok || (ret.length > 0 && !abi.decode(ret, (bool)))) revert TransferFailed();
    }
}

/**
 * @title NormVault
 * @notice 不可升级、无管理后门的 Norm 链上资金金库（Base 原生 USDC）。
 *
 * 设计立场与显式信任边界（详见 docs/vault.md）：
 *   - 没有任何 owner / guardian / admin / pause / adminWithdraw 或链上出金限速，全部关键参数在构造时写死为 immutable。
 *   - SIGNER（对应运行期 WITHDRAW_SIGNER_KEY）是唯一显式声明的信任例外：因链下计费、原生 Bearer 接入与彻底去托管构成不可能三角，
 *     合约通过极简不可升级设计减少漏洞面，由公开验资与业务层压低金库资金存量来控制风险。
 *   - 入金：按用户的 32 字节 Ed25519 公钥作为 salt，经 CREATE2 确定性推导出无私钥专属充值地址；
 *     `depositState(normPubkey)` 在同一区块快照内返回 (已归集累计, 当前未归集余额)，两者之和单调不减，
 *     Worker 只需一次 eth_call 抄水表即可入账，零扫链、零填 TxHash、支持交易所一步直提。
 *   - 归集：`sweep` / `sweepBatch` 均无权限门槛，任何人均可触发，资金只能流向本金库并原子记入 totalDeposited。
 *   - 出金：`withdraw` / `sweepAndWithdraw` 仅校验 SIGNER 签发的 EIP-712 支票与防重放位图，不设过期时间；
 *     用户可用自有钱包自领，也可交由无权限代发中继代付 Gas 广播，站点提取实收 Gas 费同样走同一条支票路径。
 */
contract NormVault {
    address public immutable USDC;
    address public immutable SIGNER;
    bytes32 public immutable SWEEPER_INIT_CODE_HASH;

    uint256 private immutable INITIAL_CHAIN_ID;
    bytes32 private immutable INITIAL_DOMAIN_SEPARATOR;

    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 private constant NAME_HASH = keccak256("NormVault");
    bytes32 private constant VERSION_HASH = keccak256("1");

    bytes32 public constant WITHDRAW_TYPEHASH =
        keccak256("Withdraw(bytes32 withdrawId,address recipient,uint256 amount)");

    // secp256k1n / 2，强制低 s 防签名延展性
    uint256 private constant HALF_CURVE_ORDER =
        0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0;

    mapping(bytes32 => uint256) public totalDeposited;
    mapping(bytes32 => bool) public used;

    event Swept(bytes32 indexed normPubkey, address indexed depositAddr, uint256 amount, uint256 cumulativeTotal);
    event Withdrawn(bytes32 indexed withdrawId, address indexed recipient, uint256 amount);

    error ZeroAddress();
    error ZeroAmount();
    error AlreadyUsed();
    error InvalidSignature();
    error TransferFailed();

    constructor(address usdc, address signer) {
        if (usdc == address(0) || signer == address(0)) revert ZeroAddress();
        USDC = usdc;
        SIGNER = signer;
        SWEEPER_INIT_CODE_HASH = keccak256(abi.encodePacked(type(NormSweeper).creationCode, abi.encode(usdc)));
        INITIAL_CHAIN_ID = block.chainid;
        INITIAL_DOMAIN_SEPARATOR = _computeDomainSeparator(block.chainid);
    }

    function DOMAIN_SEPARATOR() public view returns (bytes32) {
        return block.chainid == INITIAL_CHAIN_ID ? INITIAL_DOMAIN_SEPARATOR : _computeDomainSeparator(block.chainid);
    }

    function _computeDomainSeparator(uint256 chainId) private view returns (bytes32) {
        return keccak256(abi.encode(DOMAIN_TYPEHASH, NAME_HASH, VERSION_HASH, chainId, address(this)));
    }

    function hashWithdrawal(bytes32 withdrawId, address recipient, uint256 amount) public view returns (bytes32) {
        bytes32 structHash = keccak256(abi.encode(WITHDRAW_TYPEHASH, withdrawId, recipient, amount));
        return keccak256(abi.encodePacked("\x19\x01", DOMAIN_SEPARATOR(), structHash));
    }

    function depositAddress(bytes32 normPubkey) public view returns (address) {
        bytes32 hash = keccak256(abi.encodePacked(bytes1(0xff), address(this), normPubkey, SWEEPER_INIT_CODE_HASH));
        return address(uint160(uint256(hash)));
    }

    function depositState(bytes32 normPubkey) external view returns (uint256 sweptTotal, uint256 unsweptBalance) {
        sweptTotal = totalDeposited[normPubkey];
        unsweptBalance = IERC20(USDC).balanceOf(depositAddress(normPubkey));
    }

    function cumulativeDeposit(bytes32 normPubkey) external view returns (uint256) {
        return totalDeposited[normPubkey] + IERC20(USDC).balanceOf(depositAddress(normPubkey));
    }

    function sweep(bytes32 normPubkey) public returns (uint256 received) {
        address addr = depositAddress(normPubkey);
        if (IERC20(USDC).balanceOf(addr) == 0) return 0;

        if (addr.code.length == 0) {
            new NormSweeper{salt: normPubkey}(USDC);
        }

        uint256 beforeBal = IERC20(USDC).balanceOf(address(this));
        NormSweeper(addr).sweep();
        received = IERC20(USDC).balanceOf(address(this)) - beforeBal;
        if (received == 0) return 0;

        uint256 cumulative = totalDeposited[normPubkey] + received;
        totalDeposited[normPubkey] = cumulative;
        emit Swept(normPubkey, addr, received, cumulative);
    }

    function sweepBatch(bytes32[] calldata normPubkeys) public returns (uint256 totalSwept) {
        uint256 len = normPubkeys.length;
        for (uint256 i = 0; i < len; ) {
            totalSwept += sweep(normPubkeys[i]);
            unchecked {
                ++i;
            }
        }
    }

    function withdraw(bytes32 withdrawId, address recipient, uint256 amount, bytes calldata signature) public {
        if (recipient == address(0)) revert ZeroAddress();
        if (amount == 0) revert ZeroAmount();
        if (used[withdrawId]) revert AlreadyUsed();
        if (signature.length != 65) revert InvalidSignature();

        bytes32 r;
        bytes32 s;
        uint8 v;
        assembly {
            r := calldataload(signature.offset)
            s := calldataload(add(signature.offset, 32))
            v := byte(0, calldataload(add(signature.offset, 64)))
        }
        if (v != 27 && v != 28) revert InvalidSignature();
        if (uint256(s) > HALF_CURVE_ORDER) revert InvalidSignature();

        bytes32 digest = hashWithdrawal(withdrawId, recipient, amount);
        address recovered = ecrecover(digest, v, r, s);
        if (recovered == address(0) || recovered != SIGNER) revert InvalidSignature();

        used[withdrawId] = true;
        _safeTransfer(recipient, amount);
        emit Withdrawn(withdrawId, recipient, amount);
    }

    /**
     * @notice 单笔原子归集并出金：当 Vault 现金不足时，无权限中继可在同一笔交易内
     *         先将指定未归集地址扫进金库，再立即兑付支票，省去等待两块的延迟与额外基础 Gas。
     */
    function sweepAndWithdraw(
        bytes32[] calldata normPubkeys,
        bytes32 withdrawId,
        address recipient,
        uint256 amount,
        bytes calldata signature
    ) external {
        sweepBatch(normPubkeys);
        withdraw(withdrawId, recipient, amount, signature);
    }

    function _safeTransfer(address to, uint256 amount) private {
        (bool ok, bytes memory ret) = USDC.call(abi.encodeWithSelector(IERC20.transfer.selector, to, amount));
        if (!ok || (ret.length > 0 && !abi.decode(ret, (bool)))) revert TransferFailed();
    }
}
