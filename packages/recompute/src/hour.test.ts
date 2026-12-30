import { describe, expect, it } from "vitest";
import { HOUR_FORMAT, HourFileError, formatHour, parseHour, startOfHour, type HourFile } from "./hour.js";
import { HOUR, ISSUER, START, TOKEN, hourWith, randomHour, realHour, seeded } from "./testing/hours.js";

const REAL = realHour(HOUR);

/** What JSON itself makes of a value in the saved layout, worked out without the code under test. */
const written = (value: unknown, spaces: number | string = 2) => `${JSON.stringify(value, null, spaces)}\n`;

type Path = (string | number)[];
/** `price.readings[3].stamp` as the steps to get there. */
const steps = (name: string): Path => name.split(/[.[\]]+/).filter(Boolean).map((step) => (/^\d+$/.test(step) ? Number(step) : step));

/** The real hour, not checked, after `change` was made to the object that holds the last step of `name`. */
function realHourAfter(name: string, change: (holder: Record<string | number, unknown>, key: string | number) => void): unknown {
  const root = { file: JSON.parse(REAL) as unknown };
  const path: Path = ["file", ...steps(name)];
  const key = path.pop()!;
  let holder = root as Record<string | number, unknown>;
  for (const step of path) holder = holder[step] as Record<string | number, unknown>;
  change(holder, key);
  return root.file;
}

const realHourWith = (name: string, value: unknown) =>
  realHourAfter(name, (holder, key) => {
    holder[key] = value;
  });

/** Neither writes it nor reads it, for exactly this reason. */
function expectRefused(value: unknown, problem: string, when = ""): void {
  const [where, ...rest] = problem.split(" ");
  const error = new HourFileError(where!, rest.join(" "));
  expect(() => formatHour(value as HourFile), `writing it${when}`).toThrow(error);
  expect(() => parseHour(written(value)), `reading it${when}`).toThrow(error);
}

/** The real hour is refused as soon as this field holds any of these values. */
function expectFieldRefused(name: string, values: readonly unknown[], problem: string): void {
  for (const value of values) expectRefused(realHourWith(name, value), `${name} ${problem}`, ` with ${JSON.stringify(value)}`);
}

/** Writes it, and reads the same back. */
function expectAccepted(value: unknown): void {
  const text = written(value);
  expect(formatHour(value as HourFile)).toBe(text);
  expect(parseHour(text)).toStrictEqual(value);
}

describe("a real saved hour", () => {
  it.each([499_604, 499_605] as const)("%i reads as exactly what is written in it", (hour) => {
    const text = realHour(hour);
    expect(parseHour(text)).toStrictEqual(JSON.parse(text));
    expect(parseHour(text).hour).toBe(hour);
  });

  it.each([499_604, 499_605] as const)("%i is written again byte for byte", (hour) => {
    const text = realHour(hour);
    expect(formatHour(JSON.parse(text) as HourFile)).toBe(text);
  });
});

describe("the one exact form", () => {
  it("is this text", () => {
    const hour = hourWith({
      prices: [null, 9_998_000n, ...Array.from({ length: 10 }, () => null), 9_999_000n],
      tokenReserve: 11n, xlmReserve: 12n, issued: 13n, redeemed: 14n, clawedBack: 15n, clawbacks: 16, freezes: 17, issuerFlagChanges: 18, supply: 19n,
    });
    expect(formatHour(hour)).toBe(`{
  "format": "sylox-hour-1",
  "network": "testnet",
  "asset": "USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
  "token": "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
  "hour": 499604,
  "starts": "2026-12-29T20:00:00Z",
  "ledgers": {
    "first": 6510148,
    "last": 6510867,
    "last_hash": "6666666666666666666666666666666666666666666666666666666666666666"
  },
  "price": {
    "feed": "CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63",
    "symbol": "USDC",
    "decimals": 7,
    "readings": [
      {
        "stamp": 1798574700,
        "price": "9998000",
        "landed": 1798574726
      },
      {
        "stamp": 1798578000,
        "price": "9999000",
        "landed": 1798578026
      }
    ]
  },
  "pool": {
    "id": "4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c",
    "token_reserve": "11",
    "xlm_reserve": "12"
  },
  "flows": {
    "issued": "13",
    "redeemed": "14",
    "clawed_back": "15",
    "clawbacks": 16,
    "freezes": 17,
    "issuer_flag_changes": 18
  },
  "supply": "19",
  "servers": {
    "events": [
      "events-a",
      "events-b"
    ],
    "history": [
      "history-a",
      "history-b"
    ]
  }
}
`);
    expect(HOUR_FORMAT).toBe("sylox-hour-1");
  });

  it("does not depend on the order the fields were filled in", () => {
    const backwards = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(backwards);
      if (typeof value !== "object" || value === null) return value;
      return Object.fromEntries(Object.entries(value).reverse().map(([name, inner]) => [name, backwards(inner)]));
    };
    const reversed = backwards(JSON.parse(REAL)) as HourFile;
    expect(Object.keys(reversed)[0]).toBe("servers");
    expect(formatHour(reversed)).toBe(REAL);
  });

  it("is the same when an hour is written, read and written again, for 1,000 made-up hours", () => {
    const random = seeded(1);
    for (let i = 0; i < 1_000; i++) {
      const hour = randomHour(random);
      const text = formatHour(hour);
      expect(text).toBe(written(hour));
      expect(parseHour(text)).toStrictEqual(hour);
      expect(formatHour(parseHour(text))).toBe(text);
    }
  });
});

describe("the time an hour starts", () => {
  it.each([
    [0, "1970-01-01T00:00:00Z"],
    [23, "1970-01-01T23:00:00Z"],
    [24, "1970-01-02T00:00:00Z"],
    [474_768, "2024-02-29T00:00:00Z"],
    [474_792, "2024-03-01T00:00:00Z"],
    [499_604, "2026-12-29T20:00:00Z"],
    [499_608, "2026-12-30T00:00:00Z"],
    [70_389_527, "9999-12-31T23:00:00Z"],
  ])("hour %i is %s", (hour, starts) => {
    expect(startOfHour(hour)).toBe(starts);
  });
});

describe("what is still allowed", () => {
  it.each<[string, string, unknown]>([
    ["a token code of one letter", "asset", `U:${ISSUER}`],
    ["a token code of twelve letters", "asset", `ABCdef789012:${ISSUER}`],
    ["the fewest decimals", "price.decimals", 7],
    ["the most decimals", "price.decimals", 18],
    ["an hour of a single ledger", "ledgers.first", 6_510_867],
    ["a price that landed at once", "price.readings[3].landed", START + 900],
    ["a price that landed 120 seconds later", "price.readings[3].landed", START + 1_020],
    ["a price of zero", "price.readings[3].price", "0"],
    ["no price at all", "price.readings", []],
    ["an empty pool", "pool.token_reserve", "0"],
    ["an amount far beyond what a number can hold", "supply", "9".repeat(60)],
    ["the largest count a number can hold", "flows.freezes", 9_007_199_254_740_991],
    ["one event server", "servers.events", ["soroban-testnet.stellar.org"]],
    ["one history server", "servers.history", ["horizon-testnet.stellar.org"]],
  ])("%s", (_what, name, value) => {
    expectAccepted(realHourWith(name, value));
  });

  it.each([0, 70_389_527])("hour %i, the first or the last one a date can be written for", (hour) => {
    expectAccepted(hourWith({ hour }));
  });

  it("each of the hour's 13 stamps on its own", () => {
    for (let i = 0; i <= 12; i++) {
      const stamp = START + i * 300;
      expectAccepted(realHourWith("price.readings", [{ stamp, price: "1", landed: stamp }]));
    }
  });
});

describe("the fields", () => {
  const OBJECTS: [string, string[]][] = [
    ["the file", ["format", "network", "asset", "token", "hour", "starts", "ledgers", "price", "pool", "flows", "supply", "servers"]],
    ["ledgers", ["first", "last", "last_hash"]],
    ["price", ["feed", "symbol", "decimals", "readings"]],
    ["price.readings[3]", ["stamp", "price", "landed"]],
    ["pool", ["id", "token_reserve", "xlm_reserve"]],
    ["flows", ["issued", "redeemed", "clawed_back", "clawbacks", "freezes", "issuer_flag_changes"]],
    ["servers", ["events", "history"]],
  ];
  const inside = (where: string, field: string) => (where === "the file" ? field : `${where}.${field}`);

  it.each(OBJECTS)("%s has these and no others", (where, fields) => {
    let found: string[] = [];
    realHourAfter(inside(where, "x"), (holder) => {
      found = Object.keys(holder);
    });
    expect(found).toStrictEqual(fields);
  });

  it.each(OBJECTS.flatMap(([where, fields]) => fields.map((field) => [inside(where, field), where, field] as const)))("%s cannot be left out", (name, where, field) => {
    const without = realHourAfter(name, (holder, key) => {
      delete holder[key];
    });
    expectRefused(without, `${where} is missing ${field}`);
  });

  it("are all named when several are missing", () => {
    expectRefused(realHourWith("ledgers", { last: 2 }), "ledgers is missing first, last_hash");
    expectRefused({}, "the file is missing format, network, asset, token, hour, starts, ledgers, price, pool, flows, supply, servers");
  });

  it.each(OBJECTS)("%s cannot have one more", (where) => {
    const withMore = (names: string[]) =>
      realHourAfter(inside(where, "x"), (holder) => {
        for (const name of names) holder[name] = 1;
      });
    expectRefused(withMore(["note"]), `${where} has unknown fields: note`);
    expectRefused(withMore(["Price", "0"]), `${where} has unknown fields: 0, Price`);
  });

  it("cannot hide behind a name that JavaScript treats in its own way", () => {
    const text = REAL.replace('  "format"', '  "__proto__": {},\n  "format"');
    expect(() => parseHour(text)).toThrow("Not a valid saved hour: the file has unknown fields: __proto__.");
  });
});

describe("a value of the wrong kind", () => {
  const TEXTS = [
    "asset", "token", "ledgers.last_hash", "price.feed", "price.symbol", "price.readings[3].price", "pool.id", "pool.token_reserve", "pool.xlm_reserve",
    "flows.issued", "flows.redeemed", "flows.clawed_back", "supply", "servers.events[0]", "servers.events[1]", "servers.history[0]", "servers.history[1]",
  ];
  const COUNTS = [
    "hour", "ledgers.first", "ledgers.last", "price.decimals", "price.readings[3].stamp", "price.readings[3].landed",
    "flows.clawbacks", "flows.freezes", "flows.issuer_flag_changes",
  ];

  it.each(TEXTS)("%s has to be a text", (name) => {
    expectFieldRefused(name, [null, 5, 0, true, [], ["5"], {}, ""], "is not a text");
  });

  it.each(COUNTS)("%s has to be a whole number of 0 or more", (name) => {
    expectFieldRefused(name, [null, "5", "", true, [], [5], {}, -1, 0.5, 9_007_199_254_740_992, 1e300], "is not a whole number of 0 or more");
    for (const value of [NaN, Infinity, undefined, 5n]) {
      expect(() => formatHour(realHourWith(name, value) as HourFile)).toThrow(`Not a valid saved hour: ${name} is not a whole number of 0 or more.`);
    }
  });

  it.each(["ledgers", "price", "price.readings[3]", "pool", "flows", "servers"])("%s has to be an object", (name) => {
    expectFieldRefused(name, [null, 5, "x", true, []], "is not an object");
  });

  it("the file has to be an object", () => {
    for (const value of [null, 5, "x", true, []]) expectRefused(value, "the file is not an object", ` with ${JSON.stringify(value)}`);
  });

  it("the readings have to be a list", () => {
    expectFieldRefused("price.readings", [null, 5, "x", true, {}], "is not a list");
  });

  it.each(["servers.events", "servers.history"])("%s has to be a list with a name in it", (name) => {
    expectFieldRefused(name, [null, 5, "x", true, {}, []], "is not a list with at least one name");
  });
});

describe("a value that is not written the expected way", () => {
  const HOW = "is not written the expected way";

  it.each([
    "price.readings[3].price", "pool.token_reserve", "pool.xlm_reserve", "flows.issued", "flows.redeemed", "flows.clawed_back", "supply",
  ])("%s has to be a plain whole number", (name) => {
    // The last two are the digit 1 in full width and in Arabic.
    const wrong = ["-1", "-0", "+1", "01", "00", "1.0", "1.", ".5", "1e5", "0x10", " 1", "1 ", "1\n", "\n1", "1,000", "1_000", "1n", "NaN", "\uff11", "\u0661"];
    expectFieldRefused(name, wrong, HOW);
  });

  it.each(["token", "price.feed"])("%s has to be a contract's id", (name) => {
    const wrong = [
      TOKEN.slice(0, -1), `${TOKEN}A`, TOKEN.toLowerCase(), ISSUER, `${TOKEN}\n`, ` ${TOKEN}`,
      ...["0", "1", "8", "9", "-", "a"].map((letter) => TOKEN.slice(0, -1) + letter),
    ];
    expectFieldRefused(name, wrong, HOW);
  });

  it("the asset has to be a code and an issuer", () => {
    const wrong = [
      "native", "USDC", ISSUER, `:${ISSUER}`, `ABCDEFGHIJKLM:${ISSUER}`, `US-DC:${ISSUER}`, `USDC ${ISSUER}`, `USDC:${ISSUER}:`, `USDC:${ISSUER}\n`, ` USDC:${ISSUER}`,
      `USDC:${ISSUER.slice(0, -1)}`, `USDC:${ISSUER}A`, `USDC:${ISSUER.toLowerCase()}`, `USDC:${ISSUER.slice(0, -1)}1`, `USDC:${TOKEN}`,
    ];
    expectFieldRefused("asset", wrong, HOW);
  });

  // A broken byte in the file is read as U+FFFD. In a field that takes any text the file would pass, with the fingerprint of another one.
  const NOT_PLAIN = ["\ufffd", "US\ufffdC", "\u00fcsdc", "\uff35SDC", "USDC\n", " USDC", "US DC"];

  it("price.symbol has to be a name of up to 32 letters, digits and underscores, as a contract writes one", () => {
    for (const right of ["U", "USDC", "USD_C", "usdc", "x".repeat(32)]) expectAccepted(realHourWith("price.symbol", right));
    expectFieldRefused("price.symbol", [...NOT_PLAIN, "x".repeat(33), "USD-C", "USD.C"], HOW);
  });

  it.each(["servers.events[0]", "servers.history[1]"])("%s has to be a host, with its port if it has one", (name) => {
    for (const right of ["a", "rpc.example.com", "soroban-rpc.testnet.example", "localhost:8000", "127.0.0.1:8000"]) expectAccepted(realHourWith(name, right));
    const wrong = [...NOT_PLAIN.map((text) => text.toLowerCase()), "Example.com", "https://example.com", "example.com/rpc", "example.com:", "example.com:80a", ":80", "user@example.com"];
    expectFieldRefused(name, wrong, HOW);
  });

  it.each(["ledgers.last_hash", "pool.id"])("%s has to be 64 small hexadecimal digits", (name) => {
    const right = "0123456789abcdef".repeat(4);
    expectAccepted(realHourWith(name, right));
    const wrong = [right.slice(1), `${right}0`, right.toUpperCase(), `0x${right.slice(2)}`, `g${right.slice(1)}`, `${right}\n`, ` ${right.slice(1)}`];
    expectFieldRefused(name, wrong, HOW);
  });
});

describe("a value that cannot be true", () => {
  it.each<[string, string, unknown, string]>([
    ["a newer format", "format", "sylox-hour-2", "format is not sylox-hour-1"],
    ["a longer format name", "format", "sylox-hour-11", "format is not sylox-hour-1"],
    ["no format", "format", null, "format is not sylox-hour-1"],
    ["the live network", "network", "mainnet", "network is not testnet"],
    ["another spelling of testnet", "network", "Testnet", "network is not testnet"],
    ["no network", "network", null, "network is not testnet"],
    ["another hour", "hour", 499_605, "starts is not the start of this hour"],
    ["the hour before", "starts", "2026-12-29T19:00:00Z", "starts is not the start of this hour"],
    ["a start with thousandths", "starts", "2026-12-29T20:00:00.000Z", "starts is not the start of this hour"],
    ["a start in another time zone", "starts", "2026-12-29T21:00:00+01:00", "starts is not the start of this hour"],
    ["a start in seconds", "starts", START, "starts is not the start of this hour"],
    ["an hour after the year 9999", "hour", 70_389_528, "hour is too far away to be a time"],
    ["an hour no date can hold", "hour", 9_007_199_254_740_991, "hour is too far away to be a time"],
    ["ledgers that end before they begin", "ledgers.first", 6_510_868, "ledgers end before they begin"],
    ["6 decimals", "price.decimals", 6, "price.decimals is not between 7 and 18"],
    ["19 decimals", "price.decimals", 19, "price.decimals is not between 7 and 18"],
    ["an event server named twice", "servers.events", ["a", "a"], "servers.events names a server twice"],
    ["a history server named twice", "servers.history", ["a", "b", "a"], "servers.history names a server twice"],
  ])("%s", (_what, name, value, problem) => {
    expectRefused(realHourWith(name, value), problem);
  });

  it("the hour after the year 9999, even with its own start next to it", () => {
    const file = realHourWith("hour", 70_389_528) as Record<string, unknown>;
    expectRefused({ ...file, starts: "+010000-01-01T00:00:00Z" }, "hour is too far away to be a time");
  });

  it.each([
    ["five minutes before the hour", START - 300],
    ["one second before the hour", START - 1],
    ["one second into the hour", START + 1],
    ["one second before a five minute line", START + 899],
    ["one second after a five minute line", START + 901],
    ["one second after the hour", START + 3_601],
    ["five minutes after the hour", START + 3_900],
    ["a day later", START + 86_400],
    ["in thousandths of a second", START * 1_000],
    ["zero", 0],
  ])("a price stamped %s", (_what, stamp) => {
    expectRefused(realHourWith("price.readings", [{ stamp, price: "1", landed: stamp }]), "price.readings[0].stamp is not one of this hour's times");
  });

  it.each([
    ["one second before its stamp", START + 899],
    ["121 seconds after its stamp", START + 1_021],
    ["a day after its stamp", START + 87_300],
    ["at no time", 0],
  ])("a price that landed %s", (_what, landed) => {
    expectRefused(realHourWith("price.readings[3].landed", landed), "price.readings[3].landed is not within 120 seconds of its stamp");
  });

  const reading = (minute: number) => ({ stamp: START + minute * 60, price: "1", landed: START + minute * 60 });
  it.each([
    ["the first stamp twice", [5, 5, 10]],
    ["the last stamp twice", [50, 55, 55]],
    ["the first two the wrong way round", [10, 5, 15]],
    ["the last two the wrong way round", [50, 60, 55]],
    ["newest first", [60, 55, 50]],
    ["an old one at the end", [5, 10, 15, 0]],
  ])("prices with %s", (_what, minutes) => {
    expectRefused(realHourWith("price.readings", minutes.map(reading)), "price.readings is not in time order");
  });
});

describe("a text that is not in the one exact layout", () => {
  const swap = (from: string, to: string) => (text: string) => text.replace(from, to);
  /** The same file with the fields of one object the other way round. */
  const reordered = (name: string) => () =>
    written(
      realHourAfter(name === "" ? "x" : `${name}.x`, (holder) => {
        const fields = Object.entries(holder).reverse();
        for (const [key] of fields) delete holder[key];
        for (const [key, value] of fields) holder[key] = value;
      }),
    );

  it.each<[string, (text: string) => string]>([
    ["no final newline", (text) => text.slice(0, -1)],
    ["two final newlines", (text) => `${text}\n`],
    ["a space after the end", (text) => `${text} `],
    ["a space before the final newline", (text) => `${text.slice(0, -1)} \n`],
    ["a space before the start", (text) => ` ${text}`],
    ["a newline before the start", (text) => `\n${text}`],
    ["Windows line ends", (text) => text.replaceAll("\n", "\r\n")],
    ["a single Windows line end", (text) => text.replace("\n", "\r\n")],
    ["old Mac line ends", (text) => text.replaceAll("\n", "\r")],
    ["everything on one line", (text) => JSON.stringify(JSON.parse(text))],
    ["everything on one line, with its newline", (text) => written(JSON.parse(text), 0)],
    ["one space instead of two", (text) => written(JSON.parse(text), 1)],
    ["four spaces instead of two", (text) => written(JSON.parse(text), 4)],
    ["tabs", (text) => written(JSON.parse(text), "\t")],
    ["no space after a colon", swap('"hour": 4', '"hour":4')],
    ["two spaces after a colon", swap('"hour": 4', '"hour":  4')],
    ["a space before a colon", swap('"hour": 4', '"hour" : 4')],
    ["a space at the end of a line", swap(",\n", ", \n")],
    ["an empty line", swap(",\n", ",\n\n")],
    ["a list on one line", swap('[\n      "horizon-testnet.stellar.org",\n      "rpc.ankr.com"\n    ]', '["horizon-testnet.stellar.org", "rpc.ankr.com"]')],
    ["a number with a point", swap('"hour": 499604', '"hour": 499604.0')],
    ["a number with an exponent", swap('"hour": 499604', '"hour": 4.99604e5')],
    ["a zero with an exponent", swap('"clawbacks": 0', '"clawbacks": 0e1')],
    ["a zero with a minus", swap('"clawbacks": 0', '"clawbacks": -0')],
    ["a number a little off that rounds to the right one", swap('"hour": 499604', '"hour": 499604.00000000000001')],
    ["a letter written as a code", swap('"symbol": "USDC"', '"symbol": "\\u0055SDC"')],
    ["a field given twice with the same value", swap('  "hour": 499604,\n', '  "hour": 499604,\n  "hour": 499604,\n')],
    ["a field given twice, the last one right", swap('  "hour": 499604,\n', '  "hour": 499605,\n  "hour": 499604,\n')],
    ["an inner field given twice, the last one right", swap('    "issued": "', '    "issued": "1",\n    "issued": "')],
    ["a whole part given twice, the last one right", swap('  "supply": "', '  "supply": "1",\n  "supply": "')],
    ["the file's fields in another order", reordered("")],
    ["the ledgers' fields in another order", reordered("ledgers")],
    ["the price's fields in another order", reordered("price")],
    ["a reading's fields in another order", reordered("price.readings[3]")],
    ["the pool's fields in another order", reordered("pool")],
    ["the flows' fields in another order", reordered("flows")],
    ["the servers' fields in another order", reordered("servers")],
  ])("%s", (_what, change) => {
    const text = change(REAL);
    expect(text).not.toBe(REAL);
    expect(() => parseHour(text)).toThrow(new HourFileError("the file", "is not laid out the exact way it was saved"));
  });

  it.each<[string, (text: string) => string]>([
    ["nothing", () => ""],
    ["only a newline", () => "\n"],
    ["plain words", () => "not found\n"],
    ["a web page", () => "<!doctype html>\n"],
    ["more text after the end", (text) => `${text}x`],
    ["a second hour after the end", (text) => text + text],
    ["a zero byte after the end", (text) => `${text}\0`],
    ["an invisible mark before the start", (text) => `\uFEFF${text}`],
    ["a number with a leading zero", swap('"hour": 499604', '"hour": 0499604')],
    ["a number with a plus", swap('"hour": 499604', '"hour": +499604')],
    ["a hexadecimal number", swap('"hour": 499604', '"hour": 0x79F94')],
    ["a number that is none", swap('"clawbacks": 0', '"clawbacks": NaN')],
    ["a comma after the last field", swap('"rpc.ankr.com"\n', '"rpc.ankr.com",\n')],
    ["no comma between two fields", swap('"network": "testnet",', '"network": "testnet"')],
    ["single quotes", swap('"USDC"', "'USDC'")],
    ["a remark", swap('  "hour"', '  // the hour\n  "hour"')],
    ["a line end inside a text", swap('"USDC"', '"US\nDC"')],
  ])("%s, which is not even JSON", (_what, change) => {
    const text = change(REAL);
    expect(text).not.toBe(REAL);
    expect(() => parseHour(text)).toThrow(new HourFileError("the file", "is not JSON"));
  });

  it("a file that was cut short, wherever that happened", () => {
    for (let length = 0; length < REAL.length; length++) {
      expect(() => parseHour(REAL.slice(0, length)), `the first ${length} letters`).toThrow(HourFileError);
    }
  });

  it("a file with one letter changed, added or lost, unless that makes the exact text of another hour", () => {
    const random = seeded(2);
    let refused = 0;
    let another = 0;
    for (let i = 0; i < 4_000; i++) {
      const at = random.int(0, REAL.length - 1);
      const letter = random.pick(["", " ", "\n", "\r", "\t", "0", "1", "9", "a", "A", "Z", "-", ".", ",", ":", '"', "\\", "{", "]"]);
      const text = REAL.slice(0, at) + letter + REAL.slice(at + random.int(0, 1));
      if (text === REAL) continue;
      let hour: HourFile;
      try {
        hour = parseHour(text);
      } catch (error) {
        expect(error).toBeInstanceOf(HourFileError);
        refused++;
        continue;
      }
      expect(written(hour)).toBe(text);
      another++;
    }
    expect(refused).toBeGreaterThan(3_000);
    expect(another).toBeGreaterThan(100);
  });
});

describe("HourFileError", () => {
  it("says what is wrong and can be told from other errors", () => {
    const error = new HourFileError("supply", "is not a text");
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe("HourFileError");
    expect(error.message).toBe("Not a valid saved hour: supply is not a text.");
  });
});
