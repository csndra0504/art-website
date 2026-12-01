import type { Request, Response } from "express";
import { square } from "./clients.ts";
import { checkoutConfig, type CheckoutConfig } from "./config.ts";

// Discounts live in Square, not here. What a discount is depends on its
// pricing rule's mode in the Square Dashboard (Items & services → Discounts):
//
//  - Automatic rule, matching all items, with an end date: the site-wide sale.
//    Square applies it itself; the server only reads it for the banner.
//  - Manual rule: a coupon. The discount's *name* is the code the buyer types
//    (case and spaces ignored), since Square has no separate code field.
//  - No rule at all (bundles, the sales-tax entry): ignored, so the site's
//    internal discounts can't be guessed as codes.
//
// Dates are enforced here for coupons, in Pittsburgh time: Square doesn't check
// a rule's dates when an order names a discount directly.

interface CatalogObject {
  id: string;
  type: string;
  discount_data?: {
    name?: string;
    discount_type?: string;
    percentage?: string;
    amount_money?: { amount: number };
  };
  product_set_data?: { all_products?: boolean };
  pricing_rule_data?: {
    discount_id?: string;
    match_products_id?: string;
    exclude_products_id?: string;
    time_period_ids?: string[];
    valid_from_date?: string;
    valid_from_local_time?: string;
    valid_until_date?: string;
    valid_until_local_time?: string;
    application_mode?: string;
  };
}

export interface Sale extends OrderDiscount {
  discountId: string;
  name: string;
  /** "15% off" or "$5 off" — for the banner. */
  label: string;
  /** Last day it runs, YYYY-MM-DD, if the rule has one. */
  endsOn: string | null;
  /** Time of day it stops on that day, HH:MM:SS, when that isn't the end of the day. */
  endsAt: string | null;
}

export interface Coupon {
  discountId: string;
  /** Square's own discount name, which the order must repeat. */
  name: string;
  code: string;
  label: string;
}

/** What an order must carry to get a discount. */
export interface OrderDiscount {
  discountId: string;
  name: string;
  /** Square applies it itself (an AUTOMATIC rule); the order only has to ask. */
  automatic?: boolean;
}

interface Snapshot {
  sale: Sale | null;
  coupons: Map<string, Coupon>;
}

// A cart opens this on every quote and checkout; Square's catalog read is slow
// and rate-limited, and a sale that starts a minute late on the banner costs
// nothing (the order itself always asks Square, which is exact).
const TTL_MS = 60_000;
let cached: { at: number; snap: Snapshot } | null = null;

// A rule's dates are read in the Square location's own timezone, so "now" must
// be too — and it is read from Square rather than assumed, because a location
// left on the wrong zone (it was Los Angeles) silently moves every end time.
function nowIn(timeZone: string): { date: string; time: string } {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  }).formatToParts(new Date());
  const p = (t: string) => parts.find((x) => x.type === t)!.value;
  return { date: `${p("year")}-${p("month")}-${p("day")}`, time: `${p("hour")}:${p("minute")}:${p("second")}` };
}

// "YYYY-MM-DD HH:MM:SS" strings compare correctly as text.
function inWindow(r: NonNullable<CatalogObject["pricing_rule_data"]>, tz: string): boolean {
  const now = nowIn(tz);
  const at = `${now.date} ${now.time}`;
  if (r.valid_from_date && at < `${r.valid_from_date} ${r.valid_from_local_time ?? "00:00:00"}`) return false;
  if (r.valid_until_date && at >= `${r.valid_until_date} ${r.valid_until_local_time ?? "23:59:59"}`) return false;
  return true;
}

async function listCatalog(cfg: CheckoutConfig): Promise<CatalogObject[]> {
  const out: CatalogObject[] = [];
  let cursor: string | undefined;
  do {
    const qs = new URLSearchParams({ types: "DISCOUNT,PRICING_RULE,PRODUCT_SET" });
    if (cursor) qs.set("cursor", cursor);
    const page = await square<{ objects?: CatalogObject[]; cursor?: string }>(
      cfg,
      "GET",
      `/v2/catalog/list?${qs}`
    );
    out.push(...(page.objects ?? []));
    cursor = page.cursor;
  } while (cursor);
  return out;
}

function labelFor(d: NonNullable<CatalogObject["discount_data"]>): string | null {
  if (d.discount_type === "FIXED_PERCENTAGE" && d.percentage) return `${Number(d.percentage)}% off`;
  if (d.discount_type === "FIXED_AMOUNT" && d.amount_money) return `$${d.amount_money.amount / 100} off`;
  // Variable discounts ask for an amount at the till; there is nothing to offer a buyer.
  return null;
}

const normalize = (code: string) => code.replace(/\s+/g, "").toUpperCase();

function build(objects: CatalogObject[], tz: string): Snapshot {
  const byId = new Map(objects.map((o) => [o.id, o]));

  // Rules that can apply to an online order. ATTACHED rules belong to Square's
  // own marketing coupons (e.g. WELCOME10), which this site doesn't handle.
  const rules = new Map<string, NonNullable<CatalogObject["pricing_rule_data"]>>();
  for (const o of objects) {
    const r = o.pricing_rule_data;
    if (o.type !== "PRICING_RULE" || !r?.discount_id || r.application_mode === "ATTACHED") continue;
    // A recurring schedule (e.g. weekends only) lives in time periods, which
    // aren't read here; such a rule is ignored rather than applied wrongly.
    if (r.time_period_ids?.length) continue;
    rules.set(r.discount_id, r);
  }

  let sale: Sale | null = null;
  const coupons = new Map<string, Coupon>();
  for (const o of objects) {
    const d = o.discount_data;
    if (o.type !== "DISCOUNT" || !d?.name) continue;
    const label = labelFor(d);
    if (!label) continue;
    const rule = rules.get(o.id);
    if (!rule) continue;
    // A rule with dates is honoured for codes too, so a code can expire.
    if (!inWindow(rule, tz)) continue;

    if (rule.application_mode === "MANUAL_APPLICATION") {
      const code = normalize(d.name);
      if (code) coupons.set(code, { discountId: o.id, name: d.name, code: d.name.trim().toUpperCase(), label });
      continue;
    }
    // "Site-wide" means every product, nothing excluded, and an end date — a
    // discount with no end would put a permanent banner up by accident.
    if (!rule?.valid_until_date || rule.exclude_products_id) continue;
    if (!byId.get(rule.match_products_id ?? "")?.product_set_data?.all_products) continue;
    const endTime = rule.valid_until_local_time;
    sale ??= {
      discountId: o.id,
      name: d.name,
      automatic: true,
      label,
      endsOn: rule.valid_until_date,
      // "Ends at 11:59 PM" is how Square's Dashboard spells "end of that day".
      endsAt: endTime && endTime < "23:59:00" && endTime !== "00:00:00" ? endTime : null,
    };
  }
  return { sale, coupons };
}

async function snapshot(cfg: CheckoutConfig): Promise<Snapshot> {
  if (cached && Date.now() - cached.at < TTL_MS) return cached.snap;
  const [objects, { location }] = await Promise.all([
    listCatalog(cfg),
    square<{ location: { timezone?: string } }>(cfg, "GET", `/v2/locations/${cfg.locationId}`),
  ]);
  const snap = build(objects, location.timezone ?? "America/New_York");
  cached = { at: Date.now(), snap };
  return snap;
}

export async function activeSale(cfg: CheckoutConfig): Promise<Sale | null> {
  return (await snapshot(cfg)).sale;
}

export async function findCoupon(cfg: CheckoutConfig, rawCode: string): Promise<Coupon | null> {
  return (await snapshot(cfg)).coupons.get(normalize(rawCode)) ?? null;
}

// GET /api/promotions — what the site may announce. Public by design: it is
// the same text a banner would show, nothing about coupons.
export async function getPromotions(_req: Request, res: Response) {
  const cfg = checkoutConfig();
  if ("missing" in cfg) return res.json({ sale: null });
  try {
    const sale = await activeSale(cfg);
    // Short, shared cache: the banner can lag a minute, and Square's catalog
    // read shouldn't happen per visitor.
    res.set("Cache-Control", "public, max-age=60");
    return res.json({ sale: sale && { name: sale.name, label: sale.label, endsOn: sale.endsOn, endsAt: sale.endsAt } });
  } catch (err) {
    // A banner is never worth an error. No sale shown; checkout still asks Square.
    console.error("Promotions lookup failed:", err);
    return res.json({ sale: null });
  }
}
