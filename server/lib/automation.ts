import { storage } from "../storage";
import { latestControlDecision, recordControlDecision } from "./control-decision";
import type { ControlDecision } from "@shared/control-decision";
import type { InsertSensorReading } from "@shared/schema";
import { getModbusClient, closeConnection, withModbusWriteContext } from "./modbus";
import { manualOverrides } from "./manual-override";
import { pollDeviceRegisters } from "./poll";
import { getHomeAssistantState } from "./ha-client";
import { effectiveProfiles, runBaseProfile, mapDemandTierToOutput, baseParametersSchema, type AirDemand } from "./base-profile";
import {
  S21_MANUAL_SPEED_MODE,
  clampFanPercent,
  formatFanValue,
  getFanPercentBounds,
  isFanStageRegister,
  isManualFanPercentRegister,
  type FanControlMode,
} from "@shared/fan-speed";
import { writeFanPercent, writeFanStage } from "./fan-control";
import { resolveBaseSensor } from "./base-sensors";
import { createBaseHistoryReading } from "./base-profile-history";
import { connectMqtt, isMqttConnected } from "./mqtt-client";
import { discoverDevice, publishRegisterStates, setupCommandHandlers, publishDeviceUnavailable } from "./mqtt-discovery";
import {
  runTemperatureControl,
  runHumidityControl,
  runCo2Control,
  runSummerWinterControl,
  runNightSetback,
  runWeatherCompensated,
  type ControlResult,
  resetPidState,
} from "./control-engine";

let automationInterval: NodeJS.Timeout | null = null;
let automationRunning = false; // true while a cycle is executing

// Watchdog: track consecutive poll cycles where at least one register read failed.
// After PARTIAL_FAIL_THRESHOLD such cycles the connection is force-closed so the
// next cycle opens a fresh TCP socket instead of continuing with a zombie client.
const consecutivePartialFailures: Record<number, number> = {};
const PARTIAL_FAIL_THRESHOLD = 3;

// In-memory record of the last executed action per control profile.
// Used to enforce hold-time (Mindesthaltedauer) and skip redundant writes.
// Keyed by profile ID.
const profileLastAction = new Map<number, { value: number; unit?: FanControlMode; ts: number }>();
const baseAirDemand = new Map<number, AirDemand>();

// Tracks which devices are currently in Hitzeschutz standby.
// Set to true when we write System State coil = false (standby).
// Cleared to false only after we successfully write coil = true (wakeup).
//
// WHY this exists instead of relying on powerReg.lastValue from the DB:
// The S21's System State coil (address 0) frequently times out on Modbus reads
// — the firmware responds to writes but not reliably to reads. When a coil read
// times out, the DB keeps the stale value from our last write (1 = on after a
// wakeup attempt), so powerReg.lastValue shows "on" even though the unit is
// physically in standby. The in-memory flag is set/cleared by WE-initiated writes
// and is therefore always accurate regardless of read timeouts.
//
// Startup: the Map starts empty. On the first poll after a server restart, the
// DB coil value (0 = false if standby was the last write) seeds the flag so that
// a unit left in standby across a restart still gets the wakeup write.
const hitzeschutzStandby = new Map<number, boolean>();

// Timestamp of the last sensor history recording (ms). We record every 5 minutes.
const lastSensorRecordedAt = new Map<number, number>();
const SENSOR_RECORD_INTERVAL_MS = 5 * 60 * 1000;

// Honor the addon's configured `poll_interval` (seconds, forwarded via the
// POLL_INTERVAL env var from run.sh). Falls back to 10s if unset/invalid.
function resolvePollIntervalMs(): number {
  const configured = Number(process.env.POLL_INTERVAL);
  if (Number.isFinite(configured) && configured > 0) {
    return configured * 1000;
  }
  return 10_000;
}

// How old an external sensor's last-synced value may be before it is
// considered stale and the device register is used as a fallback instead.
// Configurable via SENSOR_STALE_MINUTES env var (default: 30 minutes).
function resolveStaleThresholdMs(): number {
  const configured = Number(process.env.SENSOR_STALE_MINUTES);
  if (Number.isFinite(configured) && configured > 0) {
    return configured * 60_000;
  }
  return 30 * 60_000; // 30 minutes
}

const STALE_SENSOR_THRESHOLD_MS = resolveStaleThresholdMs();

function isSensorFresh(sensor: { updatedAt: Date | null; name: string }): boolean {
  if (!sensor.updatedAt) return false; // never synced → treat as stale
  return Date.now() - sensor.updatedAt.getTime() < STALE_SENSOR_THRESHOLD_MS;
}

const POLL_INTERVAL_MS = resolvePollIntervalMs();
let mqttInitialized = false;

// Track last execution time per rule to prevent immediate re-trigger
const lastExecution = new Map<number, { value: number; timestamp: number }>();

// Weather API integration (free OpenWeatherMap via API key, or simple fallback)
// For now, we'll use a configurable mock. In production, user would configure an API key.
let cachedForecast: { temp: number; timestamp: number } | null = null;

async function fetchForecastTemp(): Promise<number | null> {
  // If user has a weather API key, we could fetch real data here
  // For now, return cached or null
  if (cachedForecast && Date.now() - cachedForecast.timestamp < 3_600_000) {
    return cachedForecast.temp;
  }
  return null;
}

export function setForecastTemp(temp: number) {
  cachedForecast = { temp, timestamp: Date.now() };
}

async function getSensorValue(
  registers: any[],
  sensorType: string,
  externalSensors?: any[],
  externalSensorId?: number | null
): Promise<number | null> {
  const findReg = (name: string) => registers.find((r) => r.name.includes(name));

  // findFreshExt returns the first matching external sensor only when it is
  // within the staleness window.  warnIfStale emits a console warning when
  // there IS a matching sensor with a value but it hasn't been updated
  // recently — so the operator can see the fallback in HA add-on logs.
  const findFreshExt = (type: string) =>
    externalSensors?.find((s) => s.sensorType === type && s.lastValue !== null && isSensorFresh(s));

  const warnIfStale = (type: string) => {
    const stale = externalSensors?.find((s) => s.sensorType === type && s.lastValue !== null && !isSensorFresh(s));
    if (stale) {
      const ageMin = stale.updatedAt
        ? Math.round((Date.now() - new Date(stale.updatedAt).getTime()) / 60_000)
        : "unknown";
      console.warn(
        `[Automation] External sensor "${stale.name}" (type=${type}, id=${stale.id}) has not been ` +
        `updated for ${ageMin} min (threshold=${Math.round(STALE_SENSOR_THRESHOLD_MS / 60_000)} min). ` +
        `Falling back to device register.`
      );
    }
  };

  // If a specific external sensor is linked, use it directly
  if (externalSensorId) {
    const sensor = externalSensors?.find((s) => s.id === externalSensorId);
    if (sensor && sensor.lastValue !== null) {
      if (!isSensorFresh(sensor)) {
        const ageMin = sensor.updatedAt
          ? Math.round((Date.now() - new Date(sensor.updatedAt).getTime()) / 60_000)
          : "unknown";
        console.warn(
          `[Automation] External sensor "${sensor.name}" (id=${sensor.id}) has not been updated for ` +
          `${ageMin} min (threshold=${Math.round(STALE_SENSOR_THRESHOLD_MS / 60_000)} min). ` +
          `Falling back to device register.`
        );
        // Fall through to the register-based switch below
      } else {
        // Binary sensors (HA binary_sensor domain) report "on"/"off" - map to
        // 1/0 so the existing numeric operator/threshold comparisons work.
        if (sensor.sensorType === "binary") {
          return sensor.lastValue === "on" ? 1 : 0;
        }
        return parseFloat(sensor.lastValue);
      }
    }
  }

  switch (sensorType) {
    case "outdoor_temp": {
      // Only use an external sensor if it is explicitly typed as "outdoor_temp".
      // A generic "temperature" sensor must NOT auto-detect as the outdoor source:
      // doing so caused a sensor that was renamed away from "outdoor_temp" (while
      // still returning a stale value from HA) to be silently preferred over the
      // device register, preventing the profile from ever switching fan speeds.
      const ext = findFreshExt("outdoor_temp");
      if (ext) return parseFloat(ext.lastValue);
      warnIfStale("outdoor_temp");
      const reg = findReg("Outdoor");
      return reg?.lastValue != null ? parseFloat(reg.lastValue) : null;
    }
    case "indoor_temp": {
      const ext = findFreshExt("indoor_temp");
      if (ext) return parseFloat(ext.lastValue);
      warnIfStale("indoor_temp");
      // Otherwise use average of supply and extract as indoor temperature
      const supply = findReg("Supply");
      const extract = findReg("Extract");
      const sVal = supply?.lastValue != null ? parseFloat(supply.lastValue) : null;
      const eVal = extract?.lastValue != null ? parseFloat(extract.lastValue) : null;
      if (sVal !== null && eVal !== null) return (sVal + eVal) / 2;
      return sVal ?? eVal ?? null;
    }
    case "humidity": {
      const ext = findFreshExt("humidity") ?? findFreshExt("indoor_humidity");
      if (ext) return parseFloat(ext.lastValue);
      warnIfStale("humidity");
      // Prefer indoor humidity register for control; fall back to any humidity register
      const reg =
        registers.find((r) => (r.tags ?? []).includes("humidity") && (r.tags ?? []).includes("indoor")) ??
        findReg("Humidity");
      return reg?.lastValue !== null ? parseFloat(reg.lastValue) : null;
    }
    case "indoor_humidity": {
      const ext = findFreshExt("indoor_humidity") ?? findFreshExt("humidity");
      if (ext) return parseFloat(ext.lastValue);
      warnIfStale("indoor_humidity");
      const reg = registers.find((r) => (r.tags ?? []).includes("humidity") && (r.tags ?? []).includes("indoor"))
        ?? findReg("Humidity");
      return reg?.lastValue !== null ? parseFloat(reg.lastValue) : null;
    }
    case "outdoor_humidity": {
      const ext = findFreshExt("outdoor_humidity");
      if (ext) return parseFloat(ext.lastValue);
      warnIfStale("outdoor_humidity");
      const reg = registers.find((r) => (r.tags ?? []).includes("humidity") && (r.tags ?? []).includes("outdoor"));
      return reg?.lastValue !== null ? parseFloat(reg.lastValue) : null;
    }
    case "co2": {
      const ext = findFreshExt("co2");
      if (ext) return parseFloat(ext.lastValue);
      warnIfStale("co2");
      const reg = findReg("CO2");
      return reg?.lastValue !== null ? parseFloat(reg.lastValue) : null;
    }
    case "forecast_temp": {
      const ext = findFreshExt("forecast_temp");
      if (ext) return parseFloat(ext.lastValue);
      // forecast_temp sensors are typically not backed by a device register;
      // no register fallback and no stale warning here.
      return fetchForecastTemp();
    }
    default:
      return null;
  }
}

function evaluateCondition(sensorValue: number, operator: string, threshold: number): boolean {
  switch (operator) {
    case "gt": return sensorValue > threshold;
    case "lt": return sensorValue < threshold;
    case "gte": return sensorValue >= threshold;
    case "lte": return sensorValue <= threshold;
    case "eq": return sensorValue === threshold;
    default: return false;
  }
}

function isInTimeRange(timeFrom: string | null, timeTo: string | null): boolean {
  if (!timeFrom && !timeTo) return true;
  const now = new Date();
  const currentMinutes = now.getHours() * 60 + now.getMinutes();

  if (timeFrom && !timeTo) {
    const [h, m] = timeFrom.split(":").map(Number);
    return currentMinutes >= h * 60 + m;
  }
  if (!timeFrom && timeTo) {
    const [h, m] = timeTo.split(":").map(Number);
    return currentMinutes <= h * 60 + m;
  }
  if (timeFrom && timeTo) {
    const [fh, fm] = timeFrom.split(":").map(Number);
    const [th, tm] = timeTo.split(":").map(Number);
    const fromMin = fh * 60 + fm;
    const toMin = th * 60 + tm;
    if (fromMin <= toMin) {
      return currentMinutes >= fromMin && currentMinutes <= toMin;
    } else {
      // Overnight range (e.g. 22:00 - 06:00)
      return currentMinutes >= fromMin || currentMinutes <= toMin;
    }
  }
  return true;
}

function isSeasonMatch(season: string): boolean {
  if (season === "all") return true;
  const month = new Date().getMonth() + 1; // 1-12
  const isSummer = month >= 5 && month <= 9; // May-September
  return season === "summer" ? isSummer : !isSummer;
}

async function executeRuleAction(
  deviceId: number,
  rule: any,
  registers: any[]
): Promise<{ success: boolean; message: string }> {
  try {
    const device = await storage.getDevice(deviceId);
    if (!device || !device.isConnected) {
      return { success: false, message: "Device not connected" };
    }

    if (rule.actionType === "boost") {
      // Coil 13 enables the physical boost input; it does NOT start boost.
      // Software boost ownership is aggregated below, then stage 3 is applied
      // once for all active timers/rules. Never disable the physical input.
      return { success: true, message: rule.actionValue
        ? "Boost angefordert – Stufe 3 hat Vorrang"
        : "Software-Boost beendet – Automatik übernimmt wieder" };
    }

    const client = await getModbusClient(device.id, device.ip, device.port, device.slaveId);

    // Find the target register
    let targetReg: any;
    switch (rule.actionType) {
      case "fan_speed":
        targetReg = registers.find(isFanStageRegister);
        break;
      case "bypass":
        targetReg = registers.find((r) => r.name.includes("Bypass"));
        break;
      case "mode":
        targetReg = registers.find((r) => r.name.includes("Operation Mode"));
        break;
    }

    if (!targetReg) {
      return { success: false, message: `Target register not found for action ${rule.actionType}` };
    }

    let valueToWrite = rule.actionValue;

    // Safety clamp: fan speed must stay within the valid 1-3 hardware range,
    // regardless of what a (possibly stale) automation rule's actionValue requests.
    if (rule.actionType === "fan_speed") {
      valueToWrite = Math.max(1, Math.min(3, Math.round(Number(valueToWrite))));
    }

    const storedValue = valueToWrite;

    if (targetReg.scale && targetReg.scale !== 1) {
      valueToWrite = valueToWrite * targetReg.scale;
    }

    if (targetReg.type === "holding") {
      await withModbusWriteContext({
        afterWrite: rule.actionType === "fan_speed"
          ? () => manualOverrides.ownFan(deviceId, storedValue) : undefined,
      }, () => client.writeSingleRegister(targetReg.address, valueToWrite));
    } else if (targetReg.type === "coil") {
      await client.writeSingleCoil(targetReg.address, Boolean(valueToWrite));
    } else {
      return { success: false, message: "Register type not writable" };
    }

    await storage.updateRegisterValue(targetReg.id, storedValue);

    return {
      success: true,
      message: `Set ${rule.actionType} to ${storedValue}`,
    };
  } catch (error: any) {
    return { success: false, message: error.message };
  }
}

export async function runAutomationCycle() {
  try {
    const devices = await storage.getDevices();
    for (const device of devices) {
      await manualOverrides.expire(device.id);
      // Always attempt a poll, even if the device is currently marked
      // disconnected. pollDeviceRegisters() opens a fresh Modbus connection
      // (via getModbusClient's lazy reconnect) when needed and flips
      // isConnected back to true on success - so a device that dropped its
      // connection (server restart, brief network blip, S21 reboot, etc.)
      // reconnects automatically on the next poll cycle instead of staying
      // disconnected until the user manually clicks "Connect".
      const pollResult = await pollDeviceRegisters(device.id);
      if (!pollResult.success) {
        // Full failure (TCP connect failed or all registers offline).
        // poll.ts already called closeConnection; reset watchdog counter.
        consecutivePartialFailures[device.id] = 0;
        publishDeviceUnavailable();
        continue;
      }

      // Partial failures: individual register reads failed even though the
      // TCP connection appeared alive.  This is the "zombie client" scenario:
      // the Modbus client reported Offline/Timeout while socket.writable was
      // still true.  Count consecutive bad cycles and force a reconnect after
      // PARTIAL_FAIL_THRESHOLD to shake out the stale socket.
      if ((pollResult.failedCount ?? 0) > 0) {
        consecutivePartialFailures[device.id] = (consecutivePartialFailures[device.id] ?? 0) + 1;
        if (consecutivePartialFailures[device.id] >= PARTIAL_FAIL_THRESHOLD) {
          console.warn(
            `[Watchdog] Device ${device.id}: ${consecutivePartialFailures[device.id]} consecutive` +
            ` cycles with partial failures – forcing reconnect`
          );
          closeConnection(device.id);
          consecutivePartialFailures[device.id] = 0;
        }
      } else {
        // All registers read successfully – reset watchdog.
        consecutivePartialFailures[device.id] = 0;
      }

      // Ensure MQTT discovery is set up for this device
      if (isMqttConnected()) {
        await discoverDevice(device.id);
      }

      const rules = await storage.getAutomationRules(device.id);
      const registers = await storage.getRegisters(device.id);
      const externalSensors = await storage.getExternalSensors(device.id);

      // Publish register states to MQTT
      if (isMqttConnected()) {
        await publishRegisterStates(device.id);
      }

      // Sync Home Assistant sensors before evaluating rules
      for (const sensor of externalSensors) {
        if (sensor.sourceType === 'homeassistant' && sensor.entityId) {
          try {
            const haState = await getHomeAssistantState(sensor.entityId);
            if (haState && haState.state && haState.state !== 'unavailable') {
              await storage.updateExternalSensorValue(sensor.id, haState.state);
            }
          } catch (err) {
            // Silently fail - HA might be temporarily unavailable
          }
        }
      }

      // Compute virtual average sensors (after HA sync so source sensors have fresh values)
      const freshSensors = await storage.getExternalSensors(device.id);
      for (const sensor of freshSensors) {
        if (sensor.sourceType === 'virtual_avg') {
          const cfg = sensor.config as { sourceIds?: number[] } | null;
          if (cfg?.sourceIds?.length) {
            const vals = freshSensors
              .filter((s) => cfg.sourceIds!.includes(s.id) && s.lastValue !== null)
              .map((s) => parseFloat(String(s.lastValue)))
              .filter((v) => !isNaN(v));
            if (vals.length > 0) {
              const avg = vals.reduce((a, b) => a + b, 0) / vals.length;
              const rounded = Math.round(avg * 10) / 10;
              await storage.updateExternalSensorValue(sensor.id, String(rounded));
              sensor.lastValue = String(rounded); // update in-memory for profiles below
            }
          }
        }
      }

      // Run control profiles (regulation schemas) — fresh sensors include HA + virtual avg values
      const profiles = await storage.getControlProfiles(device.id);
      const selectedProfiles = effectiveProfiles(profiles);
      const hasBaseProfile = selectedProfiles.some(p => p.schemaType === "base_profile");
      // Preserve legacy rule/profile ordering when no combined profile owns control.
      if (!hasBaseProfile) {
        for (const profile of selectedProfiles) {
          await evaluateControlProfile(device.id, profile, registers, freshSensors);
        }
      }

      // Multiple rules can independently want "boost" on (e.g. two different
      // timed HA-binary-sensor triggers, or a timed trigger alongside a
      // classic threshold rule). Track that across the loop so a single
      // rule's timer expiring doesn't switch boost off while another rule
      // still needs it on.
      let boostWantedThisCycle = false;
      const activeBoostRules: string[] = [];
      let boostExpiredThisCycle = false;
      let expiredRuleId: number | null = null;

      for (const rule of rules) {
        if (!rule.enabled) continue;
        // Only the base profile may own fan speed and operation mode.
        // Explicit boost timers and bypass rules remain independent.
        if (hasBaseProfile && ["fan_speed", "mode"].includes(rule.actionType)) continue;
        if (!isSeasonMatch(rule.season)) continue;
        if (!isInTimeRange(rule.timeFrom, rule.timeTo)) continue;

        const sensorValue = await getSensorValue(registers, rule.sensorType, externalSensors, rule.externalSensorId);
        const conditionMet = sensorValue !== null && evaluateCondition(sensorValue, rule.operator, rule.threshold);

        // Timed boost rules (e.g. "boost for 20min when HA binary sensor
        // turns on") own a persisted expiry window instead of just mirroring
        // the live condition every cycle like regular rules do.
        if (rule.actionType === "boost" && rule.actionDurationMinutes) {
          const now = Date.now();
          const wasActive = rule.activeUntil ? new Date(rule.activeUntil).getTime() > now : false;

          if (conditionMet) {
            boostWantedThisCycle = true;
            activeBoostRules.push(rule.name);
            const newActiveUntil = new Date(now + rule.actionDurationMinutes * 60_000);
            await storage.updateAutomationRule(rule.id, { activeUntil: newActiveUntil });

            if (!wasActive) {
              // Rising edge: switch boost on and log the start of the timer.
              const result = await executeRuleAction(device.id, rule, registers);
              await storage.createAutomationLog({
                ruleId: rule.id,
                deviceId: device.id,
                sensorValue: Math.round((sensorValue ?? 0) * 10),
                actionTaken: `boost=1 (${rule.actionDurationMinutes}min Timer gestartet)`,
                success: result.success,
                message: result.message,
              });
            }
            // else: still within an active window, timer just refreshed - no
            // need to re-write the register or log every cycle.
          } else if (wasActive) {
            // Trigger sensor is no longer "on", but the timer is still
            // counting down - keep boost on until it elapses.
            boostWantedThisCycle = true;
            activeBoostRules.push(rule.name);
          } else if (rule.activeUntil) {
            // Timer just elapsed this cycle.
            await storage.updateAutomationRule(rule.id, { activeUntil: null });
            boostExpiredThisCycle = true;
            expiredRuleId = rule.id;
            await storage.createAutomationLog({
              ruleId: rule.id,
              deviceId: device.id,
              sensorValue: sensorValue !== null ? Math.round(sensorValue * 10) : null,
              actionTaken: "Timer abgelaufen",
              success: true,
              message: `Boost-Timer für Regel "${rule.name}" abgelaufen`,
            });
          }
          continue;
        }

        if (sensorValue === null) continue;
        if (!conditionMet) continue;

        // A currently-true classic (non-timed) boost rule should also count
        // towards "something wants boost on", for the same reason as above.
        if (rule.actionType === "boost" && rule.actionValue) {
          boostWantedThisCycle = true;
          activeBoostRules.push(rule.name);
        }

        // Hysteresis check: if we already triggered this rule recently with similar value
        const lastExec = lastExecution.get(rule.id);
        if (lastExec) {
          const timeSince = Date.now() - lastExec.timestamp;
          const valueDiff = Math.abs(sensorValue - lastExec.value);
          if (timeSince < 120_000 && valueDiff < (rule.hysteresis || 1)) {
            continue; // Skip to prevent flapping
          }
        }

        // Execute action
        const result = await executeRuleAction(device.id, rule, registers);

        // Log execution
        await storage.createAutomationLog({
          ruleId: rule.id,
          deviceId: device.id,
          sensorValue: Math.round(sensorValue * 10),
          actionTaken: `${rule.actionType}=${rule.actionValue}`,
          success: result.success,
          message: result.message,
        });

        if (result.success) {
          lastExecution.set(rule.id, { value: sensorValue, timestamp: Date.now() });
        }
      }

      // A timed boost rule's window just closed - only actually switch boost
      // off if nothing else (another still-active timed rule, or a live
      // classic boost rule) wants it on this cycle.
      if (boostExpiredThisCycle && !boostWantedThisCycle && expiredRuleId !== null) {
        const result = await executeRuleAction(device.id, { actionType: "boost", actionValue: 0 }, registers);
        await storage.createAutomationLog({
          ruleId: expiredRuleId,
          deviceId: device.id,
          sensorValue: null,
          actionTaken: "boost=0 (automatisch, Timer abgelaufen)",
          success: result.success,
          message: result.message,
        });
      }
      // Boost rules run first, so a trigger cannot lose to standby in this cycle.
      await manualOverrides.ruleBoost(device.id, boostWantedThisCycle,
        activeBoostRules.map(name => `Regel „${name}“`).join(", ") || "Automationsregel",
        Date.now(), boostExpiredThisCycle ? "Boost-Timer abgelaufen."
          : "Boost-Anforderung durch Regelbedingung, Zeitfenster oder Deaktivierung beendet.");
      const override = manualOverrides.status(device.id);
      if (override.boost && override.boostSource !== "hardware") {
        const fan = registers.find(isFanStageRegister);
        const power = registers.find(r => (r.tags ?? []).includes("power") && r.type === "coil");
        if (Number(fan?.lastValue) !== 3 || hitzeschutzStandby.get(device.id)
          || ["0", "false"].includes(String(power?.lastValue))) {
          const boosted = await withModbusWriteContext({
            allowed: () => {
              const current = manualOverrides.status(device.id);
              return current.boost && current.boostSource !== "hardware";
            },
          }, () => executeControlAction(device.id, {
            actionType: "fan_speed", value: 3, fanUnit: "stages", reason: "Software-Boost",
          }));
          if (!boosted.success) console.error(`[Boost] Device ${device.id}: ${boosted.message}`);
        }
      }
      if (hasBaseProfile && !override.boost && override.manualUntil) {
        const fan = registers.find(isFanStageRegister);
        const manualFan = registers.find(isManualFanPercentRegister);
        const power = registers.find(r => r.type === "coil" && (r.tags ?? []).includes("power"));
        const powerOff = hitzeschutzStandby.get(device.id) || ["0", "false"].includes(String(power?.lastValue));
        if (override.manualMode === "percent" && override.manualPercent != null) {
          const manualPercent = override.manualPercent;
          const drifted = Number(fan?.lastValue) !== S21_MANUAL_SPEED_MODE
            || Number(manualFan?.lastValue) !== manualPercent
            || powerOff;
          if (drifted) {
            const restored = await withModbusWriteContext({
              allowed: () => {
                const current = manualOverrides.status(device.id);
                return !current.boost && current.manualMode === "percent" && current.manualPercent === manualPercent;
              },
            }, () => executeControlAction(device.id, {
              actionType: "fan_speed", value: manualPercent, fanUnit: "percent",
              reason: "Manuelle Lüfterleistung nach Boost wiederherstellen",
            }));
            if (!restored.success) console.error(`[Manual] Device ${device.id}: ${restored.message}`);
          }
        } else if (override.manualStage !== null) {
          const manualStage = override.manualStage;
          if (Number(fan?.lastValue) !== manualStage || powerOff) {
            const restored = await withModbusWriteContext({
              allowed: () => {
                const current = manualOverrides.status(device.id);
                return !current.boost && current.manualStage === manualStage;
              },
            }, () => executeControlAction(device.id, {
              actionType: "fan_speed", value: manualStage, fanUnit: "stages",
              reason: "Manuelle Stufe nach Boost wiederherstellen",
            }));
            if (!restored.success) console.error(`[Manual] Device ${device.id}: ${restored.message}`);
          }
        }
      }
      for (const profile of selectedProfiles) {
        if (!hasBaseProfile) continue;
        if (profile.schemaType === "base_profile" && manualOverrides.status(device.id).active) continue;
        const evaluatedAfter = Date.now();
        await evaluateControlProfile(device.id, profile, registers, freshSensors);
        const decision = latestControlDecision(device.id, selectedProfiles.map(p => p.id));
        if (profile.schemaType === "base_profile" && decision?.profileId === profile.id
          && Date.parse(decision.evaluatedAt) >= evaluatedAfter && decision.outcome !== "failed") {
          const outputLabel = decision.actionType === "standby"
            ? "Standby"
            : formatFanValue(decision.effectiveValue ?? decision.requestedValue, decision.fanUnit ?? "stages");
          await manualOverrides.automationReturned(device.id, profile.name,
            `${outputLabel} bestätigt. ${decision.reason}`);
        }
      }

      // Keep both histories after all writes, including manual/boost restoration.
      const nowMs = Date.now();
      if (nowMs - (lastSensorRecordedAt.get(device.id) ?? 0) >= SENSOR_RECORD_INTERVAL_MS) {
        const actualRegisters = await storage.getRegisters(device.id);
        const readings: InsertSensorReading[] = [];
        for (const reg of actualRegisters) {
          if (reg.lastValue !== null && reg.lastValue !== undefined) {
            const num = parseFloat(String(reg.lastValue));
            if (!Number.isNaN(num)) {
              readings.push({ deviceId: device.id, registerId: reg.id, value: num });
            }
          }
        }
        if (readings.length > 0) await storage.addSensorReadings(readings);
        const baseProfile = profiles.find(p => p.schemaType === "base_profile" && p.enabled)
          ?? profiles.find(p => p.schemaType === "base_profile");
        if (baseProfile?.enabled) {
          await storage.addBaseProfileReading(createBaseHistoryReading(
            device.id, baseProfile, registers, freshSensors, actualRegisters,
            STALE_SENSOR_THRESHOLD_MS, hitzeschutzStandby.get(device.id) === true, nowMs,
          ));
        }
        await storage.pruneOldSensorReadings(50);
        await storage.pruneOldBaseProfileReadings(50);
        lastSensorRecordedAt.set(device.id, nowMs);
      }
    }
  } catch (error) {
    console.error("[Automation] Cycle error:", error);
  }
}

async function seedProfileLastActionFromDb(): Promise<void> {
  try {
    const devices = await storage.getDevices();
    for (const device of devices) {
      const profiles = await storage.getControlProfiles(device.id);
      for (const profile of profiles) {
        if (profileLastAction.has(profile.id)) continue;
        const lastLog = await storage.getLastSuccessfulControlAction(profile.id);
        if (!lastLog || !lastLog.actionTaken || !lastLog.timestamp) continue;
        const match = lastLog.actionTaken.match(/=(\d+(?:\.\d+)?)(%)?$/);
        if (!match) continue;
        const value = Number(match[1]);
        const unit: FanControlMode = match[2] === "%" || (lastLog.actionTaken.startsWith("fan_speed=") && value > 3)
          ? "percent"
          : "stages";
        const ts = new Date(lastLog.timestamp).getTime();
        if (!isNaN(value) && !isNaN(ts)) {
          profileLastAction.set(profile.id, { value, unit, ts });
          const ageMin = Math.round((Date.now() - ts) / 60_000);
          console.log(`[Automation] Hold-time restored for profile ${profile.id}: value=${value}${unit === "percent" ? "%" : ""}, age=${ageMin}min`);
        }
      }
    }
  } catch (err) {
    console.error("[Automation] Failed to restore hold-time state from DB:", err);
  }
}

export async function startAutomationEngine() {
  if (automationInterval) return;
  console.log(`[Automation] Engine started, checking every ${POLL_INTERVAL_MS / 1000}s`);

  // Restore hold-time state from DB so a server restart does not reset
  // profileLastAction — a profile that was last set 2 min ago will continue
  // to respect its holdMinutes window instead of firing immediately.
  await seedProfileLastActionFromDb();
  await storage.pruneControlLogs();

  // Initialize MQTT connection and discovery
  try {
    await connectMqtt();
    if (isMqttConnected()) {
      await setupCommandHandlers();
      const devices = await storage.getDevices();
      for (const device of devices) {
        if (device.isConnected) {
          await discoverDevice(device.id);
        }
      }
      mqttInitialized = true;
    }
  } catch (err) {
    console.log("[Automation] MQTT not available, continuing without MQTT Discovery");
  }

  // Use a setTimeout chain instead of setInterval so that a slow cycle
  // (Modbus timeout, HA API delay, DB pressure) can never overlap with the
  // next one. setInterval fires every 10 s regardless of whether the previous
  // invocation has finished — two concurrent cycles both see
  // profileLastAction.get() === undefined and write the same fan speed
  // repeatedly, wasting Modbus bandwidth and defeating the skip/hold logic.
  //
  // Safety net: if a cycle hangs indefinitely (e.g. jsmodbus request waits
  // forever for a response that never arrives because the S21 is frozen),
  // the entire automation loop would stall because scheduleNextCycle's
  // finally block only runs after the cycle resolves. A 60-second hard
  // timeout breaks the deadlock: it force-closes all Modbus sockets (which
  // makes the pending request throw immediately) and schedules the next
  // cycle. Without this, one stuck TCP read could silence the automation
  // for hours.
  const CYCLE_TIMEOUT_MS = 60_000;
  async function scheduleNextCycle() {
    if (!automationRunning) return; // engine was stopped
    try {
      let timedOut = false;
      const cycleTimeout = new Promise<void>((_, reject) =>
        setTimeout(() => {
          timedOut = true;
          reject(new Error("Automation cycle timed out after 60 s"));
        }, CYCLE_TIMEOUT_MS)
      );
      await Promise.race([runAutomationCycle(), cycleTimeout]);
      if (timedOut) {
        // Force-close all Modbus sockets so any in-flight jsmodbus requests
        // throw immediately rather than continuing to hold up the lock chain.
        const devices = await storage.getDevices();
        for (const d of devices) closeConnection(d.id);
      }
    } catch (e: any) {
      console.error("[Automation] Cycle error/timeout:", e.message);
      // Force-close Modbus connections to unblock any hung requests.
      try {
        const devices = await storage.getDevices();
        for (const d of devices) closeConnection(d.id);
      } catch (_) {}
    } finally {
      if (automationRunning) {
        automationInterval = setTimeout(scheduleNextCycle, POLL_INTERVAL_MS);
      }
    }
  }

  automationRunning = true;
  await scheduleNextCycle();
}

async function evaluateControlProfile(
  deviceId: number,
  profile: any,
  registers: any[],
  externalSensors: any[]
): Promise<void> {
  try {
    const params = profile.parameters;
    let result: ControlResult | null = null;
    const now = new Date();
    const currentTime = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;

    // Resolve sensor values via the central helper, which uses substring matching
    // against the device registers (e.g. "Temperature - Outdoor"). External sensors
    // only override when the profile explicitly opted in; otherwise device registers
    // are used. If no real value is available we keep null and the profile does NOT
    // act – never fabricate temperatures, which would defeat the smart safeguards.
    const useExt = params?.useExternalSensors === true;
    const extSensors = useExt ? externalSensors : undefined;
    const controlType = profile.schemaType || profile.controlType;

    // Per-type sensor overrides are stored in params.sensorMappings as { [measurementKey]: sensorId }
    // The user can pin a specific external sensor per measurement type in the UI.
    // Falling back to undefined lets getSensorValue auto-detect the best match.
    const mappings: Record<string, number> = (useExt && params?.sensorMappings) ? params.sensorMappings : {};
    const pinned = (type: string): number | undefined => mappings[type] || undefined;

    const valueFor = async (type: "indoor_temp" | "outdoor_temp" | "humidity" | "co2") =>
      controlType === "base_profile"
        ? resolveBaseSensor(type, params?.sensorSources?.[type], registers, externalSensors, STALE_SENSOR_THRESHOLD_MS)
        : getSensorValue(registers, type, extSensors, pinned(type));
    const indoorTemp = await valueFor("indoor_temp");
    const outdoorTemp = await valueFor("outdoor_temp");
    const humidity = await valueFor("humidity");
    const co2 = await valueFor("co2");
    let airQualityIncrease = false;

    // Evaluate based on control type
    switch (controlType) {
      case "base_profile": {
        const evaluated = await runBaseProfile(profile.id, deviceId, params, indoorTemp, outdoorTemp, co2, humidity, baseAirDemand.get(profile.id));
        result = evaluated.result;
        baseAirDemand.set(profile.id, evaluated.demand);
        const parsedBase = baseParametersSchema.parse(params);
        const airTarget = mapDemandTierToOutput(Math.max(evaluated.demand.co2, evaluated.demand.humidity), parsedBase);
        const lastAction = profileLastAction.get(profile.id);
        const lastComparable = lastAction && (lastAction.unit ?? "stages") === (result.fanUnit ?? "stages")
          ? lastAction.value : 0;
        airQualityIncrease = airTarget > lastComparable;
        if (result.reason.includes("WARNUNG:")) console.warn(`[Control] ${result.reason}`);
        break;
      }
      case "temperature_control": {
        if (indoorTemp !== null) {
          result = await runTemperatureControl(profile.id, deviceId, params, indoorTemp);
        }
        break;
      }
      case "humidity_control": {
        if (humidity !== null) {
          result = await runHumidityControl(profile.id, deviceId, params, humidity);
        }
        break;
      }
      case "co2_control": {
        if (co2 !== null) {
          result = await runCo2Control(profile.id, deviceId, params, co2);
        }
        break;
      }
      case "summer_winter": {
        if (outdoorTemp !== null && indoorTemp !== null) {
          result = await runSummerWinterControl(profile.id, deviceId, params, outdoorTemp, indoorTemp);
        }
        break;
      }
      case "night_setback": {
        if (indoorTemp !== null) {
          result = await runNightSetback(profile.id, deviceId, params, indoorTemp, currentTime);
        }
        break;
      }
      case "weather_compensated": {
        if (outdoorTemp !== null && indoorTemp !== null) {
          result = await runWeatherCompensated(profile.id, deviceId, params, outdoorTemp, indoorTemp, co2, humidity);
        }
        break;
      }
      default:
        break;
    }

    // Diagnostic: always log what the profile computed so the HA add-on log
    // shows exactly which values and decision path were taken each cycle.
    console.log(
      `[Control] Profile ${profile.id} (${controlType}): ` +
      `outdoor=${outdoorTemp?.toFixed(1) ?? "null"}, indoor=${indoorTemp?.toFixed(1) ?? "null"}, ` +
      `co2=${co2?.toFixed(0) ?? "null"}, humidity=${humidity?.toFixed(1) ?? "null"}, ` +
      `result=${result?.actionType ?? "null"}=${result?.value ?? "null"}, last=${profileLastAction.get(profile.id)?.value ?? "—"}`
    );

    if (result) {
      const fanUnit: FanControlMode = result.fanUnit ?? "stages";
      if (result.actionType === "fan_speed" && fanUnit === "percent") {
        const bounds = getFanPercentBounds(registers);
        const clamped = clampFanPercent(result.value, bounds);
        if (clamped !== result.value) {
          result = { ...result, value: clamped };
        }
      }
      const requestedValue = result.value;
      const holdMs = Math.max(0, (Number(params?.holdMinutes ?? 5)) * 60_000);
      const last = profileLastAction.get(profile.id);
      const lastUnit: FanControlMode = last?.unit ?? "stages";
      const sameUnit = last !== undefined && lastUnit === fanUnit;
      const now = Date.now();

      // Hysteresis deadband: if the measured value is within ±hysteresis of
      // the setpoint, treat the computed output as unchanged (keep last fan
      // speed) to avoid chasing small temperature/humidity fluctuations.
      const hysteresis = Number(params?.hysteresis ?? 0);
      let hysteresisSkip = false;
      let hysteresisMeasured: number | null = null;
      let hysteresisSetpoint: number | null = null;
      if (hysteresis > 0 && last !== undefined && sameUnit) {
        switch (controlType) {
          case "temperature_control":
            hysteresisMeasured = indoorTemp; hysteresisSetpoint = Number(params?.setpoint ?? 0); break;
          case "humidity_control":
            hysteresisMeasured = humidity; hysteresisSetpoint = Number(params?.setpoint ?? 0); break;
          case "co2_control":
            hysteresisMeasured = co2; hysteresisSetpoint = Number(params?.setpoint ?? 0); break;
        }
        if (hysteresisMeasured !== null && hysteresisSetpoint !== null &&
            Math.abs(hysteresisMeasured - hysteresisSetpoint) < hysteresis) {
          // Force result back to the last known value to prevent a write.
          result = { ...result, value: last.value };
          hysteresisSkip = true;
        }
      }

      // Skip redundant writes: if the computed value hasn't changed AND the
      // device register confirms the same value, skip. But if an external
      // action (boost rule, manual HA override, MQTT command) has changed the
      // actual fan speed since the automation last wrote, we must correct it
      // — even when the automation's own desired value hasn't moved.
      const fanStageReg = (registers as any[]).find(isFanStageRegister);
      const manualFanReg = (registers as any[]).find(isManualFanPercentRegister);
      const actionReg = result.actionType === "fan_speed"
        ? (fanUnit === "percent" ? manualFanReg : fanStageReg)
        : result.actionType === "mode"
        ? (registers as any[]).find((r: any) => r.name.includes("Operation Mode"))
        : result.actionType === "standby"
        ? (registers as any[]).find((r: any) => (r.tags ?? []).includes("power") && r.type === "coil")
        : null;
      const deviceActualValue = actionReg?.lastValue !== undefined && actionReg.lastValue !== null
        ? Number(actionReg.lastValue)
        : undefined;
      const stageRegValue = fanStageReg?.lastValue !== undefined && fanStageReg.lastValue !== null
        ? Number(fanStageReg.lastValue)
        : undefined;

      // When a fan_speed action is required, also check whether the power coil
      // is currently off (Hitzeschutz-Standby). Coil values are polled as the
      // string "false" / "true", so Number("false") = NaN — we must match all
      // falsy representations. If the unit is off, treat it as "drift" so the
      // redundancy guard, hold-time, and isStandbyTransition check never block
      // the wake-up write, even when the fan-speed register already shows the
      // target value (which happens when the fan-speed was written during a
      // prior partial wake-up but the coil write was skipped).
      // Seed hitzeschutzStandby from DB on first encounter after a server restart
      // (the Map starts empty, so we use the DB coil value as a one-time initialiser).
      if (result.actionType === "fan_speed" && !hitzeschutzStandby.has(deviceId)) {
        const powerCoilReg = (registers as any[]).find(
          (r: any) => (r.tags ?? []).includes("power") && r.type === "coil"
        );
        const dbCoilIsOff = powerCoilReg != null && (
          powerCoilReg.lastValue === false ||
          powerCoilReg.lastValue === "false" ||
          powerCoilReg.lastValue === "0" ||
          Number(powerCoilReg.lastValue) === 0
        );
        hitzeschutzStandby.set(deviceId, dbCoilIsOff);
      }

      // A unit is "currently off" if we put it into Hitzeschutz standby and
      // haven't confirmed a successful wakeup yet. We use the in-memory flag
      // rather than powerReg.lastValue because the S21's System State coil
      // frequently times out on reads — the DB stays stale at "1" (on) after
      // our wakeup write was acknowledged at protocol level but not physically
      // executed, making powerReg.lastValue an unreliable signal.
      const unitCurrentlyOff =
        result.actionType === "fan_speed" &&
        hitzeschutzStandby.get(deviceId) === true;

      // Device has drifted from what automation last wrote → must re-write.
      // A powered-off unit needing fan_speed also counts as drift so that the
      // wake-up coil write bypasses the redundancy guard and hold-time.
      const fanModeDrifted =
        result.actionType === "fan_speed" && fanUnit === "percent"
        && stageRegValue !== undefined && stageRegValue !== S21_MANUAL_SPEED_MODE;
      const deviceDrifted =
        fanModeDrifted ||
        (deviceActualValue !== undefined && deviceActualValue !== result.value) ||
        unitCurrentlyOff;

      const observedResult = result;
      const observe = (
        outcome: ControlDecision["outcome"],
        effectiveValue: number | null,
        detail: string | null = null,
      ) => {
        if (observedResult.actionType !== "fan_speed" && observedResult.actionType !== "standby") return;
        recordControlDecision({
          deviceId, profileId: profile.id, profileName: profile.name,
          actionType: observedResult.actionType, requestedValue, effectiveValue,
          fanUnit: observedResult.actionType === "fan_speed" ? fanUnit : undefined,
          reason: observedResult.reason, outcome, detail,
        });
      };

      if (sameUnit && result.value === last!.value && !deviceDrifted) {
        observe("unchanged", result.value, hysteresisSkip
          ? `Hysterese aktiv – ${formatFanValue(last!.value, fanUnit)} wird beibehalten.` : null);
        if (hysteresisSkip && hysteresisMeasured !== null && hysteresisSetpoint !== null) {
          await storage.createControlLog({
            profileId: profile.id,
            deviceId: deviceId,
            controlType: controlType,
            measuredValue: result.actionType === "fan_speed" ? (indoorTemp ?? 0) : (outdoorTemp ?? 0),
            setpointValue: params?.setpoint || 0,
            actionTaken: `${result.actionType}=〜`,
            success: true,
            message: `Hysterese aktiv – Messwert ${hysteresisMeasured.toFixed(1)} liegt innerhalb ±${hysteresis} des Sollwerts ${hysteresisSetpoint} (${formatFanValue(last!.value, fanUnit)} beibehalten)`,
          });
        }
        return;
      }

      // If the device drifted but we're still within hold-time, correct the
      // device immediately (don't let a boost/manual override persist forever).
      // If there's no drift, the normal hold-time logic below applies.
      if (deviceDrifted) {
        console.log(`[Automation] Profile ${profile.id}: device drifted to ${deviceActualValue} (mode=${stageRegValue}), automation wants ${result.value}${fanUnit === "percent" ? "%" : ""} – correcting`);
      }

      // Hold-time (Mindesthaltedauer): after any fan-speed change, discard
      // subsequent changes until holdMinutes have elapsed. This prevents rapid
      // 1→2→1→2 oscillation when temperatures hover near a threshold.
      // Exception 1: if the device was overridden externally (deviceDrifted), skip
      // the hold-time and correct the device immediately so the automation stays
      // in control — a boost rule or manual HA command must not persist forever.
      // Exception 2: standby transitions (entering OR exiting Hitzeschutz-Standby)
      // must always respond immediately — heat protection cannot wait 10 minutes.
      const isStandbyTransition =
        result.actionType === "standby" ||            // entering standby
        (last !== undefined && last.value === 0 && result.actionType === "fan_speed"); // waking up
      if (!deviceDrifted && !isStandbyTransition && !airQualityIncrease && sameUnit && holdMs > 0 && (now - last!.ts) < holdMs) {
        const remainingMin = Math.ceil((holdMs - (now - last!.ts)) / 60_000);
        observe("held", last!.value,
          `Haltezeit aktiv – noch ${remainingMin} Min.; ${formatFanValue(last!.value, fanUnit)} bleibt, ${formatFanValue(result.value, fanUnit)} angefordert.`);
        await storage.createControlLog({
          profileId: profile.id,
          deviceId: deviceId,
          controlType: controlType,
          measuredValue: result.actionType === "fan_speed" ? (indoorTemp ?? 0) : (outdoorTemp ?? 0),
          setpointValue: params?.roomSetpoint ?? params?.setpoint ?? 0,
          actionTaken: `${result.actionType}=⏸`,
          success: true,
          message: `Haltezeit aktiv – noch ${remainingMin} Min. bis nächste Änderung (${formatFanValue(last!.value, fanUnit)} → ${formatFanValue(result.value, fanUnit)} angefordert)`,
        });
        return;
      }

      // Execute the control action
      const actionResult = await withModbusWriteContext({
        // Check inside the Modbus queue too: a user command may arrive while
        // the control result is awaiting a connection or another transaction.
        allowed: controlType === "base_profile"
          ? () => !manualOverrides.status(deviceId).active : undefined,
      }, () => executeControlAction(deviceId, result!));
      observe(actionResult.success ? "applied" : "failed",
        actionResult.success ? result.value : null, actionResult.message);
      // Only record the last action when the write actually succeeded.
      // A failed write must NOT advance the hold-time clock — the engine
      // should retry the same change on the very next cycle instead of
      // being locked out for holdMinutes after a transient Modbus error.
      if (actionResult.success) {
        profileLastAction.set(profile.id, { value: result.value, unit: fanUnit, ts: now });
      }

      // Log control action
      await storage.createControlLog({
        profileId: profile.id,
        deviceId: deviceId,
        controlType: controlType,
        measuredValue: result.actionType === "fan_speed" ? (indoorTemp ?? 0) : (outdoorTemp ?? 0),
        setpointValue: params?.roomSetpoint ?? params?.setpoint ?? 0,
        actionTaken: `${result.actionType}=${result.value}${result.actionType === "fan_speed" && fanUnit === "percent" ? "%" : ""}`,
        success: actionResult.success,
        message: `${result.reason} → ${actionResult.message}`,
      });

      // Publish control state to MQTT
      if (isMqttConnected()) {
        const topic = `blauberg/${deviceId}/control/${controlType}`;
        const payload = JSON.stringify({
          value: result.value,
          reason: result.reason,
          timestamp: new Date().toISOString(),
        });
        try {
          const mqttClient = await import("./mqtt-client");
          const mqttClientInstance = mqttClient.getMqttClient();
          if (mqttClientInstance) {
            mqttClientInstance.publish(topic, payload, { qos: 1, retain: false });
          }
        } catch (e) {
          // MQTT publish failed silently
        }
      }
    }
  } catch (error) {
    console.error(`[Control] Profile ${profile.id} error:`, error);
  }
}

async function executeControlAction(
  deviceId: number,
  result: ControlResult
): Promise<{ success: boolean; message: string }> {
  try {
    const device = await storage.getDevice(deviceId);
    if (!device) {
      return { success: false, message: "Device not found" };
    }

    const client = await getModbusClient(deviceId, device.ip, device.port, device.slaveId);
    if (!client) {
      return { success: false, message: "No Modbus client" };
    }

    const registers = await storage.getRegisters(deviceId);

    if (result.actionType === "standby") {
      // Hitzeschutz-Standby: Anlage über den System-State-Coil ausschalten.
      const powerReg = registers.find(
        (r) => (r.tags ?? []).includes("power") && r.type === "coil"
      );
      if (powerReg) {
        await client.writeSingleCoil(powerReg.address, false);
        await storage.updateRegisterValue(powerReg.id, 0);
        // Mark this device as in standby so the fan_speed wakeup path
        // doesn't rely on reading the coil back (which often times out on S21).
        hitzeschutzStandby.set(deviceId, true);
        return { success: true, message: "Anlage auf Standby (Hitzeschutz aktiv)" };
      }
      return { success: false, message: "Power-Register (System State Coil) nicht gefunden" };

    } else if (result.actionType === "fan_speed") {
      const messages: string[] = [];

      // Wiederanlauf: wenn die Anlage durch Hitzeschutz-Standby ausgeschaltet wurde
      // und jetzt wieder Lüftung benötigt wird (CO₂/Feuchte-Override oder Außentemp.
      // gesunken), schalten wir die Anlage erst wieder ein, bevor wir die Stufe setzen.
      // We use hitzeschutzStandby (in-memory) instead of powerReg.lastValue because
      // System State coil reads time out frequently on the S21, leaving the DB stale.
      const powerReg = registers.find(
        (r) => (r.tags ?? []).includes("power") && r.type === "coil"
      );
      const needsWakeup = hitzeschutzStandby.get(deviceId) === true
        || (powerReg != null && ["0", "false"].includes(String(powerReg.lastValue)));
      if (needsWakeup && powerReg) {
        await client.writeSingleCoil(powerReg.address, true);
        await storage.updateRegisterValue(powerReg.id, 1);
        // Clear the standby flag — the unit has been commanded to wake up.
        hitzeschutzStandby.set(deviceId, false);
        messages.push("Anlage eingeschaltet (Hitzeschutz beendet)");
      }

      if (result.fanUnit === "percent") {
        const { percent } = await writeFanPercent(client, deviceId, registers, result.value, {
          afterWrite: (pct) => manualOverrides.ownFan(deviceId, pct, "percent"),
        });
        messages.push(`Lüfterleistung: ${percent} %`);
      } else {
        const fanReg = registers.find(isFanStageRegister);
        if (fanReg) {
          const { stage } = await writeFanStage(client, deviceId, registers, result.value, {
            afterWrite: (st) => manualOverrides.ownFan(deviceId, st, "stages"),
          });
          messages.push(`Lüfterstufe: ${stage}`);
        }
      }

      // Optionaler Raum-Sollwert für das Heizregister (HR_SetTEMP, 15–30 °C).
      // WICHTIG: vor dem Betriebsmodus schreiben, damit das Heizregister niemals mit
      // einem veralteten Sollwert anläuft.
      if (typeof result.setpointTemp === "number") {
        const setReg = registers.find((r) => r.name.includes("Temperature Setpoint"));
        if (setReg) {
          const setValue = Math.max(15, Math.min(30, Math.round(result.setpointTemp)));
          await client.writeSingleRegister(setReg.address, setValue);
          await storage.updateRegisterValue(setReg.id, setValue);
          messages.push(`Sollwert: ${setValue}°C`);
        }
      }

      // Optionaler Betriebsmodus (z. B. Heizung) – nur wenn die Regelung ihn vorgibt.
      if (typeof result.mode === "number") {
        const modeReg = registers.find((r) => r.name.includes("Operation Mode"));
        if (modeReg) {
          const modeValue = Math.max(0, Math.min(3, Math.round(result.mode)));
          await client.writeSingleRegister(modeReg.address, modeValue);
          await storage.updateRegisterValue(modeReg.id, modeValue);
          const modeLabels = ["Lüftung", "Heizung", "Kühlung", "Auto"];
          messages.push(`Modus: ${modeLabels[modeValue] ?? modeValue}`);
        }
      }

      if (messages.length > 0) {
        return { success: true, message: messages.join(", ") };
      }
    } else if (result.actionType === "mode") {
      const modeReg = registers.find((r) => r.name.includes("Operation Mode"));
      if (modeReg) {
        await client.writeSingleRegister(modeReg.address, result.value);
        await storage.updateRegisterValue(modeReg.id, result.value);
        return { success: true, message: `Betriebsmodus: ${result.value}` };
      }
    }

    return { success: false, message: `Aktion nicht unterstützt: ${result.actionType}` };
  } catch (error: any) {
    return { success: false, message: error.message };
  }
}

export function stopAutomationEngine() {
  automationRunning = false;
  if (automationInterval) {
    clearTimeout(automationInterval);
    automationInterval = null;
    console.log("[Automation] Engine stopped");
  }
}

export async function startManualBoost(deviceId: number): Promise<void> {
  if (manualOverrides.status(deviceId).boostSource === "hardware") {
    throw new Error("Geräte-Boost ist bereits aktiv");
  }
  const device = await storage.getDevice(deviceId);
  if (!device) throw new Error("Anlage nicht gefunden");
  const registers = await storage.getRegisters(deviceId);
  const fan = registers.find(r => r.name === "Fan Speed" && r.isWritable);
  if (!fan) throw new Error("Lüfterstufen-Register fehlt");
  const power = registers.find(r => r.type === "coil" && (r.tags ?? []).includes("power"));
  const client = await getModbusClient(device.id, device.ip, device.port, device.slaveId);
  if (power && (hitzeschutzStandby.get(deviceId) || ["0", "false"].includes(String(power.lastValue)))) {
    await client.writeSingleCoil(power.address, true);
    hitzeschutzStandby.set(deviceId, false);
    await storage.updateRegisterValue(power.id, 1);
  }
  await withModbusWriteContext({
    allowed: () => manualOverrides.status(deviceId).boostSource !== "hardware",
    afterWrite: () => manualOverrides.startBoost(deviceId),
  }, () => client.writeSingleRegister(fan.address, 3));
  await storage.updateRegisterValue(fan.id, 3);
}
