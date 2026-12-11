'use strict';

import Homey from 'homey';
import { batteryValues } from '../../lib/snapshot';
import type { Inverter as GivEnergyInverter, InverterSnapshot } from '../../lib/types';
import { syncStore } from '../../lib/store';
import { userMessage } from '../../lib/errors';
import {
  PowerAverage, capacityKwh, timeToEmpty, timeToFull, formatAt, type Estimate,
} from '../../lib/runtime';
import { ThresholdTracker } from '../../lib/threshold';

const MINUTE_MS = 60_000;
const DEFAULT_WINDOW_MIN = 60;
/**
 * An estimate that has had no value this long starts a new session: its first value isn't
 * compared with the end of the last one. Shorter gaps (a brief idle reading) still count.
 */
const ESTIMATE_SESSION_GAP_MS = 15 * MINUTE_MS;

interface BatterySettings {
  runtime_window: number;
  capacity_kwh: number;
}

module.exports = class BatteryDevice extends Homey.Device {
  private inverter?: GivEnergyInverter;
  private dataHandler?: (snapshot: InverterSnapshot) => void;
  private lostHandler?: (err: unknown) => void;
  private power = new PowerAverage(DEFAULT_WINDOW_MIN * MINUTE_MS);
  /** Formatted empty-at and full-at times, for the trigger tokens. */
  private emptyAt: string | null = null;
  private fullAt: string | null = null;
  private capacityLabel?: string;
  private thresholds?: ThresholdTracker;

  async onInit() {
    this.power = new PowerAverage(this.settings().runtime_window * MINUTE_MS);
    // Estimate crossings: the run listeners in app.ts compare each flow's own threshold
    this.thresholds = new ThresholdTracker((cardId, tokens, state) => {
      const at = cardId.startsWith('battery_runtime_hours') ? { empty_at: this.emptyAt ?? '' } : { full_at: this.fullAt ?? '' };
      this.homey.flow.getDeviceTriggerCard(cardId)
        .trigger(this, { ...tokens, ...at }, state)
        .catch(this.error);
    }, { forgetAfterMs: ESTIMATE_SESSION_GAP_MS });

    const { host } = this.getStore();
    const { id: serialNumber } = this.getData();
    this.log(`Initializing battery device ${serialNumber} at ${host}`);

    try {
      this.log('Requesting connection...');
      this.inverter = await this.homey.app.getConnection(serialNumber, host);
      this.log('Connection established');
    } catch (err) {
      this.error(`Cannot connect to inverter at ${host}:`, userMessage(err));
      this.setUnavailable(`Cannot connect to inverter at ${host}`).catch(this.error);
      return;
    }

    this.setAvailable().catch(this.error);
    await syncStore(this, this.inverter!).catch(this.error);

    // Add capabilities that may not exist on devices paired before this version
    for (const cap of [
      'battery_charge_energy_today', 'battery_discharge_energy_today',
      'battery_runtime_hours', 'battery_empty_at', 'battery_charge_hours', 'battery_full_at',
    ]) {
      if (!this.hasCapability(cap)) {
        await this.addCapability(cap).catch(this.error);
      }
    }
    // Pre-release minutes capability, replaced by the hours one
    if (this.hasCapability('battery_runtime_minutes')) {
      await this.removeCapability('battery_runtime_minutes').catch(this.error);
    }

    const inverter = this.inverter!;

    this.dataHandler = (snapshot: InverterSnapshot) => {
      this.log(`Data received: battery=${snapshot.battery.power}W soc=${snapshot.battery.stateOfCharge}%`);
      this.updateCapabilities(snapshot);
    };

    this.lostHandler = (err: unknown) => {
      this.error('Connection lost:', userMessage(err));
      this.setUnavailable('Connection to inverter lost').catch(this.error);
    };

    inverter.on('data', this.dataHandler);
    inverter.on('lost', this.lostHandler);

    try {
      const snapshot = inverter.getData();
      this.log('Initial snapshot available');
      this.updateCapabilities(snapshot);
    } catch {
      this.log('No initial snapshot yet, waiting for first data event...');
    }
  }

  getInverterSnapshot(): InverterSnapshot | null {
    try {
      return this.inverter?.getData() ?? null;
    } catch {
      return null;
    }
  }

  private updateCapabilities(snapshot: InverterSnapshot) {
    this.setAvailable().catch(this.error);

    for (const [id, value] of Object.entries(batteryValues(snapshot))) {
      this.setCapabilityValue(id, value).catch(this.error);
    }

    this.updateEstimates(snapshot);
  }

  /** Settings with defaults, in case a device paired before they existed has none. */
  private settings(): BatterySettings {
    const settings = this.getSettings() as Partial<BatterySettings>;
    return {
      runtime_window: Number(settings.runtime_window) || DEFAULT_WINDOW_MIN,
      capacity_kwh: Number(settings.capacity_kwh) || 0,
    };
  }

  /**
   * Time until the battery reaches its reserve (discharging) or is full (charging), from the
   * average power in that direction over the window. Each is null while the other applies.
   */
  private updateEstimates(snapshot: InverterSnapshot) {
    const now = Date.now();
    const { power, stateOfCharge: soc } = snapshot.battery; // positive = discharging
    this.power.add(now, power);

    const detected = capacityKwh(snapshot);
    this.showDetectedCapacity(detected);
    const override = this.settings().capacity_kwh;
    const capacity = override > 0 ? override : detected;
    // Absent on models that don't report it: then the estimate runs to empty
    const reserve = (snapshot.settings as { batteryReserve?: number }).batteryReserve ?? 0;

    const empty = timeToEmpty({
      soc, reserve, capacityKwh: capacity, currentW: power, averageW: this.power.average('discharge'), now,
    });
    const full = timeToFull({
      soc, capacityKwh: capacity, currentW: power, averageW: this.power.average('charge'), now,
    });
    this.emptyAt = this.format(empty, now);
    this.fullAt = this.format(full, now);

    this.setCapabilityValue('battery_runtime_hours', empty?.hours ?? null).catch(this.error);
    this.setCapabilityValue('battery_empty_at', this.emptyAt).catch(this.error);
    this.setCapabilityValue('battery_charge_hours', full?.hours ?? null).catch(this.error);
    this.setCapabilityValue('battery_full_at', this.fullAt).catch(this.error);
    this.thresholds?.update({ battery_runtime_hours: empty?.hours ?? null, battery_charge_hours: full?.hours ?? null });
  }

  private format(estimate: Estimate | null, now: number): string | null {
    if (!estimate) return null;
    return formatAt(estimate.at, now, this.homey.clock.getTimezone(), this.homey.i18n.getLanguage());
  }

  /** Shows the detected capacity in the device settings, only when it changes. */
  private showDetectedCapacity(kwh: number | null) {
    const label = kwh === null ? 'Not reported' : `${kwh} kWh`;
    if (label === this.capacityLabel) return;
    this.capacityLabel = label;
    this.setSettings({ label_capacity: label }).catch(this.error);
  }

  async onSettings({ newSettings, changedKeys }: { newSettings: Record<string, unknown>; changedKeys: string[] }) {
    if (changedKeys.includes('runtime_window')) {
      this.power.setWindow((Number(newSettings.runtime_window) || DEFAULT_WINDOW_MIN) * MINUTE_MS);
    }
  }

  async onUninit() {
    if (this.inverter) {
      if (this.dataHandler) this.inverter.removeListener('data', this.dataHandler);
      if (this.lostHandler) this.inverter.removeListener('lost', this.lostHandler);
    }
    const { id: serialNumber } = this.getData();
    await this.homey.app.releaseConnection(serialNumber);
  }
};
