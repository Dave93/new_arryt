import { max, sort } from "radash";
import { getMinutes } from "../lib/dates";

/** One distance band of a tariff: `from` and `to` in km, `price` in sums (jsonb keeps them as numbers or strings). */
export interface PriceRule {
  from: number | string;
  to: number | string;
  price: number | string;
}

/** The tariff columns the choice reads. */
export interface PricingForPick {
  drive_type: string | null;
  price_per_km: number;
  rules: unknown;
  min_distance_km: number | null;
}

/** A route from the branch to the customer, in metres and seconds. */
export interface RouteLeg {
  distance: number;
  duration: number;
}

/** OSRM's car profile and its foot profile (`routeOrEstimate`). */
export type RoutePort = 5000 | 5001;

/** The tariff columns the filter and the order read. */
export interface PricingForFilter {
  days: string[] | null;
  start_time: string;
  end_time: string;
  active: boolean | null;
  min_price: number | null;
  terminal_id: string | null;
  source_type: string | null;
  default: boolean | null;
  price_per_km: number;
}

/**
 * The tariffs that apply to an order now, the branch's own first: ONE filter and order for the quote, the create, the
 * change of point and the change of branch. They were four copies, and the last two gated a tariff's `min_price` on the
 * courier's pay instead of the order's price and did not put the branch's own tariffs first.
 *
 * A tariff applies on its day, strictly inside its hours (a range past midnight wraps), when active, when the order's
 * price reaches its `min_price`, when it is the branch's own or no branch's, and, when both name a channel, when its
 * `source_type` list names the order's. Order: by `min_price` descending, then `price_per_km`, then non-default first,
 * the branch's own tariffs before the rest.
 */
export function activeDeliveryPricings<T extends PricingForFilter>(
  all: readonly T[],
  o: { terminalId: string; orderPrice: number; sourceType?: string | null; now?: Date },
): T[] {
  const at = o.now ?? new Date();
  const day = (at.getDay() == 0 ? 7 : at.getDay()).toString();
  const now = at.getHours() * 60 + at.getMinutes();
  const active = all.filter((d) => {
    let start = getMinutes(d.start_time);
    let end = getMinutes(d.end_time);
    if (end < start && now < start) start -= getMinutes("24:00");
    else if (start > end) end += getMinutes("24:00");
    if (!(d.days?.includes(day) && now > start && now < end && !!d.active)) return false;
    if (typeof d.min_price == "undefined" || !(d.min_price! <= o.orderPrice)) return false;
    if (d.terminal_id !== null && d.terminal_id !== o.terminalId) return false;
    if (d.source_type && d.source_type.length > 0 && o.sourceType && o.sourceType.length > 0) {
      return d.source_type.split(",").map((s) => s.trim()).includes(o.sourceType);
    }
    return true;
  });
  const ordered = (list: T[]) =>
    sort(sort(sort(list, (i) => +(i.default ?? false)), (i) => +i.price_per_km), (i) => +i.min_price!, true);
  return [...ordered(active.filter((d) => d.terminal_id === o.terminalId)), ...ordered(active.filter((d) => d.terminal_id !== o.terminalId))];
}

/** `route` asked at most once per profile, for the two picks of one create and the tariffs of one pick. */
export function routeOncePerProfile(route: (port: RoutePort) => Promise<RouteLeg>): (port: RoutePort) => Promise<RouteLeg> {
  const legs = new Map<RoutePort, Promise<RouteLeg>>();
  return (port) => {
    let found = legs.get(port);
    if (!found) {
      found = route(port);
      legs.set(port, found);
    }
    return found;
  };
}

/**
 * Which tariff an order goes by, and the distance it is priced on (metres, 100 m added to the route as always), by one
 * of the two rules Arryt has always had; they were two copies in two routes, and they disagree:
 *
 * - `"quote"` (`calculate-customer-price`, what the customer is told): a car tariff fits only beyond its
 *   `min_distance_km` (metres despite the name), and with nothing fitting the first tariff is taken, priced on the
 *   distance the loop last set;
 * - `"create"` (`orders/external`, which tariff, courier type and pay the order gets): the first car tariff is taken
 *   whatever its minimum, and with nothing fitting there is no tariff (the create refuses).
 *
 * A customer 934 m away by car was told 0 (the foot tariff, by the quote's fallback) and the courier asked 10 000 (the car
 * tariff, by the create's rule): les 2129566, 28.11.2026. The customer's price is therefore always the quote's rule
 * (`orders/external` takes it from the caller, or works it out by `"quote"`), and the courier's side keeps `"create"`:
 * changing it would move such orders to foot couriers and change their pay.
 *
 * `sorted` is the active tariffs, the branch's own first, as both routes sort them. A foot tariff counts only with no
 * per-km price and a band to cap it; it fits when the foot route is within its last band. The shortest fitting route wins.
 */
export async function pickDeliveryPricing<T extends PricingForPick>(
  sorted: readonly T[],
  route: (port: RoutePort) => Promise<RouteLeg>,
  rule: "quote" | "create",
): Promise<{ pricing: T; distance: number; duration: number } | null> {
  const leg = routeOncePerProfile(route);

  let minDistance = 0;
  let minDuration = 0;
  let picked: T | null = null;
  for (const d of sorted) {
    if (d.drive_type == "foot") {
      if (d.price_per_km != 0 || !Array.isArray(d.rules)) continue;
      const last = max(d.rules as PriceRule[], (r) => +r.to);
      const { distance, duration } = await leg(5001);
      const withMargin = distance + 100;
      if (!last || withMargin / 1000 > +last.to) continue;
      if (!picked || withMargin < minDistance) {
        minDistance = withMargin;
        minDuration = duration;
        picked = d;
      }
    } else {
      const { distance, duration } = await leg(5000);
      const withMargin = distance + 100;
      const minMetres = d.min_distance_km || 0;
      if (!picked) {
        minDistance = withMargin;
        minDuration = duration;
        if (rule === "create" || withMargin > minMetres) picked = d;
      }
      if (withMargin < minDistance && withMargin > minMetres) {
        minDistance = withMargin;
        minDuration = duration;
        picked = d;
      }
    }
  }
  if (!picked && rule === "quote" && sorted.length > 0) picked = sorted[0];
  return picked ? { pricing: picked, distance: minDistance, duration: minDuration } : null;
}

/**
 * A tariff's price for a distance in km: each band's price while distance is left, then `perKm` for every whole km past
 * the bands and 500, 1000 or 1500 for the part of a km. The courier's price reads `rules` and `price_per_km`, the
 * customer's `customer_rules` and `customer_price_per_km` (the create used `price_per_km` for the customer too).
 */
export function priceByRules(rules: unknown, perKm: number, distanceKm: number): number {
  let price = 0;
  let distance = distanceKm;
  for (const r of (Array.isArray(rules) ? rules : []) as PriceRule[]) {
    if (distance >= 0) {
      distance -= +r.to - +r.from;
      price += +r.price;
    }
  }
  if (distance > 0) {
    const decimals = +(distance % 1).toFixed(3) * 1000;
    const additional = decimals > 0 && decimals < 250 ? 500 : decimals >= 250 && decimals < 500 ? 1000 : decimals >= 500 && decimals < 1000 ? 1500 : 0;
    price += Math.floor(distance) * perKm + additional;
  }
  return price;
}

/**
 * The customer's delivery price the create stores: the one the order's system told the customer when it sends one
 * (`customer_delivery_price` on `orders/external`, sums), Arryt's own calculation otherwise. The courier app and the
 * Yandex, Noor and Uzum claims collect this figure, so it must be the one the customer was quoted; Arryt's two
 * calculations could disagree, and a tariff can change between the quote and the order.
 */
export async function customerDeliveryPrice(
  sent: number | undefined | null,
  calculate: () => Promise<number>,
): Promise<number> {
  return typeof sent === "number" && Number.isFinite(sent) && sent >= 0 ? sent : calculate();
}
