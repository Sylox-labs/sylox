import {
  HOUR_FORMAT,
  HOUR_SECS,
  READINGS_PER_HOUR,
  READING_SECS,
  SCALE,
  formatHour,
  parseHour,
  signalsFor,
  startOfHour,
  type Signals,
} from "@sylox/recompute";
import type { SignalSet } from "@sylox/sdk";
import type { TokenSource } from "../config.js";
import { Refused, atHand, type HeldNumbers, type Oracle, type Prepared } from "../oracle.js";

const WINDOW_SECS = 72 * HOUR_SECS;
const RING_SLOTS = 240;
const MAX_LIQUIDITY_OR_SUPPLY = (2n ** 127n - 1n) / SCALE;

/** The codes in contracts/risk-oracle/src/error.rs that a post can end with. */
export const CODE = {
  unknownToken: 100,
  keeperNotActive: 101,
  wrongHour: 102,
  alreadyPosted: 103,
  badNumbers: 104,
  postedInPieces: 115,
} as const;

/**
 * The risk oracle in memory, for one token. It keeps the rules of
 * `post_signals` in contracts/risk-oracle/src/lib.rs and checks them in the
 * same order. Time stands still until a test moves `now`.
 */
export class ContractModel implements Oracle {
  keeperIsActive = true;
  followsToken = true;
  /** Hours that somebody posted in five-minute pieces. */
  readonly inPieces = new Set<number>();
  /** Hours that are refused with a code the rules below would not give. */
  readonly refusedAnyway = new Map<number, number>();
  readonly held = new Map<number, SignalSet>();
  readonly overturned = new Map<number, SignalSet>();

  /** Every hour a trial run was made for, in order. */
  readonly tried: number[] = [];
  /** Every hour that was signed and sent, in order. */
  readonly sent: number[] = [];
  /** What the ledger took for all of them together. */
  paid = 0n;
  price: (hour: number) => { most: bigint; charged: bigint } = () => ({ most: 3_000_000n, charged: 1_200_000n });
  /** Brings a sent hour to the ledger. A test replaces it to lose the answer, or to let somebody else be faster. */
  deliver: (post: () => bigint, hour: number) => Promise<bigint> = async (post) => post();

  constructor(public now: number) {}

  /** Writes an hour without asking any rule, as if it had been posted earlier. */
  put(hour: number, signals: Signals, inputsHash: Uint8Array): void {
    this.held.set(hour, {
      ...signals,
      epoch: BigInt(hour),
      inputs_hash: inputsHash,
      endpoint: { tag: "Unknown", values: undefined },
      posted_at: BigInt(this.now),
      poster: "keeper",
    });
  }

  /** Somebody disputed the hour and won. The contract then takes it again. */
  overturn(hour: number): void {
    this.overturned.set(hour, this.held.get(hour)!);
    this.held.delete(hour);
  }

  /** The code `post_signals` ends with, or null when it takes the hour. */
  refusal(hour: number, s: Signals): number | null {
    const always = this.refusedAnyway.get(hour);
    if (always !== undefined) return always;
    if (!this.keeperIsActive) return CODE.keeperNotActive;
    if (!this.followsToken) return CODE.unknownToken;
    const closedFor = this.now - (hour + 1) * HOUR_SECS;
    if (closedFor < 0 || closedFor > WINDOW_SECS) return CODE.wrongHour;
    if (this.held.has(hour)) return CODE.alreadyPosted;
    if (this.inPieces.has(hour)) return CODE.postedInPieces;

    if (s.peg_ratio < 0n || s.peg_ratio > 2n * SCALE) return CODE.badNumbers;
    if (s.peg_ratio_p10 < 0n || s.peg_ratio_p10 > s.peg_ratio) return CODE.badNumbers;
    if (s.liquidity_2pct < 0n || s.liquidity_2pct > MAX_LIQUIDITY_OR_SUPPLY) return CODE.badNumbers;
    if (s.supply < 0n || s.supply > MAX_LIQUIDITY_OR_SUPPLY) return CODE.badNumbers;
    const before = this.held.get(hour - 1);
    if (before && before.supply !== 0n) {
      const expected = ((s.supply - before.supply) * 10_000n) / before.supply;
      const off = expected - BigInt(s.supply_change_bps);
      if (off < -1n || off > 1n) return CODE.badNumbers;
    }
    return null;
  }

  async postedHours(): Promise<Map<number, HeldNumbers>> {
    // Each place in the ring holds one hour, and a newer one pushes the older one out.
    const ring = new Map<number, number>();
    for (const hour of this.held.keys()) ring.set(hour % RING_SLOTS, Math.max(hour, ring.get(hour % RING_SLOTS) ?? 0));
    return new Map([...ring.values()].map((hour) => [hour, atHand(this.held.get(hour)!)]));
  }

  async landed(hour: number): Promise<SignalSet | null> {
    return this.held.get(hour) ?? null;
  }

  async wasOverturned(hour: number): Promise<boolean> {
    return this.overturned.has(hour);
  }

  async prepare(hour: number, signals: Signals, inputsHash: Uint8Array): Promise<Prepared> {
    this.tried.push(hour);
    const code = this.refusal(hour, signals);
    if (code !== null) throw new Refused(code);
    const { most, charged } = this.price(hour);
    const post = () => {
      this.paid += charged;
      // The ledger checks again. A refusal there costs money too, and comes without its code.
      if (this.refusal(hour, signals) !== null) throw new Error("the transaction failed on the ledger");
      this.put(hour, signals, inputsHash);
      return charged;
    };
    return {
      maxFee: most,
      send: async () => {
        this.sent.push(hour);
        return this.deliver(post, hour);
      },
    };
  }
}

/** A token that exists only in these tests. */
export const TOKEN: TokenSource = {
  folder: "usdc",
  asset: `USDC:G${"A".repeat(55)}`,
  contract: `C${"B".repeat(55)}`,
  feed: { contract: `C${"D".repeat(55)}`, symbol: "USDC", decimals: 14 },
  pool: "ab".repeat(32),
  firstHour: 499_000,
};

/** Supply grows 0.3% an hour, and every seventh hour it falls back. */
export const supplyAfter = (hour: number) => 1_000_000_000_000_000n + BigInt(hour % 7) * 3_000_000_000_000n;

export interface HourChanges {
  /** How many of the twelve prices arrived. */
  prices?: number;
  supply?: bigint;
  token?: TokenSource;
}

/** The text of a valid saved hour. Every hour gets its own numbers, so that two of them can never be mixed up unseen. */
export function hourText(hour: number, { prices = READINGS_PER_HOUR, supply = supplyAfter(hour), token = TOKEN }: HourChanges = {}): string {
  const start = hour * HOUR_SECS;
  const grown = supplyAfter(hour) - supplyAfter(hour - 1);
  const both = BigInt((hour % 10) + 1) * SCALE;
  return formatHour({
    format: HOUR_FORMAT,
    network: "testnet",
    asset: token.asset,
    token: token.contract,
    hour,
    starts: startOfHour(hour),
    ledgers: { first: hour * 720, last: hour * 720 + 719, last_hash: hour.toString(16).padStart(64, "0") },
    price: {
      feed: token.feed.contract,
      symbol: token.feed.symbol,
      decimals: token.feed.decimals,
      readings: Array.from({ length: prices + 1 }, (_, i) => ({
        stamp: start + i * READING_SECS,
        price: (100_000_000_000_000n + BigInt(hour % 1000) * 1_000_000_000n + BigInt(i) * 10_000_000n).toString(),
        landed: start + i * READING_SECS + 30,
      })),
    },
    pool: { id: token.pool, token_reserve: (50_000_000_000_000n + BigInt(hour % 1000) * SCALE).toString(), xlm_reserve: "300000000000000" },
    flows: {
      issued: (grown > 0n ? grown + both : both).toString(),
      redeemed: (grown > 0n ? both : both - grown).toString(),
      clawed_back: "0",
      clawbacks: 0,
      freezes: 0,
      issuer_flag_changes: 0,
    },
    supply: supply.toString(),
    servers: { events: ["events-1.test", "events-2.test"], history: ["history-1.test", "history-2.test"] },
  });
}

/** The numbers that the text of a saved hour gives, against the supply of the hour before. */
export function numbersOf(text: string, previousSupply: bigint | null): Signals {
  const verdict = signalsFor(parseHour(text), previousSupply);
  if (!verdict.ok) throw new Error(verdict.why);
  return verdict.signals;
}
