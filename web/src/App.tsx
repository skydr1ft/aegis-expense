import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import type { Address, Hex } from 'viem';
import { getAddress } from 'viem';

import {
  BSC_TESTNET_CHAIN_ID,
  MAX_UINT64,
  RiskProbeError,
  configuredContractAddress,
  createRiskSdk,
  ensureBscTestnet,
  explorerAddressUrl,
  explorerTxUrl,
  getInjectedWallet,
  humanizeWalletError,
  runRiskProbe,
  truncateMiddle,
  type RiskProbeResult,
  type RiskSdkClients,
} from './lib/riskAdd';

type Stage =
  | 'idle'
  | 'connecting'
  | 'encrypting'
  | 'submitting'
  | 'mining'
  | 'reading'
  | 'decrypting'
  | 'done'
  | 'error';

type StepState = 'waiting' | 'active' | 'done';

interface LiveTrace {
  encryptedA?: Hex;
  encryptedB?: Hex;
  txHash?: Hex;
  mined?: boolean;
  sumHandle?: Hex;
}

const LAST_RUN_KEY = 'aegis-expense.risk-probe.v1';
const BUSY_STAGES: ReadonlySet<Stage> = new Set([
  'connecting',
  'encrypting',
  'submitting',
  'mining',
  'reading',
  'decrypting',
]);

const STAGE_COPY: Record<Stage, string> = {
  idle: 'Ready. Both numbers will be encrypted in this tab before anything is sent.',
  connecting: 'Waiting for your wallet…',
  encrypting: 'Encrypting both numbers in this browser tab…',
  submitting: 'Confirm the addition transaction in your wallet…',
  mining: 'Waiting for BNB Smart Chain Testnet to include the transaction…',
  reading: 'Reading your encrypted sum handle from the contract…',
  decrypting: 'Sign the decryption permit if asked; Zama is releasing your sum…',
  done: 'Complete. The sum was decrypted for your wallet.',
  error: 'Run stopped before completion.',
};

function loadLastRun(): RiskProbeResult | null {
  try {
    const raw = window.localStorage.getItem(LAST_RUN_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<RiskProbeResult>;
    const fields = [
      parsed.a,
      parsed.b,
      parsed.sum,
      parsed.encryptedA,
      parsed.encryptedB,
      parsed.sumHandle,
      parsed.txHash,
      parsed.userAddress,
      parsed.contractAddress,
      parsed.completedAt,
    ];
    if (!fields.every((value) => typeof value === 'string' && value.length > 0)) return null;

    const configured = configuredContractAddress();
    if (configured && parsed.contractAddress!.toLowerCase() !== configured.toLowerCase()) {
      return null;
    }
    return parsed as RiskProbeResult;
  } catch {
    return null;
  }
}

function traceFromResult(result: RiskProbeResult | null): LiveTrace {
  if (!result) return {};
  return {
    encryptedA: result.encryptedA,
    encryptedB: result.encryptedB,
    txHash: result.txHash,
    mined: true,
    sumHandle: result.sumHandle,
  };
}

function parseUintInput(raw: string, label: string): bigint {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new RiskProbeError(`${label} must be a whole number using digits only.`);
  }
  const value = BigInt(trimmed);
  if (value > MAX_UINT64) {
    throw new RiskProbeError(`${label} must fit in a 64-bit unsigned integer (max ${MAX_UINT64.toString()}).`);
  }
  return value;
}

function formatCompletedAt(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function AegisMark() {
  return (
    <svg className="brand-mark" viewBox="0 0 40 44" aria-hidden="true">
      <path
        d="M20 2.5 35.5 8.2v11.6c0 9.7-6.2 17-15.5 21.4C10.7 36.8 4.5 29.5 4.5 19.8V8.2L20 2.5Z"
        fill="none"
        stroke="currentColor"
        strokeWidth="2.1"
        strokeLinejoin="round"
      />
      <path d="M20 12v15.5M12.2 19.8h15.6" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" />
    </svg>
  );
}

function StepCard({
  index,
  title,
  state,
  children,
}: {
  index: string;
  title: string;
  state: StepState;
  children: React.ReactNode;
}) {
  return (
    <li className={`evidence-step is-${state}`}>
      <div className="step-rail" aria-hidden="true">
        <span className="step-index">{state === 'done' ? '✓' : index}</span>
      </div>
      <div className="step-body">
        <div className="step-heading">
          <h3>{title}</h3>
          <span className="step-state">{state === 'done' ? 'done' : state === 'active' ? 'running' : 'waiting'}</span>
        </div>
        <div className="step-detail">{children}</div>
      </div>
    </li>
  );
}

export default function App() {
  const contractAddress = useMemo(() => configuredContractAddress(), []);
  const [initialResult] = useState<RiskProbeResult | null>(() => loadLastRun());

  const [account, setAccount] = useState<Address>();
  const [walletChainId, setWalletChainId] = useState<number | null>(null);
  const [stage, setStage] = useState<Stage>('idle');
  const [trace, setTrace] = useState<LiveTrace>(() => traceFromResult(initialResult));
  const [result, setResult] = useState<RiskProbeResult | null>(initialResult);
  const [error, setError] = useState<string>();
  const [rawError, setRawError] = useState<string>();
  const [inputA, setInputA] = useState('17');
  const [inputB, setInputB] = useState('25');

  const sdkRef = useRef<RiskSdkClients | null>(null);
  const sdkAccountRef = useRef<Address | null>(null);

  const disposeSdk = useCallback(() => {
    sdkRef.current?.sdk.terminate();
    sdkRef.current = null;
    sdkAccountRef.current = null;
  }, []);

  useEffect(() => disposeSdk, [disposeSdk]);

  useEffect(() => {
    const ethereum = getInjectedWallet();
    if (!ethereum?.on) return;

    const handleAccountsChanged = (accounts: unknown) => {
      const list = Array.isArray(accounts) ? (accounts as string[]) : [];
      disposeSdk();
      setTrace({});
      setResult(null);
      setError(undefined);
      setRawError(undefined);
      setStage('idle');
      setAccount(list[0] ? getAddress(list[0]) : undefined);
    };
    const handleChainChanged = (chainId: unknown) => {
      if (typeof chainId === 'string') {
        const parsed = Number.parseInt(chainId, 16);
        if (!Number.isNaN(parsed)) setWalletChainId(parsed);
      }
    };

    ethereum.on('accountsChanged', handleAccountsChanged);
    ethereum.on('chainChanged', handleChainChanged);
    return () => {
      ethereum.removeListener?.('accountsChanged', handleAccountsChanged);
      ethereum.removeListener?.('chainChanged', handleChainChanged);
    };
  }, [disposeSdk]);

  const busy = BUSY_STAGES.has(stage);
  const wrongNetwork = account !== undefined && walletChainId !== null && walletChainId !== BSC_TESTNET_CHAIN_ID;
  const completed = result !== null && (stage === 'done' || stage === 'idle');

  const connect = async (): Promise<void> => {
    const ethereum = getInjectedWallet();
    if (!ethereum) {
      setStage('error');
      setError('No EVM wallet found in this browser. Open this page in a wallet-enabled browser such as MetaMask and try again.');
      return;
    }

    setStage('connecting');
    setError(undefined);
    setRawError(undefined);
    try {
      const accounts = (await ethereum.request({ method: 'eth_requestAccounts' })) as string[];
      if (!accounts?.[0]) throw new RiskProbeError('Your wallet did not share an account.');
      await ensureBscTestnet(ethereum);
      const chainHex = (await ethereum.request({ method: 'eth_chainId' })) as string;
      const parsedChain = Number.parseInt(chainHex, 16);
      setWalletChainId(Number.isNaN(parsedChain) ? null : parsedChain);
      setAccount(getAddress(accounts[0]));
      setStage('idle');
    } catch (caught) {
      setStage('error');
      setError(humanizeWalletError(caught));
      setRawError(errorText(caught));
    }
  };

  const run = async (): Promise<void> => {
    if (!account) {
      await connect();
      return;
    }
    if (!contractAddress) return;

    let a: bigint;
    let b: bigint;
    try {
      a = parseUintInput(inputA, 'First number');
      b = parseUintInput(inputB, 'Second number');
    } catch (caught) {
      setStage('error');
      setError(humanizeWalletError(caught));
      setRawError(errorText(caught));
      return;
    }

    const ethereum = getInjectedWallet();
    if (!ethereum) {
      setStage('error');
      setError('No EVM wallet found in this browser. Open this page in a wallet-enabled browser and try again.');
      return;
    }

    setError(undefined);
    setRawError(undefined);
    setResult(null);
    setTrace({});
    setStage('connecting');

    try {
      await ensureBscTestnet(ethereum);
      const chainHex = (await ethereum.request({ method: 'eth_chainId' })) as string;
      const parsedChain = Number.parseInt(chainHex, 16);
      setWalletChainId(Number.isNaN(parsedChain) ? null : parsedChain);

      if (!sdkRef.current || sdkAccountRef.current !== account) {
        disposeSdk();
        sdkRef.current = createRiskSdk(ethereum, account);
        sdkAccountRef.current = account;
      }

      const { sdk, publicClient } = sdkRef.current;
      const nextResult = await runRiskProbe(sdk, publicClient, account, contractAddress, a, b, {
        onStage: (nextStage) => setStage(nextStage),
        onEncrypted: ({ a: encryptedA, b: encryptedB }) =>
          setTrace((current) => ({ ...current, encryptedA, encryptedB })),
        onTxHash: (txHash) => setTrace((current) => ({ ...current, txHash })),
        onMined: () => setTrace((current) => ({ ...current, mined: true })),
        onSumHandle: (sumHandle) => setTrace((current) => ({ ...current, sumHandle })),
      });

      setTrace(traceFromResult(nextResult));
      setResult(nextResult);
      try {
        window.localStorage.setItem(LAST_RUN_KEY, JSON.stringify(nextResult));
      } catch {
        // Storage can be blocked by browser privacy settings; the live result still shows.
      }
      setStage('done');
    } catch (caught) {
      setStage('error');
      setError(humanizeWalletError(caught));
      setRawError(errorText(caught));
    }
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    void (account ? run() : connect());
  };

  const encrypted = Boolean(trace.encryptedA && trace.encryptedB);
  const step1State: StepState = stage === 'encrypting' ? 'active' : encrypted ? 'done' : 'waiting';
  const step2State: StepState =
    stage === 'submitting' || stage === 'mining'
      ? 'active'
      : trace.mined || stage === 'reading' || stage === 'decrypting' || completed
        ? 'done'
        : 'waiting';
  const step3State: StepState = stage === 'reading' ? 'active' : trace.sumHandle ? 'done' : 'waiting';
  const step4State: StepState = stage === 'decrypting' ? 'active' : completed ? 'done' : 'waiting';

  const railStatusLabel =
    stage === 'error' ? 'Halted' : completed ? 'Verified' : busy ? 'In flight' : 'Standby';
  const railStatusTone =
    stage === 'error' ? 'is-error' : completed ? 'is-done' : busy ? 'is-active' : 'is-idle';
  const railStages: { index: string; label: string; state: StepState }[] = [
    { index: '01', label: 'Encrypt', state: step1State },
    { index: '02', label: 'Add on-chain', state: step2State },
    { index: '03', label: 'Read handle', state: step3State },
    { index: '04', label: 'Decrypt', state: step4State },
  ];

  const primaryLabel = !contractAddress
    ? 'Contract not configured'
    : busy
      ? stage === 'connecting'
        ? 'Waiting for wallet…'
        : stage === 'encrypting'
          ? 'Encrypting in browser…'
          : stage === 'submitting'
            ? 'Confirm in wallet…'
            : stage === 'mining'
              ? 'Waiting for testnet…'
              : stage === 'reading'
                ? 'Reading encrypted sum…'
                : 'Decrypting…'
      : !account
        ? 'Connect wallet to run'
        : result
          ? 'Run the probe again'
          : 'Encrypt, add on-chain, decrypt';

  return (
    <div className="page">
      <div className="ambient ambient-one" aria-hidden="true" />
      <div className="ambient ambient-two" aria-hidden="true" />

      <div className="shell">
        <aside className="edge-rail edge-rail-left" aria-label="Probe run index">
          <div className="rail-sticky">
            <div className="rail-progress-block">
              <span className="rail-step-count">
                01<span>/06</span>
              </span>
              <span className="rail-progress-label">Roadmap step</span>
              <div className="rail-ticks" aria-hidden="true">
                {Array.from({ length: 6 }, (_, index) => (
                  <span key={index} className={index === 0 ? 'is-current' : ''} />
                ))}
              </div>
            </div>

            <div className="rail-vertical" aria-hidden="true">
              <span className="rail-vertical-rule" />
              <span className="rail-vertical-text">Private in · Public proof</span>
              <span className="rail-vertical-rule" />
            </div>

            <ol className="rail-stages" aria-label="Probe stages">
              {railStages.map((item) => (
                <li key={item.index} className={`is-${item.state}`}>
                  <span className="rail-stage-dot" aria-hidden="true" />
                  <span className="rail-stage-num">{item.index}</span>
                  <span className="rail-stage-name">{item.label}</span>
                </li>
              ))}
            </ol>
          </div>
        </aside>

        <div className="shell-main">
          <header className="topbar">
            <a className="brand" href="#top" aria-label="Aegis Expense home">
              <AegisMark />
              <span className="brand-text">
                <strong>AEGIS</strong>
                <span>EXPENSE</span>
              </span>
            </a>

            <div className="topbar-right">
              <span className="probe-tag">Risk probe 01</span>
              {account ? (
                <span className={`wallet-chip ${wrongNetwork ? 'is-warning' : ''}`} title={account}>
                  <span className="wallet-dot" aria-hidden="true" />
                  {truncateMiddle(account, 6, 4)}
                  <span className="wallet-network">{wrongNetwork ? 'Chain 97 needed' : 'BSC testnet'}</span>
                </span>
              ) : (
                <button type="button" className="button button-ghost" onClick={() => void connect()} disabled={busy}>
                  Connect wallet
                </button>
              )}
            </div>
          </header>

          <main id="top">
            <section className="hero" aria-labelledby="hero-title">
              <div className="hero-copy">
                <p className="eyebrow">
                  <span className="eyebrow-line" aria-hidden="true" />
                  Step 01 · FHEVM risk probe
                </p>
                <h1 id="hero-title">
                  Two numbers go in. One sum comes out.
                  <br />
                  <em>Neither input is ever seen.</em>
                </h1>
                <p className="hero-lede">
                  A working check of the privacy primitive behind Aegis Expense. Your browser encrypts two numbers, the
                  contract adds them on BNB Smart Chain testnet, and only your wallet can decrypt the result.
                </p>
              </div>

              <aside className="run-card" aria-label="Run conditions">
                <p className="run-card-title">Run conditions</p>
                <dl>
                  <div>
                    <dt>Network</dt>
                    <dd>BNB Smart Chain Testnet · 97</dd>
                  </div>
                  <div>
                    <dt>FHE runtime</dt>
                    <dd>Zama FHEVM · euint64</dd>
                  </div>
                  <div>
                    <dt>Contract</dt>
                    <dd>
                      {contractAddress ? (
                        <a href={explorerAddressUrl(contractAddress)} target="_blank" rel="noreferrer">
                          {truncateMiddle(contractAddress, 10, 6)} ↗
                        </a>
                      ) : (
                        <span className="run-missing">Not configured yet</span>
                      )}
                    </dd>
                  </div>
                  <div>
                    <dt>Reveal rule</dt>
                    <dd>Caller only · ACL enforced</dd>
                  </div>
                </dl>
                <p className="run-footnote">Testnet only. No real funds, no production data.</p>
              </aside>
            </section>

            {!contractAddress && (
              <div className="config-banner" role="status">
                <strong>Contract address missing.</strong> Deploy <code>RiskAdd</code> to BSC testnet, then set{' '}
                <code>VITE_RISK_ADD_ADDRESS</code> in the repository root <code>.env</code> and restart the dev server.
              </div>
            )}

            <section className="workbench" aria-label="Encrypted addition workbench">
              <form className="panel bench" onSubmit={handleSubmit}>
                <div className="panel-head">
                  <div>
                    <p className="panel-kicker">Input · private</p>
                    <h2>Encrypted addition bench</h2>
                  </div>
                  <span className="panel-badge">uint64</span>
                </div>

                <div className="operand-grid">
                  <div className="operand">
                    <label htmlFor="operand-a">First number</label>
                    <input
                      id="operand-a"
                      name="operand-a"
                      className="operand-input"
                      type="text"
                      inputMode="numeric"
                      autoComplete="off"
                      spellCheck={false}
                      value={inputA}
                      onChange={(event) => setInputA(event.target.value.replace(/\D/g, '').slice(0, 20))}
                      disabled={busy}
                      aria-describedby="operand-hint"
                    />
                    <span className="operand-tag">A · encrypted in browser</span>
                  </div>

                  <span className="operator" aria-hidden="true">
                    +
                  </span>

                  <div className="operand">
                    <label htmlFor="operand-b">Second number</label>
                    <input
                      id="operand-b"
                      name="operand-b"
                      className="operand-input"
                      type="text"
                      inputMode="numeric"
                      autoComplete="off"
                      spellCheck={false}
                      value={inputB}
                      onChange={(event) => setInputB(event.target.value.replace(/\D/g, '').slice(0, 20))}
                      disabled={busy}
                      aria-describedby="operand-hint"
                    />
                    <span className="operand-tag">B · encrypted in browser</span>
                  </div>
                </div>

                <p id="operand-hint" className="bench-hint">
                  Whole numbers from 0 to 18,446,744,073,709,551,615. These two values never enter the transaction as
                  plaintext.
                </p>

                <div className="bench-actions">
                  <button
                    type="submit"
                    className="button button-primary"
                    disabled={busy || !contractAddress}
                    aria-busy={busy}
                  >
                    <span>{primaryLabel}</span>
                    {!busy && <span aria-hidden="true">→</span>}
                  </button>
                </div>

                <div className={`status-line is-${stage}`} role="status" aria-live="polite">
                  <span className="status-pip" aria-hidden="true" />
                  <span>{account ? STAGE_COPY[stage] : 'Connect a wallet on BSC testnet to begin.'}</span>
                </div>

                {error && (
                  <div className="error-box" role="alert">
                    <p>{error}</p>
                    {stage === 'error' && (
                      <button type="button" className="button button-quiet" onClick={() => void (account ? run() : connect())} disabled={busy}>
                        Try again
                      </button>
                    )}
                    {rawError && (
                      <details>
                        <summary>Technical detail</summary>
                        <pre>{rawError}</pre>
                      </details>
                    )}
                  </div>
                )}

                <div className="bench-footer">
                  <span className="wallet-label">
                    {account ? (
                      <>
                        Signing as <code title={account}>{truncateMiddle(account, 8, 6)}</code>
                      </>
                    ) : (
                      'No wallet connected'
                    )}
                  </span>
                  <span className="privacy-note">Plaintext stays in this tab</span>
                </div>
              </form>

              <section className="panel evidence" aria-labelledby="evidence-title">
                <div className="panel-head">
                  <div>
                    <p className="panel-kicker">Output · verifiable</p>
                    <h2 id="evidence-title">Evidence trail</h2>
                  </div>
                  <span className={`panel-badge ${completed ? 'is-live' : ''}`}>
                    {completed ? 'Verified run' : 'Live'}
                  </span>
                </div>

                <ol className="evidence-list">
                  <StepCard index="01" title="Encrypt in browser" state={step1State}>
                    {encrypted ? (
                      <div className="hash-stack">
                        <span>
                          A <code title={trace.encryptedA}>{truncateMiddle(trace.encryptedA!, 14, 8)}</code>
                        </span>
                        <span>
                          B <code title={trace.encryptedB}>{truncateMiddle(trace.encryptedB!, 14, 8)}</code>
                        </span>
                      </div>
                    ) : (
                      <p>Two plaintext integers become FHE ciphertext handles through Zama&apos;s WASM runtime.</p>
                    )}
                  </StepCard>

                  <StepCard index="02" title="Add on BSC testnet" state={step2State}>
                    {trace.txHash ? (
                      <div className="tx-row">
                        <a href={explorerTxUrl(trace.txHash)} target="_blank" rel="noreferrer" title={trace.txHash}>
                          View transaction ↗
                        </a>
                        <code>{truncateMiddle(trace.txHash, 10, 6)}</code>
                        <span className="tx-state">{trace.mined ? 'included' : 'pending'}</span>
                      </div>
                    ) : (
                      <p>The contract receives both ciphertext handles and one input proof, then runs FHE.add.</p>
                    )}
                  </StepCard>

                  <StepCard index="03" title="Read encrypted sum handle" state={step3State}>
                    {trace.sumHandle ? (
                      <div className="hash-stack">
                        <span>
                          sum <code title={trace.sumHandle}>{truncateMiddle(trace.sumHandle, 18, 8)}</code>
                        </span>
                      </div>
                    ) : (
                      <p>The stored result is only a 32-byte handle. Its value is still encrypted on-chain.</p>
                    )}
                  </StepCard>

                  <StepCard index="04" title="Decrypt for your wallet" state={step4State}>
                    {completed && result ? (
                      <div className="result-block" aria-live="polite">
                        <div className="equation">
                          <span>{result.a}</span>
                          <span className="equation-op">+</span>
                          <span>{result.b}</span>
                          <span className="equation-op">=</span>
                          <strong>{result.sum}</strong>
                        </div>
                        <p className="result-meta">
                          Decrypted through a wallet-signed Zama permit at {formatCompletedAt(result.completedAt)}.
                        </p>
                      </div>
                    ) : (
                      <p>Your wallet signs a decryption permit; the Zama relayer releases only the value your account may read.</p>
                    )}
                  </StepCard>
                </ol>

                {completed && result && (
                  <div className="proof-strip">
                    <span className="proof-check" aria-hidden="true">
                      ✓
                    </span>
                    <div>
                      <strong>Plaintext in, plaintext out, encrypted in between.</strong>
                      <p>
                        Inputs were encrypted before submission. On-chain, only handles and the transaction remain visible.
                      </p>
                    </div>
                  </div>
                )}
              </section>
            </section>

            <section className="principles" aria-label="What this probe proves">
              <article>
                <span className="principle-num">01</span>
                <h3>Inputs stay private</h3>
                <p>Both operands are encrypted client-side. The transaction carries ciphertext handles and their proofs, not your numbers.</p>
              </article>
              <article>
                <span className="principle-num">02</span>
                <h3>Math happens on-chain</h3>
                <p>FHE.add runs through Zama&apos;s coprocessor on testnet. The contract never needs to see either operand.</p>
              </article>
              <article>
                <span className="principle-num">03</span>
                <h3>Reveal is a permission</h3>
                <p>The contract grants decryption rights to the caller alone. A different wallet cannot read the same sum.</p>
              </article>
            </section>
          </main>

          <footer className="footer">
            <span>Aegis Expense · confidential reimbursement for small teams</span>
            <span>BNB Chain Privacy Hackathon · Zama track</span>
          </footer>
        </div>

        <aside className="edge-rail edge-rail-right" aria-label="Privacy summary">
          <div className="rail-sticky">
            <span className={`rail-status ${railStatusTone}`}>
              <span className="rail-status-dot" aria-hidden="true" />
              {railStatusLabel}
            </span>

            <div className="rail-visibility">
              <div className="rail-pill is-visible">
                <span className="rail-pill-label">Visible on-chain</span>
                <p>Wallet, contract, handles and input proof.</p>
              </div>
              <div className="rail-pill is-sealed">
                <span className="rail-pill-label">Sealed by FHE</span>
                <p>Both operands, the sum and every plaintext value.</p>
              </div>
            </div>

            <p className="rail-rule">Only the wallet that ran the probe can request decryption of its sum.</p>

            <div className="rail-spec">
              <span>Zama FHEVM · euint64</span>
              <span>BNB Smart Chain · 97</span>
            </div>
            <span className="rail-coordinate" aria-hidden="true">
              AEGIS / PROBE 01
            </span>
          </div>
        </aside>
      </div>
    </div>
  );
}
