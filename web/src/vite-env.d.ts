/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_RISK_ADD_ADDRESS?: string;
  readonly VITE_BSC_TESTNET_RPC_URL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
