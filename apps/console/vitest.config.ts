import { defineConfig } from "vitest/config";

// JSX transform comes from tsconfig.json ("jsx": "react-jsx") — Vitest reads it.
export default defineConfig({
  test: {
    // Nothing here touches the DOM: components are asserted through
    // `renderToStaticMarkup`, which keeps the suite free of a jsdom dependency and
    // asserts the rendered TEXT rather than a component's internals.
    environment: "node",
    include: ["test/**/*.test.ts", "test/**/*.test.tsx"],
    // `./src/env.ts` throws at import time when configuration is missing — by design.
    // These are the live testnet values, so tests exercise the same code path a
    // deployed console does. Vitest exposes them on `import.meta.env`.
    env: {
      VITE_STELLAR_RPC_URL: "https://soroban-testnet.stellar.org",
      VITE_STELLAR_NETWORK_PASSPHRASE: "Test SDF Network ; September 2015",
      // The Phase 2 contract, whose settle() calls horizon.test.ts decodes.
      VITE_CONTRACT_ID: "CCA3Q6DBN6XSSNVHJ4J6WDOMKQL2JR3DGR4WKBI4PMZL3DZBCDZOELNO",
      VITE_HORIZON_URL: "https://horizon-testnet.stellar.org",
      // The treasury and the merchant payee. `horizon.test.ts` stubs `fetch`, so no request
      // leaves the machine — but the ACCOUNTS are the real ones, so a scope regression
      // (scanning one account, or the wrong one) shows up as a failure.
      VITE_SETTLEMENT_ACCOUNTS:
        "GBZZPQQHAAABQEHRYIF7GQ4ZL2ULZVRHJNZDOR5SS3XP23DIPX5JWNY3,GB4U7IJPAOXEANDUFEAJHXTBL4YJO7AMVM4Q57D6ABDUMCUXV2C7LLHY",
    },
  },
});
