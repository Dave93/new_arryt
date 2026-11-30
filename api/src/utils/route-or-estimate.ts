import { distanceMeters } from "../services/daily_garant/calculate";

/**
 * Маршрут от филиала до клиента через OSRM (5000 — авто, 5001 — пешком).
 * Если сервис маршрутов недоступен или не ответил за 3 с, оцениваем по
 * прямой ×1,3 и средней скорости — иначе заказ не создавался вовсе
 * (так было 12 и 16 октября 2026, когда OSRM падал).
 */
export async function routeOrEstimate(
  port: 5000 | 5001,
  from: { latitude: number; longitude: number },
  to: { latitude: number; longitude: number },
): Promise<{ distance: number; duration: number; estimated: boolean }> {
  try {
    const res = await fetch(
      `http://127.0.0.1:${port}/route/v1/driving/${from.longitude},${from.latitude};${to.longitude},${to.latitude}?steps=true&overview=false`,
      { signal: AbortSignal.timeout(3000) },
    );
    const data = await res.json();
    const route = data?.routes?.[0];
    if (route && Number.isFinite(route.distance)) {
      return { distance: route.distance, duration: route.duration, estimated: false };
    }
    throw new Error(`OSRM: нет маршрута (${data?.code ?? res.status})`);
  } catch (e) {
    const distance = distanceMeters(from, to) * ROAD_FACTOR;
    const speed = port === 5001 ? FOOT_SPEED_MS : CAR_SPEED_MS;
    console.warn(`OSRM ${port} недоступен, расстояние оценено по прямой: ${Math.round(distance)} м`, e);
    return { distance, duration: distance / speed, estimated: true };
  }
}
/** Дорога длиннее прямой примерно на треть. */
const ROAD_FACTOR = 1.3;
/** Средняя скорость по городу, м/с: авто ~25 км/ч, пешком ~5 км/ч. */
const CAR_SPEED_MS = 25 / 3.6;
const FOOT_SPEED_MS = 5 / 3.6;
