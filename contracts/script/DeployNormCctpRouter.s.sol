// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {NormCctpRouter} from "../src/NormCctpRouter.sol";

interface Vm {
    function envAddress(string calldata name) external view returns (address);
    function startBroadcast() external;
    function stopBroadcast() external;
}

/**
 * @notice 部署不可升级、零特权的 NormCctpRouter 合约（复用现有 Base NormVault）。
 *
 * 用法（Base 主网）：
 *   VAULT_ADDRESS=0xfa43B9c0202252Ab397F5AcFD7a67Ac807878fD8 \
 *   TOKEN_MESSENGER_V2_ADDRESS=0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d \
 *   forge script --root contracts script/DeployNormCctpRouter.s.sol:DeployNormCctpRouter \
 *     --rpc-url https://mainnet.base.org --private-key "$DEPLOYER_KEY" --broadcast --verify
 */
contract DeployNormCctpRouter {
    Vm private constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    function run() external returns (NormCctpRouter router) {
        address vault = vm.envAddress("VAULT_ADDRESS");
        address tokenMessenger = vm.envAddress("TOKEN_MESSENGER_V2_ADDRESS");
        vm.startBroadcast();
        router = new NormCctpRouter(vault, tokenMessenger);
        vm.stopBroadcast();
    }
}
