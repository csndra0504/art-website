import { useEffect, useState } from "react";
import type { FulfillmentMethod } from "./shipping";

// Discounts are set up in Square and read through the checkout API (see
// server/src/promotions.ts). The site is static, so none of this can be known
// at build time: it is fetched in the browser, and everything here renders
// nothing until it answers or if the API is unreachable.

export interface Sale {
  name: string;
  /** "15% off" */
  label: string;
  /** Last day it runs, YYYY-MM-DD. */
  endsOn: string | null;
  /** HH:MM:SS, only when it stops mid-day rather than at the end of it. */
  endsAt?: string | null;
}

/** The site-wide sale running now, or null. For the banner only — the cart's numbers come from `quote`. */
export function useSale(): Sale | null {
  const [sale, setSale] = useState<Sale | null>(null);
  useEffect(() => {
    let live = true;
    fetch("/api/promotions")
      .then((r) => (r.ok ? r.json() : null))
      .then((j: { sale?: Sale | null } | null) => live && setSale(j?.sale ?? null))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);
  return sale;
}

export interface Promo {
  kind: "sale" | "coupon";
  name: string;
  cents: number;
}

export interface Quote {
  promo: Promo | null;
  /** A code was entered but didn't apply, with the reason to show. */
  codeProblem: string | null;
}

export async function fetchQuote(
  lines: { productId: string; qty: number }[],
  fulfillment: FulfillmentMethod,
  code: string,
  signal: AbortSignal
): Promise<Quote | { error: string }> {
  try {
    const res = await fetch("/api/quote", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        fulfillment,
        items: lines.map((l) => ({ productId: l.productId, qty: l.qty })),
        ...(code ? { code } : {}),
      }),
      signal,
    });
    const body = (await res.json().catch(() => ({}))) as Partial<Quote> & { error?: string };
    // A cart with an unavailable item is answered 409; the checkout button
    // already reports that, so the quote just stays quiet.
    if (!res.ok) return { error: body.error ?? "Couldn't check discounts." };
    return { promo: body.promo ?? null, codeProblem: body.codeProblem ?? null };
  } catch {
    return { error: "Couldn't check discounts." };
  }
}

/** "Fri, Dec 4" from a YYYY-MM-DD, without the timezone slide of `new Date("2026-12-04")`. */
export function shortDay(iso: string): string {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(y, m - 1, d).toLocaleDateString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
  });
}

/** "12:00:00" → "noon", "17:30:00" → "5:30 PM". */
export function shortTime(hms: string): string {
  const [h, m] = hms.split(":").map(Number);
  if (h === 12 && m === 0) return "noon";
  return `${h % 12 || 12}${m ? `:${String(m).padStart(2, "0")}` : ""} ${h < 12 ? "AM" : "PM"}`;
}
