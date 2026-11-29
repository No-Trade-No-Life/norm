// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {NormVault, NormSweeper} from "../src/NormVault.sol";

interface Vm {
    function addr(uint256 privateKey) external pure returns (address);
    function sign(uint256 privateKey, bytes32 digest) external pure returns (uint8 v, bytes32 r, bytes32 s);
    function prank(address msgSender) external;
    function expectRevert(bytes4 revertData) external;
    function chainId(uint256 newChainId) external;
}

contract MockUSDC {
    mapping(address => uint256) public balanceOf;
    bool public failTransfers;
    bool public returnNoData;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function setFailTransfers(bool fail) external {
        failTransfers = fail;
    }

    function setReturnNoData(bool noData) external {
        returnNoData = noData;
    }

    function transfer(address to, uint256 value) external returns (bool) {
        if (failTransfers) return false;
        require(balanceOf[msg.sender] >= value, "insufficient");
        balanceOf[msg.sender] -= value;
        balanceOf[to] += value;
        if (returnNoData) {
            assembly {
                return(0, 0)
            }
        }
        return true;
    }
}

contract NormVaultTest {
    Vm private constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    uint256 private constant SIGNER_PK = 0x1111111111111111111111111111111111111111111111111111111111111111;
    uint256 private constant OTHER_PK = 0x2222222222222222222222222222222222222222222222222222222222222222;
    uint256 private constant CURVE_ORDER = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;

    MockUSDC private usdc;
    NormVault private vault;
    address private signer;

    function setUp() public {
        vm.chainId(8453);
        signer = vm.addr(SIGNER_PK);
        usdc = new MockUSDC();
        vault = new NormVault(address(usdc), signer);
    }

    function _signWithdraw(uint256 pk, bytes32 id, address recipient, uint256 amount)
        private
        view
        returns (bytes memory)
    {
        bytes32 digest = vault.hashWithdrawal(id, recipient, amount);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encodePacked(r, s, v);
    }

    function testConstructorRejectsZero() public {
        vm.expectRevert(NormVault.ZeroAddress.selector);
        new NormVault(address(0), signer);

        vm.expectRevert(NormVault.ZeroAddress.selector);
        new NormVault(address(usdc), address(0));
    }

    function testMonotonicDepositWaterlineAcrossSweeps() public {
        bytes32 alice = keccak256("alice-ed25519-pubkey");
        address dep = vault.depositAddress(alice);
        require(dep != address(0), "deposit address zero");
        require(dep.code.length == 0, "should not be deployed yet");

        // 0 余额归集不部署合约，完全幂等
        uint256 swept0 = vault.sweep(alice);
        require(swept0 == 0, "expected 0");
        require(dep.code.length == 0, "should still not be deployed");

        // 两次交易所提币（尚未归集）
        usdc.mint(dep, 10_000_000); // $10
        usdc.mint(dep, 25_000_000); // $25
        (uint256 swept, uint256 unswept) = vault.depositState(alice);
        require(swept == 0 && unswept == 35_000_000, "state before sweep");
        require(vault.cumulativeDeposit(alice) == 35_000_000, "waterline before sweep");

        // 任意第三方地址触发归集
        vm.prank(address(0xCAFE));
        uint256 swept1 = vault.sweep(alice);
        require(swept1 == 35_000_000, "swept1");
        require(dep.code.length > 0, "sweeper deployed");
        require(usdc.balanceOf(address(vault)) == 35_000_000, "vault balance");

        // 归集后水表纹丝不动
        (swept, unswept) = vault.depositState(alice);
        require(swept == 35_000_000 && unswept == 0, "state after sweep");
        require(vault.cumulativeDeposit(alice) == 35_000_000, "waterline after sweep");

        // 同一地址后续再次提币并归集，复用已部署的 Sweeper
        usdc.mint(dep, 5_000_000);
        require(vault.cumulativeDeposit(alice) == 40_000_000, "waterline before 2nd sweep");
        uint256 swept2 = vault.sweep(alice);
        require(swept2 == 5_000_000, "swept2");
        require(vault.cumulativeDeposit(alice) == 40_000_000, "waterline after 2nd sweep");
        require(usdc.balanceOf(address(vault)) == 40_000_000, "vault total");
    }

    function testSweeperRejectsDirectCaller() public {
        bytes32 alice = keccak256("alice-only-vault");
        address dep = vault.depositAddress(alice);
        usdc.mint(dep, 1_000_000);
        vault.sweep(alice);

        vm.prank(address(0xBAD));
        vm.expectRevert(NormSweeper.OnlyVault.selector);
        NormSweeper(dep).sweep();
    }

    function testSweepBatchMixedAddresses() public {
        bytes32 a = keccak256("user-a");
        bytes32 b = keccak256("user-b");
        bytes32 c = keccak256("user-c");

        usdc.mint(vault.depositAddress(a), 12_000_000);
        // b 为空，不应部署也不应 revert
        usdc.mint(vault.depositAddress(c), 8_000_000);

        bytes32[] memory keys = new bytes32[](3);
        keys[0] = a;
        keys[1] = b;
        keys[2] = c;

        uint256 total = vault.sweepBatch(keys);
        require(total == 20_000_000, "batch total");
        require(vault.depositAddress(b).code.length == 0, "b should remain undeployed");
        require(usdc.balanceOf(address(vault)) == 20_000_000, "vault balance");
    }

    function testWithdrawAndReplayProtection() public {
        bytes32 alice = keccak256("alice-withdraw");
        usdc.mint(vault.depositAddress(alice), 50_000_000);
        vault.sweep(alice);

        bytes32 wid = keccak256("w-001");
        address recipient = address(0x1234567890AbcdEF1234567890aBcdef12345678);
        uint256 amount = 9_990_000;
        bytes memory sig = _signWithdraw(SIGNER_PK, wid, recipient, amount);

        // 无权限中继地址提交支票，钱精确打给 recipient
        vm.prank(address(0x9999));
        vault.withdraw(wid, recipient, amount, sig);

        require(vault.used(wid), "marked used");
        require(usdc.balanceOf(recipient) == amount, "recipient received");
        require(usdc.balanceOf(address(vault)) == 50_000_000 - amount, "vault remaining");

        // 重放拒绝
        vm.expectRevert(NormVault.AlreadyUsed.selector);
        vault.withdraw(wid, recipient, amount, sig);
    }

    function testWithdrawRejectsInvalidSignaturesAndTampering() public {
        usdc.mint(address(vault), 100_000_000);
        bytes32 wid = keccak256("w-002");
        address recipient = address(0xBEEF);
        uint256 amount = 10_000_000;

        // 错签名人
        bytes memory wrongSig = _signWithdraw(OTHER_PK, wid, recipient, amount);
        vm.expectRevert(NormVault.InvalidSignature.selector);
        vault.withdraw(wid, recipient, amount, wrongSig);

        // 篡改收款人
        bytes memory validSig = _signWithdraw(SIGNER_PK, wid, recipient, amount);
        vm.expectRevert(NormVault.InvalidSignature.selector);
        vault.withdraw(wid, address(0xCAFE), amount, validSig);

        // 篡改金额
        vm.expectRevert(NormVault.InvalidSignature.selector);
        vault.withdraw(wid, recipient, amount + 1, validSig);

        // 高 s 延展性签名拒绝
        bytes32 digest = vault.hashWithdrawal(wid, recipient, amount);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(SIGNER_PK, digest);
        bytes32 highS = bytes32(CURVE_ORDER - uint256(s));
        uint8 flippedV = v == 27 ? 28 : 27;
        bytes memory malleableSig = abi.encodePacked(r, highS, flippedV);
        vm.expectRevert(NormVault.InvalidSignature.selector);
        vault.withdraw(wid, recipient, amount, malleableSig);

        // 零地址 / 零金额 / 长度不对
        vm.expectRevert(NormVault.ZeroAddress.selector);
        vault.withdraw(wid, address(0), amount, validSig);

        vm.expectRevert(NormVault.ZeroAmount.selector);
        vault.withdraw(wid, recipient, 0, validSig);

        vm.expectRevert(NormVault.InvalidSignature.selector);
        vault.withdraw(wid, recipient, amount, hex"1234");
    }

    function testSupportsNoReturnDataTokenAndRevertsOnFalse() public {
        usdc.setReturnNoData(true);
        bytes32 alice = keccak256("nodata");
        usdc.mint(vault.depositAddress(alice), 5_000_000);
        require(vault.sweep(alice) == 5_000_000, "nodata sweep");

        bytes32 wid = keccak256("w-nodata");
        bytes memory sig = _signWithdraw(SIGNER_PK, wid, address(0xABCD), 2_000_000);
        vault.withdraw(wid, address(0xABCD), 2_000_000, sig);
        require(usdc.balanceOf(address(0xABCD)) == 2_000_000, "nodata withdraw");

        usdc.setReturnNoData(false);
        usdc.setFailTransfers(true);
        bytes32 wid2 = keccak256("w-fail");
        bytes memory sig2 = _signWithdraw(SIGNER_PK, wid2, address(0xABCD), 1_000_000);
        vm.expectRevert(NormVault.TransferFailed.selector);
        vault.withdraw(wid2, address(0xABCD), 1_000_000, sig2);
    }

    function testFuzzDepositAndWithdraw(bytes32 normPubkey, uint64 a1, uint64 a2) public {
        uint256 first = uint256(a1);
        uint256 second = uint256(a2);
        address dep = vault.depositAddress(normPubkey);
        if (first > 0) usdc.mint(dep, first);
        require(vault.cumulativeDeposit(normPubkey) == first, "fuzz1");
        vault.sweep(normPubkey);
        require(vault.cumulativeDeposit(normPubkey) == first, "fuzz2");
        if (second > 0) usdc.mint(dep, second);
        require(vault.cumulativeDeposit(normPubkey) == first + second, "fuzz3");
        vault.sweep(normPubkey);
        require(vault.cumulativeDeposit(normPubkey) == first + second, "fuzz4");
    }

    function testSweepAndWithdrawAtomic() public {
        bytes32 alice = keccak256("alice-atomic");
        bytes32 bob = keccak256("bob-atomic");
        usdc.mint(vault.depositAddress(alice), 6_000_000);
        usdc.mint(vault.depositAddress(bob), 5_000_000);
        require(usdc.balanceOf(address(vault)) == 0, "vault starts empty");

        bytes32[] memory keys = new bytes32[](2);
        keys[0] = alice;
        keys[1] = bob;
        bytes32 wid = keccak256("w-atomic-1");
        address recipient = address(0x4321);
        bytes memory sig = _signWithdraw(SIGNER_PK, wid, recipient, 10_000_000);

        vm.prank(address(0x9999));
        vault.sweepAndWithdraw(keys, wid, recipient, 10_000_000, sig);

        require(vault.used(wid), "used");
        require(usdc.balanceOf(recipient) == 10_000_000, "recipient paid");
        require(usdc.balanceOf(address(vault)) == 1_000_000, "vault remainder");
        require(vault.cumulativeDeposit(alice) == 6_000_000, "alice waterline");
        require(vault.cumulativeDeposit(bob) == 5_000_000, "bob waterline");
    }
}
