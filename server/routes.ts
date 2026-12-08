import type { Express } from "express";
import type { Server } from "http";
import { storage } from "./storage";
import { api } from "@shared/routes";
import { z } from "zod";
import { getModbusClient, closeConnection, withModbusWriteContext } from "./lib/modbus";
import { manualOverrides, loadManualOverrides } from "./lib/manual-override";
import { isFanStageRegister, isManualFanPercentRegister } from "@shared/fan-speed";
import { writeFanPercent, writeFanStage } from "./lib/fan-control";
import { pollDeviceRegisters } from "./lib/poll";
import { startSimulator, stopSimulator, getSimulatorStatus } from "./lib/simulator";
import { startAutomationEngine, stopAutomationEngine, startManualBoost } from "./lib/automation";
import { discoverHomeAssistantSensors, getHomeAssistantState, isHomeAssistantAvailable } from "./lib/ha-client";
import { reconcileS21Registers, reconcileAllS21Devices } from "./lib/s21-register-map";
import { isMqttConnected, getMqttError, reconnectMqtt } from "./lib/mqtt-client";
import { getPublicMqttSettings, loadMqttSettings, saveMqttSettings, resetMqttSettings } from "./lib/mqtt-settings";
import { BASE_DEFAULTS, baseParametersSchema, effectiveProfiles } from "./lib/base-profile";
import { latestControlDecision } from "./lib/control-decision";
import { CONTROL_DECISION_STALE_MS } from "@shared/control-decision";
import { compatibleInternal, compatibleExternal, MEASUREMENTS } from "./lib/base-sensors";
import { insertControlProfileSchema } from "@shared/schema";
import { bucketBaseHistory, describeBaseSources, currentBaseReferenceSettings } from "./lib/base-profile-history";
import { deviceConnectionSchema } from "@shared/device-connection";
import { saveDeviceConnection, ConnectionChangeBusy } from "./lib/device-connection";
import { probeDeviceConnection } from "./lib/connection-probe";
import { encodeRegisterValue, repairUnsignedInt16Value } from "./lib/modbus-value";

export async function registerRoutes(
  httpServer: Server,
  app: Express
): Promise<Server> {

  // Bring every device's register map in line with the real S21 hardware
  // BEFORE the automation engine starts polling/writing.
  await reconcileAllS21Devices();
  try {
    const repaired = await storage.repairUnsignedInt16Data();
    if (repaired.updatedReadings > 0 || repaired.updatedRegisters > 0) {
      console.log(
        `[S21] Repaired unsigned int16 values: ${repaired.updatedReadings} sensor readings, ${repaired.updatedRegisters} registers`
      );
    }
  } catch (err) {
    console.error("[S21] Failed to repair unsigned int16 history:", err);
  }
  await loadMqttSettings();
  await loadManualOverrides();

  // Start automation engine on server start
  void startAutomationEngine().catch(error => console.error("[Automation] Start fehlgeschlagen:", error.message));

  // Devices
  app.get(api.devices.list.path, async (req, res) => {
    const devices = await storage.getDevices();
    res.json(devices);
  });

  app.post(api.devices.create.path, async (req, res) => {
    try {
      const input = api.devices.create.input.parse(req.body);
      const device = await storage.createDevice(input);
      
      // Seed the canonical S21 register map (single source of truth).
      await reconcileS21Registers(device.id);

      res.status(201).json(device);
    } catch (err) {
      if (err instanceof z.ZodError) {
        return res.status(400).json({
          message: err.errors[0].message,
          field: err.errors[0].path.join('.'),
        });
      }
      throw err;
    }
  });

  app.get(api.devices.get.path, async (req, res) => {
    const device = await storage.getDevice(Number(req.params.id));
    if (!device) return res.status(404).json({ message: 'Device not found' });
    res.json(device);
  });

  app.put(api.devices.update.path, async (req, res, next) => {
    try {
      const input = api.devices.update.input.parse(req.body);
      const result = await saveDeviceConnection(Number(req.params.id), input, false);
      if (!result) return res.status(404).json({ message: "Gerät nicht gefunden" });
      res.json(result.device);
    } catch (error) {
      if (error instanceof z.ZodError) return res.status(400).json({ message: error.errors[0].message, field: error.errors[0].path.join(".") });
      if (error instanceof ConnectionChangeBusy) return res.status(409).json({ message: error.message });
      next(error);
    }
  });

  app.post('/api/devices/:id/connection-test', async (req, res, next) => {
    try {
      if (!await storage.getDevice(Number(req.params.id))) return res.status(404).json({ message: "Gerät nicht gefunden" });
      const target = deviceConnectionSchema.parse(req.body);
      res.json(await probeDeviceConnection(target));
    } catch (error) {
      if (error instanceof z.ZodError) return res.status(400).json({ message: error.errors[0].message, field: error.errors[0].path.join(".") });
      next(error);
    }
  });

  app.put('/api/devices/:id/connection', async (req, res, next) => {
    try {
      const target = deviceConnectionSchema.parse(req.body);
      const result = await saveDeviceConnection(Number(req.params.id), target, true);
      if (!result) return res.status(404).json({ message: "Gerät nicht gefunden" });
      res.json(result);
    } catch (error) {
      if (error instanceof z.ZodError) return res.status(400).json({ message: error.errors[0].message, field: error.errors[0].path.join(".") });
      if (error instanceof ConnectionChangeBusy) return res.status(409).json({ message: error.message });
      next(error);
    }
  });

  app.delete(api.devices.delete.path, async (req, res) => {
    await storage.deleteDevice(Number(req.params.id));
    res.status(204).send();
  });

  // Registers
  app.get(api.registers.list.path, async (req, res) => {
    const regs = await storage.getRegisters(Number(req.params.id));
    res.json(regs);
  });

  app.post(api.registers.create.path, async (req, res) => {
    const reg = await storage.createRegister({ ...req.body, deviceId: Number(req.params.id) });
    res.status(201).json(reg);
  });

  app.put(api.registers.update.path, async (req, res) => {
    const reg = await storage.updateRegister(Number(req.params.id), req.body);
    res.json(reg);
  });

  app.delete(api.registers.delete.path, async (req, res) => {
    await storage.deleteRegister(Number(req.params.id));
    res.status(204).send();
  });

  // Modbus Operations
  app.post(api.devices.connect.path, async (req, res) => {
    const device = await storage.getDevice(Number(req.params.id));
    if (!device) return res.status(404).json({ message: 'Device not found' });

    try {
      await getModbusClient(device.id, device.ip, device.port, device.slaveId);
      await storage.updateDevice(device.id, { isConnected: true, lastSeen: new Date() });
      res.json({ success: true, message: "Connected successfully" });
    } catch (error: any) {
      await storage.updateDevice(device.id, { isConnected: false });
      res.status(500).json({ success: false, message: error.message });
    }
  });

  // Force-reconnect: destroy any cached zombie client, then do a full poll.
  // Lets the user recover without restarting the S21 hardware.
  app.post('/api/devices/:id/reconnect', async (req, res) => {
    const device = await storage.getDevice(Number(req.params.id));
    if (!device) return res.status(404).json({ message: 'Device not found' });

    closeConnection(device.id);
    const result = await pollDeviceRegisters(device.id);
    if (result.success) {
      res.json({ success: true, message: "Verbindung erfolgreich wiederhergestellt" });
    } else {
      res.status(500).json({ success: false, message: result.message ?? "Reconnect fehlgeschlagen" });
    }
  });

  app.post(api.devices.poll.path, async (req, res) => {
    const device = await storage.getDevice(Number(req.params.id));
    if (!device) return res.status(404).json({ message: 'Device not found' });

    const result = await pollDeviceRegisters(device.id);
    if (result.success) {
      res.json({ success: true, message: "Poll complete" });
    } else {
      res.status(500).json({ success: false, message: result.message });
    }
  });

  app.post(api.registers.write.path, async (req, res) => {
    const regId = Number(req.params.id);
    const register = await storage.getRegister(regId);
    if (!register) return res.status(404).json({ message: 'Register not found' });

    const device = await storage.getDevice(register.deviceId);
    if (!device) return res.status(404).json({ message: 'Device not found' });

    try {
      const client = await getModbusClient(device.id, device.ip, device.port, device.slaveId);
      let value = req.body.value;

      if (register.type === 'holding') {
        let valToPush = Number(value);
        if (Number.isNaN(valToPush)) {
          return res.status(400).json({ message: "Value must be a number" });
        }
        if (isManualFanPercentRegister(register)) {
          const allRegisters = await storage.getRegisters(device.id);
          const { percent } = await writeFanPercent(client, device.id, allRegisters, valToPush, {
            afterWrite: (pct) => manualOverrides.manual(device.id, pct, "app", Date.now(), "percent"),
          });
          return res.json({ success: true, value: percent });
        }
        if (isFanStageRegister(register)) {
          const allRegisters = await storage.getRegisters(device.id);
          const { stage } = await writeFanStage(client, device.id, allRegisters, valToPush, {
            afterWrite: (st) => manualOverrides.manual(device.id, st, "app", Date.now(), "stages"),
          });
          return res.json({ success: true, value: stage });
        }
        valToPush = encodeRegisterValue(valToPush, register.dataType, register.scale);
        await withModbusWriteContext({}, () => client.writeSingleRegister(register.address, valToPush));
      } else if (register.type === 'coil') {
        const val = value === true || value === 1 || value === '1' || value === 'true';
        value = val;
        await client.writeSingleCoil(register.address, val);
      } else {
        return res.status(400).json({ message: "Register type not writable" });
      }

      await storage.updateRegisterValue(regId, value);
      res.json({ success: true, value });
    } catch (error: any) {
      res.status(500).json({ success: false, message: error.message });
    }
  });

  // Simulator routes
  app.post('/api/simulator/start', async (req, res) => {
    try {
      const port = await startSimulator(req.body?.port ?? 5502);
      res.json({ success: true, port, message: 'Simulator started' });
    } catch (error: any) {
      res.status(500).json({ success: false, message: error.message });
    }
  });

  app.post('/api/simulator/stop', async (req, res) => {
    try {
      stopSimulator();
      res.json({ success: true, message: 'Simulator stopped' });
    } catch (error: any) {
      res.status(500).json({ success: false, message: error.message });
    }
  });

  app.get('/api/simulator/status', async (req, res) => {
    res.json({ running: getSimulatorStatus() });
  });

  // Automation Rules
  app.get('/api/devices/:id/rules', async (req, res) => {
    const rules = await storage.getAutomationRules(Number(req.params.id));
    res.json(rules);
  });

  // Hardware only supports fan speed levels 1-3 (Blauberg S21). Clamp any
  // fan_speed actionValue at the API boundary so no automation rule can be
  // created or updated with an unsupported speed of 4 or 5.
  function clampRuleFanSpeedActionValue(body: any) {
    if (body && body.actionType === "fan_speed" && body.actionValue !== undefined) {
      const clamped = Math.max(1, Math.min(3, Math.round(Number(body.actionValue))));
      return { ...body, actionValue: clamped };
    }
    return body;
  }

  // Same 1-3 hardware limit applies to control profile parameters. Freeform
  // number fields in a profile's `parameters` JSON must be clamped here so a
  // stored profile can never persist an unsupported fan speed (e.g. 4 or 5),
  // even though the control engine also clamps at final hardware write time.
  const FAN_SPEED_PARAM_KEYS = [
    "baseFanSpeed",
    "activeFanSpeed",
    "maxFanSpeed",
    "heaterFanSpeed",
    "fanSpeedDay",
    "fanSpeedNight",
    "outputMin",
    "outputMax",
  ];
  function clampProfileFanSpeedParams(body: any) {
    if (!body || typeof body.parameters !== "object" || body.parameters === null) {
      return body;
    }
    const parameters = { ...body.parameters };
    for (const key of FAN_SPEED_PARAM_KEYS) {
      if (parameters[key] !== undefined && parameters[key] !== null && parameters[key] !== "") {
        parameters[key] = Math.max(1, Math.min(3, Math.round(Number(parameters[key]))));
      }
    }
    return { ...body, parameters };
  }

  app.post('/api/devices/:id/rules', async (req, res) => {
    try {
      const rule = await storage.createAutomationRule({
        ...clampRuleFanSpeedActionValue(req.body),
        deviceId: Number(req.params.id),
      });
      res.status(201).json(rule);
    } catch (err) {
      if (err instanceof z.ZodError) {
        return res.status(400).json({ message: err.errors[0].message });
      }
      throw err;
    }
  });

  app.put('/api/rules/:id', async (req, res) => {
    const rule = await storage.updateAutomationRule(Number(req.params.id), clampRuleFanSpeedActionValue(req.body));
    res.json(rule);
  });

  app.delete('/api/rules/:id', async (req, res) => {
    await storage.deleteAutomationRule(Number(req.params.id));
    res.status(204).send();
  });

  // Automation Logs
  app.get('/api/devices/:id/logs', async (req, res) => {
    const logs = await storage.getAutomationLogs(Number(req.params.id), 50);
    res.json(logs);
  });

  // External Sensors
  app.get('/api/devices/:id/external-sensors', async (req, res) => {
    const sensors = await storage.getExternalSensors(Number(req.params.id));
    res.json(sensors);
  });

  app.post('/api/devices/:id/external-sensors', async (req, res) => {
    try {
      const sensor = await storage.createExternalSensor({
        ...req.body,
        deviceId: Number(req.params.id),
      });
      res.status(201).json(sensor);
    } catch (err) {
      if (err instanceof z.ZodError) {
        return res.status(400).json({ message: err.errors[0].message });
      }
      throw err;
    }
  });

  app.put('/api/external-sensors/:id', async (req, res) => {
    const sensor = await storage.updateExternalSensor(Number(req.params.id), req.body);
    res.json(sensor);
  });

  app.delete('/api/external-sensors/:id', async (req, res) => {
    await storage.deleteExternalSensor(Number(req.params.id));
    res.status(204).send();
  });

  app.post('/api/external-sensors/:id/value', async (req, res) => {
    const sensor = await storage.getExternalSensor(Number(req.params.id));
    if (!sensor) return res.status(404).json({ message: 'Sensor not found' });
    await storage.updateExternalSensorValue(Number(req.params.id), req.body.value);
    res.json({ success: true });
  });

  // === Home Assistant Integration ===
  // Check if HA is available
  app.get('/api/ha/status', async (req, res) => {
    const available = await isHomeAssistantAvailable();
    res.json({ available, mode: process.env.SUPERVISOR_TOKEN ? 'supervisor' : 'standalone' });
  });

  // Discover HA sensors
  app.get('/api/ha/sensors', async (req, res) => {
    const discovered = await discoverHomeAssistantSensors();
    res.json(discovered);
  });

  // Auto-import HA sensor into external_sensors
  app.post('/api/devices/:id/external-sensors/ha-import', async (req, res) => {
    try {
      const { entityId, sensorType, name } = req.body;
      const deviceId = Number(req.params.id);

      // Get current value from HA
      const haState = await getHomeAssistantState(entityId);
      const lastValue = haState?.state || null;
      const unit = haState?.attributes?.unit_of_measurement || "";

      const sensor = await storage.createExternalSensor({
        name: name || entityId,
        sourceType: "homeassistant",
        entityId,
        sensorType,
        deviceId,
        unit,
        lastValue: lastValue ? String(lastValue) : null,
      });

      res.status(201).json(sensor);
    } catch (err) {
      if (err instanceof z.ZodError) {
        return res.status(400).json({ message: err.errors[0].message });
      }
      throw err;
    }
  });

  // Sync all HA-linked sensors with current values
  app.post('/api/devices/:id/external-sensors/sync', async (req, res) => {
    const sensors = await storage.getExternalSensors(Number(req.params.id));
    let updated = 0;

    for (const sensor of sensors) {
      if (sensor.sourceType !== 'homeassistant' || !sensor.entityId) continue;
      const haState = await getHomeAssistantState(sensor.entityId);
      if (haState && haState.state) {
        await storage.updateExternalSensorValue(sensor.id, haState.state);
        updated++;
      }
    }

    res.json({ synced: updated });
  });

  // === Control Profiles (Regulation Schemas) ===
  async function validateBaseParameters(deviceId: number, parameters: unknown) {
    const p = baseParametersSchema.parse(parameters);
    const [registers, sensors] = await Promise.all([
      storage.getRegisters(deviceId), storage.getExternalSensors(deviceId),
    ]);
    for (const type of MEASUREMENTS) {
      const source = p.sensorSources[type] || "internal";
      if (source === "internal") continue;
      const [kind, id] = source.split(":");
      const valid = kind === "internal"
        ? registers.some(r => r.id === Number(id) && compatibleInternal(r, type))
        : sensors.some(s => s.id === Number(id) && compatibleExternal(s, type));
      if (!valid) throw new z.ZodError([{ code: "custom", path: ["sensorSources", type], message: "Sensor gehört nicht zu diesem Gerät oder passt nicht zum Messwert." }]);
    }
    return p;
  }

  // List control profiles for a device
  app.get('/api/devices/:id/control-decision', async (req, res, next) => {
    try {
      const deviceId = Number(req.params.id);
      if (!Number.isInteger(deviceId) || deviceId <= 0) return res.status(400).json({ message: "Ungültige Geräte-ID" });
      const device = await storage.getDevice(deviceId);
      if (!device) return res.status(404).json({ message: "Anlage nicht gefunden" });
      const profiles = effectiveProfiles(await storage.getControlProfiles(deviceId));
      res.setHeader("Cache-Control", "no-store");
      res.json({
        decision: latestControlDecision(deviceId, profiles.map(profile => profile.id)),
        staleAfterMs: CONTROL_DECISION_STALE_MS,
      });
    } catch (error) { next(error); }
  });

  app.all(['/api/devices/:id/manual-override', '/api/devices/:id/manual-override/:action'], async (req, res, next) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ message: "Ungültige Geräte-ID" });
      if (!await storage.getDevice(id)) return res.status(404).json({ message: "Anlage nicht gefunden" });
      if (req.method === "PUT" && !req.params.action) {
        const { durationMinutes } = z.object({ durationMinutes: z.number().int().min(1).max(240) }).parse(req.body);
        await manualOverrides.configure(id, durationMinutes);
      } else if (req.method === "POST" && req.params.action === "resume") {
        await manualOverrides.resume(id);
      } else if (req.method === "POST" && req.params.action === "boost") {
        await startManualBoost(id);
      } else if (req.method === "POST" && req.params.action === "stop-boost") {
        await manualOverrides.stopBoost(id);
      } else if (req.method !== "GET" || req.params.action) {
        return res.status(405).json({ message: "Methode nicht erlaubt" });
      }
      res.setHeader("Cache-Control", "no-store");
      res.json(manualOverrides.status(id));
    } catch (error) {
      if (error instanceof z.ZodError) return res.status(400).json({ message: "Dauer muss zwischen 1 und 240 Minuten liegen." });
      next(error);
    }
  });

  app.get('/api/devices/:id/control-profiles', async (req, res) => {
    const profiles = await storage.getControlProfiles(Number(req.params.id));
    res.json(profiles);
  });

  // Create a control profile
  app.post('/api/devices/:id/control-profiles', async (req, res) => {
    try {
      const body = req.body;
      // Derive schemaType from controlType if not provided
      const schemaType = body.schemaType || body.controlType || "temperature_control";
      const parsed = insertControlProfileSchema.parse(clampProfileFanSpeedParams({
        ...body,
        schemaType,
        deviceId: Number(req.params.id),
      }));
      if (schemaType === "base_profile") parsed.parameters = await validateBaseParameters(parsed.deviceId, parsed.parameters);
      const profile = await storage.createControlProfile(parsed);
      res.status(201).json(profile);
    } catch (err) {
      if (err instanceof z.ZodError) {
        return res.status(400).json({ message: err.errors[0].message });
      }
      throw err;
    }
  });

  // Update a control profile
  app.put('/api/control-profiles/:id', async (req, res) => {
    try {
      const id = Number(req.params.id);
      const existing = await storage.getControlProfile(id);
      if (!existing) return res.status(404).json({ message: "Profil nicht gefunden." });
      const updates = insertControlProfileSchema.omit({ deviceId: true }).partial().parse(clampProfileFanSpeedParams(req.body));
      if ((updates.schemaType ?? existing.schemaType) === "base_profile") {
        updates.parameters = await validateBaseParameters(existing.deviceId, updates.parameters ?? existing.parameters);
      }
      const profile = await storage.updateControlProfile(id, updates);
      res.json(profile);
    } catch (error) {
      if (error instanceof z.ZodError) return res.status(400).json({ message: error.errors[0].message });
      res.status(500).json({ message: "Profil konnte nicht gespeichert werden." });
    }
  });

  // Delete a control profile
  app.delete('/api/control-profiles/:id', async (req, res) => {
    await storage.deleteControlProfile(Number(req.params.id));
    res.status(204).send();
  });

  // Control profile templates (pre-built schemas)
  app.get('/api/control-profiles/templates', async (req, res) => {
    const templates = {
      base_profile: {
        name: "Grundprofil · Wetter + Raumluft",
        description: "Grundlüftung mit bedarfsgerechter Kühlung, CO₂ und Feuchte. Höchste Lüfterstufe gewinnt; Heizbedarf erhöht die Lüfterstufe nicht. Andere Profile pausieren.",
        defaultParams: BASE_DEFAULTS,
        paramLabels: {
          roomSetpoint: "Raum-Sollwert (°C)",
          comfortBand: "Toleranzband um Sollwert (±°C)",
          minOutdoorDelta: "Min. Differenz Außen/Innen (°C)",
          boostThreshold: "Kühlabweichung für max. Lüftung (°C)",
          baseFanSpeed: "Grundlüftung (Stufe 1–3)",
          activeFanSpeed: "Lüftung beim Kühlen (Stufe 1–3)",
          maxFanSpeed: "Max. Kühl-Lüfterstufe (Stufe 1–3)",
          fanControlMode: "Lüftersteuerung",
          baseFanPercent: "Grundlüftung (%)",
          activeFanPercent: "Aktive Lüftung (%)",
          maxFanPercent: "Maximale Lüftung (%)",
          holdMinutes: "Mindesthaltedauer (Min.)",
          useHeater: "Heizregister nutzen",
          heatProtectionEnabled: "Hitzeschutz aktivieren",
          heatShutdownAbove: "Abschalten ab (°C)",
          co2ControlEnabled: "CO₂-Regelung aktiv",
          co2Setpoint: "CO₂ ab Stufe 2 (ppm)",
          co2BoostThreshold: "CO₂ ab Stufe 3 (ppm)",
          co2Hysteresis: "CO₂-Hysterese (ppm)",
          humidityControlEnabled: "Feuchteregelung aktiv",
          humiditySetpoint: "Feuchte ab Stufe 2 (%)",
          humidityBoostThreshold: "Feuchte ab Stufe 3 (%)",
          humidityHysteresis: "Feuchte-Hysterese (%)",
        },
      },
      temperature_control: {
        name: "Temperaturregelung",
        description: "PID-Regelung der Raumtemperatur über Lüfterstufe",
        defaultParams: {
          setpoint: 22,
          kp: 2.0,
          ki: 0.1,
          kd: 0.5,
          outputMin: 1,
          outputMax: 3,
          holdMinutes: 5,
          hysteresis: 0.5,
          useExternalSensors: false,
        },
        paramLabels: {
          setpoint: "Sollwert (°C)",
          kp: "Kp (Proportional)",
          ki: "Ki (Integral)",
          kd: "Kd (Differential)",
          outputMin: "Min. Lüfterstufe",
          outputMax: "Max. Lüfterstufe",
          holdMinutes: "Mindesthaltedauer (Min.)",
          hysteresis: "Hysterese (°C)",
          useExternalSensors: "Externe Sensoren nutzen",
        },
      },
      humidity_control: {
        name: "Feuchtigkeitsregelung",
        description: "PID-Regelung der Luftfeuchtigkeit über Lüfterstufe",
        defaultParams: {
          setpoint: 50,
          kp: 1.0,
          ki: 0.05,
          kd: 0.2,
          outputMin: 1,
          outputMax: 3,
          holdMinutes: 5,
          hysteresis: 2,
          useExternalSensors: false,
        },
        paramLabels: {
          setpoint: "Sollwert (%)",
          kp: "Kp (Proportional)",
          ki: "Ki (Integral)",
          kd: "Kd (Differential)",
          outputMin: "Min. Lüfterstufe",
          outputMax: "Max. Lüfterstufe",
          holdMinutes: "Mindesthaltedauer (Min.)",
          hysteresis: "Hysterese (%)",
          useExternalSensors: "Externe Sensoren nutzen",
        },
      },
      co2_control: {
        name: "CO2-Regelung",
        description: "Bedarfsgesteuerte Lüftung bei hohem CO2-Wert",
        defaultParams: {
          setpoint: 800,
          kp: 0.005,
          ki: 0.0001,
          kd: 0.001,
          outputMin: 1,
          outputMax: 3,
          emergencyThreshold: 1200,
          holdMinutes: 5,
          hysteresis: 50,
          useExternalSensors: false,
        },
        paramLabels: {
          setpoint: "CO2-Sollwert (ppm)",
          kp: "Kp (Proportional)",
          ki: "Ki (Integral)",
          kd: "Kd (Differential)",
          outputMin: "Min. Lüfterstufe",
          outputMax: "Max. Lüfterstufe",
          emergencyThreshold: "Notfalldrehwert (ppm)",
          holdMinutes: "Mindesthaltedauer (Min.)",
          hysteresis: "Hysterese (ppm)",
          useExternalSensors: "Externe Sensoren nutzen",
        },
      },
      summer_winter: {
        name: "Sommer/Winter-Umschaltung",
        description: "Automatische Umschaltung zwischen Heizen und Kühlen",
        defaultParams: {
          summerSetpoint: 24,
          winterSetpoint: 20,
          switchTemp: 18,
          summerHysteresis: 1,
          holdMinutes: 10,
          useExternalSensors: false,
        },
        paramLabels: {
          summerSetpoint: "Sommer-Sollwert (°C)",
          winterSetpoint: "Winter-Sollwert (°C)",
          switchTemp: "Umschalttemperatur (°C)",
          summerHysteresis: "Hysterese (°C)",
          holdMinutes: "Mindesthaltedauer (Min.)",
          useExternalSensors: "Externe Sensoren nutzen",
        },
      },
      night_setback: {
        name: "Nachtabsenkung",
        description: "Reduzierte Temperatur und Lüftung in der Nacht",
        defaultParams: {
          daySetpoint: 22,
          nightSetpoint: 18,
          nightStart: "22:00",
          nightEnd: "06:00",
          fanSpeedDay: 1,
          fanSpeedNight: 1,
          holdMinutes: 10,
          useExternalSensors: false,
        },
        paramLabels: {
          daySetpoint: "Tages-Sollwert (°C)",
          nightSetpoint: "Nacht-Sollwert (°C)",
          nightStart: "Nachtbeginn",
          nightEnd: "Nachtende",
          fanSpeedDay: "Lüfterstufe Tag",
          fanSpeedNight: "Lüfterstufe Nacht",
          holdMinutes: "Mindesthaltedauer (Min.)",
          useExternalSensors: "Externe Sensoren nutzen",
        },
      },
      weather_compensated: {
        name: "Wetterkompensiert",
        description: "Lüftet nur, wenn die Außenluft hilft den Sollwert zu erreichen – sonst aus",
        defaultParams: {
          roomSetpoint: 21,
          comfortBand: 0.5,
          minOutdoorDelta: 1.0,
          boostThreshold: 2.0,
          baseFanSpeed: 1,
          activeFanSpeed: 2,
          maxFanSpeed: 3,
          holdMinutes: 10,
          useExternalSensors: false,
          useHeater: false,
          heaterFanSpeed: 2,
          heatProtectionEnabled: true,
          heatShutdownAbove: 32,
          co2OverrideThreshold: 1000,
          humidityOverrideThreshold: 65,
        },
        paramLabels: {
          roomSetpoint: "Raum-Sollwert (°C)",
          comfortBand: "Toleranzband um Sollwert (±°C)",
          minOutdoorDelta: "Min. Differenz Außen/Innen (°C)",
          boostThreshold: "Abweichung für max. Lüftung (°C)",
          baseFanSpeed: "Grundlüftung (Stufe 1–3)",
          activeFanSpeed: "Lüftung beim Regeln (Stufe 1–3)",
          maxFanSpeed: "Max. Lüftung (Stufe 1–3)",
          holdMinutes: "Mindesthaltedauer (Min.)",
          useExternalSensors: "Externe Sensoren nutzen",
          useHeater: "Heizregister nutzen (bei Kälte heizen)",
          heaterFanSpeed: "Lüfterstufe beim Heizen (Stufe 1–3)",
          heatProtectionEnabled: "Hitzeschutz aktivieren",
          heatShutdownAbove: "Abschalten ab (°C)",
          co2OverrideThreshold: "Hitzeschutz-Override: CO₂-Grenzwert (ppm, Standard: 1000)",
          humidityOverrideThreshold: "Hitzeschutz-Override: Feuchte-Grenzwert (%, Standard: 65)",
        },
      },
    };
    res.json(templates);
  });

  // Control Logs (paginated)
  app.get('/api/devices/:id/control-logs', async (req, res) => {
    const deviceId = Number(req.params.id);
    const pageSize = Math.min(100, Math.max(1, Number(req.query.pageSize) || 25));
    const page = Math.max(1, Number(req.query.page) || 1);
    const offset = (page - 1) * pageSize;

    const [logs, total] = await Promise.all([
      storage.getControlLogs(deviceId, pageSize, offset),
      storage.countControlLogs(deviceId),
    ]);

    res.json({ logs, total, page, pageSize, totalPages: Math.ceil(total / pageSize) });
  });

  // Sensor history (48 h time-series for charts)
  app.get('/api/devices/:id/sensor-history', async (req, res) => {
    const deviceId = Number(req.params.id);
    const hours = Math.min(48, Math.max(1, Number(req.query.hours) || 48));
    const [rows, deviceRegisters] = await Promise.all([
      storage.getSensorHistory(deviceId, hours),
      storage.getRegisters(deviceId),
    ]);
    const registerById = new Map(deviceRegisters.map((r) => [r.id, r]));

    // Downsample to 5-minute buckets so large datasets don't overwhelm the client
    const buckets = new Map<string, Map<number, { sum: number; count: number }>>();
    for (const row of rows) {
      const t = new Date(row.recordedAt);
      // Floor to nearest 5 min
      t.setSeconds(0, 0);
      t.setMinutes(Math.floor(t.getMinutes() / 5) * 5);
      const key = t.toISOString();
      if (!buckets.has(key)) buckets.set(key, new Map());
      const inner = buckets.get(key)!;
      if (!inner.has(row.registerId)) inner.set(row.registerId, { sum: 0, count: 0 });
      const entry = inner.get(row.registerId)!;
      const reg = registerById.get(row.registerId);
      entry.sum += repairUnsignedInt16Value(row.value, reg?.dataType, reg?.scale);
      entry.count += 1;
    }

    const result: { t: string; registerId: number; value: number }[] = [];
    for (const [t, inner] of buckets) {
      for (const [registerId, { sum, count }] of inner) {
        result.push({ t, registerId, value: Math.round((sum / count) * 100) / 100 });
      }
    }
    result.sort((a, b) => a.t.localeCompare(b.t));
    res.json(result);
  });

  app.get('/api/devices/:id/base-profile-history', async (req, res, next) => {
    try {
      const deviceId = Number(req.params.id);
      if (!Number.isInteger(deviceId) || deviceId <= 0) return res.status(400).json({ message: "Ungültige Geräte-ID" });
      if (!await storage.getDevice(deviceId)) return res.status(404).json({ message: "Gerät nicht gefunden" });
      const hours = Math.min(48, Math.max(1, Number(req.query.hours) || 48));
      const profiles = await storage.getControlProfiles(deviceId);
      const profile = profiles.find(p => p.schemaType === "base_profile" && p.enabled)
        ?? profiles.find(p => p.schemaType === "base_profile");
      const [registers, externals] = await Promise.all([
        storage.getRegisters(deviceId), storage.getExternalSensors(deviceId),
      ]);
      res.json({
        profile: profile ? { id: profile.id, name: profile.name, enabled: !!profile.enabled } : null,
        currentSettings: profile ? currentBaseReferenceSettings(profile.parameters) : null,
        sources: describeBaseSources(profile?.parameters, registers, externals),
        points: profile ? bucketBaseHistory(await storage.getBaseProfileHistory(deviceId, profile.id, hours)) : [],
        recordingIntervalMinutes: 5,
      });
    } catch (error) { next(error); }
  });

  // Global status (MQTT, HA)
  app.get('/api/status', async (_req, res) => {
    res.json({ mqtt: isMqttConnected() });
  });

  const mqttPublicStatus = () => ({
    ...getPublicMqttSettings(), connected: isMqttConnected(), lastError: getMqttError(),
  });
  // Settings inherit the add-on's trusted Ingress/LAN access boundary.
  // Reject cross-site browser writes; never return or log broker credentials.
  app.use("/api/mqtt", (req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    if (req.method !== "GET" && req.headers["sec-fetch-site"] === "cross-site") {
      return res.status(403).json({ message: "MQTT-Einstellungen nur innerhalb der Anwendung ändern." });
    }
    next();
  });
  app.get("/api/mqtt/settings", (_req, res) => res.json(mqttPublicStatus()));
  let mqttUpdating = false;
  const mqttUpdate = (reset: boolean) => async (req: import("express").Request, res: import("express").Response) => {
    if (mqttUpdating) return res.status(409).json({ message: "Verbindungswechsel läuft bereits." });
    mqttUpdating = true;
    try {
      if (reset) await resetMqttSettings();
      else await saveMqttSettings(req.body);
      await reconnectMqtt();
      res.json(mqttPublicStatus());
    } catch (error) {
      if (error instanceof z.ZodError) return res.status(400).json({ message: error.errors[0].message });
      res.status(500).json({ message: "MQTT-Einstellungen konnten nicht gespeichert werden." });
    } finally { mqttUpdating = false; }
  };
  app.put("/api/mqtt/settings", mqttUpdate(false));
  app.post("/api/mqtt/reset", mqttUpdate(true));

  return httpServer;
}
