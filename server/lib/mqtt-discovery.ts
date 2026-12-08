import { manualOverrides } from "./manual-override";
import { withModbusWriteContext } from "./modbus";
import {
  S21_MANUAL_SPEED_MODE,
  getFanPercentBounds,
  isFanStageRegister,
  isManualFanPercentRegister,
} from "@shared/fan-speed";
import { writeFanPercent, writeFanStage } from "./fan-control";
/**
 * Home Assistant MQTT Discovery Publisher
 * Publishes S21 registers as native HA entities via MQTT Discovery
 * Sensors: Temperatures, Humidity, CO2, Filter Status
 * Switches: System On/Off, Boost Switch
 * Binary sensors: Boost Active
 * Numbers: Fan Speed (1-3), Temperature Setpoint
 * Select: Operation Mode, Bypass Control
 */

import { connectMqtt, publish, subscribe, isMqttConnected, onMqttConnected } from "./mqtt-client";
import { storage } from "../storage";

const DEVICE_NAME = "Blauberg S21";
const DEVICE_ID = "blauberg_s21_ventilation";
const DEVICE_MODEL = "S21";
const DEVICE_MANUFACTURER = "Blauberg";

// Discovery topic prefix
const DISCOVERY_PREFIX = "homeassistant";

// Track which devices have been discovered
const discoveredDevices = new Set<number>();

// A new broker/session must receive discovery and commands even if this process
// previously discovered the device on a different connection.
onMqttConnected(async () => {
  await republishDiscovery();
  await setupCommandHandlers();
});

async function republishDiscovery(): Promise<void> {
  discoveredDevices.clear();
  for (const device of await storage.getDevices()) {
    await discoverDevice(device.id);
    if (device.isConnected) await publishRegisterStates(device.id);
    else publishAvailability(false);
  }
}

function getDeviceInfo() {
  return {
    name: DEVICE_NAME,
    identifiers: [DEVICE_ID],
    model: DEVICE_MODEL,
    manufacturer: DEVICE_MANUFACTURER,
  };
}

function getDiscoveryTopic(component: string, uniqueId: string): string {
  return `${DISCOVERY_PREFIX}/${component}/${DEVICE_ID}/${uniqueId}/config`;
}

function getStateTopic(uniqueId: string): string {
  return `blauberg/${DEVICE_ID}/${uniqueId}/state`;
}

function getCommandTopic(uniqueId: string): string {
  return `blauberg/${DEVICE_ID}/${uniqueId}/set`;
}

function getAvailabilityTopic(): string {
  return `blauberg/${DEVICE_ID}/availability`;
}

function publishDiscovery(component: string, uniqueId: string, config: any): void {
  const topic = getDiscoveryTopic(component, uniqueId);
  publish(topic, { ...config, unique_id: `${DEVICE_ID}_${uniqueId}`, device: getDeviceInfo() }, true);
}

function publishState(uniqueId: string, value: any): void {
  const topic = getStateTopic(uniqueId);
  publish(topic, String(value), true);
}

function publishAvailability(available: boolean): void {
  publish(getAvailabilityTopic(), available ? "online" : "offline", true);
}

// ================= DISCOVERY HELPERS =================

function discoverSensor(uniqueId: string, name: string, unit: string | null, deviceClass: string | null = null, stateClass: string | null = null): void {
  publishDiscovery("sensor", uniqueId, {
    name,
    state_topic: getStateTopic(uniqueId),
    availability_topic: getAvailabilityTopic(),
    unit_of_measurement: unit,
    device_class: deviceClass,
    state_class: stateClass,
    value_template: "{{ value }}",
  });
}

function discoverSwitch(uniqueId: string, name: string): void {
  publishDiscovery("switch", uniqueId, {
    name,
    state_topic: getStateTopic(uniqueId),
    command_topic: getCommandTopic(uniqueId),
    availability_topic: getAvailabilityTopic(),
    payload_on: "ON",
    payload_off: "OFF",
    state_on: "ON",
    state_off: "OFF",
    value_template: "{{ value }}",
  });
}

function discoverBinarySensor(uniqueId: string, name: string): void {
  publishDiscovery("binary_sensor", uniqueId, {
    name,
    state_topic: getStateTopic(uniqueId),
    availability_topic: getAvailabilityTopic(),
    payload_on: "ON",
    payload_off: "OFF",
    value_template: "{{ value }}",
  });
}

function discoverNumber(uniqueId: string, name: string, unit: string | null, min: number, max: number, step: number = 1, deviceClass: string | null = null): void {
  publishDiscovery("number", uniqueId, {
    name,
    state_topic: getStateTopic(uniqueId),
    command_topic: getCommandTopic(uniqueId),
    availability_topic: getAvailabilityTopic(),
    unit_of_measurement: unit,
    device_class: deviceClass,
    min,
    max,
    step,
    mode: "box",
    value_template: "{{ value }}",
  });
}

function discoverSelect(uniqueId: string, name: string, options: string[]): void {
  publishDiscovery("select", uniqueId, {
    name,
    state_topic: getStateTopic(uniqueId),
    command_topic: getCommandTopic(uniqueId),
    availability_topic: getAvailabilityTopic(),
    options,
    value_template: "{{ value }}",
  });
}

function discoverButton(uniqueId: string, name: string, payload: string): void {
  publishDiscovery("button", uniqueId, {
    name,
    command_topic: getCommandTopic(uniqueId),
    availability_topic: getAvailabilityTopic(),
    payload_press: payload,
  });
}

// ================= MAIN DISCOVERY =================

export async function discoverDevice(deviceId: number): Promise<void> {
  if (!isMqttConnected()) {
    const connected = await connectMqtt();
    if (!connected) {
      console.log("[MQTT-Discovery] MQTT not connected, skipping discovery");
      return;
    }
  }

  if (discoveredDevices.has(deviceId)) {
    return; // Already discovered
  }

  const device = await storage.getDevice(deviceId);
  if (!device) return;

  const registers = await storage.getRegisters(deviceId);
  const fanPercentBounds = getFanPercentBounds(registers);

  // Publish availability
  publishAvailability(true);

  for (const reg of registers) {
    // Include the register type in the unique id so registers that share an
    // address across tables (e.g. holding@2 Fan Speed vs input@2 Supply temp)
    // never collide on the same MQTT topic.
    const uniqueId = `${reg.type}_${reg.address}`;
    const tags: string[] = reg.tags ?? [];

    const hasTag = (...t: string[]) => t.some((x) => tags.includes(x));

    if (hasTag("temperature") && hasTag("setpoint") && reg.isWritable) {
      // Schreibbarer Raum-Sollwert → HA-Number
      discoverNumber(uniqueId, reg.name, reg.unit || "°C", 15, 30, 1, "temperature");
    } else if (hasTag("temperature")) {
      discoverSensor(uniqueId, reg.name, reg.unit || "°C", "temperature", "measurement");
    } else if (hasTag("humidity")) {
      discoverSensor(uniqueId, reg.name, reg.unit || "%", "humidity", "measurement");
    } else if (hasTag("co2")) {
      discoverSensor(uniqueId, reg.name, reg.unit || "ppm", "carbon_dioxide", "measurement");
    } else if (hasTag("filter")) {
      // Read-only enum status → plain sensor publishing the mapped label.
      discoverSensor(uniqueId, reg.name, null);
    } else if (hasTag("power") && reg.isWritable) {
      discoverSwitch(uniqueId, reg.name);
    } else if (hasTag("boost") && reg.dataType === "bool") {
      // Writable boost-switch → switch; read-only → binary sensor
      if (reg.isWritable) {
        discoverSwitch(uniqueId, reg.name);
      } else {
        discoverBinarySensor(uniqueId, reg.name);
      }
    } else if (isManualFanPercentRegister(reg) && reg.isWritable) {
      discoverNumber(uniqueId, reg.name, reg.unit || "%", fanPercentBounds.min, fanPercentBounds.max, 1);
    } else if (hasTag("fan") && reg.isWritable) {
      discoverNumber(uniqueId, reg.name, null, 1, 3, 1);
    } else if (hasTag("fan") && !reg.isWritable) {
      discoverSensor(uniqueId, reg.name, reg.unit || "%", null, "measurement");
    } else if (hasTag("mode") && reg.isWritable) {
      const options = reg.options ? Object.values(reg.options) as string[] : ["Lüftung", "Heizung", "Kühlung", "Auto"];
      discoverSelect(uniqueId, reg.name, options);
    } else if (hasTag("bypass") && reg.isWritable && reg.dataType === "enum") {
      const options = reg.options ? Object.values(reg.options) as string[] : ["Geschlossen", "Offen", "Auto"];
      discoverSelect(uniqueId, reg.name, options);
    } else if (hasTag("bypass") && !reg.isWritable) {
      // Real physical bypass/rotor position (0-100 %), independent of the requested mode above.
      discoverSensor(uniqueId, reg.name, reg.unit || "%", null, "measurement");
    } else if (reg.dataType === "bool" && !reg.isWritable) {
      discoverBinarySensor(uniqueId, reg.name);
    } else {
      // Generic sensor
      discoverSensor(uniqueId, reg.name, reg.unit || null);
    }
  }

  discoveredDevices.add(deviceId);
  console.log(`[MQTT-Discovery] Published discovery for device ${deviceId} (${registers.length} entities)`);
}

export async function publishRegisterStates(deviceId: number): Promise<void> {
  if (!isMqttConnected()) return;

  const registers = await storage.getRegisters(deviceId);
  for (const reg of registers) {
    const uniqueId = `${reg.type}_${reg.address}`;
    let value = reg.lastValue ?? "unavailable";

    // Format switch / binary states (System State, Boost Switch, Boost Active)
    if (reg.lastValue === null) continue;
    // HR 2 = 255 indicates manual percentage mode; do not publish 255 to the
    // 1..3 Fan Speed number entity so Home Assistant does not log range errors.
    if (isFanStageRegister(reg) && Number(reg.lastValue) === S21_MANUAL_SPEED_MODE) continue;
    if (reg.dataType === "bool") {
      value = value === "1" || value === "true" ? "ON" : "OFF";
    }

    // Format select values using options mapping
    if (reg.options && reg.lastValue !== null) {
      const optionMap = reg.options as Record<string, string>;
      const mappedValue = optionMap[String(reg.lastValue)];
      if (mappedValue) {
        value = mappedValue;
      }
    }

    // NOTE: lastValue is already stored de-scaled (display units) by the poll
    // and write paths, so it must NOT be divided by scale again here.

    publishState(uniqueId, value);
  }

  publishAvailability(true);
}

// ================= COMMAND HANDLING =================

export async function setupCommandHandlers(): Promise<void> {
  if (!isMqttConnected()) {
    const connected = await connectMqtt();
    if (!connected) return;
  }

  // Subscribe to all command topics
  subscribe(`blauberg/${DEVICE_ID}/+/set`, async (topic, message) => {
    const payload = message.toString();
    const regex = new RegExp(`^blauberg/${DEVICE_ID}/([a-z]+)_(\\d+)/set$`);
    const match = topic.match(regex);
    if (!match) return;

    const regType = match[1];
    const address = parseInt(match[2], 10);
    const uniqueId = `${regType}_${address}`;
    console.log(`[MQTT] Received command for ${uniqueId}: ${payload}`);

    // Find device with this register (matched by type AND address)
    const devices = await storage.getDevices();
    for (const device of devices) {
      const registers = await storage.getRegisters(device.id);
      const reg = registers.find((r) => r.type === regType && r.address === address);
      if (!reg || !reg.isWritable) continue;

      // Parse payload based on register type
      let value: any;
      if (reg.dataType === "bool") {
        if (!["ON", "OFF"].includes(payload)) continue;
        value = payload === "ON" ? 1 : 0;
      } else if (reg.options) {
        // Reverse lookup option value
        const optionMap = reg.options as Record<string, string>;
        const entry = Object.entries(optionMap).find(([_, label]) => label === payload);
        if (!entry && !Object.hasOwn(optionMap, payload)) continue;
        value = entry ? Number(entry[0]) : Number(payload);
      } else {
        value = payload.trim() === "" ? NaN : Number(payload);
      }
      if (!Number.isFinite(value)) continue;

      if (isManualFanPercentRegister(reg)) {
        try {
          const { getModbusClient } = await import("./modbus");
          const client = await getModbusClient(device.id, device.ip, device.port, device.slaveId);
          const { percent } = await writeFanPercent(client, device.id, registers, Number(value), {
            afterWrite: (pct) => manualOverrides.manual(device.id, pct, "mqtt", Date.now(), "percent"),
          });
          await publishRegisterStates(device.id);
          console.log(`[MQTT] Wrote manual fan speed ${percent}% (HR 17 + HR 2=255)`);
        } catch (err) {
          console.error(`[MQTT] Failed to write manual fan speed %:`, err);
        }
        continue;
      }

      if (isFanStageRegister(reg)) {
        try {
          const { getModbusClient } = await import("./modbus");
          const client = await getModbusClient(device.id, device.ip, device.port, device.slaveId);
          const { stage } = await writeFanStage(client, device.id, registers, Number(value), {
            afterWrite: (st) => manualOverrides.manual(device.id, st, "mqtt", Date.now(), "stages"),
          });
          await publishRegisterStates(device.id);
          console.log(`[MQTT] Wrote ${stage} to ${reg.type} register ${address}`);
        } catch (err) {
          console.error(`[MQTT] Failed to write to ${reg.type} register ${address}:`, err);
        }
        continue;
      }

      if ((reg.tags ?? []).includes("setpoint") && (value < 15 || value > 30)) continue;
      const storedValue = value;

      if (reg.scale && reg.scale !== 1) {
        value = value * reg.scale;
      }
      if (!Number.isInteger(value) || value < 0 || value > 65535) continue;

      try {
        const { getModbusClient } = await import("./modbus");
        const client = await getModbusClient(device.id, device.ip, device.port, device.slaveId);
        await withModbusWriteContext({}, async () => {
          if (reg.type === "coil") {
            await client.writeSingleCoil(address, Boolean(value));
          } else {
            await client.writeSingleRegister(address, value);
          }
        });
        // Store canonical numeric values, not HA enum labels or "ON"/"OFF";
        // automation drift checks read these same database values.
        await storage.updateRegisterValue(reg.id, String(storedValue));
        await publishRegisterStates(device.id);
        console.log(`[MQTT] Wrote ${value} to ${reg.type} register ${address}`);
      } catch (err) {
        console.error(`[MQTT] Failed to write to ${reg.type} register ${address}:`, err);
      }
    }
  });
  subscribe("homeassistant/status", async (_topic, message) => {
    if (message.toString() === "online") await republishDiscovery();
  });

  console.log("[MQTT-Discovery] Command handlers set up");
}

export function publishDeviceUnavailable(): void {
  if (isMqttConnected()) publishAvailability(false);
}

export async function cleanupDiscovery(deviceId: number): Promise<void> {
  discoveredDevices.delete(deviceId);
}

export async function rediscoverDevice(deviceId: number): Promise<void> {
  discoveredDevices.delete(deviceId);
  await discoverDevice(deviceId);
}
