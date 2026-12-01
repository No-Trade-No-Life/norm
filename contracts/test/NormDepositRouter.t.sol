// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {NormDepositRouter, NormUniversalSweeper} from "../src/NormDepositRouter.sol";

interface Vm {
    function prank(address msgSender) external;
    function expectRevert(bytes4 revertData) external;
    function chainId(uint256 newChainId) external;
    function etch(address target, bytes calldata newRuntimeBytecode) external;
}

contract MockDepositUSDC {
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

contract MockSpokeTokenMessenger {
    uint256 public burnCount;
    uint256 public lastAmount;
    uint32 public lastDestDomain;
    bytes32 public lastMintRecipient;
    address public lastBurnToken;
    bytes32 public lastDestCaller;
    uint256 public lastMaxFee;
    uint32 public lastMinFinality;

    function depositForBurn(
        uint256 amount,
        uint32 destinationDomain,
        bytes32 mintRecipient,
        address burnToken,
        bytes32 destinationCaller,
        uint256 maxFee,
        uint32 minFinalityThreshold
    ) external {
        require(MockDepositUSDC(burnToken).transferFrom(msg.sender, address(this), amount), "pull");
        burnCount += 1;
        lastAmount = amount;
        lastDestDomain = destinationDomain;
        lastMintRecipient = mintRecipient;
        lastBurnToken = burnToken;
        lastDestCaller = destinationCaller;
        lastMaxFee = maxFee;
        lastMinFinality = minFinalityThreshold;
    }
}

contract MockCreate2Factory {
    function deploy(bytes32 salt, bytes memory creationCode) external returns (address deployed) {
        assembly {
            deployed := create2(0, add(creationCode, 0x20), mload(creationCode), salt)
        }
        require(deployed != address(0), "create2 failed");
    }
}

contract NormDepositRouterTest {
    Vm private constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    address private constant USDC_BASE = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    address private constant USDC_ARB = 0xaf88d065e77c8cC2239327C5EDb3A432268e5831;
    address private constant USDC_OP = 0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85;
    address private constant USDC_POLYGON = 0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359;
    address private constant BASE_VAULT = 0xfa43B9c0202252Ab397F5AcFD7a67Ac807878fD8;
    address private constant TOKEN_MESSENGER = 0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d;

    NormDepositRouter private router;

    function setUp() public {
        MockCreate2Factory factory = new MockCreate2Factory();
        router = NormDepositRouter(
            factory.deploy(keccak256("NORM_DEPOSIT_ROUTER_V1"), type(NormDepositRouter).creationCode)
        );
        MockDepositUSDC usdcImpl = new MockDepositUSDC();
        vm.etch(USDC_BASE, address(usdcImpl).code);
        vm.etch(USDC_ARB, address(usdcImpl).code);
        vm.etch(USDC_OP, address(usdcImpl).code);
        vm.etch(USDC_POLYGON, address(usdcImpl).code);

        MockSpokeTokenMessenger tmImpl = new MockSpokeTokenMessenger();
        vm.etch(TOKEN_MESSENGER, address(tmImpl).code);
    }

    function testUnifiedDepositAddressIdenticalAcrossAllEvmChains() public {
        bytes32 alice = keccak256("alice-unified-evm");

        vm.chainId(8453);
        address baseAddr = router.depositAddress(alice);
        require(router.usdc() == USDC_BASE, "base usdc");

        vm.chainId(42161);
        address arbAddr = router.depositAddress(alice);
        require(router.usdc() == USDC_ARB, "arb usdc");

        vm.chainId(10);
        address opAddr = router.depositAddress(alice);
        require(router.usdc() == USDC_OP, "op usdc");

        vm.chainId(137);
        address polyAddr = router.depositAddress(alice);
        require(router.usdc() == USDC_POLYGON, "poly usdc");

        require(baseAddr == arbAddr && arbAddr == opAddr && opAddr == polyAddr, "unified address must match");
    }

    function testBaseSweepBatchForwardsDirectlyToBaseVault() public {
        vm.chainId(8453);
        bytes32 alice = keccak256("alice-base");
        bytes32 bob = keccak256("bob-base");
        address aliceAddr = router.depositAddress(alice);
        address bobAddr = router.depositAddress(bob);

        MockDepositUSDC(USDC_BASE).mint(aliceAddr, 12_000_000);
        MockDepositUSDC(USDC_BASE).mint(bobAddr, 8_000_000);

        (uint256 sweptBefore, uint256 unsweptBefore) = router.depositState(alice);
        require(sweptBefore == 0 && unsweptBefore == 12_000_000, "before sweep");

        bytes32[] memory keys = new bytes32[](2);
        keys[0] = alice;
        keys[1] = bob;

        vm.prank(address(0x9999));
        uint256 total = router.sweepBatch(keys);
        require(total == 20_000_000, "total swept");
        require(MockDepositUSDC(USDC_BASE).balanceOf(BASE_VAULT) == 20_000_000, "vault received");
        require(MockDepositUSDC(USDC_BASE).balanceOf(address(router)) == 0, "router empty");

        (uint256 sweptAfter, uint256 unsweptAfter) = router.depositState(alice);
        require(sweptAfter == 12_000_000 && unsweptAfter == 0, "monotonic after sweep");
        require(router.cumulativeDeposit(alice) == 12_000_000, "cumulative unchanged");

        // Sweeper 拒绝非工厂调用
        vm.prank(address(0xBAD));
        vm.expectRevert(NormUniversalSweeper.OnlyFactory.selector);
        NormUniversalSweeper(aliceAddr).sweep(USDC_BASE);
    }

    function testSpokeSweepBatchBurnsViaCctpStandardZeroFeeToBaseVault() public {
        vm.chainId(42161); // Arbitrum
        bytes32 alice = keccak256("alice-arb");
        bytes32 bob = keccak256("bob-arb");
        address aliceAddr = router.depositAddress(alice);
        address bobAddr = router.depositAddress(bob);

        MockDepositUSDC(USDC_ARB).mint(aliceAddr, 30_000_000);
        MockDepositUSDC(USDC_ARB).mint(bobAddr, 25_000_000);

        bytes32[] memory keys = new bytes32[](2);
        keys[0] = alice;
        keys[1] = bob;

        vm.prank(address(0x9999));
        uint256 total = router.sweepBatch(keys);
        require(total == 55_000_000, "total burned");
        require(MockDepositUSDC(USDC_ARB).balanceOf(address(router)) == 0, "router zero");
        require(MockDepositUSDC(USDC_ARB).balanceOf(TOKEN_MESSENGER) == 55_000_000, "messenger pulled");

        MockSpokeTokenMessenger tm = MockSpokeTokenMessenger(TOKEN_MESSENGER);
        require(tm.burnCount() == 1, "burn count");
        require(tm.lastAmount() == 55_000_000, "burn amount");
        require(tm.lastDestDomain() == 6, "base domain 6");
        require(tm.lastMintRecipient() == bytes32(uint256(uint160(BASE_VAULT))), "mint recipient base vault");
        require(tm.lastBurnToken() == USDC_ARB, "burn token arb usdc");
        require(tm.lastDestCaller() == bytes32(0), "permissionless dest caller");
        require(tm.lastMaxFee() == 0, "zero max fee");
        require(tm.lastMinFinality() == 2000, "standard finality 2000");

        require(router.cumulativeDeposit(alice) == 30_000_000, "alice monotonic");
        require(router.cumulativeDeposit(bob) == 25_000_000, "bob monotonic");
    }

    function testUnsupportedChainReverts() public {
        vm.chainId(56); // BSC
        vm.expectRevert(NormDepositRouter.UnsupportedChain.selector);
        router.usdc();
    }
}
