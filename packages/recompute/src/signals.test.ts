import { describe, expect, it } from "vitest";
import { formatHour, parseHour, type HourFile } from "./hour.js";
import { goodReadings, inputsHash, sellable, signalsFor, type Signals, type Verdict } from "./signals.js";
import { START, hourWith, randomHour, realHour, seeded, type Parts } from "./testing/hours.js";

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
/** 1, in the contract's seven decimals. */
const ONE = 10_000_000n;

function numbersOf(verdict: Verdict): Signals {
  if (!verdict.ok) throw new Error(`no numbers: ${verdict.why}`);
  return verdict.signals;
}

/**
 * The expected numbers do not come from this code. Python worked them out
 * with whole numbers from the raw ledgers of the two hours: the prices the
 * feed stored, what the pool held, and every change of a holder's balance.
 */
describe("two real hours of testnet USDC", () => {
  const NO_ACTIONS = { auth_revocations: 0, clawback_amount: 0n, clawbacks: 0, flag_changes: 0 };

  it("499604, with nothing held for the hour before", () => {
    const text = realHour(499_604);
    const file = parseHour(text);
    expect(goodReadings(file)).toHaveLength(12);
    expect(signalsFor(file, null)).toStrictEqual({
      ok: true,
      signals: {
        peg_ratio: 9_997_464n,
        peg_ratio_p10: 9_997_158n,
        liquidity_2pct: 14_786_654_559_595n,
        redemption_net: -344_484_843_670n,
        supply: 3_994_300_008_188_501n,
        supply_change_bps: 0,
        issuer_actions: NO_ACTIONS,
      },
    });
    expect(hex(inputsHash(text))).toBe("ea484be71fe48de3a2e65b189656034de3da0ad8b4b155b28bea63455b926047");
  });

  it.each([
    ["the supply of the hour before", 3_994_300_008_188_501n],
    ["nothing held for the hour before", null],
  ])("499605, with %s", (_what, previousSupply) => {
    const text = realHour(499_605);
    const file = parseHour(text);
    expect(goodReadings(file)).toHaveLength(12);
    expect(signalsFor(file, previousSupply)).toStrictEqual({
      ok: true,
      signals: {
        peg_ratio: 9_997_640n,
        peg_ratio_p10: 9_997_083n,
        liquidity_2pct: 14_786_947_498_672n,
        redemption_net: -345_424_236_190n,
        supply: 3_994_645_432_424_691n,
        supply_change_bps: 0,
        issuer_actions: NO_ACTIONS,
      },
    });
    expect(hex(inputsHash(text))).toBe("2e3cf967596d11b9822b3e71ddbefe32c5173075f5b65609f478465a5a0f9919");
  });
});

/**
 * Prices for an hour as one row of 13 letters, from the stamp at the hour's
 * start to the one at its end. The same letter is the same price, 0 is a
 * price of zero, and a dot is a reading that is not there.
 */
const pricesFrom = (row: string): (bigint | null)[] =>
  [...row].map((letter) => (letter === "." ? null : letter === "0" ? 0n : ONE + BigInt(letter.charCodeAt(0) - 97)));

const TOO_FEW = (good: number) => ({ ok: false, why: `only ${good} of 12 price readings are good, and 9 are needed` });

describe("which readings are good", () => {
  const ALL = [5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55, 60];

  it.each<[string, string, number[]]>([
    ["twelve prices that all moved", "abcdefghijklm", ALL],
    ["a price that goes back to an earlier one", "abababababaca", ALL],
    ["the first one repeats the price from before the hour", "aabcdefghijkl", ALL.slice(1)],
    ["nothing from before the hour to compare the first one with", ".abcdefghijkl", ALL],
    ["one repeat in the middle", "abcddefghijkl", ALL.filter((minute) => minute !== 20)],
    ["three the same in a row", "abcdddefghijk", ALL.filter((minute) => minute !== 20 && minute !== 25)],
    ["a repeat at the end", "abcdefghijkll", ALL.slice(0, -1)],
    ["a feed that is stuck", "aaaaaaaaaaaaa", []],
    ["a feed that is stuck, with nothing from before the hour", ".aaaaaaaaaaaa", [5]],
    ["a price of zero", "abc0efghijklm", ALL.filter((minute) => minute !== 15)],
    ["a price of zero before the hour", "0bcdefghijklm", ALL],
    ["zeros in a row", "abc00fghijklm", ALL.filter((minute) => minute !== 15 && minute !== 20)],
    ["the old price again after a zero", "abc0cefghijkl", ALL.filter((minute) => minute !== 15)],
    ["only zeros", "0000000000000", []],
    ["a gap", "abc.efghijklm", ALL.filter((minute) => minute !== 15)],
    ["the old price again after a gap", "abc.cefghijkl", ALL.filter((minute) => minute !== 15 && minute !== 20)],
    ["only the reading from before the hour", "a............", []],
    ["no reading at all", ".............", []],
  ])("%s", (_what, row, minutes) => {
    const good = goodReadings(hourWith({ prices: pricesFrom(row) }));
    expect(good.map(({ stamp }) => (stamp - START) / 60)).toStrictEqual(minutes);
  });

  it("a price of the smallest unit is still above zero", () => {
    const prices = Array.from({ length: 13 }, (_, i) => BigInt(1 + (i % 2)));
    expect(goodReadings(hourWith({ prices })).map(({ price }) => price)).toStrictEqual([..."212121212121"]);
  });

  it("gives them back as they are in the file", () => {
    const file = parseHour(realHour(499_604));
    expect(goodReadings(file)).toStrictEqual(file.price.readings.slice(1));
  });
});

describe("an hour needs 9 good readings of 12", () => {
  it.each<[string, string]>([
    ["all twelve", "abcdefghijklm"],
    ["nine, with three gaps", "abcdefghij..."],
    ["nine, with three gaps in between", "a.bc.defg.hij"],
    ["nine, with three zeros", "a0bc0defg0hij"],
    ["nine, with three repeats", "abbccddefghij"],
    ["nine, with one of each, the first repeating the price from before", "aabcde.fgh0ij"],
  ])("%s are enough", (_what, row) => {
    expect(signalsFor(hourWith({ prices: pricesFrom(row) }), null).ok).toBe(true);
  });

  it.each<[string, string, number]>([
    ["eight, with four gaps in between", "a.bc.def.gh.i", 8],
    ["eight, with four zeros", "a0bc0defg0hi0", 8],
    ["eight, with four repeats", "aabbccddefghi", 8],
    ["eight, with a bit of everything", "aabcde.fg00hi", 8],
    ["nine, of which one is from before the hour", "abcdefghi....", 8],
    ["one", "ab...........", 1],
    ["none, because the feed is stuck", "aaaaaaaaaaaaa", 0],
    ["none, because all are zero", "0000000000000", 0],
    ["none, because there is nothing", ".............", 0],
  ])("%s are not", (_what, row, good) => {
    expect(signalsFor(hourWith({ prices: pricesFrom(row) }), null)).toStrictEqual(TOO_FEW(good));
  });
});

describe("the price", () => {
  /** The hour's average and low price for these prices, given in seven decimals with nothing before the hour. */
  const priceOf = (prices: (bigint | null)[], decimals = 7) => {
    const { peg_ratio, peg_ratio_p10 } = numbersOf(signalsFor(hourWith({ decimals, prices: [null, ...prices] }), null));
    return [peg_ratio, peg_ratio_p10];
  };
  /** 1 plus this many thousands of the smallest unit. */
  const thousands = (list: (number | null)[]) => list.map((n) => (n === null ? null : ONE + BigInt(n) * 1_000n));

  it.each<[string, (number | null)[], bigint, bigint]>([
    ["12 readings: the second lowest", [9, 2, 11, 5, 1, 12, 7, 3, 10, 6, 4, 8], 10_006_500n, 10_002_000n],
    ["11 readings: the second lowest", [9, 2, 11, 5, 1, null, 7, 3, 10, 6, 4, 8], 10_006_000n, 10_002_000n],
    ["10 readings: the second lowest", [9, 2, null, 5, 1, null, 7, 3, 10, 6, 4, 8], 10_005_500n, 10_002_000n],
    ["9 readings: the lowest", [9, 2, null, 5, 1, null, 7, 3, null, 6, 4, 8], 10_005_000n, 10_001_000n],
  ])("is the average, and the low price is a tenth of the way up. %s", (_what, list, average, low) => {
    expect(priceOf(thousands(list))).toStrictEqual([average, low]);
  });

  it("leaves zeros, repeats and the reading from before the hour out of the average", () => {
    const prices = thousands([9, 2, null, 5, 1, 1, 7, 3, null, 6, 4, 8]);
    prices[2] = 0n;
    const file = hourWith({ prices: [90_000_000n, ...prices] });
    expect(numbersOf(signalsFor(file, null))).toMatchObject({ peg_ratio: 10_005_000n, peg_ratio_p10: 10_001_000n });
  });

  it("sorts by size and not by spelling", () => {
    const prices = [2n, 1_000n, 30n, 400n, 5n, 60n, 700n, 8n, 90n, 100n, 11n, 12n];
    expect(priceOf(prices)).toStrictEqual([201n, 5n]);
  });

  // Eleven readings at 1.00 and one at 0.50. A tenth of the way up is still 1.00, above the average of 0.9583333.
  it("posts the average as the low price when one reading crashes, because the contract refuses a low price above it", () => {
    const prices = Array.from({ length: 12 }, (_, i) => (i === 7 ? 50_000_000_000_000n : 100_000_000_000_000n + BigInt(i)));
    expect(priceOf(prices, 14)).toStrictEqual([9_583_333n, 9_583_333n]);
  });

  it("posts the crashed price as the low price when two readings crash", () => {
    const prices = Array.from({ length: 12 }, (_, i) => (i === 3 || i === 7 ? 50_000_000_000_000n : 100_000_000_000_000n + BigInt(i)));
    expect(priceOf(prices, 14)).toStrictEqual([9_166_666n, 5_000_000n]);
  });

  it("posts the crashed price as the low price when one of only nine readings crashes", () => {
    const prices = Array.from({ length: 12 }, (_, i) => (i > 8 ? null : i === 7 ? 50_000_000_000_000n : 100_000_000_000_000n + BigInt(i)));
    expect(priceOf(prices, 14)).toStrictEqual([9_444_444n, 5_000_000n]);
  });

  const alternating = (a: bigint, b: bigint) => Array.from({ length: 12 }, (_, i) => (i % 2 === 0 ? a : b));

  it("is rounded down, once, after averaging", () => {
    expect(priceOf(alternating(100_000_018n, 100_000_019n), 8)).toStrictEqual([10_000_001n, 10_000_001n]);
    // Rounding each reading first would give 10000000.
    expect(priceOf(alternating(100_000_019n, 100_000_009n), 8)).toStrictEqual([10_000_001n, 10_000_000n]);
  });

  it.each([7, 8, 13, 14, 17, 18])("comes out the same from a feed with %i decimals", (decimals) => {
    const scale = 10n ** BigInt(decimals - 7);
    const prices = [9, 2, 11, 5, 1, 12, 7, 3, 10, 6, 4, 8].map((n) => (ONE + BigInt(n) * 1_000n) * scale);
    expect(priceOf(prices, decimals)).toStrictEqual([10_006_500n, 10_002_000n]);
  });

  it("can be exactly 2, which the contract still takes", () => {
    expect(priceOf(alternating(19_999_999n, 20_000_001n))).toStrictEqual([20_000_000n, 19_999_999n]);
    // A hair under 2.0000001 rounds down to 2.
    expect(priceOf(alternating(200_000_009_999_999n, 200_000_009_999_998n), 14)).toStrictEqual([20_000_000n, 20_000_000n]);
  });

  it("gives no numbers when it is above 2", () => {
    const why = "the price is above 2, which the contract does not accept";
    for (const prices of [alternating(20_000_000n, 20_000_002n), alternating(30_000_000n, 40_000_000n)]) {
      expect(signalsFor(hourWith({ prices: [null, ...prices] }), null)).toStrictEqual({ ok: false, why });
    }
  });

  it("may have single readings above 2, as long as the average is not", () => {
    const prices = alternating(9_999_999n, 10_000_001n);
    prices[5] = 90_000_001n;
    expect(priceOf(prices)).toStrictEqual([16_666_666n, 9_999_999n]);
  });
});

describe("how much the pool could take", () => {
  it.each<[bigint, bigint]>([
    [0n, 0n],
    [98n, 0n],
    [99n, 1n],
    [10_000_000n, 101_525n],
    [1_456_448_133_130_934n, 14_786_654_559_595n],
    [10_000_000_000_000_000n, 101_525_445_522_107n],
    [10n ** 30n, 101_525_445_522_107n * 10n ** 14n],
  ])("of a pool with %i it is %i", (reserve, expected) => {
    expect(sellable(reserve)).toBe(expected);
  });

  it("lowers the pool's own price by 2% and not by more", () => {
    const random = seeded(3);
    for (let i = 0; i < 500; i++) {
      const reserve = BigInt(random.int(1_000, 9_000_000_000_000_000));
      // Selling x into a pool that holds r of the token takes the price from 1 to (r / (r + x)) squared.
      const priceAfter = (sold: bigint) => ({ part: reserve ** 2n * 100n, whole: (reserve + sold) ** 2n });
      const fits = priceAfter(sellable(reserve));
      expect(fits.part >= 98n * fits.whole).toBe(true);
      const over = priceAfter(sellable(reserve) + 2n);
      expect(over.part < 98n * over.whole).toBe(true);
    }
  });

  it("is measured on the token's side of the pool", () => {
    const file = hourWith({ tokenReserve: 1_000_000_000n, xlmReserve: 7_000_000_000n });
    expect(numbersOf(signalsFor(file, null)).liquidity_2pct).toBe(10_152_544n);
  });

  it("is zero for an empty pool, which is a real reading", () => {
    expect(numbersOf(signalsFor(hourWith({ tokenReserve: 0n, xlmReserve: 5n }), null)).liquidity_2pct).toBe(0n);
  });
});

describe("issuing, redeeming and the issuer's actions", () => {
  it("each go into their own field", () => {
    const file = hourWith({ issued: 30n, redeemed: 700n, clawedBack: 5n, clawbacks: 2, freezes: 3, issuerFlagChanges: 4, supply: 1_000_000n });
    expect(numbersOf(signalsFor(file, null))).toMatchObject({
      redemption_net: 670n,
      supply: 1_000_000n,
      issuer_actions: { auth_revocations: 3, clawback_amount: 5n, clawbacks: 2, flag_changes: 4 },
    });
  });

  it.each<[string, Partial<Parts>, bigint]>([
    ["more issued than redeemed", { issued: 700n, redeemed: 30n }, -670n],
    ["as much issued as redeemed", { issued: 700n, redeemed: 700n }, 0n],
    ["nothing at all", {}, 0n],
    ["only a clawback, which nobody asked to redeem", { clawedBack: 5n }, 0n],
  ])("net redeemed with %s", (_what, parts, expected) => {
    expect(numbersOf(signalsFor(hourWith(parts), null)).redemption_net).toBe(expected);
  });
});

describe("the change in supply", () => {
  /** The hour before had this supply, and everything since is in the hour's own flows. */
  it.each<[string, bigint, Partial<Parts>, number]>([
    ["grew by a tenth", 1_000n, { issued: 100n, supply: 1_100n }, 1_000],
    ["fell by a tenth", 1_000n, { redeemed: 100n, supply: 900n }, -1_000],
    ["fell by a tenth through a clawback", 1_000n, { clawedBack: 100n, supply: 900n }, -1_000],
    ["fell through both", 1_000n, { redeemed: 100n, clawedBack: 200n, supply: 700n }, -3_000],
    ["grew by a third, rounded toward zero", 3n, { issued: 1n, supply: 4n }, 3_333],
    ["fell by a third, rounded toward zero", 3n, { redeemed: 1n, supply: 2n }, -3_333],
    ["grew by exactly 0.01%", 1_000_000n, { issued: 100n, supply: 1_000_100n }, 1],
    ["fell by exactly 0.01%", 1_000_000n, { redeemed: 100n, supply: 999_900n }, -1],
    ["grew by a little less than 0.01%", 1_000_000n, { issued: 99n, supply: 1_000_099n }, 0],
    ["fell by a little less than 0.01%", 1_000_000n, { redeemed: 99n, supply: 999_901n }, 0],
    ["did not move", 1_000_000n, { supply: 1_000_000n }, 0],
    ["did not move, with as much issued as redeemed", 1_000_000n, { issued: 5_000n, redeemed: 5_000n, supply: 1_000_000n }, 0],
    ["fell to almost nothing", 10_000n, { redeemed: 9_999n, supply: 1n }, -9_999],
    ["doubled", 1_000n, { issued: 1_000n, supply: 2_000n }, 10_000],
    ["grew by the most the contract can store", 10_000n, { issued: 2_147_483_647n, supply: 2_147_493_647n }, 2_147_483_647],
  ])("%s", (_what, before, parts, expected) => {
    expect(numbersOf(signalsFor(hourWith(parts), before)).supply_change_bps).toBe(expected);
    // With no hour before to measure against, the hour's own flows say the same.
    expect(numbersOf(signalsFor(hourWith(parts), null)).supply_change_bps).toBe(expected);
  });

  it("is measured against the contract's number and not against ours", () => {
    const file = hourWith({ supply: 1_004_000n });
    expect(numbersOf(signalsFor(file, 1_000_000n)).supply_change_bps).toBe(40);
    expect(numbersOf(signalsFor(file, 1_008_000n)).supply_change_bps).toBe(-39);
    expect(numbersOf(signalsFor(file, null)).supply_change_bps).toBe(0);
  });

  it("is 0 when the hour before had no supply, because the contract compares nothing then", () => {
    expect(numbersOf(signalsFor(hourWith({ issued: 500n, supply: 500n }), 0n)).supply_change_bps).toBe(0);
    expect(numbersOf(signalsFor(hourWith({ issued: 500n, supply: 500n }), null)).supply_change_bps).toBe(0);
    // Up to 0.5% may also be unexplained when the hour before had none.
    expect(numbersOf(signalsFor(hourWith({ issued: 995n, supply: 1_000n }), 0n)).supply_change_bps).toBe(0);
  });

  it("is 0 and not a wild number when a file claims more was issued than there is", () => {
    expect(numbersOf(signalsFor(hourWith({ issued: 200n, supply: 100n }), null)).supply_change_bps).toBe(0);
  });

  it("gives no numbers when it is more than the contract can store", () => {
    const why = "the supply grew by more than the contract can store";
    const file = hourWith({ issued: 2_147_483_648n, supply: 2_147_493_648n });
    expect(signalsFor(file, 10_000n)).toStrictEqual({ ok: false, why });
    expect(signalsFor(file, null)).toStrictEqual({ ok: false, why });
  });
});

describe("a supply that moved with nothing to explain it", () => {
  const WHY = "the supply moved by more than 0.5% with no issuing or redeeming to explain it";

  it.each<[string, bigint, Partial<Parts>, number]>([
    ["0.5% less than the hour before", 1_005_000n, { supply: 1_000_000n }, -49],
    ["0.5% more than the hour before", 995_000n, { supply: 1_000_000n }, 50],
    ["0.5% of what there is at the end, after a lot was issued", 1_010_000n, { issued: 1_000_000n, supply: 2_000_000n }, 9_801],
    ["0.5% of what there is at the end, after a lot was redeemed", 2_005_000n, { redeemed: 1_000_000n, supply: 1_000_000n }, -5_012],
  ])("is fine when it is %s", (_what, before, parts, change) => {
    expect(numbersOf(signalsFor(hourWith(parts), before)).supply_change_bps).toBe(change);
  });

  it.each<[string, bigint, Partial<Parts>]>([
    ["just over 0.5% less than the hour before", 1_005_001n, { supply: 1_000_000n }],
    ["just over 0.5% more than the hour before", 994_999n, { supply: 1_000_000n }],
    ["just over 0.5% of what there is at the end, after a lot was issued", 1_010_001n, { issued: 1_000_000n, supply: 2_000_000n }],
    ["just over 0.5% of what there is at the end, after a lot was redeemed", 2_005_001n, { redeemed: 1_000_000n, supply: 1_000_000n }],
    ["something from nothing", 0n, { supply: 1_000_000n }],
    ["issuing that the supply does not show", 1_000_000n, { issued: 100_000n, supply: 1_000_000n }],
    ["redeeming that the supply does not show", 1_000_000n, { redeemed: 100_000n, supply: 1_000_000n }],
    ["a clawback that the supply does not show", 1_000_000n, { clawedBack: 100_000n, supply: 1_000_000n }],
    ["a supply ten times as large", 1_000_000n, { supply: 10_000_000n }],
  ])("gives no numbers: %s", (_what, before, parts) => {
    expect(signalsFor(hourWith(parts), before)).toStrictEqual({ ok: false, why: WHY });
  });

  it("cannot be seen with no hour before, so the hour's own flows count", () => {
    expect(numbersOf(signalsFor(hourWith({ supply: 10_000_000n }), null)).supply_change_bps).toBe(0);
  });
});

describe("a supply of zero", () => {
  it.each<[string, bigint | null, Partial<Parts>]>([
    ["with no hour before", null, {}],
    ["with none in the hour before either", 0n, {}],
    ["after everything was redeemed", 1_000n, { redeemed: 1_000n }],
    ["after everything was clawed back", 1_000n, { clawedBack: 1_000n }],
  ])("gives no numbers, %s", (_what, before, parts) => {
    expect(signalsFor(hourWith({ ...parts, supply: 0n }), before)).toStrictEqual({ ok: false, why: "the supply is zero" });
  });

  it("a supply of the smallest unit is still a supply", () => {
    expect(numbersOf(signalsFor(hourWith({ supply: 1n }), 1n)).supply).toBe(1n);
  });
});

describe("numbers the contract would take", () => {
  const MOST = (2n ** 127n - 1n) / ONE;
  const fits = (value: number, least: number, most: number) => Number.isInteger(value) && value >= least && value <= most;

  /**
   * The contract's own checks on an hour's numbers, copied by hand from
   * `check_sanity_bounds` and `check_supply_change_consistency` in
   * contracts/risk-oracle/src/lib.rs, with the sizes its fields have.
   * Returns the field it would refuse, or null.
   */
  function refusedField(s: Signals, previousSupply: bigint | null): string | null {
    if (s.peg_ratio < 0n || s.peg_ratio > 2n * ONE) return "peg_ratio";
    if (s.peg_ratio_p10 < 0n || s.peg_ratio_p10 > 2n * ONE || s.peg_ratio_p10 > s.peg_ratio) return "peg_ratio_p10";
    if (s.liquidity_2pct < 0n || s.liquidity_2pct > MOST) return "liquidity_2pct";
    if (s.supply < 0n || s.supply > MOST) return "supply";
    if (!fits(s.supply_change_bps, -(2 ** 31), 2 ** 31 - 1)) return "supply_change_bps";
    if (Object.values(s.issuer_actions).some((value) => typeof value === "number" && !fits(value, 0, 2 ** 32 - 1))) return "issuer_actions";
    if (previousSupply === null || previousSupply === 0n) return null;
    const off = ((s.supply - previousSupply) * 10_000n) / previousSupply - BigInt(s.supply_change_bps);
    return off > 1n || off < -1n ? "supply_change_bps" : null;
  }

  const GOOD: Signals = {
    peg_ratio: ONE,
    peg_ratio_p10: ONE,
    liquidity_2pct: 5n,
    redemption_net: -5n,
    supply: 1_100n,
    supply_change_bps: 1_000,
    issuer_actions: { auth_revocations: 0, clawback_amount: 0n, clawbacks: 0, flag_changes: 0 },
  };

  it.each<[string, Partial<Signals>, string | null]>([
    ["the numbers as they should be", {}, null],
    ["a price of 2", { peg_ratio: 20_000_000n }, null],
    ["a price above 2", { peg_ratio: 20_000_001n }, "peg_ratio"],
    ["a price below 0", { peg_ratio: -1n }, "peg_ratio"],
    ["a low price above the average", { peg_ratio_p10: ONE + 1n }, "peg_ratio_p10"],
    ["a low price below 0", { peg_ratio_p10: -1n }, "peg_ratio_p10"],
    ["less than nothing in the pool", { liquidity_2pct: -1n }, "liquidity_2pct"],
    ["a supply below 0", { supply: -1n }, "supply"],
    ["a change that is 0.01% off", { supply_change_bps: 1_001 }, null],
    ["a change that is 0.02% too high", { supply_change_bps: 1_002 }, "supply_change_bps"],
    ["a change that is 0.02% too low", { supply_change_bps: 998 }, "supply_change_bps"],
    ["a change that does not fit", { supply_change_bps: 2 ** 31 }, "supply_change_bps"],
  ])("the copy of the contract's checks works: %s", (_what, change, refused) => {
    expect(refusedField({ ...GOOD, ...change }, 1_000n)).toBe(refused);
  });

  /** A supply for the hour before: none, zero, the right one, or one that is up to 1% off. */
  function randomPrevious(random: ReturnType<typeof seeded>, file: HourFile): bigint | null {
    const supply = BigInt(file.supply);
    const right = supply - BigInt(file.flows.issued) + BigInt(file.flows.redeemed) + BigInt(file.flows.clawed_back);
    const off = (supply * BigInt(random.int(0, 100))) / 10_000n + BigInt(random.int(0, 1));
    return random.pick([null, 0n, right, right, right + off, right > off ? right - off : 0n]);
  }

  it("are all it ever gives, for 6,000 made-up hours", () => {
    const random = seeded(4);
    const seen = new Map<string, number>();
    for (let i = 0; i < 6_000; i++) {
      const file = parseHour(formatHour(randomHour(random)));
      const previous = randomPrevious(random, file);
      const verdict = signalsFor(file, previous);
      const outcome = verdict.ok ? "numbers" : verdict.why.replace(/^only \d+/, "only so many");
      seen.set(outcome, (seen.get(outcome) ?? 0) + 1);
      if (!verdict.ok) continue;
      const { signals } = verdict;
      expect(refusedField(signals, previous), `hour ${i}: ${formatHour(file)} after ${previous}`).toBeNull();
      if (previous) expect(BigInt(signals.supply_change_bps)).toBe(((signals.supply - previous) * 10_000n) / previous);
    }
    // Every answer has to come up often, or this proves little.
    expect([...seen.keys()].sort()).toStrictEqual([
      "numbers",
      "only so many of 12 price readings are good, and 9 are needed",
      "the price is above 2, which the contract does not accept",
      "the supply grew by more than the contract can store",
      "the supply is zero",
      "the supply moved by more than 0.5% with no issuing or redeeming to explain it",
    ]);
    for (const [outcome, times] of seen) expect(times, outcome).toBeGreaterThan(100);
  });

  it("do not depend on how many decimals the feed uses", () => {
    const random = seeded(5);
    for (let i = 0; i < 1_000; i++) {
      const file = randomHour(random);
      const more = 18 - file.price.decimals;
      const longer = structuredClone(file);
      longer.price.decimals = 18;
      for (const reading of longer.price.readings) if (reading.price !== "0") reading.price += "0".repeat(more);
      expect(signalsFor(longer, null)).toStrictEqual(signalsFor(file, null));
    }
  });
});

describe("when several things are wrong", () => {
  it("the price is named before the supply", () => {
    expect(signalsFor(hourWith({ prices: pricesFrom("............."), supply: 0n }), null)).toStrictEqual(TOO_FEW(0));
  });
});

describe("the fingerprint", () => {
  it.each([
    ["", "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"],
    ["abc", "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"],
    ["h\u00e9 \u20ac", "486502b08260c7995f4dbc554260295e2ee6eacea8ec0a57dd34761834e9e894"],
  ])("of %j is its SHA-256", (text, expected) => {
    expect(hex(inputsHash(text))).toBe(expected);
  });

  it("is 32 plain bytes, which is what the contract's client takes", () => {
    const hash = inputsHash(realHour(499_604));
    expect(hash).toHaveLength(32);
    expect(Object.getPrototypeOf(hash)).toBe(Uint8Array.prototype);
  });

  it("changes with every single letter of the file", () => {
    const text = realHour(499_604);
    const hashes = new Set([hex(inputsHash(text))]);
    for (let at = 0; at < text.length; at += 10) hashes.add(hex(inputsHash(`${text.slice(0, at)}#${text.slice(at + 1)}`)));
    expect(hashes.size).toBe(1 + Math.ceil(text.length / 10));
  });
});
