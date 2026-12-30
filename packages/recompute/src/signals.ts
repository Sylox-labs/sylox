import { createHash } from "node:crypto";
import type { HourFile, PriceReading } from "./hour.js";
import {
  BPS,
  HOUR_SECS,
  MAX_PEG_RATIO,
  MAX_UNEXPLAINED_SUPPLY_BPS,
  MIN_GOOD_READINGS,
  READINGS_PER_HOUR,
  SELLABLE_DENOMINATOR,
  SELLABLE_NUMERATOR,
} from "./rules.js";

/**
 * The numbers the contract stores for one hour, under the contract's own
 * names. What it fills in by itself is left out: who posted, when, and the
 * result of the check on the issuer's service.
 */
export interface Signals {
  peg_ratio: bigint;
  peg_ratio_p10: bigint;
  liquidity_2pct: bigint;
  redemption_net: bigint;
  supply: bigint;
  supply_change_bps: number;
  issuer_actions: {
    auth_revocations: number;
    clawback_amount: bigint;
    clawbacks: number;
    flag_changes: number;
  };
}

/** Either the hour's numbers, or the reason there are none. A gap is never turned into a zero. */
export type Verdict = { ok: true; signals: Signals } | { ok: false; why: string };

/** The readings that count: from this hour, above zero, and not an exact repeat of the one before, which means a stuck feed. */
export function goodReadings(file: HourFile): PriceReading[] {
  const start = file.hour * HOUR_SECS;
  return file.price.readings.filter(
    (reading, i, all) => reading.stamp > start && BigInt(reading.price) > 0n && reading.price !== all[i - 1]?.price,
  );
}

/** How much of the token the pool could take before its own price falls 2%. */
export function sellable(tokenReserve: bigint): bigint {
  return (tokenReserve * SELLABLE_NUMERATOR) / SELLABLE_DENOMINATOR;
}

const MAX_I32 = 2_147_483_647n;

/**
 * Turns one saved hour into the numbers to post.
 *
 * `previousSupply` is the supply the contract holds for the hour before,
 * or null when it holds none. The contract compares the two when an hour
 * is posted, so the change has to be measured against its number and not
 * ours. With none to compare against, the change is the hour's own issuing
 * and redeeming. No score uses this field.
 */
export function signalsFor(file: HourFile, previousSupply: bigint | null): Verdict {
  const good = goodReadings(file);
  if (good.length < MIN_GOOD_READINGS) {
    return { ok: false, why: `only ${good.length} of ${READINGS_PER_HOUR} price readings are good, and ${MIN_GOOD_READINGS} are needed` };
  }
  const toScale = 10n ** BigInt(file.price.decimals - 7);
  const prices = good.map((reading) => BigInt(reading.price)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const pegRatio = prices.reduce((sum, price) => sum + price, 0n) / (BigInt(prices.length) * toScale);
  if (pegRatio > MAX_PEG_RATIO) return { ok: false, why: "the price is above 2, which the contract does not accept" };
  // The same place in the list as the contract's own tenth percentile. It can sit above the average when
  // one reading falls a long way, and the contract refuses that, so the smaller of the two is posted.
  const tenth = prices[Math.floor(prices.length / 10)]! / toScale;

  const issued = BigInt(file.flows.issued);
  const redeemed = BigInt(file.flows.redeemed);
  const clawedBack = BigInt(file.flows.clawed_back);
  const supply = BigInt(file.supply);
  if (supply === 0n) return { ok: false, why: "the supply is zero" };

  const atStart = supply - issued + redeemed + clawedBack;
  const before = previousSupply ?? atStart;
  if (previousSupply !== null) {
    const unexplained = atStart > previousSupply ? atStart - previousSupply : previousSupply - atStart;
    if (unexplained * BPS > supply * MAX_UNEXPLAINED_SUPPLY_BPS) {
      return { ok: false, why: "the supply moved by more than 0.5% with no issuing or redeeming to explain it" };
    }
  }
  // Rounds toward zero, as the contract does. It makes no comparison when the hour before had no supply.
  const change = before > 0n ? ((supply - before) * BPS) / before : 0n;
  if (change > MAX_I32) return { ok: false, why: "the supply grew by more than the contract can store" };

  return {
    ok: true,
    signals: {
      peg_ratio: pegRatio,
      peg_ratio_p10: tenth < pegRatio ? tenth : pegRatio,
      liquidity_2pct: sellable(BigInt(file.pool.token_reserve)),
      redemption_net: redeemed - issued,
      supply,
      supply_change_bps: Number(change),
      issuer_actions: {
        auth_revocations: file.flows.freezes,
        clawback_amount: clawedBack,
        clawbacks: file.flows.clawbacks,
        flag_changes: file.flows.issuer_flag_changes,
      },
    },
  };
}

/** The file's fingerprint, posted next to the numbers as `inputs_hash`: SHA-256 of its exact bytes. */
export function inputsHash(file: string): Uint8Array {
  return new Uint8Array(createHash("sha256").update(file, "utf8").digest());
}
