# Battery Run-out Estimate

## Goal

Show on the Battery device how long the battery will last at the current drain, as a countdown
and as the estimated date/time it runs out, and make both usable in flows.

## Decisions (agreed with the user)

- "Run out" means reaching the inverter's **battery reserve %**: in normal use it stops
  discharging there.
- Rate: **rolling average** of battery power over a configurable window (the only method chosen,
  so the setting is the window length).
- While charging or idle (instantaneous discharge power <= 0), all values are **null** ("no value").
- Countdown in **both** hours (display, Insights) and minutes (flows).

## Capabilities (battery driver)

| id | type | notes |
|---|---|---|
| `battery_runtime_hours` | number, h, 1 decimal, insights | |
| `battery_runtime_minutes` | number, min, 0 decimals | used by flow cards |
| `battery_empty_at` | string | `Wed 18:42`; `Mon 30 Nov 02:10` when 6+ days away; Homey timezone and language |

Added to already-paired devices on init.

## Calculation (`lib/runtime.ts`, pure)

- `PowerAverage(windowMs)`: keeps `(t, watts)` samples, drops ones older than the window, mean of
  the rest. Watts are signed, discharge positive (library convention), so charging samples pull
  the average down.
- `capacityKwh(snapshot)`: HV stacks (`battery.stacks` non-empty) → Σ `nominalCapacityAh × voltage`
  / 1000; otherwise `identity.batteryCapacityAh × 51.2 V` / 1000 (186 Ah → 9.52 kWh). 0 → unknown.
  Overridden by the `capacity_kwh` setting when > 0.
- `estimateRuntime({ soc, reserve, capacityKwh, currentW, averageW, now })` → `null` when
  `currentW <= 0`, `averageW <= 0` or capacity unknown; else
  `energyWh = capacity × 1000 × max(0, soc − reserve) / 100`,
  `minutes = round(energyWh / averageW × 60)`, `emptyAt = now + minutes`.
- Reserve: `snapshot.settings.batteryReserve`; 0 if the model doesn't report it.
- `formatEmptyAt(date, now, timeZone, locale)`.

## Settings (battery driver, new)

- `runtime_window` — averaging window, minutes, default 15, 1–120. Changing it resets the samples.
- `capacity_kwh` — capacity override, kWh, default 0 = auto.
- `label_capacity` — read-only, the detected capacity.

## Flow cards

Battery runtime joins `METRICS` in `lib/threshold.ts` as `battery_runtime_minutes` (arg `minutes`,
with condition), so it gets `_rose_above`, `_dropped_below` and `_above` with the existing
crossing semantics. Card filter `driver_id=battery`. Trigger tokens: `value` (minutes), `hours`,
`empty_at`.

`ThresholdTracker.update` accepts `null`, which forgets the last value: the first estimate after
discharging resumes is not a crossing. Existing metrics never pass null, so they are unchanged.

## Plan

1. `lib/runtime.ts` + `test/runtime.test.ts` (TDD).
2. Threshold tracker null reset + test; add metric.
3. Capability JSON (3), flow card JSON (3), battery driver settings, locales en/nl/af.
4. Battery device: sample history, estimate on each snapshot, settings handling, trigger tokens.
5. `npm test`, `npm run build`, `npm run lint`, `homey app validate --level publish`.
6. `/code-review`, fix findings, `homey app install` for a human check.
