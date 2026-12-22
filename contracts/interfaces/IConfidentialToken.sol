// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import { euint64 } from "@fhevm/solidity/lib/FHE.sol";

/// @title IConfidentialToken
/// @notice Minimal ERC-7984 surface used by AegisExpense for confidential settlement.
/// @dev Matches the verified cUSDCMock implementation on BSC testnet (chain ID 97):
///      0xbD875FBC6048461f703691793049Da082CeF9e78. The handle overload is encoded as
///      `confidentialTransfer(address,bytes32)` and requires the caller to be allowed on
///      the encrypted amount. The token contract also needs ACL access to that handle
///      for the duration of the call, which callers grant with `FHE.allowTransient`.
interface IConfidentialToken {
    /// @notice Transfers an existing encrypted amount held by `msg.sender` to `to`.
    /// @dev Tokens with insufficient balance transfer an encrypted zero instead of reverting.
    /// @return transferred The encrypted amount that was actually transferred.
    function confidentialTransfer(address to, euint64 amount) external returns (euint64 transferred);

    /// @notice Returns the encrypted balance handle of `account`.
    function confidentialBalanceOf(address account) external view returns (euint64);
}
