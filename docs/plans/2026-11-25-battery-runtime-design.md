# Battery Time Estimates

## Goal

Show on the Battery device how long the battery will last at the recent drain, and how long
until it is full at the recent charge rate, each as a countdown and as the estimated day/time,
usable in flows.

## Decisions (agreed with the user)

- "Run out" means reaching the inverter's **battery reserve %**: in normal use it stops
  discharging there. "Charged" means **100%** (not a Buy slot's target).
- Rate: **rolling average** of battery power over a configurable window (the only method chosen,
  so the setting is the window length). Default **60 min**: on a day of Insights battery power,
  60 vs 15 min cut p90 5-minute estimate swings from 28% to 9% for ~2 points of median accuracy.
- Values are **null** ("no value") when not applicable: time remaining while not discharging,
  time until charged while not charging.
- Countdowns in **hours** only (a minutes capability was tried and dropped as less useful).

## Capabilities (battery driver)

| id | type | notes |
|---|---|---|
| `battery_runtime_hours` | number, h, 1 decimal, insights | time to reserve |
| `battery_empty_at` | string | `Wed 18:42`; `Wed 2 Dec 02:10` when 6+ days away; Homey timezone and language |
| `battery_charge_hours` | number, h, 1 decimal, insights | time to 100% |
| `battery_full_at` | string | as `battery_empty_at` |

Added to already-paired devices on init; the pre-release `battery_runtime_minutes` is removed.

## Calculation (`lib/runtime.ts`, pure)

- `PowerAverage(windowMs)`: keeps `(t, watts)` samples, drops ones older than the window.
  `average('discharge' | 'charge')` is the mean rate of the samples in that direction only, so a
  recent charge doesn't drag the discharge rate towards 0 W (inflating the estimate), or vice versa.
- `capacityKwh(snapshot)`: nominal LFP voltage, 3.2 V per cell (not live voltage, so it is stable
  between polls). HV stacks (`battery.stacks` non-empty) → Σ `nominalCapacityAh × cellVoltageCount
  × 3.2` / 1000; otherwise `identity.batteryCapacityAh × 16 × 3.2` / 1000 (186 Ah → 9.52 kWh).
  0 → unknown. Overridden by the `capacity_kwh` setting when > 0.
- `timeToEmpty`: null unless discharging now with an average discharge and a capacity;
  `capacity × max(0, soc − reserve)% ÷ average`. Reserve from `snapshot.settings.batteryReserve`,
  0 if not reported.
- `timeToFull`: null unless charging now with an average charge and a capacity;
  `capacity × (100 − soc)% ÷ average`. Linear, so slightly early: charging tapers near full.
- Both return `{ hours (1 decimal), at (to the minute) }`; `formatAt(date, now, timeZone, locale)`.

## Settings (battery driver)

- `runtime_window` — averaging window, minutes, default 60, 1–120. Changing it keeps the samples.
- `capacity_kwh` — capacity override, kWh, default 0 = auto.
- `label_capacity` — read-only, the detected capacity.

Settings missing on devices paired before they existed fall back to their defaults.

## Flow cards

`battery_runtime_hours` and `battery_charge_hours` are in `METRICS` (`lib/threshold.ts`, arg
`hours`, step 0.1, with condition), so each gets `_rose_above`, `_dropped_below` and `_above` with
the existing crossing semantics. Card filter `driver_id=battery`. Trigger tokens: `value` (hours)
and `empty_at` / `full_at`. Conditions are false with no estimate.

`ThresholdTracker.update` accepts `null` and skips it like a bad reading, so a crossing across a
short gap (e.g. one idle poll between 0.7 and 0.4 h) still fires. After 15 minutes of null the
battery's tracker forgets the last value (`forgetAfterMs`), so a new charge or discharge session
starts fresh instead of being compared with the end of the last one. Condition hints warn that
"isn't above" is true with no estimate.

## Verification

Unit tests for `lib/runtime.ts` and the tracker; `npm test`, `npm run build`, `npm run lint`,
`homey app validate --level publish`; code review; `homey app install` for a human check.
