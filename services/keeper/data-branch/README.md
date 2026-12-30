# Saved hours

This branch holds the raw numbers behind the Sylox risk score of testnet USDC, one file per hour, such as `usdc/2026-12-30/499608.json`. The number in the name is the hour, counted from 1 January 1970 the way the contract counts it.

A file is written once and never changed. When an hour is posted to the risk oracle, the SHA-256 of its file goes with it as `inputs_hash`, so anybody can check that the numbers on the ledger come from this file. For seven days, which is how long public servers keep the events, anybody can also check that the file says what those servers say. [`packages/recompute`](https://github.com/Sylox-labs/sylox/tree/main/packages/recompute) shows how.

A name that ends in `.disagreed` is a note: two servers told different things about that hour, so it is only saved once two of them agree.

The files come from [`services/keeper`](https://github.com/Sylox-labs/sylox/tree/main/services/keeper) on the `main` branch. The `vercel.json` files stop Vercel from building the websites again for every saved hour.
