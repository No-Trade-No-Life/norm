// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {NormVault} from "../src/NormVault.sol";
import {NormCctpRouter} from "../src/NormCctpRouter.sol";

interface Vm {
    function addr(uint256 privateKey) external pure returns (address);
    function sign(uint256 privateKey, bytes32 digest) external pure returns (uint8 v, bytes32 r, bytes32 s);
    function prank(address msgSender) external;
    function expectRevert(bytes4 revertData) external;
    function chainId(uint256 newChainId) external;
}

contract MockCctpUSDC {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function approve(address spender, uint256 value) external returns (bool) {
        allowance[msg.sender][spender] = value;
        return true;
    }

    function transfer(address to, uint256 value) external returns (bool) {
        require(balanceOf[msg.sender] >= value, "insufficient");
        balanceOf[msg.sender] -= value;
        balanceOf[to] += value;
        return true;
    }

    function transferFrom(address from, address to, uint256 value) external returns (bool) {
        require(allowance[from][msg.sender] >= value, "allowance");
        require(balanceOf[from] >= value, "insufficient");
        allowance[from][msg.sender] -= value;
        balanceOf[from] -= value;
        balanceOf[to] += value;
        return true;
    }
}

contract MockTokenMessengerV2 {
    MockCctpUSDC public immutable usdc;

    uint256 public burnCount;
    uint256 public lastAmount;
    uint32 public lastDestinationDomain;
    bytes32 public lastMintRecipient;
    address public lastBurnToken;
    bytes32 public lastDestinationCaller;
    uint256 public lastMaxFee;
    uint32 public lastMinFinalityThreshold;
    bytes public lastHookData;
    bool public lastUsedHook;

    constructor(MockCctpUSDC usdc_) {
        usdc = usdc_;
    }

    function depositForBurn(
        uint256 amount,
        uint32 destinationDomain,
        bytes32 mintRecipient,
        address burnToken,
        bytes32 destinationCaller,
        uint256 maxFee,
        uint32 minFinalityThreshold
    ) external {
        require(usdc.transferFrom(msg.sender, address(this), amount), "pull");
        burnCount += 1;
        lastAmount = amount;
        lastDestinationDomain = destinationDomain;
        lastMintRecipient = mintRecipient;
        lastBurnToken = burnToken;
        lastDestinationCaller = destinationCaller;
        lastMaxFee = maxFee;
        lastMinFinalityThreshold = minFinalityThreshold;
        lastHookData = "";
        lastUsedHook = false;
    }

    function depositForBurnWithHook(
        uint256 amount,
        uint32 destinationDomain,
        bytes32 mintRecipient,
        address burnToken,
        bytes32 destinationCaller,
        uint256 maxFee,
        uint32 minFinalityThreshold,
        bytes calldata hookData
    ) external {
        require(usdc.transferFrom(msg.sender, address(this), amount), "pull");
        burnCount += 1;
        lastAmount = amount;
        lastDestinationDomain = destinationDomain;
        lastMintRecipient = mintRecipient;
        lastBurnToken = burnToken;
        lastDestinationCaller = destinationCaller;
        lastMaxFee = maxFee;
        lastMinFinalityThreshold = minFinalityThreshold;
        lastHookData = hookData;
        lastUsedHook = true;
    }
}

contract NormCctpRouterTest {
    Vm private constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    uint256 private constant SIGNER_PK = 0x1111111111111111111111111111111111111111111111111111111111111111;
    uint256 private constant OTHER_PK = 0x2222222222222222222222222222222222222222222222222222222222222222;

    bytes private constant FORWARD_HOOK = hex"636374702d666f72776172640000000000000000000000000000000000000000";

    MockCctpUSDC private usdc;
    NormVault private vault;
    MockTokenMessengerV2 private messenger;
    NormCctpRouter private router;
    address private signer;

    function setUp() public {
        vm.chainId(8453);
        signer = vm.addr(SIGNER_PK);
        usdc = new MockCctpUSDC();
        vault = new NormVault(address(usdc), signer);
        messenger = new MockTokenMessengerV2(usdc);
        router = new NormCctpRouter(address(vault), address(messenger));
    }

    function _signForRouter(uint256 pk, bytes32 withdrawId, uint256 amount) private view returns (bytes memory) {
        bytes32 digest = vault.hashWithdrawal(withdrawId, address(router), amount);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encodePacked(r, s, v);
    }

    function testWithdrawViaCctpWithForwardHook() public {
        usdc.mint(address(vault), 20_000_000);
        bytes32 salt = keccak256("cctp-1");
        uint32 dstDomain = 3; // Arbitrum
        bytes32 recipient = bytes32(uint256(uint160(address(0xBEEF))));
        uint256 amount = 9_990_000;
        uint256 maxFee = 85_000;
        uint32 minFinality = 1000;

        bytes32 wid = router.computeWithdrawId(salt, dstDomain, recipient, amount, maxFee, minFinality, FORWARD_HOOK);
        bytes memory sig = _signForRouter(SIGNER_PK, wid, amount);

        vm.prank(address(0x9999));
        router.withdrawViaCctp(salt, dstDomain, recipient, amount, maxFee, minFinality, FORWARD_HOOK, sig);

        require(router.routed(wid), "routed");
        require(vault.used(wid), "vault used");
        require(usdc.balanceOf(address(router)) == 0, "router holds zero");
        require(usdc.balanceOf(address(vault)) == 10_010_000, "vault remainder");
        require(usdc.balanceOf(address(messenger)) == amount, "messenger burned");
        require(messenger.burnCount() == 1, "burnCount");
        require(messenger.lastUsedHook(), "used hook");
        require(messenger.lastDestinationDomain() == dstDomain, "dstDomain");
        require(messenger.lastMintRecipient() == recipient, "mintRecipient");
        require(messenger.lastMaxFee() == maxFee, "maxFee");
        require(messenger.lastMinFinalityThreshold() == minFinality, "minFinality");
        require(keccak256(messenger.lastHookData()) == keccak256(FORWARD_HOOK), "hookData");

        // 重放拒绝
        vm.expectRevert(NormCctpRouter.AlreadyRouted.selector);
        router.withdrawViaCctp(salt, dstDomain, recipient, amount, maxFee, minFinality, FORWARD_HOOK, sig);
    }

    function testAntiGriefingDirectVaultWithdrawRecovery() public {
        usdc.mint(address(vault), 15_000_000);
        bytes32 salt = keccak256("cctp-grief");
        uint32 dstDomain = 2; // OP Mainnet
        bytes32 recipient = bytes32(uint256(uint160(address(0xCAFE))));
        uint256 amount = 5_000_000;
        uint256 maxFee = 70_000;
        uint32 minFinality = 1000;

        bytes32 wid = router.computeWithdrawId(salt, dstDomain, recipient, amount, maxFee, minFinality, FORWARD_HOOK);
        bytes memory sig = _signForRouter(SIGNER_PK, wid, amount);

        // 攻击者抢跑直接调 NormVault.withdraw 把钱先打进 Router
        vm.prank(address(0xBAD));
        vault.withdraw(wid, address(router), amount, sig);
        require(vault.used(wid), "vault marked used");
        require(usdc.balanceOf(address(router)) == amount, "funds parked in router");

        // Router 复验同一张支票后顺利完成 CCTP burn，资金绝不滞留
        vm.prank(address(0x9999));
        router.withdrawViaCctp(salt, dstDomain, recipient, amount, maxFee, minFinality, FORWARD_HOOK, sig);
        require(router.routed(wid), "routed after grief");
        require(usdc.balanceOf(address(router)) == 0, "router drained to messenger");
        require(usdc.balanceOf(address(messenger)) == amount, "messenger received");
    }

    function testTamperedParamsOrWrongSignerReverts() public {
        usdc.mint(address(vault), 20_000_000);
        bytes32 salt = keccak256("cctp-tamper");
        uint32 dstDomain = 7; // Polygon
        bytes32 recipient = bytes32(uint256(uint160(address(0x1234))));
        uint256 amount = 4_000_000;
        uint256 maxFee = 80_000;
        uint32 minFinality = 1000;

        bytes32 wid = router.computeWithdrawId(salt, dstDomain, recipient, amount, maxFee, minFinality, FORWARD_HOOK);
        bytes memory sig = _signForRouter(SIGNER_PK, wid, amount);

        // 篡改目标链 domain -> withdrawId 变化 -> NormVault 验签失败
        vm.expectRevert(NormVault.InvalidSignature.selector);
        router.withdrawViaCctp(salt, 3, recipient, amount, maxFee, minFinality, FORWARD_HOOK, sig);

        // 篡改收款人 -> NormVault 验签失败
        vm.expectRevert(NormVault.InvalidSignature.selector);
        router.withdrawViaCctp(salt, dstDomain, bytes32(uint256(uint160(address(0x9999)))), amount, maxFee, minFinality, FORWARD_HOOK, sig);

        // 错误签名人
        bytes memory badSig = _signForRouter(OTHER_PK, wid, amount);
        vm.expectRevert(NormVault.InvalidSignature.selector);
        router.withdrawViaCctp(salt, dstDomain, recipient, amount, maxFee, minFinality, FORWARD_HOOK, badSig);

        // maxFee >= amount 拒绝
        vm.expectRevert(NormCctpRouter.InvalidAmount.selector);
        router.withdrawViaCctp(salt, dstDomain, recipient, amount, amount, minFinality, FORWARD_HOOK, sig);
    }

    function testSweepAndWithdrawViaCctpAtomic() public {
        bytes32 alice = keccak256("alice-cctp");
        usdc.mint(vault.depositAddress(alice), 12_000_000);
        require(usdc.balanceOf(address(vault)) == 0, "vault empty");

        bytes32[] memory keys = new bytes32[](1);
        keys[0] = alice;

        bytes32 salt = keccak256("cctp-sweep");
        uint32 dstDomain = 3;
        bytes32 recipient = bytes32(uint256(uint160(address(0x4321))));
        uint256 amount = 10_000_000;
        uint256 maxFee = 90_000;
        uint32 minFinality = 1000;

        bytes32 wid = router.computeWithdrawId(salt, dstDomain, recipient, amount, maxFee, minFinality, FORWARD_HOOK);
        bytes memory sig = _signForRouter(SIGNER_PK, wid, amount);

        router.sweepAndWithdrawViaCctp(keys, salt, dstDomain, recipient, amount, maxFee, minFinality, FORWARD_HOOK, sig);

        require(router.routed(wid), "routed");
        require(usdc.balanceOf(address(messenger)) == amount, "burned");
        require(usdc.balanceOf(address(vault)) == 2_000_000, "vault kept remainder");
        require(usdc.balanceOf(address(router)) == 0, "router zero");
    }
}
