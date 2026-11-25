'use strict';

import Homey from 'homey';
import { batteryValues } from '../../lib/snapshot';
import type { Inverter as GivEnergyInverter, InverterSnapshot } from '../../lib/types';
import { syncStore } from '../../lib/store';
import { userMessage } from '../../lib/errors';
import {
  PowerAverage, capacityKwh, estimateRuntime, formatEmptyAt, type Runtime,
} from '../../lib/runtime';
import { ThresholdTracker } from '../../lib/threshold';

const MINUTE_MS = 60_000;
const DEFAULT_WINDOW_MIN = 15;

interface BatterySettings {
  runtime_window: number;
  capacity_kwh: number;
}

module.exports = class BatteryDevice extends Homey.Device {
  private inverter?: GivEnergyInverter;
  private dataHandler?: (snapshot: InverterSnapshot) => void;
  private lostHandler?: (err: unknown) => void;
  private discharge = new PowerAverage(DEFAULT_WINDOW_MIN * MINUTE_MS);
  private runtime: Runtime | null = null;
  private capacityLabel?: string;
  private thresholds?: ThresholdTracker;

  async onInit() {
    this.discharge = new PowerAverage(this.settings().runtime_window * MINUTE_MS);
    // Run-out crossings: the run listeners in app.ts compare each flow's own threshold
    this.thresholds = new ThresholdTracker((cardId, tokens, state) => {
      const runtimeTokens = { ...tokens, hours: this.runtime?.hours ?? 0, empty_at: this.emptyAtText() ?? '' };
      this.homey.flow.getDeviceTriggerCard(cardId)
        .trigger(this, runtimeTokens, state)
        .catch(this.error);
    });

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
      'battery_runtime_hours', 'battery_runtime_minutes', 'battery_empty_at',
    ]) {
      if (!this.hasCapability(cap)) {
        await this.addCapability(cap).catch(this.error);
      }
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

    this.updateRuntime(snapshot);
  }

  /** Settings with defaults, in case a device paired before they existed has none. */
  private settings(): BatterySettings {
    const settings = this.getSettings() as Partial<BatterySettings>;
    return {
      runtime_window: Number(settings.runtime_window) || DEFAULT_WINDOW_MIN,
      capacity_kwh: Number(settings.capacity_kwh) || 0,
    };
  }

  /** Time until the battery reaches its reserve, from the average discharge over the window. */
  private updateRuntime(snapshot: InverterSnapshot) {
    const now = Date.now();
    const { power } = snapshot.battery; // positive = discharging
    this.discharge.add(now, power);

    const detected = capacityKwh(snapshot);
    this.showDetectedCapacity(detected);
    const override = this.settings().capacity_kwh;
    // Absent on models that don't report it: then the estimate runs to empty
    const reserve = (snapshot.settings as { batteryReserve?: number }).batteryReserve ?? 0;

    this.runtime = estimateRuntime({
      soc: snapshot.battery.stateOfCharge,
      reserve,
      capacityKwh: override > 0 ? override : detected,
      currentW: power,
      averageW: this.discharge.average(),
      now,
    });

    this.setCapabilityValue('battery_runtime_hours', this.runtime?.hours ?? null).catch(this.error);
    this.setCapabilityValue('battery_runtime_minutes', this.runtime?.minutes ?? null).catch(this.error);
    this.setCapabilityValue('battery_empty_at', this.emptyAtText()).catch(this.error);
    this.thresholds?.update({ battery_runtime_minutes: this.runtime?.minutes ?? null });
  }

  private emptyAtText(): string | null {
    if (!this.runtime) return null;
    return formatEmptyAt(this.runtime.emptyAt, Date.now(), this.homey.clock.getTimezone(), this.homey.i18n.getLanguage());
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
      this.discharge.setWindow((Number(newSettings.runtime_window) || DEFAULT_WINDOW_MIN) * MINUTE_MS);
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
