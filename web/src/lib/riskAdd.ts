import { ZamaSDK, SignerNotConfiguredError } from '@zama-fhe/sdk';
import { bscTestnet as zamaBscTestnet } from '@zama-fhe/sdk/chains';
import { createConfig } from '@zama-fhe/sdk/viem';
import { web } from '@zama-fhe/sdk/web';
import {
  createPublicClient,
  createWalletClient,
  custom,
  getAddress,
  http,
  isAddress,
  numberToHex,
  type Address,
  type Chain,
  type EIP1193Provider,
  type Hex,
  type PublicClient,
} from 'viem';

export const BSC_TESTNET_CHAIN_ID = 97;
export const BSC_TESTNET_CHAIN_ID_HEX = numberToHex(BSC_TESTNET_CHAIN_ID);
export const BSC_TESTNET_EXPLORER = 'https://testnet.bscscan.com';
export const DEFAULT_BSC_TESTNET_RPC = 'https://data-seed-prebsc-1-s1.binance.org:8545';
export const MAX_UINT64 = 18_446_744_073_709_551_615n;

export const BSC_TESTNET_RPC =
  import.meta.env.VITE_BSC_TESTNET_RPC_URL?.trim() || DEFAULT_BSC_TESTNET_RPC;

/** viem chain definition for wallet_addEthereumChain / wallet_switchEthereumChain. */
export const bscTestnetChain: Chain = {
  id: BSC_TESTNET_CHAIN_ID,
  name: 'BNB Smart Chain Testnet',
  nativeCurrency: { name: 'Testnet BNB', symbol: 'tBNB', decimals: 18 },
  rpcUrls: {
    default: { http: [BSC_TESTNET_RPC] },
  },
  blockExplorers: {
    default: { name: 'BscScan Testnet', url: BSC_TESTNET_EXPLORER },
  },
  testnet: true,
};

export const RISK_ADD_ABI = [
  {
    type: 'function',
    name: 'add',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'encryptedA', type: 'bytes32' },
      { name: 'encryptedB', type: 'bytes32' },
      { name: 'inputProof', type: 'bytes' },
    ],
    outputs: [{ name: '', type: 'bytes32' }],
  },
  {
    type: 'function',
    name: 'getSum',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ name: '', type: 'bytes32' }],
  },
  {
    type: 'event',
    name: 'SumComputed',
    inputs: [
      { name: 'caller', type: 'address', indexed: true },
      { name: 'sumHandle', type: 'bytes32', indexed: false },
    ],
  },
] as const;

export interface EthereumProvider {
  request(args: { method: string; params?: unknown[] | object }): Promise<unknown>;
  on?(event: string, listener: (...args: unknown[]) => void): void;
  removeListener?(event: string, listener: (...args: unknown[]) => void): void;
}

declare global {
  interface Window {
    ethereum?: EthereumProvider;
  }
}

export function getInjectedWallet(): EthereumProvider | undefined {
  return window.ethereum;
}

export function configuredContractAddress(): Address | undefined {
  const raw = import.meta.env.VITE_RISK_ADD_ADDRESS?.trim();
  return raw && isAddress(raw) ? getAddress(raw) : undefined;
}

export function explorerTxUrl(hash: string): string {
  return `${BSC_TESTNET_EXPLORER}/tx/${hash}`;
}

export function explorerAddressUrl(address: string): string {
  return `${BSC_TESTNET_EXPLORER}/address/${address}`;
}

export function truncateMiddle(value: string, head = 8, tail = 6): string {
  if (value.length <= head + tail + 1) return value;
  return `${value.slice(0, head)}…${value.slice(-tail)}`;
}

function errorCode(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const candidate = error as { code?: unknown; cause?: unknown };
  if (typeof candidate.code === 'number') return candidate.code;
  if (typeof candidate.cause === 'object' && candidate.cause !== null) {
    return errorCode(candidate.cause);
  }
  return undefined;
}

/** Switch the wallet to BSC testnet, adding the chain if the wallet does not know it yet. */
export async function ensureBscTestnet(ethereum: EthereumProvider): Promise<void> {
  const currentChainId = await ethereum.request({ method: 'eth_chainId' });
  if (typeof currentChainId === 'string' && Number.parseInt(currentChainId, 16) === BSC_TESTNET_CHAIN_ID) {
    return;
  }

  try {
    await ethereum.request({
      method: 'wallet_switchEthereumChain',
      params: [{ chainId: BSC_TESTNET_CHAIN_ID_HEX }],
    });
  } catch (error) {
    if (errorCode(error) !== 4902) throw error;

    await ethereum.request({
      method: 'wallet_addEthereumChain',
      params: [
        {
          chainId: BSC_TESTNET_CHAIN_ID_HEX,
          chainName: bscTestnetChain.name,
          nativeCurrency: bscTestnetChain.nativeCurrency,
          rpcUrls: [BSC_TESTNET_RPC],
          blockExplorerUrls: [BSC_TESTNET_EXPLORER],
        },
      ],
    });
  }
}

export interface RiskSdkClients {
  sdk: ZamaSDK;
  publicClient: PublicClient;
}

/**
 * Build the browser SDK for the connected account.
 *
 * `web()` runs Zama's FHE WASM runtime in this browser tab, so plaintext inputs
 * never leave the page. `singleThread: true` keeps encryption on the main thread
 * for this small risk probe, avoiding SharedArrayBuffer / COOP-COEP requirements.
 */
export function createRiskSdk(
  ethereum: EthereumProvider,
  account: Address,
  rpcUrl: string = BSC_TESTNET_RPC,
): RiskSdkClients {
  const publicClient = createPublicClient({
    chain: bscTestnetChain,
    transport: http(rpcUrl),
  });

  const eip1193 = ethereum as unknown as EIP1193Provider;
  const walletClient = createWalletClient({
    account,
    chain: bscTestnetChain,
    transport: custom(eip1193),
  });

  const config = createConfig({
    chains: [zamaBscTestnet],
    publicClient,
    walletClient,
    ethereum: eip1193,
    relayers: { [zamaBscTestnet.id]: web() },
    runtime: { singleThread: true },
  });

  return { sdk: new ZamaSDK(config), publicClient };
}

export class RiskProbeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RiskProbeError';
  }
}

export function humanizeWalletError(error: unknown): string {
  const code = errorCode(error);
  const raw = error instanceof Error ? error.message : String(error);

  if (code === 4001 || /user rejected|user denied|rejected the request/i.test(raw)) {
    return 'The request was rejected in your wallet. Nothing was sent.';
  }
  if (code === 4902) {
    return 'BNB Smart Chain Testnet is not added to your wallet yet. Approve the network prompt and try again.';
  }
  if (/insufficient funds/i.test(raw)) {
    return 'This account has no testnet BNB for gas. Fund it from a BSC testnet faucet and try again.';
  }
  if (/ChainMismatch|chain mismatch|wrong chain|does not match/i.test(raw)) {
    return 'Your wallet is not on BNB Smart Chain Testnet (chain ID 97). Switch the network and try again.';
  }
  if (error instanceof RiskProbeError) return error.message;

  const firstLine = raw.split('\n')[0]?.trim();
  return firstLine && firstLine.length <= 220
    ? firstLine
    : 'The risk probe could not finish. Check the wallet prompt and network connection, then try again.';
}

function assertUint64(value: bigint, label: string): void {
  if (value < 0n || value > MAX_UINT64) {
    throw new RiskProbeError(`${label} must be a whole number between 0 and ${MAX_UINT64.toString()}.`);
  }
}

export interface RiskProbeResult {
  a: string;
  b: string;
  sum: string;
  encryptedA: Hex;
  encryptedB: Hex;
  sumHandle: Hex;
  txHash: Hex;
  userAddress: Address;
  contractAddress: Address;
  completedAt: string;
}

export interface RiskProbeProgress {
  onStage?: (stage: 'encrypting' | 'submitting' | 'mining' | 'reading' | 'decrypting') => void;
  onEncrypted?: (handles: { a: Hex; b: Hex }) => void;
  onTxHash?: (hash: Hex) => void;
  onMined?: () => void;
  onSumHandle?: (handle: Hex) => void;
}

/**
 * Full risk-probe flow:
 * 1. encrypt both numbers in the browser,
 * 2. send the encrypted addition transaction to BSC testnet,
 * 3. wait for the receipt and read the caller's encrypted sum handle,
 * 4. decrypt the sum through a wallet-signed Zama permit.
 */
export async function runRiskProbe(
  sdk: ZamaSDK,
  publicClient: PublicClient,
  account: Address,
  contractAddress: Address,
  a: bigint,
  b: bigint,
  progress: RiskProbeProgress = {},
): Promise<RiskProbeResult> {
  assertUint64(a, 'First number');
  assertUint64(b, 'Second number');

  const signer = sdk.signer;
  if (!signer) {
    throw new SignerNotConfiguredError('writeContract');
  }

  progress.onStage?.('encrypting');
  // One batched encryption: both operands go into the same input proof, so the
  // contract can verify each handle with `FHE.fromExternal(handle, inputProof)`.
  const encrypted = await sdk.encrypt({
    values: [
      { value: a, type: 'euint64' },
      { value: b, type: 'euint64' },
    ],
    contractAddress,
    userAddress: account,
  });

  const handleA = encrypted.encryptedValues[0];
  const handleB = encrypted.encryptedValues[1];
  if (!handleA || !handleB || encrypted.encryptedValues.length !== 2) {
    throw new RiskProbeError('The browser encryption did not return two ciphertext handles.');
  }
  progress.onEncrypted?.({ a: handleA, b: handleB });

  progress.onStage?.('submitting');
  const txHash = await signer.writeContract({
    address: contractAddress,
    abi: RISK_ADD_ABI,
    functionName: 'add',
    args: [handleA, handleB, encrypted.inputProof],
  });
  progress.onTxHash?.(txHash);

  progress.onStage?.('mining');
  const receipt = await publicClient.waitForTransactionReceipt({ hash: txHash });
  if (receipt.status !== 'success') {
    throw new RiskProbeError(`The addition transaction reverted on-chain (${txHash}).`);
  }
  progress.onMined?.();

  progress.onStage?.('reading');
  const sumHandle = (await publicClient.readContract({
    address: contractAddress,
    abi: RISK_ADD_ABI,
    functionName: 'getSum',
    account,
  })) as Hex;

  progress.onSumHandle?.(sumHandle);
  if (!sumHandle || /^0x0+$/.test(sumHandle)) {
    throw new RiskProbeError('The contract has no encrypted sum for this account.');
  }

  progress.onStage?.('decrypting');
  const decrypted = await sdk.decryption.decryptValues([
    { encryptedValue: sumHandle, contractAddress },
  ]);
  const clearSum = decrypted[sumHandle];
  if (typeof clearSum !== 'bigint') {
    throw new RiskProbeError('The Zama relayer returned no numeric decryption result.');
  }

  return {
    a: a.toString(),
    b: b.toString(),
    sum: clearSum.toString(),
    encryptedA: handleA,
    encryptedB: handleB,
    sumHandle,
    txHash,
    userAddress: account,
    contractAddress,
    completedAt: new Date().toISOString(),
  };
}
