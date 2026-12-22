import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { network } from 'hardhat';
import { decodeEventLog, keccak256, stringToHex, zeroHash } from 'viem';

const TRAVEL = stringToHex('TRAVEL', { size: 32 });
const MEALS = stringToHex('MEALS', { size: 32 });
const RECEIPT_1 = keccak256(stringToHex('receipt-1'));
const RECEIPT_2 = keccak256(stringToHex('receipt-2'));
const ROLE_MANAGER = keccak256(stringToHex('MANAGER_ROLE'));
const ROLE_ACCOUNTANT = keccak256(stringToHex('ACCOUNTANT_ROLE'));
const ROLE_EMPLOYEE = keccak256(stringToHex('EMPLOYEE_ROLE'));
const MAX_UINT64 = (1n << 64n) - 1n;

const CLAIM_PENDING = 1;
const CLAIM_APPROVED = 2;
const CLAIM_REJECTED = 3;
const CLAIM_CANCELLED = 4;
const CLAIM_SETTLING = 5;

describe('AegisExpense (FHEVM cleartext local stack)', async function () {
  const { fhevm, viem } = await network.create();
  const [owner, manager, accountant, alice, bob, outsider] = await viem.getWalletClients();
  const publicClient = await viem.getPublicClient();

  type Wallet = (typeof owner);
  type Address = `0x${string}`;
  type Hex = `0x${string}`;

  async function encryptValues(
    contractAddress: Address,
    userAddress: Address,
    values: bigint[],
  ): Promise<{ handles: Hex[]; inputProof: Hex }> {
    const result = await fhevm.client.encryptValues({
      values: values.map((value) => ({ type: 'euint64' as const, value })),
      contractAddress,
      userAddress,
    });
    return { handles: result.encryptedValues, inputProof: result.inputProof };
  }

  async function encryptOne(
    contractAddress: Address,
    userAddress: Address,
    value: bigint,
  ): Promise<{ handle: Hex; inputProof: Hex }> {
    const { handles, inputProof } = await encryptValues(contractAddress, userAddress, [value]);
    const handle = handles[0];
    assert.ok(handle, 'expected one encrypted handle');
    return { handle, inputProof };
  }

  async function decrypt64(handle: Hex, contractAddress: Address, userAddress: Address) {
    return fhevm.helpers.decryptUint64({
      euint64: handle,
      contractAddress,
      userAddress,
    });
  }

  async function decryptFlag(handle: Hex, contractAddress: Address, userAddress: Address) {
    return fhevm.helpers.decryptBool({
      ebool: handle,
      contractAddress,
      userAddress,
    });
  }

  async function setup() {
    const token = await viem.deployContract('MockConfidentialUSDCMock');
    const expense = await viem.deployContract('AegisExpense', [token.address]);
    await expense.write.grantRole([ROLE_MANAGER, manager.account.address], { account: owner.account });
    await expense.write.grantRole([ROLE_ACCOUNTANT, accountant.account.address], {
      account: owner.account,
    });
    await expense.write.grantRole([ROLE_EMPLOYEE, alice.account.address], { account: owner.account });
    await expense.write.grantRole([ROLE_EMPLOYEE, bob.account.address], { account: owner.account });
    return { token, expense };
  }

  async function createPolicy(
    expense: any,
    limit: bigint,
    budget: bigint,
    category: Hex = TRAVEL,
  ): Promise<Hex> {
    const { handles, inputProof } = await encryptValues(expense.address, owner.account.address, [
      limit,
      budget,
    ]);
    return expense.write.createPolicy([category, handles[0], handles[1], inputProof], {
      account: owner.account,
    });
  }

  async function submitClaim(
    expense: any,
    employee: Wallet,
    amount: bigint,
    options: { category?: Hex; receipt?: Hex } = {},
  ): Promise<bigint> {
    const { handle, inputProof } = await encryptOne(
      expense.address,
      employee.account.address,
      amount,
    );
    await expense.write.submitClaim(
      [options.category ?? TRAVEL, handle, inputProof, options.receipt ?? RECEIPT_1],
      { account: employee.account },
    );
    return (await expense.read.claimCount()) as bigint;
  }

  async function claimMeta(expense: any, claimId: bigint) {
    const [employee, category, receiptHash, status, submittedAt, reviewedAt, paidAt, payoutAttempts] =
      await expense.read.getClaimMeta([claimId]);
    return {
      employee: employee as Address,
      category: category as Hex,
      receiptHash: receiptHash as Hex,
      status: status as number,
      submittedAt: submittedAt as bigint,
      reviewedAt: reviewedAt as bigint,
      paidAt: paidAt as bigint,
      payoutAttempts: payoutAttempts as number,
    };
  }

  async function claimHandles(expense: any, claimId: bigint) {
    const [amount, compliant, effective, approved, outstanding, paid, paidInFull] =
      await expense.read.getClaimHandles([claimId]);
    return {
      amount: amount as Hex,
      compliant: compliant as Hex,
      effective: effective as Hex,
      approved: approved as Hex,
      outstanding: outstanding as Hex,
      paid: paid as Hex,
      paidInFull: paidInFull as Hex,
    };
  }

  async function review(expense: any, reviewer: Wallet, claimId: bigint, approve: boolean) {
    return expense.write.reviewClaim([claimId, approve], { account: reviewer.account });
  }

  async function mintTreasury(token: any, expense: any, amount: bigint) {
    return token.write.mint([expense.address, amount], { account: owner.account });
  }

  async function singleExpenseEvent(expense: any, txHash: Hex, eventName: string) {
    const receipt = await publicClient.waitForTransactionReceipt({ hash: txHash });
    const ownLogs = receipt.logs.filter(
      (log: any) => log.address.toLowerCase() === expense.address.toLowerCase(),
    );
    assert.equal(ownLogs.length, 1, `${eventName} should be the only AegisExpense event`);
    return decodeEventLog({
      abi: expense.abi,
      eventName,
      data: ownLogs[0].data,
      topics: ownLogs[0].topics,
    }) as { args: Record<string, any> };
  }

  // -------------------------------------------------------------------
  // Policies
  // -------------------------------------------------------------------

  it('creates an encrypted category policy that only the owner can decrypt', async function () {
    const { expense } = await setup();
    const hash = await createPolicy(expense, 500n, 1000n);

    const [limitHandle, budgetHandle, active, exists] = await expense.read.getPolicy([TRAVEL]);
    assert.equal(active, true);
    assert.equal(exists, true);
    assert.match(limitHandle, /^0x[0-9a-f]{64}$/i);
    assert.match(budgetHandle, /^0x[0-9a-f]{64}$/i);
    assert.notEqual(BigInt(limitHandle), 500n);
    assert.notEqual(BigInt(budgetHandle), 1000n);

    assert.equal(await decrypt64(limitHandle, expense.address, owner.account.address), 500n);
    assert.equal(await decrypt64(budgetHandle, expense.address, owner.account.address), 1000n);

    // Policy numbers are not readable by anyone else.
    await assert.rejects(decrypt64(limitHandle, expense.address, manager.account.address));
    await assert.rejects(decrypt64(budgetHandle, expense.address, accountant.account.address));
    await assert.rejects(decrypt64(budgetHandle, expense.address, outsider.account.address));

    // The event carries opaque handles, never the clear limit or budget.
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    const ownLog = receipt.logs.find(
      (log: any) => log.address.toLowerCase() === expense.address.toLowerCase(),
    );
    assert.ok(ownLog);
    const data = ownLog.data.toLowerCase();
    assert.equal(BigInt(`0x${data.slice(2, 66)}`), BigInt(limitHandle));
    assert.equal(BigInt(`0x${data.slice(66, 130)}`), BigInt(budgetHandle));
    assert.notEqual(BigInt(`0x${data.slice(2, 66)}`), 500n);
    assert.notEqual(BigInt(`0x${data.slice(66, 130)}`), 1000n);

    // A policy is create-once; repeat creation and non-owner calls revert.
    await assert.rejects(createPolicy(expense, 500n, 1000n));
    await createPolicy(expense, 100n, 100n, MEALS); // another category is still free
    await assert.rejects(expense.write.setPolicyActive([TRAVEL, false], { account: manager.account }));

    const zeroInput = await encryptValues(expense.address, owner.account.address, [10n, 20n]);
    await assert.rejects(
      expense.write.createPolicy([zeroHash, zeroInput.handles[0], zeroInput.handles[1], zeroInput.inputProof], {
        account: owner.account,
      }),
    );
  });

  it('updates a policy limit and funds its budget with encrypted inputs', async function () {
    const { expense } = await setup();
    await createPolicy(expense, 500n, 1000n);

    const newLimit = await encryptOne(expense.address, owner.account.address, 300n);
    await expense.write.updatePolicyLimit([TRAVEL, newLimit.handle, newLimit.inputProof], {
      account: owner.account,
    });
    const topUp = await encryptOne(expense.address, owner.account.address, 250n);
    await expense.write.fundPolicy([TRAVEL, topUp.handle, topUp.inputProof], {
      account: owner.account,
    });

    const [limitHandle, budgetHandle, active, exists] = await expense.read.getPolicy([TRAVEL]);
    assert.equal(active, true);
    assert.equal(exists, true);
    assert.equal(await decrypt64(limitHandle, expense.address, owner.account.address), 300n);
    assert.equal(await decrypt64(budgetHandle, expense.address, owner.account.address), 1250n);

    // Non-owners cannot change a policy even with correctly encrypted inputs.
    const attackerLimit = await encryptOne(expense.address, manager.account.address, 10n);
    await assert.rejects(
      expense.write.updatePolicyLimit([TRAVEL, attackerLimit.handle, attackerLimit.inputProof], {
        account: manager.account,
      }),
    );
    const attackerTopUp = await encryptOne(expense.address, manager.account.address, 10n);
    await assert.rejects(
      expense.write.fundPolicy([TRAVEL, attackerTopUp.handle, attackerTopUp.inputProof], {
        account: manager.account,
      }),
    );

    // Unknown categories cannot be funded or updated.
    const unknownLimit = await encryptOne(expense.address, owner.account.address, 10n);
    await assert.rejects(
      expense.write.updatePolicyLimit([MEALS, unknownLimit.handle, unknownLimit.inputProof], {
        account: owner.account,
      }),
    );
    await assert.rejects(
      expense.write.fundPolicy([MEALS, unknownLimit.handle, unknownLimit.inputProof], {
        account: owner.account,
      }),
    );
  });

  it('caps budget top-ups instead of wrapping past uint64', async function () {
    const { expense } = await setup();
    const almostFull = MAX_UINT64 - 10n;
    await createPolicy(expense, 500n, almostFull);

    const overflowTopUp = await encryptOne(expense.address, owner.account.address, 20n);
    await expense.write.fundPolicy([TRAVEL, overflowTopUp.handle, overflowTopUp.inputProof], {
      account: owner.account,
    });

    let [, budgetHandle] = await expense.read.getPolicy([TRAVEL]);
    assert.equal(await decrypt64(budgetHandle, expense.address, owner.account.address), almostFull);

    const exactTopUp = await encryptOne(expense.address, owner.account.address, 10n);
    await expense.write.fundPolicy([TRAVEL, exactTopUp.handle, exactTopUp.inputProof], {
      account: owner.account,
    });

    [, budgetHandle] = await expense.read.getPolicy([TRAVEL]);
    assert.equal(await decrypt64(budgetHandle, expense.address, owner.account.address), MAX_UINT64);
  });

  // -------------------------------------------------------------------
  // Claims and review
  // -------------------------------------------------------------------

  it('accepts an encrypted claim and reveals it only to the employee and owner', async function () {
    const { expense } = await setup();
    await createPolicy(expense, 500n, 1000n);
    const claimId = await submitClaim(expense, alice, 120n, { receipt: RECEIPT_1 });
    assert.equal(claimId, 1n);
    assert.equal(await expense.read.claimCount(), 1n);

    const meta = await claimMeta(expense, claimId);
    assert.equal(meta.employee.toLowerCase(), alice.account.address.toLowerCase());
    assert.equal(meta.category.toLowerCase(), TRAVEL.toLowerCase());
    assert.equal(meta.receiptHash.toLowerCase(), RECEIPT_1.toLowerCase());
    assert.equal(meta.status, CLAIM_PENDING);
    assert.ok(meta.submittedAt > 0n);
    assert.equal(meta.reviewedAt, 0n);
    assert.equal(meta.paidAt, 0n);
    assert.equal(meta.payoutAttempts, 0);

    const handles = await claimHandles(expense, claimId);
    assert.match(handles.amount, /^0x[0-9a-f]{64}$/i);
    assert.match(handles.compliant, /^0x[0-9a-f]{64}$/i);
    assert.notEqual(BigInt(handles.amount), 120n);

    assert.equal(await decrypt64(handles.amount, expense.address, alice.account.address), 120n);
    assert.equal(await decrypt64(handles.amount, expense.address, owner.account.address), 120n);
    assert.equal(await decryptFlag(handles.compliant, expense.address, alice.account.address), true);
    assert.equal(await decryptFlag(handles.compliant, expense.address, owner.account.address), true);

    // A manager gets access only after explicitly opening the claim for review.
    await assert.rejects(decrypt64(handles.amount, expense.address, manager.account.address));
    await assert.rejects(decryptFlag(handles.compliant, expense.address, manager.account.address));
    await assert.rejects(decrypt64(handles.amount, expense.address, accountant.account.address));
    await assert.rejects(decryptFlag(handles.compliant, expense.address, outsider.account.address));

    // Submission input checks and role checks.
    await assert.rejects(submitClaim(expense, outsider, 10n));
    const zeroReceipt = await encryptOne(expense.address, alice.account.address, 10n);
    await assert.rejects(
      expense.write.submitClaim([TRAVEL, zeroReceipt.handle, zeroReceipt.inputProof, zeroHash], {
        account: alice.account,
      }),
    );
    await assert.rejects(submitClaim(expense, alice, 10n, { category: MEALS }));

    await expense.write.setPolicyActive([TRAVEL, false], { account: owner.account });
    await assert.rejects(submitClaim(expense, alice, 10n, { receipt: RECEIPT_2 }));
    await expense.write.setPolicyActive([TRAVEL, true], { account: owner.account });
    assert.equal(await submitClaim(expense, alice, 10n, { receipt: RECEIPT_2 }), 2n);

    await assert.rejects(expense.read.getClaimMeta([99n]));
    await assert.rejects(expense.read.getClaimHandles([99n]));
  });

  it('lets a manager open a compliant claim, approve it, and reserve its budget', async function () {
    const { expense } = await setup();
    await createPolicy(expense, 500n, 1000n);
    const claimId = await submitClaim(expense, alice, 450n);

    let handles = await claimHandles(expense, claimId);
    await assert.rejects(decrypt64(handles.amount, expense.address, manager.account.address));

    const accessHash = await expense.write.authorizeReview([claimId], { account: manager.account });
    const accessEvent = await singleExpenseEvent(expense, accessHash, 'ReviewAccessGranted');
    assert.equal(accessEvent.args.claimId, claimId);
    assert.equal(accessEvent.args.manager.toLowerCase(), manager.account.address.toLowerCase());
    assert.equal((await claimMeta(expense, claimId)).status, CLAIM_PENDING);

    assert.equal(await decrypt64(handles.amount, expense.address, manager.account.address), 450n);
    assert.equal(await decryptFlag(handles.compliant, expense.address, manager.account.address), true);

    await review(expense, manager, claimId, true);
    const meta = await claimMeta(expense, claimId);
    assert.equal(meta.status, CLAIM_APPROVED);
    assert.ok(meta.reviewedAt > 0n);
    assert.equal(meta.paidAt, 0n);

    handles = await claimHandles(expense, claimId);
    for (const viewer of [owner, manager, alice]) {
      assert.equal(await decryptFlag(handles.effective, expense.address, viewer.account.address), true);
      assert.equal(await decrypt64(handles.approved, expense.address, viewer.account.address), 450n);
    }
    assert.equal(await decrypt64(handles.outstanding, expense.address, owner.account.address), 450n);
    assert.equal(await decrypt64(handles.paid, expense.address, alice.account.address), 0n);
    assert.equal(await decryptFlag(handles.paidInFull, expense.address, owner.account.address), false);
    assert.equal(await decryptFlag(handles.paidInFull, expense.address, alice.account.address), false);
    await assert.rejects(decryptFlag(handles.paidInFull, expense.address, manager.account.address));

    const [, budgetHandle] = await expense.read.getPolicy([TRAVEL]);
    assert.equal(await decrypt64(budgetHandle, expense.address, owner.account.address), 550n);

    // A reviewed claim cannot be reviewed again.
    await assert.rejects(review(expense, manager, claimId, false));
    await assert.rejects(expense.write.authorizeReview([claimId], { account: manager.account }));
    await assert.rejects(review(expense, outsider, claimId, true));
  });

  it('computes zero approved amount for an over-limit claim without touching the budget', async function () {
    const { expense } = await setup();
    await createPolicy(expense, 500n, 1000n);
    const claimId = await submitClaim(expense, alice, 700n);

    let handles = await claimHandles(expense, claimId);
    assert.equal(await decryptFlag(handles.compliant, expense.address, alice.account.address), false);

    await review(expense, manager, claimId, true);
    assert.equal((await claimMeta(expense, claimId)).status, CLAIM_APPROVED);

    handles = await claimHandles(expense, claimId);
    assert.equal(await decryptFlag(handles.compliant, expense.address, manager.account.address), false);
    assert.equal(await decryptFlag(handles.effective, expense.address, manager.account.address), false);
    assert.equal(await decrypt64(handles.approved, expense.address, manager.account.address), 0n);
    assert.equal(await decrypt64(handles.outstanding, expense.address, owner.account.address), 0n);
    assert.equal(await decrypt64(handles.approved, expense.address, alice.account.address), 0n);

    const [, budgetHandle] = await expense.read.getPolicy([TRAVEL]);
    assert.equal(await decrypt64(budgetHandle, expense.address, owner.account.address), 1000n);
  });

  it('enforces the category budget when two pending claims compete for the same funds', async function () {
    const { expense } = await setup();
    await createPolicy(expense, 500n, 100n);

    const aliceClaim = await submitClaim(expense, alice, 80n, { receipt: RECEIPT_1 });
    const bobClaim = await submitClaim(expense, bob, 70n, { receipt: RECEIPT_2 });

    const aliceBefore = await claimHandles(expense, aliceClaim);
    const bobBefore = await claimHandles(expense, bobClaim);
    // Both look compliant at submission time because the budget has not been reserved yet.
    assert.equal(await decryptFlag(aliceBefore.compliant, expense.address, alice.account.address), true);
    assert.equal(await decryptFlag(bobBefore.compliant, expense.address, bob.account.address), true);

    await review(expense, manager, aliceClaim, true);
    let [, budgetHandle] = await expense.read.getPolicy([TRAVEL]);
    assert.equal(await decrypt64(budgetHandle, expense.address, owner.account.address), 20n);

    await expense.write.authorizeReview([bobClaim], { account: manager.account });
    assert.equal(await decryptFlag(bobBefore.compliant, expense.address, manager.account.address), true);
    await review(expense, manager, bobClaim, true);

    const aliceAfter = await claimHandles(expense, aliceClaim);
    const bobAfter = await claimHandles(expense, bobClaim);
    assert.equal(await decrypt64(aliceAfter.approved, expense.address, owner.account.address), 80n);
    assert.equal(await decryptFlag(bobAfter.effective, expense.address, manager.account.address), false);
    assert.equal(await decrypt64(bobAfter.approved, expense.address, owner.account.address), 0n);
    assert.equal(await decrypt64(bobAfter.outstanding, expense.address, bob.account.address), 0n);

    [, budgetHandle] = await expense.read.getPolicy([TRAVEL]);
    assert.equal(await decrypt64(budgetHandle, expense.address, owner.account.address), 20n);
  });

  it('re-checks the current limit at approval when the owner lowers it after submission', async function () {
    const { expense } = await setup();
    await createPolicy(expense, 500n, 1000n);
    const claimId = await submitClaim(expense, alice, 400n);

    const lowered = await encryptOne(expense.address, owner.account.address, 300n);
    await expense.write.updatePolicyLimit([TRAVEL, lowered.handle, lowered.inputProof], {
      account: owner.account,
    });

    await expense.write.authorizeReview([claimId], { account: manager.account });
    const handles = await claimHandles(expense, claimId);
    assert.equal(await decryptFlag(handles.compliant, expense.address, manager.account.address), true);

    await review(expense, manager, claimId, true);
    const after = await claimHandles(expense, claimId);
    assert.equal(await decryptFlag(after.effective, expense.address, manager.account.address), false);
    assert.equal(await decrypt64(after.approved, expense.address, owner.account.address), 0n);

    const [, budgetHandle] = await expense.read.getPolicy([TRAVEL]);
    assert.equal(await decrypt64(budgetHandle, expense.address, owner.account.address), 1000n);
  });

  it('rejects a claim with encrypted zero amounts and leaves the budget untouched', async function () {
    const { expense, token } = await setup();
    await createPolicy(expense, 500n, 1000n);
    const claimId = await submitClaim(expense, alice, 120n);

    await review(expense, manager, claimId, false);
    const meta = await claimMeta(expense, claimId);
    assert.equal(meta.status, CLAIM_REJECTED);
    assert.ok(meta.reviewedAt > 0n);

    const handles = await claimHandles(expense, claimId);
    for (const viewer of [owner, manager, alice]) {
      assert.equal(await decryptFlag(handles.effective, expense.address, viewer.account.address), false);
      assert.equal(await decrypt64(handles.approved, expense.address, viewer.account.address), 0n);
    }
    assert.equal(await decrypt64(handles.outstanding, expense.address, alice.account.address), 0n);
    assert.equal(await decrypt64(handles.paid, expense.address, owner.account.address), 0n);
    assert.equal(await decryptFlag(handles.paidInFull, expense.address, owner.account.address), false);
    assert.equal(await decryptFlag(handles.paidInFull, expense.address, alice.account.address), false);

    const [, budgetHandle] = await expense.read.getPolicy([TRAVEL]);
    assert.equal(await decrypt64(budgetHandle, expense.address, owner.account.address), 1000n);

    await assert.rejects(review(expense, manager, claimId, true));
    await mintTreasury(token, expense, 500n);
    await assert.rejects(expense.write.payClaim([claimId], { account: accountant.account }));
  });

  it('lets an employee cancel only their own pending claim', async function () {
    const { expense, token } = await setup();
    await createPolicy(expense, 500n, 1000n);
    const claimId = await submitClaim(expense, alice, 120n);

    await assert.rejects(expense.write.cancelClaim([claimId], { account: bob.account }));
    await assert.rejects(expense.write.cancelClaim([claimId], { account: outsider.account }));

    await expense.write.cancelClaim([claimId], { account: alice.account });
    assert.equal((await claimMeta(expense, claimId)).status, CLAIM_CANCELLED);

    await assert.rejects(expense.write.cancelClaim([claimId], { account: alice.account }));
    await assert.rejects(review(expense, manager, claimId, true));
    await assert.rejects(expense.write.authorizeReview([claimId], { account: manager.account }));
    await mintTreasury(token, expense, 500n);
    await assert.rejects(expense.write.payClaim([claimId], { account: accountant.account }));
  });

  it('keeps category budgets isolated from one another', async function () {
    const { expense } = await setup();
    await createPolicy(expense, 500n, 100n, TRAVEL);
    await createPolicy(expense, 200n, 50n, MEALS);

    const travelClaim = await submitClaim(expense, alice, 60n, { category: TRAVEL, receipt: RECEIPT_1 });
    const mealsClaim = await submitClaim(expense, bob, 20n, { category: MEALS, receipt: RECEIPT_2 });

    await review(expense, manager, travelClaim, true);
    await review(expense, manager, mealsClaim, true);

    const [, travelBudget] = await expense.read.getPolicy([TRAVEL]);
    const [, mealsBudget] = await expense.read.getPolicy([MEALS]);
    assert.equal(await decrypt64(travelBudget, expense.address, owner.account.address), 40n);
    assert.equal(await decrypt64(mealsBudget, expense.address, owner.account.address), 30n);
  });

  it('prevents a manager from reviewing their own claim but lets another manager review it', async function () {
    const { expense } = await setup();
    await expense.write.grantRole([ROLE_EMPLOYEE, manager.account.address], { account: owner.account });
    await expense.write.grantRole([ROLE_MANAGER, bob.account.address], { account: owner.account });
    await createPolicy(expense, 500n, 1000n);
    const claimId = await submitClaim(expense, manager, 50n);

    await assert.rejects(expense.write.authorizeReview([claimId], { account: manager.account }));
    await assert.rejects(review(expense, manager, claimId, true));
    assert.equal((await claimMeta(expense, claimId)).status, CLAIM_PENDING);

    await review(expense, bob, claimId, true);
    assert.equal((await claimMeta(expense, claimId)).status, CLAIM_APPROVED);

    const handles = await claimHandles(expense, claimId);
    assert.equal(await decrypt64(handles.approved, expense.address, owner.account.address), 50n);
  });

  it('rejects claim inputs encrypted for another caller', async function () {
    const { expense } = await setup();
    await createPolicy(expense, 500n, 1000n);

    const aliceInput = await encryptOne(expense.address, alice.account.address, 120n);
    await assert.rejects(
      expense.write.submitClaim([TRAVEL, aliceInput.handle, aliceInput.inputProof, RECEIPT_1], {
        account: bob.account,
      }),
    );
    assert.equal(await expense.read.claimCount(), 0n);
  });

  it('grants operational roles only through the role admin and never implicitly', async function () {
    const { expense } = await setup();
    await assert.rejects(
      expense.write.grantRole([ROLE_EMPLOYEE, outsider.account.address], { account: manager.account }),
    );
    assert.equal(await expense.read.hasRole([ROLE_EMPLOYEE, outsider.account.address]), false);

    await expense.write.grantRole([ROLE_EMPLOYEE, outsider.account.address], { account: owner.account });
    assert.equal(await expense.read.hasRole([ROLE_EMPLOYEE, outsider.account.address]), true);
    await expense.write.revokeRole([ROLE_EMPLOYEE, outsider.account.address], { account: owner.account });
    assert.equal(await expense.read.hasRole([ROLE_EMPLOYEE, outsider.account.address]), false);

    assert.equal(await expense.read.hasRole([zeroHash, owner.account.address]), true);
    assert.equal(await expense.read.hasRole([ROLE_MANAGER, owner.account.address]), false);
    assert.equal(await expense.read.hasRole([ROLE_ACCOUNTANT, owner.account.address]), false);
    assert.equal(await expense.read.hasRole([ROLE_EMPLOYEE, owner.account.address]), false);
  });

  // -------------------------------------------------------------------
  // Confidential settlement
  // -------------------------------------------------------------------

  it('pays an approved claim in confidential cUSDC and keeps balances ACL-gated', async function () {
    const { expense, token } = await setup();
    await createPolicy(expense, 500n, 1000n);
    const claimId = await submitClaim(expense, alice, 120n);
    await review(expense, manager, claimId, true);
    await mintTreasury(token, expense, 500n);

    await expense.write.payClaim([claimId], { account: accountant.account });

    const meta = await claimMeta(expense, claimId);
    assert.equal(meta.status, CLAIM_SETTLING);
    assert.ok(meta.paidAt > 0n);
    assert.equal(meta.payoutAttempts, 1);

    const handles = await claimHandles(expense, claimId);
    assert.equal(await decrypt64(handles.approved, expense.address, accountant.account.address), 120n);
    assert.equal(await decrypt64(handles.approved, expense.address, alice.account.address), 120n);
    for (const viewer of [owner, accountant, alice]) {
      assert.equal(await decrypt64(handles.outstanding, expense.address, viewer.account.address), 0n);
      assert.equal(await decrypt64(handles.paid, expense.address, viewer.account.address), 120n);
      assert.equal(await decryptFlag(handles.paidInFull, expense.address, viewer.account.address), true);
    }
    assert.equal(await decryptFlag(handles.effective, expense.address, owner.account.address), true);

    // The employee received the encrypted reimbursement; the public cannot read the balance.
    const employeeBalance = await token.read.confidentialBalanceOf([alice.account.address]);
    assert.equal(await decrypt64(employeeBalance, token.address, alice.account.address), 120n);
    await assert.rejects(decrypt64(employeeBalance, token.address, owner.account.address));
    await assert.rejects(decrypt64(employeeBalance, token.address, outsider.account.address));

    // Treasury balance decreased by the confidential payout. The treasury handle is held by
    // the expense contract; the local helper cannot impersonate a contract, so the test-only
    // mock grants the owner an audit view before decrypting.
    const treasuryBalance = await token.read.confidentialBalanceOf([expense.address]);
    await assert.rejects(decrypt64(treasuryBalance, token.address, owner.account.address));
    await assert.rejects(decrypt64(treasuryBalance, token.address, outsider.account.address));
    await token.write.grantBalanceAudit([expense.address, owner.account.address], {
      account: owner.account,
    });
    assert.equal(await decrypt64(treasuryBalance, token.address, owner.account.address), 380n);

    // Claim payment handles are not readable by outsiders.
    await assert.rejects(decrypt64(handles.paid, expense.address, outsider.account.address));
    await assert.rejects(decryptFlag(handles.paidInFull, expense.address, outsider.account.address));
    await assert.rejects(decrypt64(handles.approved, expense.address, outsider.account.address));

    // Only the accountant role can settle.
    await assert.rejects(expense.write.payClaim([claimId], { account: owner.account }));
    await assert.rejects(expense.write.payClaim([claimId], { account: manager.account }));
    await assert.rejects(expense.write.payClaim([claimId], { account: alice.account }));
  });

  it('does not overpay a short treasury and lets the accountant retry after funding', async function () {
    const { expense, token } = await setup();
    await createPolicy(expense, 500n, 1000n);
    const claimId = await submitClaim(expense, alice, 120n);
    await review(expense, manager, claimId, true);
    await mintTreasury(token, expense, 50n);

    // First attempt: treasury has only 50, so the token moves an encrypted zero.
    await expense.write.payClaim([claimId], { account: accountant.account });
    let meta = await claimMeta(expense, claimId);
    assert.equal(meta.status, CLAIM_SETTLING);
    assert.equal(meta.payoutAttempts, 1);

    let handles = await claimHandles(expense, claimId);
    assert.equal(await decrypt64(handles.outstanding, expense.address, accountant.account.address), 120n);
    assert.equal(await decrypt64(handles.paid, expense.address, owner.account.address), 0n);
    assert.equal(await decryptFlag(handles.paidInFull, expense.address, owner.account.address), false);

    async function readTreasuryBalance(tokenContract: any, expenseContract: any): Promise<bigint> {
      const treasuryHandle = await tokenContract.read.confidentialBalanceOf([expenseContract.address]);
      await tokenContract.write.grantBalanceAudit(
        [expenseContract.address, owner.account.address],
        { account: owner.account },
      );
      return decrypt64(treasuryHandle, tokenContract.address, owner.account.address);
    }

    let employeeBalance = await token.read.confidentialBalanceOf([alice.account.address]);
    assert.equal(await decrypt64(employeeBalance, token.address, alice.account.address), 0n);
    assert.equal(await readTreasuryBalance(token, expense), 50n);

    // Fund the treasury and retry the same claim.
    await mintTreasury(token, expense, 200n);
    await expense.write.payClaim([claimId], { account: accountant.account });
    meta = await claimMeta(expense, claimId);
    assert.equal(meta.payoutAttempts, 2);

    handles = await claimHandles(expense, claimId);
    for (const viewer of [owner, accountant, alice]) {
      assert.equal(await decrypt64(handles.outstanding, expense.address, viewer.account.address), 0n);
      assert.equal(await decrypt64(handles.paid, expense.address, viewer.account.address), 120n);
      assert.equal(await decryptFlag(handles.paidInFull, expense.address, viewer.account.address), true);
    }
    employeeBalance = await token.read.confidentialBalanceOf([alice.account.address]);
    assert.equal(await decrypt64(employeeBalance, token.address, alice.account.address), 120n);
    assert.equal(await readTreasuryBalance(token, expense), 130n);

    // A third call after full settlement moves zero and cannot double-pay.
    await expense.write.payClaim([claimId], { account: accountant.account });
    meta = await claimMeta(expense, claimId);
    assert.equal(meta.payoutAttempts, 3);

    handles = await claimHandles(expense, claimId);
    assert.equal(await decrypt64(handles.paid, expense.address, owner.account.address), 120n);
    assert.equal(await decrypt64(handles.outstanding, expense.address, owner.account.address), 0n);
    assert.equal(await decryptFlag(handles.paidInFull, expense.address, owner.account.address), true);
    employeeBalance = await token.read.confidentialBalanceOf([alice.account.address]);
    assert.equal(await decrypt64(employeeBalance, token.address, alice.account.address), 120n);
    assert.equal(await readTreasuryBalance(token, expense), 130n);
  });

  it('emits only metadata and opaque handles across the claim lifecycle', async function () {
    const { expense, token } = await setup();
    await createPolicy(expense, 500n, 1000n);

    const input = await encryptOne(expense.address, alice.account.address, 120n);
    const submitHash = await expense.write.submitClaim(
      [TRAVEL, input.handle, input.inputProof, RECEIPT_1],
      { account: alice.account },
    );
    const reviewHash = await review(expense, manager, 1n, true);
    await mintTreasury(token, expense, 500n);
    const payHash = await expense.write.payClaim([1n], { account: accountant.account });

    const submitted = await singleExpenseEvent(expense, submitHash, 'ClaimSubmitted');
    assert.equal(submitted.args.claimId, 1n);
    assert.equal(submitted.args.employee.toLowerCase(), alice.account.address.toLowerCase());
    assert.notEqual(BigInt(submitted.args.amountHandle), 120n);
    assert.notEqual(BigInt(submitted.args.complianceHandle), 0n);
    assert.notEqual(BigInt(submitted.args.complianceHandle), 1n);

    const reviewed = await singleExpenseEvent(expense, reviewHash, 'ClaimReviewed');
    assert.equal(reviewed.args.claimId, 1n);
    assert.equal(reviewed.args.approve, true);
    for (const field of ['approvalEffectiveHandle', 'approvedAmountHandle', 'remainingBudgetHandle']) {
      const value = BigInt(reviewed.args[field]);
      assert.notEqual(value, 120n, `${field} must not be the clear amount`);
      assert.ok(value > 1n, `${field} must be an opaque handle`);
    }

    const paid = await singleExpenseEvent(expense, payHash, 'ClaimPaid');
    assert.equal(paid.args.claimId, 1n);
    assert.equal(paid.args.accountant.toLowerCase(), accountant.account.address.toLowerCase());
    assert.equal(paid.args.employee.toLowerCase(), alice.account.address.toLowerCase());
    assert.equal(paid.args.payoutAttempts, 1);
    for (const field of ['transferredHandle', 'outstandingHandle', 'paidInFullHandle']) {
      const value = BigInt(paid.args[field]);
      assert.notEqual(value, 120n, `${field} must not be the clear amount`);
      assert.ok(value > 1n, `${field} must be an opaque handle`);
    }

    // No lifecycle event carries the clear claim amount anywhere in its raw data.
    for (const txHash of [submitHash, reviewHash, payHash]) {
      const receipt = await publicClient.waitForTransactionReceipt({ hash: txHash });
      const ownLog = receipt.logs.find(
        (log: any) => log.address.toLowerCase() === expense.address.toLowerCase(),
      );
      assert.ok(ownLog);
      const data = ownLog.data.slice(2);
      for (let offset = 0; offset < data.length; offset += 64) {
        const word = data.slice(offset, offset + 64);
        if (word.length === 64) {
          assert.notEqual(BigInt(`0x${word}`), 120n);
        }
      }
    }
  });
});
