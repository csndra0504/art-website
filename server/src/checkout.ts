import { randomUUID } from "node:crypto";
import type { Request, Response } from "express";
import { checkoutConfig, variationIdFor, type CheckoutConfig } from "./config.ts";
import { fetchProducts, square, SquareError, type ProductRecord } from "./clients.ts";
import {
  MissingShippingTypeError,
  shippingCents,
  type FulfillmentMethod,
} from "../../src/lib/shipping.ts";
import {
  BUNDLE,
  STICKER_DEAL,
  bundleDiscountCents,
  inBundle,
  isSticker,
  stickerDiscountCents,
} from "../../src/lib/discounts.ts";
import type { ShippingType } from "../../src/types/artwork.ts";
import { activeSale, findCoupon, type OrderDiscount } from "./promotions.ts";

// POST /api/checkout — turn a cart into a Square hosted checkout.
//
// The browser sends only product ids, quantities and ship-or-pickup. Everything
// that decides money is re-read here: prices come from the Square catalog item
// each line references, availability from Sanity and live Square stock,
// shipping from the shared rules. Nothing the browser says about price counts.

const MAX_LINES = 50;
const MAX_QTY = 20;
// Sanity ids: migrated products are "product-…", Studio-created ones are UUIDs.
const ID_PATTERN = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/;

interface Line {
  productId: string;
  qty: number;
}
interface Rejection {
  productId: string;
  reason: string;
}

const CODE_PATTERN = /^[A-Za-z0-9 _-]{1,40}$/;

function parseBody(
  body: unknown
): { items: Line[]; fulfillment: FulfillmentMethod; code: string | null } | string {
  if (!body || typeof body !== "object") return "Expected a JSON body.";
  const { items, fulfillment, code } = body as Record<string, unknown>;
  // Empty means "no code", not "bad code": the cart may send its box as typed.
  const cleanCode = typeof code === "string" ? code.trim() : "";
  if (code !== undefined && code !== null && typeof code !== "string") return "Invalid code.";
  if (cleanCode && !CODE_PATTERN.test(cleanCode)) return "That code isn't valid.";
  if (fulfillment !== "ship" && fulfillment !== "pickup") {
    return "fulfillment must be 'ship' or 'pickup'.";
  }
  if (!Array.isArray(items) || items.length === 0 || items.length > MAX_LINES) {
    return "items must be a non-empty list.";
  }
  // Duplicate ids are merged, so a cart can't dodge the one-of-a-kind check by
  // listing the same original twice.
  const merged = new Map<string, number>();
  for (const item of items) {
    const { productId, qty } = (item ?? {}) as Record<string, unknown>;
    if (typeof productId !== "string" || !ID_PATTERN.test(productId) || productId.startsWith("drafts.")) {
      return "Invalid productId.";
    }
    if (typeof qty !== "number" || !Number.isInteger(qty) || qty < 1 || qty > MAX_QTY) {
      return `qty must be a whole number from 1 to ${MAX_QTY}.`;
    }
    merged.set(productId, (merged.get(productId) ?? 0) + qty);
  }
  return {
    items: [...merged].map(([productId, qty]) => ({ productId, qty })),
    fulfillment,
    code: cleanCode || null,
  };
}

type CheckoutLine = Line & { product: ProductRecord; variationId: string };

interface Prepared {
  cfg: CheckoutConfig;
  lines: CheckoutLine[];
  fulfillment: FulfillmentMethod;
  code: string | null;
  shipping: number;
  bundle: number;
  stickers: number;
}

// Everything checkout and quote have in common: validate the cart against live
// data and work out shipping and the multi-buy deals. Answers the request itself
// on any problem and returns null, so callers just stop.
async function prepareCart(req: Request, res: Response): Promise<Prepared | null> {
  const cfg = checkoutConfig();
  if ("missing" in cfg) {
    console.error("Checkout not configured; missing:", cfg.missing.join(", "));
    res.status(503).json({ error: "Checkout isn't available right now." });
    return null;
  }

  const parsed = parseBody(req.body);
  if (typeof parsed === "string") {
    res.status(400).json({ error: parsed });
    return null;
  }
  const { items, fulfillment, code } = parsed;

  let products: ProductRecord[];
  try {
    products = await fetchProducts(cfg, items.map((i) => i.productId));
  } catch (err) {
    console.error("Product lookup failed:", err);
    res.status(502).json({ error: "Couldn't check availability. Please try again." });
    return null;
  }
  const byId = new Map(products.map((p) => [p._id, p]));

  // Every problem is collected and returned together, one reason per line, so
  // the cart can say exactly what's wrong instead of failing opaquely.
  const rejections: Rejection[] = [];
  const lines: CheckoutLine[] = [];
  for (const item of items) {
    const product = byId.get(item.productId);
    const reject = (reason: string) => rejections.push({ productId: item.productId, reason });
    if (!product || product.visible === false) { reject("no longer available"); continue; }
    if (product.soldOut) { reject("sold out"); continue; }
    if (product.kind === "original" && item.qty > 1) { reject("one of a kind — only one available"); continue; }
    const variationId = variationIdFor(product);
    if (!variationId) { reject("can't be bought online yet"); continue; }
    lines.push({ ...item, product, variationId });
  }

  // Live stock, from Square. Sanity's soldOut flag is a mirror and can lag; this
  // is what catches an original sold at a market while it sat in someone's cart.
  if (lines.length) {
    try {
      const { counts = [] } = await square<{
        counts?: { catalog_object_id: string; state: string; quantity: string }[];
      }>(cfg, "POST", "/v2/inventory/counts/batch-retrieve", {
        catalog_object_ids: lines.map((l) => l.variationId),
        location_ids: [cfg.locationId],
      });
      for (const l of lines) {
        const inStock = counts.find(
          (c) => c.catalog_object_id === l.variationId && c.state === "IN_STOCK"
        );
        const available = inStock ? Number(inStock.quantity) : 0;
        if (available < l.qty) {
          rejections.push({
            productId: l.productId,
            reason: available === 0 ? "sold out" : `only ${available} left`,
          });
        }
      }
    } catch (err) {
      console.error("Stock check failed:", err instanceof SquareError ? JSON.stringify(err.errors) : err);
      res.status(502).json({ error: "Couldn't check stock. Please try again." });
      return null;
    }
  }

  if (rejections.length) {
    res.status(409).json({ error: "Some items can't be bought right now.", lines: rejections });
    return null;
  }

  let shipping: number;
  try {
    shipping = shippingCents(
      lines.map((l) => ({
        shippingType: l.product.shippingType as ShippingType | null,
        qty: l.qty,
        title: `${l.product.subject} — ${l.product.title}`,
      })),
      fulfillment
    );
  } catch (err) {
    // A product with no shipping band is our data problem, not the buyer's —
    // but it must never ship free. Offer pickup instead.
    if (err instanceof MissingShippingTypeError) {
      console.error("No shipping type for:", err.titles.join(", "));
      res.status(409).json({
        error: "We can't work out shipping for some items yet. Choose local pickup, or email hello@cassandrawilcoxart.com.",
        lines: lines
          .filter((l) => !l.product.shippingType)
          .map((l) => ({ productId: l.productId, reason: "can't be shipped yet — pickup only" })),
      });
      return null;
    }
    throw err;
  }

  // From Sanity's prices, which the seed keeps equal to Square's catalog prices.
  const discountLines = lines.map((l) => ({
    shippingType: l.product.shippingType as ShippingType | null,
    kind: l.product.kind,
    qty: l.qty,
    unitCents: Math.round(l.product.price * 100),
  }));
  return {
    cfg,
    lines,
    fulfillment,
    code,
    shipping,
    bundle: bundleDiscountCents(discountLines),
    stickers: stickerDiscountCents(discountLines),
  };
}

// Which promotion the buyer gets, decided by asking Square what each would be
// worth on this exact cart (CalculateOrder) rather than guessing.
//
// A sale and a code don't stack: the buyer gets whichever saves more. That is
// the rule most shops use, and it means a code never makes a cart cost more
// than the sale already running.
interface Promo {
  kind: "sale" | "coupon";
  name: string;
  cents: number;
}
interface Resolved {
  /** The one promotion to put on the order, if any. */
  discount: OrderDiscount | null;
  promo: Promo | null;
  /** Set when a code was typed but didn't count. */
  codeProblem: string | null;
  /** The code doesn't exist, as opposed to existing but losing to the sale. */
  codeUnknown: boolean;
}

function orderFor(p: Prepared, promo: OrderDiscount | null) {
  const { lines, bundle, stickers } = p;
  return {
    location_id: p.cfg.locationId,
    // Catalog-referenced lines: Square charges its catalog price, and only
    // catalog lines decrement stock when paid (the Phase 0 spike).
    line_items: lines.map((l) => ({
      catalog_object_id: l.variationId,
      quantity: String(l.qty),
      ...(bundle > 0 && inBundle(l.product.shippingType as ShippingType | null)
        ? { applied_discounts: [{ discount_uid: "bundle" }] }
        : {}),
      ...(stickers > 0 && isSticker(l.product.kind)
        ? { applied_discounts: [{ discount_uid: "stickers" }] }
        : {}),
    })),
    // Sales tax comes from the Square catalog (PA Sales Tax, 7%, attached to
    // every item), so the rate lives in one place and follows whatever she
    // sets there. Without this, an API order carries no tax at all.
    //
    // An automatic sale is switched on here rather than named: Square then
    // matches its own rule, dates included. A code or a manual-mode sale is
    // named explicitly below instead.
    pricing_options: { auto_apply_taxes: true, auto_apply_discounts: !!promo?.automatic },
    // The multi-buy deals are scoped to the lines they were earned on. An
    // order-wide discount would be spread over every line, so Square's reports
    // would show an 8x10 in the same cart as discounted (confirmed in the
    // sandbox).
    discounts: [
      ...(bundle > 0
        ? [{
            uid: "bundle",
            name: BUNDLE.name,
            amount_money: { amount: bundle, currency: "USD" },
            scope: "LINE_ITEM",
          }]
        : []),
      ...(stickers > 0
        ? [{
            uid: "stickers",
            name: STICKER_DEAL.name,
            amount_money: { amount: stickers, currency: "USD" },
            scope: "LINE_ITEM",
          }]
        : []),
      // A sale or code is a catalog discount; Square works out the amount. Its
      // name has to be repeated or Square rejects the order.
      ...(promo && !promo.automatic
        ? [{ catalog_object_id: promo.discountId, name: promo.name, scope: "ORDER" }]
        : []),
    ],
    // Read back by the success page to word its next steps.
    metadata: { fulfillment: p.fulfillment },
  };
}

interface CalculatedOrder {
  total_money?: { amount: number };
  discounts?: { name?: string; catalog_object_id?: string; applied_money?: { amount: number } }[];
}

async function calculate(p: Prepared, promo: OrderDiscount) {
  const { order } = await square<{ order: CalculatedOrder }>(p.cfg, "POST", "/v2/orders/calculate", {
    order: orderFor(p, promo),
  });
  // Only the promotion from the Square catalog; the multi-buy deals are custom
  // (no catalog id) and the cart previews those itself.
  const cents = (order.discounts ?? [])
    .filter((d) => d.catalog_object_id)
    .reduce((s, d) => s + (d.applied_money?.amount ?? 0), 0);
  return { total: order.total_money?.amount ?? 0, cents };
}

async function resolvePromo(p: Prepared): Promise<Resolved> {
  const sale = await activeSale(p.cfg);
  const coupon = p.code ? await findCoupon(p.cfg, p.code) : null;
  const codeUnknown = !!p.code && !coupon;

  const withSale = sale ? await calculate(p, sale) : null;
  const withCoupon = coupon ? await calculate(p, coupon) : null;

  if (withCoupon && (!withSale || withCoupon.total < withSale.total)) {
    return {
      discount: coupon,
      promo: { kind: "coupon", name: coupon!.code, cents: withCoupon.cents },
      codeProblem: null,
      codeUnknown: false,
    };
  }
  return {
    discount: sale,
    promo: withSale && withSale.cents > 0 ? { kind: "sale", name: sale!.name, cents: withSale.cents } : null,
    codeProblem: codeUnknown
      ? "That code isn't valid or has expired."
      : withCoupon
        ? "The sale already running is a better deal than that code."
        : null,
    codeUnknown,
  };
}

// Codes can be guessed, so wrong ones are counted. Global rather than per
// buyer: nginx fronts this and a forwarded address is only as trustworthy as its
// config, and a shop this size never sees thirty typos a minute.
const misses: number[] = [];
const MISS_LIMIT = 30;
function guessingTooFast(): boolean {
  const cutoff = Date.now() - 60_000;
  while (misses.length && misses[0] < cutoff) misses.shift();
  return misses.length >= MISS_LIMIT;
}

// POST /api/quote — what the cart shows before checkout. Same validation and
// same order as /api/checkout, answered by Square's calculator instead of a
// payment link, so the preview can't disagree with the charge.
export async function quoteCart(req: Request, res: Response) {
  const p = await prepareCart(req, res);
  if (!p) return;
  if (p.code && guessingTooFast()) {
    return res.status(429).json({ error: "Too many code attempts. Please try again in a minute." });
  }
  try {
    const { promo, codeProblem, codeUnknown } = await resolvePromo(p);
    if (codeUnknown) misses.push(Date.now());
    return res.json({ promo, codeProblem });
  } catch (err) {
    console.error("Quote failed:", err instanceof SquareError ? JSON.stringify(err.errors) : err);
    return res.status(502).json({ error: "Couldn't check discounts. Please try again." });
  }
}

export async function createCheckout(req: Request, res: Response) {
  const p = await prepareCart(req, res);
  if (!p) return;
  const { cfg, fulfillment, shipping } = p;
  if (p.code && guessingTooFast()) {
    return res.status(429).json({ error: "Too many code attempts. Please try again in a minute." });
  }

  let resolved: Resolved;
  try {
    resolved = await resolvePromo(p);
  } catch (err) {
    console.error("Discount lookup failed:", err instanceof SquareError ? JSON.stringify(err.errors) : err);
    return res.status(502).json({ error: "Checkout is unavailable right now. Please try again." });
  }
  // An unknown code stops the checkout rather than quietly charging full price:
  // the buyer saw a discount in the cart and must not meet a different number
  // on Square's page. (A code that merely loses to the sale is fine — the cart
  // already said so.)
  if (resolved.codeUnknown) {
    misses.push(Date.now());
    return res.status(422).json({ error: resolved.codeProblem, codeProblem: resolved.codeProblem });
  }

  // Shipping goes to Square as the link's own shipping fee, so its hosted page
  // shows one shipping line. As an order service charge it sat *beside* Square's
  // shipping-method picker, which offers a free method when no rates are
  // configured — two lines, one saying $3 and one saying free.
  //
  // The price of that: a link carrying a shipping_fee must never be updated.
  // Square re-adds the fee on every update, even one that omits it (sandbox:
  // $13 → $16), so the order id can't be baked into the redirect URL afterwards.
  // The success page falls back to the id the browser saved on its way out.
  const checkoutOptions = {
    redirect_url: `${cfg.siteUrl}/checkout/success`,
    ask_for_shipping_address: fulfillment === "ship",
    ...(fulfillment === "ship" && shipping > 0
      // "Flat-rate" because Square shows the fee in its summary before the
      // address step recalculates it; without the label it reads as a figure
      // still being worked out.
      ? { shipping_fee: { name: "Flat-rate shipping", charge: { amount: shipping, currency: "USD" } } }
      : {}),
  };

  try {
    const { payment_link } = await square<{
      payment_link: { id: string; version: number; url: string; order_id: string };
    }>(cfg, "POST", "/v2/online-checkout/payment-links", {
      idempotency_key: randomUUID(),
      order: orderFor(p, resolved.discount),
      checkout_options: checkoutOptions,
      // Shows on the payment in the Square dashboard, so a pickup order isn't
      // mistaken for one that needs posting.
      ...(fulfillment === "pickup"
        ? { payment_note: "LOCAL PICKUP (Pittsburgh) — arrange with the buyer" }
        : {}),
    });

    // Deliberately no follow-up update to bake the order id into the redirect:
    // Square would re-add the shipping fee (see checkoutOptions above). The id
    // goes back to the browser instead, which stores it before handing over.
    return res.json({ url: payment_link.url, orderId: payment_link.order_id });
  } catch (err) {
    console.error("Payment link failed:", err instanceof SquareError ? JSON.stringify(err.errors) : err);
    return res.status(502).json({ error: "Checkout is unavailable right now. Please try again." });
  }
}
