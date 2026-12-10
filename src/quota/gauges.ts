import {
  formatPercent,
  formatResetTime,
  formatShortDateTime,
  QuotaLevel,
  quotaLevel,
  remainingPercent,
} from "./format";
import { belongsToProvider, LimitPins, pinKey, pinnedWindow } from "./pins";
import { isStale, ProviderState } from "./refresh";
import { availableResets, expiringSoon, RESET_EXPIRY_WARNING_MS } from "./resets";
import { compactFailure, compactProviderName, compactWindowLabel, readingWarnings } from "./summary";
import { ProviderId, QuotaProvider, QuotaSnapshot, QuotaWindow } from "./types";

/** One ring in the widget. Without `remaining` there is no reading and the subtitle says why. */
export interface LimitGauge {
  id: string;
  provider: ProviderId;
  title: string;
  subtitle: string;
  /** Share of the limit that is left, 0–1. For an expiring reset, the share of the warning period left. */
  remaining?: number;
  value?: string;
  level?: QuotaLevel;
  isStale: boolean;
  tooltip?: string;
}

interface RankedGauge {
  gauge: LimitGauge;
  rank: number;
}

/** Narrow cards show only the first gauges, so the order matters as much as the selection. */
const RANK = { preferred: 0, critical: 1, normal: 2, noReading: 3, resets: 4 };

/**
 * Gauges for the widget, most important first. With pins for the enabled profiles: every pinned limit, plus
 * account-wide limits that are nearly used up, as in Quick Check. Without pins: every account-wide limit.
 * Saved limit resets always come last, even when one is about to expire: Raycast has no page breaks, so this is
 * what gives them their own page when the limits fill the pages before it.
 * Times are absolute because Raycast keeps showing the saved card between refreshes.
 */
export function limitGauges(
  entries: readonly { provider: QuotaProvider; state: ProviderState | undefined }[],
  settings: LimitPins,
  now: number,
): LimitGauge[] {
  const active = settings.pins.filter((pin) => entries.some(({ provider }) => belongsToProvider(pin, provider)));
  const preferred = active.find((pin) => pinKey(pin) === settings.preferred) ?? active[0];

  const gauges = entries.flatMap(({ provider, state }): RankedGauge[] => {
    const snapshot = state?.snapshot;
    const name = compactProviderName(provider.id);
    const preferredPin = preferred && belongsToProvider(preferred, provider) ? preferred : undefined;
    const status = (subtitle: string): RankedGauge => ({
      gauge: { id: provider.key, provider: provider.id, title: name, subtitle, isStale: false },
      rank: preferredPin ? RANK.preferred : RANK.noReading,
    });
    if (!snapshot) {
      return [status(missingReading(state, now))];
    }

    const resets = resetsGauge(provider, name, snapshot, state, now);
    const resolve = (pin: (typeof active)[number]): QuotaWindow =>
      pinnedWindow(pin, snapshot) ?? {
        id: pin.windowId,
        label: pin.label,
        scope: pin.scope,
        durationMinutes: pin.durationMinutes,
      };
    const accountWide = snapshot.windows.filter((window) => !window.scope);
    const windows =
      active.length > 0
        ? [
            ...active.filter((pin) => belongsToProvider(pin, provider)).map(resolve),
            ...accountWide.filter((window) => isCritical(window)),
          ]
        : accountWide;
    if (windows.length === 0) {
      // A provider without pins stays out of the way while healthy, unless its reading has a problem to report.
      return active.length > 0 && snapshot.usageAllowed !== false && accountWide.length > 0
        ? resets
        : [status(snapshot.usageAllowed === false ? "usage blocked" : "no quota data"), ...resets];
    }

    const preferredId = preferredPin && resolve(preferredPin).id;
    const unique = [...new Map(windows.map((window) => [window.id, window])).values()];
    return [
      ...unique.map((window) => ({
        gauge: windowGauge(provider, name, snapshot, window, state, now),
        rank: window.id === preferredId ? RANK.preferred : isCritical(window) ? RANK.critical : RANK.normal,
      })),
      ...resets,
    ];
  });

  // Sorting is stable, so limits keep their reported or pinned order within a rank.
  return gauges.sort((a, b) => a.rank - b.rank).map(({ gauge }) => gauge);
}

function windowGauge(
  provider: QuotaProvider,
  name: string,
  snapshot: QuotaSnapshot,
  window: QuotaWindow,
  state: ProviderState,
  now: number,
): LimitGauge {
  const label = compactWindowLabel(window);
  const base = {
    id: `${provider.key}:${window.id}`,
    provider: provider.id,
    title: [name, window.scope, window.label].filter(Boolean).join(" · "),
    // A reading being replaced isn't faded; it fades if the refresh fails or runs out of time.
    isStale: !state.loading && isStale(snapshot, now),
  };
  const warnings = readingWarnings(state, now);
  const checked = `Checked ${formatShortDateTime(snapshot.checkedAt, now)}`;
  if (window.usedPercent === undefined) {
    return { ...base, subtitle: `${label} unavailable`, tooltip: [checked, ...warnings].join(" · ") };
  }
  const remaining = remainingPercent(window.usedPercent);
  const passed = window.resetsAt !== undefined && window.resetsAt <= now;
  const reset =
    window.resetsAt === undefined
      ? undefined
      : passed
        ? "reset passed"
        : `${remaining === 0 ? "back " : ""}${formatResetTime(window.resetsAt, now)}`;
  return {
    ...base,
    subtitle: [label, reset].filter(Boolean).join(" · "),
    remaining: remaining / 100,
    value: formatPercent(remaining),
    level: snapshot.usageAllowed === false ? "exhausted" : quotaLevel(window.usedPercent),
    tooltip: [
      `${formatPercent(remaining)} left`,
      window.resetsAt !== undefined && !passed ? `Resets ${formatShortDateTime(window.resetsAt, now)}` : undefined,
      checked,
      ...warnings,
    ]
      .filter(Boolean)
      .join(" · "),
  };
}

/** Saved resets have a count but no quota, so they never carry a percentage. Empty when none are available. */
function resetsGauge(
  provider: QuotaProvider,
  name: string,
  snapshot: QuotaSnapshot,
  state: ProviderState,
  now: number,
): RankedGauge[] {
  const { count, items } = availableResets(snapshot.resets, now);
  if (count === 0) return [];
  const expiresAt = items[0]?.expiresAt;
  const soon = expiringSoon(snapshot.resets, now);
  return [
    {
      gauge: {
        id: `${provider.key}:resets`,
        provider: provider.id,
        title: `${name} · Saved limit resets`,
        subtitle: expiresAt === undefined ? "saved" : `expires ${formatResetTime(expiresAt, now)}`,
        value: count === 1 ? "1 reset" : `${count} resets`,
        // Only an expiring reset gets a ring, as a warning that drains until the deadline.
        remaining: soon === undefined ? undefined : (soon - now) / RESET_EXPIRY_WARNING_MS,
        level: soon === undefined ? undefined : "critical",
        isStale: !state.loading && isStale(snapshot, now),
        tooltip: [
          expiresAt === undefined
            ? undefined
            : `${count === 1 ? "Expires" : "Next expires"} ${formatShortDateTime(expiresAt, now)}`,
          `Redeem through ${name}`,
          `Checked ${formatShortDateTime(snapshot.checkedAt, now)}`,
          ...readingWarnings(state, now),
        ]
          .filter(Boolean)
          .join(" · "),
      },
      rank: RANK.resets,
    },
  ];
}

function missingReading(state: ProviderState | undefined, now: number): string {
  if (state?.loading) return "checking…";
  if (state?.error) return compactFailure(state.error.kind);
  if (state?.retryAfter !== undefined && state.retryAfter > now) return compactFailure("rate-limited");
  // An attempt that left neither a reading nor an error was stopped at the widget's deadline.
  return state?.lastAttemptAt !== undefined ? compactFailure("timeout") : "no reading yet";
}

function isCritical(window: QuotaWindow): boolean {
  return window.usedPercent !== undefined && window.usedPercent > 90;
}
