// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {NormDepositRouter} from "../src/NormDepositRouter.sol";

interface Vm {
    function startBroadcast() external;
    function stopBroadcast() external;
}

/**
 * @notice 通过全 EVM 通用确定性 CREATE2 工厂（Nick's Factory 0x4e59...956C）部署 NormDepositRouter。
 *         在 Base / Arbitrum / OP / Polygon / Ethereum / Avalanche 任意链上运行本脚本，
 *         均会得到完全一致的合约地址与 SWEEPER_INIT_CODE_HASH，从而保证全 EVM 链同一个充值地址。
 *
 * 用法（切到 contracts 目录后，对每条目标链各执行一次）：
 *   cd contracts
 *   forge script script/DeployNormDepositRouter.s.sol:DeployNormDepositRouter \
 *     --rpc-url https://mainnet.base.org --private-key "$DEPLOYER_KEY" --broadcast
 */
contract DeployNormDepositRouter {
    Vm private constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    address public constant DETERMINISTIC_DEPLOYER = 0x4e59b44847b379578588920cA78FbF26c0B4956C;
    bytes32 public constant DEPLOY_SALT = keccak256("NORM_DEPOSIT_ROUTER_V1");

    error DeployFailed();
    error AddressMismatch();

    function predictedAddress() public pure returns (address) {
        bytes32 initCodeHash = keccak256(type(NormDepositRouter).creationCode);
        return address(
            uint160(
                uint256(keccak256(abi.encodePacked(bytes1(0xff), DETERMINISTIC_DEPLOYER, DEPLOY_SALT, initCodeHash)))
            )
        );
    }

    function run() external returns (NormDepositRouter router, bytes32 sweeperInitCodeHash) {
        address expected = predictedAddress();
        if (expected.code.length == 0) {
            vm.startBroadcast();
            (bool ok, ) = DETERMINISTIC_DEPLOYER.call(
                abi.encodePacked(DEPLOY_SALT, type(NormDepositRouter).creationCode)
            );
            vm.stopBroadcast();
            if (!ok || expected.code.length == 0) revert DeployFailed();
        }
        router = NormDepositRouter(expected);
        sweeperInitCodeHash = router.SWEEPER_INIT_CODE_HASH();
        if (address(router) != expected) revert AddressMismatch();
    }
}
