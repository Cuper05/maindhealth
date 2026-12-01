/**
 * Cribado automático de onda ECG (MD100C_P / ChoiceMMed).
 * Ayuda no diagnóstica para el médico — no sustituye interpretación clínica.
 *
 * Detección R: Pan–Tompkins ligero (derivada → cuadrado → integración)
 * sobre señal ya preprocesada. FC = mediana de RR con rechazo de outliers.
 */

import { preprocessEcgWave } from "./ecg-preprocess";

export type EcgWaveQuality = "good" | "fair" | "poor";

export type EcgScreenFlag =
  | "poor_signal"
  | "bradycardia"
  | "tachycardia"
  | "irregular"
  | "possible_af"
  | "hr_mismatch"
  | "low_confidence";

export type EcgWaveScreenResult = {
  quality: EcgWaveQuality;
  estimatedHr: number | null;
  peakCount: number;
  flags: EcgScreenFlag[];
  summaryEs: string;
  disclaimerEs: string;
};

export const ECG_SCREEN_DISCLAIMER =
  "Cribado automático del trazado (lead de dedos). No es diagnóstico; el médico interpreta el caso.";

/**
 * Tras filtrar el constante ~34, la tasa útil del MD100C_P es ~60 Hz
 * (antes ~120 Hz con el canal de relleno).
 */
const DEFAULT_SAMPLE_RATE_HZ = 60;
/** ~1.5 s a 60 Hz; no exigir 360 pts (umbral viejo a 120 Hz). */
const MIN_SAMPLES_FOR_SCREEN = 90;

/**
 * Protocolos de cribado sobre la onda (adulto en reposo, lead de dedos).
 * Referencia habitual: FC reposo ~60–100 lpm (p. ej. rangos adultos AHA/ACC).
 * Irregularidad / sospecha FA = heurística de variabilidad RR (CV / RMSSD);
 * no sustituye ECG de 12 derivaciones, Holter ni diagnóstico clínico.
 */
export const ECG_SCREEN_THRESHOLDS = {
  bradycardiaBpm: 60,
  tachycardiaBpm: 100,
  /** Irregular: umbral alto — el lead de dedos inventa jitter. */
  rrCvIrregular: 0.35,
  rmssdNormIrregular: 0.32,
  /**
   * FA en lead de dedos es poco fiable → desactivada por defecto.
   * (Seguía saliendo por ruido aunque la FC mediana fuera normal.)
   */
  enablePossibleAf: false,
  rrCvPossibleAf: 0.4,
  rmssdNormPossibleAf: 0.36,
  minPeaksForAfSuspect: 16,
  minRrForAfSuspect: 12,
  /** Si >20% de RR son outliers vs mediana, el detector está ruidoso. */
  maxOutlierFracForAf: 0.2,
  /** Desacuerdo FC trazado vs oxímetro (flag auxiliar). */
  hrMismatchBpm: 12,
  /** Pocos RR → FC menos fiable. */
  minRrForConfidentHr: 4,
} as const;

export type AnalyzeEcgWaveOptions = {
  sampleRateHz?: number;
  oximeterHr?: number | null;
  /** Si true, la entrada ya pasó por preprocessEcgWave (no refiltrar). */
  alreadyPreprocessed?: boolean;
};

function mean(xs: number[]): number {
  if (xs.length === 0) return 0;
  return xs.reduce((a, b) => a + b, 0) / xs.length;
}

function std(xs: number[]): number {
  if (xs.length < 2) return 0;
  const m = mean(xs);
  return Math.sqrt(mean(xs.map((x) => (x - m) ** 2)));
}

function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

function percentile(xs: number[], p: number): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const idx = Math.min(
    s.length - 1,
    Math.max(0, Math.round((p / 100) * (s.length - 1))),
  );
  return s[idx]!;
}

/** Descarta ~1 s inicial (asentamiento IIR) si el buffer es largo. */
function trimSettling(samples: number[], sampleRateHz: number): number[] {
  if (samples.length < sampleRateHz * 3) return samples;
  const drop = Math.round(sampleRateHz * 0.8);
  return samples.slice(drop);
}

/**
 * Lead de dedos a menudo viene con QRS invertido.
 * Si las excursiones negativas dominan, volvemos la polaridad para buscar R.
 */
function orientForRPeaks(samples: number[]): number[] {
  let pos = 0;
  let neg = 0;
  for (const v of samples) {
    if (v > 0) pos = Math.max(pos, v);
    else if (v < 0) neg = Math.max(neg, -v);
  }
  if (neg > pos * 1.15) return samples.map((v) => -v);
  return samples;
}

/**
 * Pan–Tompkins ligero + polaridad automática (MD100C_P lead de dedos).
 * Fallback: máximos locales en |señal| si el detector energético encuentra poco.
 */
function findPeaks(filteredIn: number[], sampleRateHz: number): number[] {
  if (filteredIn.length < Math.max(40, Math.round(sampleRateHz * 0.6))) {
    return [];
  }

  const filtered = orientForRPeaks(filteredIn);
  const n = filtered.length;
  const minDist = Math.max(8, Math.round(sampleRateHz * 0.3)); // ~200 lpm máx

  const deriv = new Array<number>(n);
  deriv[0] = 0;
  for (let i = 1; i < n; i++) {
    deriv[i] = filtered[i]! - filtered[i - 1]!;
  }
  const squared = deriv.map((v) => v * v);

  const integWin = Math.max(3, Math.round(sampleRateHz * 0.12));
  const half = Math.floor(integWin / 2);
  const integ = new Array<number>(n);
  for (let i = 0; i < n; i++) {
    let s = 0;
    let c = 0;
    for (let j = i - half; j <= i + half; j++) {
      if (j < 0 || j >= n) continue;
      s += squared[j]!;
      c += 1;
    }
    integ[i] = s / c;
  }

  const positives = integ.filter((v) => v > 0);
  if (positives.length < 8) return findPeaksFallback(filtered, sampleRateHz, minDist);

  // Umbral más permisivo que diagnóstico: lead de dedos tiene SNR bajo.
  const thr = Math.max(
    percentile(positives, 85) * 0.4,
    median(positives) * 1.6,
  );

  const candidates: { i: number; v: number }[] = [];
  for (let i = 2; i < n - 2; i++) {
    const v = integ[i]!;
    if (v < thr) continue;
    if (
      v >= integ[i - 1]! &&
      v >= integ[i + 1]! &&
      v >= integ[i - 2]! &&
      v >= integ[i + 2]!
    ) {
      candidates.push({ i, v });
    }
  }
  candidates.sort((a, b) => b.v - a.v);

  const chosen: number[] = [];
  for (const c of candidates) {
    if (chosen.every((p) => Math.abs(p - c.i) >= minDist)) {
      chosen.push(c.i);
    }
  }
  chosen.sort((a, b) => a - b);

  const halfRefine = Math.max(2, Math.round(sampleRateHz * 0.05));
  const origPos = filtered.filter((v) => v > 0);
  const ampFloor =
    origPos.length >= 8
      ? Math.max(percentile(origPos, 80) * 0.25, median(origPos) * 0.7)
      : 0;

  const refined: number[] = [];
  for (const idx of chosen) {
    let bestI = idx;
    let bestV = filtered[idx]!;
    for (
      let j = Math.max(0, idx - halfRefine);
      j <= Math.min(n - 1, idx + halfRefine);
      j++
    ) {
      if (filtered[j]! > bestV) {
        bestV = filtered[j]!;
        bestI = j;
      }
    }
    if (bestV < ampFloor) continue;
    if (refined.every((p) => Math.abs(p - bestI) >= minDist)) {
      refined.push(bestI);
    }
  }

  const expectedMin = Math.max(
    3,
    Math.floor((n / sampleRateHz) * 0.4),
  );
  if (refined.length < expectedMin) {
    const fb = findPeaksFallback(filtered, sampleRateHz, minDist);
    return fb.length > refined.length ? fb : refined.sort((a, b) => a - b);
  }
  return refined.sort((a, b) => a - b);
}

/** Máximos locales fuertes en la onda (tras orientar polaridad). */
function findPeaksFallback(
  oriented: number[],
  sampleRateHz: number,
  minDist: number,
): number[] {
  const n = oriented.length;
  const pos = oriented.filter((v) => v > 0);
  if (pos.length < 8) return [];
  const floor = Math.max(
    percentile(pos, 82) * 0.4,
    median(pos) + 0.4 * std(pos),
  );
  const cands: { i: number; v: number }[] = [];
  for (let i = 2; i < n - 2; i++) {
    const v = oriented[i]!;
    if (v < floor) continue;
    if (
      v >= oriented[i - 1]! &&
      v >= oriented[i + 1]! &&
      v >= oriented[i - 2]! &&
      v >= oriented[i + 2]!
    ) {
      cands.push({ i, v });
    }
  }
  cands.sort((a, b) => b.v - a.v);
  const out: number[] = [];
  for (const c of cands) {
    if (out.every((p) => Math.abs(p - c.i) >= minDist)) out.push(c.i);
  }
  return out.sort((a, b) => a - b);
}

/** RR fisiológicos (s) entre picos. */
function rrFromPeaks(peaks: number[], sampleRateHz: number): number[] {
  const raw: number[] = [];
  for (let i = 1; i < peaks.length; i++) {
    const rr = (peaks[i]! - peaks[i - 1]!) / sampleRateHz;
    if (rr > 0.28 && rr < 2.0) raw.push(rr);
  }
  return raw;
}

/** Para FC: descarta outliers lejos de la mediana (±40%). */
function rrForHeartRate(rr: number[]): number[] {
  if (rr.length < 2) return rr;
  const med = median(rr);
  return rr.filter((x) => Math.abs(x - med) <= med * 0.4);
}

/** Heurística de irregularidad / FA sobre una serie de RR (segundos). */
export function assessRrIrregularity(
  rrClean: number[],
  opts?: { peakCount?: number; outlierFrac?: number; lowConfidence?: boolean },
): { irregular: boolean; possibleAf: boolean; cv: number; rmssdNorm: number } {
  const T = ECG_SCREEN_THRESHOLDS;
  if (rrClean.length < 3) {
    return { irregular: false, possibleAf: false, cv: 0, rmssdNorm: 0 };
  }
  const rrMean = mean(rrClean);
  const rrStd = std(rrClean);
  const cv = rrMean > 0 ? rrStd / rrMean : 0;
  const diffs: number[] = [];
  for (let i = 1; i < rrClean.length; i++) {
    diffs.push((rrClean[i]! - rrClean[i - 1]!) ** 2);
  }
  const rmssd = diffs.length ? Math.sqrt(mean(diffs)) : 0;
  const rmssdNorm = rrMean > 0 ? rmssd / rrMean : 0;
  const irregular =
    cv > T.rrCvIrregular || rmssdNorm > T.rmssdNormIrregular;
  const peakCount = opts?.peakCount ?? rrClean.length + 1;
  const outlierFrac = opts?.outlierFrac ?? 0;
  const possibleAf =
    !!T.enablePossibleAf &&
    irregular &&
    !opts?.lowConfidence &&
    outlierFrac <= T.maxOutlierFracForAf &&
    cv > T.rrCvPossibleAf &&
    rmssdNorm > T.rmssdNormPossibleAf &&
    peakCount >= T.minPeaksForAfSuspect &&
    rrClean.length >= T.minRrForAfSuspect;
  return { irregular, possibleAf, cv, rmssdNorm };
}

function assessQuality(
  samples: number[],
  peaks: number[],
  sampleRateHz: number,
  rrClean: number[],
): EcgWaveQuality {
  const durationSec = samples.length / sampleRateHz;
  if (samples.length < MIN_SAMPLES_FOR_SCREEN || durationSec < 1.2) return "poor";

  const span = Math.max(...samples) - Math.min(...samples);
  const s = std(samples);
  // Señal AC-coupled: umbrales relativos al span, no a enteros 8-bit.
  if (span < 4 || s < 0.8) return "poor";

  const absVals = samples.map((v) => Math.abs(v));
  const p99 = percentile(absVals, 99);
  if (p99 > 0) {
    const nearClip = absVals.filter((v) => v >= p99 * 0.98).length;
    if (nearClip / samples.length > 0.12) return "poor";
  }

  // Lead de dedos: aceptar menos latidos que un ECG diagnóstico.
  const expectedMinPeaks = Math.max(2, Math.floor(durationSec * 0.35));
  if (peaks.length < expectedMinPeaks) return "poor";
  if (rrClean.length < 2) return "poor";

  const expectedNominal = durationSec * (72 / 60);
  if (peaks.length < expectedNominal * 0.25 || rrClean.length < 3) return "fair";
  if (s < 1.5) return "fair";
  return "good";
}

function flagLabel(flag: EcgScreenFlag): string {
  switch (flag) {
    case "poor_signal":
      return "señal insuficiente";
    case "bradycardia":
      return "posible bradicardia (FC estimada < 60 lpm)";
    case "tachycardia":
      return "posible taquicardia (FC estimada > 100 lpm)";
    case "irregular":
      return "ritmo irregular";
    case "possible_af":
      return "sospecha de irregularidad tipo FA";
    case "hr_mismatch":
      return "FC trazado ≠ pulso oxímetro";
    case "low_confidence":
      return "FC con poca confianza (pocos latidos)";
  }
}

export function analyzeEcgWave(
  samplesInput: number[] | undefined | null,
  options: AnalyzeEcgWaveOptions = {},
): EcgWaveScreenResult {
  const sampleRateHz = options.sampleRateHz ?? DEFAULT_SAMPLE_RATE_HZ;
  const finite = (samplesInput ?? []).filter((n) => Number.isFinite(n));
  const disclaimerEs = ECG_SCREEN_DISCLAIMER;

  const preprocessed = options.alreadyPreprocessed
    ? finite
    : preprocessEcgWave(finite, {
        sampleRateHz,
        alreadyStripped: false,
      });

  const samples = trimSettling(preprocessed, sampleRateHz);

  if (samples.length < MIN_SAMPLES_FOR_SCREEN) {
    return {
      quality: "poor",
      estimatedHr: null,
      peakCount: 0,
      flags: ["poor_signal"],
      summaryEs: "Trazado insuficiente para cribado — repetir medición",
      disclaimerEs,
    };
  }

  const peaks = findPeaks(samples, sampleRateHz);
  const rrAll = rrFromPeaks(peaks, sampleRateHz);
  const rrHr = rrForHeartRate(rrAll);
  const quality = assessQuality(samples, peaks, sampleRateHz, rrHr);

  let estimatedHr: number | null = null;
  if (rrHr.length >= 2) {
    const medRr = median(rrHr);
    if (medRr > 0.28 && medRr < 2.0) {
      estimatedHr = Math.round(60 / medRr);
    }
  }

  if (quality === "poor" && estimatedHr == null) {
    const why =
      peaks.length < 2
        ? "no se detectaron latidos claros (ruido o contacto)"
        : peaks.length < 4
          ? `solo ${peaks.length} latidos detectados`
          : "trazado demasiado irregular o ruidoso para FC";
    return {
      quality,
      estimatedHr: null,
      peakCount: peaks.length,
      flags: ["poor_signal"],
      summaryEs: `Señal insuficiente — ${why}. Repita con dedos firmes ~1.5 min`,
      disclaimerEs,
    };
  }

  const flags: EcgScreenFlag[] = [];
  const T = ECG_SCREEN_THRESHOLDS;
  // Si hay FC pero la calidad era pobre, no bloquear con poor_signal: avisar confianza.
  if (
    estimatedHr != null &&
    (quality === "poor" || rrHr.length < T.minRrForConfidentHr)
  ) {
    flags.push("low_confidence");
  }

  // Ritmo / FA sobre RR limpios (misma base que la FC). rrAll crudo mete
  // outliers por picos falsos del dedo y dispara FA con FC “normal”.
  if (rrHr.length >= 3 && estimatedHr != null) {
    if (estimatedHr < T.bradycardiaBpm) flags.push("bradycardia");
    if (estimatedHr > T.tachycardiaBpm) flags.push("tachycardia");

    const outlierFrac =
      rrAll.length > 0 ? 1 - rrHr.length / rrAll.length : 0;
    const rhythm = assessRrIrregularity(rrHr, {
      peakCount: peaks.length,
      outlierFrac,
      lowConfidence: flags.includes("low_confidence"),
    });
    // Si oxímetro y trazado coinciden en FC normal, el “irregular” suele ser
    // artefacto del lead de dedos — no asustar al paciente.
    const oxNow = options.oximeterHr;
    const oxAgrees =
      oxNow != null &&
      Number.isFinite(oxNow) &&
      oxNow >= T.bradycardiaBpm &&
      oxNow <= T.tachycardiaBpm &&
      estimatedHr >= T.bradycardiaBpm &&
      estimatedHr <= T.tachycardiaBpm &&
      Math.abs(estimatedHr - oxNow) <= T.hrMismatchBpm;
    if (rhythm.irregular && !oxAgrees) flags.push("irregular");
    if (rhythm.possibleAf && !oxAgrees) flags.push("possible_af");
  }

  const ox = options.oximeterHr;
  if (
    estimatedHr != null &&
    ox != null &&
    Number.isFinite(ox) &&
    ox >= 30 &&
    ox <= 250 &&
    Math.abs(estimatedHr - ox) > T.hrMismatchBpm
  ) {
    flags.push("hr_mismatch");
  }

  const durationSec = Math.round(samples.length / sampleRateHz);
  const parts: string[] = [];
  if (estimatedHr != null) {
    parts.push(`Cribado: FC estimada ~${estimatedHr} lpm`);
  } else {
    parts.push("Cribado: sin FC fiable");
  }
  parts.push(`${peaks.length} latidos · ~${durationSec} s`);
  if (flags.length) {
    parts.push(flags.map(flagLabel).join("; "));
  } else {
    parts.push(
      quality === "good" ? "ritmo aparente regular" : "calidad aceptable",
    );
  }

  const outQuality: EcgWaveQuality =
    quality === "poor" && estimatedHr != null ? "fair" : quality;

  return {
    quality: outQuality,
    estimatedHr,
    peakCount: peaks.length,
    flags,
    summaryEs: parts.join(" · "),
    disclaimerEs,
  };
}

export function ecgFlagsToCsv(flags: EcgScreenFlag[]): string {
  return flags.join(",");
}

export function parseEcgFlagsCsv(raw?: string | null): EcgScreenFlag[] {
  if (!raw?.trim()) return [];
  const allowed = new Set<string>([
    "poor_signal",
    "bradycardia",
    "tachycardia",
    "irregular",
    "possible_af",
    "hr_mismatch",
    "low_confidence",
  ]);
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter((s): s is EcgScreenFlag => allowed.has(s));
}

/** Feedback de contacto durante la captura (mensaje para el kiosko). */
export function assessLiveEcgContact(
  samples: number[] | undefined | null,
  options: AnalyzeEcgWaveOptions = {},
): { quality: EcgWaveQuality; message: string; peakCount: number } {
  const pts = (samples ?? []).filter((n) => Number.isFinite(n));
  if (pts.length < 40) {
    return {
      quality: "poor",
      peakCount: 0,
      message: "Esperando señal… mantenga los dedos en las placas",
    };
  }
  const r = analyzeEcgWave(pts, {
    ...options,
    alreadyPreprocessed: options.alreadyPreprocessed ?? true,
  });
  const hrTip =
    r.estimatedHr != null ? ` · FC est. ~${r.estimatedHr} lpm` : "";
  const beatTip =
    r.peakCount > 0 ? ` · ${r.peakCount} lat.` : "";
  if (r.quality === "poor" || pts.length < MIN_SAMPLES_FOR_SCREEN) {
    const tip =
      r.peakCount < 2
        ? "poco contacto o mucho ruido — recoloque dedos"
        : "pocos latidos aún — mantenga presión firme";
    return {
      quality: "poor",
      peakCount: r.peakCount,
      message: `${tip}${beatTip}${hrTip}`,
    };
  }
  if (r.quality === "fair") {
    return {
      quality: "fair",
      peakCount: r.peakCount,
      message: `Señal aceptable — complete 1.5 min o toque Ya terminó${beatTip}${hrTip}`,
    };
  }
  return {
    quality: "good",
    peakCount: r.peakCount,
    message: `Buena señal — complete 1.5 min o toque Ya terminó${beatTip}${hrTip}`,
  };
}
