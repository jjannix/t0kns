import assert from "node:assert/strict";
import { test } from "node:test";
import { SnapshotCache } from "../src/quota/cache";
import { limitGauges } from "../src/quota/gauges";
import { addPin, createLimitPin } from "../src/quota/pins";
import { FRESHNESS_MS, ProviderState, QuotaRefresher } from "../src/quota/refresh";
import { ProviderId, QuotaProvider, QuotaSnapshot, QuotaWindow } from "../src/quota/types";

// Local time, since gauges show local times.
const NOW = new Date(2026, 9, 17, 12).getTime();
const HOUR = 60 * 60_000;

function entry(id: ProviderId, windows: QuotaWindow[], patch: Partial<QuotaSnapshot> = {}) {
  const provider: QuotaProvider = {
    id,
    key: `${id}:default`,
    source: `${id}-test`,
    profile: "default",
    probe: () => new Promise(() => undefined),
  };
  const snapshot: QuotaSnapshot = {
    provider: id,
    source: provider.source,
    profile: provider.profile,
    checkedAt: NOW,
    windows,
    ...patch,
  };
  const state: ProviderState = { snapshot, loading: false };
  return { provider, state, snapshot };
}

const fiveHour = (usedPercent?: number): QuotaWindow => ({
  id: "primary",
  label: "5-hour limit",
  durationMinutes: 300,
  usedPercent,
  resetsAt: NOW + 2 * HOUR,
});
const weekly = (usedPercent?: number): QuotaWindow => ({
  id: "secondary",
  label: "Weekly limit",
  durationMinutes: 10080,
  usedPercent,
  resetsAt: NOW + 72 * HOUR,
});
const opus = (usedPercent?: number): QuotaWindow => ({
  ...weekly(usedPercent),
  id: "opus",
  scope: "Opus",
});

test("without pins, every account-wide limit shows what's left and when it resets", () => {
  const gauges = limitGauges([entry("codex", [fiveHour(20), weekly(80), opus(99)])], { pins: [] }, NOW);
  assert.deepEqual(
    gauges.map(({ value, subtitle, remaining, level }) => ({ value, subtitle, remaining, level })),
    [
      { value: "80%", subtitle: "5h · 14:00", remaining: 0.8, level: "ok" },
      { value: "20%", subtitle: "wk · Tue 12:00", remaining: 0.2, level: "low" },
    ],
  );
});

test("the preferred pin leads, then critical account-wide limits, then other pins", () => {
  const codex = entry("codex", [fiveHour(20), weekly(95)]);
  const claude = entry("claude", [fiveHour(10), weekly(15), opus(50)]);
  let pins = addPin({ pins: [] }, createLimitPin(codex.provider, codex.snapshot.windows[0]));
  pins = addPin(pins, createLimitPin(claude.provider, claude.snapshot.windows[2]), true);
  assert.deepEqual(
    limitGauges([codex, claude], pins, NOW).map((gauge) => gauge.title),
    ["Claude · Opus · Weekly limit", "Codex · Weekly limit", "Codex · 5-hour limit"],
  );
});

test("a critical pinned limit appears once, and a pin no longer reported is unavailable", () => {
  const codex = entry("codex", [weekly(95)]);
  let pins = addPin({ pins: [] }, createLimitPin(codex.provider, codex.snapshot.windows[0]));
  pins = addPin(pins, createLimitPin(codex.provider, fiveHour()));
  const gauges = limitGauges([codex], pins, NOW);
  assert.deepEqual(
    gauges.map(({ subtitle, remaining }) => [subtitle, remaining]),
    [
      ["wk · Tue 12:00", 0.05],
      ["5h unavailable", undefined],
    ],
  );
  assert.equal(new Set(gauges.map((gauge) => gauge.id)).size, gauges.length);
});

test("a provider without a reading says why, and never as a percentage", () => {
  const { provider } = entry("claude", []);
  const status = (state: ProviderState) => {
    const [gauge] = limitGauges([{ provider, state }], { pins: [] }, NOW);
    assert.equal(gauge.remaining, undefined);
    assert.equal(gauge.value, undefined);
    return gauge.subtitle;
  };
  assert.equal(status({ loading: true }), "checking…");
  assert.equal(status({ loading: false, error: { kind: "signed-out", message: "" } }), "signed out");
  assert.equal(status({ loading: false, retryAfter: NOW + 1 }), "rate limited");
  assert.equal(status({ loading: false, lastAttemptAt: NOW - 1 }), "timed out");
  assert.equal(status({ loading: false }), "no reading yet");
});

test("old readings and passed resets fade once the refresh is over, and the tooltip explains them", () => {
  const old = entry("codex", [fiveHour(20)], { checkedAt: NOW - FRESHNESS_MS });
  const show = (state: ProviderState, now = NOW) =>
    limitGauges([{ provider: old.provider, state }], { pins: [] }, now)[0];
  assert.equal(show({ ...old.state, loading: true }).isStale, false);
  const failed = show({ ...old.state, error: { kind: "timeout", message: "" } });
  assert.equal(failed.isStale, true);
  assert.match(failed.tooltip ?? "", /last refresh failed: timed out/);
  const passed = show(old.state, NOW + 3 * HOUR);
  assert.equal(passed.isStale, true);
  assert.equal(passed.subtitle, "5h · reset passed");
});

test("a used-up limit says when it is back, until that time has passed", () => {
  const show = (used: number, now = NOW) => limitGauges([entry("codex", [fiveHour(used)])], { pins: [] }, now)[0];
  assert.equal(show(100).subtitle, "5h · back 14:00");
  assert.equal(show(100).level, "exhausted");
  assert.equal(show(99.5).subtitle, "5h · 14:00");
  assert.equal(show(100, NOW + 3 * HOUR).subtitle, "5h · reset passed");
});

test("saved resets always come last, so they can have their own page", () => {
  const order = (used: number, expiresAt?: number, available = 1) =>
    limitGauges(
      [entry("codex", [fiveHour(used), weekly(20)], { resets: { available, items: [{ expiresAt }] } })],
      { pins: [] },
      NOW,
    ).map(({ value, subtitle }) => `${value} ${subtitle}`);
  const healthy = ["80% 5h · 14:00", "80% wk · Tue 12:00"];
  assert.deepEqual(order(20, NOW + 240 * HOUR), [...healthy, "1 reset expires 27 Oct"]);
  assert.deepEqual(order(20, undefined, 2), [...healthy, "2 resets saved"]);
  assert.deepEqual(order(20, NOW + 24 * HOUR), [...healthy, "1 reset expires Sun 12:00"]);
  assert.deepEqual(order(100, NOW + 240 * HOUR), ["0% 5h · back 14:00", healthy[1], "1 reset expires 27 Oct"]);
  assert.deepEqual(order(20, NOW - 1), healthy);
});

test("an expiring reset warns with a draining ring without leaving its place", () => {
  const show = (hours: number) =>
    limitGauges(
      [entry("codex", [fiveHour(20)], { resets: { available: 2, items: [{ expiresAt: NOW + hours * HOUR }] } })],
      { pins: [] },
      NOW,
    ).map(({ value, remaining, level }) => [value, remaining, level]);
  assert.deepEqual(show(36), [
    ["80%", 0.8, "ok"],
    ["2 resets", 0.5, "critical"],
  ]);
  assert.deepEqual(show(72)[1], ["2 resets", undefined, undefined]);
});

test("blocked usage is red even with quota left", () => {
  const [gauge] = limitGauges([entry("codex", [fiveHour(20)], { usageAllowed: false })], { pins: [] }, NOW);
  assert.equal(gauge.level, "exhausted");
  assert.match(gauge.tooltip ?? "", /usage blocked/);
});

test("a refresh is loading as soon as it is requested, and stopping it completes the widget's card", () => {
  const { provider } = entry("codex", []);
  const cache = new SnapshotCache({ get: () => undefined, set: () => undefined, remove: () => undefined });
  const refresher = new QuotaRefresher([provider], cache);
  void refresher.refreshAll({ force: false });
  assert.equal(refresher.getStates()[provider.key].loading, true);
  refresher.stop();
  assert.equal(refresher.getStates()[provider.key].loading, false);
});
