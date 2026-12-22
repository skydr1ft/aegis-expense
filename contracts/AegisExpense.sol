// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import { FHE, ebool, euint64, externalEuint64 } from "@fhevm/solidity/lib/FHE.sol";
import { ZamaBscConfig } from "@fhevm/solidity/config/ZamaConfig.sol";
import { AccessControl } from "@openzeppelin/contracts/access/AccessControl.sol";
import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { ReentrancyGuard } from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

import { IConfidentialToken } from "./interfaces/IConfidentialToken.sol";

/// @title AegisExpense
/// @notice Confidential expense reimbursement for small teams on BNB Smart Chain.
/// @dev Category limits, category budgets, claim amounts, approval decisions, budget
///      reservations and cUSDC settlement amounts are encrypted with Zama FHEVM. The chain
///      only sees metadata (claimant, category, receipt hash, status, timestamps) and opaque
///      ciphertext handles. See docs/step-2-contract-design.md for the access matrix and flow.
contract AegisExpense is ZamaBscConfig, AccessControl, Ownable, ReentrancyGuard {
    bytes32 public constant MANAGER_ROLE = keccak256("MANAGER_ROLE");
    bytes32 public constant ACCOUNTANT_ROLE = keccak256("ACCOUNTANT_ROLE");
    bytes32 public constant EMPLOYEE_ROLE = keccak256("EMPLOYEE_ROLE");

    enum ClaimStatus {
        None,
        Pending,
        Approved,
        Rejected,
        Cancelled,
        Settling
    }

    struct Policy {
        euint64 limit;
        euint64 remainingBudget;
        bool active;
        bool exists;
        uint64 updatedAt;
    }

    struct Claim {
        address employee;
        bytes32 category;
        bytes32 receiptHash;
        ClaimStatus status;
        uint64 submittedAt;
        uint64 reviewedAt;
        uint64 paidAt;
        uint32 payoutAttempts;
        euint64 amount;
        ebool policyCompliant;
        ebool approvalEffective;
        euint64 approvedAmount;
        euint64 outstandingAmount;
        euint64 paidAmount;
        ebool paidInFull;
    }

    /// @notice Confidential cUSDC token used for reimbursements (cUSDCMock on BSC testnet).
    IConfidentialToken public immutable token;

    /// @notice Number of claims ever submitted; claim IDs start at 1.
    uint256 public claimCount;

    mapping(bytes32 category => Policy) private _policies;
    mapping(uint256 claimId => Claim) private _claims;

    event PolicyCreated(
        bytes32 indexed category,
        bytes32 limitHandle,
        bytes32 remainingBudgetHandle
    );
    event PolicyLimitUpdated(bytes32 indexed category, bytes32 limitHandle);
    event PolicyFunded(bytes32 indexed category, bytes32 addedHandle, bytes32 remainingBudgetHandle);
    event PolicyActiveChanged(bytes32 indexed category, bool active);

    event ClaimSubmitted(
        uint256 indexed claimId,
        address indexed employee,
        bytes32 indexed category,
        bytes32 receiptHash,
        bytes32 amountHandle,
        bytes32 complianceHandle
    );
    event ClaimCancelled(uint256 indexed claimId, address indexed employee);
    event ReviewAccessGranted(uint256 indexed claimId, address indexed manager);
    event ClaimReviewed(
        uint256 indexed claimId,
        address indexed manager,
        bool approve,
        bytes32 approvalEffectiveHandle,
        bytes32 approvedAmountHandle,
        bytes32 remainingBudgetHandle
    );
    event ClaimPaid(
        uint256 indexed claimId,
        address indexed accountant,
        address indexed employee,
        bytes32 transferredHandle,
        bytes32 outstandingHandle,
        bytes32 paidInFullHandle,
        uint32 payoutAttempts
    );

    error ZeroAddress();
    error InvalidCategory();
    error InvalidReceiptHash();
    error PolicyAlreadyExists(bytes32 category);
    error PolicyNotFound(bytes32 category);
    error PolicyNotActive(bytes32 category);
    error ClaimNotFound(uint256 claimId);
    error ClaimNotPending(uint256 claimId, ClaimStatus status);
    error ClaimNotPayable(uint256 claimId, ClaimStatus status);
    error NotClaimOwner(uint256 claimId, address caller);
    error SelfReviewNotAllowed(uint256 claimId);

    constructor(IConfidentialToken token_) Ownable(msg.sender) {
        if (address(token_) == address(0)) revert ZeroAddress();
        token = token_;
        // OpenZeppelin AccessControl 5.x does not grant DEFAULT_ADMIN_ROLE automatically.
        _grantRole(DEFAULT_ADMIN_ROLE, msg.sender);
    }

    // ---------------------------------------------------------------------
    // Owner: encrypted policies
    // ---------------------------------------------------------------------

    /// @notice Creates an active policy for a new category.
    /// @param category Right-padded ASCII label (for example "TRAVEL") or any non-zero id.
    /// @param encryptedLimit Encrypted per-claim limit.
    /// @param encryptedBudget Encrypted starting category budget; both encrypted values share `inputProof`.
    function createPolicy(
        bytes32 category,
        externalEuint64 encryptedLimit,
        externalEuint64 encryptedBudget,
        bytes calldata inputProof
    ) external onlyOwner {
        if (category == bytes32(0)) revert InvalidCategory();
        if (_policies[category].exists) revert PolicyAlreadyExists(category);

        euint64 limit = FHE.fromExternal(encryptedLimit, inputProof);
        euint64 budget = FHE.fromExternal(encryptedBudget, inputProof);

        FHE.allowThis(limit);
        FHE.allow(limit, owner());
        FHE.allowThis(budget);
        FHE.allow(budget, owner());

        _policies[category] = Policy({
            limit: limit,
            remainingBudget: budget,
            active: true,
            exists: true,
            updatedAt: uint64(block.timestamp)
        });

        emit PolicyCreated(category, FHE.toBytes32(limit), FHE.toBytes32(budget));
    }

    /// @notice Replaces a category's encrypted per-claim limit. Pending claims are re-checked
    ///         against the current limit when they are reviewed.
    function updatePolicyLimit(
        bytes32 category,
        externalEuint64 encryptedLimit,
        bytes calldata inputProof
    ) external onlyOwner {
        Policy storage policy = _policies[category];
        if (!policy.exists) revert PolicyNotFound(category);

        euint64 limit = FHE.fromExternal(encryptedLimit, inputProof);
        FHE.allowThis(limit);
        FHE.allow(limit, owner());
        policy.limit = limit;
        policy.updatedAt = uint64(block.timestamp);

        emit PolicyLimitUpdated(category, FHE.toBytes32(limit));
    }

    /// @notice Adds an encrypted top-up to a category's remaining budget.
    /// @dev An overflow leaves the budget unchanged instead of wrapping modulo 2^64.
    function fundPolicy(
        bytes32 category,
        externalEuint64 encryptedAmount,
        bytes calldata inputProof
    ) external onlyOwner {
        Policy storage policy = _policies[category];
        if (!policy.exists) revert PolicyNotFound(category);

        euint64 added = FHE.fromExternal(encryptedAmount, inputProof);
        euint64 current = policy.remainingBudget;
        euint64 sum = FHE.add(current, added);
        ebool fits = FHE.ge(sum, current);
        euint64 updated = FHE.select(fits, sum, current);

        FHE.allowThis(updated);
        FHE.allow(updated, owner());
        policy.remainingBudget = updated;
        policy.updatedAt = uint64(block.timestamp);

        emit PolicyFunded(category, FHE.toBytes32(added), FHE.toBytes32(updated));
    }

    /// @notice Opens or closes a category for new claims. Closing keeps the remaining budget.
    function setPolicyActive(bytes32 category, bool active) external onlyOwner {
        Policy storage policy = _policies[category];
        if (!policy.exists) revert PolicyNotFound(category);
        policy.active = active;
        policy.updatedAt = uint64(block.timestamp);
        emit PolicyActiveChanged(category, active);
    }

    // ---------------------------------------------------------------------
    // Employee: claims
    // ---------------------------------------------------------------------

    /// @notice Submits a confidential expense claim in an active category.
    /// @param receiptHash Public content reference for the receipt (must be non-zero).
    /// @return claimId Monotonic claim identifier.
    function submitClaim(
        bytes32 category,
        externalEuint64 encryptedAmount,
        bytes calldata inputProof,
        bytes32 receiptHash
    ) external onlyRole(EMPLOYEE_ROLE) returns (uint256 claimId) {
        if (category == bytes32(0)) revert InvalidCategory();
        if (receiptHash == bytes32(0)) revert InvalidReceiptHash();

        Policy storage policy = _policies[category];
        if (!policy.active) revert PolicyNotActive(category);

        euint64 amount = FHE.fromExternal(encryptedAmount, inputProof);
        ebool policyCompliant = FHE.and(
            FHE.le(amount, policy.limit),
            FHE.le(amount, policy.remainingBudget)
        );

        FHE.allowThis(amount);
        FHE.allow(amount, msg.sender);
        FHE.allow(amount, owner());
        FHE.allowThis(policyCompliant);
        FHE.allow(policyCompliant, msg.sender);
        FHE.allow(policyCompliant, owner());

        claimId = ++claimCount;
        Claim storage claim = _claims[claimId];
        claim.employee = msg.sender;
        claim.category = category;
        claim.receiptHash = receiptHash;
        claim.status = ClaimStatus.Pending;
        claim.submittedAt = uint64(block.timestamp);
        claim.amount = amount;
        claim.policyCompliant = policyCompliant;

        emit ClaimSubmitted(
            claimId,
            msg.sender,
            category,
            receiptHash,
            FHE.toBytes32(amount),
            FHE.toBytes32(policyCompliant)
        );
    }

    /// @notice Cancels the caller's own pending claim. Nothing has been reserved yet.
    function cancelClaim(uint256 claimId) external {
        Claim storage claim = _claims[claimId];
        if (claim.employee == address(0)) revert ClaimNotFound(claimId);
        if (claim.employee != msg.sender) revert NotClaimOwner(claimId, msg.sender);
        if (claim.status != ClaimStatus.Pending) revert ClaimNotPending(claimId, claim.status);

        claim.status = ClaimStatus.Cancelled;
        emit ClaimCancelled(claimId, msg.sender);
    }

    // ---------------------------------------------------------------------
    // Manager: review
    // ---------------------------------------------------------------------

    /// @notice Lets a manager decrypt a pending claim's amount and compliance flag before deciding.
    /// @dev Does not change the claim status. The decision happens in `reviewClaim`.
    function authorizeReview(uint256 claimId) external onlyRole(MANAGER_ROLE) {
        Claim storage claim = _claims[claimId];
        if (claim.employee == address(0)) revert ClaimNotFound(claimId);
        if (claim.status != ClaimStatus.Pending) revert ClaimNotPending(claimId, claim.status);
        if (claim.employee == msg.sender) revert SelfReviewNotAllowed(claimId);

        FHE.allow(claim.amount, msg.sender);
        FHE.allow(claim.policyCompliant, msg.sender);
        emit ReviewAccessGranted(claimId, msg.sender);
    }

    /// @notice Approves or rejects a pending claim. On approval the contract re-checks the
    ///         encrypted amount against the current limit and remaining budget, then reserves
    ///         the approved amount from that category's budget.
    function reviewClaim(uint256 claimId, bool approve) external onlyRole(MANAGER_ROLE) {
        Claim storage claim = _claims[claimId];
        if (claim.employee == address(0)) revert ClaimNotFound(claimId);
        if (claim.status != ClaimStatus.Pending) revert ClaimNotPending(claimId, claim.status);
        if (claim.employee == msg.sender) revert SelfReviewNotAllowed(claimId);

        claim.reviewedAt = uint64(block.timestamp);
        Policy storage policy = _policies[claim.category];

        if (approve) {
            _approveClaim(claim, policy);
        } else {
            _rejectClaim(claim, policy);
        }

        // The reviewer may decrypt the decision and the numbers behind it after this call.
        FHE.allow(claim.amount, msg.sender);
        FHE.allow(claim.policyCompliant, msg.sender);
        FHE.allow(claim.approvalEffective, msg.sender);
        FHE.allow(claim.approvedAmount, msg.sender);

        emit ClaimReviewed(
            claimId,
            msg.sender,
            approve,
            FHE.toBytes32(claim.approvalEffective),
            FHE.toBytes32(claim.approvedAmount),
            FHE.toBytes32(policy.remainingBudget)
        );
    }

    // ---------------------------------------------------------------------
    // Accountant: confidential settlement
    // ---------------------------------------------------------------------

    /// @notice Pays the outstanding approved amount to the employee in confidential cUSDC.
    /// @dev Safe to call on both `Approved` and `Settling` claims. The claim tracks an encrypted
    ///      outstanding amount, so a retry after treasury top-up pays only what is still owed;
    ///      calling again after full settlement transfers an encrypted zero.
    /// @return transferred The encrypted amount actually moved by the token this attempt.
    function payClaim(uint256 claimId) external onlyRole(ACCOUNTANT_ROLE) nonReentrant returns (euint64) {
        Claim storage claim = _claims[claimId];
        if (claim.employee == address(0)) revert ClaimNotFound(claimId);

        ClaimStatus currentStatus = claim.status;
        if (currentStatus != ClaimStatus.Approved && currentStatus != ClaimStatus.Settling) {
            revert ClaimNotPayable(claimId, currentStatus);
        }
        if (currentStatus == ClaimStatus.Approved) {
            claim.status = ClaimStatus.Settling;
            claim.paidAt = uint64(block.timestamp);
        }
        claim.payoutAttempts += 1;

        euint64 outstanding = claim.outstandingAmount;
        FHE.allow(outstanding, msg.sender);
        FHE.allow(outstanding, owner());
        // The token contract runs FHE operations on this handle, so it needs transient ACL access.
        FHE.allowTransient(outstanding, address(token));
        euint64 transferred = token.confidentialTransfer(claim.employee, outstanding);

        euint64 remaining = FHE.sub(outstanding, transferred);
        euint64 paidTotal = FHE.add(claim.paidAmount, transferred);
        ebool paidInFull = FHE.eq(remaining, FHE.asEuint64(0));

        claim.outstandingAmount = remaining;
        claim.paidAmount = paidTotal;
        claim.paidInFull = paidInFull;

        FHE.allowThis(remaining);
        FHE.allow(remaining, msg.sender);
        FHE.allow(remaining, claim.employee);
        FHE.allow(remaining, owner());

        FHE.allowThis(paidTotal);
        FHE.allow(paidTotal, msg.sender);
        FHE.allow(paidTotal, claim.employee);
        FHE.allow(paidTotal, owner());

        FHE.allowThis(paidInFull);
        FHE.allow(paidInFull, msg.sender);
        FHE.allow(paidInFull, claim.employee);
        FHE.allow(paidInFull, owner());

        // `transferred` is returned by the token and may alias a token balance handle.
        // Only the accountant gets ACL on it; owner/employee decrypt our fresh derived
        // handles (`paidAmount`, `outstandingAmount`, `paidInFull`) instead.
        FHE.allow(transferred, msg.sender);
        FHE.allow(claim.approvedAmount, msg.sender);
        FHE.allow(claim.approvedAmount, claim.employee);
        FHE.allow(claim.approvedAmount, owner());
        FHE.allow(claim.amount, msg.sender);

        emit ClaimPaid(
            claimId,
            msg.sender,
            claim.employee,
            FHE.toBytes32(transferred),
            FHE.toBytes32(remaining),
            FHE.toBytes32(paidInFull),
            claim.payoutAttempts
        );

        return transferred;
    }

    // ---------------------------------------------------------------------
    // Views (handles are public; plaintext values stay gated by the FHE ACL)
    // ---------------------------------------------------------------------

    function getPolicy(
        bytes32 category
    ) external view returns (euint64 limit, euint64 remainingBudget, bool active, bool exists) {
        Policy storage policy = _policies[category];
        return (policy.limit, policy.remainingBudget, policy.active, policy.exists);
    }

    function getClaimMeta(
        uint256 claimId
    )
        external
        view
        returns (
            address employee,
            bytes32 category,
            bytes32 receiptHash,
            ClaimStatus status,
            uint64 submittedAt,
            uint64 reviewedAt,
            uint64 paidAt,
            uint32 payoutAttempts
        )
    {
        Claim storage claim = _claims[claimId];
        if (claim.employee == address(0)) revert ClaimNotFound(claimId);
        return (
            claim.employee,
            claim.category,
            claim.receiptHash,
            claim.status,
            claim.submittedAt,
            claim.reviewedAt,
            claim.paidAt,
            claim.payoutAttempts
        );
    }

    function getClaimHandles(
        uint256 claimId
    )
        external
        view
        returns (
            euint64 amount,
            ebool policyCompliant,
            ebool approvalEffective,
            euint64 approvedAmount,
            euint64 outstandingAmount,
            euint64 paidAmount,
            ebool paidInFull
        )
    {
        Claim storage claim = _claims[claimId];
        if (claim.employee == address(0)) revert ClaimNotFound(claimId);
        return (
            claim.amount,
            claim.policyCompliant,
            claim.approvalEffective,
            claim.approvedAmount,
            claim.outstandingAmount,
            claim.paidAmount,
            claim.paidInFull
        );
    }

    // ---------------------------------------------------------------------
    // Internal
    // ---------------------------------------------------------------------

    function _approveClaim(Claim storage claim, Policy storage policy) private {
        ebool no = FHE.asEbool(false);
        euint64 zero = FHE.asEuint64(0);

        // Re-check both policy dimensions at approval time: a limit may have changed or an
        // earlier-approved claim may already have consumed part of this category's budget.
        ebool withinCurrentLimit = FHE.le(claim.amount, policy.limit);
        ebool withinCurrentBudget = FHE.le(claim.amount, policy.remainingBudget);
        ebool effective = FHE.and(
            claim.policyCompliant,
            FHE.and(withinCurrentLimit, withinCurrentBudget)
        );
        euint64 approvedAmount = FHE.select(effective, claim.amount, zero);
        euint64 newBudget = FHE.sub(policy.remainingBudget, approvedAmount);

        claim.approvalEffective = effective;
        claim.approvedAmount = approvedAmount;
        claim.outstandingAmount = approvedAmount;
        claim.paidAmount = zero;
        claim.paidInFull = no;
        claim.status = ClaimStatus.Approved;
        policy.remainingBudget = newBudget;

        FHE.allowThis(effective);
        FHE.allow(effective, owner());
        FHE.allow(effective, claim.employee);
        FHE.allowThis(no);
        FHE.allow(no, owner());
        FHE.allow(no, claim.employee);
        FHE.allowThis(approvedAmount);
        FHE.allow(approvedAmount, owner());
        FHE.allow(approvedAmount, claim.employee);
        FHE.allowThis(zero);
        FHE.allow(zero, owner());
        FHE.allow(zero, claim.employee);
        FHE.allowThis(newBudget);
        FHE.allow(newBudget, owner());
    }

    function _rejectClaim(Claim storage claim, Policy storage policy) private {
        ebool no = FHE.asEbool(false);
        euint64 zero = FHE.asEuint64(0);

        claim.approvalEffective = no;
        claim.approvedAmount = zero;
        claim.outstandingAmount = zero;
        claim.paidAmount = zero;
        claim.paidInFull = no;
        claim.status = ClaimStatus.Rejected;

        FHE.allowThis(no);
        FHE.allow(no, owner());
        FHE.allow(no, claim.employee);
        FHE.allowThis(zero);
        FHE.allow(zero, owner());
        FHE.allow(zero, claim.employee);

        // The budget handle is unchanged; no new ACL grant is required for it.
        policy.updatedAt = uint64(block.timestamp);
    }
}
