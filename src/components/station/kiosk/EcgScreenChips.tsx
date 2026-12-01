"use client";

import {
  ECG_SCREEN_DISCLAIMER,
  parseEcgFlagsCsv,
  type EcgScreenFlag,
  type EcgWaveQuality,
} from "@/lib/kiosk/ecg-wave-screen";

const FLAG_LABEL: Record<EcgScreenFlag, string> = {
  poor_signal: "Señal insuficiente",
  bradycardia: "Posible bradicardia (< 60 lpm)",
  tachycardia: "Posible taquicardia (> 100 lpm)",
  irregular: "Ritmo irregular",
  possible_af: "Sospecha irregularidad tipo FA (revisar)",
  hr_mismatch: "FC trazado ≠ oxímetro",
  device_hr_mismatch: "FC aparato ≠ trazado",
  low_confidence: "Trazado con movimiento · FC del ECG no confiable",
};

const QUALITY_LABEL: Record<EcgWaveQuality, string> = {
  good: "Señal limpia",
  fair: "Señal con ruido de movimiento",
  poor: "Señal insuficiente",
};

function qualityTone(q?: string | null) {
  if (q === "good") return "border-emerald-300 bg-emerald-50 text-emerald-900";
  if (q === "fair") return "border-amber-300 bg-amber-50 text-amber-950";
  if (q === "poor") return "border-rose-300 bg-rose-50 text-rose-950";
  return "border-slate-200 bg-slate-50 text-slate-700";
}

function flagTone(flag: EcgScreenFlag) {
  if (flag === "poor_signal") return "border-slate-300 bg-white text-slate-800";
  if (flag === "low_confidence") return "border-slate-300 bg-slate-50 text-slate-800";
  return "border-amber-400 bg-amber-50 text-amber-950";
}

export function EcgScreenChips({
  quality,
  flagsCsv,
  estimatedHr,
  oximeterHr,
  compact = false,
  demo = false,
}: {
  quality?: string | null;
  flagsCsv?: string | null;
  estimatedHr?: string | null;
  /** FC del oxímetro (oficial) para cruce visual. */
  oximeterHr?: string | null;
  compact?: boolean;
  /** La lectura viene de «Simular lectura (modo demo)», no del sensor. */
  demo?: boolean;
}) {
  const flags = parseEcgFlagsCsv(flagsCsv);
  const q = (quality ?? "") as EcgWaveQuality | "";
  if (!q && !flags.length && !estimatedHr) return null;
  const ox = oximeterHr?.trim() || "";

  return (
    <div className={`shrink-0 space-y-2 ${compact ? "" : "rounded-2xl border border-rose-200/80 bg-white/80 px-3 py-2.5"}`}>
      <div className="flex flex-wrap items-center gap-2">
        {q ? (
          <span
            className={`rounded-lg border px-2.5 py-1 text-sm font-bold ${qualityTone(q)}`}
          >
            {QUALITY_LABEL[q] ?? `Calidad: ${q}`}
          </span>
        ) : null}
        {ox ? (
          <span className="rounded-lg border border-teal-300/60 bg-teal-50 px-2.5 py-1 text-sm font-bold text-teal-950">
            SpO₂ · FC {ox} lpm
          </span>
        ) : null}
        {estimatedHr ? (
          <span className="rounded-lg border border-[#1d6eb8]/30 bg-[#f0f7ff] px-2.5 py-1 text-sm font-bold text-[#0b4f8a]">
            ECG · FC ~{estimatedHr} lpm
          </span>
        ) : null}
        {flags.map((f) => (
          <span
            key={f}
            className={`rounded-lg border px-2.5 py-1 text-sm font-bold ${flagTone(f)}`}
          >
            {FLAG_LABEL[f]}
          </span>
        ))}
      </div>
      <p className="text-xs font-medium leading-snug text-slate-600 xl:text-sm">
        {ECG_SCREEN_DISCLAIMER}
        {demo
          ? " MODO DEMO: esta onda es simulada, no viene del paciente."
          : " La gráfica muestra el trazado limpio del sensor (mejor ventana). Se cruzan FC SpO₂, FC ECG y, si la calidad alcanza, la FC del aparato."}
      </p>
    </div>
  );
}
