import { describe, expect, it, vi } from "vitest";
import type { SyloxNetwork } from "../networks.js";
import { riskOracleClient } from "./risk-oracle.js";

const NETWORK: SyloxNetwork = {
  rpcUrl: "https://fake-rpc.example",
  networkPassphrase: "Test SDF Network ; September 2015",
  contracts: { riskOracle: "CFAKE_ORACLE", eventRegistry: "CFAKE_REGISTRY" },
  demoAsset: { contract_id: "CFAKE_DEMO_ASSET", asset_code: "DEMOUSD", issuer: "GFAKE_ISSUER" },
};

describe("riskOracleClient", () => {
  it("talks to the oracle of the network it was given", () => {
    expect(riskOracleClient(NETWORK).options).toMatchObject({
      contractId: "CFAKE_ORACLE",
      networkPassphrase: "Test SDF Network ; September 2015",
      rpcUrl: "https://fake-rpc.example",
    });
  });

  it("needs no signer for reading, and then has nobody to sign for", () => {
    const { publicKey, signTransaction } = riskOracleClient(NETWORK).options;
    expect(publicKey).toBeUndefined();
    expect(signTransaction).toBeUndefined();
  });

  it("writes as the signer it was given", () => {
    const signer = { publicKey: "GFAKE_KEEPER", signTransaction: vi.fn() };
    const { publicKey, signTransaction } = riskOracleClient(NETWORK, signer).options;
    expect(publicKey).toBe("GFAKE_KEEPER");
    expect(signTransaction).toBe(signer.signTransaction);
  });
});
