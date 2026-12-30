import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Asset, LiquidityPoolFeeV18, Networks as Passphrases, StrKey, getLiquidityPoolId } from "@stellar/stellar-sdk";
import { startOfHour } from "@sylox/recompute";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "./config.js";

const deploymentPath = (name: string) => fileURLToPath(new URL(`../../../deployments/${name}`, import.meta.url));

/** Real shapes and made-up values, each one different, so that a field read from the wrong place shows. */
const PRACTICE = {
  network: "practice",
  passphrase: Passphrases.TESTNET,
  rpc_url: "https://practice.example/rpc",
  contracts: {
    risk_oracle: { id: "THE-RISK-ORACLE" },
    staking: { id: "THE-STAKING" },
    treasury: { id: "THE-TREASURY" },
    event_registry: { id: "THE-EVENT-REGISTRY" },
  },
  tusd: { contract_id: "THE-TUSD-CONTRACT", asset_code: "TUSD", issuer: "THE-TUSD-ISSUER" },
  tracked_asset: { contract_id: "THE-TOKEN", classic_asset: "USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5" },
  identities: { deployer: "THE-DEPLOYER", admin: "THE-ADMIN", issuer: "THE-ISSUER", keeper: "THE-KEEPER" },
};

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "keeper-config-"));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

async function loadWith(deployment: unknown) {
  const path = join(dir, "deployment.json");
  await writeFile(path, typeof deployment === "string" ? deployment : JSON.stringify(deployment));
  return loadConfig({ KEEPER_DEPLOYMENT: path });
}

describe("the settings for testnet", () => {
  it("come from deployments/testnet.json, each from its own field", async () => {
    const file = JSON.parse(await readFile(deploymentPath("testnet.json"), "utf8"));
    const config = await loadConfig({});
    expect(config.network).toMatchObject({
      networkPassphrase: "Test SDF Network ; September 2015",
      contracts: { riskOracle: file.contracts.risk_oracle.id, eventRegistry: file.contracts.event_registry.id },
    });
    expect(config.keeper).toBe(file.identities.keeper);
    expect(config.tokens.map(({ asset, contract }) => ({ asset, contract }))).toEqual([
      { asset: file.tracked_asset.classic_asset, contract: file.tracked_asset.contract_id },
    ]);
  });

  it("follow one token, and read nothing from before the last sample number", async () => {
    const { tokens } = await loadConfig({});
    expect(tokens).toHaveLength(1);
    expect(tokens[0]).toMatchObject({ folder: "usdc", firstHour: 499_491, feed: { symbol: "USDC", decimals: 14 } });
    expect(startOfHour(499_491)).toBe("2026-12-25T03:00:00Z");
  });

  it("name accounts and contracts that can exist", async () => {
    const { keeper, network, tokens } = await loadConfig({});
    expect(StrKey.isValidEd25519PublicKey(keeper)).toBe(true);
    const contracts = [network.contracts.riskOracle, network.contracts.eventRegistry, tokens[0]!.contract, tokens[0]!.feed.contract];
    expect(contracts.filter((id) => !StrKey.isValidContract(id))).toEqual([]);
    expect(new Set(contracts).size).toBe(4);
  });

  it("name the pool that follows from XLM, the token and the one fee there is", async () => {
    const [token] = (await loadConfig({})).tokens;
    const [code, issuer] = token!.asset.split(":");
    expect(LiquidityPoolFeeV18).toBe(30);
    const id = getLiquidityPoolId("constant_product", { assetA: Asset.native(), assetB: new Asset(code!, issuer), fee: LiquidityPoolFeeV18 });
    expect(token!.pool).toBe(Buffer.from(id).toString("hex"));
  });

  it("name the token's contract that follows from the classic asset on testnet", async () => {
    const [token] = (await loadConfig({})).tokens;
    const [code, issuer] = token!.asset.split(":");
    expect(token!.contract).toBe(new Asset(code!, issuer).contractId(Passphrases.TESTNET));
    expect(token!.contract).not.toBe(new Asset(code!, issuer).contractId(Passphrases.PUBLIC));
  });
});

describe("the servers", () => {
  it("are two for history, and two and a spare for events, each named by its host", async () => {
    const { historyServers, eventServers } = await loadConfig({});
    expect(historyServers).toEqual([
      { name: "horizon-testnet.stellar.org", url: "https://horizon-testnet.stellar.org" },
      { name: "rpc.ankr.com", url: "https://rpc.ankr.com/http/stellar_testnet_horizon" },
    ]);
    expect(eventServers).toEqual([
      { name: "soroban-testnet.stellar.org", url: "https://soroban-testnet.stellar.org" },
      { name: "soroban-rpc.testnet.stellar.gateway.fm", url: "https://soroban-rpc.testnet.stellar.gateway.fm" },
      { name: "rpc.ankr.com", url: "https://rpc.ankr.com/stellar_testnet_soroban" },
    ]);
  });

  it("are all for testnet, asked over https, and hold no key", async () => {
    const { historyServers, eventServers } = await loadConfig({});
    for (const { name, url } of [...historyServers, ...eventServers]) {
      const { protocol, host, username, password, search } = new URL(url);
      expect({ protocol, host, username, password, search }).toEqual({ protocol: "https:", host: name, username: "", password: "", search: "" });
      expect(url).toContain("testnet");
      // Paths are added to the end of a history server's address.
      expect(url.endsWith("/")).toBe(false);
    }
  });

  it("have a name of their own within each kind, because a saved hour names them", async () => {
    const { historyServers, eventServers } = await loadConfig({});
    for (const servers of [historyServers, eventServers]) expect(new Set(servers.map(({ name }) => name)).size).toBe(servers.length);
  });
});

describe("a practice copy of the contracts", () => {
  it("is used in place of the real ones, field by field", async () => {
    const [usual, practice] = [await loadConfig({}), await loadWith(PRACTICE)];
    expect(practice).toEqual({
      ...usual,
      network: {
        ...usual.network,
        contracts: { riskOracle: "THE-RISK-ORACLE", eventRegistry: "THE-EVENT-REGISTRY" },
      },
      keeper: "THE-KEEPER",
      tokens: [{ ...usual.tokens[0], contract: "THE-TOKEN" }],
    });
  });

  it("is not used when the setting is empty", async () => {
    expect(await loadConfig({ KEEPER_DEPLOYMENT: "" })).toEqual(await loadConfig({}));
  });

  it("is never swapped for the real one when its file is missing or broken", async () => {
    await expect(loadConfig({ KEEPER_DEPLOYMENT: join(dir, "none.json") })).rejects.toMatchObject({ code: "ENOENT" });
    await expect(loadWith("{")).rejects.toThrow(SyntaxError);
    await expect(loadWith({ ...PRACTICE, contracts: undefined })).rejects.toThrow(TypeError);
  });

  // The price feed and the pool are USDC's, and would give another token wrong numbers.
  const ANOTHER_TOKEN = /^The keeper follows USDC:GBBD47\w+, and this deployment file is for another token\.$/;
  it.each([
    ["another code", `EURC:${PRACTICE.tracked_asset.classic_asset.split(":")[1]}`],
    ["another issuer", "USDC:GCWWB2WYVRE4SSMASR6EMFQ7D3K6BEOLN5UQAXGS5YWPX2ZJ44JYKER5"],
    ["nothing", undefined],
  ])("is refused when it follows a token with %s", async (_what, classic_asset) => {
    await expect(loadWith({ ...PRACTICE, tracked_asset: { contract_id: "THE-TOKEN", classic_asset } })).rejects.toThrow(ANOTHER_TOKEN);
  });

  it("is refused when it follows no token, as the demo with hours of one minute does", async () => {
    await expect(loadConfig({ KEEPER_DEPLOYMENT: deploymentPath("testnet-demo.json") })).rejects.toThrow(ANOTHER_TOKEN);
  });
});

describe("another network", () => {
  const REFUSED = "The keeper runs on testnet only, and this deployment file is for another network.";

  it.each([
    ["the live network", Passphrases.PUBLIC],
    ["futurenet", Passphrases.FUTURENET],
    ["a network on one machine", Passphrases.STANDALONE],
    ["testnet, written another way", "test sdf network ; september 2015"],
    ["testnet with a space after it", `${Passphrases.TESTNET} `],
    ["an empty text", ""],
    ["null", null],
    ["a field that is missing", undefined],
  ])("is refused: %s", async (_what, passphrase) => {
    await expect(loadWith({ ...PRACTICE, passphrase })).rejects.toThrow(new Error(REFUSED));
  });

  it("is refused by its passphrase, whatever name the file gives it", async () => {
    await expect(loadWith({ ...PRACTICE, network: "testnet", passphrase: Passphrases.PUBLIC })).rejects.toThrow(new Error(REFUSED));
    expect((await loadWith({ ...PRACTICE, network: "mainnet" })).network.networkPassphrase).toBe(Passphrases.TESTNET);
  });
});
