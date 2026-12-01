/**
 * Cribado automático de onda ECG (MD100C_P / ChoiceMMed).
 * Ayuda no diagnóstica para el médico — no sustituye interpretación clínica.
 *
 * - Detección de QRS: Pan & Tompkins (1985) sobre la señal real limpia.
 * - Calidad: correlación latido-plantilla (Orphanidou et al., 2015).
 * - FC = mediana de RR con rechazo de outliers.
 * Fuentes en docs/ecg-monitor-wave-generation.md.
 */

import {
  MD100C_SAMPLE_RATE_HZ,
  bandpassQrs,
  cleanEcgSignal,
  type EcgWaveFormat,
} from "./ecg-preprocess";

export type EcgWaveQuality = "good" | "fair" | "poor";

export type EcgScreenFlag =
  | "poor_signal"
  | "bradycardia"
  | "tachycardia"
  | "irregular"
  | "possible_af"
  | "hr_mismatch"
  | "device_hr_mismatch"
  | "low_confidence";

export type EcgWaveScreenResult = {
  quality: EcgWaveQuality;
  estimatedHr: number | null;
  peakCount: number;
  flags: EcgScreenFlag[];
  summaryEs: string;
  disclaimerEs: string;
  /** Correlación media latido-plantilla, 0–1 (umbral kiosko electrodo seco). */
  signalQualityIndex: number | null;
  /** Fracción del trazado sin contacto (ADC saturado). */
  leadOffFraction: number;
  /** Segundos de ventanas SQI aceptables. */
  reliableSec: number;
  /** FC oxímetro usada en el cruce (si se pasó). */
  oximeterHr: number | null;
  /** FC del byte de estado del aparato (si se pasó y era usable). */
  deviceHr: number | null;
};

export const ECG_SCREEN_DISCLAIMER =
  "Cribado de 1 derivación (dedos). Sirve para detectar discrepancias y priorizar revisión; NO diagnostica. Un diagnóstico de ritmo requiere ECG clínico (p. ej. 12 derivaciones) e interpretación profesional (ACC/AHA).";

const DEFAULT_SAMPLE_RATE_HZ = MD100C_SAMPLE_RATE_HZ;
/** Menos de esto no alcanza ni para dos RR. */
const MIN_SECONDS_FOR_SCREEN = 3;

/**
 * Umbral publicado de correlación media latido-plantilla para un ECG
 * utilizable (Orphanidou et al., IEEE JBHI 2015).
 */
/**
 * Umbral SQI para ventanas “usables” en electrodo seco de dedos.
 * Orphanidou publica 0.66; en MD100C_P las capturas quietas reales quedan
 * ~0.49–0.57 y tumbaron mediciones con riel 0 %. Usamos 0.40.
 */
export const TEMPLATE_SQI_ACCEPTABLE = 0.4;
/** Umbral estricto (literatura) para FA / cruce FC aparato. */
export const TEMPLATE_SQI_STRICT = 0.66;
/** Segundos recientes que mira el aviso de contacto en vivo. */
const LIVE_ASSESS_SEC = 12;
/**
 * Fracción máxima de lead-off (NaN) aceptable en la medición completa.
 * Capturas reales con >20 % riel suelen traer FC de aparato absurda.
 */
export const ECG_MAX_LEAD_OFF_FRAC = 0.2;
/** Segundos mínimos de muestras finitas (lectura de 30 s). */
export const ECG_MIN_USEFUL_SEC = 20;
/**
 * Segundos mínimos de un tramo continuo con contacto. Un riel intermitente
 * puede sumar útiles a pedazos sin dejar un RR estable.
 */
export const ECG_MIN_CONTINUOUS_USEFUL_SEC = 8;
/**
 * Segundos mínimos de ventanas con SQI ≥ TEMPLATE_SQI_ACCEPTABLE.
 */
export const ECG_MIN_RELIABLE_SEC = 5;
/**
 * Solo informativo / flag `device_hr_mismatch`. NO rechaza la captura:
 * el byte de FC del MD100C miente con frecuencia aunque el contacto sea
 * bueno (capturas 15:27–15:28: riel bajo y deviceHr 109–139).
 */
export const ECG_DEVICE_OX_MAX_DIFF_BPM = 30;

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
   * Sospecha FA solo con SQI alto y tramos confiables (cribado 1L:
   * VITAL-AF / SAFER — sugiere revisión, no diagnostica).
   */
  enablePossibleAf: true,
  rrCvPossibleAf: 0.42,
  rmssdNormPossibleAf: 0.38,
  minPeaksForAfSuspect: 18,
  minRrForAfSuspect: 14,
  /** Si >20% de RR son outliers vs mediana, el detector está ruidoso. */
  maxOutlierFracForAf: 0.15,
  /** Desacuerdo FC trazado vs oxímetro (flag auxiliar). */
  hrMismatchBpm: 12,
  /** Desacuerdo FC aparato vs ECG (solo si SQI aceptable). */
  deviceHrMismatchBpm: 12,
  /** Pocos RR → FC menos fiable. */
  minRrForConfidentHr: 4,
  /** SQI mínimo para cruzar FC del aparato o sospechar FA (Orphanidou 0.66). */
  minSqiForDeviceCross: 0.66,
} as const;

export type AnalyzeEcgWaveOptions = {
  sampleRateHz?: number;
  oximeterHr?: number | null;
  /** FC del byte de estado del MD100C (referencia). */
  deviceHr?: number | null;
  /** Si true, la entrada ya pasó por cleanEcgSignal (no refiltrar). */
  alreadyPreprocessed?: boolean;
  /** Formato de la señal cruda (solo si no viene preprocesada). */
  format?: EcgWaveFormat;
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

/**
 * Detector de QRS de Pan & Tompkins (IEEE TBME 1985) sobre la señal limpia:
 * banda 5–15 Hz → derivada de 5 puntos → cuadrado → integración de 150 ms →
 * umbrales adaptativos señal/ruido, refractario de 200 ms, descarte de onda T
 * (< 360 ms con menos de la mitad de pendiente) y búsqueda hacia atrás al
 * pasar 1.66× el RR medio.
 *
 * Diferencias con el original (procesamos el registro completo, no en línea):
 * los filtros son de fase cero, los niveles iniciales salen de todo el
 * registro y cada pico aporta como máximo 3× el nivel de señal vigente, para
 * que un golpe en las placas no ciegue al detector durante varios latidos.
 *
 * Devuelve los índices de los picos R, ordenados.
 */
export function detectQrs(clean: number[], sampleRateHz: number): number[] {
  const fs = sampleRateHz;
  const n = clean.length;
  if (n < Math.round(fs * 1.5)) return [];

  const bp = bandpassQrs(clean, fs);
  // Sin contacto = sin señal: que el timbre del filtro no cuente como latido.
  for (let i = 0; i < n; i++) if (!Number.isFinite(clean[i]!)) bp[i] = 0;

  const deriv = new Array<number>(n).fill(0);
  for (let i = 2; i < n - 2; i++) {
    deriv[i] = (-bp[i - 2]! - 2 * bp[i - 1]! + 2 * bp[i + 1]! + bp[i + 2]!) / 8;
  }

  // Integración de ventana móvil de 150 ms (centrada) sobre la derivada².
  const win = Math.max(3, Math.round(fs * 0.15));
  const half = Math.floor(win / 2);
  const prefix = new Array<number>(n + 1);
  prefix[0] = 0;
  for (let i = 0; i < n; i++) prefix[i + 1] = prefix[i]! + deriv[i]! * deriv[i]!;
  const mwi = new Array<number>(n);
  for (let i = 0; i < n; i++) {
    const a = Math.max(0, i - half);
    const b = Math.min(n, i + half + 1);
    mwi[i] = (prefix[b]! - prefix[a]!) / (b - a);
  }

  // Máximos locales de la integral, uno por periodo refractario (200 ms).
  const refractory = Math.round(fs * 0.2);
  const cands: { i: number; v: number }[] = [];
  for (let i = 1; i < n - 1; i++) {
    const v = mwi[i]!;
    if (!(v > mwi[i - 1]! && v >= mwi[i + 1]!)) continue;
    const prev = cands[cands.length - 1];
    if (prev && i - prev.i < refractory) {
      if (v > prev.v) cands[cands.length - 1] = { i, v };
    } else {
      cands.push({ i, v });
    }
  }
  if (cands.length < 2) return [];

  const slopeAt = (idx: number) => {
    const reach = Math.round(fs * 0.075);
    let best = 0;
    for (let j = Math.max(0, idx - reach); j <= Math.min(n - 1, idx + reach); j++) {
      const s = Math.abs(deriv[j]!);
      if (s > best) best = s;
    }
    return best;
  };

  let signalLevel = percentile(
    cands.map((c) => c.v),
    80,
  );
  let noiseLevel = mean(mwi) / 2;
  const threshold = () => noiseLevel + 0.25 * (signalLevel - noiseLevel);
  const asSignal = (v: number, weight: number) => {
    const capped = Math.min(v, 3 * signalLevel);
    signalLevel = weight * capped + (1 - weight) * signalLevel;
  };
  const asNoise = (v: number) => {
    noiseLevel = 0.125 * v + 0.875 * noiseLevel;
  };

  const tWaveLimit = Math.round(fs * 0.36);
  const qrs: { i: number; slope: number }[] = [];
  const recentRr: number[] = [];
  const accept = (c: { i: number; v: number }, weight: number) => {
    const last = qrs[qrs.length - 1];
    if (last) {
      recentRr.push(c.i - last.i);
      if (recentRr.length > 8) recentRr.shift();
    }
    qrs.push({ i: c.i, slope: slopeAt(c.i) });
    asSignal(c.v, weight);
  };

  for (let k = 0; k < cands.length; k++) {
    const c = cands[k]!;
    const last = qrs[qrs.length - 1];

    // Búsqueda hacia atrás: se pasó 1.66× el RR medio sin latido. Se acepta
    // el mayor pico descartado si supera el umbral bajo (la mitad); si no hay
    // ninguno, los umbrales bajan a la mitad (regla de ritmo irregular).
    const gapLimit = recentRr.length >= 2 ? 1.66 * mean(recentRr) : 2 * fs;
    if (c.i - (last ? last.i : 0) > gapLimit) {
      let best: { i: number; v: number } | null = null;
      for (let j = k - 1; j >= 0; j--) {
        const m = cands[j]!;
        if (last && m.i <= last.i) break;
        if (last && m.i - last.i < refractory) continue;
        if (c.i - m.i < refractory) continue;
        if (!best || m.v > best.v) best = m;
      }
      if (best && best.v > 0.5 * threshold()) accept(best, 0.25);
      else signalLevel = Math.max(noiseLevel, signalLevel / 2);
    }

    const prevQrs = qrs[qrs.length - 1];
    if (c.v >= threshold()) {
      const isTWave =
        prevQrs != null &&
        c.i - prevQrs.i < tWaveLimit &&
        slopeAt(c.i) < 0.5 * prevQrs.slope;
      if (isTWave) asNoise(c.v);
      else accept(c, 0.125);
    } else {
      asNoise(c.v);
    }
  }
  if (qrs.length === 0) return [];

  // De la integral al pico R real: extremo de la señal limpia cerca del QRS,
  // con la polaridad que domina (el lead de dedos puede salir invertido).
  const reach = Math.round(fs * 0.08);
  const value = (j: number) => (Number.isFinite(clean[j]!) ? clean[j]! : 0);
  let upVotes = 0;
  for (const q of qrs) {
    const a = Math.max(0, q.i - reach);
    const b = Math.min(n - 1, q.i + reach);
    const local: number[] = [];
    for (let j = a; j <= b; j++) local.push(value(j));
    const base = median(local);
    if (Math.max(...local) - base >= base - Math.min(...local)) upVotes += 1;
  }
  const sign = upVotes * 2 >= qrs.length ? 1 : -1;

  const peaks: number[] = [];
  for (const q of qrs) {
    let bestJ = q.i;
    let bestV = -Infinity;
    for (let j = Math.max(0, q.i - reach); j <= Math.min(n - 1, q.i + reach); j++) {
      const v = sign * value(j);
      if (v > bestV) {
        bestV = v;
        bestJ = j;
      }
    }
    const prev = peaks[peaks.length - 1];
    if (prev == null || bestJ - prev >= refractory) peaks.push(bestJ);
  }
  return peaks;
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

/**
 * Índice de calidad por plantilla (Orphanidou et al., 2015): cada latido real
 * (ventana de un RR mediano centrada en R) se correlaciona con el promedio de
 * todos. Latidos parecidos entre sí → cerca de 1; ruido o movimiento → bajo.
 * Solo mide calidad: la plantilla nunca se dibuja.
 */
export function beatTemplateSqi(
  clean: number[],
  peaks: number[],
  sampleRateHz: number,
): number | null {
  if (peaks.length < 3) return null;
  const gaps: number[] = [];
  for (let i = 1; i < peaks.length; i++) gaps.push(peaks[i]! - peaks[i - 1]!);
  const half = Math.floor(
    Math.min(median(gaps), sampleRateHz * 1.5) / 2,
  );
  if (half < 4) return null;
  const len = 2 * half + 1;

  const beats: number[][] = [];
  for (const p of peaks) {
    if (p - half < 0 || p + half >= clean.length) continue;
    const seg = clean.slice(p - half, p + half + 1);
    if (seg.every((v) => Number.isFinite(v))) beats.push(seg);
  }
  if (beats.length < 3) return null;

  const template = new Array<number>(len).fill(0);
  for (const b of beats) for (let k = 0; k < len; k++) template[k]! += b[k]!;
  for (let k = 0; k < len; k++) template[k]! /= beats.length;
  const tMean = mean(template);
  let tVar = 0;
  for (let k = 0; k < len; k++) tVar += (template[k]! - tMean) ** 2;
  if (!(tVar > 0)) return null;

  let sum = 0;
  for (const b of beats) {
    const bMean = mean(b);
    let cov = 0;
    let bVar = 0;
    for (let k = 0; k < len; k++) {
      cov += (b[k]! - bMean) * (template[k]! - tMean);
      bVar += (b[k]! - bMean) ** 2;
    }
    sum += bVar > 0 ? cov / Math.sqrt(bVar * tVar) : 0;
  }
  return sum / beats.length;
}

/**
 * Reglas de factibilidad de Orphanidou et al. (2015) para un tramo:
 * FC 40–180 lpm, ningún hueco RR > 3 s y RR máx/mín < 2.2.
 */
function rhythmIsFeasible(
  peaks: number[],
  sampleRateHz: number,
  durationSec: number,
): boolean {
  if (peaks.length < 3 || durationSec <= 0) return false;
  const bpm = (peaks.length / durationSec) * 60;
  if (bpm < 40 || bpm > 180) return false;
  let minRr = Infinity;
  let maxRr = 0;
  for (let i = 1; i < peaks.length; i++) {
    const rr = (peaks[i]! - peaks[i - 1]!) / sampleRateHz;
    if (rr < minRr) minRr = rr;
    if (rr > maxRr) maxRr = rr;
  }
  return maxRr <= 3 && maxRr / minRr < 2.2;
}

export type EcgWindow = {
  /** Índices [start, end) dentro del trazado. */
  start: number;
  end: number;
  /** Correlación latido-plantilla del tramo (null si no se pudo medir). */
  sqi: number | null;
  /** Cumple las reglas de ritmo factible y no tiene tramos sin contacto. */
  acceptable: boolean;
};

/** Ventana de evaluación de calidad (10 s, como Li 2008 / Orphanidou 2015). */
const SQI_WINDOW_SEC = 10;

/**
 * Evalúa el trazado por ventanas deslizantes (paso 0.5 s). Cada ventana lleva
 * su índice de plantilla y si es aceptable; `score` ordena de mejor a peor.
 * Un trazado más corto que la ventana se evalúa entero.
 */
function scanEcgWindows(
  clean: number[],
  peaks: number[],
  sampleRateHz: number,
  windowSec = SQI_WINDOW_SEC,
): (EcgWindow & { score: number })[] {
  const fs = sampleRateHz;
  const n = clean.length;
  if (n === 0) return [];
  const win = Math.min(n, Math.round(fs * windowSec));
  const gapsBefore = new Array<number>(n + 1);
  gapsBefore[0] = 0;
  for (let i = 0; i < n; i++) {
    gapsBefore[i + 1] = gapsBefore[i]! + (Number.isFinite(clean[i]!) ? 0 : 1);
  }

  const step = Math.max(1, Math.round(fs * 0.5));
  const out: (EcgWindow & { score: number })[] = [];
  for (let start = 0; start + win <= n; start += step) {
    const end = start + win;
    const gapFrac = (gapsBefore[end]! - gapsBefore[start]!) / win;
    const inWin = peaks.filter((p) => p >= start && p < end);
    const sqi = beatTemplateSqi(
      clean.slice(start, end),
      inWin.map((p) => p - start),
      fs,
    );
    const feasible = gapFrac === 0 && rhythmIsFeasible(inWin, fs, win / fs);
    out.push({
      start,
      end,
      sqi,
      acceptable: feasible && (sqi ?? 0) >= TEMPLATE_SQI_ACCEPTABLE,
      score: (feasible ? 10 : 0) + (sqi ?? 0) - 5 * gapFrac,
    });
  }
  return out;
}

/**
 * Elige el tramo de `windowSec` con mejor calidad del trazado real para
 * enseñarlo como tira. No modifica la señal: solo decide qué pedazo mostrar.
 */
export function selectBestEcgWindow(
  clean: number[],
  sampleRateHz: number,
  windowSec = SQI_WINDOW_SEC,
): EcgWindow {
  const windows = scanEcgWindows(
    clean,
    detectQrs(clean, sampleRateHz),
    sampleRateHz,
    windowSec,
  );
  let best = windows[0];
  if (!best) return { start: 0, end: clean.length, sqi: null, acceptable: false };
  for (const w of windows) if (w.score >= best.score) best = w;
  return {
    start: best.start,
    end: best.end,
    sqi: best.sqi,
    acceptable: best.acceptable,
  };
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

/** Une las ventanas aceptables solapadas en tramos [start, end). */
function mergeAcceptable(windows: EcgWindow[]): { start: number; end: number }[] {
  const out: { start: number; end: number }[] = [];
  for (const w of windows) {
    if (!w.acceptable) continue;
    const last = out[out.length - 1];
    if (last && w.start <= last.end) last.end = Math.max(last.end, w.end);
    else out.push({ start: w.start, end: w.end });
  }
  return out;
}

function assessQuality(
  samples: number[],
  peaks: number[],
  sampleRateHz: number,
  rrClean: number[],
  reliableSec: number,
): EcgWaveQuality {
  const durationSec = samples.length / sampleRateHz;
  const finite = samples.filter((v) => Number.isFinite(v));
  if (durationSec < MIN_SECONDS_FOR_SCREEN || finite.length < 8) return "poor";

  // Señal centrada en 0: casi plana = no hay ECG.
  const span = Math.max(...finite) - Math.min(...finite);
  if (span < 4 || std(finite) < 0.8) return "poor";

  // Lead de dedos: aceptar menos latidos que un ECG diagnóstico.
  const expectedMinPeaks = Math.max(2, Math.floor(durationSec * 0.35));
  if (peaks.length < expectedMinPeaks) return "poor";
  if (rrClean.length < 2) return "poor";

  if (rrClean.length < 3) return "fair";
  // Buena = al menos 20 s confiables (o la mitad, si el trazado es corto).
  return reliableSec >= Math.min(20, durationSec / 2) && reliableSec > 0
    ? "good"
    : "fair";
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
    case "device_hr_mismatch":
      return "FC del aparato ≠ FC del trazado";
    case "low_confidence":
      return "FC con poca confianza (movimiento o pocos latidos)";
  }
}

function emptyScreenResult(
  partial: Partial<EcgWaveScreenResult> &
    Pick<EcgWaveScreenResult, "quality" | "flags" | "summaryEs">,
): EcgWaveScreenResult {
  return {
    estimatedHr: null,
    peakCount: 0,
    disclaimerEs: ECG_SCREEN_DISCLAIMER,
    signalQualityIndex: null,
    leadOffFraction: 0,
    reliableSec: 0,
    oximeterHr: null,
    deviceHr: null,
    ...partial,
  };
}

export function analyzeEcgWave(
  samplesInput: number[] | undefined | null,
  options: AnalyzeEcgWaveOptions = {},
): EcgWaveScreenResult {
  const sampleRateHz = options.sampleRateHz ?? DEFAULT_SAMPLE_RATE_HZ;
  const disclaimerEs = ECG_SCREEN_DISCLAIMER;
  const oxOpt =
    options.oximeterHr != null && Number.isFinite(options.oximeterHr)
      ? Math.round(options.oximeterHr)
      : null;
  const deviceOpt =
    options.deviceHr != null &&
    Number.isFinite(options.deviceHr) &&
    options.deviceHr >= 30 &&
    options.deviceHr <= 240
      ? Math.round(options.deviceHr)
      : null;

  // Ya limpia: los NaN (sin contacto) se conservan para no correr el tiempo.
  const samples = options.alreadyPreprocessed
    ? (samplesInput ?? []).map((v) => (Number.isFinite(v) ? v : Number.NaN))
    : cleanEcgSignal(samplesInput, { sampleRateHz, format: options.format });

  const gapCount = samples.reduce(
    (acc, v) => acc + (Number.isFinite(v) ? 0 : 1),
    0,
  );
  const leadOffFraction = samples.length ? gapCount / samples.length : 0;

  if (samples.length < sampleRateHz * MIN_SECONDS_FOR_SCREEN) {
    return emptyScreenResult({
      quality: "poor",
      flags: ["poor_signal"],
      summaryEs: "Trazado insuficiente para cribado — repetir medición",
      leadOffFraction,
      oximeterHr: oxOpt,
      deviceHr: deviceOpt,
    });
  }

  if (leadOffFraction > 0.5) {
    return emptyScreenResult({
      quality: "poor",
      flags: ["poor_signal"],
      summaryEs:
        "Señal insuficiente — los dedos estuvieron fuera de las placas la mayor parte del tiempo. Repita: contacto firme sin apretar, brazos relajados ≥30 s",
      leadOffFraction,
      oximeterHr: oxOpt,
      deviceHr: deviceOpt,
    });
  }

  const peaks = detectQrs(samples, sampleRateHz);

  // Tramos confiables = unión de ventanas de 10 s aceptables. Si los hay, la
  // FC y el ritmo salen solo de ahí: el movimiento en el resto no cuenta.
  const windows = scanEcgWindows(samples, peaks, sampleRateHz);
  const reliable = mergeAcceptable(windows);
  const reliableSec =
    reliable.reduce((acc, s) => acc + (s.end - s.start), 0) / sampleRateHz;
  const trusted = reliable.length > 0;
  let bestWindow = windows[0];
  for (const w of windows) if (bestWindow && w.score >= bestWindow.score) bestWindow = w;
  const signalQualityIndex = bestWindow?.sqi ?? null;

  const rrAll = trusted
    ? reliable.flatMap((s) =>
        rrFromPeaks(
          peaks.filter((p) => p >= s.start && p < s.end),
          sampleRateHz,
        ),
      )
    : rrFromPeaks(peaks, sampleRateHz);
  const rrHr = rrForHeartRate(rrAll);
  const quality = assessQuality(
    samples,
    peaks,
    sampleRateHz,
    rrHr,
    reliableSec,
  );

  // FC solo de tramos confiables. Con puro movimiento el detector cuenta
  // artefactos: mejor no dar número que dar una «taquicardia» del ruido.
  let estimatedHr: number | null = null;
  if (trusted && rrHr.length >= 2) {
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
    return emptyScreenResult({
      quality,
      estimatedHr: null,
      peakCount: peaks.length,
      flags: ["poor_signal"],
      summaryEs: `Señal insuficiente — ${why}. Repita: contacto firme sin apretar, brazos relajados ≥30 s`,
      signalQualityIndex,
      leadOffFraction,
      reliableSec,
      oximeterHr: oxOpt,
      deviceHr: deviceOpt,
    });
  }

  const flags: EcgScreenFlag[] = [];
  const T = ECG_SCREEN_THRESHOLDS;
  // Hay latidos pero ningún tramo confiable (o muy pocos RR): se avisa la
  // poca confianza en vez de bloquear con poor_signal.
  if (!trusted || quality === "poor" || rrHr.length < T.minRrForConfidentHr) {
    flags.push("low_confidence");
  }

  const sqiOk =
    signalQualityIndex != null &&
    signalQualityIndex >= T.minSqiForDeviceCross &&
    trusted &&
    !flags.includes("low_confidence");

  if (rrHr.length >= 3 && estimatedHr != null) {
    if (estimatedHr < T.bradycardiaBpm) flags.push("bradycardia");
    if (estimatedHr > T.tachycardiaBpm) flags.push("tachycardia");

    const outlierFrac =
      rrAll.length > 0 ? 1 - rrHr.length / rrAll.length : 0;
    const rhythm = assessRrIrregularity(rrHr, {
      peakCount: peaks.length,
      outlierFrac,
      // Sospecha FA solo con SQI alto (cribado 1L → revisión, no diagnóstico).
      lowConfidence: !sqiOk,
    });
    // Si oxímetro y trazado coinciden en FC normal, el “irregular” suele ser
    // artefacto del lead de dedos — no asustar al paciente.
    const oxAgrees =
      oxOpt != null &&
      oxOpt >= T.bradycardiaBpm &&
      oxOpt <= T.tachycardiaBpm &&
      estimatedHr >= T.bradycardiaBpm &&
      estimatedHr <= T.tachycardiaBpm &&
      Math.abs(estimatedHr - oxOpt) <= T.hrMismatchBpm;
    if (rhythm.irregular && !oxAgrees) flags.push("irregular");
    if (rhythm.possibleAf && !oxAgrees && sqiOk) flags.push("possible_af");
  }

  if (
    estimatedHr != null &&
    oxOpt != null &&
    oxOpt >= 30 &&
    oxOpt <= 250 &&
    Math.abs(estimatedHr - oxOpt) > T.hrMismatchBpm
  ) {
    flags.push("hr_mismatch");
  }

  // Cruce con FC del aparato solo si el trazado es usable (si no, el byte miente).
  if (
    sqiOk &&
    estimatedHr != null &&
    deviceOpt != null &&
    Math.abs(estimatedHr - deviceOpt) > T.deviceHrMismatchBpm
  ) {
    flags.push("device_hr_mismatch");
  }

  const durationSec = Math.round(samples.length / sampleRateHz);
  const parts: string[] = [];
  if (estimatedHr != null) {
    parts.push(`Cribado: FC ECG ~${estimatedHr} lpm`);
    if (oxOpt != null) parts.push(`SpO₂ ${oxOpt} lpm`);
    if (deviceOpt != null && sqiOk) parts.push(`aparato ${deviceOpt} lpm`);
    parts.push(
      `${peaks.length} latidos · ~${durationSec} s · SQI ${
        signalQualityIndex != null ? signalQualityIndex.toFixed(2) : "—"
      }`,
    );
  } else {
    parts.push("Cribado: trazado con movimiento, sin FC confiable");
    parts.push(`~${durationSec} s`);
  }
  const spoken = flags.filter(
    (f) => !(f === "low_confidence" && estimatedHr == null),
  );
  if (spoken.length) {
    parts.push(spoken.map(flagLabel).join("; "));
  } else if (estimatedHr != null) {
    parts.push(
      quality === "good"
        ? "sin discrepancias evidentes en el cribado"
        : "trazado con ruido de movimiento",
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
    signalQualityIndex,
    leadOffFraction,
    reliableSec,
    oximeterHr: oxOpt,
    deviceHr: deviceOpt,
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
    "device_hr_mismatch",
    "low_confidence",
  ]);
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter((s): s is EcgScreenFlag => allowed.has(s));
}

/** Segundos del tramo continuo más largo con muestras finitas (contacto). */
export function longestFiniteRunSec(
  samples: number[] | undefined | null,
  sampleRateHz = DEFAULT_SAMPLE_RATE_HZ,
): number {
  const fs = sampleRateHz > 0 ? sampleRateHz : DEFAULT_SAMPLE_RATE_HZ;
  const pts = samples ?? [];
  let best = 0;
  let run = 0;
  for (const v of pts) {
    if (Number.isFinite(v)) {
      run += 1;
      if (run > best) best = run;
    } else {
      run = 0;
    }
  }
  return best / fs;
}

export type EcgAcceptability = {
  ok: boolean;
  usefulSec: number;
  continuousUsefulSec: number;
  leadOffFraction: number;
  /** SQI Orphanidou de la mejor ventana (si se calculó). */
  signalQualityIndex: number | null;
  /** Segundos de ventanas aceptables. */
  reliableSec: number;
  reason: string | null;
};

/**
 * Criterios duros de aceptación post-captura (paso 1 kiosko).
 * Rechaza riel alto, SQI bajo o pocos tramos confiables.
 * La FC del byte de estado del MD100C NO bloquea (es poco fiable).
 */
export function assessEcgCaptureAcceptability(
  samples: number[] | undefined | null,
  screen: Pick<
    EcgWaveScreenResult,
    | "quality"
    | "flags"
    | "estimatedHr"
    | "leadOffFraction"
    | "summaryEs"
    | "signalQualityIndex"
    | "reliableSec"
    | "deviceHr"
    | "oximeterHr"
  >,
  sampleRateHz = DEFAULT_SAMPLE_RATE_HZ,
): EcgAcceptability {
  const pts = samples ?? [];
  const usefulSec =
    pts.filter((v) => Number.isFinite(v)).length / Math.max(1, sampleRateHz);
  const continuousUsefulSec = longestFiniteRunSec(pts, sampleRateHz);
  const leadOffFraction = screen.leadOffFraction;
  const signalQualityIndex = screen.signalQualityIndex ?? null;
  const reliableSec = screen.reliableSec ?? 0;

  const fail = (reason: string): EcgAcceptability => ({
    ok: false,
    usefulSec,
    continuousUsefulSec,
    leadOffFraction,
    signalQualityIndex,
    reliableSec,
    reason,
  });

  if (leadOffFraction > ECG_MAX_LEAD_OFF_FRAC) {
    return fail(
      `contacto interrumpido (${Math.round(leadOffFraction * 100)} % sin señal; máx. ${Math.round(ECG_MAX_LEAD_OFF_FRAC * 100)} %)`,
    );
  }
  if (usefulSec < ECG_MIN_USEFUL_SEC) {
    return fail(
      `solo ~${usefulSec.toFixed(0)} s con contacto (mín. ${ECG_MIN_USEFUL_SEC} s)`,
    );
  }
  if (continuousUsefulSec < ECG_MIN_CONTINUOUS_USEFUL_SEC) {
    return fail(
      `tramo continuo corto (~${continuousUsefulSec.toFixed(1)} s; mín. ${ECG_MIN_CONTINUOUS_USEFUL_SEC} s seguidos)`,
    );
  }

  const ox = screen.oximeterHr;
  const hasOx = ox != null && ox >= 40 && ox <= 180;
  const sqiOk =
    signalQualityIndex != null &&
    signalQualityIndex >= TEMPLATE_SQI_ACCEPTABLE;
  const hasEcgHr = screen.estimatedHr != null;

  // Basura clara (mucho riel / sin latidos) sin SpO₂ de respaldo.
  if (
    (screen.quality === "poor" || screen.flags.includes("poor_signal")) &&
    !hasOx
  ) {
    return fail(screen.summaryEs || "señal insuficiente");
  }

  if (!sqiOk) {
    return fail(
      `calidad de latido baja (SQI ${
        signalQualityIndex != null ? signalQualityIndex.toFixed(2) : "—"
      }; mín. ${TEMPLATE_SQI_ACCEPTABLE}) — quédese más quieto o humedezca los dedos`,
    );
  }

  // Electrodo seco: el detector QRS a menudo inventa picos y Orphanidou
  // deja reliableSec=0 aunque el SQI de plantilla sea usable (~0.5).
  // Si hay SpO₂, la FC oficial ya está; no tumbar la captura.
  if (!hasEcgHr && !hasOx) {
    return fail(screen.summaryEs || "sin FC confiable (ni ECG ni SpO₂)");
  }

  if (
    !hasEcgHr &&
    hasOx &&
    (screen.flags.includes("low_confidence") || reliableSec < ECG_MIN_RELIABLE_SEC)
  ) {
    // Aceptar con FC del oxímetro; el cribado de ritmo queda en baja confianza.
    return {
      ok: true,
      usefulSec,
      continuousUsefulSec,
      leadOffFraction,
      signalQualityIndex,
      reliableSec,
      reason: null,
    };
  }

  if (
    screen.flags.includes("low_confidence") &&
    !hasEcgHr &&
    reliableSec < ECG_MIN_RELIABLE_SEC
  ) {
    return fail(screen.summaryEs || "sin FC confiable");
  }

  if (hasEcgHr && reliableSec < ECG_MIN_RELIABLE_SEC && !hasOx) {
    return fail(
      `pocos tramos estables (~${reliableSec.toFixed(1)} s; mín. ${ECG_MIN_RELIABLE_SEC} s)`,
    );
  }

  // deviceHr vs SpO₂: solo flag en analyzeEcgWave; no rechazar aquí.

  return {
    ok: true,
    usefulSec,
    continuousUsefulSec,
    leadOffFraction,
    signalQualityIndex,
    reliableSec,
    reason: null,
  };
}

export type LiveEcgContact = {
  quality: EcgWaveQuality;
  message: string;
  peakCount: number;
  /** true = no dibujar onda (Philips Cannot Analyze / Mindray noise). */
  inop: boolean;
  /** Fracción de huecos en la ventana reciente de evaluación. */
  leadOffFraction: number;
  continuousUsefulSec: number;
};

/** Feedback de contacto durante la captura (mensaje para el kiosko). */
export function assessLiveEcgContact(
  samples: number[] | undefined | null,
  options: AnalyzeEcgWaveOptions = {},
): LiveEcgContact {
  const fs = options.sampleRateHz ?? DEFAULT_SAMPLE_RATE_HZ;
  // Solo lo reciente: el aviso debe reaccionar a lo que el paciente hace
  // ahora, no a un movimiento de hace 20 s.
  const pts = (samples ?? []).slice(-Math.round(fs * LIVE_ASSESS_SEC));
  const continuousUsefulSec = longestFiniteRunSec(pts, fs);
  const gapCount = pts.reduce(
    (acc, v) => acc + (Number.isFinite(v) ? 0 : 1),
    0,
  );
  const leadOffFraction = pts.length ? gapCount / pts.length : 1;

  if (pts.length < fs * 0.5) {
    return {
      quality: "poor",
      peakCount: 0,
      inop: true,
      leadOffFraction,
      continuousUsefulSec,
      message: "Esperando señal… mantenga los dedos en las placas",
    };
  }
  // Último medio segundo saturado = dedos fuera ahora mismo.
  const recent = pts.slice(-Math.round(fs * 0.5));
  if (recent.every((v) => !Number.isFinite(v))) {
    return {
      quality: "poor",
      peakCount: 0,
      inop: true,
      leadOffFraction,
      continuousUsefulSec,
      message:
        "Sin contacto — ponga los dedos firmes en las placas, sin apretar (mostrando trazo limpio)",
    };
  }
  // Muchos huecos recientes = el ADC se pega al riel (apretar de más o
  // contacto inestable).
  const recentGap =
    recent.filter((v) => !Number.isFinite(v)).length / recent.length;
  if (recentGap > 0.35) {
    return {
      quality: "poor",
      peakCount: 0,
      inop: true,
      leadOffFraction,
      continuousUsefulSec,
      message:
        "El sensor se satura — afloje un poco; manos apoyadas (se limpia la onda en pantalla)",
    };
  }
  // Ventana reciente casi toda en riel / a pedazos.
  if (
    leadOffFraction > ECG_MAX_LEAD_OFF_FRAC ||
    continuousUsefulSec < Math.min(ECG_MIN_CONTINUOUS_USEFUL_SEC, LIVE_ASSESS_SEC / 2)
  ) {
    return {
      quality: "poor",
      peakCount: 0,
      inop: true,
      leadOffFraction,
      continuousUsefulSec,
      message:
        "Contacto interrumpido — mantenga los dedos quietos varios segundos seguidos",
    };
  }

  const r = analyzeEcgWave(pts, {
    ...options,
    alreadyPreprocessed: options.alreadyPreprocessed ?? true,
  });
  const hrTip =
    r.estimatedHr != null ? ` · FC est. ~${r.estimatedHr} lpm` : "";

  if (r.quality !== "good") {
    const detail =
      r.quality === "poor"
        ? r.peakCount < 2
          ? "mucho ruido de contacto"
          : "pocos latidos claros aún"
        : "hay ruido residual";
    return {
      quality: r.quality,
      peakCount: r.peakCount,
      inop: true,
      leadOffFraction,
      continuousUsefulSec,
      message: `${detail} — quédese quieto; la pantalla muestra la onda limpia`,
    };
  }

  return {
    quality: "good",
    peakCount: r.peakCount,
    inop: false,
    leadOffFraction,
    continuousUsefulSec,
    message: `Buena señal — siga así hasta terminar${hrTip}`,
  };
}
