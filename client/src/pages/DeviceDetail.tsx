import { useEffect, useState } from "react";
import { useParams, Link, useLocation } from "wouter";
import { useDevice, useConnectDevice, usePollDevice, useReconnectDevice, useDevices, useDeleteDevice } from "@/hooks/use-devices";
import { useRegisters } from "@/hooks/use-registers";
import { useExternalSensors } from "@/hooks/use-external-sensors";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Separator } from "@/components/ui/separator";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { RefreshCw, Power, AlertCircle, Settings2, Sliders, LayoutDashboard, Bot, CheckCircle2, Clock, Thermometer, Droplets, Wind, Sun, Moon, Trash2, Radio, RotateCcw } from "lucide-react";
import { AddRegisterDialog } from "@/components/AddRegisterDialog";
import { AddDeviceDialog } from "@/components/AddDeviceDialog";
import { RegisterCard } from "@/components/RegisterCard";
import { DeviceOverview } from "@/components/DeviceOverview";
import { SensorHistoryChart } from "@/components/SensorHistoryChart";
import { BaseProfileHistoryChart } from "@/components/BaseProfileHistoryChart";
import { isHistoryTime } from "@/lib/history-comparison";
import { AutomationPanel } from "@/components/AutomationPanel";
import { ExternalSensorsPanel } from "@/components/ExternalSensorsPanel";
import { MqttSettings } from "@/components/MqttSettings";
import { DeviceConnectionSettings } from "@/components/DeviceConnectionSettings";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Card, CardContent } from "@/components/ui/card";
import { useControlProfiles } from "@/hooks/use-control-profiles";
import { useAppStatus } from "@/hooks/use-sensor-history";
import { formatDistanceToNow } from "date-fns";
import type { ControlProfile, ExternalSensor } from "@shared/schema";
import {
  isFanStageRegister,
  isManualFanPercentRegister,
  isMaxFanLimitRegister,
  isMinFanLimitRegister,
} from "@shared/fan-speed";

function ExternalSensorValueCard({ sensor }: { sensor: ExternalSensor }) {
  const isHumidity = sensor.sensorType.includes("humidity");
  const isCo2 = sensor.sensorType === "co2";
  const Icon = isCo2 ? Wind : Droplets;
  const colorClass = isCo2 ? "text-green-400" : "text-blue-400";

  return (
    <Card className="border-border/40 bg-card/50 relative group" data-testid={`card-ext-sensor-${sensor.id}`}>
      <CardContent className="p-4">
        <div className="flex items-start justify-between mb-2">
          <div className="flex items-center gap-2">
            <Icon className={`w-4 h-4 ${colorClass}`} />
            <span className="text-sm font-medium truncate">{sensor.name}</span>
          </div>
          <Badge variant="outline" className="text-[10px] shrink-0 gap-1">
            <Radio className="w-2.5 h-2.5" /> extern
          </Badge>
        </div>
        <div className={`text-2xl font-bold font-mono ${colorClass}`}>
          {sensor.lastValue ?? "–"}
          {sensor.unit && <span className="text-sm font-normal text-muted-foreground ml-1">{sensor.unit}</span>}
        </div>
        {sensor.entityId && (
          <div className="text-[10px] text-muted-foreground font-mono mt-1 truncate">{sensor.entityId}</div>
        )}
        {sensor.updatedAt && (
          <div className="text-[10px] text-muted-foreground mt-0.5">
            {formatDistanceToNow(new Date(sensor.updatedAt))} ago
          </div>
        )}
      </CardContent>
    </Card>
  );
}

const schemaTypeLabel: Record<string, string> = {
  base_profile: "Grundprofil · Wetter + Raumluft",
  temperature_control: "Temperaturregelung",
  humidity_control: "Feuchtigkeitsregelung",
  co2_control: "CO₂-Regelung",
  summer_winter: "Sommer/Winter",
  night_setback: "Nachtabsenkung",
  weather_compensated: "Witterungsgeführt",
};

const schemaTypeIcon: Record<string, JSX.Element> = {
  base_profile: <Wind className="w-4 h-4 text-cyan-400" />,
  temperature_control: <Thermometer className="w-4 h-4 text-orange-400" />,
  humidity_control: <Droplets className="w-4 h-4 text-blue-400" />,
  co2_control: <Wind className="w-4 h-4 text-green-400" />,
  summer_winter: <Sun className="w-4 h-4 text-amber-400" />,
  night_setback: <Moon className="w-4 h-4 text-indigo-400" />,
  weather_compensated: <Wind className="w-4 h-4 text-cyan-400" />,
};

function ActiveProfileCard({ profile }: { profile: ControlProfile }) {
  const params = profile.parameters as Record<string, any>;
  const timeRange = profile.timeFrom && profile.timeTo
    ? `${profile.timeFrom} – ${profile.timeTo}`
    : null;
  const seasonLabel: Record<string, string> = { all: "Ganzjährig", summer: "Sommer", winter: "Winter" };

  return (
    <Card className="border-border/40 bg-card/60">
      <CardContent className="p-4">
        <div className="flex items-start justify-between gap-2 mb-2">
          <div className="flex items-center gap-2">
            {schemaTypeIcon[profile.schemaType] ?? <Bot className="w-4 h-4 text-primary" />}
            <span className="font-medium text-sm">{profile.name}</span>
          </div>
          <CheckCircle2 className="w-4 h-4 text-green-500 shrink-0 mt-0.5" />
        </div>
        <div className="text-xs text-muted-foreground mb-2">
          {schemaTypeLabel[profile.schemaType] ?? profile.schemaType}
        </div>
        <div className="flex flex-wrap gap-1.5">
          {params?.targetTemp !== undefined && (
            <Badge variant="outline" className="text-[11px]">Soll {params.targetTemp} °C</Badge>
          )}
          {params?.targetHumidity !== undefined && (
            <Badge variant="outline" className="text-[11px]">Soll {params.targetHumidity} %</Badge>
          )}
          {params?.targetCo2 !== undefined && (
            <Badge variant="outline" className="text-[11px]">Soll {params.targetCo2} ppm</Badge>
          )}
          {params?.nightSetpointTemp !== undefined && (
            <Badge variant="outline" className="text-[11px]">Nacht {params.nightSetpointTemp} °C</Badge>
          )}
          {timeRange && (
            <Badge variant="secondary" className="text-[11px] gap-1">
              <Clock className="w-3 h-3" />{timeRange}
            </Badge>
          )}
          {profile.season && profile.season !== "all" && (
            <Badge variant="secondary" className="text-[11px]">{seasonLabel[profile.season]}</Badge>
          )}
        </div>
      </CardContent>
    </Card>
  );
}

export default function DeviceDetail() {
  const [historyWindowEnd, setHistoryWindowEnd] = useState(() => Date.now());
  const [activeTab, setActiveTab] = useState("overview");
  const { id } = useParams();
  const deviceId = Number(id);
  const [historyComparison, setHistoryComparison] = useState<{ deviceId: number; time: number } | null>(null);
  const comparisonTime = historyComparison?.deviceId === deviceId
    && isHistoryTime(historyComparison.time)
    && historyComparison.time >= historyWindowEnd - 48 * 60 * 60 * 1000
    && historyComparison.time <= historyWindowEnd ? historyComparison.time : null;
  const onComparisonTimeChange = (time: number) => {
    if (isHistoryTime(time)) setHistoryComparison({ deviceId, time });
  };
  
  const { data: device, isLoading: isDeviceLoading } = useDevice(deviceId);
  const { data: registers, isLoading: isRegistersLoading } = useRegisters(deviceId);
  const { data: externalSensors } = useExternalSensors(deviceId);

  const { data: profiles } = useControlProfiles(deviceId);
  const enabledProfiles: ControlProfile[] = (profiles ?? []).filter((p: ControlProfile) => p.enabled);
  const activeBase = enabledProfiles.find(p => p.schemaType === "base_profile");
  const activeProfiles = activeBase ? [activeBase] : enabledProfiles;

  const { data: appStatus } = useAppStatus();
  const connectMutation = useConnectDevice();
  const pollMutation = usePollDevice();
  const reconnectMutation = useReconnectDevice();
  const { data: allDevices } = useDevices();
  const deleteDevice = useDeleteDevice();
  const [, navigate] = useLocation();
  const otherDevices = (allDevices ?? []).filter(d => d.id !== deviceId);

  useEffect(() => {
    const timer = window.setInterval(() => setHistoryWindowEnd(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!isDeviceLoading && !device) {
      navigate("/");
    }
  }, [isDeviceLoading, device]);

  if (isDeviceLoading || !device) return <div className="p-8"><Skeleton className="h-12 w-64 mb-4" /><Skeleton className="h-64 w-full" /></div>;

  const handleConnect = () => connectMutation.mutate(deviceId);
  const handlePoll = () => pollMutation.mutate(deviceId);
  const handleReconnect = () => reconnectMutation.mutate(deviceId);

  const hasTag = (r: { tags?: string[] | null }, ...t: string[]) =>
    t.some((x) => (r.tags ?? []).includes(x));

  // Group registers by type/intent — tag-based so renamed registers still land in the right group
  const controls = registers?.filter(r => r.isWritable || r.type === 'coil');
  const sensors = registers?.filter(r => !r.isWritable && r.type !== 'coil');

  // Group controls by category using tags
  const hasFanStageReg = Boolean(registers?.some(isFanStageRegister));
  const isIntegratedFanHelper = (r: { name: string; type: string; address: number }) =>
    hasFanStageReg && (isManualFanPercentRegister(r) || isMinFanLimitRegister(r) || isMaxFanLimitRegister(r));
  const systemControls    = controls?.filter(r => hasTag(r, 'power'));
  // Sourced from all registers (not just `controls`) so the read-only Bypass Status
  // register renders next to the Bypass Control card instead of a separate sensors group.
  // Manual Fan Speed (HR 17) & Min/Max limits (HR 3/4) are integrated directly into the Fan Speed card.
  const ventilationControls = registers?.filter(r =>
    hasTag(r, 'fan', 'mode', 'bypass') && !hasTag(r, 'power') && !isIntegratedFanHelper(r) && !hasTag(r, 'supply', 'extract')
  );
  const boostControls     = controls?.filter(r => hasTag(r, 'boost'));
  const otherControls     = controls?.filter(r =>
    !systemControls?.includes(r) && !ventilationControls?.includes(r) && !boostControls?.includes(r) && !isIntegratedFanHelper(r));

  // External sensors that actively provide values (lastValue != null)
  // These replace S21 register cards for sensor types the S21 doesn't have built-in.
  const activeExtByType = (type: string): ExternalSensor | undefined =>
    (externalSensors as ExternalSensor[] | undefined)?.find(
      (s) => s.sensorType === type && s.lastValue !== null
    );
  const extCo2        = activeExtByType("co2");
  const extOutdoorHum = activeExtByType("outdoor_humidity");

  // Group sensors by category using tags — exclude registers overridden by an external sensor
  const tempSensors       = sensors?.filter(r => hasTag(r, 'temperature'));
  const airQualitySensors = sensors?.filter(r => {
    if (!hasTag(r, 'humidity', 'co2')) return false;
    // Hide CO2 register when an external CO2 sensor is active
    if (extCo2 && hasTag(r, 'co2')) return false;
    // Hide outdoor humidity register when an external outdoor_humidity sensor is active
    if (extOutdoorHum && hasTag(r, 'humidity') && hasTag(r, 'outdoor')) return false;
    return true;
  });
  // Bypass status is already shown alongside Bypass Control in ventilationControls above.
  const statusSensors     = sensors?.filter(r =>
    hasTag(r, 'filter', 'status') && !hasTag(r, 'temperature', 'humidity', 'co2', 'bypass') && !isIntegratedFanHelper(r)
  );
  const otherSensors      = sensors?.filter(r =>
    !tempSensors?.includes(r) && !airQualitySensors?.includes(r) && !statusSensors?.includes(r) && !hasTag(r, 'bypass') && !isIntegratedFanHelper(r));

  return (
    <div className="min-h-screen bg-background">
      {/* Sticky Header */}
      <header className="border-b border-border/40 bg-card/50 backdrop-blur-lg sticky top-0 z-20">
        <div className="container mx-auto px-4 py-4">
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
            <div className="flex items-center gap-4">
              <div>
                <div className="flex flex-wrap items-center gap-3">
                  <h1 className="text-2xl font-bold tracking-tight break-all">{device.name}</h1>
                  <Badge variant={device.isConnected ? "success" : "destructive"}>
                    {device.isConnected ? "Online" : "Offline"}
                  </Badge>
                  {appStatus !== undefined && (
                    <Badge
                      variant={appStatus.mqtt ? "outline" : "secondary"}
                      className={`gap-1 text-[11px] ${appStatus.mqtt ? "border-green-700/60 text-green-500" : "text-muted-foreground"}`}
                      data-testid="badge-mqtt-status"
                    >
                      <span className={`inline-block w-1.5 h-1.5 rounded-full ${appStatus.mqtt ? "bg-green-500" : "bg-muted-foreground/50"}`} />
                      MQTT {appStatus.mqtt ? "verbunden" : "getrennt"}
                    </Badge>
                  )}
                </div>
                <div className="flex items-center gap-2 text-xs text-muted-foreground mt-1 font-mono">
                  <span>{device.ip}:{device.port}</span>
                  <span>•</span>
                  <span>Last seen: {device.lastSeen ? formatDistanceToNow(new Date(device.lastSeen)) + " ago" : "Never"}</span>
                </div>
              </div>
            </div>

            <div className="flex gap-2">
              {device.isConnected ? (
                <Button
                  variant="outline"
                  size="sm"
                  disabled
                  className="border-green-900/50 text-green-500 bg-green-900/10"
                  data-testid="button-connected-indicator"
                >
                  <Power className="w-4 h-4 mr-2" />
                  Verbunden
                </Button>
              ) : (
                <Button
                  variant="destructive"
                  size="sm"
                  onClick={handleReconnect}
                  disabled={reconnectMutation.isPending}
                  data-testid="button-reconnect"
                >
                  <RotateCcw className={`w-4 h-4 mr-2 ${reconnectMutation.isPending ? "animate-spin" : ""}`} />
                  {reconnectMutation.isPending ? "Verbinde…" : "Neu verbinden"}
                </Button>
              )}
              
              <Button 
                variant="secondary" 
                size="sm" 
                onClick={handlePoll}
                disabled={pollMutation.isPending || !device.isConnected}
                data-testid="button-poll"
              >
                <RefreshCw className={`w-4 h-4 mr-2 ${pollMutation.isPending ? "animate-spin" : ""}`} />
                Aktualisieren
              </Button>
            </div>
          </div>
        </div>
      </header>

      <main className="container mx-auto px-4 py-8">
        {!device.isConnected && (
          <Alert variant="destructive" className="mb-6 bg-red-950/20 border-red-900/50">
            <AlertCircle className="h-4 w-4" />
            <AlertTitle>Verbindung unterbrochen</AlertTitle>
            <AlertDescription className="flex flex-col items-start justify-between gap-3 sm:flex-row sm:items-center">
              <span>Die Anlage ist derzeit nicht erreichbar. Prüfe die Netzwerkverbindung oder ändere die Adresse.</span>
              <div className="flex flex-wrap gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    setActiveTab("einstellungen");
                    window.setTimeout(() => document.getElementById("device-connection-editor")?.scrollIntoView({ behavior: "smooth", block: "start" }), 80);
                  }}
                  className="shrink-0 border-destructive/40"
                  data-testid="button-change-device-address"
                >
                  Adresse ändern
                </Button>
                <Button
                  variant="destructive"
                  size="sm"
                  onClick={handleReconnect}
                  disabled={reconnectMutation.isPending}
                  data-testid="button-reconnect-alert"
                  className="shrink-0"
                >
                  <RotateCcw className={`w-4 h-4 mr-2 ${reconnectMutation.isPending ? "animate-spin" : ""}`} />
                  {reconnectMutation.isPending ? "Verbinde…" : "Neu verbinden"}
                </Button>
              </div>
            </AlertDescription>
          </Alert>
        )}

        <Tabs value={activeTab} onValueChange={setActiveTab} className="space-y-6">
          <div className="flex flex-col gap-3 sm:flex-row sm:justify-between sm:items-center">
            <TabsList className="bg-muted/40 p-1 grid grid-cols-2 h-auto w-full sm:inline-flex sm:w-auto">
              <TabsTrigger value="overview" className="gap-2">
                <LayoutDashboard className="w-4 h-4" /> Übersicht
              </TabsTrigger>
              <TabsTrigger value="controls" className="gap-2">
                <Sliders className="w-4 h-4" /> Controls
              </TabsTrigger>
              <TabsTrigger value="automation" className="gap-2">
                <Bot className="w-4 h-4" /> Automatisierung
              </TabsTrigger>
              <TabsTrigger value="einstellungen" className="gap-2">
                <Settings2 className="w-4 h-4" /> Einstellungen
              </TabsTrigger>
            </TabsList>
            
            <AddRegisterDialog deviceId={deviceId} />
          </div>

          <TabsContent value="overview" className="space-y-6">
            <DeviceOverview
              device={device}
              registers={registers}
              isLoading={isRegistersLoading}
              mqttConnected={appStatus?.mqtt}
              activeBase={activeBase}
              activeProfiles={activeProfiles}
            />

            {/* Sensor History Chart */}
            <div>
              <div className="flex items-center gap-2 mb-3">
                <span className="text-sm font-semibold uppercase tracking-wider text-muted-foreground">Verlauf (48 h)</span>
              </div>
              <div className="mb-2 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                <span>Zum Vergleichen über eines der Diagramme fahren oder einen Zeitpunkt antippen. Messungen im Umkreis von ±2½ Minuten, ohne Interpolation; Messzeiten können abweichen.</span>
                {comparisonTime !== null && (
                  <Button size="sm" variant="outline" onClick={() => setHistoryComparison(null)} data-testid="clear-history-comparison">
                    Vergleich beenden
                  </Button>
                )}
              </div>
              <SensorHistoryChart deviceId={deviceId} windowEnd={historyWindowEnd} comparisonTime={comparisonTime} onComparisonTimeChange={onComparisonTimeChange} />
            </div>

            <div>
              <div className="mb-3 flex flex-wrap items-center gap-x-2 gap-y-1">
                <span className="text-sm font-semibold uppercase tracking-wider text-muted-foreground">Grundprofil-Eingänge (48 h)</span>
                {activeBase && (
                  <Badge variant="outline" className="max-w-full truncate text-[10px] text-muted-foreground">
                    {activeBase.name}
                  </Badge>
                )}
              </div>
              <BaseProfileHistoryChart deviceId={deviceId} windowEnd={historyWindowEnd} comparisonTime={comparisonTime} onComparisonTimeChange={onComparisonTimeChange} />
            </div>

            {/* Aktive Automatisierungen */}
            {activeProfiles.length > 0 && (
              <div>
                <div className="flex items-center gap-2 mb-3">
                  <Bot className="w-4 h-4 text-primary" />
                  <h3 className="text-sm font-semibold uppercase tracking-wider text-muted-foreground">Aktive Regelungen</h3>
                  <Badge variant="secondary" className="text-xs">{activeProfiles.length}</Badge>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
                  {activeProfiles.map((profile) => (
                    <ActiveProfileCard key={profile.id} profile={profile} />
                  ))}
                </div>
              </div>
            )}
          </TabsContent>

          <TabsContent value="controls" className="space-y-4">
            {isRegistersLoading ? (
              <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
                {[1,2,3,4].map(i => <Skeleton key={i} className="h-32" />)}
              </div>
            ) : controls && controls.length > 0 ? (
              <div className="space-y-6">
                {systemControls && systemControls.length > 0 && (
                  <div>
                    <h3 className="text-sm font-medium text-muted-foreground mb-3 uppercase tracking-wider">System</h3>
                    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
                      {systemControls.map(register => (
                        <RegisterCard key={register.id} register={register} deviceId={deviceId} />
                      ))}
                    </div>
                  </div>
                )}
                {ventilationControls && ventilationControls.length > 0 && (
                  <div>
                    <h3 className="text-sm font-medium text-muted-foreground mb-3 uppercase tracking-wider">Lüftung</h3>
                    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
                      {ventilationControls.map(register => (
                        <RegisterCard key={register.id} register={register} deviceId={deviceId} allRegisters={registers} />
                      ))}
                    </div>
                  </div>
                )}
                {boostControls && boostControls.length > 0 && (
                  <div>
                    <h3 className="text-sm font-medium text-muted-foreground mb-3 uppercase tracking-wider">Boost</h3>
                    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
                      {boostControls.map(register => (
                        <RegisterCard key={register.id} register={register} deviceId={deviceId} />
                      ))}
                    </div>
                  </div>
                )}
                {otherControls && otherControls.length > 0 && (
                  <div>
                    <h3 className="text-sm font-medium text-muted-foreground mb-3 uppercase tracking-wider">Sonstige</h3>
                    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
                      {otherControls.map(register => (
                        <RegisterCard key={register.id} register={register} deviceId={deviceId} />
                      ))}
                    </div>
                  </div>
                )}
              </div>
            ) : (
              <div className="text-center py-20 border border-dashed rounded-xl opacity-60">
                <p>Keine steuerbaren Register definiert.</p>
                <p className="text-sm">Fügen Sie Register hinzu, um Lüftergeschwindigkeit, Modus oder Relais zu steuern.</p>
              </div>
            )}

            {/* Sensoren */}
            {sensors && sensors.length > 0 && (
              <>
                <Separator />
                <div className="space-y-6">
                  {tempSensors && tempSensors.length > 0 && (
                    <div>
                      <h3 className="text-sm font-medium text-muted-foreground mb-3 uppercase tracking-wider">Temperaturen</h3>
                      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
                        {tempSensors.map(register => (
                          <RegisterCard key={register.id} register={register} deviceId={deviceId} />
                        ))}
                      </div>
                    </div>
                  )}
                  {((airQualitySensors && airQualitySensors.length > 0) || extCo2 || extOutdoorHum) && (
                    <div>
                      <h3 className="text-sm font-medium text-muted-foreground mb-3 uppercase tracking-wider">Luftqualität</h3>
                      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
                        {/* External sensor cards first (replace missing S21 hardware) */}
                        {extCo2 && <ExternalSensorValueCard sensor={extCo2} />}
                        {extOutdoorHum && <ExternalSensorValueCard sensor={extOutdoorHum} />}
                        {/* Remaining S21 register cards (not overridden) */}
                        {airQualitySensors?.map(register => (
                          <RegisterCard key={register.id} register={register} deviceId={deviceId} />
                        ))}
                      </div>
                    </div>
                  )}
                  {statusSensors && statusSensors.length > 0 && (
                    <div>
                      <h3 className="text-sm font-medium text-muted-foreground mb-3 uppercase tracking-wider">Status</h3>
                      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
                        {statusSensors.map(register => (
                          <RegisterCard key={register.id} register={register} deviceId={deviceId} />
                        ))}
                      </div>
                    </div>
                  )}
                  {otherSensors && otherSensors.length > 0 && (
                    <div>
                      <h3 className="text-sm font-medium text-muted-foreground mb-3 uppercase tracking-wider">Sonstige Sensoren</h3>
                      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
                        {otherSensors.map(register => (
                          <RegisterCard key={register.id} register={register} deviceId={deviceId} />
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              </>
            )}
          </TabsContent>

          <TabsContent value="automation">
            <AutomationPanel deviceId={deviceId} />
          </TabsContent>

          <TabsContent value="einstellungen" className="space-y-8">
            <DeviceConnectionSettings device={device} deviceId={deviceId} />
            <Separator />
            <MqttSettings />
            <Separator />
            {/* Externe Sensoren */}
            <ExternalSensorsPanel deviceId={deviceId} />

            <Separator />

            {/* Anlage wechseln (nur bei mehreren Anlagen) */}
            {otherDevices.length > 0 && (
              <div>
                <h3 className="text-base font-semibold mb-3">Anlage wechseln</h3>
                <div className="space-y-2">
                  {otherDevices.map(d => (
                    <Link key={d.id} href={`/devices/${d.id}`}>
                      <Button variant="outline" className="w-full justify-between" size="sm" data-testid={`button-switch-device-${d.id}`}>
                        {d.name}
                        <Badge variant={d.isConnected ? "success" : "secondary"} className="text-xs">
                          {d.isConnected ? "Online" : "Offline"}
                        </Badge>
                      </Button>
                    </Link>
                  ))}
                </div>
              </div>
            )}

            <Separator />

            {/* Weitere Anlage hinzufügen */}
            <div>
              <h3 className="text-base font-semibold mb-3">Weitere Anlage hinzufügen</h3>
              <p className="text-sm text-muted-foreground mb-4">
                Füge eine weitere S21 Lüftungsanlage hinzu. Du kannst jederzeit im Einstellungen-Tab zwischen Anlagen wechseln.
              </p>
              <AddDeviceDialog />
            </div>

            <Separator />

            {/* Gefahrenzone */}
            <div>
              <h3 className="text-base font-semibold text-destructive mb-3">Gefahrenzone</h3>
              <p className="text-sm text-muted-foreground mb-4">
                Die Anlage wird aus der App entfernt. Alle gespeicherten Register, Automatisierungen und Profile werden gelöscht.
              </p>
              <Button
                variant="destructive"
                size="sm"
                disabled={deleteDevice.isPending}
                data-testid="button-delete-device"
                onClick={() => {
                  if (confirm(`"${device.name}" wirklich entfernen?`)) {
                    deleteDevice.mutate(deviceId, {
                      onSuccess: () => navigate("/"),
                    });
                  }
                }}
              >
                <Trash2 className="w-4 h-4 mr-2" />
                {deleteDevice.isPending ? "Wird entfernt..." : "Anlage entfernen"}
              </Button>
            </div>
          </TabsContent>
        </Tabs>
      </main>
    </div>
  );
}
