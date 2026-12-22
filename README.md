# Aegis Expense

Confidential expense reimbursement for small teams. Claim amounts, policy limits, budgets and manager decisions are computed on-chain with **Zama FHEVM** on **BNB Smart Chain**, while the underlying numbers stay encrypted.

> **Status: Step 1 of 6 — FHEVM risk probe.** Only the `RiskAdd` contract, its tests and a browser bench exist so far. The reimbursement contracts, ERC-7984 token, receipts, roles and full product UI come in later steps, and only after this probe is proven on BSC testnet.

---

## Step 1 — What this probe proves

The bench in `web/` runs one complete confidential flow:

1. **Encrypt in the browser.** Two plain integers (`uint64`) are encrypted by Zama's WASM runtime inside the browser tab. The page produces two ciphertext handles and **one** input proof bound to the contract address and the connected wallet. Plaintext never goes to the RPC or the wallet.
2. **Add on-chain.** `RiskAdd.add(encryptedA, encryptedB, inputProof)` verifies both handles against the same proof with `FHE.fromExternal`, computes `FHE.add`, stores the encrypted sum in a per-caller slot, and grants decryption rights to the caller and the contract only (`FHE.allowThis` + `FHE.allow(sum, msg.sender)`).
3. **Decrypt for the caller only.** The page reads `getSum()` for the connected account and asks the Zama relayer to decrypt it. The first decryption triggers an EIP-712 permit signature in the wallet (gasless); the relayer releases the value only if the FHEVM ACL allows that account to read it.

**What the public chain sees:** contract address, caller address, two ciphertext handles, the input proof, the opaque sum handle, and the transaction. **What it never sees:** the two operands or the sum.

### Scope and honest limits

- This is a **risk probe**, not the product. There are no accounts, roles, receipts, tokens or policies yet.
- It is **testnet only** (BSC testnet, chain ID 97, testnet BNB has no value).
- Inputs are `uint64` (0 to 18,446,744,073,709,551,615). FHE `add` wraps modulo 2^64 on overflow, so use small numbers for the probe; overflow protection belongs in the real contract in Step 2.
- Local tests run on the Hardhat plugin's **cleartext simulation stack**, where a mock coprocessor executes the FHE operations. That harness intentionally exposes mock plaintexts in local calldata; real confidentiality only exists on an FHEVM network such as BSC testnet. Tests therefore assert the contract's own outputs (event payload contains only the handle) rather than mock calldata.
- The last completed run is cached in the browser's `localStorage` on that device so a reload keeps the evidence trail. Clear site data to remove it. A later step will decide what the product may persist.

---

## Repository layout

```
aegis-expense/
├── contracts/
│   └── RiskAdd.sol              # Step 1 contract: encrypted add, per-caller sum, ACL grants
├── test/
│   └── RiskAdd.ts               # Local FHEVM tests (node:test via Hardhat 3)
├── ignition/
│   └── modules/RiskAdd.ts       # Hardhat Ignition deployment module
├── hardhat.config.ts            # BSC testnet network + FHEVM plugin
├── web/                         # Vite + React + TypeScript browser bench
│   ├── src/App.tsx              # UI: inputs, live evidence trail, result
│   ├── src/lib/riskAdd.ts       # Zama SDK setup, wallet helpers, full probe flow
│   └── vite.config.ts           # envDir points to the repository-root .env
├── .env.example                 # Template; copy to .env (ignored by git)
└── package.json                 # Contracts / Hardhat project
```

There are two npm packages on purpose: the root is the Hardhat 3 + FHEVM local test project, and `web/` is the browser app. Keeping them separate avoids a dependency clash between `@fhevm/hardhat-plugin-v3` (which needs `@fhevm/sdk` 0.14.x) and `@zama-fhe/sdk` 3.x.

---

## 1. Local checks (no wallet, no funds, no network writes)

Requirements: Node.js 22 or newer (verified on v24.21.0) and npm.

```powershell
cd aegis-expense
npm install
npm test
```

Expected: **10 passing**. The suite covers:

- `17 + 25 = 42` decrypted for the caller;
- distinct 32-byte handles for both operands and the sum;
- the contract's `SumComputed` event carries only the caller and the opaque sum handle (never `42`);
- two callers get isolated sums (`42` and `12`);
- another account cannot decrypt the caller's sum;
- inputs encrypted for another caller are rejected;
- a proof from a different encryption batch is rejected;
- a mixed batch (only one operand covered by the proof) is rejected;
- a tampered proof is rejected;
- a fresh run for the same caller replaces the stored sum (`100 + 250 = 350`).

Then check the browser app compiles:

```powershell
cd web
npm install
npm run build
```

The build prints a chunk-size warning (bundled WASM runtime is a few MB) and exits `0`.

---

## 2. Deploy `RiskAdd` to BSC testnet

> **Use a fresh test-only wallet.** Never put a key that controls real funds into `.env` or into a testnet faucet. You need a small amount of testnet BNB (tBNB) for gas.

**Step 2.1 — Create the test-only wallet and fund it.**
Create a new wallet (for example in a separate MetaMask profile or a brand-new MetaMask install), copy its address, and request testnet BNB from the official BNB Chain testnet faucet. Make sure the wallet is on BSC testnet (chain ID 97) so its address is the same on that network. Export the private key of **that test-only wallet only**.

**Step 2.2 — Create the local `.env` file.**

```powershell
cd aegis-expense
Copy-Item .env.example .env
```

Open `aegis-expense/.env` and paste the test-only private key:

```dotenv
BSC_TESTNET_RPC_URL=https://data-seed-prebsc-1-s1.binance.org:8545
BSC_TESTNET_PRIVATE_KEY=<your test-only private key>
VITE_RISK_ADD_ADDRESS=
```

Save the file. `.env` is listed in `.gitignore`; never commit it, paste the key into chat, or share it.

**Step 2.3 — Deploy.**

```powershell
npm run deploy:risk
```

This runs `hardhat ignition deploy --network bscTestnet ignition/modules/RiskAdd.ts`. Ignition compiles the contract, sends one deployment transaction, and prints the deployed address:

```text
RiskAddModule#RiskAdd - 0x...
Deployed to bscTestnet
```

Deployment records are written to `ignition/deployments/` (ignored by git). You can inspect the contract at `https://testnet.bscscan.com/address/<deployed address>`.

**Step 2.4 — Point the web app at the deployment.**
Set the address in `aegis-expense/.env`:

```dotenv
VITE_RISK_ADD_ADDRESS=0x<deployed address>
```

Vite reads `.env` at startup, so restart `npm run dev` after any change. The deployer key is never exposed to the browser: Vite only inlines variables starting with `VITE_`.

---

## 3. Run the browser probe

```powershell
cd aegis-expense/web
npm run dev
```

Open **http://localhost:5173** in a browser with an injected EVM wallet (MetaMask or compatible). Use the test-only wallet from Step 2.

1. Click **Connect wallet** and approve the connection.
   - If the wallet is on another network, the page calls `wallet_switchEthereumChain` for chain 97 and, if the chain is unknown to the wallet, adds it with `wallet_addEthereumChain`. Approve the prompt.
   - If you dismiss the prompt, click the button again; nothing has been sent.
2. Leave **17** and **25** (or enter any two whole numbers from 0 to 18,446,744,073,709,551,615).
3. Click **Encrypt, add on-chain, decrypt** and follow the evidence trail on the right:
   - **01 Encrypt in browser** — two ciphertext handles appear. The WASM runtime is loading on first use, so this may take a few seconds; the numbers stay in the tab.
   - **02 Add on BSC testnet** — approve the `add` transaction in the wallet. A BscScan link appears; the badge changes from `pending` to `included` once mined.
   - **03 Read encrypted sum handle** — the stored result handle is read from `getSum()`.
   - **04 Decrypt for your wallet** — the first decryption asks for a gasless EIP-712 signature (permit). Approve it. The Zama relayer returns the clear sum, and the panel shows `17 + 25 = 42` with **Verified run**.
4. Reloading the page keeps the last result on this device. Clicking **Run the probe again** creates a new encrypted pair, a new transaction and a new sum.

**Check the privacy claim yourself on BscScan:** open the transaction from step 02. Its input contains the function selector, two 32-byte ciphertext handles and the input proof; the operands and the result do not appear as plaintext. The contract's event and read calls expose handles only; the value is released through the relayer only to a wallet the ACL permits.

### Troubleshooting

| Symptom | What to do |
| --- | --- |
| `No EVM wallet found in this browser` | Open the page in a browser with MetaMask (or another injected EVM wallet) enabled and unlocked. |
| `BNB Smart Chain Testnet is not added` | Approve the add-chain prompt, then click again. |
| `This account has no testnet BNB for gas` | Send tBNB from the faucet to the connected wallet address. |
| `Contract address missing` banner | The build/runtime has no valid `VITE_RISK_ADD_ADDRESS`. Complete Step 2.4 and restart `npm run dev`. |
| Encryption or decryption fails on the public RPC/relayer | Public testnet endpoints can rate-limit or be briefly busy. Wait a few seconds and retry; you can also set `VITE_BSC_TESTNET_RPC_URL` in `.env` to another BSC testnet RPC. Expand **Technical detail** for the underlying error. |
| Wallet asks for a signature after the transaction | That is the decryption permit. It is a free, gasless EIP-712 signature; without it the relayer will not release the sum. |

---

## Configuration reference

All variables live in `aegis-expense/.env` (copy from `.env.example`).

| Variable | Used by | Purpose |
| --- | --- | --- |
| `BSC_TESTNET_RPC_URL` | Hardhat deploy | RPC endpoint for `bscTestnet`. Defaults to the public BNB Chain RPC. |
| `BSC_TESTNET_PRIVATE_KEY` | Hardhat deploy | Private key of the **test-only** deployer. Never exposed to the browser. |
| `VITE_RISK_ADD_ADDRESS` | Web app | Deployed `RiskAdd` address. The run button stays disabled until it is set. |
| `VITE_BSC_TESTNET_RPC_URL` | Web app (optional) | RPC override for contract reads and for adding chain 97 to the wallet. Defaults to the public BNB Chain RPC. |

---

## Versions confirmed on 22 Dec 2026

Checked against the official Zama documentation (docs.zama.org) and the npm registry.

**Contracts / root project**

| Package | Version |
| --- | --- |
| `hardhat` | 3.25.0 |
| `@nomicfoundation/hardhat-toolbox-viem` | 5.0.7 |
| `@nomicfoundation/hardhat-ignition` | 3.1.11 |
| `@fhevm/hardhat-plugin-v3` | 0.14.2 |
| `@fhevm/sdk` (root, used by the plugin) | 0.14.10 |
| `@fhevm/solidity` | 0.14.9 |
| `viem` | 2.58.15 |
| `solc` | 0.8.27 |
| `typescript` | 5.9.3 |

**Web app (`web/`)**

| Package | Version |
| --- | --- |
| `@zama-fhe/sdk` | 3.10.0 |
| `react` / `react-dom` | 19.3.1 |
| `viem` | 2.58.15 |
| `vite` | 8.4.5 |
| `typescript` | 5.9.3 |

Zama SDK preset `bscTestnet` (chain ID 97) resolves the FHEVM host contracts and the shared testnet relayer (`https://relayer.testnet.zama.org`); the testnet relayer needs no API key. The browser setup uses `runtime: { singleThread: true }` for this small probe, so no COOP/COEP headers or SharedArrayBuffer are required.

---

## Roadmap (do not start until the previous step is demonstrated)

1. **Risk probe** — this step: browser encrypt → on-chain add → decrypt on BSC testnet. *(Local half done; testnet run pending.)*
2. Main reimbursement contract + test suite.
3. Testnet deployment + end-to-end run.
4. Screens: owner, employee, manager, accountant, public.
5. Receipt image encryption + upload.
6. README polish, demo data, demo video flow.

---

## License

MIT — see [LICENSE](./LICENSE).
