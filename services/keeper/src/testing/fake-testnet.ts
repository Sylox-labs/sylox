import { nativeToScVal } from "@stellar/stellar-sdk";
import { HOUR_FORMAT, HOUR_SECS, READING_SECS, READINGS_PER_HOUR, formatHour, startOfHour, type HourFile } from "@sylox/recompute";
import {
  EVENTS_A,
  EVENTS_B,
  HISTORY_A,
  HISTORY_B,
  TOKEN,
  amount,
  assetRecord,
  hashOf,
  priceUpdate,
  reserves,
  steadyLedgers,
  tokenEvent,
  type FakeEvent,
  type History,
  type Ledger,
} from "./fake-servers.js";

type Move = { ledger: Ledger; place: number; name: "mint" | "burn" | "clawback"; value: bigint } | { ledger: Ledger; place: number; name: "set_authorized"; value: boolean };

/** Hours of a made-up testnet, with what its servers know and what the keeper should save. */
export interface Testnet {
  /** The number of each hour, oldest first. */
  hours: number[];
  /** When the last hour closed. The network goes on for another 35 minutes. */
  closed: number;
  history: History;
  events: FakeEvent[];
  /** The token's record as it was after a ledger. */
  assetAfter(sequence: number): History["asset"];
  /** The exact text to save for an hour. It is added up from the made-up movements, forward in time, and not worked back as the keeper does. */
  file(hour: number, servers?: Partial<HourFile["servers"]>): string;
}

const SUPPLY_BEFORE = 400_000_000_000_000n;
const decimal = (units: bigint) => `${units / 10_000_000n}.${(units % 10_000_000n).toString().padStart(7, "0")}`;

/** A testnet that ran for so many hours. No two hours have the same numbers. */
export function testnet(count: number, firstHour = TOKEN.firstHour): Testnet {
  const hours = Array.from({ length: count }, (_, i) => firstHour + i);
  const closed = (firstHour + count) * HOUR_SECS;
  const begins = (firstHour - 1) * HOUR_SECS;
  const ledgers = steadyLedgers(9_000_000, begins, closed + 35 * 60);
  /** The ledger that closed so many seconds after an hour began. */
  const at = (hour: number, seconds: number): Ledger => ledgers[(hour * HOUR_SECS + seconds - begins) / 5]!;
  const after = firstHour + count;

  const moves: Move[] = [
    ...hours.flatMap((hour, i): Move[] => [
      { ledger: at(hour, 0), place: 1, name: "mint", value: 10_000_000_000n + BigInt(i) },
      { ledger: at(hour, 1_000), place: 1, name: "burn", value: 3_000_000_000n + BigInt(i) },
      ...(i === 1 ? ([{ ledger: at(hour, 1_500), place: 1, name: "clawback", value: 70_000_000n }] as const) : []),
      ...(i === 2 ? ([{ ledger: at(hour, 1_500), place: 1, name: "set_authorized", value: false }] as const) : []),
      ...(i === 2 ? ([{ ledger: at(hour, 1_600), place: 1, name: "set_authorized", value: true }] as const) : []),
      { ledger: at(hour, HOUR_SECS - 5), place: 1, name: "mint", value: 50n },
    ]),
    { ledger: at(after, 600), place: 1, name: "burn", value: 11n },
    { ledger: at(after, 1_500), place: 1, name: "mint", value: 999n },
  ];
  const sum = (name: Move["name"], from: number, to: number) =>
    moves.filter((move) => move.name === name && move.ledger.sequence >= from && move.ledger.sequence <= to).reduce((total, move) => total + BigInt(move.value), 0n);
  const supplyAfter = (sequence: number) => SUPPLY_BEFORE + sum("mint", 0, sequence) - sum("burn", 0, sequence) - sum("clawback", 0, sequence);

  const stamps = Array.from({ length: count * READINGS_PER_HOUR + 6 }, (_, i) => firstHour * HOUR_SECS + i * READING_SECS);
  const priceAt = (stamp: number) => 99_980_000_000_000n + BigInt(stamp / READING_SECS);
  const landedAt = (stamp: number) => stamp + 25 + (stamp / READING_SECS) % 2 * 5;
  const updates = stamps.map((stamp) => priceUpdate(at(0, landedAt(stamp)), stamp, [["BTC", 1n], [TOKEN.feed.symbol, priceAt(stamp)], ["XLM", 2n]]));
  const movements = moves.map(({ ledger, place, name, value }) => tokenEvent(name, ledger, place, typeof value === "bigint" ? amount(value) : nativeToScVal(value)));

  const held = (i: number) => ({ token: 10_000_000_000n + BigInt(i), xlm: 7_000_000_000n + BigInt(i) });
  const settingsChanges = (i: number) => (i === 1 ? 2 : 0);

  const assetAfter = (sequence: number) => {
    const inContracts = 5_000_000_001n;
    return { ledger: sequence, record: assetRecord({ authorized: decimal(supplyAfter(sequence) - inContracts), contracts: decimal(inContracts) }) };
  };

  return {
    hours,
    closed,
    history: {
      ledgers,
      // The last trade of every hour also went through a second pool, which the servers list as well.
      poolEffects: hours.flatMap((hour, i) => {
        const trade = { ledger: at(hour, 50).sequence, type: "liquidity_pool_trade" };
        return [
          { ...trade, place: 1, reserves: reserves(decimal(held(i).token), decimal(held(i).xlm)) },
          { ...trade, place: 2, reserves: reserves("1.0000000", "1.0000000"), pool: "5".repeat(64) },
        ];
      }),
      issuerEffects: hours.flatMap((hour, i) =>
        Array.from({ length: settingsChanges(i) }, (_, n) => ({ ledger: at(hour, 0).sequence, place: 5 + n, type: "account_flags_updated" })),
      ),
      asset: assetAfter(ledgers.at(-1)!.sequence),
    },
    events: [...updates, ...movements].sort((a, b) => (a.id < b.id ? -1 : 1)),
    assetAfter,
    file(hour, servers = {}) {
      const i = hour - firstHour;
      const [first, last] = [at(hour, 0).sequence, at(hour, HOUR_SECS - 5).sequence];
      const within = stamps.filter((stamp) => stamp >= hour * HOUR_SECS && stamp <= (hour + 1) * HOUR_SECS);
      return formatHour({
        format: HOUR_FORMAT,
        network: "testnet",
        asset: TOKEN.asset,
        token: TOKEN.contract,
        hour,
        starts: startOfHour(hour),
        ledgers: { first, last, last_hash: hashOf(last) },
        price: { feed: TOKEN.feed.contract, symbol: "TEST", decimals: 14, readings: within.map((stamp) => ({ stamp, price: priceAt(stamp).toString(), landed: landedAt(stamp) })) },
        pool: { id: TOKEN.pool, token_reserve: held(i).token.toString(), xlm_reserve: held(i).xlm.toString() },
        flows: {
          issued: sum("mint", first, last).toString(),
          redeemed: sum("burn", first, last).toString(),
          clawed_back: sum("clawback", first, last).toString(),
          clawbacks: i === 1 ? 1 : 0,
          freezes: i === 2 ? 1 : 0,
          issuer_flag_changes: settingsChanges(i),
        },
        supply: supplyAfter(last).toString(),
        servers: { events: [EVENTS_A.name, EVENTS_B.name], history: [HISTORY_A.name, HISTORY_B.name], ...servers },
      });
    },
  };
}
