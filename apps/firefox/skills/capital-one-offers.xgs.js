// ==XGooseSkill==
// @name        capital-one-offers
// @namespace   c1o
// @version     0.1.4
// @description Capital One Shopping (web) + Capital One Offers (miles) feed scraper. Same-origin against capitaloneshopping.com / capitaloneoffers.com. Lifted from uscardforum #493086 / Capital-One-Offers-Ultimate-API-Scraper v45.1.
// @match       *://capitaloneshopping.com/*
// @match       *://*.capitaloneshopping.com/*
// @match       *://capitaloneoffers.com/*
// @match       *://*.capitaloneoffers.com/*
// @detect      /(capitaloneshopping|capitaloneoffers)\.com$/.test(location.hostname)
// @run-at      document_idle
// @connect     <self>
// @primary     listAllOffers
// @action      Compare offers | Compare offers on the current Capital One site by merchant, earning rate and spending conditions. Group cash and miles offers separately and include expiration dates and links where listed.
// @keyword     capital one
// @keyword     C1
// @keyword     C1S
// @keyword     C1O
// @keyword     Capital One Shopping
// @keyword     Capital One Offers
// @keyword     VX miles
// @keyword     cashback
// @keyword     返现
// @keyword     信用卡返现
// @keyword     美卡论坛 c1
// ==/XGooseSkill==

/**
 * Capital One Shopping (web) + Capital One Offers (miles) feed scraper. Same-origin against capitaloneshopping.com / capitaloneoffers.com. Lifted from uscardforum #493086 / Capital-One-Offers-Ultimate-API-Scraper v45.1.
 *
 * Migrated from webagent v0.1.
 * # Capital One Offers — Schema Reference
 * > **Read this BEFORE calling any function.** Every entrypoint takes a single options object (or none). The skill loads on `capitaloneshopping.com` and `capitaloneoffers.com` and uses `credentials: 'include'` for both. Web offers (`listAllOffers`) work without logging in but get more personalized when you do; miles offers (`listMilesOffers`) require a captured token from being on `capitaloneoffers.com/feed/...` at least once. **Gmail integration is intentionally out of scope** — the v45.1 userscript pairs with a Google Apps Script for that, but a browser skill can't deploy serverless functions. If the user wants email offers, they should keep using the userscript directly.
 * ## Property identifier — `offerId`
 */

import { defineSkill, fn } from '@xgoose/skill';
import { z } from 'zod';

var __defProp = Object.defineProperty;
var __name = (target, value) => __defProp(target, "name", { value, configurable: true });
const TOKEN_STORAGE_KEY = "c1o_miles_token";
const webOrigin = () => /(^|\.)capitaloneshopping\.com$/.test(location.hostname);
const milesOrigin = () => /(^|\.)capitaloneoffers\.com$/.test(location.hostname);
const locationFields = {
  state: z.string().toUpperCase().regex(/^[A-Z]{2}$/).describe('Two-letter US state code for the Shopping feed.'),
  zipcode: z.string().regex(/^\d{5}$/).describe('Five-digit US ZIP code for the Shopping feed.'),
};
const pages = z.number().int().min(1).optional();
function stableHash(s) {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = (h << 5) + h ^ s.charCodeAt(i);
  return ("00000000" + (h >>> 0).toString(16)).slice(-8);
}
__name(stableHash, "stableHash");
function detectReward(text) {
  const t = String(text);
  const pct = t.match(/\b(\d[\d,]*(?:\.\d+)?)\s*%/);
  if (pct) return { kind: "percent", amount: Number(pct[1].replace(/,/g, "")) };
  const xMiles = t.match(/(\d{1,3}(?:\.\d+)?)x\s*miles?/i);
  if (xMiles) return { kind: "miles", amount: Number(xMiles[1]) };
  const cash = t.match(/\b(?:get|earn|receive|save)\s+(?:up to\s+)?\$(\d[\d,]*(?:\.\d+)?)/i)
    || t.match(/\$(\d[\d,]*(?:\.\d+)?)\s+(?:back|cash\s*back|statement credit|off)\b/i)
    || t.match(/^\s*\$(\d[\d,]*(?:\.\d+)?)\s*$/);
  if (cash) return { kind: "cash", amount: Number(cash[1].replace(/,/g, "")) };
  if (/miles?/i.test(t)) return { kind: "miles", amount: null };
  return { kind: "unknown", amount: null };
}
__name(detectReward, "detectReward");
function makeRow(merchant, reward, exclusions, href, source) {
  const r = detectReward(reward);
  return {
    offerId: stableHash(`${source}|${merchant.toLowerCase()}|${reward.slice(0, 80)}`),
    merchant,
    reward,
    rewardKind: r.kind,
    rewardAmount: r.amount,
    exclusions,
    exclusionsStatus: !exclusions ? "not_available" : /^exclusions apply\.?$/i.test(exclusions.trim()) ? "summary_only" : "provided",
    href,
    source
  };
}
__name(makeRow, "makeRow");
function dedupe(rows) {
  const seen = /* @__PURE__ */ new Set();
  const out = [];
  for (const r of rows) {
    if (seen.has(r.offerId)) continue;
    seen.add(r.offerId);
    out.push(r);
  }
  return out;
}
__name(dedupe, "dedupe");
function captureMilesToken() {
  if (typeof location === "undefined") return { token: null };
  if (!milesOrigin()) {
    return { token: null };
  }
  const m = location.pathname.match(/^\/feed\/([^/?#]+)/);
  if (!m) return { token: null };
  const token = m[1];
  try {
    sessionStorage.setItem(TOKEN_STORAGE_KEY, token);
  } catch {
  }
  return { token };
}
__name(captureMilesToken, "captureMilesToken");
function readMilesToken() {
  if (typeof sessionStorage === "undefined") return null;
  return sessionStorage.getItem(TOKEN_STORAGE_KEY);
}
__name(readMilesToken, "readMilesToken");
const shoppingFeedPath = '/api/v1/feed';
const shoppingFeedUrl = 'https://capitaloneshopping.com' + shoppingFeedPath;
const shoppingSkillRequestIds = new Set();

async function fetchShoppingFeed(body, signal) {
  // The page bridge records the request timestamp when fetch starts.
  const started = Date.now();
  const pending = fetch(shoppingFeedUrl, {
    method:'POST', credentials:'include', signal, cache:'no-cache',
    headers:{'Content-Type':'application/json',Accept:'application/json'}, body,
  });
  const sent = Date.now();
  const response = await pending;
  const bridge = globalThis.__xgoose;
  for (const request of bridge?.getNetworkRequests?.({filter:shoppingFeedPath,since:started,limit:500}) ?? []) {
    if (request.method !== 'POST' || request.url !== shoppingFeedUrl ||
        !(request.ts >= started && request.ts <= sent)) continue;
    if (bridge.getNetworkRequestDetail(request.id, 'body') !== body) continue;
    shoppingSkillRequestIds.add(request.id);
    if (shoppingSkillRequestIds.size > 500) shoppingSkillRequestIds.delete(shoppingSkillRequestIds.values().next().value);
  }
  return response;
}

async function listAllOffers(params) {
  if (!webOrigin()) return { status: "wrong_origin", offers: [], pagesFetched: 0, cursorExhausted: false };
  const cap = params.pages ?? 25;
  let nextPageToken = null;
  let pagesFetched = 0;
  const collected = [];
  let cursorExhausted = false;
  let status = "ok";
  while (pagesFetched < cap) {
    if (params.signal?.aborted) {
      status = "partial";
      break;
    }
    const body = JSON.stringify({
      contentProps: {
        pagination: nextPageToken ? { limit: 100, nextPageToken } : { limit: 100 }
      },
      context: {
        location: { state: params.state, zipcode: params.zipcode }
      }
    });
    const r = await fetchShoppingFeed(body, params.signal);
    if (r.status === 429 || r.status === 401 || r.status === 403) {
      status = {429: "rate_limited", 401: "login_required", 403: "access_denied"}[r.status];
      break;
    }
    if (!r.ok) throw new Error(`Capital One Shopping feed HTTP ${r.status}`);
    const data = await r.json();
    if (!Array.isArray(data?.items)) throw new Error('Capital One Shopping feed is missing its items list');
    const items = data.items;
    for (const item of items) {
      const merchant = String(item?.merchantName ?? item?.merchantDisplayText ?? "Unknown");
      const reward = String(item?.stats?.cashbackV2 ?? item?.stats?.miles ?? "");
      const exclusions = item?.stats?.exclusionsText ? String(item.stats.exclusionsText) : null;
      const href = typeof item?.href === "string" ? item.href : null;
      collected.push(makeRow(merchant, reward, exclusions, href, "web"));
    }
    pagesFetched++;
    nextPageToken = data?.pagination?.nextPageToken ?? null;
    if (!nextPageToken) {
      cursorExhausted = true;
      break;
    }
  }
  return { status, offers: dedupe(collected), pagesFetched, cursorExhausted };
}
__name(listAllOffers, "listAllOffers");
function dfsCollect(node, out) {
  if (Array.isArray(node)) {
    for (const v of node) dfsCollect(v, out);
    return;
  }
  if (!node || typeof node !== "object") return;
  if (node.merchantTLD && (node.buttonText || node.rateText)) {
    const reward = String(node.buttonText || node.rateText || "");
    if (/mile/i.test(reward)) {
      const tld = String(node.merchantTLD);
      const merchant = tld.split(".")[0].replace(/^\w/, (c) => c.toUpperCase());
      out.push(makeRow(merchant, reward, null, null, "miles"));
    }
  }
  for (const v of Object.values(node)) dfsCollect(v, out);
}
__name(dfsCollect, "dfsCollect");
async function listMilesOffers() {
  if (typeof location !== "undefined" && !milesOrigin()) {
    return { status: "wrong_origin", offers: [], token: null };
  }
  captureMilesToken();
  const token = readMilesToken();
  if (!token) {
    return { status: "miles_token_expired", offers: [], token: null };
  }
  const r = await fetch(
    `https://capitaloneoffers.com/feed/${encodeURIComponent(token)}?contentSlug=ease-web-l1&_data=routes%2Ffeed.%24accountReferenceId`,
    {
      method: "GET",
      credentials: "include",
      cache: "no-cache",
      headers: { Accept: "application/json", "x-remix-fetch": "yes" }
    }
  );
  if (r.status === 401 || r.status === 403 || r.status === 302) {
    return { status: "miles_token_expired", offers: [], token };
  }
  if (r.status === 429) return { status: "rate_limited", offers: [] };
  if (!r.ok) throw new Error(`Capital One Offers feed HTTP ${r.status}`);
  const data = await r.json();
  const collected = [];
  dfsCollect(data, collected);
  return { status: "ok", offers: dedupe(collected), token };
}
__name(listMilesOffers, "listMilesOffers");
function observedShoppingLocation() {
  const bridge = globalThis.__xgoose;
  const requests = bridge?.getNetworkRequests?.({filter:shoppingFeedPath,limit:100}) ?? [];
  for (const request of [...requests].reverse()) {
    const url = new URL(request.url, location.origin);
    if (shoppingSkillRequestIds.has(request.id) || request.method !== 'POST' || url.origin !== location.origin || url.pathname !== shoppingFeedPath ||
        (request.status != null && (request.status < 200 || request.status >= 300))) continue;
    const body = bridge.getNetworkRequestDetail(request.id, 'body');
    if (!body) continue;
    let data;
    try { data = typeof body === 'string' ? JSON.parse(body) : body; }
    catch { continue; } // The network bridge can return a truncated request preview.
    const region = z.object(locationFields).safeParse(data?.context?.location);
    if (region.success) return region.data;
  }
}

async function merchantShoppingOffers(params) {
  if (!webOrigin()) return {status:'wrong_origin', offers:[]};
  const suppliedLocation = params.state || params.zipcode;
  const region = suppliedLocation ? params : observedShoppingLocation();
  if (!region?.state || !region.zipcode) return {status:'location_required', offers:[]};
  return listAllOffers({...params,state:region.state,zipcode:region.zipcode});
}
async function getMerchantOffers(params) {
  const includeWeb = params.includeWeb ?? webOrigin();
  const includeMiles = params.includeMiles ?? milesOrigin();
  const merchant = params.merchant.toLowerCase();
  const web = includeWeb ? await merchantShoppingOffers(params) : {status:"not_requested", offers:[]};
  const miles = includeMiles ? await listMilesOffers() : {status:"not_requested", offers:[]};
  const matches = offers => offers.filter(offer => offer.merchant.toLowerCase().includes(merchant));
  return {
    merchant:params.merchant,
    web:matches(web.offers),
    miles:matches(miles.offers),
    webStatus:web.status,
    milesStatus:miles.status,
    webCoverage:{pagesFetched:web.pagesFetched ?? 0, cursorExhausted:web.cursorExhausted ?? false},
  };
}
__name(getMerchantOffers, "getMerchantOffers");
function absolutize(href) {
  if (/^https?:\/\//.test(href)) return href;
  return `https://capitaloneshopping.com${href.startsWith("/") ? "" : "/"}${href}`;
}
__name(absolutize, "absolutize");
async function activateOffer(params) {
  if (!params?.offerId) throw new Error("capital-one-offers.activateOffer: `offerId` is required");
  if (params.offer?.href) return { status: "ok", url: absolutize(params.offer.href) };
  return { status: "no_url", url: null };
}
__name(activateOffer, "activateOffer");
async function listShoppingTrips() {
  return {
    status: "endpoint_unknown",
    trips: [],
    note: "Shopping Trips JSON endpoint URL has not been published. See uscardforum #458175 for the manual F12 technique. Capture the `trip*` request from DevTools and add the URL + body shape to this skill to enable this function."
  };
}
__name(listShoppingTrips, "listShoppingTrips");

function readShoppingRewards({offset = 0, maxChars = 6000} = {}) {
  const onRewards = /^\/my-rewards(?:\/|$)/;
  const home = 'https://capitaloneshopping.com/my-rewards/lifetime-savings';
  if (!webOrigin()) return {status:'wrong_origin', url:home};
  if (!onRewards.test(location.pathname)) {
    const link = document.querySelector('a[href^="/my-rewards"],a[href^="https://capitaloneshopping.com/my-rewards"]');
    const url = link ? new URL(link.getAttribute('href'), location.origin).href : home;
    return {status:'navigation_required', url, next:{function:'readShoppingRewards',args:{offset,maxChars}}};
  }
  const root = document.querySelector('main,[role="main"]');
  const text = (root?.innerText ?? root?.textContent ?? '').trim();
  if (!text) return {status:'rewards_not_visible',url:location.href};
  const links = [...root.querySelectorAll('a[href]')].flatMap(link => {
    const url = new URL(link.getAttribute('href'), location.origin);
    return url.origin === location.origin && onRewards.test(url.pathname)
      ? [{url:url.href,label:link.textContent.trim()}] : [];
  });
  const body = text.slice(offset, offset + maxChars);
  return {status:'ok',url:location.href,scope:'loaded_rewards_page',text:body,links,
    nextOffset:offset + body.length < text.length ? offset + body.length : null};
}

export default defineSkill({
  readShoppingRewards: fn({
    summary:'Read the displayed Capital One Shopping Rewards balance, savings or redemption catalog from the open Rewards page.',
    input:z.object({offset:z.number().int().nonnegative().optional(),maxChars:z.number().int().positive().max(20000).optional()}),
    handler:readShoppingRewards,
  }),
  activateOffer: fn({
    summary: "build the activation URL from an offerId.",
    input: z.any().optional(),
    handler: async (params) => activateOffer(params),
  }),
  captureMilesToken: fn({
    summary: "call once on /feed/{token} to persist the token to sessionStorage.",
    input: z.any().optional(),
    handler: async (params) => captureMilesToken(params),
  }),
  getMerchantOffers: fn({
    summary: "Find a merchant in the active Capital One feed. Shopping uses the location from an observed feed request or the supplied state and ZIP. Returns each feed status, coverage, and available exclusions.",
    input: z.object({merchant:z.string().trim().min(1), state:locationFields.state.optional(), zipcode:locationFields.zipcode.optional(), pages,
      includeWeb:z.boolean().optional(), includeMiles:z.boolean().optional()}),
    handler: async (params) => getMerchantOffers(params),
  }),
  listAllOffers: fn({
    summary: "Read US Shopping feed coverage and offers[] with merchant, reward, rewardKind (percent/cash/miles/unknown), rewardAmount (number or null) and exclusions (string or null).",
    input: z.object({...locationFields, pages}),
    examples: [{
      args:{state:"IL",zipcode:"60601",pages:1},
      note:"For result_transform, bind feed to the skill_call Result ID. Filter with feed.offers[?contains(exclusions || '', 'gift')].{merchant:merchant,reward:reward}. For a js_exec envelope use feed.result.offers.",
    }],
    handler: async (params) => listAllOffers(params),
  }),
  listMilesOffers: fn({
    summary: "uses captured /feed/{token}; returns 'miles_token_expired' if missing.",
    input: z.any().optional(),
    handler: async (params) => listMilesOffers(params),
  }),
  listShoppingTrips: fn({
    summary: "placeholder; endpoint URL needs RE.",
    input: z.any().optional(),
    handler: async (params) => listShoppingTrips(params),
  }),
});

