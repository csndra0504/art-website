import {
  ActionIcon,
  Box,
  Button,
  Divider,
  Group,
  Image,
  SegmentedControl,
  Stack,
  Text,
  TextInput,
} from "@mantine/core";
import { useEffect, useMemo, useState } from "react";
import { lineId, type CartLine, type CartNotice } from "../lib/cart";
import { useCart } from "../lib/cartContext";
import {
  MissingShippingTypeError,
  shippingCents,
  type FulfillmentMethod,
} from "../lib/shipping";
import {
  BUNDLE,
  STICKER_DEAL,
  bundleDiscountCents,
  inBundle,
  isSticker,
  stickerDiscountCents,
} from "../lib/discounts";
import { joinDates, useHolidayShipping } from "../lib/holiday";
import { AddOns } from "./AddOns";
import { ShippingReturns } from "./ShippingReturns";
import { trackCartCheckout } from "../lib/analytics";
import { PENDING_ORDER_KEY } from "../lib/cart";
import { fetchQuote, type Quote } from "../lib/promotions";

function QtyStepper({
  line,
  onChange,
}: {
  line: CartLine;
  onChange: (qty: number) => void;
}) {
  // One-of-a-kind pieces can't go past 1, so a stepper would be a control that
  // does nothing. Show the count as plain text instead.
  if (line.oneOfAKind) {
    return (
      <Text size="sm" c="dimmed">
        1 only
      </Text>
    );
  }

  return (
    <Group gap={4} wrap="nowrap">
      <ActionIcon
        variant="default"
        radius={0}
        size="sm"
        aria-label={`Decrease quantity of ${line.optionTitle}`}
        onClick={() => onChange(line.qty - 1)}
      >
        &minus;
      </ActionIcon>
      <Text size="sm" w={20} ta="center">
        {line.qty}
      </Text>
      <ActionIcon
        variant="default"
        radius={0}
        size="sm"
        aria-label={`Increase quantity of ${line.optionTitle}`}
        onClick={() => onChange(line.qty + 1)}
      >
        +
      </ActionIcon>
    </Group>
  );
}

function CartLineRow({ line, problem }: { line: CartLine; problem?: string }) {
  const { remove, setLineQty } = useCart();
  const id = lineId(line);

  return (
    <Box p="md" style={{ border: "1px solid #e8e8e0", background: "#fff" }}>
      <Group gap="md" wrap="nowrap" align="flex-start">
        {line.image && (
          <Image
            src={line.image}
            alt={line.title}
            w={64}
            h={64}
            fit="contain"
            radius={0}
            style={{ background: "#f5f5f0", flexShrink: 0 }}
          />
        )}
        <Stack gap={4} style={{ flex: 1, minWidth: 0 }}>
          <Text size="sm" fw={600} lineClamp={2}>
            {line.title}
          </Text>
          <Text size="xs" c="dimmed">
            {line.optionTitle}
          </Text>
          {problem && (
            <Text size="xs" c="red.8" fw={500}>
              {problem} — please remove to continue
            </Text>
          )}
          <Group justify="space-between" align="center" wrap="nowrap" mt={4}>
            <QtyStepper line={line} onChange={(qty) => setLineQty(id, qty)} />
            <Text size="sm" fw={600}>
              ${(line.price * line.qty).toLocaleString()}
            </Text>
          </Group>
        </Stack>
      </Group>
      <Group justify="flex-end" mt="xs">
        <Text
          size="xs"
          c="dimmed"
          role="button"
          tabIndex={0}
          onClick={() => remove(id)}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") remove(id);
          }}
          style={{ cursor: "pointer", textDecoration: "underline" }}
        >
          Remove
        </Text>
      </Group>
    </Box>
  );
}

const NOTICE_TEXT: Record<CartNotice["change"], (n: CartNotice) => string> = {
  soldOut: (n) => `${n.title} (${n.optionTitle}) has sold and was removed.`,
  gone: (n) => `${n.title} (${n.optionTitle}) is no longer available and was removed.`,
  price: (n) => `${n.title} (${n.optionTitle}) is now ${money((n.price ?? 0) * 100)}.`,
};

// Changes found by the catalog check, stated plainly. A cart that quietly
// shrinks or reprices reads as a bug; one that says why reads as care.
function Notices() {
  const { notices, dismissNotices } = useCart();
  if (notices.length === 0) return null;
  return (
    <Box p="md" role="status" style={{ border: "1px solid #e8e8e0", background: "#fff" }}>
      <Stack gap={4}>
        {notices.map((n, i) => (
          <Text key={i} size="sm">
            {NOTICE_TEXT[n.change](n)}
          </Text>
        ))}
        <Text
          size="xs"
          c="dimmed"
          role="button"
          tabIndex={0}
          onClick={dismissNotices}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") dismissNotices();
          }}
          style={{ cursor: "pointer", textDecoration: "underline", alignSelf: "flex-end" }}
        >
          Dismiss
        </Text>
      </Stack>
    </Box>
  );
}

// Collapsed to a link: most buyers have no code, and an open box invites them
// to go hunting for one. `applied` is what the server last accepted.
function CouponField({
  applied,
  problem,
  onApply,
}: {
  applied: string;
  problem: string | null;
  onApply: (code: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState("");

  if (!open && !applied) {
    return (
      <Text
        size="sm"
        role="button"
        tabIndex={0}
        onClick={() => setOpen(true)}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") setOpen(true);
        }}
        style={{ cursor: "pointer", textDecoration: "underline" }}
      >
        Have a coupon code?
      </Text>
    );
  }

  const submit = () => onApply(draft.trim());
  return (
    <Stack gap={4}>
      <Group gap="xs" wrap="nowrap" align="flex-start">
        <TextInput
          aria-label="Coupon code"
          placeholder="Coupon code"
          value={draft}
          onChange={(e) => setDraft(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") submit();
          }}
          radius={0}
          size="sm"
          style={{ flex: 1 }}
          error={problem}
        />
        <Button variant="default" radius={0} onClick={submit} disabled={!draft.trim()}>
          Apply
        </Button>
      </Group>
      {applied && !problem && (
        <Text size="xs" c="dimmed">
          Code {applied.toUpperCase()} applied.{" "}
          <span
            role="button"
            tabIndex={0}
            onClick={() => {
              setDraft("");
              onApply("");
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                setDraft("");
                onApply("");
              }
            }}
            style={{ cursor: "pointer", textDecoration: "underline" }}
          >
            Remove
          </span>
        </Text>
      )}
    </Stack>
  );
}

type CheckoutState =
  | { status: "idle" }
  | { status: "working" }
  | { status: "error"; message: string; lines: Record<string, string>; forCart: string };

// Everything the cart shows, shared by the drawer and the full /cart page, so
// the two can never disagree about totals or checkout behaviour.
// `onBrowse` is the empty cart's way back to shopping: closing the drawer, or
// leaving the page.
export function CartContents({ onBrowse }: { onBrowse: () => void }) {
  const { lines, total } = useCart();
  const [fulfillment, setFulfillment] = useState<FulfillmentMethod>("ship");
  const [lastCheckout, setCheckout] = useState<CheckoutState>({ status: "idle" });
  const [code, setCode] = useState("");

  // An error describes the cart as it was when checkout was tried. Once the
  // cart or the ship/pickup choice changes, it no longer applies, so it's
  // ignored rather than reset — no effect, no extra render.
  const cartKey = `${fulfillment}|${lines.map((l) => `${l.productId}×${l.qty}`).join(",")}`;
  const checkout: CheckoutState =
    lastCheckout.status === "error" && lastCheckout.forCart !== cartKey
      ? { status: "idle" }
      : lastCheckout;

  // Preview only: the server recomputes shipping from its own read of each
  // product. If a line doesn't know its band (saved before bands existed, or a
  // product without one), say "calculated at checkout" rather than guess.
  const shipping = useMemo(() => {
    try {
      return shippingCents(
        lines.map((l) => ({ shippingType: l.shippingType, qty: l.qty })),
        fulfillment
      );
    } catch (err) {
      if (err instanceof MissingShippingTypeError) return null;
      throw err;
    }
  }, [lines, fulfillment]);

  // Preview too; the server applies the same rule to the Square order.
  const { discount, stickerDiscount } = useMemo(() => {
    const dl = lines.map((l) => ({
      shippingType: l.shippingType,
      kind: l.kind,
      qty: l.qty,
      unitCents: Math.round(l.price * 100),
    }));
    return { discount: bundleDiscountCents(dl), stickerDiscount: stickerDiscountCents(dl) };
  }, [lines]);

  // What Square says the site-wide sale or coupon is worth on this cart. Asked,
  // not computed: the amounts live in Square, and the same call prices the
  // order at checkout. Keyed to the cart so an answer for an older cart is
  // never shown against a newer one.
  const quoteKey = `${cartKey}|${code}`;
  const [quoted, setQuoted] = useState<{ key: string; quote: Quote } | null>(null);
  useEffect(() => {
    if (lines.length === 0) return;
    const ctl = new AbortController();
    fetchQuote(lines, fulfillment, code, ctl.signal).then((q) => {
      // Aborted, or the API is down: no discount line, and checkout stays
      // authoritative, so a failed preview is not worth an error.
      if (ctl.signal.aborted || "error" in q) return;
      setQuoted({ key: quoteKey, quote: q });
    });
    return () => ctl.abort();
    // `lines` is covered by quoteKey; depending on the array itself would
    // refetch on every unrelated cart render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [quoteKey]);
  const quote = quoted?.key === quoteKey ? quoted.quote : null;
  const promo = quote?.promo ?? null;

  const itemsCents = total * 100 - discount - stickerDiscount - (promo?.cents ?? 0);

  // The deal is applied silently at the cart, so a buyer one print short of it
  // has to be told. Nothing to say at 0 (no 5x7 in the cart) or at a full group.
  const bundleUnits = lines
    .filter((l) => inBundle(l.shippingType))
    .reduce((n, l) => n + l.qty, 0);
  const bundleShort = bundleUnits > 0 ? (BUNDLE.size - (bundleUnits % BUNDLE.size)) % BUNDLE.size : 0;

  // A single sticker is one short of its deal; a full pair or more has it.
  const stickerUnits = lines.filter((l) => isSticker(l.kind)).reduce((n, l) => n + l.qty, 0);
  const stickerShort = stickerUnits > 0 ? (STICKER_DEAL.size - (stickerUnits % STICKER_DEAL.size)) % STICKER_DEAL.size : 0;

  const holiday = useHolidayShipping();

  const startCheckout = async () => {
    setCheckout({ status: "working" });
    try {
      const res = await fetch("/api/checkout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          fulfillment,
          items: lines.map((l) => ({ productId: l.productId, qty: l.qty })),
          ...(code ? { code } : {}),
        }),
      });
      const body = (await res.json().catch(() => ({}))) as {
        url?: string;
        orderId?: string;
        error?: string;
        lines?: { productId: string; reason: string }[];
      };
      if (res.ok && body.url) {
        trackCartCheckout(
          lines.map((l) => ({
            item_id: l.slug,
            item_name: l.title,
            item_variant: l.optionTitle,
            price: l.price,
            quantity: l.qty,
          })),
          (itemsCents + (shipping ?? 0)) / 100,
          fulfillment
        );
        // The success page is told its order id in the URL, but remembers it
        // here too, per tab, in case that ever goes missing on the way back.
        try {
          if (body.orderId) sessionStorage.setItem(PENDING_ORDER_KEY, body.orderId);
        } catch {
          // Storage blocked; the URL still carries the id.
        }
        // Hand over to Square's hosted page. The cart stays saved, so backing
        // out of payment returns to it intact.
        window.location.assign(body.url);
        return;
      }
      setCheckout({
        status: "error",
        message: body.error ?? "Checkout is unavailable right now.",
        lines: Object.fromEntries((body.lines ?? []).map((l) => [l.productId, l.reason])),
        forCart: cartKey,
      });
    } catch {
      setCheckout({
        status: "error",
        message: "Couldn't reach checkout. Check your connection and try again.",
        lines: {},
        forCart: cartKey,
      });
    }
  };

  const problems = checkout.status === "error" ? checkout.lines : {};
  const blocked = Object.keys(problems).some((id) => lines.some((l) => l.productId === id));

  return lines.length === 0 ? (
    <Stack gap="xs">
      <Notices />
      <Text size="sm" c="dimmed">
        Your cart is empty.
      </Text>
      <Text
        size="sm"
        role="button"
        tabIndex={0}
        onClick={onBrowse}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") onBrowse();
        }}
        style={{ cursor: "pointer", textDecoration: "underline" }}
      >
        Keep browsing
      </Text>
    </Stack>
  ) : (
    <Stack gap="md">
      <Notices />
      <Stack gap="sm">
        {lines.map((line) => (
          <CartLineRow
            key={lineId(line)}
            line={line}
            problem={problems[line.productId]}
          />
        ))}
      </Stack>

      {bundleShort > 0 && (
        <Text size="sm" fw={500}>
          Add {bundleShort} more 5x7 print{bundleShort > 1 ? "s" : ""} and any 3 are $
          {BUNDLE.priceCents / 100}.
        </Text>
      )}

      {stickerShort > 0 && (
        <Text size="sm" fw={500}>
          Add {stickerShort} more sticker{stickerShort > 1 ? "s" : ""} and any 2 are $
          {STICKER_DEAL.priceCents / 100}.
        </Text>
      )}

      <AddOns fulfillment={fulfillment} />

      <CouponField applied={code} problem={quote?.codeProblem ?? null} onApply={setCode} />

      <Divider color="#e8e8e0" />

      {/* Square's hosted page takes one shipping fee and can't offer a
          choice, so ship-or-pickup is decided here, before handing over. */}
      <SegmentedControl
        value={fulfillment}
        onChange={(v) => setFulfillment(v as FulfillmentMethod)}
        data={[
          { label: "Ship to me", value: "ship" },
          { label: "Local pickup", value: "pickup" },
        ]}
        radius={0}
        fullWidth
      />

      {fulfillment === "pickup" && holiday && holiday.pickup.length > 0 && (
        <Text size="xs" c="dimmed">
          Pickup is arranged by email. Upcoming markets: {joinDates(holiday.pickup)}.
        </Text>
      )}

      <Stack gap={4}>
        <Group justify="space-between">
          <Text size="sm">Subtotal</Text>
          <Text size="sm">{money(total * 100)}</Text>
        </Group>
        {discount > 0 && (
          <Group justify="space-between">
            <Text size="sm">{BUNDLE.name}</Text>
            <Text size="sm">−{money(discount)}</Text>
          </Group>
        )}
        {stickerDiscount > 0 && (
          <Group justify="space-between">
            <Text size="sm">{STICKER_DEAL.name}</Text>
            <Text size="sm">−{money(stickerDiscount)}</Text>
          </Group>
        )}
        {promo && promo.cents > 0 && (
          <Group justify="space-between">
            <Text size="sm">{promo.kind === "coupon" ? `Code ${promo.name}` : promo.name}</Text>
            <Text size="sm">−{money(promo.cents)}</Text>
          </Group>
        )}
        <Group justify="space-between">
          <Text size="sm">
            {fulfillment === "pickup" ? "Local pickup, Pittsburgh" : "Flat-rate shipping"}
          </Text>
          <Text size="sm">
            {fulfillment === "pickup"
              ? "Free"
              : shipping == null
                ? "Calculated at checkout"
                : money(shipping)}
          </Text>
        </Group>
        {/* Square applies PA sales tax from its own catalog, so the exact amount
            is only known there. Saying so beats a total that grows at the
            payment page with no warning. */}
        <Group justify="space-between">
          <Text size="sm">Sales tax</Text>
          <Text size="sm">Calculated at checkout</Text>
        </Group>
        <Group justify="space-between" align="baseline" mt={4}>
          <Text size="sm" fw={600}>
            Total
          </Text>
          <Text size="lg" fw={600}>
            {shipping == null && fulfillment === "ship"
              ? `${money(itemsCents)} + shipping + tax`
              : `${money(itemsCents + (shipping ?? 0))} + tax`}
          </Text>
        </Group>
      </Stack>

      {/* Policy sits above the button on purpose: a buyer should meet the
          all-sales-final terms before committing, not after. */}
      <ShippingReturns />

      {checkout.status === "error" && (
        <Text size="sm" c="red.8" role="alert">
          {checkout.message}
          {!blocked && " Or email hello@cassandrawilcoxart.com and I'll sort it out."}
        </Text>
      )}

      <Button
        variant="filled"
        color="dark"
        radius={0}
        size="md"
        onClick={startCheckout}
        loading={checkout.status === "working"}
        disabled={blocked}
      >
        Checkout
      </Button>
    </Stack>
  );
}

function money(cents: number) {
  return `$${(cents / 100).toLocaleString(undefined, {
    minimumFractionDigits: cents % 100 ? 2 : 0,
    maximumFractionDigits: 2,
  })}`;
}
