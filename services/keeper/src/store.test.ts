import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hoursToRead } from "./plan.js";
import { disagreedHours, hourPath, isSaved, readHour, savedHours, writeHourText } from "./store.js";
import { TOKEN, hourText } from "./testing/contract-model.js";

// A computer may list a folder in any order. Here it is always the reverse one, so that nothing can depend on it.
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return { ...fs, readdir: async (path: string, options?: { recursive: boolean }) => (await fs.readdir(path, options)).reverse() };
});

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "keeper-store-"));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

/** The text in the place of an hour. */
const textOf = (hour: number) => readFile(join(dir, hourPath("usdc", hour)), "utf8");

/** Puts a file at a path inside the folder, with every folder on the way. */
async function put(path: string, text = "") {
  await mkdir(dirname(join(dir, path)), { recursive: true });
  await writeFile(join(dir, path), text);
}

describe("where an hour is saved", () => {
  it.each([
    ["the first hour of a day", 499_608, "usdc/2026-12-30/499608.json"],
    ["the last hour of the day before", 499_607, "usdc/2026-12-29/499607.json"],
    ["the last hour of a year", 499_655, "usdc/2026-12-31/499655.json"],
    ["the first hour of the next", 499_656, "usdc/2027-01-01/499656.json"],
    ["a leap day", 509_832, "usdc/2028-02-29/509832.json"],
    ["the day after it", 509_856, "usdc/2028-03-01/509856.json"],
    ["the first hour of all", 0, "usdc/1970-01-01/0.json"],
  ])("%s", (_what, hour, path) => {
    expect(hourPath("usdc", hour)).toBe(join(...path.split("/")));
  });

  it("is a folder of its own for every token", () => {
    expect(hourPath("eurc", 499_608)).toBe(join("eurc", "2026-12-30", "499608.json"));
  });
});

describe("the hours that are saved", () => {
  it("are found across midnight and new year, as numbers", async () => {
    for (const hour of [499_607, 499_608, 499_655, 499_656, 499_657]) await writeHourText(dir, "usdc", hour, "");
    expect(await savedHours(dir, "usdc")).toEqual(new Set([499_607, 499_608, 499_655, 499_656, 499_657]));
  });

  it("are none while the token has no folder yet, or there is no folder at all", async () => {
    expect(await savedHours(dir, "usdc")).toEqual(new Set());
    expect(await savedHours(join(dir, "not", "there"), "usdc")).toEqual(new Set());
  });

  it("are not looked for in another token's folder", async () => {
    await writeHourText(dir, "eurc", 499_608, "");
    expect(await savedHours(dir, "usdc")).toEqual(new Set());
  });

  it("come from the five newest days only, and an older one can be asked for by itself", async () => {
    // One hour a day, from 27 December to 2 January. Written out of order, so that the order of writing cannot matter.
    const noons = [499_548, 499_572, 499_596, 499_620, 499_644, 499_668, 499_692];
    for (const i of [3, 0, 6, 2, 5, 1, 4]) await writeHourText(dir, "usdc", noons[i]!, "");
    expect(await readdir(join(dir, "usdc"))).toHaveLength(7);
    expect(await savedHours(dir, "usdc")).toEqual(new Set(noons.slice(-5)));
    for (const noon of noons) {
      expect(await isSaved(dir, "usdc", noon)).toBe(true);
      // The hour after it, another token, and a folder that is not there.
      expect(await isSaved(dir, "usdc", noon + 1)).toBe(false);
      expect(await isSaved(dir, "eurc", noon)).toBe(false);
      expect(await isSaved(join(dir, "not", "there"), "usdc", noon)).toBe(false);
    }
  });

  it("do not include one that only has a note", async () => {
    await writeHourText(dir, "usdc", 499_608, "", ".disagreed");
    expect(await isSaved(dir, "usdc", 499_608)).toBe(false);
  });

  it("cover every hour that can still be posted, at any time of the day", async () => {
    const newest = 499_703;
    const hours = Array.from({ length: 200 }, (_, i) => newest - i);
    await Promise.all(hours.map((hour) => writeHourText(dir, "usdc", hour, "")));
    const saved = await savedHours(dir, "usdc");
    // A day with nothing but newer hours in it takes one of the five places, so go back a whole day from the newest.
    for (let minute = 0; minute < 24 * 60; minute += 1) {
      const now = (newest + 1) * 3_600 + 120 - minute * 60;
      expect(hoursToRead(now, 0, saved)).toEqual([]);
    }
  });

  it("are not mixed up with other files and folders", async () => {
    await writeHourText(dir, "usdc", 499_608, "");
    const others = ["499609.json.tmp", "499610.json~", ".499611.json", "499612", "hour-499613.json", "499614.jsonl", "499615.JSON", "499616-json", "-1.json", "4996.16.json", "README.md", ".json"];
    for (const name of others) await put(join("usdc", "2026-12-30", name));
    // Neither do folders that are not days take the place of one, wherever they would sort.
    for (const name of ["1", "2026-12-3", "2026-12-30-old", "20261230", "old-2026-12-30", "zz", "2026-12-31.bak"]) await put(join("usdc", name, "499700.json"));
    await put(join("usdc", "499701.json"));
    await put(join("usdc", "zzz.md"));
    await put("499702.json");
    expect(await savedHours(dir, "usdc")).toEqual(new Set([499_608]));
  });

  it("are only those in the exact place of their hour", async () => {
    await writeHourText(dir, "usdc", 499_608, "");
    // The day before and after, another year, zeros in front, and more digits than an hour has.
    await put(join("usdc", "2026-12-29", "499609.json"));
    await put(join("usdc", "2026-12-31", "499610.json"));
    await put(join("usdc", "2025-12-30", "499611.json"));
    await put(join("usdc", "2026-12-30", "0499612.json"));
    await put(join("usdc", "2026-12-30", "999999999999.json"));
    expect(await savedHours(dir, "usdc")).toEqual(new Set([499_608]));
  });

  it("are not taken for none when the folder cannot be read", async () => {
    await put("usdc", "a file where the folder should be");
    await expect(savedHours(dir, "usdc")).rejects.toThrow("ENOTDIR");
  });

  it("are not taken for fewer when one day cannot be read", async () => {
    await writeHourText(dir, "usdc", 499_608, "");
    await put(join("usdc", "2026-12-31"), "a file where the day should be");
    await expect(savedHours(dir, "usdc")).rejects.toThrow("ENOTDIR");
    await expect(isSaved(dir, "usdc", 499_632)).rejects.toThrow("ENOTDIR");
  });
});

describe("the notes about hours that two servers disagreed about", () => {
  it("have the name of the hour and an ending of their own", async () => {
    await writeHourText(dir, "usdc", 499_608, "a and b disagree\n", ".disagreed");
    expect(await readFile(join(dir, "usdc", "2026-12-30", "499608.disagreed"), "utf8")).toBe("a and b disagree\n");
  });

  it("are never taken for the hour, and the hour is never taken for a note", async () => {
    await writeHourText(dir, "usdc", 499_607, "", ".disagreed");
    await writeHourText(dir, "usdc", 499_608, "", ".disagreed");
    await writeHourText(dir, "usdc", 499_608, "");
    await writeHourText(dir, "usdc", 499_609, "");
    await put(join("usdc", "2026-12-30", "499610.disagreed.json"));
    await put(join("usdc", "2026-12-30", "499611.json.disagreed"));
    expect(await disagreedHours(dir, "usdc")).toEqual(new Set([499_607, 499_608]));
    expect(await savedHours(dir, "usdc")).toEqual(new Set([499_608, 499_609]));
  });

  it("cover every hour that can still be posted", async () => {
    const newest = 499_703;
    const hours = Array.from({ length: 73 }, (_, i) => newest - i);
    await Promise.all(hours.map((hour) => writeHourText(dir, "usdc", hour, "", ".disagreed")));
    expect(await disagreedHours(dir, "usdc")).toEqual(new Set(hours));
  });
});

describe("saving an hour", () => {
  it("writes exactly the text, in the hour's place, and nothing else", async () => {
    const text = '{\n  "hour": 499608,\n  "note": "3 \u20ac \u2713"\n}\n';
    await writeHourText(dir, "usdc", 499_608, text);
    expect(await readFile(join(dir, "usdc", "2026-12-30", "499608.json"))).toEqual(Buffer.from(text, "utf8"));
    expect((await readdir(dir, { recursive: true })).sort()).toEqual(["usdc", join("usdc", "2026-12-30"), join("usdc", "2026-12-30", "499608.json")]);
  });

  it("makes the folders it needs, and uses them if they are there", async () => {
    const deep = join(dir, "a", "b");
    await writeHourText(deep, "usdc", 499_608, "one");
    await writeHourText(deep, "usdc", 499_609, "two");
    expect(await savedHours(deep, "usdc")).toEqual(new Set([499_608, 499_609]));
  });

  it.each([
    ["another text", "second"],
    ["the same text", "first"],
    ["an empty text", ""],
  ])("never writes an hour twice: %s is refused and the first text stays", async (_what, text) => {
    await writeHourText(dir, "usdc", 499_608, "first");
    await expect(writeHourText(dir, "usdc", 499_608, text)).rejects.toMatchObject({ code: "EEXIST" });
    expect(await textOf(499_608)).toBe("first");
  });

  it("lets only one of two runs save the same hour", async () => {
    const results = await Promise.allSettled(["one", "two"].map((text) => writeHourText(dir, "usdc", 499_608, text)));
    const winners = results.flatMap(({ status }, i) => (status === "fulfilled" ? [["one", "two"][i]] : []));
    expect(winners).toHaveLength(1);
    expect(await textOf(499_608)).toBe(winners[0]);
  });
});

describe("reading a saved hour", () => {
  const HOUR = 499_608;
  const text = hourText(HOUR);
  const read = async (changed: string) => {
    await writeHourText(dir, TOKEN.folder, HOUR, changed);
    return readHour(dir, TOKEN, HOUR);
  };

  it("gives its exact text and what it says", async () => {
    expect(await read(text)).toEqual({ ok: true, text, file: JSON.parse(text) });
  });

  it.each([
    ["one space more at the end", `${text} `, "Not a valid saved hour: the file is not laid out the exact way it was saved."],
    ["nothing in it", "", "Not a valid saved hour: the file is not JSON."],
    ["another hour in it", hourText(HOUR + 1), "It is about another hour or another token."],
    ["another token's name", hourText(HOUR, { token: { ...TOKEN, asset: `EURC:G${"A".repeat(55)}` } }), "It is about another hour or another token."],
    ["another token's contract", hourText(HOUR, { token: { ...TOKEN, contract: `C${"E".repeat(55)}` } }), "It is about another hour or another token."],
  ])("says what is wrong with a file with %s", async (_what, changed, problem) => {
    expect(await read(changed)).toEqual({ ok: false, why: `The saved file for hour ${HOUR} was changed: ${problem}` });
  });

  it("fails when the hour was never saved, or its file cannot be read", async () => {
    await expect(readHour(dir, TOKEN, HOUR)).rejects.toMatchObject({ code: "ENOENT" });
    await mkdir(join(dir, hourPath(TOKEN.folder, HOUR)), { recursive: true });
    await expect(readHour(dir, TOKEN, HOUR)).rejects.toMatchObject({ code: "EISDIR" });
  });
});
