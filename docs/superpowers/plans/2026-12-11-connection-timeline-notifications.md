# Connection Timeline Notifications Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Post a Homey timeline notification when an inverter's connection is lost and when it is restored, with a per-inverter setting to turn them off.

**Architecture:** Reuse the existing once-per-outage branches in the device's `lostHandler`/`reconnectedHandler` (PR #42), which already fire the flow cards; post a notification alongside each card when the device setting allows. Make `onSettings` accept non-inverter settings while disconnected.

**Tech Stack:** TypeScript, Homey Apps SDK v3, node:test.

**Spec:** `docs/superpowers/specs/2026-12-11-connection-timeline-notifications-design.md`

## Global Constraints

- Setting id `connection_notifications`, checkbox, default `true`, in a new device settings group "Notifications", en/nl/af.
- Notify only where the cards fire: once per outage; never on startup unreachability; no debounce.
- A missing setting (devices paired earlier) counts as on: check `!== false`.
- Notification errors are logged with `this.error`, never thrown.
- Copy (en), from `locales/*.json` `notifications.*`:
  - `connectionLost`: `**__name__** lost its connection to the inverter (__reason__). The app keeps trying to reconnect.`
  - `connectionRestored`: `**__name__** reconnected to the inverter after __downtime__ min.`

## Review Focus

1. Toggling `connection_notifications` while the inverter is not connected (`this.inverter` undefined) must save, not fail with "Not connected to inverter". Covered by `touchesInverter` tests in Task 1.
2. Toggling only `connection_notifications` while connected must not write anything to the inverter (`settingWrites` already ignores unknown ids; Task 1 test pins it).
3. Devices paired before this change have no stored value, so notifications must still post.
4. A rejected `createNotification` must not stop the flow card from firing.
5. Two inverters: each device posts its own notifications under its own name.

---

### Task 1: Device setting, and settings changes that don't touch the inverter

**Files:**
- Modify: `drivers/solar-inverter/driver.compose.json` (append a settings group)
- Modify: `lib/device-settings.ts` (add `touchesInverter`)
- Modify: `drivers/solar-inverter/device.ts` (`onSettings`)
- Test: `test/device-settings.test.ts`

**Interfaces:**
- Produces: `touchesInverter(changedKeys: readonly string[]): boolean` from `lib/device-settings.ts`; setting id `connection_notifications`.

- [ ] **Step 1: Write failing tests** in `test/device-settings.test.ts`:
  - `touchesInverter(['connection_notifications']) === false`
  - `touchesInverter(['eco_mode', 'connection_notifications']) === true`
  - `settingWrites(['connection_notifications'], { connection_notifications: false }, () => true)` deep-equals `[]`
- [ ] **Step 2:** `npm test` → FAIL (`touchesInverter` not exported).
- [ ] **Step 3:** Implement `touchesInverter`: true if any changed key is an `EDITABLE` id.
- [ ] **Step 4:** In `onSettings`, return early when `!touchesInverter(changedKeys)` before the `Not connected to inverter` check.
- [ ] **Step 5:** Add the "Notifications" group (en "Notifications" / nl "Meldingen" / af "Kennisgewings") with checkbox `connection_notifications`, `value: true`, label en "Connection lost/restored on the timeline", hint explaining it posts to the timeline when the connection is lost and restored; nl/af translations.
- [ ] **Step 6:** `npm test && npm run lint && npm run build` → all pass.
- [ ] **Step 7: Commit** `feat: per-inverter setting for connection notifications`.

### Task 2: Post the notifications

**Files:**
- Modify: `drivers/solar-inverter/device.ts` (lost/reconnected handlers, new private `notifyConnection`)
- Modify: `locales/en.json`, `locales/nl.json`, `locales/af.json` (`notifications.connectionLost`, `notifications.connectionRestored`)
- Modify: `README.md` (feature line from PR #42)

**Interfaces:**
- Consumes: setting `connection_notifications` (Task 1).

- [ ] **Step 1:** Add the two locale strings (en verbatim from Global Constraints; nl/af translations with the same `__name__`, `__reason__`, `__downtime__` tokens).
- [ ] **Step 2:** Add `private notifyConnection(key: 'connectionLost' | 'connectionRestored', tokens: Record<string, string | number>): void` — returns if `getSetting('connection_notifications') === false`; otherwise `homey.notifications.createNotification({ excerpt: homey.__('notifications.' + key, { name: this.getName(), ...tokens }) }).catch(this.error)`.
- [ ] **Step 3:** Call it inside the existing `if (this.outage.lost(...))` branch with `{ reason }`, and after the `downtime === null` guard with `{ downtime }`.
- [ ] **Step 4:** README: extend the PR #42 feature line to mention timeline notifications, which can be turned off per inverter.
- [ ] **Step 5:** `npm test && npm run lint && npm run build && npx homey app validate --level publish` → all pass.
- [ ] **Step 6: Commit** `feat: timeline notifications when the inverter connection is lost and restored`.
- [ ] **Step 7:** Manual check on a real Homey (user): unplug the inverter's network for over 1 minute, plug it back in; one timeline entry each way; untick the setting and repeat → none, cards still fire.
