import http from "k6/http";
import { check, fail } from "k6";
import execution from "k6/execution";
import { Counter, Rate, Trend } from "k6/metrics";

const expectedBase = "http://tp-team6-1136688930.ap-northeast-1.elb.amazonaws.com";
const base = __ENV.BASE_URL;
const runId = __ENV.RUN_ID;
const hotelCode = __ENV.HOTEL_CODE;
const checkIn = __ENV.CHECK_IN;
const checkOut = __ENV.CHECK_OUT;
const judgeHotels = ["TP-SHINJUKU", "TP-NAMBA", "TP-NAHA"];
const firstJudgeNight = "2027-03-22";
const oneDay = 86_400_000;
const todayJst = new Date(Date.now() + 9 * 3_600_000).toISOString().slice(0, 10);

function parseDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return NaN;
  }
  const ms = Date.parse(value + "T00:00:00Z");
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === value ? ms : NaN;
}

if (base !== expectedBase || __ENV.ALLOW_WRITE !== "1") {
  throw new Error("The verified team6 ALB and ALLOW_WRITE=1 are required");
}
if (!/^\d{8}-\d{6}-[a-f0-9]{8}$/.test(runId) || !hotelCode || !__ENV.SUMMARY_PATH) {
  throw new Error("A valid run ID, hotel code, and summary path are required");
}
// 採点用の施設・宿泊日は除き、照会後に取り消せるよう翌日以降の1泊にする。
if (judgeHotels.includes(hotelCode) || checkIn <= todayJst ||
    checkOut > firstJudgeNight || parseDate(checkOut) - parseDate(checkIn) !== oneDay) {
  throw new Error("Select one future night outside the scoring hotels and dates");
}

const email = "k6-smoke+" + runId + "@example.com";
const idempotencyKey = "team6-smoke-" + runId;
const scenarioDuration = new Trend("booking_scenario_duration", true);
const scenarioSuccess = new Rate("booking_scenario_success");
const confirmedBookings = new Counter("confirmed_bookings");
const bookedAmount = new Counter("booked_amount");

export const options = {
  dns: { policy: "onlyIPv4" },
  scenarios: {
    booking_smoke: {
      executor: "shared-iterations",
      vus: 1,
      iterations: 1,
      maxDuration: "90s",
      gracefulStop: "0s",
    },
  },
  thresholds: {
    checks: ["rate==1"],
    iterations: ["count==1"],
    http_reqs: ["count==4"],
    booking_scenario_success: ["rate==1"],
    confirmed_bookings: ["count==1"],
  },
};

function params(step, headers = {}) {
  return {
    timeout: "15s",
    redirects: 0,
    headers,
    tags: { team: "team6", step },
  };
}

function requireStatus(response, expected, step) {
  console.log(JSON.stringify({
    event: "http_step",
    step,
    status: response.status,
    durationMs: response.status === 0 ? null : response.timings.duration,
    errorCode: response.error_code || undefined,
  }));
  if (!check(response, { [step + ": expected HTTP status"]: (r) => r.status === expected })) {
    fail(step + " failed: HTTP " + response.status);
  }
  return response.json();
}

export default function () {
  // CLI で k6 の実行設定を上書きされても、予約 POST は1回だけにする。
  if (execution.scenario.name !== "booking_smoke" || execution.scenario.iterationInTest !== 0) {
    fail("Only the first booking_smoke iteration may run");
  }

  const started = Date.now();
  let verified = false;
  try {
    const hotels = requireStatus(http.get(base + "/api/hotels", params("hotels")), 200, "hotels").hotels;
    if (!Array.isArray(hotels) || !hotels.some((hotel) => hotel.code === hotelCode)) {
      fail("Specified test hotel was not found");
    }

    const query = "/api/availability?hotel=" + encodeURIComponent(hotelCode) +
      "&checkIn=" + checkIn + "&checkOut=" + checkOut + "&guests=2";
    const availability = requireStatus(
      http.get(base + query, params("availability")), 200, "availability",
    );
    if (availability.hotel?.code !== hotelCode || !Array.isArray(availability.rooms)) {
      fail("Availability response did not match the requested hotel");
    }
    const room = availability.rooms.find((r) =>
      Number.isInteger(r.roomTypeId) && r.roomTypeId > 0 && r.available > 0 && r.capacity >= 2);
    if (!room) {
      fail("No available room for two guests");
    }

    const payload = {
      roomTypeId: room.roomTypeId,
      checkIn,
      checkOut,
      guests: 2,
      name: "K6 Smoke Test",
      email,
      phone: "090-0000-0000",
    };
    console.log(JSON.stringify({
      event: "booking_attempt", runId, idempotencyKey, hotelCode, roomTypeId: room.roomTypeId, checkIn, checkOut,
    }));
    // 作成結果が不明な場合に予約を増やさないため、POST は再送しない。
    const booking = requireStatus(http.post(base + "/api/reservations", JSON.stringify(payload), params("booking", {
      "Content-Type": "application/json",
      "Idempotency-Key": idempotencyKey,
    })), 201, "booking").reservation;
    if (!booking || !/^[A-HJ-NP-Z2-9]{10}$/.test(booking.code)) {
      fail("A valid reservation code was not returned");
    }
    console.log(JSON.stringify({
      event: "booking_created", runId, reservationCode: booking.code, totalAmount: booking.totalAmount,
    }));

    const found = requireStatus(http.post(base + "/api/reservations/lookup", JSON.stringify({
      code: booking.code, email,
    }), params("lookup", { "Content-Type": "application/json" })), 200, "lookup").reservation;
    if (!check(found, {
      "reservation code matches": (r) => r?.code === booking.code,
      "reservation hotel matches": (r) => r?.hotelCode === hotelCode && booking.hotelCode === hotelCode,
      "reservation stay matches": (r) => r?.checkIn === checkIn && r?.checkOut === checkOut,
      "reservation is confirmed": (r) => r?.status === "confirmed",
      "reservation amount matches": (r) =>
        Number.isInteger(booking.totalAmount) && booking.totalAmount >= 0 && r?.totalAmount === booking.totalAmount,
    })) {
      fail("Reservation verification failed");
    }

    verified = true;
    bookedAmount.add(booking.totalAmount);
    console.log(JSON.stringify({
      event: "scenario_completed", runId, reservationCode: booking.code, hotelCode, totalAmount: booking.totalAmount,
    }));
  } finally {
    confirmedBookings.add(verified ? 1 : 0);
    scenarioSuccess.add(verified);
    scenarioDuration.add(Date.now() - started);
  }
}

export function handleSummary(data) {
  return { [__ENV.SUMMARY_PATH]: JSON.stringify(data, null, 2) + "\n" };
}
