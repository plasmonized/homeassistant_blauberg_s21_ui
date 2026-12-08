import { useSensorHistory } from "@/hooks/use-sensor-history";
import { useRegisters } from "@/hooks/use-registers";
import { useMemo } from "react";
import {
  LineChart,
  Line,
  XAxis,
  YAxis,
  CartesianGrid,
  Customized,
  ReferenceLine,
  Legend,
  ResponsiveContainer,
} from "recharts";
import { format } from "date-fns";
import { de } from "date-fns/locale";
import { Skeleton } from "@/components/ui/skeleton";
import { TrendingUp } from "lucide-react";
import { withHistoryGaps } from "@/lib/history-chart";
import { isHistoryTime, nearestHistoryPoint, type HistoryComparisonProps } from "@/lib/history-comparison";
import { HistoryComparisonReadout, HistoryComparisonTarget } from "@/components/HistoryComparison";
import {
  S21_MANUAL_SPEED_MODE,
  isFanStageRegister,
  isManualFanPercentRegister,
  isSupplyFanPercentRegister,
  parseNumericValue,
} from "@shared/fan-speed";

interface Props extends HistoryComparisonProps {
  deviceId: number;
  windowEnd: number;
}

const CHART_MARGIN = { top: 4, right: 36, left: 0, bottom: 4 };
const CHART_TICK = { fontSize: 11, fill: "hsl(var(--muted-foreground))" };
// Colors and labels match TemperatureDiagram.tsx exactly
const TEMP_SERIES: Record<string, { label: string; color: string }> = {
  Outdoor: { label: "Außenluft", color: "#60a5fa" }, // blue-400
  Supply:  { label: "Zuluft",    color: "#4ade80" }, // green-400
  Extract: { label: "Abluft",    color: "#f87171" }, // red-400
  Exhaust: { label: "Fortluft",  color: "#fb923c" }, // orange-400
};
const FAN_COLOR = "#94a3b8";

function getSeriesInfo(regName: string): { label: string; color: string } {
  for (const [key, info] of Object.entries(TEMP_SERIES)) {
    if (regName.includes(key)) return info;
  }
  return { label: regName.replace(/^Temperature - /, ""), color: "#94a3b8" };
}

export function SensorHistoryChart({ deviceId, windowEnd, comparisonTime: requestedComparisonTime, onComparisonTimeChange }: Props) {
  const comparisonTime = isHistoryTime(requestedComparisonTime) ? requestedComparisonTime : null;
  const { data: history, isLoading: histLoading } = useSensorHistory(deviceId, 48);
  const { data: registers } = useRegisters(deviceId);

  // Identify which registers to show
  const tempRegs = useMemo(() =>
    (registers ?? []).filter(r =>
      (r.tags ?? []).includes("temperature")
    ).slice(0, 4),
    [registers]
  );
  const fanStageReg = useMemo(() =>
    (registers ?? []).find(r => isFanStageRegister(r) && r.isWritable)
    ?? (registers ?? []).find(r => (r.tags ?? []).includes("fan") && r.isWritable),
    [registers]
  );
  const fanPercentReg = useMemo(() =>
    (registers ?? []).find(isManualFanPercentRegister)
    ?? (registers ?? []).find(isSupplyFanPercentRegister),
    [registers]
  );
  const fanIsPercent = useMemo(() => {
    if (!fanPercentReg) return false;
    if (parseNumericValue(fanStageReg?.lastValue) === S21_MANUAL_SPEED_MODE) return true;
    return Boolean(history?.some(pt => fanStageReg && pt.registerId === fanStageReg.id && pt.value === S21_MANUAL_SPEED_MODE));
  }, [fanStageReg, fanPercentReg, history]);
  const fanReg = fanIsPercent ? fanPercentReg : fanStageReg;

  const relevantIds = useMemo(() => {
    const ids = new Set(tempRegs.map(r => r.id));
    if (fanReg) ids.add(fanReg.id);
    return ids;
  }, [tempRegs, fanReg]);

  // Pivot: { t, [regId]: value, ... }[]
  const chartData = useMemo(() => {
    if (!history) return [];
    const byTime = new Map<number, { t: number; [key: string]: string | number }>();
    for (const pt of history) {
      if (!relevantIds.has(pt.registerId)) continue;
      // Ignore the 255 sentinel value when plotting stage 1–3 history.
      if (!fanIsPercent && fanStageReg && pt.registerId === fanStageReg.id && pt.value === S21_MANUAL_SPEED_MODE) continue;
      const timestamp = new Date(pt.t).getTime();
      if (!Number.isFinite(timestamp)) continue;
      if (!byTime.has(timestamp)) byTime.set(timestamp, { t: timestamp });
      byTime.get(timestamp)![`r_${pt.registerId}`] = pt.value;
    }
    return Array.from(byTime.values()).sort((a, b) =>
      a.t - b.t
    );
  }, [history, relevantIds, fanIsPercent, fanStageReg]);

  const windowStart = windowEnd - 48 * 60 * 60 * 1000;
  const visiblePoints = chartData.filter(point => point.t >= windowStart && point.t <= windowEnd);
  const visibleChartData = withHistoryGaps(visiblePoints, t => ({ t }));
  const comparisonSeries = [
    ...tempRegs.map(reg => ({ key: `r_${reg.id}`, ...getSeriesInfo(reg.name), unit: "°C" })),
    ...(fanReg ? [{
      key: `r_${fanReg.id}`,
      label: fanIsPercent ? "Lüfterleistung" : "Lüfterstufe",
      color: FAN_COLOR,
      unit: fanIsPercent ? "%" : "",
    }] : []),
  ];
  const readings = comparisonTime === null ? [] : comparisonSeries.map(series => {
    // Register samples may have distinct timestamps even within one poll.
    const point = nearestHistoryPoint(visiblePoints.filter(point => point[series.key] !== undefined), comparisonTime);
    return { ...series, value: point ? Number(point[series.key]) : null, measuredAt: point?.t };
  });

  const formatTick = (timestamp: number) => {
    try {
      return format(new Date(timestamp), "HH:mm", { locale: de });
    } catch {
      return String(timestamp);
    }
  };

  if (histLoading) {
    return <Skeleton className="h-56 w-full rounded-xl" />;
  }

  if (visibleChartData.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center gap-2 h-40 text-muted-foreground text-sm rounded-xl border border-dashed border-border/40">
        <TrendingUp className="w-5 h-5 opacity-40" />
        <span>Noch keine Verlaufsdaten – Messungen starten nach ca. 5 Minuten.</span>
      </div>
    );
  }

  return (
    <div className="w-full" data-testid="sensor-history-chart">
      <ResponsiveContainer width="100%" height={220}>
        <LineChart data={visibleChartData} margin={CHART_MARGIN}>
          <CartesianGrid strokeDasharray="3 3" stroke="hsl(var(--border)/40)" />
          <XAxis
            type="number"
            dataKey="t"
            scale="time"
            domain={[windowStart, windowEnd]}
            ticks={Array.from({ length: 7 }, (_, index) => windowStart + index * 8 * 60 * 60 * 1000)}
            tickFormatter={formatTick}
            tick={CHART_TICK}
            minTickGap={20}
            allowDataOverflow
          />
          <YAxis
            yAxisId="temp"
            unit="°C"
            width={42}
            tick={CHART_TICK}
            domain={["auto", "auto"]}
          />
          <YAxis
            yAxisId="fan"
            orientation="right"
            domain={fanIsPercent ? [0, 100] : [0.5, 3.5]}
            ticks={fanIsPercent ? [0, 25, 50, 75, 100] : [1, 2, 3]}
            unit={fanIsPercent ? "%" : undefined}
            width={40}
            tick={fanReg ? CHART_TICK : false}
            axisLine={Boolean(fanReg)}
            tickLine={Boolean(fanReg)}
          />
          <Legend
            wrapperStyle={{ fontSize: 12, paddingTop: 8 }}
            formatter={(val) => <span style={{ color: "hsl(var(--muted-foreground))" }}>{val}</span>}
          />
          {tempRegs.map((reg) => {
            const { label, color } = getSeriesInfo(reg.name);
            return (
              <Line
                key={reg.id}
                yAxisId="temp"
                type="monotone"
                dataKey={`r_${reg.id}`}
                name={label}
                stroke={color}
                isAnimationActive={false}
                dot={false}
                strokeWidth={1.5}
                connectNulls={false}
              />
            );
          })}
          {fanReg && (
            <Line
              yAxisId="fan"
              type="stepAfter"
              dataKey={`r_${fanReg.id}`}
              name={fanIsPercent ? "Lüfterleistung" : "Lüfterstufe"}
              stroke={FAN_COLOR}
              isAnimationActive={false}
              dot={false}
              strokeWidth={1.5}
              strokeDasharray="4 2"
              connectNulls={false}
            />
          )}
          {comparisonTime !== null && (
            <ReferenceLine x={comparisonTime} yAxisId="temp" stroke="hsl(var(--foreground))" strokeDasharray="3 3" />
          )}
          <Customized component={<HistoryComparisonTarget windowStart={windowStart} windowEnd={windowEnd} onComparisonTimeChange={onComparisonTimeChange} />} />
        </LineChart>
      </ResponsiveContainer>
      {comparisonTime !== null && <HistoryComparisonReadout time={comparisonTime} readings={readings} />}
    </div>
  );
}
