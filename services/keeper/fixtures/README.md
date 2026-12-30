# Recorded answers

`answers.json` holds what the five public testnet servers in `src/config.ts` answered on 30 December 2026 at 02:54 UTC, when the keeper read hours 499608 and 499609 (00:00 to 02:00 UTC that day). The two "not found" answers about ledger 99,999,999 were recorded a few minutes later, and the ids of the pools at 04:27 UTC, when the servers still gave the same lists. `usdc/` holds the two files that came out.

Nothing in the answers was changed, they were only shortened:

- Each record keeps only the fields the keeper reads.
- Pages of 200 ledgers keep both ends and the ledgers around the full hour.
- Each record is stored once, in `rows`. The answers list the places of their records.

The tests look answers up by the whole request (server, method and parameters) and stop at once on a request that is not in here. So a change to what the keeper asks needs a new recording. From `services/keeper`:

    npm run build
    node scripts/record-fixtures.mjs <first hour>

This only reads, needs no key, and asks each server one thing at a time. Best take the two hours that closed last: every event since the first of them is kept too, so older hours make a larger file. The hour and ledger numbers named in `src/measure.test.ts` then have to follow.
