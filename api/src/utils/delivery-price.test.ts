import { describe, expect, it } from "bun:test";
import { customerDeliveryPrice, pickDeliveryPricing, priceByRules, type RoutePort } from "./delivery-price";

// les's tariffs as they were on 30.11.2026: the day foot tariff (customer free up to 1 km) and the day car tariff.
const foot = { name: "foot", drive_type: "foot", price_per_km: 0, rules: [{ from: 0, to: 1, price: 6000 }], min_distance_km: 0 };
const car = { name: "car", drive_type: "car", price_per_km: 2000, rules: [{ from: 0, to: 3, price: 10000 }], min_distance_km: 1000 };
const routes = (metres: Record<RoutePort, number>) => {
  const asked: RoutePort[] = [];
  const route = async (port: RoutePort) => {
    asked.push(port);
    return { distance: metres[port], duration: 60 };
  };
  return { route, asked };
};

describe("pickDeliveryPricing", () => {
  it("keeps the car tariff's minimum: 834 m by car and 1050 m on foot is the first tariff at 934 m (les 2129566)", async () => {
    const r = routes({ 5000: 834, 5001: 1050 });
    const picked = await pickDeliveryPricing([foot, car], r.route);
    expect(picked).toMatchObject({ pricing: { name: "foot" }, distance: 934 });
  });

  it("takes the foot tariff when the walk fits its band and is the shortest", async () => {
    const picked = await pickDeliveryPricing([foot, car], routes({ 5000: 1500, 5001: 700 }).route);
    expect(picked).toMatchObject({ pricing: { name: "foot" }, distance: 800 });
  });

  it("takes the car tariff past its minimum when the walk is too long", async () => {
    const picked = await pickDeliveryPricing([foot, car], routes({ 5000: 4100, 5001: 4300 }).route);
    expect(picked).toMatchObject({ pricing: { name: "car" }, distance: 4200 });
  });

  it("asks each profile once however many tariffs use it", async () => {
    const r = routes({ 5000: 4100, 5001: 4300 });
    await pickDeliveryPricing([foot, { ...foot, name: "foot2" }, car, { ...car, name: "car2" }], r.route);
    expect(r.asked.sort()).toEqual([5000, 5001]);
  });

  it("skips a foot tariff without a band to cap it, and answers null for no tariffs", async () => {
    const picked = await pickDeliveryPricing([{ ...foot, rules: [] }, car], routes({ 5000: 4100, 5001: 100 }).route);
    expect(picked?.pricing.name).toBe("car");
    expect(await pickDeliveryPricing([], routes({ 5000: 1, 5001: 1 }).route)).toBeNull();
  });
});

describe("priceByRules", () => {
  it("adds the bands, then the whole km and the part of one", () => {
    // 6.1796 km on 10 000 for 3 km and 2000 a km: 10 000 + 3 x 2000 + 500 (orderly's quote for chopar 961124).
    expect(priceByRules([{ from: 0, to: 3, price: 10000 }], 2000, 6.1796)).toBe(16500);
    expect(priceByRules([{ from: 0, to: 3, price: 10000 }], 2000, 0.934)).toBe(10000);
    expect(priceByRules([{ from: "0", to: "1", price: "0" }], 0, 0.934)).toBe(0);
  });

  it("prices the whole distance by the km without bands", () => {
    expect(priceByRules(null, 2000, 2.6)).toBe(4000 + 1500);
  });
});

describe("customerDeliveryPrice", () => {
  it("takes the price the order's system sent, a zero included, and calculates only without one", () => {
    expect(customerDeliveryPrice(0, 10000)).toBe(0);
    expect(customerDeliveryPrice(12000, 10000)).toBe(12000);
    expect(customerDeliveryPrice(undefined, 10000)).toBe(10000);
    expect(customerDeliveryPrice(-1, 10000)).toBe(10000);
    expect(customerDeliveryPrice(Number.NaN, 10000)).toBe(10000);
  });
});
