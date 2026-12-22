import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { network } from 'hardhat';
import { decodeEventLog } from 'viem';

describe('RiskAdd (FHEVM cleartext local stack)', async function () {
  const { fhevm, viem } = await network.create();
  const [alice, bob] = await viem.getWalletClients();

  type Address = `0x${string}`;
  type Hex = `0x${string}`;

  /**
   * Encrypts two uint64 values together in one batch, the same way the browser
   * SDK does: one input proof covers both ciphertext handles.
   */
  async function encryptPair(
    contractAddress: Address,
    userAddress: Address,
    a: bigint,
    b: bigint,
  ): Promise<{ handleA: Hex; handleB: Hex; inputProof: Hex }> {
    const result = await fhevm.client.encryptValues({
      values: [
        { type: 'euint64', value: a },
        { type: 'euint64', value: b },
      ],
      contractAddress,
      userAddress,
    });
    const [handleA, handleB] = result.encryptedValues;
    assert.ok(handleA && handleB, 'expected two encrypted handles');
    return { handleA, handleB, inputProof: result.inputProof };
  }

  it('adds two encrypted uint64 values and decrypts the sum for the caller', async function () {
    const contract = await viem.deployContract('RiskAdd');

    const input = await encryptPair(contract.address, alice.account.address, 17n, 25n);
    await contract.write.add([input.handleA, input.handleB, input.inputProof], {
      account: alice.account,
    });

    const sumHandle = await contract.read.getSum({ account: alice.account });
    const clearSum = await fhevm.helpers.decryptUint64({
      euint64: sumHandle,
      contractAddress: contract.address,
      userAddress: alice.account.address,
    });

    assert.equal(clearSum, 42n);
  });

  it('returns distinct 32-byte ciphertext handles for the operands and the sum', async function () {
    const contract = await viem.deployContract('RiskAdd');

    const input = await encryptPair(contract.address, alice.account.address, 17n, 25n);
    await contract.write.add([input.handleA, input.handleB, input.inputProof], {
      account: alice.account,
    });

    const sumHandle = await contract.read.getSum({ account: alice.account });

    assert.match(input.handleA, /^0x[0-9a-f]{64}$/i);
    assert.match(input.handleB, /^0x[0-9a-f]{64}$/i);
    assert.match(sumHandle, /^0x[0-9a-f]{64}$/i);
    assert.notEqual(input.handleA.toLowerCase(), input.handleB.toLowerCase());
    assert.notEqual(sumHandle.toLowerCase(), input.handleA.toLowerCase());
    assert.notEqual(sumHandle.toLowerCase(), input.handleB.toLowerCase());
  });

  it('emits only the caller and the opaque sum handle (never the clear sum)', async function () {
    const contract = await viem.deployContract('RiskAdd');

    const input = await encryptPair(contract.address, alice.account.address, 17n, 25n);
    const hash = await contract.write.add([input.handleA, input.handleB, input.inputProof], {
      account: alice.account,
    });
    const sumHandle = await contract.read.getSum({ account: alice.account });

    const publicClient = await viem.getPublicClient();
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    const ownLogs = receipt.logs.filter(
      (log) => log.address.toLowerCase() === contract.address.toLowerCase(),
    );
    assert.equal(ownLogs.length, 1, 'RiskAdd should emit exactly one event per add');

    const decoded = decodeEventLog({
      abi: contract.abi,
      eventName: 'SumComputed',
      data: ownLogs[0]!.data,
      topics: ownLogs[0]!.topics,
    });
    assert.equal(decoded.args.caller.toLowerCase(), alice.account.address.toLowerCase());
    assert.equal(decoded.args.sumHandle.toLowerCase(), sumHandle.toLowerCase());

    // The non-indexed payload is exactly one bytes32 word: the handle, not 42.
    assert.equal(ownLogs[0]!.data.length, 2 + 64);
    assert.equal(ownLogs[0]!.data.toLowerCase(), sumHandle.toLowerCase());
    assert.notEqual(BigInt(ownLogs[0]!.data), 42n);
  });

  it('keeps each caller sum encrypted and isolated', async function () {
    const contract = await viem.deployContract('RiskAdd');

    const aliceInput = await encryptPair(contract.address, alice.account.address, 17n, 25n);
    await contract.write.add(
      [aliceInput.handleA, aliceInput.handleB, aliceInput.inputProof],
      { account: alice.account },
    );

    const bobInput = await encryptPair(contract.address, bob.account.address, 5n, 7n);
    await contract.write.add(
      [bobInput.handleA, bobInput.handleB, bobInput.inputProof],
      { account: bob.account },
    );

    const aliceSum = await contract.read.getSum({ account: alice.account });
    const bobSum = await contract.read.getSum({ account: bob.account });
    assert.notEqual(aliceSum, bobSum);

    assert.equal(
      await fhevm.helpers.decryptUint64({
        euint64: bobSum,
        contractAddress: contract.address,
        userAddress: bob.account.address,
      }),
      12n,
    );
    assert.equal(
      await fhevm.helpers.decryptUint64({
        euint64: aliceSum,
        contractAddress: contract.address,
        userAddress: alice.account.address,
      }),
      42n,
    );
  });

  it('does not allow another account to decrypt the caller sum', async function () {
    const contract = await viem.deployContract('RiskAdd');

    const input = await encryptPair(contract.address, alice.account.address, 17n, 25n);
    await contract.write.add([input.handleA, input.handleB, input.inputProof], {
      account: alice.account,
    });

    const aliceSum = await contract.read.getSum({ account: alice.account });

    await assert.rejects(
      fhevm.helpers.decryptUint64({
        euint64: aliceSum,
        contractAddress: contract.address,
        userAddress: bob.account.address,
      }),
    );
  });

  it('rejects inputs encrypted for another caller', async function () {
    const contract = await viem.deployContract('RiskAdd');

    // Encrypted for Bob, but Alice sends the transaction.
    const input = await encryptPair(contract.address, bob.account.address, 17n, 25n);

    await assert.rejects(
      contract.write.add([input.handleA, input.handleB, input.inputProof], {
        account: alice.account,
      }),
    );
  });

  it('rejects a proof that does not cover the submitted operands', async function () {
    const contract = await viem.deployContract('RiskAdd');

    const first = await encryptPair(contract.address, alice.account.address, 17n, 25n);
    const second = await encryptPair(contract.address, alice.account.address, 1n, 2n);
    assert.notEqual(first.handleA, second.handleA);

    // Handles from the first batch, proof from the second batch.
    await assert.rejects(
      contract.write.add([first.handleA, first.handleB, second.inputProof], {
        account: alice.account,
      }),
    );
  });

  it('rejects a mixed batch where only one operand is covered by the proof', async function () {
    const contract = await viem.deployContract('RiskAdd');

    const first = await encryptPair(contract.address, alice.account.address, 17n, 25n);
    const second = await encryptPair(contract.address, alice.account.address, 1n, 2n);

    // First operand is covered by first.inputProof, second is not.
    await assert.rejects(
      contract.write.add([first.handleA, second.handleB, first.inputProof], {
        account: alice.account,
      }),
    );
  });

  it('rejects a tampered input proof', async function () {
    const contract = await viem.deployContract('RiskAdd');

    const input = await encryptPair(contract.address, alice.account.address, 17n, 25n);
    assert.ok(input.inputProof.length > 4);
    const lastByte = input.inputProof.slice(-2);
    const tamperedProof = `${input.inputProof.slice(0, -2)}${lastByte === '00' ? '01' : '00'}` as Hex;

    await assert.rejects(
      contract.write.add([input.handleA, input.handleB, tamperedProof], {
        account: alice.account,
      }),
    );
  });

  it('accepts a fresh run for the same caller and returns the latest sum', async function () {
    const contract = await viem.deployContract('RiskAdd');

    const first = await encryptPair(contract.address, alice.account.address, 17n, 25n);
    await contract.write.add([first.handleA, first.handleB, first.inputProof], {
      account: alice.account,
    });

    const second = await encryptPair(contract.address, alice.account.address, 100n, 250n);
    await contract.write.add([second.handleA, second.handleB, second.inputProof], {
      account: alice.account,
    });

    const sumHandle = await contract.read.getSum({ account: alice.account });
    assert.equal(
      await fhevm.helpers.decryptUint64({
        euint64: sumHandle,
        contractAddress: contract.address,
        userAddress: alice.account.address,
      }),
      350n,
    );
  });
});
