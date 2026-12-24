// Pin tests for the pure helpers exported by ./index.ts. The
// Deno.serve(...) entry point is guarded by `import.meta.main` so
// importing it here does NOT start the HTTP server — only the
// functions in this file run.
//
// Run locally: `deno test --allow-env supabase/functions/chart/`
// CI runs the same via the deploy workflow.

import { assertEquals, assert } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { fetchOne, rangeCutoffMs, trimToRange, yahooWindow, ytdFromMs } from "./index.ts";

// YTD counts from last year's 31 December close (Davies, 2026-12-24), so its answer starts two weeks before the UTC year.
Deno.test("ytd starts two weeks before 1 January of the UTC year, on either side of New Year", () => {
  assertEquals(rangeCutoffMs("ytd"), ytdFromMs(Date.now()));
  assertEquals(new Date(ytdFromMs(Date.parse("2026-12-31T23:30:00Z"))).toISOString(), "2025-12-18T00:00:00.000Z");
  assertEquals(new Date(ytdFromMs(Date.parse("2027-01-01T00:30:00Z"))).toISOString(), "2026-12-18T00:00:00.000Z");
});

Deno.test("yahooWindow: ytd by its dates (Yahoo's own holds no bar of the year before), every other range by its name", () => {
  const now = Date.parse("2027-01-01T00:30:00Z");
  assertEquals(yahooWindow("ytd", now), `period1=${Date.parse("2026-12-18T00:00:00Z") / 1000}&period2=${now / 1000}`);
  assertEquals(yahooWindow("1mo", now), "range=1mo");
});

Deno.test("fetchOne: a ytd ask on 1 January gets the last session of the old year", async () => {
  const real = globalThis.fetch;
  let asked = "";
  globalThis.fetch = ((u: string) => {
    asked = String(u);
    const t = Date.parse("2026-12-31T14:30:00Z") / 1000;
    return Promise.resolve(new Response(JSON.stringify({ chart: { result: [{ timestamp: [t], indicators: { quote: [{ close: [200] }] } }] } })));
  }) as typeof fetch;
  try {
    assertEquals(await fetchOne("ACME", "ytd", "1d", false), [{ date: "2026-12-31", close: 200 }]);
  } finally { globalThis.fetch = real; }
  const q = new URL(asked).searchParams;
  assertEquals([q.get("range"), q.get("interval"), Number(q.get("period1")) * 1000], [null, "1d", ytdFromMs(Date.now())]);
});

Deno.test("rangeCutoffMs: 1y / 6mo / 3mo / 1mo map to rolling windows", () => {
  const now = Date.now();
  // Cutoffs use Date.now() so they shift slightly between calls — allow ±1s slack.
  const within = (a: number, b: number) => Math.abs(a - b) < 1000;
  assert(within(rangeCutoffMs("1y"),  now - 380 * 86_400_000));
  assert(within(rangeCutoffMs("1Y"),  now - 380 * 86_400_000));  // case insensitive
  assert(within(rangeCutoffMs("6mo"), now - 200 * 86_400_000));
  assert(within(rangeCutoffMs("3mo"), now - 100 * 86_400_000));
  assert(within(rangeCutoffMs("1mo"), now -  35 * 86_400_000));
});

Deno.test("rangeCutoffMs: unknown range = 0 (keep everything)", () => {
  assertEquals(rangeCutoffMs("max"), 0);
  assertEquals(rangeCutoffMs(""), 0);
});

Deno.test("trimToRange: filters out points older than the cutoff", () => {
  const year = new Date().getUTCFullYear();
  const points = [
    { date: "2020-01-01", close: 1 },                                       // way before YTD
    { date: `${year - 1}-12-30`, close: 2 },   // the prior year's last bar
    { date: `${year}-01-15`,     close: 3 },
  ];
  const out = trimToRange(points, "ytd");
  // The 2020 point is dropped; the buffered prior-year and current-year points stay.
  assertEquals(out.length, 2);
  assertEquals(out[0].date, `${year - 1}-12-30`);
  assertEquals(out[1].close, 3);
});

Deno.test("trimToRange: empty input or zero cutoff is a no-op", () => {
  assertEquals(trimToRange([], "ytd"), []);
  const all = [{ date: "1990-01-01", close: 1 }, { date: "2020-01-01", close: 2 }];
  assertEquals(trimToRange(all, "max"), all);
});

Deno.test("trimToRange: falls back to original points if filter removes everything", () => {
  // Pingzhongdata sometimes returns sparse history (e.g. only one
  // multi-year-old point). The function preserves it so the caller
  // can still render *something* rather than returning an empty
  // series and triggering "no data" in the UI.
  const ancient = [{ date: "2010-01-01", close: 1 }];
  assertEquals(trimToRange(ancient, "ytd"), ancient);
});

// A client that sends the app token must survive the CORS preflight.
// A custom header makes the request non-simple, so the browser asks
// first, and a preflight response that doesn't list the header blocks
// the call before this function ever runs — which is how a Cloudflare
// preview build (always pointed at the PRODUCTION functions) lost live
// prices, the market-conditions panel and every historical series at
// once. Advertising the header has to ship before anything sends it.
import { CORS as CORS_PREFLIGHT } from "./index.ts";
Deno.test("CORS preflight advertises x-app-token", () => {
  assert(CORS_PREFLIGHT["Access-Control-Allow-Headers"].includes("x-app-token"));
});
