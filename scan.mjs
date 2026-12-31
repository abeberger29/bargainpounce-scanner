#!/usr/bin/env node
/**
 * BargainPounce external scanner. Plain Node 20, no dependencies.
 *
 * Each run keeps asking the site for batches of stores that are due, reads their public Shopify sale pages politely and
 * posts what it found back to the site, until no store is due or the time budget (24 minutes) is used up. The site applies
 * the final deal rules, so this script only has to find marked-down products.
 *
 * - Several stores are read in parallel (SCAN_CONCURRENCY, default 8), but one store is only ever read by one worker:
 *   its pages are requested one after another with a 2.5-second pause, exactly as before.
 * - The site hands each store out with a lease, so parallel workers and overlapping runs never get the same store.
 * - When the site is slow to save (over 10 seconds) or answers with a server error, the number of parallel stores is halved
 *   (down to 1) and the run pauses briefly. It grows back one at a time after ten quick saves in a row.
 * - One store failing (a redirect, a timeout, an odd answer) never fails the run: it is reported to the site and listed in
 *   the summary. The run stops early, and exits 1, only when the site itself is down or rejects the token.
 *
 * Env: BASE_URL (e.g. https://bargainpounce.com), SCANNER_INGEST_TOKEN,
 * optional SCAN_CONCURRENCY (1–16, default 8) and SCAN_MINUTES (1–26, default 24).
 */
import { pathToFileURL } from "node:url";

export const USER_AGENT = "Mozilla/5.0 (compatible; BargainPounceBot/1.0; +https://bargainpounce.com/about)";
export const PAGE_SIZE = 250;
export const MAX_PAGES = 4;
export const PAGE_DELAY_MS = 2500;
const FULL_CATALOG = "/products.json";
const ALLOWED_PATHS = ["/collections/sale/products.json", "/collections/clearance/products.json", "/collections/outlet/products.json", FULL_CATALOG];
const MAX_PRODUCTS = 1400;
/** A store that asks for a pause this short is simply waited for, once per store. */
const QUICK_RETRY_MAX_S = 20;
/** A sale page with fewer products than this usually means the store moved its sale: the other pages are read too. */
const TINY_SALE_PAGE = 5;

export const DEFAULT_CONCURRENCY = 8;
export const MAX_CONCURRENCY = 16;
export const DEFAULT_RUN_MINUTES = 24;
/** A save slower than this means the site is under load: halve the parallel stores. */
export const SLOW_SAVE_MS = 10_000;
/** How long the run holds off new stores after slowing down, and before retrying a failed save. */
export const BACKOFF_PAUSE_MS = 15_000;
/** Quick saves in a row before one more parallel store is allowed again. */
export const FAST_STREAK = 10;
/** Stores whose save failed even on the second try, in a row: the site is treated as down and the run stops. */
export const DOWN_AFTER = 3;
/** The whole-site upkeep (ended sales, counts, search words) is asked for this often; the site runs it at most once per window. */
export const TICK_MS = 330_000;
/** A queued store whose lease has less than this left is dropped: the site hands it out again later. */
export const LEASE_MARGIN_MS = 120_000;
/** With nothing due, the run waits for the next store only when it comes due this soon. */
export const WAIT_FOR_DUE_S = 180;
export const MAX_BATCH = 50;

const realSleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class Busy extends Error {
  constructor(retryAfterSeconds) { super("busy"); this.retryAfterSeconds = retryAfterSeconds; }
}
/** The site cannot be used at all (token rejected): the run stops. */
export class SiteDown extends Error {}
/** The site did not take one result: a server error, a timeout or a dropped connection (`overloaded`), or a refusal of that one store. */
export class SaveError extends Error {
  constructor(message, overloaded) { super(message); this.overloaded = overloaded; }
}

function retryAfterSeconds(value) {
  if (!value) return null;
  const n = Number(value);
  if (Number.isFinite(n)) return n >= 0 ? Math.round(n) : null;
  const at = Date.parse(value);
  return Number.isFinite(at) && at > Date.now() ? Math.round((at - Date.now()) / 1000) : null;
}

const num = (v) => { const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : NaN; return Number.isFinite(n) && n > 0 ? n : null; };

/** Any markdown at all: the site uses the count to tell an "always on sale" store. */
function hasMarkdown(product) {
  return Array.isArray(product?.variants) && product.variants.some((v) => { const price = num(v?.price), was = num(v?.compare_at_price); return price && was && was > price; });
}

/** 30% off (the store's minimum), or 25% when the original price is $300 or more — the same rule as the site (minPctFor). */
function isMarkedDown(product, minPct) {
  return Array.isArray(product?.variants) && product.variants.some((v) => {
    const price = num(v?.price), was = num(v?.compare_at_price);
    return v?.available === true && price && was && was > price && Math.floor(((was - price) / was) * 100 + 1e-9) >= (was >= 300 && minPct <= 30 ? Math.min(minPct, 25) : minPct);
  });
}

/** Only the fields the site reads, to keep the upload small. */
function trim(product) {
  return {
    id: product.id, variants_total: (product.variants ?? []).length, handle: product.handle, title: product.title, vendor: product.vendor, product_type: product.product_type,
    tags: Array.isArray(product.tags) ? product.tags.slice(0, 80) : product.tags,
    options: Array.isArray(product.options) ? product.options.map((o) => ({ name: o?.name, position: o?.position })) : [],
    images: Array.isArray(product.images) ? product.images.slice(0, 3).map((i) => ({ src: i?.src })) : [],
    variants: (product.variants ?? []).filter((v) => v?.available === true).slice(0, 60).map((v) => ({
      id: v.id, available: true, price: v.price, compare_at_price: v.compare_at_price,
      option1: v.option1, option2: v.option2, option3: v.option3,
      featured_image: v.featured_image?.src ? { src: v.featured_image.src } : null,
    })),
  };
}

/** Reads one store's sale catalog, one request at a time. Throws Busy when the store asks us to slow down. */
export async function readStore(store, fetchImpl = fetch, sleep = realSleep) {
  const paths = (store.paths ?? [FULL_CATALOG]).filter((p) => ALLOWED_PATHS.includes(p));
  const timeoutMs = (store.pageTimeoutSeconds ?? 15) * 1000;
  let requests = 0;
  let quickRetried = false;

  /** One page of products, or null when a sale page does not exist at this store. */
  const readPage = async (path, page) => {
    if (requests++ > 0) await sleep(PAGE_DELAY_MS);
    const optional = path !== FULL_CATALOG;
    let res;
    for (let attempt = 0; ; attempt++) {
      try {
        res = await fetchImpl(`https://${store.domain}${path}?limit=${PAGE_SIZE}&page=${page}`, {
          headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
          signal: AbortSignal.timeout(timeoutMs),
          redirect: "manual",
        });
      } catch (e) {
        if (e?.name === "TimeoutError" || e?.name === "AbortError") throw new Error(`Store took longer than ${timeoutMs / 1000} seconds`);
        throw new Error("Could not reach the store");
      }
      if (res.status !== 429 && res.status !== 503) break;
      const asked = retryAfterSeconds(res.headers.get("retry-after"));
      // "Wait two seconds" is honoured on the spot, once; anything longer is reported as busy and the site sets the retry time.
      if (attempt > 0 || quickRetried || asked === null || asked > QUICK_RETRY_MAX_S) throw new Busy(asked);
      quickRetried = true;
      await sleep(Math.max(asked, 1) * 1000 + 500);
    }
    if (res.status >= 300 && res.status < 400) {
      // Only a hop between the bare domain and www, on the same page, is followed.
      const next = new URL(res.headers.get("location") ?? "", `https://${store.domain}${path}`);
      const nextPath = store.domain === "nanoleaf.me" && next.pathname.startsWith("/en-us/") ? next.pathname.slice(6) : next.pathname;
      const sameSite = next.protocol === "https:" && !next.username && !next.password && !next.port && (next.hostname === store.domain || next.hostname === `www.${store.domain}`) && nextPath === path;
      if (!sameSite) { if (optional) return null; throw new Error("Store redirected outside its public catalog"); }
      try {
        res = await fetchImpl(next, { headers: { "User-Agent": USER_AGENT, Accept: "application/json" }, signal: AbortSignal.timeout(timeoutMs), redirect: "manual" });
      } catch (e) {
        if (e?.name === "TimeoutError" || e?.name === "AbortError") throw new Error(`Store took longer than ${timeoutMs / 1000} seconds`);
        throw new Error("Could not reach the store");
      }
      if (res.status === 429 || res.status === 503) throw new Busy(retryAfterSeconds(res.headers.get("retry-after")));
    }
    if (optional && (res.status === 404 || res.status === 410)) return null;
    if (!res.ok) throw new Error(`Store answered ${res.status}`);
    if (!(res.headers.get("content-type") ?? "").includes("json")) { if (optional) return null; throw new Error("Store did not return a catalog"); }
    let json;
    try { json = await res.json(); } catch { if (optional) return null; throw new Error("Store did not return a catalog"); }
    if (!Array.isArray(json?.products)) { if (optional) return null; throw new Error("Not a Shopify catalog"); }
    return json.products;
  };

  // A nearly empty sale page that was read: kept only when nothing else finds more.
  let tiny = null;
  for (const path of paths) {
    let products = await readPage(path, 1);
    if (path !== FULL_CATALOG && (!products || products.length === 0)) continue;
    if (!products) { if (tiny) return tiny; throw new Error("Store did not return a catalog"); }
    const found = [];
    let itemsSeen = 0;
    let markedDown = 0;
    // "complete" tells the site every page of the sale catalog was read to its end, so it may retire what is no longer on sale.
    let complete = false;
    let dropped = false;
    for (let page = 1; ; page++) {
      itemsSeen += products.length;
      for (const p of products) {
        if (hasMarkdown(p)) markedDown++;
        if (!isMarkedDown(p, store.minDiscountPct ?? 30)) continue;
        if (found.length < MAX_PRODUCTS) found.push(trim(p)); else dropped = true;
      }
      if (products.length < PAGE_SIZE) { complete = true; break; }
      if (page >= MAX_PAGES) break;
      const next = await readPage(path, page + 1);
      if (!next) break;
      products = next;
    }
    const read = { status: "ok", itemsSeen, catalogPath: path, probed: paths.length === ALLOWED_PATHS.length || paths[0] !== path, complete: complete && !dropped, markedDown, products: found };
    // The store moved its sale (a sale page with one product while the catalog is full of markdowns): keep looking, and keep whichever finds more.
    if (path !== FULL_CATALOG && itemsSeen < TINY_SALE_PAGE) { if (!tiny || found.length > tiny.products.length) tiny = read; continue; }
    return tiny && tiny.products.length >= found.length ? tiny : read;
  }
  if (tiny) return tiny;
  throw new Error("Store did not return a catalog");
}

/** The site's side of the conversation: the queue, one store's result, and the upkeep tick. */
export function siteClient(baseUrl, token, fetchImpl = fetch) {
  const auth = { Authorization: `Bearer ${token}` };
  const call = async (path, init, timeoutMs) => {
    let res;
    try {
      res = await fetchImpl(`${baseUrl}${path}`, { ...init, headers: { ...auth, ...(init?.headers ?? {}) }, signal: AbortSignal.timeout(timeoutMs) });
    } catch (e) {
      const timedOut = e?.name === "TimeoutError" || e?.name === "AbortError";
      throw new SaveError(timedOut ? `the site took longer than ${timeoutMs / 1000} seconds` : `could not reach the site: ${String(e?.message ?? e).slice(0, 120)}`, true);
    }
    const text = await res.text();
    if (res.status === 401 || res.status === 403) throw new SiteDown(`The site rejected the token (${res.status}).`);
    if (!res.ok) throw new SaveError(`site answered ${res.status} ${text.slice(0, 120)}`, res.status >= 500 || res.status === 429);
    try { return JSON.parse(text); } catch { throw new SaveError("site sent an unreadable answer", true); }
  };
  return {
    /** The next stores that are due. `leases` is false for a site version that does not reserve stores yet. */
    queue: async (limit) => {
      const q = await call(`/api/public/scan-queue?limit=${limit}`, {}, 30_000);
      return {
        source: q?.source, stores: Array.isArray(q?.stores) ? q.stores : [],
        leases: Number(q?.leaseSeconds) > 0, leaseSeconds: Number(q?.leaseSeconds) || 0,
        nextDueSeconds: typeof q?.nextDueSeconds === "number" ? q.nextDueSeconds : null,
      };
    },
    // `defer`: the site leaves its whole-site upkeep to the ticks below instead of running it inside this save.
    report: (domain, body) => call("/api/public/ingest-deals", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ domain, ...body, defer: true }) }, 90_000),
    tick: () => call("/api/public/ingest-deals", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ status: "tick" }) }, 120_000),
  };
}

const seconds = (ms) => Math.round(ms / 100) / 10;

/**
 * One run: a pool of workers over the site's queue. Everything outside is passed in (`queue`, `read`, `report`, `tick`,
 * the clock), so the pool and its back-off can be tested without a network.
 */
export async function runScan({
  queue, read, report, tick = async () => ({}), now = Date.now, sleep = realSleep, log = console.log,
  concurrency = DEFAULT_CONCURRENCY, runMs = DEFAULT_RUN_MINUTES * 60_000,
  slowMs = SLOW_SAVE_MS, pauseMs = BACKOFF_PAUSE_MS, tickMs = TICK_MS,
}) {
  const started = now();
  const deadline = started + runMs;
  const max = Math.min(Math.max(Math.round(concurrency) || 1, 1), MAX_CONCURRENCY);
  const state = { limit: max, max, fast: 0, pausedUntil: 0, failed: 0, siteDown: null, batches: 0, slowdowns: 0, peak: 0, dropped: 0, legacy: false, source: null };
  const seen = new Set();
  const pending = [];
  const active = new Set();
  const inFlight = new Set();
  const ticks = [];
  const rows = [];
  let exhausted = false;
  let lastTick = -Infinity;
  let waited = false;

  const slowDown = (why) => {
    const next = Math.max(1, Math.floor(state.limit / 2));
    log(`~ ${why}: ${next === state.limit ? `staying at ${next}` : `${state.limit} → ${next}`} store(s) at a time, pausing ${seconds(pauseMs)}s`);
    state.limit = next;
    state.fast = 0;
    state.slowdowns++;
    state.pausedUntil = Math.max(state.pausedUntil, now() + pauseMs);
  };

  const handle = async (store) => {
    const t0 = now();
    let body;
    try {
      body = await read(store);
    } catch (e) {
      body = e instanceof Busy ? { status: "busy", retryAfterSeconds: e.retryAfterSeconds } : { status: "error", message: String(e?.message ?? "Scan failed").slice(0, 200) };
    }
    const readMs = now() - t0;
    for (let attempt = 0; ; attempt++) {
      const t1 = now();
      try {
        const result = await report(store.domain, body);
        const saveMs = now() - t1;
        state.failed = 0;
        if (saveMs > slowMs) slowDown(`saving ${store.domain} took ${seconds(saveMs)}s`);
        else if (++state.fast >= FAST_STREAK && state.limit < state.max) { state.limit++; state.fast = 0; log(`~ saves are quick again: ${state.limit} store(s) at a time`); }
        const timing = { store: store.domain, readMs, saveMs };
        if (result?.ok) {
          const note = result.held ? `sale page came back empty: kept ${result.held} deals` : result.retired ? `${result.retired} ended deals removed` : "";
          log(`✓ ${store.domain}: ${result.deals} deals in ${result.itemsSeen} products${typeof result.saved === "number" ? `, ${result.saved} changed` : ""}${note ? ` (${note})` : ""} [${seconds(readMs)}s read, ${seconds(saveMs)}s save]`);
          rows.push({ ...timing, result: "ok", deals: Number(result.deals) || 0, changed: typeof result.saved === "number" ? result.saved : null, note });
        } else if (result?.busyUntil) {
          log(`… ${store.domain}: busy, retrying at ${result.busyUntil}`);
          rows.push({ ...timing, result: "busy", deals: 0, changed: null, note: `retry at ${result.busyUntil}` });
        } else {
          const note = `${result?.error ?? "scan failed"}${result?.disabled ? " (store switched off after 6 failures)" : ""}`;
          log(`✗ ${store.domain}: ${note}`);
          rows.push({ ...timing, result: "failed", deals: 0, changed: null, note });
        }
        return;
      } catch (e) {
        const note = String(e?.message ?? e).slice(0, 160);
        const giveUp = () => { log(`! ${store.domain}: result not saved — ${note}`); rows.push({ store: store.domain, readMs, saveMs: now() - t1, result: "not saved", deals: 0, changed: null, note }); };
        if (e instanceof SiteDown) { state.siteDown ??= e.message; return giveUp(); }
        if (!(e instanceof SaveError) || !e.overloaded) return giveUp(); // The site refused this one store: note it and carry on.
        slowDown(`the site did not save ${store.domain} (${note})`);
        if (attempt === 0 && !state.siteDown && now() + pauseMs < deadline) { await sleep(pauseMs); continue; }
        if (++state.failed >= DOWN_AFTER) state.siteDown ??= `The site failed to save ${DOWN_AFTER} stores in a row, even on a second try: stopping this run.`;
        return giveUp();
      }
    }
  };

  const launch = (store) => {
    inFlight.add(store.domain);
    const p = handle(store).catch((e) => log(`! ${store.domain}: ${String(e?.message ?? e).slice(0, 160)}`)).finally(() => { active.delete(p); inFlight.delete(store.domain); });
    active.add(p);
    state.peak = Math.max(state.peak, active.size);
  };

  for (;;) {
    const t = now();
    if (state.siteDown) break;
    if (t >= deadline) { log(`Time budget of ${Math.round(runMs / 60_000)} minutes used up: stopping cleanly.`); break; }
    if (t - lastTick >= tickMs) { lastTick = t; ticks.push(Promise.resolve().then(tick).catch(() => {})); }
    if (active.size >= state.limit) { await Promise.race(active); continue; }
    if (state.pausedUntil > t) { await sleep(Math.min(state.pausedUntil, deadline) - t); continue; }
    const store = pending.shift();
    if (store) {
      // Never two requests to one store at once, and never a store whose lease is about to run out.
      if (inFlight.has(store.domain)) continue;
      if (store.leaseUntil && t > store.leaseUntil - LEASE_MARGIN_MS) { state.dropped++; continue; }
      launch(store);
      continue;
    }
    if (exhausted) { if (active.size === 0) break; await Promise.race(active); continue; }
    let batch;
    try {
      batch = await queue(Math.min(MAX_BATCH, Math.max(state.limit * 3, 4)));
    } catch (e) {
      if (e instanceof SiteDown || state.batches === 0 || ++state.failed >= DOWN_AFTER) { state.siteDown = e instanceof SiteDown ? e.message : `Could not get the scan queue: ${String(e?.message ?? e).slice(0, 160)}`; break; }
      slowDown(`the scan queue did not answer (${String(e?.message ?? e).slice(0, 120)})`);
      continue;
    }
    state.batches++;
    state.source = batch.source ?? state.source;
    if (batch.source === "internal" && state.batches === 1) log('Scanner source is set to "internal" in the site admin — nothing to do. Switch it to External or Both in Admin → Settings.');
    if (!batch.leases && !state.legacy) {
      // A site version without leases cannot keep parallel workers apart: read one batch, one store at a time, as before.
      state.legacy = true;
      state.limit = state.max = 1;
      log("The site does not reserve stores yet (it needs its next publish): reading one batch, one store at a time.");
    }
    const fresh = (batch.stores ?? []).filter((s) => typeof s?.domain === "string" && !seen.has(s.domain));
    for (const s of fresh) { seen.add(s.domain); pending.push({ ...s, leaseUntil: batch.leaseSeconds ? now() + batch.leaseSeconds * 1000 : 0 }); }
    if (fresh.length > 0) { waited = false; log(`${fresh.length} store(s) handed out (batch ${state.batches}).`); }
    if (state.legacy) { exhausted = true; continue; }
    if (fresh.length === 0) {
      // Work still in hand may be the reason nothing is due: wait for it, then ask once more.
      if (active.size > 0) { await Promise.race(active); continue; }
      const wait = batch.nextDueSeconds;
      if (!waited && typeof wait === "number" && wait <= WAIT_FOR_DUE_S && now() + (wait + 2) * 1000 < deadline) {
        waited = true;
        log(`Nothing due right now; the next store is due in ${wait}s. Waiting for it.`);
        await sleep((wait + 2) * 1000);
        continue;
      }
      exhausted = true;
    }
  }
  // Stores already being read are finished and reported; nothing new is started.
  await Promise.all(active);
  if (!state.siteDown) ticks.push(Promise.resolve().then(tick).catch(() => {}));
  await Promise.all(ticks);
  return { rows, minutes: Math.round((now() - started) / 6000) / 10, siteDown: state.siteDown, concurrency: state.max, endedAt: state.limit, peak: state.peak, slowdowns: state.slowdowns, batches: state.batches, dropped: state.dropped + pending.length, legacy: state.legacy };
}

export function summaryLines(run, slowest = 5) {
  const { rows } = run;
  const count = (result) => rows.filter((r) => r.result === result).length;
  const lines = ["", "Summary"];
  lines.push(`${rows.length} store(s) done in ${run.minutes} minutes: ${count("ok")} ok, ${count("busy")} busy, ${count("failed")} failed, ${count("not saved")} not saved.`);
  const changed = rows.filter((r) => typeof r.changed === "number");
  lines.push(`${rows.reduce((n, r) => n + r.deals, 0)} deals found${changed.length ? `, ${changed.reduce((n, r) => n + r.changed, 0)} new or changed` : ""}.`);
  lines.push(`Stores at a time: ${run.concurrency} allowed, ${run.peak} at most in use, ${run.endedAt} at the end${run.slowdowns ? ` (slowed down ${run.slowdowns} time(s))` : ""}. ${run.batches} queue request(s).${run.dropped ? ` ${run.dropped} store(s) left for the next run.` : ""}`);
  const slow = [...rows].sort((a, b) => b.readMs + b.saveMs - (a.readMs + a.saveMs)).slice(0, slowest);
  if (slow.length) {
    lines.push("", "Slowest stores");
    for (const r of slow) lines.push(`  ${r.store}: ${seconds(r.readMs + r.saveMs)}s (${seconds(r.readMs)}s reading the store, ${seconds(r.saveMs)}s saving)`);
  }
  const trouble = rows.filter((r) => r.result === "failed" || r.result === "not saved");
  if (trouble.length) {
    lines.push("", "Failed or not saved");
    for (const r of trouble.slice(0, 60)) lines.push(`  ${r.store}: ${r.result} — ${r.note}`);
    if (trouble.length > 60) lines.push(`  … and ${trouble.length - 60} more`);
  }
  return lines;
}

async function main() {
  const baseUrl = (process.env.BASE_URL ?? "").replace(/\/+$/, "");
  const token = process.env.SCANNER_INGEST_TOKEN ?? "";
  if (!/^https:\/\//.test(baseUrl) || !token) {
    console.error("Set BASE_URL (https://…) and SCANNER_INGEST_TOKEN.");
    return 1;
  }
  const clamp = (value, fallback, lo, hi) => Math.min(Math.max(Math.round(Number(value)) || fallback, lo), hi);
  const site = siteClient(baseUrl, token);
  const run = await runScan({
    queue: site.queue, read: (store) => readStore(store), report: site.report, tick: site.tick,
    concurrency: clamp(process.env.SCAN_CONCURRENCY, DEFAULT_CONCURRENCY, 1, MAX_CONCURRENCY),
    runMs: clamp(process.env.SCAN_MINUTES, DEFAULT_RUN_MINUTES, 1, 26) * 60_000,
  });
  for (const line of summaryLines(run)) console.log(line);
  if (run.siteDown) { console.error(run.siteDown); return 1; }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(await main());
}
