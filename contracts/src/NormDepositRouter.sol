// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

interface IERC20Deposit {
    function balanceOf(address account) external view returns (uint256);
    function transfer(address to, uint256 value) external returns (bool);
    function approve(address spender, uint256 value) external returns (bool);
}

interface ITokenMessengerV2Burn {
    function depositForBurn(
        uint256 amount,
        uint32 destinationDomain,
        bytes32 mintRecipient,
        address burnToken,
        bytes32 destinationCaller,
        uint256 maxFee,
        uint32 minFinalityThreshold
    ) external;
}

/**
 * @title NormUniversalSweeper
 * @notice 零构造参数的无私钥统一充值归集合约。
 *         因为构造参数为空，其 creationCode 与 initCodeHash 在全部 EVM 链上逐字节相同；
 *         配合同址部署的 NormDepositRouter，同一用户在全部 EVM 链拥有完全相同的 0x 充值地址。
 *         只认部署它的 FACTORY 调用，资金只能转往 FACTORY。
 */
contract NormUniversalSweeper {
    address public immutable FACTORY;

    error OnlyFactory();
    error TransferFailed();

    constructor() {
        FACTORY = msg.sender;
    }

    function sweep(address token) external returns (uint256 amount) {
        if (msg.sender != FACTORY) revert OnlyFactory();
        amount = IERC20Deposit(token).balanceOf(address(this));
        if (amount == 0) return 0;
        (bool ok, bytes memory ret) = token.call(abi.encodeWithSelector(IERC20Deposit.transfer.selector, FACTORY, amount));
        if (!ok || (ret.length > 0 && !abi.decode(ret, (bool)))) revert TransferFailed();
    }
}

/**
 * @title NormDepositRouter
 * @notice 零构造参数、不可升级、无管理后门的多链同址统一 USDC 充值归集路由。
 *
 * 设计不变量：
 *   1. 全 EVM 链同址：通过通用 CREATE2 工厂（0x4e59b44847b379578588920cA78FbF26c0B4956C）以固定 salt
 *      部署本零参字节码，使本合约地址与 SWEEPER_INIT_CODE_HASH 在 Base / Arbitrum / OP / Polygon /
 *      Ethereum / Avalanche 等链上完全一致；用户在全 EVM 生态只有一个专属 0x 充值地址，杜绝充错链。
 *   2. 零扫链单调水表：depositState(normPubkey) 在同一区块快照内返回 (已归集累计, 当前未归集余额)，
 *      两者之和严格单调不减，Worker 只需每条启用链一次 eth_call 即可增量入账。
 *   3. 统一流动性 + 0 跨链费：
 *      - 在 Base (8453)：sweepBatch 直接将 USDC 转入现有主金库 NormVault (0xfa43...8fD8)；
 *      - 在其他 CCTP v2 EVM 链：sweepBatch 批量归集后立即调用 TokenMessengerV2.depositForBurn
 *        （Standard Transfer: minFinalityThreshold=2000, maxFee=0, destinationCaller=0），
 *        0 bps Circle 协议费，由 Base Relayer 在 Base 调 MessageTransmitterV2.receiveMessage
 *        100% 足额铸入 BASE_VAULT。
 */
contract NormDepositRouter {
    uint256 public constant BASE_CHAIN_ID = 8453;
    uint32 public constant BASE_CCTP_DOMAIN = 6;
    uint32 public constant CCTP_STANDARD_FINALITY = 2000;

    address public constant BASE_VAULT = 0xfa43B9c0202252Ab397F5AcFD7a67Ac807878fD8;
    address public constant TOKEN_MESSENGER_V2 = 0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d;

    address private constant USDC_ETHEREUM = 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48;
    address private constant USDC_OPTIMISM = 0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85;
    address private constant USDC_POLYGON = 0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359;
    address private constant USDC_BASE = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    address private constant USDC_ARBITRUM = 0xaf88d065e77c8cC2239327C5EDb3A432268e5831;
    address private constant USDC_AVALANCHE = 0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E;

    bytes32 public constant SWEEPER_INIT_CODE_HASH = keccak256(type(NormUniversalSweeper).creationCode);

    mapping(bytes32 => uint256) public totalDeposited;

    event Swept(bytes32 indexed normPubkey, address indexed depositAddr, uint256 amount, uint256 cumulativeTotal);
    event ForwardedToBaseVault(uint256 amount);
    event BurnedToBaseVault(uint256 indexed sourceChainId, uint256 amount);

    error UnsupportedChain();
    error TransferFailed();
    error ApproveFailed();

    function usdc() public view returns (address) {
        uint256 cid = block.chainid;
        if (cid == 8453) return USDC_BASE;
        if (cid == 42161) return USDC_ARBITRUM;
        if (cid == 10) return USDC_OPTIMISM;
        if (cid == 137) return USDC_POLYGON;
        if (cid == 1) return USDC_ETHEREUM;
        if (cid == 43114) return USDC_AVALANCHE;
        revert UnsupportedChain();
    }

    function depositAddress(bytes32 normPubkey) public view returns (address) {
        bytes32 hash = keccak256(abi.encodePacked(bytes1(0xff), address(this), normPubkey, SWEEPER_INIT_CODE_HASH));
        return address(uint160(uint256(hash)));
    }

    function depositState(bytes32 normPubkey) external view returns (uint256 sweptTotal, uint256 unsweptBalance) {
        sweptTotal = totalDeposited[normPubkey];
        unsweptBalance = IERC20Deposit(usdc()).balanceOf(depositAddress(normPubkey));
    }

    function cumulativeDeposit(bytes32 normPubkey) external view returns (uint256) {
        return totalDeposited[normPubkey] + IERC20Deposit(usdc()).balanceOf(depositAddress(normPubkey));
    }

    /**
     * @notice 无权限批量归集并自动汇聚至 Base NormVault：
     *         Base 上直接转入 BASE_VAULT；其他 CCTP 链以 Standard Transfer (0 协议费) 销毁并铸向 BASE_VAULT。
     */
    function sweepBatch(bytes32[] calldata normPubkeys) external returns (uint256 totalSwept) {
        address token = usdc();
        uint256 len = normPubkeys.length;

        for (uint256 i = 0; i < len; ) {
            totalSwept += _sweepOne(token, normPubkeys[i]);
            unchecked {
                ++i;
            }
        }

        uint256 balance = IERC20Deposit(token).balanceOf(address(this));
        if (balance == 0) return totalSwept;

        if (block.chainid == BASE_CHAIN_ID) {
            _safeTransfer(token, BASE_VAULT, balance);
            emit ForwardedToBaseVault(balance);
        } else {
            _safeApprove(token, TOKEN_MESSENGER_V2, balance);
            ITokenMessengerV2Burn(TOKEN_MESSENGER_V2).depositForBurn(
                balance,
                BASE_CCTP_DOMAIN,
                bytes32(uint256(uint160(BASE_VAULT))),
                token,
                bytes32(0),
                0,
                CCTP_STANDARD_FINALITY
            );
            emit BurnedToBaseVault(block.chainid, balance);
        }
    }

    function _sweepOne(address token, bytes32 normPubkey) private returns (uint256 received) {
        address addr = depositAddress(normPubkey);
        if (IERC20Deposit(token).balanceOf(addr) == 0) return 0;

        if (addr.code.length == 0) {
            new NormUniversalSweeper{salt: normPubkey}();
        }

        uint256 beforeBal = IERC20Deposit(token).balanceOf(address(this));
        NormUniversalSweeper(addr).sweep(token);
        received = IERC20Deposit(token).balanceOf(address(this)) - beforeBal;
        if (received == 0) return 0;

        uint256 cumulative = totalDeposited[normPubkey] + received;
        totalDeposited[normPubkey] = cumulative;
        emit Swept(normPubkey, addr, received, cumulative);
    }

    function _safeTransfer(address token, address to, uint256 amount) private {
        (bool ok, bytes memory ret) = token.call(abi.encodeWithSelector(IERC20Deposit.transfer.selector, to, amount));
        if (!ok || (ret.length > 0 && !abi.decode(ret, (bool)))) revert TransferFailed();
    }

    function _safeApprove(address token, address spender, uint256 amount) private {
        (bool ok, bytes memory ret) = token.call(abi.encodeWithSelector(IERC20Deposit.approve.selector, spender, amount));
        if (!ok || (ret.length > 0 && !abi.decode(ret, (bool)))) revert ApproveFailed();
    }
}
