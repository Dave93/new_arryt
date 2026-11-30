import { describe, expect, it } from "bun:test";
import { activeDeliveryPricings, customerDeliveryPrice, pickDeliveryPricing, priceByRules, type RoutePort } from "./delivery-price";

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
    const picked = await pickDeliveryPricing([foot, car], r.route, "quote");
    expect(picked).toMatchObject({ pricing: { name: "foot" }, distance: 934 });
  });

  it("by the create's rule takes that car tariff whatever its minimum, as the create always did", async () => {
    const picked = await pickDeliveryPricing([foot, car], routes({ 5000: 834, 5001: 1050 }).route, "create");
    expect(picked).toMatchObject({ pricing: { name: "car" }, distance: 934 });
  });

  it("by the create's rule answers null when nothing fits, where the quote falls back to the first tariff", async () => {
    const r = routes({ 5000: 1, 5001: 1050 });
    expect(await pickDeliveryPricing([foot], r.route, "create")).toBeNull();
    expect((await pickDeliveryPricing([foot], r.route, "quote"))?.pricing.name).toBe("foot");
  });

  it("takes the foot tariff when the walk fits its band and is the shortest", async () => {
    const picked = await pickDeliveryPricing([foot, car], routes({ 5000: 1500, 5001: 700 }).route, "quote");
    expect(picked).toMatchObject({ pricing: { name: "foot" }, distance: 800 });
  });

  it("takes the car tariff past its minimum when the walk is too long", async () => {
    const picked = await pickDeliveryPricing([foot, car], routes({ 5000: 4100, 5001: 4300 }).route, "quote");
    expect(picked).toMatchObject({ pricing: { name: "car" }, distance: 4200 });
  });

  it("asks each profile once however many tariffs use it", async () => {
    const r = routes({ 5000: 4100, 5001: 4300 });
    await pickDeliveryPricing([foot, { ...foot, name: "foot2" }, car, { ...car, name: "car2" }], r.route, "quote");
    expect(r.asked.sort()).toEqual([5000, 5001]);
  });

  it("skips a foot tariff without a band to cap it, and answers null for no tariffs", async () => {
    const picked = await pickDeliveryPricing([{ ...foot, rules: [] }, car], routes({ 5000: 4100, 5001: 100 }).route, "quote");
    expect(picked?.pricing.name).toBe("car");
    expect(await pickDeliveryPricing([], routes({ 5000: 1, 5001: 1 }).route, "quote")).toBeNull();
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
  it("takes the price the order's system sent, a zero included, and calculates only without one", async () => {
    let asked = 0;
    const calc = async () => { asked++; return 10000; };
    expect(await customerDeliveryPrice(0, calc)).toBe(0);
    expect(await customerDeliveryPrice(12000, calc)).toBe(12000);
    expect(asked).toBe(0);
    expect(await customerDeliveryPrice(undefined, calc)).toBe(10000);
    expect(await customerDeliveryPrice(-1, calc)).toBe(10000);
    expect(await customerDeliveryPrice(Number.NaN, calc)).toBe(10000);
    expect(asked).toBe(3);
  });
});

describe("activeDeliveryPricings", () => {
  const base = {
    days: ["1", "2", "3", "4", "5", "6", "7"], start_time: "10:00:00", end_time: "22:00:00", active: true, min_price: 0,
    terminal_id: null as string | null, source_type: null as string | null, default: false, price_per_km: 2000,
  };
  const monday = (h: number, m = 0) => new Date(2026, 10, 30, h, m);

  it("keeps a tariff strictly inside its hours, and wraps one past midnight", () => {
    const day = { ...base, name: "day" };
    const night = { ...base, name: "night", start_time: "20:04:10", end_time: "04:01:00" };
    const at = (h: number) => activeDeliveryPricings([day, night], { terminalId: "t", orderPrice: 100000, now: monday(h) }).map((d) => d.name);
    expect(at(9)).toEqual([]);
    expect(at(12)).toEqual(["day"]);
    expect(at(21)).toEqual(["day", "night"]);
    expect(at(2)).toEqual(["night"]);
  });

  it("gates min_price on the order's price, and keeps another branch's tariff out", () => {
    const big = { ...base, name: "big", min_price: 200000 };
    const other = { ...base, name: "other", terminal_id: "t2" };
    const names = (price: number) => activeDeliveryPricings([big, other], { terminalId: "t", orderPrice: price, now: monday(12) }).map((d) => d.name);
    expect(names(127000)).toEqual([]);
    expect(names(250000)).toEqual(["big"]);
  });

  it("drops a tariff whose channel list does not name the order's, and none when the order names no channel", () => {
    const web = { ...base, name: "web", source_type: "bot,web,mobile_web,app" };
    const at = (sourceType?: string) => activeDeliveryPricings([web], { terminalId: "t", orderPrice: 1, sourceType, now: monday(12) }).length;
    expect([at("web"), at("miniapp"), at(undefined)]).toEqual([1, 0, 1]);
  });

  it("puts the branch's own tariffs first, then by min_price down, price_per_km up, non-default first", () => {
    const list = [
      { ...base, name: "global", price_per_km: 0 },
      { ...base, name: "own-default", terminal_id: "t", default: true },
      { ...base, name: "own", terminal_id: "t" },
      { ...base, name: "global-big", min_price: 100 },
    ];
    expect(activeDeliveryPricings(list, { terminalId: "t", orderPrice: 1000, now: monday(12) }).map((d) => d.name))
      .toEqual(["own", "own-default", "global-big", "global"]);
  });
});
