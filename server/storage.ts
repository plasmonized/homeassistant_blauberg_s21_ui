import { db } from "./db";
import {
  devices,
  registers,
  automationRules,
  automationLogs,
  externalSensors,
  controlProfiles,
  controlLogs,
  sensorReadings,
  baseProfileReadings,
  type BaseProfileReading,
  type InsertBaseProfileReading,
  type Device,
  type InsertDevice,
  type Register,
  type InsertRegister,
  type UpdateDeviceRequest,
  type UpdateRegisterRequest,
  type AutomationRule,
  type InsertAutomationRule,
  type UpdateAutomationRuleRequest,
  type AutomationLog,
  type InsertAutomationLog,
  type ExternalSensor,
  type InsertExternalSensor,
  type UpdateExternalSensorRequest,
  type ControlProfile,
  type InsertControlProfile,
  type UpdateControlProfileRequest,
  type ControlLog,
  type InsertControlLog,
  type SensorReading,
  type InsertSensorReading,
} from "@shared/schema";
import { eq, ne, and, desc, lt, lte, gte, sql, not, like } from "drizzle-orm";
import { repairUnsignedInt16Value } from "./lib/modbus-value";

export interface IStorage {
  // Devices
  getDevices(): Promise<Device[]>;
  getDevice(id: number): Promise<Device | undefined>;
  createDevice(device: InsertDevice): Promise<Device>;
  updateDevice(id: number, updates: UpdateDeviceRequest): Promise<Device>;
  deleteDevice(id: number): Promise<void>;

  // Registers
  getRegisters(deviceId: number): Promise<Register[]>;
  getRegister(id: number): Promise<Register | undefined>;
  createRegister(register: InsertRegister): Promise<Register>;
  updateRegister(id: number, updates: UpdateRegisterRequest): Promise<Register>;
  deleteRegister(id: number): Promise<void>;
  updateRegisterValue(id: number, value: any): Promise<void>;

  // Automation Rules
  getAutomationRules(deviceId: number): Promise<AutomationRule[]>;
  getAutomationRule(id: number): Promise<AutomationRule | undefined>;
  createAutomationRule(rule: InsertAutomationRule): Promise<AutomationRule>;
  updateAutomationRule(id: number, updates: UpdateAutomationRuleRequest): Promise<AutomationRule>;
  deleteAutomationRule(id: number): Promise<void>;

  // Automation Logs
  getAutomationLogs(deviceId: number, limit?: number): Promise<AutomationLog[]>;
  createAutomationLog(log: InsertAutomationLog): Promise<AutomationLog>;

  // External Sensors
  getExternalSensors(deviceId: number): Promise<ExternalSensor[]>;
  getExternalSensor(id: number): Promise<ExternalSensor | undefined>;
  createExternalSensor(sensor: InsertExternalSensor): Promise<ExternalSensor>;
  updateExternalSensor(id: number, updates: UpdateExternalSensorRequest): Promise<ExternalSensor>;
  deleteExternalSensor(id: number): Promise<void>;
  updateExternalSensorValue(id: number, value: any): Promise<void>;

  // Control Profiles
  getControlProfiles(deviceId: number): Promise<ControlProfile[]>;
  getControlProfile(id: number): Promise<ControlProfile | undefined>;
  createControlProfile(profile: InsertControlProfile): Promise<ControlProfile>;
  updateControlProfile(id: number, updates: UpdateControlProfileRequest): Promise<ControlProfile>;
  deleteControlProfile(id: number): Promise<void>;

  // Control Logs
  getControlLogs(deviceId: number, limit?: number): Promise<ControlLog[]>;
  createControlLog(log: InsertControlLog): Promise<ControlLog>;
  getLastSuccessfulControlAction(profileId: number): Promise<ControlLog | undefined>;

  // Sensor Readings (time-series history)
  addSensorReadings(readings: InsertSensorReading[]): Promise<void>;
  getSensorHistory(deviceId: number, hours?: number): Promise<{ registerId: number; value: number; recordedAt: Date }[]>;
  pruneOldSensorReadings(olderThanHours?: number): Promise<void>;
  repairUnsignedInt16Data(): Promise<{ updatedReadings: number; updatedRegisters: number }>;
  addBaseProfileReading(reading: InsertBaseProfileReading): Promise<void>;
  getBaseProfileHistory(deviceId: number, profileId: number, hours?: number): Promise<BaseProfileReading[]>;
  pruneOldBaseProfileReadings(olderThanHours?: number): Promise<void>;
}

export class DatabaseStorage implements IStorage {
  async getDevices(): Promise<Device[]> {
    return await db.select().from(devices);
  }

  async getDevice(id: number): Promise<Device | undefined> {
    const [device] = await db.select().from(devices).where(eq(devices.id, id));
    return device;
  }

  async createDevice(device: InsertDevice): Promise<Device> {
    const [newDevice] = await db.insert(devices).values(device).returning();
    return newDevice;
  }

  async updateDevice(id: number, updates: UpdateDeviceRequest): Promise<Device> {
    const [updated] = await db.update(devices)
      .set(updates)
      .where(eq(devices.id, id))
      .returning();
    return updated;
  }

  async deleteDevice(id: number): Promise<void> {
    await db.delete(devices).where(eq(devices.id, id));
  }

  async getRegisters(deviceId: number): Promise<Register[]> {
    return await db.select().from(registers).where(eq(registers.deviceId, deviceId)).orderBy(registers.address);
  }

  async getRegister(id: number): Promise<Register | undefined> {
    const [register] = await db.select().from(registers).where(eq(registers.id, id));
    return register;
  }

  async createRegister(register: InsertRegister): Promise<Register> {
    const [newRegister] = await db.insert(registers).values(register).returning();
    return newRegister;
  }

  async updateRegister(id: number, updates: UpdateRegisterRequest): Promise<Register> {
    const [updated] = await db.update(registers)
      .set(updates)
      .where(eq(registers.id, id))
      .returning();
    return updated;
  }

  async deleteRegister(id: number): Promise<void> {
    await db.delete(registers).where(eq(registers.id, id));
  }

  async updateRegisterValue(id: number, value: any): Promise<void> {
    await db.update(registers)
      .set({ lastValue: String(value), updatedAt: new Date() })
      .where(eq(registers.id, id));
  }

  // Automation Rules
  async getAutomationRules(deviceId: number): Promise<AutomationRule[]> {
    return await db.select().from(automationRules).where(eq(automationRules.deviceId, deviceId)).orderBy(automationRules.createdAt);
  }

  async getAutomationRule(id: number): Promise<AutomationRule | undefined> {
    const [rule] = await db.select().from(automationRules).where(eq(automationRules.id, id));
    return rule;
  }

  async createAutomationRule(rule: InsertAutomationRule): Promise<AutomationRule> {
    const [newRule] = await db.insert(automationRules).values(rule).returning();
    return newRule;
  }

  async updateAutomationRule(id: number, updates: UpdateAutomationRuleRequest): Promise<AutomationRule> {
    const [updated] = await db.update(automationRules)
      .set(updates)
      .where(eq(automationRules.id, id))
      .returning();
    return updated;
  }

  async deleteAutomationRule(id: number): Promise<void> {
    await db.delete(automationRules).where(eq(automationRules.id, id));
  }

  // Automation Logs
  async getAutomationLogs(deviceId: number, limit = 50): Promise<AutomationLog[]> {
    return await db.select().from(automationLogs)
      .where(eq(automationLogs.deviceId, deviceId))
      .orderBy(desc(automationLogs.triggeredAt))
      .limit(limit);
  }

  async createAutomationLog(log: InsertAutomationLog): Promise<AutomationLog> {
    const [newLog] = await db.insert(automationLogs).values(log).returning();
    return newLog;
  }

  // External Sensors
  async getExternalSensors(deviceId: number): Promise<ExternalSensor[]> {
    return await db.select().from(externalSensors).where(eq(externalSensors.deviceId, deviceId)).orderBy(externalSensors.createdAt);
  }

  async getExternalSensor(id: number): Promise<ExternalSensor | undefined> {
    const [sensor] = await db.select().from(externalSensors).where(eq(externalSensors.id, id));
    return sensor;
  }

  async getExternalSensorByType(deviceId: number, sensorType: string): Promise<ExternalSensor | undefined> {
    const [sensor] = await db.select()
      .from(externalSensors)
      .where(and(
        eq(externalSensors.deviceId, deviceId),
        eq(externalSensors.sensorType, sensorType as ExternalSensor["sensorType"])
      ))
      .limit(1);
    return sensor;
  }

  async createExternalSensor(sensor: InsertExternalSensor): Promise<ExternalSensor> {
    const [newSensor] = await db.insert(externalSensors).values(sensor).returning();
    return newSensor;
  }

  async updateExternalSensor(id: number, updates: UpdateExternalSensorRequest): Promise<ExternalSensor> {
    const [updated] = await db.update(externalSensors)
      .set(updates)
      .where(eq(externalSensors.id, id))
      .returning();
    return updated;
  }

  async deleteExternalSensor(id: number): Promise<void> {
    await db.delete(externalSensors).where(eq(externalSensors.id, id));
  }

  async updateExternalSensorValue(id: number, value: any): Promise<void> {
    await db.update(externalSensors)
      .set({ lastValue: String(value), updatedAt: new Date() })
      .where(eq(externalSensors.id, id));
  }

  // Control Profiles
  async getControlProfiles(deviceId: number): Promise<ControlProfile[]> {
    return await db.select().from(controlProfiles).where(eq(controlProfiles.deviceId, deviceId)).orderBy(controlProfiles.createdAt);
  }

  async getControlProfile(id: number): Promise<ControlProfile | undefined> {
    const [profile] = await db.select().from(controlProfiles).where(eq(controlProfiles.id, id));
    return profile;
  }

  async createControlProfile(profile: InsertControlProfile): Promise<ControlProfile> {
    return db.transaction(async tx => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(751, ${profile.deviceId})`);
      if (profile.schemaType === "base_profile" && profile.enabled !== false) {
        await tx.update(controlProfiles).set({ enabled: false })
          .where(and(eq(controlProfiles.deviceId, profile.deviceId), eq(controlProfiles.schemaType, "base_profile")));
      }
      const [newProfile] = await tx.insert(controlProfiles).values(profile).returning();
      return newProfile;
    });
  }

  async updateControlProfile(id: number, updates: UpdateControlProfileRequest): Promise<ControlProfile> {
    return db.transaction(async tx => {
      const [existing] = await tx.select().from(controlProfiles).where(eq(controlProfiles.id, id));
      if (!existing) throw new Error("Regelungsprofil nicht gefunden.");
      await tx.execute(sql`SELECT pg_advisory_xact_lock(751, ${existing.deviceId})`);
      if ((updates.schemaType ?? existing.schemaType) === "base_profile" && (updates.enabled ?? existing.enabled)) {
        await tx.update(controlProfiles).set({ enabled: false })
          .where(and(eq(controlProfiles.deviceId, existing.deviceId), eq(controlProfiles.schemaType, "base_profile"), ne(controlProfiles.id, id)));
      }
      const [updated] = await tx.update(controlProfiles)
        .set({ ...updates, updatedAt: new Date() })
        .where(eq(controlProfiles.id, id)).returning();
      return updated;
    });
  }

  async deleteControlProfile(id: number): Promise<void> {
    await db.delete(controlProfiles).where(eq(controlProfiles.id, id));
  }

  // Control Logs
  async getControlLogs(deviceId: number, limit = 25, offset = 0): Promise<ControlLog[]> {
    return await db.select().from(controlLogs)
      .where(eq(controlLogs.deviceId, deviceId))
      .orderBy(desc(controlLogs.timestamp), desc(controlLogs.id))
      .limit(limit)
      .offset(offset);
  }

  async countControlLogs(deviceId: number): Promise<number> {
    const [row] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(controlLogs)
      .where(eq(controlLogs.deviceId, deviceId));
    return row?.count ?? 0;
  }

  async createControlLog(log: InsertControlLog): Promise<ControlLog> {
    return db.transaction(async tx => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(750, ${log.deviceId})`);
      const [newLog] = await tx.insert(controlLogs).values(log).returning();
      await tx.execute(sql`
        DELETE FROM control_logs WHERE id IN (
          SELECT id FROM control_logs WHERE device_id = ${log.deviceId}
          ORDER BY timestamp DESC NULLS LAST, id DESC OFFSET 750
        )
      `);
      return newLog;
    });
  }

  async pruneControlLogs(): Promise<void> {
    await db.execute(sql`
      DELETE FROM control_logs WHERE id IN (
        SELECT id FROM (
          SELECT id, row_number() OVER (
            PARTITION BY device_id ORDER BY timestamp DESC NULLS LAST, id DESC
          ) AS position FROM control_logs
        ) ranked WHERE position > 750
      )
    `);
  }

  async getLastSuccessfulControlAction(profileId: number): Promise<ControlLog | undefined> {
    const [row] = await db.select()
      .from(controlLogs)
      .where(and(
        eq(controlLogs.profileId, profileId),
        eq(controlLogs.success, true),
        not(like(controlLogs.actionTaken, "%=⏸")),
        not(like(controlLogs.actionTaken, "%=〜"))
      ))
      .orderBy(desc(controlLogs.timestamp))
      .limit(1);
    return row;
  }

  async addSensorReadings(readings: InsertSensorReading[]): Promise<void> {
    if (readings.length === 0) return;
    await db.insert(sensorReadings).values(readings);
  }

  async getSensorHistory(deviceId: number, hours = 48): Promise<{ registerId: number; value: number; recordedAt: Date }[]> {
    const since = new Date(Date.now() - hours * 60 * 60 * 1000);
    // Return raw rows — the API route downsamples to 5-min buckets
    return await db
      .select({ registerId: sensorReadings.registerId, value: sensorReadings.value, recordedAt: sensorReadings.recordedAt })
      .from(sensorReadings)
      .where(and(eq(sensorReadings.deviceId, deviceId), gte(sensorReadings.recordedAt, since)))
      .orderBy(sensorReadings.recordedAt);
  }

  async pruneOldSensorReadings(olderThanHours = 50): Promise<void> {
    const cutoff = new Date(Date.now() - olderThanHours * 60 * 60 * 1000);
    await db.delete(sensorReadings).where(lt(sensorReadings.recordedAt, cutoff));
  }

  async repairUnsignedInt16Data(): Promise<{ updatedReadings: number; updatedRegisters: number }> {
    const signedRegisters = await db
      .select({
        id: registers.id,
        dataType: registers.dataType,
        scale: registers.scale,
        lastValue: registers.lastValue,
      })
      .from(registers)
      .where(eq(registers.dataType, "int16"));

    let updatedReadings = 0;
    let updatedRegisters = 0;

    for (const reg of signedRegisters) {
      const effectiveScale = reg.scale && reg.scale > 0 ? reg.scale : 1;
      const minCorrupt = 0x8000 / effectiveScale;
      const maxCorrupt = 0xffff / effectiveScale;
      const offset = 0x10000 / effectiveScale;

      const repairedRows = await db
        .update(sensorReadings)
        .set({
          value: sql`ROUND(((${sensorReadings.value} - ${offset}) * ${effectiveScale})::numeric)::double precision / ${effectiveScale}`,
        })
        .where(
          and(
            eq(sensorReadings.registerId, reg.id),
            gte(sensorReadings.value, minCorrupt),
            lte(sensorReadings.value, maxCorrupt),
          ),
        )
        .returning({ id: sensorReadings.id });
      updatedReadings += repairedRows.length;

      if (reg.lastValue !== null && reg.lastValue !== undefined && String(reg.lastValue).trim() !== "") {
        const parsed = Number(reg.lastValue);
        if (Number.isFinite(parsed)) {
          const repaired = repairUnsignedInt16Value(parsed, reg.dataType, reg.scale);
          if (repaired !== parsed) {
            await db
              .update(registers)
              .set({ lastValue: String(repaired) })
              .where(eq(registers.id, reg.id));
            updatedRegisters += 1;
          }
        }
      }
    }

    return { updatedReadings, updatedRegisters };
  }

  async addBaseProfileReading(reading: InsertBaseProfileReading): Promise<void> {
    await db.insert(baseProfileReadings).values(reading);
  }

  async getBaseProfileHistory(deviceId: number, profileId: number, hours = 48): Promise<BaseProfileReading[]> {
    return db.select().from(baseProfileReadings)
      .where(and(eq(baseProfileReadings.deviceId, deviceId), eq(baseProfileReadings.profileId, profileId),
        gte(baseProfileReadings.recordedAt, new Date(Date.now() - hours * 3_600_000))))
      .orderBy(baseProfileReadings.recordedAt, baseProfileReadings.id);
  }

  async pruneOldBaseProfileReadings(olderThanHours = 50): Promise<void> {
    await db.delete(baseProfileReadings)
      .where(lt(baseProfileReadings.recordedAt, new Date(Date.now() - olderThanHours * 3_600_000)));
  }
}

export const storage = new DatabaseStorage();
