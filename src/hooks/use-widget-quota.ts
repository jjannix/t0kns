import { LocalStorage, showToast, Toast } from "@raycast/api";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { LIMIT_PINS_KEY, LimitPins, parseLimitPins } from "../quota/pins";
import { FRESHNESS_MS } from "../quota/refresh";
import { QuotaProvider } from "../quota/types";
import { createQuotaRefresher, reportRefreshProblems } from "./use-quota";

/** Raycast fails a widget run or action after 30 seconds; a slow CLI has to be given up, and cleaned up, before that. */
export const WIDGET_DEADLINE_MS = 20_000;

/**
 * Readings for a widget run. Raycast saves the first card rendered with `isLoading` false and may stop the widget
 * right after, so loading lasts until every provider has answered or the deadline has stopped the slow ones.
 * Nothing here may show a toast except `refresh`, which runs from an action.
 */
export function useWidgetQuota(providers: readonly QuotaProvider[]) {
  const [refresher] = useState(() => createQuotaRefresher(providers));
  const states = useSyncExternalStore(refresher.subscribe, refresher.getStates);
  const [pins, setPins] = useState<LimitPins>();
  const [started, setStarted] = useState(false);
  const deadline = useRef<NodeJS.Timeout>(undefined);

  const check = useCallback(
    async (force: boolean) => {
      // Pins may have changed in Check AI Limits since the last check. Without them, all account-wide limits show.
      void LocalStorage.getItem<string>(LIMIT_PINS_KEY)
        .then(parseLimitPins, () => ({ pins: [] }))
        .then(setPins);
      refresher.start();
      deadline.current ??= setTimeout(() => {
        deadline.current = undefined;
        refresher.stop();
      }, WIDGET_DEADLINE_MS);
      const results = await refresher.refreshAll({ force });
      if (!Object.values(refresher.getStates()).some((state) => state.loading)) {
        clearTimeout(deadline.current);
        deadline.current = undefined;
      }
      return results;
    },
    [refresher],
  );

  useEffect(() => {
    // Stale providers are marked as loading synchronously, so `started` can't complete the card too early.
    void check(false);
    setStarted(true);
    // Only matters while the card stays on screen; hidden widgets are refreshed by the manifest's interval.
    const timer = setInterval(() => void check(false), FRESHNESS_MS + WIDGET_DEADLINE_MS);
    return () => {
      clearInterval(timer);
      clearTimeout(deadline.current);
      deadline.current = undefined;
      refresher.stop();
    };
  }, [check, refresher]);

  const refresh = useCallback(async () => {
    const results = await check(true);
    await reportRefreshProblems(results);
    if (results.some(({ outcome }) => outcome.status === "discarded")) {
      await showToast({
        style: Toast.Style.Failure,
        title: "Some limits took too long to refresh",
        message: "Try again.",
      });
    }
  }, [check]);

  return {
    states,
    pins: pins ?? { pins: [] },
    isLoading: !started || pins === undefined || Object.values(states).some((state) => state.loading),
    refresh,
  };
}
