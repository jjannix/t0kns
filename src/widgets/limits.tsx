import {
  Action,
  ActionPanel,
  getPreferenceValues,
  Icon,
  Keyboard,
  launchCommand,
  LaunchType,
  openExtensionPreferences,
  Widget,
} from "@raycast/api";
import { useState } from "react";
import { PROVIDER_ICONS } from "../components/provider-state";
import { LEVEL_COLORS } from "../components/quota-detail";
import { useNow } from "../hooks/use-quota";
import { useWidgetQuota } from "../hooks/use-widget-quota";
import { buildProviders } from "../providers";
import { limitGauges } from "../quota/gauges";

export default function Limits() {
  // Raycast restarts widgets when preferences change, so providers are built once per run.
  const [providers] = useState(() => buildProviders(getPreferenceValues<Preferences.Widgets.Limits>()));
  const { states, pins, isLoading, refresh } = useWidgetQuota(providers);
  const now = useNow();
  const gauges = limitGauges(
    providers.map((provider) => ({ provider, state: states[provider.key] })),
    pins,
    now,
  );
  const preferences = (
    <Action title="Open Extension Preferences" icon={Icon.Gear} onAction={openExtensionPreferences} />
  );

  return (
    <Widget.Gauges
      isLoading={isLoading}
      actions={
        <ActionPanel>
          {providers.length > 0 ? (
            <>
              <Action
                title="Check AI Limits"
                icon={Icon.Gauge}
                onAction={() => launchCommand({ name: "check-ai-limits", type: LaunchType.UserInitiated })}
              />
              <Action
                title="Refresh Limits"
                icon={Icon.ArrowClockwise}
                shortcut={Keyboard.Shortcut.Common.Refresh}
                onAction={refresh}
              />
            </>
          ) : null}
          {preferences}
        </ActionPanel>
      }
    >
      <Widget.EmptyState
        title={providers.length > 0 ? "No limits to show" : "No providers enabled"}
        subtitle={providers.length > 0 ? undefined : "Turn on Codex or Claude Code in the preferences"}
      />
      {gauges.map((gauge) => (
        <Widget.Gauges.Item
          key={gauge.id}
          id={gauge.id}
          title={gauge.title}
          subtitle={gauge.subtitle}
          // A used-up limit has no arc left to color, so its logo carries the warning instead.
          icon={
            gauge.level === "exhausted"
              ? { source: PROVIDER_ICONS[gauge.provider], tintColor: LEVEL_COLORS.exhausted }
              : PROVIDER_ICONS[gauge.provider]
          }
          fraction={gauge.remaining}
          value={gauge.value}
          color={gauge.level && LEVEL_COLORS[gauge.level]}
          isStale={gauge.isStale}
          tooltip={gauge.tooltip}
        />
      ))}
    </Widget.Gauges>
  );
}
