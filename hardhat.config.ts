import 'dotenv/config';

import fhevmPlugin from '@fhevm/hardhat-plugin-v3';
import hardhatToolboxViemPlugin from '@nomicfoundation/hardhat-toolbox-viem';
import hardhatEthersPlugin from 'hardhat-ethers';
import { defineConfig } from 'hardhat/config';

const bscTestnetAccounts = process.env.BSC_TESTNET_PRIVATE_KEY
  ? [process.env.BSC_TESTNET_PRIVATE_KEY]
  : [];

export default defineConfig({
  plugins: [hardhatToolboxViemPlugin, hardhatEthersPlugin, fhevmPlugin],
  solidity: {
    // @fhevm/solidity requires solc 0.8.24 or later.
    version: '0.8.27',
    settings: {
      optimizer: {
        enabled: true,
        runs: 200,
      },
    },
  },
  networks: {
    // Used with `npx hardhat node`; the chain id stays 31337 for the local FHEVM stack.
    localhost: {
      type: 'http',
      chainType: 'l1',
      chainId: 31337,
      url: 'http://127.0.0.1:8545',
    },
    bscTestnet: {
      type: 'http',
      chainType: 'l1',
      chainId: 97,
      url: process.env.BSC_TESTNET_RPC_URL ?? 'https://data-seed-prebsc-1-s1.binance.org:8545',
      accounts: bscTestnetAccounts,
    },
  },
});
