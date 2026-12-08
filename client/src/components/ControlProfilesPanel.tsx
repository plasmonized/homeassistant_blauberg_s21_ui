import { useState } from "react";
import {
  useControlProfiles,
  useControlLogs,
  useControlProfileTemplates,
  useCreateControlProfile,
  useUpdateControlProfile,
  useDeleteControlProfile,
} from "@/hooks/use-control-profiles";
import { useRegisters } from "@/hooks/use-registers";
import { useExternalSensors } from "@/hooks/use-external-sensors";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from "@/components/ui/accordion";
import {
  Plus, Trash2, Pencil, Bot, Thermometer, Droplets, Wind, Moon, Sun, Gauge,
  History, Power, Settings2, ChevronDown, ChevronUp, Flame, Cpu, Timer,
} from "lucide-react";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

interface ControlProfilesPanelProps {
  deviceId: number;
}

const controlTypeIcons: Record<string, any> = {
  base_profile: Gauge,
  temperature_control: Thermometer,
  humidity_control: Droplets,
  co2_control: Wind,
  summer_winter: Sun,
  night_setback: Moon,
  weather_compensated: Gauge,
};

// Which sensor measurement types each profile needs, with German label + icon key
const profileSensorTypes: Record<string, { key: string; label: string; icon: string }[]> = {
  temperature_control: [{ key: "indoor_temp",  label: "Innentemperatur",  icon: "thermometer" }],
  humidity_control:    [{ key: "humidity",      label: "Luftfeuchtigkeit", icon: "droplets"    }],
  co2_control:         [{ key: "co2",           label: "CO₂-Sensor",       icon: "wind"        }],
  summer_winter:       [
    { key: "indoor_temp",  label: "Innentemperatur",  icon: "thermometer" },
    { key: "outdoor_temp", label: "Außentemperatur",  icon: "sun"         },
  ],
  night_setback:       [{ key: "indoor_temp",  label: "Innentemperatur",  icon: "thermometer" }],
  weather_compensated: [
    { key: "indoor_temp",  label: "Innentemperatur",  icon: "thermometer" },
    { key: "outdoor_temp", label: "Außentemperatur",  icon: "sun"         },
  ],
};

// Which external sensor sensorTypes are compatible with each measurement key
const compatibleSensorTypes: Record<string, string[]> = {
  indoor_temp:  ["indoor_temp",  "temperature"],
  outdoor_temp: ["outdoor_temp", "temperature"],
  humidity:     ["humidity",     "indoor_humidity", "outdoor_humidity"],
  co2:          ["co2"],
};

const controlTypeLabels: Record<string, string> = {
  manual_override: "Manueller Vorrang",
  boost: "Boost",
  automation_return: "Rückkehr zur Automatik",
  base_profile: "Grundprofil · Wetter + Raumluft",
  temperature_control: "Temperaturregelung",
  humidity_control: "Feuchtigkeitsregelung",
  co2_control: "CO2-Regelung",
  summer_winter: "Sommer/Winter",
  night_setback: "Nachtabsenkung",
  weather_compensated: "Wetterkompensiert",
};

const controlTypeUnits: Record<string, string> = {
  temperature_control: "°C",
  humidity_control: "%",
  co2_control: "ppm",
  summer_winter: "°C",
  night_setback: "°C",
  weather_compensated: "°C",
};

const controlTypeSetpointKeys: Record<string, string[]> = {
  base_profile: ["roomSetpoint"],
  temperature_control: ["setpoint"],
  humidity_control: ["setpoint"],
  co2_control: ["setpoint"],
  summer_winter: ["summerSetpoint", "winterSetpoint"],
  night_setback: ["daySetpoint", "nightSetpoint"],
  weather_compensated: ["roomSetpoint"],
};

const expertParamKeys = [
  "kp","ki","kd","outputMin","outputMax","hysteresis","summerHysteresis",
  "switchTemp","nightStart","nightEnd","fanspeed","emergencyThreshold",
  "holdMinutes",
  // co2OverrideThreshold and humidityOverrideThreshold are intentionally NOT
  // listed here — they live inside the Hitzeschutz section of the dialog, not
  // in the generic "Erweitert" collapsible.
];

// Hardware only supports fan speed levels 1-3 (Blauberg S21). Any parameter
// controlling a fan speed must be constrained to this range in the input UI.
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

function isFanSpeedParam(key: string) {
  return FAN_SPEED_PARAM_KEYS.includes(key);
}

function isExpertParam(key: string) {
  return expertParamKeys.some((k) => key.toLowerCase().includes(k.toLowerCase()));
}

function getSetpointKey(controlType: string, params: Record<string, any>): string | null {
  const keys = controlTypeSetpointKeys[controlType] || ["setpoint"];
  for (const k of keys) {
    if (params[k] !== undefined && params[k] !== null) return k;
  }
  return keys[0] || null;
}

function getSetpointValue(controlType: string, params: Record<string, any>): number | null {
  const key = getSetpointKey(controlType, params);
  if (!key) return null;
  const val = params[key];
  return val !== undefined && val !== null ? Number(val) : null;
}

function getSetpointLabel(controlType: string, params: Record<string, any>): string {
  const key = getSetpointKey(controlType, params);
  if (!key) return "Sollwert";
  const map: Record<string, string> = {
    setpoint: "Sollwert",
    summerSetpoint: "Sommer-Soll",
    winterSetpoint: "Winter-Soll",
    daySetpoint: "Tag-Soll",
    nightSetpoint: "Nacht-Soll",
    roomSetpoint: "Raum-Soll",
  };
  return map[key] || "Sollwert";
}

// Extracted to a separate file so it can be unit-tested without React deps.
// Tests: scripts/test-heat-protection-badge.ts
import { getHeatProtectionStatus } from "@/lib/heat-protection";
import { getFanPercentBounds, type FanControlMode } from "@shared/fan-speed";

function getHoldStatus(logs: any[], profileId: number): { active: boolean; remainingMin: number | null } {
  if (!logs || logs.length === 0) return { active: false, remainingMin: null };
  const profileLogs = logs
    .filter((l: any) => l.profileId === profileId)
    .sort((a: any, b: any) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
  const latest = profileLogs[0];
  if (!latest || !latest.actionTaken?.includes("⏸")) return { active: false, remainingMin: null };
  const match = latest.message?.match(/noch (\d+) Min\./);
  return { active: true, remainingMin: match ? parseInt(match[1], 10) : null };
}

export function ControlProfilesPanel({ deviceId }: ControlProfilesPanelProps) {
  const { data: profiles, isLoading: profilesLoading } = useControlProfiles(deviceId);
  const [logPage, setLogPage] = useState(1);
  const LOG_PAGE_SIZE = 25;
  const { data: logsData, isLoading: logsLoading } = useControlLogs(deviceId, logPage, LOG_PAGE_SIZE);
  const logs = logsData?.logs;
  const logTotal = logsData?.total ?? 0;
  const logTotalPages = logsData?.totalPages ?? 1;
  const { data: templates, isLoading: templatesLoading } = useControlProfileTemplates();
  const { data: registers } = useRegisters(deviceId);
  const { data: externalSensors } = useExternalSensors(deviceId);
  const createProfile = useCreateControlProfile(deviceId);
  const updateProfile = useUpdateControlProfile(deviceId);
  const deleteProfile = useDeleteControlProfile(deviceId);

  const [dialogOpen, setDialogOpen] = useState(false);
  const [editingProfile, setEditingProfile] = useState<any>(null);
  const [selectedTemplate, setSelectedTemplate] = useState<string>("");
  const [params, setParams] = useState<Record<string, any>>({});
  const [name, setName] = useState("");
  const [showExpert, setShowExpert] = useState(false);
  // sensorMappings: { [measurementKey]: sensorId-as-string } — persisted in params.sensorMappings as numbers
  const [sensorMappings, setSensorMappings] = useState<Record<string, string>>({});
  const baseSensorMeasurements = [
    { key: "indoor_temp", label: "Innentemperatur", unit: "°C", tags: ["temperature"], location: "indoor" },
    { key: "outdoor_temp", label: "Außentemperatur", unit: "°C", tags: ["temperature"], location: "outdoor" },
    { key: "co2", label: "CO₂", unit: "ppm", tags: ["co2"], location: null },
    { key: "humidity", label: "Luftfeuchtigkeit", unit: "%", tags: ["indoor_humidity", "humidity"], location: "indoor" },
  ];
  const isBaseProfile = selectedTemplate === "base_profile";
  const baseProfiles = ((profiles as any[] | undefined) || []).filter((p) =>
    (p.schemaType || p.controlType) === "base_profile"
  );
  const baseProfile = baseProfiles.find((p) => p.enabled) || baseProfiles[0];
  const registerForBaseMeasurement = (measurement: typeof baseSensorMeasurements[number]) =>
    ((registers as any[]) || []).find((register: any) => {
      const tags = register.tags || [];
      const typeMatch = measurement.tags.some((tag) => tags.includes(tag));
      const locationMatch = !measurement.location || tags.includes(measurement.location) ||
        (measurement.location === "indoor" && tags.includes("extract"));
      return typeMatch && locationMatch && !register.isWritable;
    });
  const measurementValue = (source: string, measurement: typeof baseSensorMeasurements[number]) => {
    if (source.startsWith("external:")) {
      const sensor = ((externalSensors as any[]) || []).find((s: any) => String(s.id) === source.slice(9));
      return sensor?.lastValue;
    }
    if (source.startsWith("internal:")) {
      const register = ((registers as any[]) || []).find((r: any) => String(r.id) === source.slice(9));
      return register?.lastValue ?? register?.value;
    }
    const register = registerForBaseMeasurement(measurement);
    return register?.lastValue ?? register?.value;
  };

  const hasExternalSensor = (type: string) => {
    return externalSensors?.some((s: any) => s.sensorType === type) ?? false;
  };

  const needsExternalSensor = (controlType: string) => {
    return ["temperature_control", "humidity_control", "co2_control", "summer_winter", "night_setback", "weather_compensated"].includes(controlType);
  };

  const getRequiredSensorType = (controlType: string): string | null => {
    switch (controlType) {
      case "temperature_control": return "indoor_temp";
      case "humidity_control": return "humidity";
      case "co2_control": return "co2";
      case "summer_winter": return "outdoor_temp";
      case "night_setback": return "indoor_temp";
      case "weather_compensated": return "outdoor_temp";
      default: return null;
    }
  };

  const handleTemplateChange = (templateKey: string) => {
    setSelectedTemplate(templateKey);
    if (templates && templates[templateKey]) {
      const t = templates[templateKey];
      setName(t.name);
      setParams(t.defaultParams || {});
    }
  };

  const openCreateProfile = (templateKey?: string) => {
    setEditingProfile(null);
    setSelectedTemplate("");
    setParams({});
    setName("");
    setShowExpert(false);
    setSensorMappings({});
    if (templateKey && templates?.[templateKey]) {
      const template = templates[templateKey];
      setSelectedTemplate(templateKey);
      setName(template.name);
      setParams({ ...(template.defaultParams || {}) });
    }
    setDialogOpen(true);
  };

  const handleSave = async () => {
    if (!selectedTemplate && !editingProfile) return;

    const schemaType = editingProfile
      ? editingProfile.schemaType || editingProfile.controlType
      : selectedTemplate;

    // Convert string IDs → numeric for storage inside params.sensorMappings
    const numericMappings: Record<string, number> = {};
    for (const [type, id] of Object.entries(sensorMappings)) {
      if (id && id !== "none") numericMappings[type] = Number(id);
    }
    const paramsWithoutLegacyMappings = { ...params };
    delete paramsWithoutLegacyMappings.sensorMappings;
    if (schemaType === "base_profile" && paramsWithoutLegacyMappings.fanControlMode === "percent") {
      const defaults = { baseFanPercent: 35, activeFanPercent: 65, maxFanPercent: 100 };
      for (const [k, fallback] of Object.entries(defaults)) {
        const raw = paramsWithoutLegacyMappings[k];
        const parsed = raw === null || raw === undefined || raw === "" ? fallback : Number(raw);
        paramsWithoutLegacyMappings[k] = Number.isFinite(parsed)
          ? Math.max(fanPercentBounds.min, Math.min(fanPercentBounds.max, Math.round(parsed)))
          : fallback;
      }
    }
    const finalParams = schemaType === "base_profile"
      ? {
          ...paramsWithoutLegacyMappings,
          sensorSources: params.sensorSources || Object.fromEntries(baseSensorMeasurements.map(({ key }) => [key, "internal"])),
        }
      : {
          ...params,
          sensorMappings: Object.keys(numericMappings).length > 0 ? numericMappings : undefined,
        };

    const data = {
      name,
      schemaType,
      controlType: schemaType,
      parameters: finalParams,
      enabled: true,
      deviceId,
    };

    try {
      if (editingProfile) {
        await updateProfile.mutateAsync({ id: editingProfile.id, data: { name, parameters: finalParams } });
      } else {
        await createProfile.mutateAsync(data as any);
      }
    } catch { return; } // Keep edits open when validation or persistence failed.

    setDialogOpen(false);
    setEditingProfile(null);
    setSelectedTemplate("");
    setParams({});
    setName("");
    setShowExpert(false);
    setSensorMappings({});
  };

  const handleEdit = (profile: any) => {
    setEditingProfile(profile);
    setSelectedTemplate(profile.schemaType || profile.controlType);
    setName(profile.name);
    setParams(profile.parameters || {});
    setShowExpert(false);
    // Restore sensorMappings from saved params (stored as numeric IDs → convert to strings for Select)
    const savedMappings = profile.parameters?.sensorMappings || {};
    const strMappings: Record<string, string> = {};
    for (const [type, id] of Object.entries(savedMappings)) {
      strMappings[type] = String(id);
    }
    setSensorMappings(strMappings);
    setDialogOpen(true);
  };

  const handleToggle = (profile: any) => {
    updateProfile.mutate({
      id: profile.id,
      data: { enabled: !profile.enabled },
    });
  };

  const handleQuickSetpoint = (profile: any, newValue: number) => {
    const key = getSetpointKey(profile.schemaType || profile.controlType, profile.parameters || {});
    if (!key) return;
    const newParams = { ...profile.parameters, [key]: newValue };
    updateProfile.mutate({
      id: profile.id,
      data: { parameters: newParams },
    });
  };

  const handleParamChange = (key: string, value: any) => {
    setParams((prev) => ({ ...prev, [key]: value }));
  };

  const renderParamInput = (key: string, value: any, label: string) => {
    if (key === "useExternalSensors") {
      return (
        <div key={key} className="flex items-center gap-2">
          <Switch
            checked={!!value}
            onCheckedChange={(v) => handleParamChange(key, v)}
            data-testid={`switch-param-${key}`}
          />
          <Label className="text-sm">{label}</Label>
        </div>
      );
    }
    if (key === "useHeater") {
      const on = !!value;
      return (
        <div key={key} className="col-span-full">
          <button
            type="button"
            aria-pressed={on}
            aria-label="Heizregister nutzen"
            onClick={() => handleParamChange(key, !on)}
            data-testid="switch-param-useHeater"
            className={`w-full flex items-center gap-4 p-4 rounded-xl border-2 transition-all ${
              on
                ? "border-orange-500 bg-orange-500/10 text-orange-400"
                : "border-border bg-muted/30 text-muted-foreground hover:border-border/80"
            }`}
          >
            <div className={`p-2 rounded-lg ${on ? "bg-orange-500/20" : "bg-muted"}`}>
              <Flame className={`w-5 h-5 ${on ? "text-orange-400" : "text-muted-foreground"}`} />
            </div>
            <div className="flex-1 text-left">
              <div className="font-medium text-sm text-foreground">Heizregister nutzen</div>
              <div className="text-xs text-muted-foreground mt-0.5">
                {on
                  ? (isBaseProfile
                    ? "Erwärmt bei Bedarf die Zuluft – erhöht nicht die Lüfterstufe"
                    : "Elektro-Heizregister wird bei Kältebedarf zugeschaltet")
                  : "Nur Lüftung – kein Heizen"}
              </div>
            </div>
            <div className={`w-10 h-6 rounded-full transition-colors flex items-center px-1 ${on ? "bg-orange-500" : "bg-muted"}`}>
              <div className={`w-4 h-4 rounded-full bg-white shadow transition-transform ${on ? "translate-x-4" : "translate-x-0"}`} />
            </div>
          </button>
        </div>
      );
    }
    if (key === "heatProtectionEnabled") {
      const on = value !== false;
      return (
        <div key={key} className="col-span-full">
          <button
            type="button"
            aria-pressed={on}
            aria-label="Hitzeschutz aktivieren"
            onClick={() => handleParamChange(key, !on)}
            data-testid="switch-param-heatProtectionEnabled"
            className={`w-full flex items-center gap-4 p-4 rounded-xl border-2 transition-all ${
              on
                ? "border-red-500 bg-red-500/10 text-red-400"
                : "border-border bg-muted/30 text-muted-foreground hover:border-border/80"
            }`}
          >
            <div className={`p-2 rounded-lg ${on ? "bg-red-500/20" : "bg-muted"}`}>
              <Thermometer className={`w-5 h-5 ${on ? "text-red-400" : "text-muted-foreground"}`} />
            </div>
            <div className="flex-1 text-left">
              <div className="font-medium text-sm text-foreground">Hitzeschutz aktivieren</div>
              <div className="text-xs text-muted-foreground mt-0.5">
                {on
                  ? "Anlage geht bei hoher Außentemperatur automatisch auf Standby"
                  : "Hitzeschutz deaktiviert – Anlage läuft auch bei Hitze durch"}
              </div>
            </div>
            <div className={`w-10 h-6 rounded-full transition-colors flex items-center px-1 ${on ? "bg-red-500" : "bg-muted"}`}>
              <div className={`w-4 h-4 rounded-full bg-white shadow transition-transform ${on ? "translate-x-4" : "translate-x-0"}`} />
            </div>
          </button>
        </div>
      );
    }
    if (key.toLowerCase().includes("time") && typeof value === "string" && value.includes(":")) {
      return (
        <div key={key} className="space-y-2">
          <Label className="text-sm">{label}</Label>
          <Input
            type="time"
            value={value || "00:00"}
            onChange={(e) => handleParamChange(key, e.target.value)}
            data-testid={`input-param-${key}`}
          />
        </div>
      );
    }
    if (typeof value === "boolean" || key === "enabled") {
      return (
        <div key={key} className="flex items-center gap-2">
          <Switch
            checked={!!value}
            onCheckedChange={(v) => handleParamChange(key, v)}
            data-testid={`switch-param-${key}`}
          />
          <Label className="text-sm">{label}</Label>
        </div>
      );
    }
    return (
      <div key={key} className="space-y-2">
        <Label className="text-sm">{label}</Label>
        <Input
          type="number"
          value={value ?? 0}
          onChange={(e) => {
            if (e.target.value === "") {
              handleParamChange(key, null);
              return;
            }
            let num = Number(e.target.value);
            if (isFanSpeedParam(key) && !Number.isNaN(num)) {
              num = Math.max(1, Math.min(3, num));
            }
            if (key === "holdMinutes" && !Number.isNaN(num)) {
              num = Math.max(1, Math.min(30, num));
            }
            handleParamChange(key, num);
          }}
          min={isFanSpeedParam(key) ? 1 : key === "holdMinutes" ? 1 : undefined}
          max={isFanSpeedParam(key) ? 3 : key === "holdMinutes" ? 30 : undefined}
          step={key.includes("Temp") || key.includes("temp") || key.includes("hysteresis") || key.includes("offset") || key.includes("supply") ? 0.1 : 1}
          data-testid={`input-param-${key}`}
        />
      </div>
    );
  };

  const currentTemplate = selectedTemplate && templates ? templates[selectedTemplate] : null;
  const templateEntries = currentTemplate ? Object.entries(currentTemplate.paramLabels || {}) : [];

  // Split params into setpoint and expert for dialog
  const dialogParamEntries = templateEntries;
  // Keys rendered in dedicated sections are excluded from both generic lists.
  const DEDICATED_KEYS = new Set([
    "useExternalSensors", "useHeater", "heatProtectionEnabled",
    "heatShutdownAbove", "co2OverrideThreshold", "humidityOverrideThreshold",
    "fanControlMode", "baseFanPercent", "activeFanPercent", "maxFanPercent",
  ]);
  const fanPercentBounds = getFanPercentBounds(registers as any);
  const baseFanMode: FanControlMode = params.fanControlMode === "percent" ? "percent" : "stages";
  const setpointEntries = dialogParamEntries.filter(([key]) =>
    !isExpertParam(key) && !DEDICATED_KEYS.has(key) &&
    !(isBaseProfile && [
      "co2ControlEnabled", "humidityControlEnabled",
      "co2Setpoint", "co2BoostThreshold", "humiditySetpoint", "humidityBoostThreshold",
      "co2Hysteresis", "humidityHysteresis",
      "baseFanSpeed", "activeFanSpeed", "maxFanSpeed",
    ].includes(key))
  );
  const expertEntries   = dialogParamEntries.filter(([key]) => isExpertParam(key) && !DEDICATED_KEYS.has(key) &&
    !(isBaseProfile && ["co2Hysteresis", "humidityHysteresis"].includes(key)));

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex items-center justify-between">
        <div>
          <h3 className="text-lg font-semibold">Sollwerte</h3>
          <p className="text-sm text-muted-foreground">
            Geben Sie die gewünschten Werte ein – die Anlage regelt automatisch.
          </p>
        </div>
        <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
          <Button
            size="sm"
            onClick={() => openCreateProfile()}
            data-testid="button-add-control-profile"
          >
            <Plus className="h-4 w-4 mr-1" />
            Weitere Regelung
          </Button>
          <DialogContent className="max-w-2xl max-h-[80vh] overflow-y-auto">
            <DialogHeader>
              <DialogTitle>
                {editingProfile ? "Sollwert bearbeiten" : "Neuen Sollwert einrichten"}
              </DialogTitle>
            </DialogHeader>
            <div className="space-y-4 py-4">
              {!editingProfile && (
                <div className="space-y-2">
                  <Label>Regelungstyp</Label>
                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                    {templates &&
                      Object.entries(templates).sort(([a], [b]) => a === "base_profile" ? -1 : b === "base_profile" ? 1 : 0).map(([key, t]: [string, any]) => {
                        const Icon = controlTypeIcons[key] || Bot;
                        const active = selectedTemplate === key;
                        return (
                          <button
                            key={key}
                            type="button"
                            aria-pressed={active}
                            onClick={() => handleTemplateChange(key)}
                            className={`flex flex-col items-center gap-2 p-3 rounded-lg border transition-colors text-left ${
                              active
                                ? "border-primary bg-primary/10"
                                : "border-border hover:bg-muted/50"
                            }`}
                            data-testid={`template-card-${key}`}
                          >
                            <Icon className={`h-5 w-5 ${active ? "text-primary" : "text-muted-foreground"}`} />
                            <span className="text-sm font-medium">{t.name}</span>
                          </button>
                        );
                      })}
                  </div>
                </div>
              )}

              <div className="space-y-2">
                <Label>Name</Label>
                <Input
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="z.B. Wohnzimmer-Temperatur"
                  data-testid="input-profile-name"
                />
              </div>

              {currentTemplate && (
                <div className="space-y-4">
                  <p className="text-sm text-muted-foreground">
                    {currentTemplate.description}
                  </p>

                  {isBaseProfile && (
                    <>
                      <div className="rounded-lg border border-primary/30 bg-primary/5 p-3 text-sm">
                        <div className="font-medium text-primary">Priorität des Grundprofils</div>
                        <p className="mt-1 text-muted-foreground">
                          Wetterregelung und Raumluftanforderungen laufen gemeinsam. Die höchste angeforderte Lüfterstufe gilt; CO₂ und Feuchte dürfen auch den Hitzeschutz-Standby übersteuern.
                          Während dieses Profil aktiv ist, pausieren alle anderen Profile sowie ältere Lüfter- und Modusregeln. Sie bleiben gespeichert.
                        </p>
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        {[
                          {
                            title: "CO₂",
                            enabledKey: "co2ControlEnabled",
                            fields: [
                              ["co2Setpoint", "Sollwert", "ppm"],
                              ["co2BoostThreshold", "Boost ab", "ppm"],
                              ["co2Hysteresis", "Hysterese", "ppm"],
                            ],
                          },
                          {
                            title: "Luftfeuchte",
                            enabledKey: "humidityControlEnabled",
                            fields: [
                              ["humiditySetpoint", "Sollwert", "%"],
                              ["humidityBoostThreshold", "Boost ab", "%"],
                              ["humidityHysteresis", "Hysterese", "%"],
                            ],
                          },
                        ].map(({ title, enabledKey, fields }) => {
                          const enabled = !!params[enabledKey];
                          return (
                            <section key={enabledKey} className="space-y-3 rounded-lg border border-border/50 bg-muted/10 p-3">
                              <div className="flex items-center justify-between gap-3">
                                <h4 className="text-sm font-semibold">{title}</h4>
                                <div className="flex items-center gap-2">
                                  <Label htmlFor={`switch-${enabledKey}`} className="text-xs text-muted-foreground">
                                    {enabled ? "Aktiv" : "Inaktiv"}
                                  </Label>
                                  <Switch
                                    id={`switch-${enabledKey}`}
                                    aria-label={`${title}-Regelung aktivieren`}
                                    checked={enabled}
                                    onCheckedChange={(value) => handleParamChange(enabledKey, value)}
                                    data-testid={`switch-param-${enabledKey}`}
                                  />
                                </div>
                              </div>
                              <div className={`space-y-3 ${enabled ? "" : "opacity-50"}`}>
                                {fields.map(([key, label, unit]) => (
                                  <div key={key} className="space-y-1.5">
                                    <Label htmlFor={`input-${key}`} className="text-xs">{label} ({unit})</Label>
                                    <Input
                                      id={`input-${key}`}
                                      type="number"
                                      disabled={!enabled}
                                      value={params[key] ?? (currentTemplate.defaultParams || {})[key] ?? ""}
                                      onChange={(e) => handleParamChange(key, e.target.value === "" ? null : Number(e.target.value))}
                                      data-testid={`input-param-${key}`}
                                    />
                                  </div>
                                ))}
                              </div>
                            </section>
                          );
                        })}
                      </div>
                      <div className="space-y-3 rounded-lg border border-border/50 p-3">
                        <div>
                          <h4 className="text-sm font-semibold">Messquellen</h4>
                          <p className="text-xs text-muted-foreground mt-1">Jede Messung kann unabhängig intern oder extern bezogen werden. Aktuelle Werte werden angezeigt.</p>
                        </div>
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                          {baseSensorMeasurements.map((measurement) => {
                            const allRegs = ((registers as any[]) || []).filter((r: any) => {
                              const tags = r.tags || [];
                              return !r.isWritable && measurement.tags.some((tag) => tags.includes(tag)) &&
                                (!measurement.location || tags.includes(measurement.location) || (measurement.location === "indoor" && tags.includes("extract")));
                            });
                            const allowedExternal = ((externalSensors as any[]) || []).filter((s: any) => {
                              if (measurement.key === "humidity") return ["humidity", "indoor_humidity"].includes(s.sensorType);
                              return compatibleSensorTypes[measurement.key].includes(s.sensorType);
                            });
                            const source = params.sensorSources?.[measurement.key] || "internal";
                            const current = measurementValue(source, measurement);
                            return <div key={measurement.key} className="space-y-1.5">
                              <Label className="text-xs">{measurement.label}</Label>
                              <Select value={source} onValueChange={(v) => handleParamChange("sensorSources", { ...(params.sensorSources || {}), [measurement.key]: v })}>
                                <SelectTrigger><SelectValue /></SelectTrigger>
                                <SelectContent>
                                  <SelectItem value="internal">Intern — automatisch</SelectItem>
                                  {allRegs.map((r: any) => <SelectItem key={`reg-${r.id}`} value={`internal:${r.id}`}>Intern — {r.name}</SelectItem>)}
                                  {allowedExternal.map((s: any) => <SelectItem key={`ext-${s.id}`} value={`external:${s.id}`}>Extern — {s.name}</SelectItem>)}
                                </SelectContent>
                              </Select>
                              <p className={`text-xs ${current === null || current === undefined ? "text-amber-400" : "text-muted-foreground"}`}>
                                Aktuell: {current === null || current === undefined || current === "" ? "nicht verfügbar" : `${current} ${measurement.unit}`}
                              </p>
                            </div>;
                          })}
                        </div>
                      </div>
                    </>
                  )}

                  {isBaseProfile && (
                    <div className="space-y-3 rounded-lg border border-border/50 p-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <h4 className="text-sm font-semibold">Lüftersteuerung</h4>
                          <p className="text-xs text-muted-foreground mt-0.5">
                            Standardmäßig nutzt das Grundprofil die 3 festen Stufen. Optional kann die Lüftung feiner in Prozent geregelt werden.
                          </p>
                        </div>
                        <div className="inline-grid grid-cols-2 rounded-md border border-border/60 bg-muted/40 p-0.5 text-xs" role="group" aria-label="Lüftersteuerung Modus">
                          <button
                            type="button"
                            onClick={() => handleParamChange("fanControlMode", "stages")}
                            className={`rounded px-3 py-1 font-medium transition-colors ${
                              baseFanMode === "stages" ? "bg-background text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground"
                            }`}
                            data-testid="button-base-fan-mode-stages"
                          >
                            Stufen (1–3)
                          </button>
                          <button
                            type="button"
                            onClick={() => handleParamChange("fanControlMode", "percent")}
                            className={`rounded px-3 py-1 font-medium transition-colors ${
                              baseFanMode === "percent" ? "bg-background text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground"
                            }`}
                            data-testid="button-base-fan-mode-percent"
                          >
                            Prozent (%)
                          </button>
                        </div>
                      </div>

                      {baseFanMode === "percent" ? (
                        <>
                          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                            {[
                              ["baseFanPercent", "Grundlüftung (%)", 35],
                              ["activeFanPercent", "Aktive Lüftung (%)", 65],
                              ["maxFanPercent", "Maximale Lüftung (%)", 100],
                            ].map(([key, label, fallback]) => {
                              const rawValue = params[key as string];
                              const inputValue = rawValue === undefined ? fallback : (rawValue ?? "");
                              return (
                                <div key={key as string} className="space-y-1.5">
                                  <Label htmlFor={`input-${key}`} className="text-xs">{label}</Label>
                                  <Input
                                    id={`input-${key}`}
                                    type="number"
                                    min={fanPercentBounds.min}
                                    max={fanPercentBounds.max}
                                    step={1}
                                    value={inputValue}
                                    onChange={(e) => {
                                      if (e.target.value === "") {
                                        handleParamChange(key as string, null);
                                        return;
                                      }
                                      const parsed = Number(e.target.value);
                                      if (!Number.isNaN(parsed)) {
                                        handleParamChange(key as string, parsed);
                                      }
                                    }}
                                    onBlur={() => {
                                      const current = params[key as string];
                                      const num = current === null || current === undefined || current === ""
                                        ? (fallback as number)
                                        : Number(current);
                                      const clamped = Number.isFinite(num)
                                        ? Math.max(fanPercentBounds.min, Math.min(fanPercentBounds.max, Math.round(num)))
                                        : (fallback as number);
                                      handleParamChange(key as string, clamped);
                                    }}
                                    data-testid={`input-param-${key}`}
                                  />
                                </div>
                              );
                            })}
                          </div>
                          <p className="text-xs text-muted-foreground">
                            Zulässiger Bereich laut Gerät: {fanPercentBounds.min}–{fanPercentBounds.max} %. Eine Abschaltung (0 %) erfolgt nicht über die Lüfterleistung, sondern ausschließlich über Hitzeschutz / System State.
                          </p>
                        </>
                      ) : (
                        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                          {renderParamInput("baseFanSpeed", params.baseFanSpeed ?? 1, "Grundlüftung (Stufe 1–3)")}
                          {renderParamInput("activeFanSpeed", params.activeFanSpeed ?? 2, "Aktive Lüftung (Stufe 1–3)")}
                          {renderParamInput("maxFanSpeed", params.maxFanSpeed ?? 3, "Max. Lüfterstufe (Stufe 1–3)")}
                        </div>
                      )}
                    </div>
                  )}

                  {isBaseProfile && (
                    <div className="space-y-3 rounded-lg border border-border/50 p-3">
                      <h4 className="text-sm font-semibold">Hitzeschutz und Heizung</h4>
                      {renderParamInput("heatProtectionEnabled", params.heatProtectionEnabled, "Hitzeschutz aktivieren")}
                      <div className={params.heatProtectionEnabled === false ? "opacity-50 pointer-events-none" : ""}>
                        {renderParamInput("heatShutdownAbove", params.heatShutdownAbove, "Standby ab Außentemperatur (°C)")}
                      </div>
                      <p className="text-xs text-muted-foreground">Bei erhöhtem CO₂ oder erhöhter Feuchte bleibt die notwendige Lüftung aktiv. Bei fehlenden/veralteten benötigten Sensorwerten wird kein Standby ausgelöst.</p>
                      {renderParamInput("useHeater", params.useHeater, "Heizregister nutzen")}
                    </div>
                  )}
                  {/* Setpoint params */}
                  {setpointEntries.length > 0 && (
                    <div className="space-y-3">
                      <h4 className="text-sm font-semibold">Sollwert</h4>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                        {setpointEntries.map(([key, label]) =>
                          renderParamInput(key, params[key], label as string)
                        )}
                      </div>
                    </div>
                  )}

                  {/* External sensor toggle + per-type sensor pickers */}
                  {!isBaseProfile && dialogParamEntries.some(([key]) => key === "useExternalSensors") && (
                    <div className="space-y-3">
                      <h4 className="text-sm font-semibold">Externe Sensoren</h4>
                      <div className="grid grid-cols-1 gap-4">
                        {dialogParamEntries
                          .filter(([key]) => key === "useExternalSensors")
                          .map(([key, label]) =>
                            renderParamInput(key, params[key], label as string)
                          )}
                      </div>
                      {params.useExternalSensors && (() => {
                        const ct = editingProfile
                          ? (editingProfile.schemaType || editingProfile.controlType)
                          : selectedTemplate;
                        const needed = profileSensorTypes[ct] || [];
                        if (needed.length === 0) return null;
                        const allSensors = (externalSensors as any[]) || [];
                        return (
                          <div className="space-y-3 rounded-lg border border-border/40 bg-muted/20 p-3">
                            <p className="text-xs text-muted-foreground">
                              Wählen Sie für jeden Messwert den gewünschten Sensor.
                              „Automatisch“ nutzt den besten passenden Gerätesensor.
                            </p>
                            {needed.map(({ key: sType, label: sLabel }) => {
                              const compatible = allSensors.filter((s: any) =>
                                (compatibleSensorTypes[sType] || []).includes(s.sensorType)
                              );
                              const IconComp = sType === "indoor_temp" ? Thermometer
                                : sType === "outdoor_temp" ? Sun
                                : sType === "humidity"     ? Droplets
                                : Wind;
                              return (
                                <div key={sType} className="space-y-1.5">
                                  <Label className="text-xs font-medium flex items-center gap-1.5">
                                    <IconComp className="w-3.5 h-3.5 text-muted-foreground" />
                                    {sLabel}
                                  </Label>
                                  <Select
                                    value={sensorMappings[sType] || "none"}
                                    onValueChange={(v) =>
                                      setSensorMappings((prev) => ({ ...prev, [sType]: v === "none" ? "" : v }))
                                    }
                                  >
                                    <SelectTrigger data-testid={`select-sensor-${sType}`}>
                                      <SelectValue placeholder="Automatisch" />
                                    </SelectTrigger>
                                    <SelectContent>
                                      <SelectItem value="none">
                                        Automatisch (Gerätesensor bevorzugt)
                                      </SelectItem>
                                      {compatible.length > 0 ? compatible.map((s: any) => (
                                        <SelectItem key={s.id} value={String(s.id)}>
                                          {s.name}
                                          {s.unit ? ` (${s.unit})` : ""}
                                          {s.lastValue !== null ? ` — aktuell: ${s.lastValue}` : ""}
                                        </SelectItem>
                                      )) : (
                                        <SelectItem value="__none__" disabled>
                                          Keine passenden Sensoren verfügbar
                                        </SelectItem>
                                      )}
                                    </SelectContent>
                                  </Select>
                                </div>
                              );
                            })}
                          </div>
                        );
                      })()}
                      {!params.useExternalSensors && (
                        <p className="text-xs text-muted-foreground">
                          Konfigurieren Sie externe Sensoren im Reiter „Konfiguration“.
                        </p>
                      )}
                    </div>
                  )}

                  {/* Heater toggle */}
                  {!isBaseProfile && dialogParamEntries.some(([key]) => key === "useHeater") && (
                    <div className="space-y-3">
                      <h4 className="text-sm font-semibold">Heizung</h4>
                      <div className="grid grid-cols-1 gap-4">
                        {dialogParamEntries
                          .filter(([key]) => key === "useHeater")
                          .map(([key, label]) =>
                            renderParamInput(key, params[key], label as string)
                          )}
                      </div>
                      <p className="text-xs text-muted-foreground">
                        Nutzt das integrierte Elektro-Heizregister, wenn die Außenluft zu kalt ist, um den Sollwert allein durch Lüften zu erreichen.
                      </p>
                    </div>
                  )}

                  {/* Hitzeschutz toggle + threshold + override thresholds */}
                  {!isBaseProfile && dialogParamEntries.some(([key]) => key === "heatProtectionEnabled") && (
                    <div className="space-y-3">
                      <h4 className="text-sm font-semibold">Hitzeschutz</h4>
                      {renderParamInput("heatProtectionEnabled", params["heatProtectionEnabled"], "Hitzeschutz aktivieren")}

                      {/* All three threshold fields share the same enabled/disabled state */}
                      {(() => {
                        const off = params.heatProtectionEnabled === false;
                        const fieldClass = off ? "opacity-40" : "";
                        const labelClass = `text-sm ${off ? "text-muted-foreground/50" : ""}`;
                        return (
                          <div className={`space-y-4 ${off ? "pointer-events-none select-none" : ""}`}>
                            {/* Abschalten ab */}
                            <div className="space-y-2">
                              <Label className={labelClass}>Abschalten ab (°C, Standard: 32)</Label>
                              <Input
                                type="number"
                                value={params.heatShutdownAbove ?? 32}
                                disabled={off}
                                onChange={(e) => {
                                  if (e.target.value === "") { handleParamChange("heatShutdownAbove", null); return; }
                                  handleParamChange("heatShutdownAbove", Number(e.target.value));
                                }}
                                step={1} min={20} max={50}
                                data-testid="input-param-heatShutdownAbove"
                                className={fieldClass}
                              />
                              <p className="text-xs text-muted-foreground">
                                {off
                                  ? "Hitzeschutz ist deaktiviert – der gespeicherte Schwellenwert bleibt erhalten."
                                  : "Anlage geht auf Standby, sobald die Außentemperatur diesen Wert überschreitet."}
                              </p>
                            </div>

                            {/* Override-Schwellenwerte */}
                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                              <div className="space-y-2">
                                <Label className={labelClass}>CO₂-Override (ppm, Standard: 1000)</Label>
                                <Input
                                  type="number"
                                  value={params.co2OverrideThreshold ?? 1000}
                                  disabled={off}
                                  onChange={(e) => {
                                    if (e.target.value === "") { handleParamChange("co2OverrideThreshold", null); return; }
                                    handleParamChange("co2OverrideThreshold", Number(e.target.value));
                                  }}
                                  step={50} min={400} max={5000}
                                  data-testid="input-param-co2OverrideThreshold"
                                  className={fieldClass}
                                />
                              </div>
                              <div className="space-y-2">
                                <Label className={labelClass}>Feuchte-Override (%, Standard: 65)</Label>
                                <Input
                                  type="number"
                                  value={params.humidityOverrideThreshold ?? 65}
                                  disabled={off}
                                  onChange={(e) => {
                                    if (e.target.value === "") { handleParamChange("humidityOverrideThreshold", null); return; }
                                    handleParamChange("humidityOverrideThreshold", Number(e.target.value));
                                  }}
                                  step={1} min={30} max={100}
                                  data-testid="input-param-humidityOverrideThreshold"
                                  className={fieldClass}
                                />
                              </div>
                            </div>
                            {!off && (
                              <p className="text-xs text-muted-foreground">
                                Überschreitet CO₂ oder Feuchte den Override-Wert, bleibt die Anlage auf Stufe 1 aktiv — auch wenn Hitzeschutz greifen würde.
                              </p>
                            )}
                          </div>
                        );
                      })()}
                    </div>
                  )}

                  {/* Expert params collapsible */}
                  {expertEntries.length > 0 && (
                    <div className="border rounded-lg">
                      <button
                        type="button"
                        aria-expanded={showExpert}
                        onClick={() => setShowExpert((s) => !s)}
                        className="w-full flex items-center justify-between p-3 text-sm font-medium hover:bg-muted/50 rounded-lg"
                        data-testid="button-toggle-expert"
                      >
                        <div className="flex items-center gap-2">
                          <Settings2 className="h-4 w-4 text-muted-foreground" />
                          <span>Erweitert</span>
                        </div>
                        {showExpert ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
                      </button>
                      {showExpert && (
                        <div className="p-3 pt-0 grid grid-cols-1 sm:grid-cols-2 gap-4">
                          {expertEntries.map(([key, label]) =>
                            renderParamInput(key, params[key], label as string)
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}

              <div className="flex justify-end gap-2 pt-4">
                <Button variant="outline" onClick={() => setDialogOpen(false)}>
                  Abbrechen
                </Button>
                <Button
                  onClick={handleSave}
                  disabled={(!selectedTemplate && !editingProfile) || !name || createProfile.isPending || updateProfile.isPending}
                  data-testid="button-save-control-profile"
                >
                  {editingProfile ? "Speichern" : "Erstellen"}
                </Button>
              </div>
            </div>
          </DialogContent>
        </Dialog>
      </div>

      {/* Grundprofil is always the primary configuration, never an equal legacy card. */}
      <section
        className="rounded-xl border-2 border-primary/30 bg-primary/[0.04] p-4 sm:p-5"
        data-testid="primary-base-profile"
        aria-labelledby="base-profile-heading"
      >
        {profilesLoading ? (
          <div className="space-y-3" aria-label="Grundprofil wird geladen">
            <Skeleton className="h-7 w-48" />
            <Skeleton className="h-16 w-full" />
          </div>
        ) : baseProfile ? (
          <>
            <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
              <div className="flex items-start gap-3">
                <div className="rounded-lg bg-primary/10 p-2.5 text-primary">
                  <Gauge className="h-5 w-5" aria-hidden="true" />
                </div>
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <h4 id="base-profile-heading" className="text-base font-semibold">Grundprofil</h4>
                    <Badge variant={baseProfile.enabled ? "default" : "secondary"}>
                      {baseProfile.enabled ? "Aktiv" : "Inaktiv"}
                    </Badge>
                    <span className="text-sm text-muted-foreground">{baseProfile.name}</span>
                  </div>
                  <p className="mt-1 text-sm text-muted-foreground">
                    Zentrale Regelung für Wetter, Temperatur und Raumluft. Wenn aktiviert, werden andere Regelungen pausiert.
                  </p>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2 sm:self-start">
                <div className="flex items-center gap-2">
                  <Label htmlFor={`base-profile-enabled-${baseProfile.id}`} className="text-sm">
                    {baseProfile.enabled ? "Aktiviert" : "Deaktiviert"}
                  </Label>
                  <Switch
                    id={`base-profile-enabled-${baseProfile.id}`}
                    aria-label="Grundprofil aktivieren"
                    checked={!!baseProfile.enabled}
                    onCheckedChange={() => handleToggle(baseProfile)}
                    data-testid={`switch-profile-enabled-${baseProfile.id}`}
                  />
                </div>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => handleEdit(baseProfile)}
                  aria-label="Grundprofil bearbeiten"
                  data-testid={`button-edit-profile-${baseProfile.id}`}
                >
                  <Settings2 className="mr-1.5 h-4 w-4" aria-hidden="true" />
                  Einstellungen
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label="Grundprofil löschen"
                  disabled={deleteProfile.isPending}
                  onClick={() => {
                    if (window.confirm("Grundprofil wirklich löschen? Andere aktive Regelungen übernehmen anschließend wieder die Steuerung.")) {
                      deleteProfile.mutate(baseProfile.id);
                    }
                  }}
                  data-testid={`button-delete-profile-${baseProfile.id}`}
                >
                  <Trash2 className="h-3.5 w-3.5 text-destructive" />
                </Button>
              </div>
            </div>
            <div className="mt-4 rounded-lg border border-primary/20 bg-background/60 p-3 text-sm" data-testid="base-profile-priority">
              <div className="flex items-center gap-2 font-medium text-primary">
                <Gauge className="h-4 w-4" aria-hidden="true" />
                {baseProfile.enabled ? "Grundprofil hat Vorrang" : "Zentrale Regelung"}
              </div>
              <p className="mt-1 text-muted-foreground">
                Wetter-, CO₂- und Feuchteanforderungen werden zusammengeführt; die höchste angeforderte Lüfterstufe gewinnt. CO₂ und Feuchte können den Hitzeschutz-Standby übersteuern.
                {baseProfile.enabled
                  ? " Weitere Regelungen sowie ältere Lüfter- und Modusregeln sind pausiert, nicht gelöscht."
                  : " Weitere Regelungen bleiben verfügbar, solange das Grundprofil deaktiviert ist."}
              </p>
            </div>
            <div className="mt-3 flex flex-wrap gap-x-5 gap-y-2 text-sm" aria-label="Grundprofil-Sollwerte">
              {[
                ["Raum-Soll", baseProfile.parameters?.roomSetpoint, "°C"],
                ["CO₂-Soll", baseProfile.parameters?.co2Setpoint, "ppm"],
                ["Feuchte-Soll", baseProfile.parameters?.humiditySetpoint, "%"],
              ].map(([label, value, unit]) => (
                <div key={label as string} className="text-muted-foreground">
                  <span>{label}: </span>
                  <span className="font-medium tabular-nums text-foreground">
                    {value === undefined || value === null ? "nicht festgelegt" : `${value} ${unit}`}
                  </span>
                </div>
              ))}
              <span className="text-muted-foreground">
                Raumluft: {baseProfile.parameters?.co2ControlEnabled ? "CO₂ aktiv" : "CO₂ aus"} · {baseProfile.parameters?.humidityControlEnabled ? "Feuchte aktiv" : "Feuchte aus"}
              </span>
              <span className="text-muted-foreground" data-testid="base-profile-fan-mode-summary">
                Lüfter:{" "}
                <span className="font-medium text-foreground">
                  {baseProfile.parameters?.fanControlMode === "percent"
                    ? `Prozent (${baseProfile.parameters?.baseFanPercent ?? 35} / ${baseProfile.parameters?.activeFanPercent ?? 65} / ${baseProfile.parameters?.maxFanPercent ?? 100} %)`
                    : `Stufen (${baseProfile.parameters?.baseFanSpeed ?? 1} / ${baseProfile.parameters?.activeFanSpeed ?? 2} / ${baseProfile.parameters?.maxFanSpeed ?? 3})`}
                </span>
              </span>
            </div>
            {baseProfile.enabled && (() => {
              const heat = getHeatProtectionStatus(logs || [], baseProfile.id);
              const hold = getHoldStatus(logs || [], baseProfile.id);
              return (
                <div className="mt-3 flex flex-wrap gap-2">
                  {heat.standby && <Badge variant="outline" data-testid={`badge-heatprotection-${baseProfile.id}`}>Hitzeschutz aktiv</Badge>}
                  {heat.override && <Badge variant="outline" title={heat.overrideReason || undefined}>Hitzeschutz übersteuert</Badge>}
                  {hold.active && <Badge variant="outline">Haltezeit{hold.remainingMin !== null ? ` – noch ${hold.remainingMin} Min.` : ""}</Badge>}
                </div>
              );
            })()}
          </>
        ) : (
          <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-start gap-3">
              <div className="rounded-lg bg-primary/10 p-2.5 text-primary">
                <Gauge className="h-5 w-5" aria-hidden="true" />
              </div>
              <div>
                <h4 id="base-profile-heading" className="text-base font-semibold">Grundprofil</h4>
                <p className="mt-1 max-w-2xl text-sm text-muted-foreground">
                  Richten Sie hier die zentrale Regelung für Wetter, Temperatur und Raumluft ein. Weitere Regelungen bleiben separat verfügbar.
                </p>
              </div>
            </div>
            <Button
              onClick={() => openCreateProfile("base_profile")}
              disabled={templatesLoading || !templates?.base_profile}
              aria-label="Grundprofil einrichten"
              data-testid="button-setup-base-profile"
            >
              <Plus className="mr-2 h-4 w-4" aria-hidden="true" />
              {templatesLoading ? "Vorlage wird geladen …" : "Grundprofil einrichten"}
            </Button>
          </div>
        )}
      </section>

      <section className="space-y-3" aria-labelledby="other-profiles-heading">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <div>
            <h4 id="other-profiles-heading" className="text-base font-semibold">Weitere Regelungen</h4>
            <p className="text-sm text-muted-foreground">
              Zusätzliche Profile und ältere Regelungsarten.
            </p>
          </div>
          {baseProfile?.enabled && (
            <p className="text-xs text-muted-foreground">Pausiert, solange das Grundprofil aktiv ist.</p>
          )}
        </div>
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3">
        {profilesLoading ? (
          <>
            <Skeleton className="h-40" />
            <Skeleton className="h-40" />
            <Skeleton className="h-40" />
          </>
        ) : profiles && profiles.some((profile: any) => (profile.schemaType || profile.controlType) !== "base_profile") ? (
          profiles.filter((profile: any) => (profile.schemaType || profile.controlType) !== "base_profile").map((profile: any) => {
            const controlType = profile.schemaType || profile.controlType;
            const Icon = controlTypeIcons[controlType] || Bot;
            const unit = controlTypeUnits[controlType] || "";
            const setpoint = getSetpointValue(controlType, profile.parameters || {});
            const setpointLabel = getSetpointLabel(controlType, profile.parameters || {});
            const enabled = profile.enabled;
            const pausedByBase = enabled && !!baseProfile?.enabled;

            return (
              <Card
                key={profile.id}
                className={`p-4 border-border/40 transition-opacity ${!enabled || pausedByBase ? "opacity-60" : ""}`}
                data-testid={`card-control-profile-${profile.id}`}
              >
                <div className="flex items-start justify-between mb-3">
                  <div className="flex items-center gap-2">
                    <div className={`p-2 rounded-lg ${enabled ? "bg-primary/10" : "bg-muted"}`}>
                      <Icon className={`h-4 w-4 ${enabled ? "text-primary" : "text-muted-foreground"}`} />
                    </div>
                    <div>
                      <div className="flex items-center gap-2">
                        <h4 className="font-medium text-sm">{profile.name}</h4>
                        <Badge
                          variant={enabled && !pausedByBase ? "default" : "secondary"}
                          className="text-[10px] px-1.5 py-0"
                        >
                          {!enabled ? "Inaktiv" : pausedByBase ? "Pausiert" : "Aktiv"}
                        </Badge>
                      </div>
                      <p className="text-xs text-muted-foreground">
                        {controlTypeLabels[controlType] || controlType}
                      </p>
                    </div>
                  </div>
                  <div className="flex items-center gap-1">
                    <Switch
                      checked={enabled}
                      onCheckedChange={() => handleToggle(profile)}
                      aria-label={`${profile.name} ${enabled ? "deaktivieren" : "aktivieren"}`}
                      data-testid={`switch-profile-enabled-${profile.id}`}
                    />
                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-7 w-7"
                      onClick={() => handleEdit(profile)}
                      aria-label={`${profile.name} bearbeiten`}
                      data-testid={`button-edit-profile-${profile.id}`}
                    >
                      <Pencil className="h-3.5 w-3.5" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-7 w-7"
                      onClick={() => deleteProfile.mutate(profile.id)}
                      aria-label={`${profile.name} löschen`}
                      data-testid={`button-delete-profile-${profile.id}`}
                    >
                      <Trash2 className="h-3.5 w-3.5 text-destructive" />
                    </Button>
                  </div>
                </div>

                {pausedByBase && (
                  <p className="mb-3 rounded border border-amber-500/20 bg-amber-500/5 px-2 py-1.5 text-xs text-amber-300">
                    Pausiert, solange das Grundprofil aktiv ist. Einstellungen bleiben gespeichert.
                  </p>
                )}

                {/* Setpoint quick edit */}
                {setpoint !== null && controlType !== "base_profile" && (
                  <div className="space-y-2">
                    <div className="flex items-center justify-between">
                      <Label className="text-xs text-muted-foreground">{setpointLabel}</Label>
                      <span className="text-xs font-medium tabular-nums">
                        {setpoint.toFixed(1)} {unit}
                      </span>
                    </div>
                    <div className="flex items-center gap-2">
                      <Input
                        type="number"
                        value={setpoint}
                        onChange={(e) => {
                          const val = e.target.value === "" ? 0 : Number(e.target.value);
                          handleQuickSetpoint(profile, val);
                        }}
                        step={0.1}
                        className="text-sm"
                        data-testid={`input-setpoint-${profile.id}`}
                      />
                      <span className="text-sm text-muted-foreground w-8">{unit}</span>
                    </div>
                  </div>
                )}

                {/* Hold-time indicator */}
                {enabled && (() => {
                  const holdStatus = getHoldStatus(logs || [], profile.id);
                  if (!holdStatus.active) return null;
                  return (
                    <div
                      className="mt-3 flex items-center gap-1.5 text-xs text-amber-500 dark:text-amber-400"
                      data-testid={`status-holdtime-${profile.id}`}
                    >
                      <Timer className="h-3 w-3 shrink-0" />
                      <span>
                        Haltezeit{holdStatus.remainingMin !== null ? ` – noch ${holdStatus.remainingMin} Min.` : ""}
                      </span>
                    </div>
                  );
                })()}

                {/* Heat-protection status badges */}
                {enabled && !pausedByBase && ["weather_compensated", "base_profile"].includes(controlType) && (() => {
                  const heatStatus = getHeatProtectionStatus(logs || [], profile.id);
                  if (!heatStatus.standby && !heatStatus.override) return null;
                  return (
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      {heatStatus.standby && (
                        <Badge
                          variant="outline"
                          className="gap-1 text-[10px] px-1.5 py-0 border-orange-500/50 bg-orange-500/10 text-orange-500"
                          data-testid={`badge-heatprotection-${profile.id}`}
                        >
                          🌡 Hitzeschutz aktiv
                        </Badge>
                      )}
                      {heatStatus.override && (
                        <Badge
                          variant="outline"
                          className="gap-1 text-[10px] px-1.5 py-0 border-sky-500/50 bg-sky-500/10 text-sky-400"
                          data-testid={`badge-heatprotection-override-${profile.id}`}
                        >
                          ⚠ {heatStatus.overrideReason ? `Override: ${heatStatus.overrideReason}` : "Override aktiv"}
                        </Badge>
                      )}
                    </div>
                  );
                })()}

                {/* Status indicators */}
                {enabled && (
                  <div className="mt-2 flex items-center gap-2 text-xs text-muted-foreground">
                    <Power className={`h-3 w-3 ${pausedByBase ? "text-amber-500" : "text-green-500"}`} />
                    <span>{pausedByBase ? "Regelung pausiert" : "Regelung aktiv"}</span>
                    {profile.parameters?.useHeater && (
                      <Badge variant="outline" className="ml-1 gap-1 text-[10px] px-1.5 py-0 border-orange-500/50 text-orange-400">
                        <Flame className="h-2.5 w-2.5" />
                        Heizung
                      </Badge>
                    )}
                    {profile.parameters?.outputMin !== undefined && (
                      <span className="ml-auto">
                        Lüfter {profile.parameters.outputMin}–{profile.parameters.outputMax}
                      </span>
                    )}
                  </div>
                )}
              </Card>
            );
          })
        ) : (
          <div className="col-span-full rounded-xl border border-dashed py-8 text-center">
            <Bot className="mx-auto mb-2 h-7 w-7 text-muted-foreground" aria-hidden="true" />
            <p className="text-sm font-medium">Noch keine weiteren Regelungen</p>
            <p className="mt-1 text-sm text-muted-foreground">
              Das Grundprofil bleibt Ihre zentrale Regelung. Zusätzliche Profile können Sie hier jederzeit ergänzen.
            </p>
          </div>
        )}
        </div>
      </section>

      {/* Regulation Logs */}
      <Accordion type="single" collapsible>
        <AccordionItem value="logs">
          <AccordionTrigger>
            <div className="flex items-center gap-2">
              <History className="h-4 w-4" />
              <span>Regelungsverlauf</span>
              <span className="text-xs font-normal text-muted-foreground">Neueste 750 Einträge pro Gerät</span>
              {logTotal > 0 && (
                <Badge variant="outline" className="text-xs">{logTotal}</Badge>
              )}
            </div>
          </AccordionTrigger>
          <AccordionContent>
            {logsLoading ? (
              <Skeleton className="h-24" />
            ) : logs && logs.length > 0 ? (
              <div className="space-y-2">
                <div className="space-y-2 max-h-96 overflow-y-auto">
                  {logs.map((log: any) => (
                    <div
                      key={log.id}
                      className="text-sm p-2 rounded bg-muted/50"
                      data-testid={`control-log-${log.id}`}
                    >
                      <div className="flex items-center justify-between">
                        <span className="font-medium">
                          {controlTypeLabels[log.controlType] || log.controlType || log.schemaType || "Unbekannt"}
                        </span>
                        <span className="text-xs text-muted-foreground">
                          {new Date(log.timestamp).toLocaleString("de-DE")}
                        </span>
                      </div>
                      <p className="text-muted-foreground mt-1">
                        {log.actionTaken} — {log.message}
                      </p>
                      {log.success === false && (
                        <Badge variant="destructive" className="text-xs mt-1">Fehlgeschlagen</Badge>
                      )}
                    </div>
                  ))}
                </div>
                {logTotalPages > 1 && (
                  <div className="flex items-center justify-between pt-2 border-t">
                    <span className="text-xs text-muted-foreground">
                      Seite {logPage} von {logTotalPages} ({logTotal} Einträge)
                    </span>
                    <div className="flex items-center gap-1">
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => setLogPage(p => Math.max(1, p - 1))}
                        disabled={logPage <= 1}
                        className="h-7 px-2 text-xs"
                      >
                        ‹ Zurück
                      </Button>
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => setLogPage(p => Math.min(logTotalPages, p + 1))}
                        disabled={logPage >= logTotalPages}
                        className="h-7 px-2 text-xs"
                      >
                        Weiter ›
                      </Button>
                    </div>
                  </div>
                )}
              </div>
            ) : (
              <p className="text-sm text-muted-foreground text-center py-4">
                Noch keine Regelungsaktionen aufgezeichnet
              </p>
            )}
          </AccordionContent>
        </AccordionItem>
      </Accordion>
    </div>
  );
}
