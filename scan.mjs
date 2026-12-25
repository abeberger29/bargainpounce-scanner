#!/usr/bin/env node
/**
 * BargainPounce external scanner. Plain Node 20, no dependencies.
 *
 * Asks the site which stores are due, reads each store's public Shopify sale
 * page politely, and posts what it found back to the site. The site applies
 * the final deal rules, so this script only has to find marked-down products.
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
function isMarkedDown(product, minPct) {
  return Array.isArray(product?.variants) && product.variants.some((v) => {
    const price = num(v?.price), was = num(v?.compare_at_price);
    return v?.available === true && price && was && was > price && Math.floor(((was - price) / was) * 100 + 1e-9) >= minPct;
  });
}

/** Only the fields the site reads, to keep the upload small. */
function trim(product) {
  return {
    id: product.id, handle: product.handle, title: product.title, vendor: product.vendor, product_type: product.product_type,
    tags: Array.isArray(product.tags) ? product.tags.slice(0, 80) : product.tags,
    options: Array.isArray(product.options) ? product.options.map((o) => ({ name: o?.name, position: o?.position })) : [],
    images: Array.isArray(product.images) && product.images[0] ? [{ src: product.images[0].src }] : [],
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

  /** One page of products, or null when a sale page does not exist at this store. */
  const readPage = async (path, page) => {
    if (requests++ > 0) await sleep(PAGE_DELAY_MS);
    const optional = path !== FULL_CATALOG;
    let res;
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
    if (res.status === 429 || res.status === 503) throw new Busy(retryAfterSeconds(res.headers.get("retry-after")));
    if (res.status >= 300 && res.status < 400) {
      // Only a hop between the bare domain and www, on the same page, is followed.
      const next = new URL(res.headers.get("location") ?? "", `https://${store.domain}${path}`);
      const sameSite = next.protocol === "https:" && (next.hostname === store.domain || next.hostname === `www.${store.domain}`) && next.pathname === path;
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

  for (const path of paths) {
    let products = await readPage(path, 1);
    if (path !== FULL_CATALOG && (!products || products.length === 0)) continue;
    if (!products) throw new Error("Store did not return a catalog");
    const found = [];
    let itemsSeen = 0;
    for (let page = 1; ; page++) {
      itemsSeen += products.length;
      for (const p of products) if (found.length < MAX_PRODUCTS && isMarkedDown(p, store.minDiscountPct ?? 30)) found.push(trim(p));
      if (products.length < PAGE_SIZE || page >= MAX_PAGES) break;
      const next = await readPage(path, page + 1);
      if (!next) break;
      products = next;
    }
    return { status: "ok", itemsSeen, catalogPath: path, probed: paths.length === ALLOWED_PATHS.length || paths[0] !== path, products: found };
  }
  throw new Error("Store did not return a catalog");
}

async function report(domain, body) {
  const res = await fetch(`${BASE_URL}/api/public/ingest-deals`, {
    method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify({ domain, ...body }), signal: AbortSignal.timeout(60000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Site refused the result for ${domain}: ${res.status} ${text.slice(0, 200)}`);
  return JSON.parse(text);
}

const queueRes = await fetch(`${BASE_URL}/api/public/scan-queue?limit=${STORE_LIMIT}`, { headers: auth, signal: AbortSignal.timeout(30000) });
if (!queueRes.ok) {
  console.error(`Could not get the scan queue: ${queueRes.status} ${(await queueRes.text()).slice(0, 200)}`);
  process.exit(1);
}
const queue = await queueRes.json();
if (queue.source === "internal") console.log('Scanner source is set to "internal" in the site admin — nothing to do. Switch it to External or Both in Admin → Settings.');
console.log(`${queue.stores.length} store(s) due.`);

let problems = 0;
for (const store of queue.stores) {
  let body;
  try {
    body = await readStore(store);
  } catch (e) {
    body = e instanceof Busy ? { status: "busy", retryAfterSeconds: e.retryAfterSeconds } : { status: "error", message: String(e?.message ?? "Scan failed").slice(0, 200) };
  }
  try {
    const result = await report(store.domain, body);
    if (result.ok) console.log(`✓ ${store.domain}: ${result.deals} deals in ${result.itemsSeen} products`);
    else if (result.busyUntil) console.log(`… ${store.domain}: busy, retrying at ${result.busyUntil}`);
    else console.log(`✗ ${store.domain}: ${result.error}${result.disabled ? " (store switched off after 6 failures)" : ""}`);
  } catch (e) {
    problems++;
    console.error(String(e?.message ?? e));
  }
  await sleep(PAGE_DELAY_MS);
}
process.exit(problems > 0 ? 1 : 0);
