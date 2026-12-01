// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

interface IERC20Approve {
    function approve(address spender, uint256 value) external returns (bool);
}

interface INormVault {
    function USDC() external view returns (address);
    function SIGNER() external view returns (address);
    function used(bytes32 withdrawId) external view returns (bool);
    function hashWithdrawal(bytes32 withdrawId, address recipient, uint256 amount) external view returns (bytes32);
    function withdraw(bytes32 withdrawId, address recipient, uint256 amount, bytes calldata signature) external;
    function sweepAndWithdraw(
        bytes32[] calldata normPubkeys,
        bytes32 withdrawId,
        address recipient,
        uint256 amount,
        bytes calldata signature
    ) external;
}

interface ITokenMessengerV2 {
    function depositForBurn(
        uint256 amount,
        uint32 destinationDomain,
        bytes32 mintRecipient,
        address burnToken,
        bytes32 destinationCaller,
        uint256 maxFee,
        uint32 minFinalityThreshold
    ) external;

    function depositForBurnWithHook(
        uint256 amount,
        uint32 destinationDomain,
        bytes32 mintRecipient,
        address burnToken,
        bytes32 destinationCaller,
        uint256 maxFee,
        uint32 minFinalityThreshold,
        bytes calldata hookData
    ) external;
}

/**
 * @title NormCctpRouter
 * @notice 不可升级、无管理后门、零资金留存的 CCTP v2 跨链提现路由（部署在 Base，复用现有 NormVault）。
 *
 * 设计与安全不变量：
 *   - 复用已部署在 Base 主网的不可升级 NormVault，不迁移存量金库与用户充值地址。
 *   - 防抢跑承诺：withdrawId 由 (CCTP_WITHDRAW_TAG, salt, destinationDomain, mintRecipient,
 *     amount, maxFee, minFinalityThreshold, keccak256(hookData)) 哈希确定；NormVault 支票签在
 *     (withdrawId, address(this), amount) 上，篡改任意跨链参数都会导致 withdrawId 变化而验签失败。
 *   - 抗直接调用抢跑（anti-griefing）：若攻击者绕过本路由直接调用 NormVault.withdraw 把资金
 *     先打进本合约，本路由在 VAULT.used(withdrawId) == true 且 !routed[withdrawId] 时自行复验
 *     同一张 SIGNER EIP-712 支票，直接将已到位资金送入 CCTP burn，确保资金绝不会滞留合约。
 *   - 保留无许可逃生通道：任何人均可提交有效支票与跨链参数触发跨链销毁；destinationCaller 置零，
 *     既允许 Circle Forwarding Service 自动在目标链 Mint，也允许极端情况下用户凭 Iris Attestation 自领。
 */
contract NormCctpRouter {
    address public immutable VAULT;
    address public immutable USDC;
    address public immutable SIGNER;
    address public immutable TOKEN_MESSENGER;

    bytes32 public constant CCTP_WITHDRAW_TAG = keccak256("NORM_CCTP_V2_WITHDRAW");

    // secp256k1n / 2，强制低 s 防签名延展性
    uint256 private constant HALF_CURVE_ORDER =
        0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0;

    mapping(bytes32 => bool) public routed;

    event CctpWithdrawn(
        bytes32 indexed withdrawId,
        uint32 indexed destinationDomain,
        bytes32 indexed mintRecipient,
        uint256 amount,
        uint256 maxFee,
        uint32 minFinalityThreshold
    );

    error ZeroAddress();
    error ZeroRecipient();
    error InvalidAmount();
    error AlreadyRouted();
    error InvalidSignature();
    error ApproveFailed();

    constructor(address vault, address tokenMessenger) {
        if (vault == address(0) || tokenMessenger == address(0)) revert ZeroAddress();
        address usdc = INormVault(vault).USDC();
        address signer = INormVault(vault).SIGNER();
        if (usdc == address(0) || signer == address(0)) revert ZeroAddress();

        VAULT = vault;
        USDC = usdc;
        SIGNER = signer;
        TOKEN_MESSENGER = tokenMessenger;
    }

    function computeWithdrawId(
        bytes32 salt,
        uint32 destinationDomain,
        bytes32 mintRecipient,
        uint256 amount,
        uint256 maxFee,
        uint32 minFinalityThreshold,
        bytes calldata hookData
    ) public pure returns (bytes32) {
        return keccak256(
            abi.encode(
                CCTP_WITHDRAW_TAG,
                salt,
                destinationDomain,
                mintRecipient,
                amount,
                maxFee,
                minFinalityThreshold,
                keccak256(hookData)
            )
        );
    }

    function withdrawViaCctp(
        bytes32 salt,
        uint32 destinationDomain,
        bytes32 mintRecipient,
        uint256 amount,
        uint256 maxFee,
        uint32 minFinalityThreshold,
        bytes calldata hookData,
        bytes calldata signature
    ) external {
        bytes32[] memory empty;
        _execute(empty, salt, destinationDomain, mintRecipient, amount, maxFee, minFinalityThreshold, hookData, signature);
    }

    function sweepAndWithdrawViaCctp(
        bytes32[] calldata normPubkeys,
        bytes32 salt,
        uint32 destinationDomain,
        bytes32 mintRecipient,
        uint256 amount,
        uint256 maxFee,
        uint32 minFinalityThreshold,
        bytes calldata hookData,
        bytes calldata signature
    ) external {
        _execute(
            normPubkeys,
            salt,
            destinationDomain,
            mintRecipient,
            amount,
            maxFee,
            minFinalityThreshold,
            hookData,
            signature
        );
    }

    function _execute(
        bytes32[] memory normPubkeys,
        bytes32 salt,
        uint32 destinationDomain,
        bytes32 mintRecipient,
        uint256 amount,
        uint256 maxFee,
        uint32 minFinalityThreshold,
        bytes calldata hookData,
        bytes calldata signature
    ) private {
        if (mintRecipient == bytes32(0)) revert ZeroRecipient();
        if (amount == 0 || maxFee >= amount) revert InvalidAmount();

        bytes32 withdrawId = computeWithdrawId(
            salt,
            destinationDomain,
            mintRecipient,
            amount,
            maxFee,
            minFinalityThreshold,
            hookData
        );
        if (routed[withdrawId]) revert AlreadyRouted();

        // INVARIANT: 只有指向本路由的合法 SIGNER 支票才能让 VAULT 把资金转到 address(this)。
        // 若有人抢先直接调用 VAULT.withdraw(withdrawId, address(this), amount, signature)，
        // 资金已在本合约内；复验同一张支票后直接完成 CCTP burn，彻底消除资金滞留风险。
        if (!INormVault(VAULT).used(withdrawId)) {
            if (normPubkeys.length > 0) {
                INormVault(VAULT).sweepAndWithdraw(normPubkeys, withdrawId, address(this), amount, signature);
            } else {
                INormVault(VAULT).withdraw(withdrawId, address(this), amount, signature);
            }
        } else {
            _verifyVaultSignature(withdrawId, amount, signature);
        }

        routed[withdrawId] = true;
        _safeApprove(TOKEN_MESSENGER, amount);

        if (hookData.length > 0) {
            ITokenMessengerV2(TOKEN_MESSENGER).depositForBurnWithHook(
                amount,
                destinationDomain,
                mintRecipient,
                USDC,
                bytes32(0),
                maxFee,
                minFinalityThreshold,
                hookData
            );
        } else {
            ITokenMessengerV2(TOKEN_MESSENGER).depositForBurn(
                amount,
                destinationDomain,
                mintRecipient,
                USDC,
                bytes32(0),
                maxFee,
                minFinalityThreshold
            );
        }

        emit CctpWithdrawn(withdrawId, destinationDomain, mintRecipient, amount, maxFee, minFinalityThreshold);
    }

    function _verifyVaultSignature(bytes32 withdrawId, uint256 amount, bytes calldata signature) private view {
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

        bytes32 digest = INormVault(VAULT).hashWithdrawal(withdrawId, address(this), amount);
        address recovered = ecrecover(digest, v, r, s);
        if (recovered == address(0) || recovered != SIGNER) revert InvalidSignature();
    }

    function _safeApprove(address spender, uint256 amount) private {
        (bool ok, bytes memory ret) = USDC.call(abi.encodeWithSelector(IERC20Approve.approve.selector, spender, amount));
        if (!ok || (ret.length > 0 && !abi.decode(ret, (bool)))) revert ApproveFailed();
    }
}
