import { readFile } from "node:fs/promises";
import { Networks as Passphrases } from "@stellar/stellar-sdk";
import { Networks, type SyloxNetwork } from "@sylox/sdk";

/** A public server. Saved hours name it by its host, so that a reader can ask the same one. */
export interface Server {
  name: string;
  url: string;
}

/** Where one token's numbers come from. To follow another token, add one of these. */
export interface TokenSource {
  /** The folder its hours are saved in. */
  folder: string;
  /** The classic asset, `CODE:ISSUER`. */
  asset: string;
  /** The same token's contract, which is how the risk oracle knows it. */
  contract: string;
  feed: { contract: string; symbol: string; decimals: number };
  /** The id of the token's XLM pool. It follows from the two assets and the fixed fee, so there is only one. */
  pool: string;
  /** Nothing before this hour is read or posted. After testnet is wiped and the contracts are there again, move it to the hour that just closed. */
  firstHour: number;
}

export interface KeeperConfig {
  network: SyloxNetwork;
  /** The account the contract accepts hours from. */
  keeper: string;
  tokens: TokenSource[];
  /** Horizon servers. Two are asked and must agree. */
  historyServers: Server[];
  /** RPC servers. Two are asked and must agree, and the third is asked when one of them is down. */
  eventServers: Server[];
}

const server = (url: string): Server => ({ name: new URL(url).host, url });

const HISTORY_SERVERS = [
  "https://horizon-testnet.stellar.org",
  "https://rpc.ankr.com/http/stellar_testnet_horizon",
].map(server);

const EVENT_SERVERS = [
  "https://soroban-testnet.stellar.org",
  "https://soroban-rpc.testnet.stellar.gateway.fm",
  "https://rpc.ankr.com/stellar_testnet_soroban",
].map(server);

/** The parts of `deployments/testnet.json` the keeper needs. `deploy/deploy.sh` writes that file. */
interface Deployment {
  passphrase: string;
  contracts: { risk_oracle: { id: string }; event_registry: { id: string } };
  tracked_asset?: { contract_id: string; classic_asset: string };
  identities: { keeper: string };
}

const TESTNET_DEPLOYMENT = new URL("../../../deployments/testnet.json", import.meta.url);

/** The token that the feed and the pool below belong to. */
const USDC = "USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";

/**
 * `KEEPER_DEPLOYMENT` can name another deployment file, for a practice run
 * against a throwaway copy of the contracts. Only testnet is accepted.
 */
export async function loadConfig(env: NodeJS.ProcessEnv): Promise<KeeperConfig> {
  const deployment = JSON.parse(await readFile(env.KEEPER_DEPLOYMENT || TESTNET_DEPLOYMENT, "utf8")) as Deployment;
  if (deployment.passphrase !== Passphrases.TESTNET) throw new Error("The keeper runs on testnet only, and this deployment file is for another network.");
  if (deployment.tracked_asset?.classic_asset !== USDC) throw new Error(`The keeper follows ${USDC}, and this deployment file is for another token.`);
  return {
    network: {
      ...Networks.Testnet,
      networkPassphrase: deployment.passphrase,
      contracts: { riskOracle: deployment.contracts.risk_oracle.id, eventRegistry: deployment.contracts.event_registry.id },
    },
    keeper: deployment.identities.keeper,
    tokens: [
      {
        folder: "usdc",
        asset: USDC,
        contract: deployment.tracked_asset.contract_id,
        // Reflector's price feed for testnet: a volume weighted average over the large exchanges, against US dollars.
        feed: { contract: "CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63", symbol: "USDC", decimals: 14 },
        pool: "4cd1f6defba237eecbc5fefe259f89ebc4b5edd49116beb5536c4034fc48d63f",
        // The hour after the last sample number, 25 December 2026 at 03:00 UTC.
        firstHour: 499_491,
      },
    ],
    historyServers: HISTORY_SERVERS,
    eventServers: EVENT_SERVERS,
  };
}
