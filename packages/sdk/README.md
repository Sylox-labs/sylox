# @sylox/sdk

Read issuer risk scores and credit events for Stellar tokens from the [Sylox](https://www.sylox.xyz) protocol.

> **Beta, testnet only.** Testnet scores are a demonstration, not a real risk assessment. Any new beta can change the API, so pin the exact version you tested.

```sh
npm install @sylox/sdk@beta
```

Works with `@stellar/stellar-sdk` 14.6.1 through 17, except 17.0.0. If your project does not have it yet, install it too. If it does, leave it out of the command, so npm keeps your version. Before 16.3.0, TypeScript also needs `skipLibCheck: true`. Sending transactions has only been tested on 17.

## Read a score

```ts
import { Asset } from "@stellar/stellar-sdk";
import { Networks, Sylox } from "@sylox/sdk";

const sylox = new Sylox({ network: Networks.Testnet });

// The oracle knows tokens by contract id, derived from the code and issuer.
const usdc = new Asset("USDC", "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5").contractId(
  Networks.Testnet.networkPassphrase,
);

const score = await sylox.oracle.scoreIfTracked(usdc);
```

Do not show `score.band` on its own. [`@sylox/badge`](https://www.npmjs.com/package/@sylox/badge) decides what to show for you. To do it yourself, check in this order:

1. `score` is `null`: the oracle does not track the token.
2. `score.band.tag` is `"Distress"` or `"Event"`: show it, however old the score is. The oracle forces both while a credit event is open or declared.
3. `score.epoch === 0n`: the token has never been scored, and its `Normal` band is a placeholder.
4. `score.stale` is true, or `Math.floor(Date.now() / 3_600_000) - Number(score.epoch) > 5`: the score is out of date. `epoch` counts hours since 1970. Before version 3 of the oracle, `stale` could be false for days after a long outage, so check both.
5. Otherwise, show `score.band.tag`.

Reads are free simulations and need no account. A contract error throws a `SyloxError` with its `code` and `contractErrorName`. A network failure throws the underlying error. `firstEpoch()` is the exception: it wraps the failure in a `SyloxError` with a `null` code. Reads have no timeout, so add your own.

Each release carries the testnet contract ids it was built with. Upgrade after a testnet redeploy.

## Regenerating after a redeploy

For maintainers: `src/networks.generated.ts` holds the deployed contract ids. After `deployments/testnet.json` changes, run `npm run generate:networks -w packages/sdk`, commit the result and publish a new version.
