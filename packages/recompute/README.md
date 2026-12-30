# Recompute

Works out one hour's Sylox numbers again from its saved raw readings, and compares them with what the contract holds. [`services/keeper`](../../services/keeper) uses the same code to post them, so the two cannot drift apart.

## Check an hour yourself

```sh
npm ci
npm run build -w packages/sdk -w packages/recompute

git fetch origin keeper-data
newest=$(git ls-tree -r --name-only origin/keeper-data usdc | grep json | tail -n 1)
git show "origin/keeper-data:$newest" > hour.json
node packages/recompute/dist/cli.js hour.json --check
```

This takes the newest saved hour. For another one, put its path in place of `$newest`. Only an hour that was posted can be checked, and posting follows a few minutes after saving.

It prints the numbers and says whether the contract holds exactly these, posted from exactly this file. If anything differs it names the fields and ends with an error. An hour without numbers, for example because prices were missing, is right when the contract holds nothing for it either.

That proves that the numbers come from the file. To check that the file itself is true, ask any public Stellar testnet server for the same things. Do that within seven days, because the servers keep events no longer, and the prices, the flows and the supply come from events. The file says where each reading is from:

| In the file | Where it comes from |
| --- | --- |
| `ledgers` | The first and last ledger that closed in the hour, and the hash of the last one |
| `price` | The `update` events of the feed's contract. `stamp` ends the five minutes that the price is about, and `landed` is when it reached the ledger |
| `pool` | The pool's reserves after the hour's last ledger, from its effects on Horizon |
| `flows` | The token contract's `mint`, `burn`, `clawback` and `set_authorized` events, and the `account_flags_updated` effects of the issuer's account |
| `supply` | Horizon's `/assets` total, taken back to the hour's last ledger with the events since then. It leaves out contract balances whose storage time has run out, so it can come out a little different when you ask later |
| `servers` | The public servers that gave these answers, and agreed |

## The rules

| Number | How it is worked out |
| --- | --- |
| `peg_ratio` | The average of the good prices. An hour has twelve, and at least 9 must be good: above zero, on the ledger within 120 seconds, and not an exact repeat of the one before |
| `peg_ratio_p10` | The good price a tenth of the way up from the lowest, or the average if that is lower |
| `liquidity_2pct` | How much of the token the pool can take before its own price falls 2%: the pool's token side times 1 / √0.98 − 1 |
| `redemption_net` | Redeemed minus issued |
| `supply_change_bps` | The change since the hour before, in hundredths of a percent, rounded toward zero |
| `issuer_actions` | Clawbacks and the amount taken, holders frozen, and changes to the issuer account's settings |

Everything is whole number arithmetic with 7 decimals, so every machine gets the same result. When an hour breaks a rule, for example with only 8 good prices, there are no numbers for it. A gap never becomes a zero.

The exact limits are in [`src/rules.ts`](./src/rules.ts).
