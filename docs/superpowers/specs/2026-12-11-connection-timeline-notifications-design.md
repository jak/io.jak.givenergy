# Timeline notifications for inverter connection lost/restored

Part of PR #42 (connection lost/restored flow triggers).

## Intent

When the connection to an inverter drops or comes back, post it to the Homey timeline too, so
users see outages without building a flow. Someone who finds it noisy can turn it off per inverter.

## Goals

- A timeline notification when the connection is lost, and another when it is restored.
- These fire at the same moments as the `inverter_connection_lost` / `inverter_connection_restored`
  cards: once per outage, and only when an established connection drops.
- A per-inverter device setting to turn them off. It is on by default.

## Non-goals

- No app-wide switch, and no change to the Schedules settings page.
- No minimum outage length or debounce. The notifications match the cards exactly.
- No notification when the inverter can't be reached at startup (the cards don't fire then either).

## Approaches

- **Device setting (picked by user):** a checkbox in a new "Notifications" group in the inverter's
  device settings, shown under Advanced settings. It works per inverter and needs no new UI.
- App settings page: one switch for the whole app. Rejected because the page is entirely the
  Schedules UI and would need a general section and a settings route.

## Design

- `drivers/solar-inverter/driver.compose.json`: a new settings group "Notifications" with a checkbox
  `connection_notifications`, default `true`, labelled and hinted in en/nl/af.
- `drivers/solar-inverter/device.ts`: in the existing lost/reconnected handlers, inside the
  "first of an outage" / "downtime !== null" branches, when `getSetting('connection_notifications')
  !== false` (so devices paired before this change get notifications), call
  `homey.notifications.createNotification({ excerpt })`. Errors are logged, never thrown.
- Message text lives in `locales/*.json` under `notifications`, using `__name__` for the device name,
  `__reason__` and `__downtime__`:
  - lost: "**__name__** lost its connection to the inverter (__reason__). The app keeps trying to reconnect."
  - restored: "**__name__** reconnected to the inverter after __downtime__ min."
- README: mention the timeline notifications and the setting.
- Tests: the notification decision is just "the card fired and the setting isn't off". If it can be
  pulled into a pure helper cheaply, test that; otherwise verify on a real Homey alongside the cards.

## Left to the builder

- Exact nl/af wording.
