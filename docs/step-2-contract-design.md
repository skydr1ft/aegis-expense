# Step 2 — AegisExpense main contract (design)

Status: approved direction from the Aegis Expense roadmap; implemented in Step 2.

## Intent

One contract must carry a small team's whole confidential reimbursement flow on BNB Smart Chain while keeping the numbers encrypted with Zama FHEVM:

1. the owner configures an encrypted per-claim limit and an encrypted budget for each expense category;
2. an employee submits a claim with an encrypted amount and a public receipt hash;
3. a manager opens the claim for review and approves or rejects it;
4. the contract re-checks the encrypted amount against the category limit and remaining budget, reserves the approved amount from that budget, and stores the encrypted approval result;
5. an accountant triggers a confidential cUSDC (ERC-7984) payout; if the treasury is short, the encrypted outstanding amount stays in the claim and the accountant can top up and retry without any risk of double payment.

## Roles

| Role | Held by | Can do |
| --- | --- | --- |
| Owner (`owner()`, also `DEFAULT_ADMIN_ROLE`) | deployer / workspace owner | create policies, update limits, fund budgets, pause categories, grant/revoke roles, decrypt policy and claim handles (audit) |
| `MANAGER_ROLE` | reviewers | open a pending claim for review, approve or reject it; decrypt the claims they reviewed |
| `ACCOUNTANT_ROLE` | finance operator | call `payClaim` (and retry settlement); decrypt payment figures |
| `EMPLOYEE_ROLE` | team members | submit claims, cancel their own pending claims, decrypt their own claims |

The owner does **not** get manager or accountant powers implicitly. Managers cannot review their own claims. The public can read metadata (employee, category, receipt hash, status, timestamps, opaque handles) but cannot decrypt any handle.

## Data model

- `Policy { euint64 limit; euint64 remainingBudget; bool active; bool exists; uint64 updatedAt; }` keyed by `bytes32 category` (UI convention: right-padded ASCII label, e.g. `TRAVEL`).
- `Claim`:
  - public metadata: `employee`, `category`, `receiptHash`, `status`, `submittedAt`, `reviewedAt`, `paidAt`, `payoutAttempts`;
  - encrypted handles: `amount`, `policyCompliant` (snapshot at submission), `approvalEffective` (final manager+policiy+budget decision), `approvedAmount`, `outstandingAmount`, `paidAmount`, `paidInFull`.
- Status: `None → Pending → Approved / Rejected / Cancelled`, then `Approved → Settling` on the first payout attempt. `Settling` claims may be retried by the accountant.

## FHE flow and invariants

- All amount inputs are `euint64` encrypted in one batch per action, verified with `FHE.fromExternal(handle, inputProof)`.
- `createPolicy` and `updatePolicyLimit` store encrypted limits; `fundPolicy` adds an encrypted top-up with an overflow-safe encrypted add (wrapping is never stored).
- `submitClaim` stores `policyCompliant = (amount <= limit) && (amount <= remainingBudget)` at submission.
- `reviewClaim(id, true)` computes:
  - `approvalEffective = policyCompliant && (amount <= current limit) && (amount <= remainingBudget)`;
  - `approvedAmount = select(approvalEffective, amount, 0)`;
  - `remainingBudget = remainingBudget - approvedAmount` and stores it.
  This makes approvals safe when limits change or when several pending claims compete for the same budget.
- `reviewClaim(id, false)` writes encrypted zero / false handles and reserves nothing.
- `payClaim(id)`:
  - allowed on `Approved` (first attempt) or `Settling` (retry);
  - grants the token transient ACL on the encrypted outstanding amount (`FHE.allowTransient(amount, token)`), calls `token.confidentialTransfer(employee, outstanding)` and gets the encrypted amount actually transferred;
  - `remaining = outstanding - transferred`, `paidAmount += transferred`, `paidInFull = (remaining == 0)` — all encrypted and stored;
  - because `outstanding` is paid down, retrying after the treasury is funded cannot double-pay; after full settlement an extra attempt transfers 0.
- Status transitions depend only on public inputs (role checks, manager decision flag, existing status), never on clear values of encrypted handles.

## ACL access matrix

| Handle | Contract | Claimant | Owner | Reviewer | Accountant | Public |
| --- | --- | --- | --- | --- | --- | --- |
| `policy.limit`, `policy.remainingBudget` | yes | — | yes | — | — | no |
| `claim.amount` | yes | yes | yes | after `authorizeReview`/`reviewClaim` | at `payClaim` | no |
| `claim.policyCompliant` | yes | yes | yes | after `authorizeReview`/`reviewClaim` | — | no |
| `claim.approvalEffective`, `approvedAmount` | yes | yes | yes | yes | at `payClaim` | no |
| `claim.outstandingAmount`, `paidAmount`, `paidInFull` | yes | yes | yes | — | at `payClaim` | no |

## Settlement token

- Interface `IConfidentialToken` uses the ERC-7984 handle overload `confidentialTransfer(address to, euint64 amount) returns (euint64)`, matching the verified implementation behind BSC testnet `cUSDCMock` (`0xbD875FBC6048461f703691793049Da082CeF9e78`; implementation `0xc2200ccdB8900A7678F0223528536332c2496795`, verified on Sourcify, 22 Dec 2026).
- Local tests use `MockConfidentialUSDCMock`, a test-only contract mirroring the subset of ERC-7984 used here (including zero-transfer on insufficient balance and ACL checks). It is never deployed.
- Local Hardhat FHEVM tests are a cleartext simulation; tests assert contract outputs/events/ACL, not mock calldata privacy. Real confidentiality is demonstrated on BSC testnet.

## Out of scope for Step 2

- Ignition deployment module and testnet addresses (Step 3).
- Full role UIs and wallet flows (Step 4).
- Receipt image encryption/storage (Step 5).
- Demos, README polish, video flow (Step 6).
