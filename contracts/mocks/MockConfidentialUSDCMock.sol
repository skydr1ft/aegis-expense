// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import { FHE, ebool, euint64, externalEuint64 } from "@fhevm/solidity/lib/FHE.sol";
import { ZamaBscConfig } from "@fhevm/solidity/config/ZamaConfig.sol";

/// @title MockConfidentialUSDCMock
/// @notice TEST-ONLY ERC-7984-style token used by local Hardhat tests. Never deploy this.
/// @dev Mirrors the subset of cUSDCMock that AegisExpense relies on:
///      - encrypted balances keyed by holder;
///      - `confidentialTransfer(address,euint64)` checks caller ACL and the token contract's
///        ACL access to the amount;
///      - insufficient balance moves an encrypted zero instead of reverting;
///      - balance and transferred handles are readable only by their intended parties.
contract MockConfidentialUSDCMock is ZamaBscConfig {
    mapping(address holder => euint64) private _balances;

    event MockMint(address indexed to, euint64 amount);
    event ConfidentialTransfer(address indexed from, address indexed to, euint64 amount);

    /// @notice Test helper: mints a clear amount through a trivial encryption.
    function mint(address to, uint64 amount) external returns (euint64 credited) {
        require(to != address(0), "MockToken: zero receiver");
        credited = _credit(to, FHE.asEuint64(amount));
        emit MockMint(to, credited);
    }

    /// @notice Test helper: mints an amount encrypted by a caller with an input proof.
    function mintEncrypted(
        address to,
        externalEuint64 encryptedAmount,
        bytes calldata inputProof
    ) external returns (euint64 credited) {
        require(to != address(0), "MockToken: zero receiver");
        euint64 amount = FHE.fromExternal(encryptedAmount, inputProof);
        credited = _credit(to, amount);
        emit MockMint(to, credited);
    }

    /// @notice See {IConfidentialToken-confidentialTransfer}.
    function confidentialTransfer(
        address to,
        euint64 amount
    ) external returns (euint64 transferred) {
        require(to != address(0), "MockToken: zero receiver");
        require(FHE.isAllowed(amount, msg.sender), "MockToken: amount not allowed for caller");

        euint64 zero = FHE.asEuint64(0);
        euint64 fromBalance = _balances[msg.sender];
        euint64 fromValue = FHE.isInitialized(fromBalance) ? fromBalance : zero;

        // This mirrors ERC7984: any FHE operation on `amount` runs as the token contract,
        // so the sender must have granted the token transient ACL access to it.
        ebool hasFunds = FHE.ge(fromValue, amount);
        transferred = FHE.select(hasFunds, amount, zero);

        euint64 newFromBalance = FHE.select(hasFunds, FHE.sub(fromValue, amount), fromValue);
        _balances[msg.sender] = newFromBalance;
        FHE.allowThis(newFromBalance);
        FHE.allow(newFromBalance, msg.sender);

        euint64 toBalance = _balances[to];
        euint64 newToBalance = FHE.isInitialized(toBalance)
            ? FHE.add(toBalance, transferred)
            : transferred;
        _balances[to] = newToBalance;
        FHE.allowThis(newToBalance);
        FHE.allow(newToBalance, to);

        FHE.allowThis(transferred);
        FHE.allow(transferred, msg.sender);
        FHE.allow(transferred, to);

        emit ConfidentialTransfer(msg.sender, to, transferred);
    }

    /// @notice See {IConfidentialToken-confidentialBalanceOf}.
    function confidentialBalanceOf(address account) external view returns (euint64) {
        return _balances[account];
    }

    /// @notice TEST-ONLY: grants a viewer ACL access to an account's current balance handle
    ///         so local tests can assert exact token accounting without impersonating a contract.
    function grantBalanceAudit(address holder, address viewer) external {
        euint64 balance = _balances[holder];
        require(FHE.isInitialized(balance), "MockToken: no balance");
        FHE.allow(balance, viewer);
    }

    function _credit(address to, euint64 amount) private returns (euint64 credited) {
        euint64 current = _balances[to];
        if (!FHE.isInitialized(current)) {
            credited = amount;
        } else {
            euint64 sum = FHE.add(current, amount);
            ebool ok = FHE.ge(sum, current);
            credited = FHE.select(ok, sum, current);
        }
        _balances[to] = credited;
        FHE.allowThis(credited);
        FHE.allow(credited, to);
    }
}
