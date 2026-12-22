// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import { FHE, euint64, externalEuint64 } from "@fhevm/solidity/lib/FHE.sol";
import { ZamaBscConfig } from "@fhevm/solidity/config/ZamaConfig.sol";

/// @title RiskAdd
/// @notice Step 1 risk probe for Aegis Expense.
/// @dev Adds two encrypted uint64 values on BNB Smart Chain and stores the encrypted
///      sum per caller. The sum stays encrypted on-chain; only the caller who
///      submitted it receives decryption rights.
contract RiskAdd is ZamaBscConfig {
    mapping(address caller => euint64) private _sums;

    event SumComputed(address indexed caller, bytes32 sumHandle);

    /// @notice Adds two encrypted uint64 values that were encrypted together in the browser.
    /// @param encryptedA Encrypted first operand, bound to this contract and the caller.
    /// @param encryptedB Encrypted second operand from the same encryption batch as `encryptedA`.
    /// @param inputProof Single input proof covering both operands.
    /// @return The encrypted sum handle stored for the caller.
    function add(
        externalEuint64 encryptedA,
        externalEuint64 encryptedB,
        bytes calldata inputProof
    ) external returns (euint64) {
        // Each external value needs its own conversion; both are authorised by the same proof.
        euint64 a = FHE.fromExternal(encryptedA, inputProof);
        euint64 b = FHE.fromExternal(encryptedB, inputProof);

        euint64 sum = FHE.add(a, b);
        _sums[msg.sender] = sum;

        // The contract may reuse the sum later; the caller may decrypt it. Nobody else.
        FHE.allowThis(sum);
        FHE.allow(sum, msg.sender);

        emit SumComputed(msg.sender, FHE.toBytes32(sum));
        return sum;
    }

    /// @notice Returns the encrypted sum handle stored for the caller.
    /// @dev Reading the handle reveals nothing; decryption is gated by the FHEVM ACL.
    function getSum() external view returns (euint64) {
        return _sums[msg.sender];
    }
}
