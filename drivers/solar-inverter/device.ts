'use strict';

import Homey from 'homey';
import { withRetry } from '../../lib/retry';
import { ThresholdTracker } from '../../lib/threshold';
import { solarInverterValues } from '../../lib/snapshot';
import { featureMarkers, markerChanges } from '../../lib/features';
import { syncStore, pairedBy1x } from '../../lib/store';
import {
  scheduleInverter, setBuySlot, setSellSlot, chargeLimitEnabled,
} from '../../lib/schedule';
import { userMessage } from '../../lib/errors';
import { OutageTracker } from '../../lib/connection';
import { settingsFromSnapshot, settingWrites, touchesInverter } from '../../lib/device-settings';
import type { Inverter as GivEnergyInverter, InverterSnapshot } from '../../lib/types';

type SlotConfig = InverterSnapshot['schedules']['charge'][number];

const FORCE_CHARGE_KEY = 'forceChargeRestore';
const FORCE_DISCHARGE_KEY = 'forceDischargeRestore';

interface ForceChargeRestore {
  acCharge?: boolean;
  chargeSlot: SlotConfig;
  chargePowerPercent?: number;
  acChargeUpperLimit?: number;
  acChargeUpperLimitEnabled?: boolean;
}

interface ForceDischargeRestore {
  dcDischarge?: boolean;
  dischargeSlot: SlotConfig;
  dischargePowerPercent?: number;
  batteryReserve?: number;
}

module.exports = class SolarInverterDevice extends Homey.Device {
  private inverter?: GivEnergyInverter;
  private dataHandler?: (snapshot: InverterSnapshot) => void;
  private lostHandler?: (err: unknown) => void;
  private reconnectedHandler?: () => void;
  private readonly outage = new OutageTracker();
  private debugHandler?: (msg: string) => void;
  private thresholds?: ThresholdTracker;
  private lastSettingsSyncMs = 0;
  private featureKey?: string;
  private syncingFeatures = false;
  async onInit() {
    this.thresholds = new ThresholdTracker((cardId, tokens, state) => {
      this.homey.flow.getDeviceTriggerCard(cardId)
        .trigger(this, tokens, state)
        .catch(this.error);
    });

    // Updated from 1.x: tell the user (once per Homey) that some flow cards are deprecated.
    // Checked before syncStore() migrates the 1.x store.
    if (pairedBy1x(this.getStore())) this.homey.app.announceDeprecatedCards().catch(this.error);

    const { host } = this.getStore();
    const { id: serialNumber } = this.getData();
    this.log(`Initializing solar inverter device ${serialNumber} at ${host}`);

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

    // Add capabilities that may not exist on devices paired before this version
    for (const cap of ['grid_voltage', 'grid_frequency', 'pv_energy_today', 'grid_import_energy_today', 'grid_export_energy_today', 'consumption_energy_today']) {
      if (!this.hasCapability(cap)) {
        await this.addCapability(cap).catch(this.error);
      }
    }

    await syncStore(this, this.inverter!).catch(this.error);
    await this.syncFeatureMarkers();

    await this.setSettings({
      label_serial_number: serialNumber,
      label_ip_address: host,
    }).catch(this.error);

    const inverter = this.inverter!;

    this.dataHandler = (snapshot: InverterSnapshot) => {
      this.log(`Data received: solar=${snapshot.solar.power}W grid=${snapshot.grid.power}W`);
      this.updateCapabilities(snapshot);
      // Capabilities can drop at runtime (blocks the inverter never answered), e.g. after a reconnect
      this.syncFeatureMarkers().catch(this.error);
    };

    this.debugHandler = (msg: string) => this.log(`[modbus] ${msg}`);
    this.lostHandler = (err: unknown) => {
      const reason = userMessage(err);
      this.error('Connection lost:', reason);
      this.setUnavailable('Connection to inverter lost').catch(this.error);
      if (this.outage.lost(Date.now())) {
        this.homey.flow.getDeviceTriggerCard('inverter_connection_lost')
          .trigger(this, { reason })
          .catch(this.error);
        this.notifyConnection('connectionLost', { reason });
      }
    };
    this.reconnectedHandler = () => {
      this.setAvailable().catch(this.error);
      const downtime = this.outage.restored(Date.now());
      if (downtime === null) return;
      this.homey.flow.getDeviceTriggerCard('inverter_connection_restored')
        .trigger(this, { downtime })
        .catch(this.error);
      this.notifyConnection('connectionRestored', { downtime });
    };

    inverter.on('data', this.dataHandler);
    inverter.on('debug', this.debugHandler);
    inverter.on('lost', this.lostHandler);
    inverter.on('reconnected', this.reconnectedHandler);

    try {
      const snapshot = inverter.getData();
      this.log('Initial snapshot available');
      this.updateCapabilities(snapshot);
    } catch {
      this.log('No initial snapshot yet, waiting for first data event...');
    }
  }

  /** Add/remove the hidden capabilities that gate flow cards, when the inverter's features change. */
  private async syncFeatureMarkers() {
    const wanted = featureMarkers(this.inverter!);
    const key = JSON.stringify(wanted);
    if (key === this.featureKey || this.syncingFeatures) return;
    this.syncingFeatures = true;
    try {
      const { add, remove } = markerChanges(wanted, this.getCapabilities());
      for (const cap of add) await this.addCapability(cap);
      for (const cap of remove) await this.removeCapability(cap);
      if (add.length || remove.length) this.log(`Feature markers: +[${add.join(', ')}] -[${remove.join(', ')}]`);
      // Only remember the result once it's applied, so a failed change is retried on the next poll
      this.featureKey = key;
    } catch (err) {
      this.error('Could not update feature markers:', err);
    } finally {
      this.syncingFeatures = false;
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

    const values = solarInverterValues(snapshot);
    for (const [id, value] of Object.entries(values)) {
      this.setCapabilityValue(id, value).catch(this.error);
    }

    this.thresholds?.update({
      grid_voltage: values.grid_voltage ?? undefined,
      grid_frequency: values.grid_frequency ?? undefined,
      load_power: values.load_power ?? undefined,
      grid_power: values.grid_power ?? undefined,
    });

    this.syncSettings(snapshot);
  }

  /** Refresh device settings from the inverter at most once a minute. */
  private syncSettings(snapshot: InverterSnapshot) {
    const now = Date.now();
    if (now - this.lastSettingsSyncMs < 60_000) return;
    this.lastSettingsSyncMs = now;
    this.setSettings(settingsFromSnapshot(snapshot)).catch(this.error);
  }

  /*
   * Force charge/discharge take over Buy/Sell slot 1 for the whole day. What they replace is kept
   * in the device store, so "stop" restores it even after an app restart or update. A second
   * force, or a retry after a timeout, keeps the first saved state. Every record has the fields
   * below: 1.6.0 kept its state in memory, so no record predates this version.
   */

  async forceCharge(targetSoc: number, chargeRate: number) {
    const inverter = this.connected();
    if (!this.getStoreValue(FORCE_CHARGE_KEY)) {
      const { settings, schedules } = inverter.getData();
      const chargeSlot = schedules.charge.find((x) => x.slot === 1);
      if (!chargeSlot) throw new Error('Inverter data is still loading; try again in a minute');
      const saved: ForceChargeRestore = {
        acCharge: settings.acCharge,
        chargeSlot,
        chargePowerPercent: settings.inverterChargePowerPercent,
        acChargeUpperLimit: settings.acChargeUpperLimit,
        // HR 20, which the global charge target turns on or off
        acChargeUpperLimitEnabled: chargeLimitEnabled(scheduleInverter(inverter)),
      };
      await this.setStoreValue(FORCE_CHARGE_KEY, saved);
    }

    this.log(`Force charge: target=${targetSoc}% rate=${chargeRate}%`);
    await setBuySlot(scheduleInverter(inverter), 1, { start: '00:00', end: '23:59', target: targetSoc });
    if (inverter.supports('inverterChargePowerPercent')) {
      await inverter.setSetting('inverterChargePowerPercent', chargeRate);
    }
  }

  async stopForceCharge() {
    const inverter = this.connected();
    const saved = this.getStoreValue(FORCE_CHARGE_KEY) as ForceChargeRestore | null;
    if (!saved) throw new Error('No force charge in progress');

    this.log('Restoring charge settings');
    if (saved.acCharge !== undefined) await inverter.setSetting('acCharge', saved.acCharge);
    await inverter.setChargeSlot(saved.chargeSlot);
    if (!inverter.capabilities.perSlotTargets) {
      // The global target force charge set: HR 116, and on single-phase the HR 20 switch
      if (saved.acChargeUpperLimit !== undefined) await inverter.setSetting('acChargeUpperLimit', saved.acChargeUpperLimit);
      if (saved.acChargeUpperLimitEnabled !== undefined && inverter.layout === 'single_phase') {
        await inverter.setSetting('acChargeUpperLimitEnabled', saved.acChargeUpperLimitEnabled);
      }
    }
    if (saved.chargePowerPercent !== undefined && inverter.supports('inverterChargePowerPercent')) {
      await inverter.setSetting('inverterChargePowerPercent', saved.chargePowerPercent);
    }
    await this.unsetStoreValue(FORCE_CHARGE_KEY);
  }

  async forceDischarge(dischargeRate: number, batteryReserve: number) {
    const inverter = this.connected();
    if (!this.getStoreValue(FORCE_DISCHARGE_KEY)) {
      const { settings, schedules } = inverter.getData();
      const dischargeSlot = schedules.discharge.find((x) => x.slot === 1);
      if (!dischargeSlot) throw new Error('Inverter data is still loading; try again in a minute');
      const saved: ForceDischargeRestore = {
        dcDischarge: settings.dcDischarge,
        dischargeSlot,
        dischargePowerPercent: settings.inverterDischargePowerPercent,
        batteryReserve: settings.batteryReserve,
      };
      await this.setStoreValue(FORCE_DISCHARGE_KEY, saved);
    }

    this.log(`Force discharge: rate=${dischargeRate}% reserve=${batteryReserve}%`);
    await setSellSlot(scheduleInverter(inverter), 1, { start: '00:00', end: '23:59' });
    if (inverter.supports('inverterDischargePowerPercent')) {
      await inverter.setSetting('inverterDischargePowerPercent', dischargeRate);
    }
    await inverter.setSetting('batteryReserve', batteryReserve);
  }

  async stopForceDischarge() {
    const inverter = this.connected();
    const saved = this.getStoreValue(FORCE_DISCHARGE_KEY) as ForceDischargeRestore | null;
    if (!saved) throw new Error('No force discharge in progress');

    this.log('Restoring discharge settings');
    if (saved.dcDischarge !== undefined) await inverter.setSetting('dcDischarge', saved.dcDischarge);
    await inverter.setDischargeSlot(saved.dischargeSlot);
    if (saved.dischargePowerPercent !== undefined && inverter.supports('inverterDischargePowerPercent')) {
      await inverter.setSetting('inverterDischargePowerPercent', saved.dischargePowerPercent);
    }
    if (saved.batteryReserve !== undefined) await inverter.setSetting('batteryReserve', saved.batteryReserve);
    await this.unsetStoreValue(FORCE_DISCHARGE_KEY);
  }

  private connected(): GivEnergyInverter {
    if (!this.inverter) throw new Error('Not connected to inverter');
    return this.inverter;
  }

  /** Post a connection lost/restored message to the timeline, unless this inverter's setting is off. */
  private notifyConnection(key: 'connectionLost' | 'connectionRestored', tokens: Record<string, string | number>) {
    // Devices paired before the setting existed have no value: treat that as on
    if (this.getSetting('connection_notifications') === false) return;
    const excerpt = this.homey.__(`notifications.${key}`, { name: this.getName(), ...tokens });
    this.homey.notifications.createNotification({ excerpt }).catch(this.error);
  }

  async onSettings({ newSettings, changedKeys }: { newSettings: Record<string, unknown>; changedKeys: string[] }) {
    // Settings kept only in Homey (e.g. notifications) save even while the inverter is offline
    if (!touchesInverter(changedKeys)) return;
    const { inverter } = this;
    if (!inverter) throw new Error('Not connected to inverter');

    // Validate synchronously, so Homey shows the error and keeps the old values
    const writes = settingWrites(changedKeys, newSettings, (key) => inverter.supports(key));
    if (writes.length === 0) return;

    // Apply in the background with retry, returning straight away so Homey doesn't time out.
    // syncSettings corrects the page from the inverter if a write fails.
    withRetry(async () => {
      // setSetting is typed per layout; supports() above already checked each key on this inverter
      for (const [key, value] of writes) await inverter.setSetting(key as never, value as never);
    }, { homey: this.homey, log: this.log.bind(this) })
      .then(() => this.log(`Settings applied: ${writes.map(([k, v]) => `${k}=${v}`).join(', ')}`))
      .catch((err: unknown) => {
        this.error('Failed to apply settings to inverter:', userMessage(err));
        this.lastSettingsSyncMs = 0;
      });
  }

  async onUninit() {
    if (this.inverter) {
      if (this.dataHandler) this.inverter.removeListener('data', this.dataHandler);
      if (this.debugHandler) this.inverter.removeListener('debug', this.debugHandler);
      if (this.lostHandler) this.inverter.removeListener('lost', this.lostHandler);
      if (this.reconnectedHandler) this.inverter.removeListener('reconnected', this.reconnectedHandler);
    }
    const { id: serialNumber } = this.getData();
    await this.homey.app.releaseConnection(serialNumber);
  }
};
