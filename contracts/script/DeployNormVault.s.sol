// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {NormVault} from "../src/NormVault.sol";

interface Vm {
    function envAddress(string calldata name) external view returns (address);
    function startBroadcast() external;
    function stopBroadcast() external;
}

/**
 * @notice 部署不可升级、零特权的 NormVault 合约。
 *
 * 用法（Base 主网 / Base Sepolia）：
 *   USDC_ADDRESS=0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913 \
 *   WITHDRAW_SIGNER_ADDRESS=0x... \
 *   forge script --root contracts script/DeployNormVault.s.sol:DeployNormVault \
 *     --rpc-url https://mainnet.base.org --private-key $DEPLOYER_KEY --broadcast
 */
contract DeployNormVault {
    Vm private constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    function run() external returns (NormVault vault) {
        address usdc = vm.envAddress("USDC_ADDRESS");
        address signer = vm.envAddress("WITHDRAW_SIGNER_ADDRESS");
        vm.startBroadcast();
        vault = new NormVault(usdc, signer);
        vm.stopBroadcast();
    }
}
