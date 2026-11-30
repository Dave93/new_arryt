import { max } from "radash";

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

/**
 * Which tariff an order goes by, and the distance it is priced on (metres, 100 m added to the route as always). ONE rule
 * for `calculate-customer-price`, the price the customer is told before the order, and `orders/external`, the price the
 * courier collects. They were two copies that disagreed: the create took the first car tariff without its
 * `min_distance_km` and refused when nothing fitted, while the quote kept `min_distance_km` and fell back to the first
 * tariff. A customer 934 m away by car was told 0 (the foot tariff, by the fallback) and the courier asked 10 000 (the car
 * tariff): les 2129566, 28.11.2026. The quote's rule is the one kept.
 *
 * `sorted` is the active tariffs, the branch's own first, as both routes sort them. A foot tariff counts only with no
 * per-km price and a band to cap it (as before); it fits when the foot route is within its last band. A car tariff fits
 * beyond its `min_distance_km`, which holds metres despite its name. The shortest fitting route wins. With nothing fitting,
 * the first tariff, priced on the distance the loop last set (the quote's fallback).
 *
 * `route` is asked at most once per profile.
 */
export async function pickDeliveryPricing<T extends PricingForPick>(
  sorted: readonly T[],
  route: (port: RoutePort) => Promise<RouteLeg>,
): Promise<{ pricing: T; distance: number; duration: number } | null> {
  const legs = new Map<RoutePort, Promise<RouteLeg>>();
  const leg = (port: RoutePort) => {
    let found = legs.get(port);
    if (!found) {
      found = route(port);
      legs.set(port, found);
    }
    return found;
  };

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
        if (withMargin > minMetres) picked = d;
      }
      if (withMargin < minDistance && withMargin > minMetres) {
        minDistance = withMargin;
        minDuration = duration;
        picked = d;
      }
    }
  }
  if (!picked && sorted.length > 0) picked = sorted[0];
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
export function customerDeliveryPrice(sent: number | undefined | null, calculated: number): number {
  return typeof sent === "number" && Number.isFinite(sent) && sent >= 0 ? sent : calculated;
}
