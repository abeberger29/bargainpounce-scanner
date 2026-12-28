#!/usr/bin/env node
/**
 * BargainPounce external scanner. Plain Node 20, no dependencies.
 *
 * Asks the site which stores are due, reads each store's public Shopify sale
 * page politely, and posts what it found back to the site. The site applies
 * the final deal rules, so this script only has to find marked-down products.
 *
 * One store failing (a redirect, a timeout, an odd answer) never fails the run: it is reported to the site and listed
 * in the summary. The run exits 1 only when the site itself cannot be reached or rejects the token.
 *
 * Env: BASE_URL (e.g. https://bargainpounce.com), SCANNER_INGEST_TOKEN,
 * optional STORE_LIMIT (default 10, max 15).
 */
const BASE_URL = (process.env.BASE_URL ?? "").replace(/\/+$/, "");
const TOKEN = process.env.SCANNER_INGEST_TOKEN ?? "";
const STORE_LIMIT = Math.min(Math.max(Number(process.env.STORE_LIMIT ?? 10) || 10, 1), 15);

const USER_AGENT = "Mozilla/5.0 (compatible; BargainPounceBot/1.0; +https://bargainpounce.com/about)";
const PAGE_SIZE = 250;
const MAX_PAGES = 4;
const PAGE_DELAY_MS = 2500;
const FULL_CATALOG = "/products.json";
const ALLOWED_PATHS = ["/collections/sale/products.json", "/collections/clearance/products.json", "/collections/outlet/products.json", FULL_CATALOG];
const MAX_PRODUCTS = 1400;
/** A store that asks for a pause this short is simply waited for, once per store. */
const QUICK_RETRY_MAX_S = 20;
/** A sale page with fewer products than this usually means the store moved its sale: the other pages are read too. */
const TINY_SALE_PAGE = 5;

if (!/^https:\/\//.test(BASE_URL) || !TOKEN) {
  console.error("Set BASE_URL (https://…) and SCANNER_INGEST_TOKEN.");
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const auth = { Authorization: `Bearer ${TOKEN}` };

class Busy extends Error {
  constructor(retryAfterSeconds) { super("busy"); this.retryAfterSeconds = retryAfterSeconds; }
}

function retryAfterSeconds(value) {
  if (!value) return null;
  const n = Number(value);
  if (Number.isFinite(n)) return n >= 0 ? Math.round(n) : null;
  const at = Date.parse(value);
  return Number.isFinite(at) && at > Date.now() ? Math.round((at - Date.now()) / 1000) : null;
}

const num = (v) => { const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : NaN; return Number.isFinite(n) && n > 0 ? n : null; };

/** A product is worth sending when an in-stock variant is marked down by at least the store's minimum. */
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

async function readStore(store) {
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
        res = await fetch(`https://${store.domain}${path}?limit=${PAGE_SIZE}&page=${page}`, {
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
      res = await fetch(next, { headers: { "User-Agent": USER_AGENT, Accept: "application/json" }, signal: AbortSignal.timeout(timeoutMs), redirect: "manual" });
      if (res.status === 429 || res.status === 503) throw new Busy(retryAfterSeconds(res.headers.get("retry-after")));
    }
    if (optional && (res.status === 404 || res.status === 410)) return null;
    if (!res.ok) throw new Error(`Store answered ${res.status}`);
    if (!(res.headers.get("content-type") ?? "").includes("json")) { if (optional) return null; throw new Error("Store did not return a catalog"); }
    const json = await res.json();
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

/** The site cannot be reached or does not accept the token: the only reasons this job fails. */
class SiteDown extends Error {}

async function report(domain, body) {
  let res;
  try {
    res = await fetch(`${BASE_URL}/api/public/ingest-deals`, {
      method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify({ domain, ...body }), signal: AbortSignal.timeout(60000),
    });
  } catch (e) {
    throw new SiteDown(`Could not reach the site: ${String(e?.message ?? e).slice(0, 120)}`);
  }
  const text = await res.text();
  if (res.status === 401 || res.status === 403) throw new SiteDown(`The site rejected the token (${res.status}).`);
  if (!res.ok) throw new Error(`site answered ${res.status} ${text.slice(0, 120)}`);
  try { return JSON.parse(text); } catch { throw new Error("site sent an unreadable answer"); }
}

function printSummary(rows) {
  if (rows.length === 0) return;
  const cols = [["Store", "store"], ["Result", "result"], ["Deals", "deals"], ["Products", "products"], ["Note", "note"]];
  const width = cols.map(([head, key]) => Math.max(head.length, ...rows.map((r) => String(r[key] ?? "").length)));
  const line = (cells) => cells.map((c, i) => String(c ?? "").padEnd(width[i])).join("  ").trimEnd();
  console.log("\nSummary");
  console.log(line(cols.map(([head]) => head)));
  console.log(line(width.map((w) => "-".repeat(w))));
  for (const r of rows) console.log(line(cols.map(([, key]) => r[key])));
  const count = (result) => rows.filter((r) => r.result === result).length;
  console.log(`\n${rows.length} store(s): ${count("ok")} ok, ${count("busy")} busy, ${count("failed")} failed, ${count("not saved")} not saved. ${rows.reduce((n, r) => n + (Number(r.deals) || 0), 0)} deals.`);
}

let queueRes;
try {
  queueRes = await fetch(`${BASE_URL}/api/public/scan-queue?limit=${STORE_LIMIT}`, { headers: auth, signal: AbortSignal.timeout(30000) });
} catch (e) {
  console.error(`Could not reach the site: ${String(e?.message ?? e).slice(0, 120)}`);
  process.exit(1);
}
if (!queueRes.ok) {
  console.error(queueRes.status === 401 || queueRes.status === 403 ? `The site rejected the token (${queueRes.status}).` : `Could not get the scan queue: ${queueRes.status} ${(await queueRes.text()).slice(0, 200)}`);
  process.exit(1);
}
let queue;
try { queue = await queueRes.json(); } catch { console.error("The site sent an unreadable scan queue."); process.exit(1); }
const stores = Array.isArray(queue?.stores) ? queue.stores : [];
if (queue?.source === "internal") console.log('Scanner source is set to "internal" in the site admin — nothing to do. Switch it to External or Both in Admin → Settings.');
console.log(`${stores.length} store(s) due.`);

const rows = [];
let siteDown = null;
for (const store of stores) {
  let body;
  try {
    body = await readStore(store);
  } catch (e) {
    body = e instanceof Busy ? { status: "busy", retryAfterSeconds: e.retryAfterSeconds } : { status: "error", message: String(e?.message ?? "Scan failed").slice(0, 200) };
  }
  try {
    const result = await report(store.domain, body);
    if (result.ok) {
      const note = result.held ? `sale page came back empty: kept ${result.held} deals` : result.retired ? `${result.retired} ended deals removed` : "";
      console.log(`✓ ${store.domain}: ${result.deals} deals in ${result.itemsSeen} products${note ? ` (${note})` : ""}`);
      rows.push({ store: store.domain, result: "ok", deals: result.deals, products: result.itemsSeen, note });
    } else if (result.busyUntil) {
      console.log(`… ${store.domain}: busy, retrying at ${result.busyUntil}`);
      rows.push({ store: store.domain, result: "busy", deals: "", products: "", note: `retry at ${result.busyUntil}` });
    } else {
      const note = `${result.error ?? "scan failed"}${result.disabled ? " (store switched off after 6 failures)" : ""}`;
      console.log(`✗ ${store.domain}: ${note}`);
      rows.push({ store: store.domain, result: "failed", deals: "", products: "", note });
    }
  } catch (e) {
    if (e instanceof SiteDown) { siteDown = e.message; break; }
    // The site did not take this one store's result: note it and carry on with the others.
    const note = String(e?.message ?? e).slice(0, 160);
    console.log(`! ${store.domain}: result not saved — ${note}`);
    rows.push({ store: store.domain, result: "not saved", deals: "", products: "", note });
  }
  await sleep(PAGE_DELAY_MS);
}
printSummary(rows);
if (siteDown) {
  console.error(siteDown);
  process.exit(1);
}
process.exit(0);
