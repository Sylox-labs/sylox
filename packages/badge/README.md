# @sylox/badge

Show a Stellar token's [Sylox](https://www.sylox.xyz) issuer risk next to it in your wallet.

> **Beta, testnet only.** Testnet scores are a demonstration, not a real risk assessment. Any new beta can change the API or the look, so pin the exact version you tested.

```sh
npm install @sylox/badge@beta @sylox/sdk@beta
```

If your project does not have `@stellar/stellar-sdk` yet, install it too. The [`@sylox/sdk` page](https://www.npmjs.com/package/@sylox/sdk) lists the versions that work.

## React

```tsx
import { Asset } from "@stellar/stellar-sdk";
import { RiskBadge } from "@sylox/badge/react";
import { Networks, Sylox } from "@sylox/sdk";

const sylox = new Sylox({ network: Networks.Testnet });

// The oracle knows tokens by contract id. Derive it from the code and issuer you already have.
const contractId = new Asset(code, issuer).contractId(Networks.Testnet.networkPassphrase);
const score = await sylox.oracle.scoreIfTracked(contractId);

<RiskBadge score={score} />;
```

The badge never makes requests, so caching and refreshing stay with you. While `score` is `undefined`, for example because it is still loading, no badge shows. It needs no stylesheet, takes any `<span>` prop, and stays readable on light and dark backgrounds.

## Without React

```ts
import { BADGE_TEXT_COLOR, riskBadge } from "@sylox/badge";

const { kind, label, color } = riskBadge(score);
```

`kind` is `"band"`, `"stale"` or `"unrated"`. Switch on it to use your own words or translations.

## What it shows

| Badge | Meaning |
| --- | --- |
| Normal, Watch, Warning | The oracle's current risk band. |
| Distress | Severe stress, or a credit event is open. |
| Event | A credit event has been declared: the issuer froze, depegged or failed. |
| Data stale | The last score is out of date, so the current risk is unknown. |
| Not rated | Sylox does not track this token, or has not scored it yet. This does **not** mean it is safe. |

## Getting it right

- **A failed request is not "Not rated".** `scoreIfTracked` returns `null` only when the oracle does not track the token, and throws for everything else. If it throws you do not know the risk, so show your own error rather than passing `null`.
- **Distress and Event stay visible when data is old.** The oracle forces both while a credit event is open or declared, so "Data stale" could hide a live event.
- **Refetch whenever you refresh balances.** Scores are hourly, but a credit event can change the band at any moment.
- **Many tokens?** `sylox.oracle.assets()` lists every tracked contract id in one request. Pass `null` for the rest.
- **Showing the number too?** `score.score` runs from 0 (calm) to 100 (severe). Show it beside the badge, never instead of it: a credit event raises the band but not the number, so a token marked Event can still read 0. Leave it out when `kind` is not `"band"`.
- **Rendering on a server?** Pass the same `now`, in milliseconds, to the server and to the first browser render, then stop passing it: a fixed time never goes stale. If your security policy blocks inline styles, a server-rendered badge shows as plain text.
