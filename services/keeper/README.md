# Keeper

Reads real numbers for testnet USDC every hour, saves them, and posts them to the [risk oracle](../../contracts/risk-oracle), which works out the score from them. It runs on testnet only, and it posts only while the repository variable `KEEPER_POSTING` is `on`.

## Where the numbers come from

| Number | Source |
| --- | --- |
| Price and low price | [Reflector's](https://reflector.network) price feed on testnet, twelve prices an hour |
| Sellable | The USDC/XLM pool on testnet: how much USDC it can take before its own price falls 2% |
| Net redeemed | The USDC contract's own events: redeemed minus issued |
| Supply | Horizon's total for the token. Horizon stops counting a contract's balance when that balance's storage time runs out, about 30 days after somebody last touched it, so the total can move a little on its own |
| Issuer actions | The same events, for clawbacks and frozen holders, and the issuer's account |

Two things to know when you read them. The price is that of USDC on the large exchanges, because the testnet token has no real market. And one account owns nearly all of the testnet pool, so "sellable" can fall to almost nothing in an hour.

[`packages/recompute`](../../packages/recompute) has the exact rules, and lets anybody check a posted hour.

## What it does when something is wrong

- **Two servers have to agree.** Every reading comes from two public servers. If they differ, or something is missing, the hour is not saved and not posted. A disagreement is also noted, and from then on that hour is only saved once two servers agree. Only prices are different: one that the feed itself never sent is not waited for. The hour is saved without it and not read again, and with fewer than 9 good prices out of 12 it is not posted.
- **If one server is down or far too slow, the other is enough**, but only from 20 minutes after the hour closed. The saved file names the servers it came from. When 24 hours in a row had no second server, somebody has to look at it.
- **It catches up by itself.** The contract takes an hour until 72 hours after it closed, so every run also tries the hours that are still missing, 12 at a time. It always takes the newest one, and in the second half of an hour the oldest ones with it, before they get too old. An hour that is still missing after 72 hours is given up, and the score is worked out without it.
- **It spends little.** At most 50 XLM for one hour and 100 XLM in one run.
- **It knows its own hours.** An hour is saved before it is posted. Before a run posts anything, it compares all hours that the contract shows, which is ten days, with the saved files. If one has other numbers, or no file, somebody else posted it with the keeper's key, and the keeper posts nothing more. The score then goes out of date, which is better than a wrong one.
- **It sends a few emails, not dozens.** A run that fails makes GitHub send one, so it fails only at the times below. The page of every run on GitHub says what was read and posted, and what was not and why.

| What is wrong | When an email comes |
| --- | --- |
| New hours do not come in | When the newest one is 4, 12, 24 and 48 hours behind, and then every day at 08:00 UTC |
| Only a person can fix it | The same, and one more at 2 hours behind. If new hours come in all the same, every day at 08:00 UTC |
| There is no hour from the keeper yet, or the contract cannot be read | Every day at 08:00 and at 20:00 UTC |
| The keeper's account holds less than 500 XLM | Every day at 08:00 UTC |
| A run cannot start, for example without its key, or cannot save while posting is off | Every time |

## How it runs

An outside clock ([cron-job.org](https://cron-job.org)) starts [`keeper.yml`](../../.github/workflows/keeper.yml) at 5 and at 35 minutes past every hour. [`keeper-clock.yml`](../../.github/workflows/keeper-clock.yml) starts it too, in case the outside clock stops. GitHub sends its emails to whoever started a run, so expect none from the runs of that backup clock. If the outside clock stops, cron-job.org is the one to tell you.

1. **read** asks the public servers. It has no key and cannot change anything.
2. **save** adds one file per hour to the `keeper-data` branch, and a note for an hour that two servers disagreed about. Only this job can write to the repository, and it runs no installed packages.
3. **post** sends the saved hours to the contract. Only this job gets the keeper's key, and only on the `main` branch.

Everybody who may push to this repository can also change what is on `keeper-data`, and the keeper posts what it finds there. For testnet that is good enough, because no real money depends on it and the branch keeps a record of every change. Before this runs on the live network, nobody but the save job may be able to write there.

## Try it

This reads 12 hours, the newest one among them, which takes a minute or two, and then asks the contract whether it would take the newest one that it does not have yet. It needs no key and sends nothing. Once the keeper posts, the contract usually has them all, and then the last command only says that nothing was sent.

```sh
npm ci
npm run build -w packages/sdk -w packages/recompute -w services/keeper
mkdir data new
node services/keeper/dist/main.js measure --data data --out new
node services/keeper/dist/main.js post --data new --trial
```

## Looking after it

- **Stop posting:** set the repository variable `KEEPER_POSTING` to `off`. Reading and saving go on. Set it to `on` to post again.
- **Stop everything:** switch off the job at cron-job.org, and the Keeper workflow under Actions.
- **Testnet was wiped:** this happens a few times a year. Set `KEEPER_POSTING` to `off` and deploy the contracts again. Check that Reflector's feed is still at the address in [`src/config.ts`](./src/config.ts), because an hour that was read without prices stays without them. Then move `firstHour` in the same file to the hour that just closed, which also makes the keeper read again. Switch posting on again after a few runs.
- **The contract holds numbers that are not in our files:** something else posts with the keeper's key, such as an old copy of a program, or somebody has it. Stop that first. If the key got out, the admin takes the old account off the Staking contract:

  ```sh
  stellar contract invoke --id <Staking id from deployments/testnet.json> --source-account sylox-testnet-admin --network testnet -- remove_keeper --keeper <old account>
  ```

  Then the admin registers a new account with `add_keeper`. It needs XLM, a trustline for TUSD and 5,000 TUSD, which it stakes itself. The commands for this are in [`deploy/deploy.sh`](../../deploy/deploy.sh). Copy them one by one, and do not run the script itself. Put the account into `deployments/testnet.json` and its key into `SYLOX_KEEPER_SECRET`. Then move `firstHour` past the last wrong hour. The wrong hours count in the score for a week.
- **An hour lost a dispute:** this costs the keeper 1,000 TUSD of its stake of 5,000, and the contract takes no more hours from it until it has staked them again. Leave that hour empty, because the score is worked out without it. If it has to be posted again by hand, move `firstHour` past it, or the keeper takes it for somebody else's.
- **The contract says an hour was posted before, and does not show it:** somebody erased it by calling `build_hour`, which version 2 of the oracle lets anybody do. That hour is lost, and the score is worked out without it. Version 3 of the oracle does not allow it any more.
- **The clock's GitHub token ends:** make a new one like in step 4 below before that day, and put it into the job at cron-job.org. Without it only the backup clock is left, and GitHub sends nobody an email. After more than 25 failures in a row, cron-job.org switches the job off, and then it has to be switched on again.
- **Follow another token:** add it to `tokens` in [`src/config.ts`](./src/config.ts) with its own feed and pool, and register it in the oracle.

## First-time setup

1. **The data branch.** This makes `keeper-data` from [`data-branch`](./data-branch), in a checkout that has that folder:

   ```sh
   start=$(git commit-tree -m 'Start the saved hours' HEAD:services/keeper/data-branch) && git push origin "$start":refs/heads/keeper-data
   ```

   Then look at the new commit on GitHub. If Vercel built anything for it, stop here: the free plan allows 100 builds a day, and one for every saved hour would use up most of them.
2. **The rules.** Whoever can change `main` can use the keeper's key, so this comes before the next step. Under Settings, Rulesets, make two branch rulesets, and set both to Active, because a new one starts as Disabled:
   - For `main`: require a pull request before merging, with 1 approval, and with approval of the most recent push. Put only the repository admin on the bypass list, with "For pull requests only", so that the admin can still merge without waiting for somebody else.
   - For `keeper-data`: nothing but the two rules that are on from the start, "Restrict deletions" and "Block force pushes". Then a saved hour cannot be changed without leaving a trace.
3. **The key.** Under Settings, Environments, make `keeper-testnet`, allow only the branch `main`, and add the secret `SYLOX_KEEPER_SECRET` with the secret key of the account that `deployments/testnet.json` names as the keeper.
4. **The clock.** Make a fine-grained GitHub token with `Sylox-labs` as its resource owner, for this repository only, with read and write access to Actions and nothing else. It ends after 30 days unless you choose longer, and after 366 days at most. Write down that day. At cron-job.org, make a job that sends this at 5 and at 35 minutes past every hour, and switch on its emails for when the job fails, after 3 failures in a row, and for when the job is switched off:

   ```
   POST https://api.github.com/repos/Sylox-labs/sylox/actions/workflows/keeper.yml/dispatches
   Accept: application/vnd.github+json
   Authorization: Bearer <the token>
   {"ref":"main"}
   ```

5. **Emails.** Under your own GitHub settings, Notifications, Actions, choose email, and only for failed workflows.
6. **Posting.** Let it read for a day and compare the saved hours with what the servers say. Make sure that nothing else posts with the keeper's key. Then set the repository variable `KEEPER_POSTING` to `on`, and look at the page of the next run, which says what was posted. After the first real score, change the texts that still call the numbers made up ([#24](https://github.com/Sylox-labs/sylox/issues/24)).
