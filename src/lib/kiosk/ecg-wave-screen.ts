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
  /** Correlación media latido-plantilla, 0–1 (≥ 0.66 = aceptable). */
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
 * Umbral de correlación latido-plantilla para tramos «aceptables» en
 * electrodo seco de dedos (MD100C_P). Orphanidou 2015 usaba 0.66 en wearables
 * con mejor contacto; en capturas reales del kiosko el techo suele ser
 * ~0.45–0.58 aunque el paciente esté quieto, así que 0.66 marcaba TODO como
 * movimiento. 0.50 separa latidos parecidos del artefacto puro.
 */
export const TEMPLATE_SQI_ACCEPTABLE = 0.5;
/** Orphanidou 0.66: solo para cruces «alta confianza» (FA / FC aparato). */
export const TEMPLATE_SQI_HIGH = 0.66;
/**
 * Fracción máxima de huecos (NaN) en una ventana SQI. Un 0 estricto descartaba
 * tramos buenos: el ADC se pega al riel unos ms al apretar y eso no es lead-off.
 */
const WINDOW_MAX_GAP_FRAC = 0.05;
/** Segundos recientes que mira el aviso de contacto en vivo. */
const LIVE_ASSESS_SEC = 12;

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
  /** SQI mínimo para cruzar FC del aparato o sospechar FA. */
  minSqiForDeviceCross: TEMPLATE_SQI_HIGH,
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
 * Factibilidad de ritmo (Orphanidou 2015, adaptada a electrodo seco):
 * FC 40–180 por mediana de RR, sin huecos > 3 s, RR máx/mín < 2.8 tras
 * quitar outliers (±40 %). El 2.2 original fallaba con dobles detecciones
 * típicas del MD100C aunque el paciente estuviera quieto.
 */
function rhythmIsFeasible(
  peaks: number[],
  sampleRateHz: number,
  _durationSec: number,
): boolean {
  if (peaks.length < 3) return false;
  const raw = rrFromPeaks(peaks, sampleRateHz);
  if (raw.some((rr) => rr > 3)) return false;
  const rr = rrForHeartRate(raw);
  if (rr.length < 2) return false;
  const med = median(rr);
  if (!(med > 0.28 && med < 1.6)) return false;
  const bpm = 60 / med;
  if (bpm < 40 || bpm > 180) return false;
  const minRr = Math.min(...rr);
  const maxRr = Math.max(...rr);
  return maxRr / minRr < 2.8;
}

/**
 * Los picos R reales destacan sobre el RMS del tramo; el «movimiento» filtrado
 * tiene picos ~RMS (ratio &lt; 1). Capturas MD100C quietas ~1.3–1.5; demo ~5.
 */
function peaksStandOutFromNoise(
  clean: number[],
  peaks: number[],
  minRatio = 1.25,
): boolean {
  if (peaks.length < 3) return false;
  const amps = peaks
    .map((p) => (Number.isFinite(clean[p]) ? Math.abs(clean[p]!) : NaN))
    .filter((a) => Number.isFinite(a) && a > 0);
  if (amps.length < 3) return false;
  const finite = clean.filter((v) => Number.isFinite(v));
  if (finite.length < 8) return false;
  const m = mean(finite);
  let acc = 0;
  for (const v of finite) acc += (v - m) ** 2;
  const rms = Math.sqrt(acc / finite.length);
  if (!(rms > 1)) return false;
  return median(amps) / rms >= minRatio;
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
    const seg = clean.slice(start, end);
    const feasible =
      gapFrac <= WINDOW_MAX_GAP_FRAC &&
      rhythmIsFeasible(inWin, fs, win / fs) &&
      peaksStandOutFromNoise(
        seg,
        inWin.map((p) => p - start),
      );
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
  // Buena = varios segundos confiables (antes pedía 20 s y casi nunca se
  // alcanzaba en lead de dedos aunque el paciente estuviera quieto).
  return reliableSec >= Math.min(8, durationSec / 3) && reliableSec > 0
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

  // FC solo con tramos aceptables (si no, el ruido inventa taquicardias).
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

/**
 * Feedback de contacto en vivo. No usa analyzeEcgWave «fair» como sinónimo de
 * movimiento: en electrodo seco eso era casi siempre false positive.
 * Criterio: hay QRS a ritmo plausible y la mayoría de muestras son válidas.
 */
export function assessLiveEcgContact(
  samples: number[] | undefined | null,
  options: AnalyzeEcgWaveOptions = {},
): { quality: EcgWaveQuality; message: string; peakCount: number } {
  const fs = options.sampleRateHz ?? DEFAULT_SAMPLE_RATE_HZ;
  // Solo lo reciente: el aviso debe reaccionar a lo que el paciente hace
  // ahora, no a un movimiento de hace 20 s.
  const pts = (samples ?? []).slice(-Math.round(fs * LIVE_ASSESS_SEC));
  if (pts.length < fs * 0.5) {
    return {
      quality: "poor",
      peakCount: 0,
      message: "Esperando señal… mantenga los dedos en las placas",
    };
  }
  // Último medio segundo saturado = dedos fuera ahora mismo.
  const tail = pts.slice(-Math.round(fs * 0.5));
  if (tail.every((v) => !Number.isFinite(v))) {
    return {
      quality: "poor",
      peakCount: 0,
      message: "Sin contacto — ponga los dedos en las placas (sin apretar)",
    };
  }
  // Huecos recientes: apretar de más pega el ADC al riel (manual: DO NOT press firmly).
  const recentGap =
    tail.filter((v) => !Number.isFinite(v)).length / tail.length;
  if (recentGap > 0.55) {
    return {
      quality: "poor",
      peakCount: 0,
      message:
        "Demasiada presión — afloje un poco; contacto suave y manos apoyadas",
    };
  }

  const cleaned = options.alreadyPreprocessed
    ? pts
    : cleanEcgSignal(pts, {
        sampleRateHz: fs,
        format: options.format,
      });
  const peaks = detectQrs(cleaned, fs);
  const finiteFrac =
    cleaned.filter((v) => Number.isFinite(v)).length /
    Math.max(1, cleaned.length);
  const durSec = cleaned.length / fs;
  const bpm = durSec > 0 ? (peaks.length / durSec) * 60 : 0;
  const sqi = beatTemplateSqi(cleaned, peaks, fs);
  const rr = rrForHeartRate(rrFromPeaks(peaks, fs));
  const medRr = rr.length >= 2 ? median(rr) : NaN;
  const estHr =
    Number.isFinite(medRr) && medRr > 0.28 && medRr < 2
      ? Math.round(60 / medRr)
      : null;
  const hrTip = estHr != null ? ` · FC est. ~${estHr} lpm` : "";

  const rrCv =
    rr.length >= 3 && Number.isFinite(medRr) && medRr > 0
      ? Math.sqrt(
          rr.reduce((a, x) => a + (x - medRr) ** 2, 0) / rr.length,
        ) / medRr
      : Number.POSITIVE_INFINITY;

  const standOut = peaksStandOutFromNoise(cleaned, peaks, 1.2);

  // Buena en vivo: contacto + SQI seco + RR estable + picos tipo QRS (no noise).
  if (
    finiteFrac >= 0.65 &&
    peaks.length >= 3 &&
    bpm >= 40 &&
    bpm <= 150 &&
    standOut &&
    sqi != null &&
    sqi >= 0.38 &&
    rr.length >= 3 &&
    rrCv < 0.32
  ) {
    return {
      quality: "good",
      peakCount: peaks.length,
      message: `Buena señal — siga así hasta terminar${hrTip}`,
    };
  }
  if (
    finiteFrac >= 0.65 &&
    peaks.length >= 3 &&
    bpm >= 40 &&
    bpm <= 160 &&
    (standOut || (sqi != null && sqi >= 0.35))
  ) {
    return {
      quality: "fair",
      peakCount: peaks.length,
      message: `Señal inestable — menos presión, no hable, manos quietas${hrTip}`,
    };
  }

  if (finiteFrac < 0.55 || peaks.length < 2) {
    return {
      quality: "poor",
      peakCount: peaks.length,
      message:
        "Poco contacto — dedos en las placas sin apretar; manos apoyadas",
    };
  }
  return {
    quality: "fair",
    peakCount: peaks.length,
    message: `Aún estabilizando — mantenga el contacto suave y quieto${hrTip}`,
  };
}
