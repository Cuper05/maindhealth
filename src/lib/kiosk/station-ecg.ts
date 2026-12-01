/**
 * Lectura del MD100C_P (BLE) desde 127.0.0.1:3928.
 * Onda ChoiceMMed: 0x01 + 5×[LO,HI,FLAG] → uint16. FC = oxímetro.
 */

import {
  preprocessEcgWave,
  stripProtocolConstant,
} from "./ecg-preprocess";

export { stripProtocolConstant, preprocessEcgWave };

const BRIDGE_URL = "http://127.0.0.1:3928";

export type StationEcgSample = {
  rhythm: string;
  wavePoints?: number;
  wave?: number[];
  source?: string;
  sampleRateHz?: number;
};

export type StationEcgProgress = {
  message?: string;
  wave?: number[];
  phase?: string;
  sampleRateHz?: number;
};

export async function confirmStationEcgDone() {
  try {
    await fetch(`${BRIDGE_URL}/continue`, { method: "POST" });
  } catch {
    /* el POST /read sigue esperando */
  }
}

export async function readStationEcg(
  onProgress?: (progress: StationEcgProgress) => void,
): Promise<StationEcgSample> {
  onProgress?.({
    message:
      "Encienda el MD100C_P y ponga los dedos. Captura ~1.5 min en curso.",
    wave: [],
  });

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 240000);
  const poll = setInterval(() => {
    void (async () => {
      try {
        const res = await fetch(`${BRIDGE_URL}/progress`, { cache: "no-store" });
        const data = (await res.json()) as {
          message?: string;
          wave?: number[];
          phase?: string;
          sampleRateHz?: number;
        };
        const raw = Array.isArray(data.wave) ? data.wave.map((n) => Number(n)) : [];
        const rate =
          typeof data.sampleRateHz === "number" &&
          Number.isFinite(data.sampleRateHz) &&
          data.sampleRateHz > 20 &&
          data.sampleRateHz < 200
            ? data.sampleRateHz
            : undefined;
        onProgress?.({
          message: data.message,
          wave: prepareWaveForDisplay(raw, 12000, rate),
          phase: data.phase,
          sampleRateHz: rate,
        });
      } catch {
        /* ignore */
      }
    })();
  }, 160);

  try {
    const res = await fetch(`${BRIDGE_URL}/read`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: ctrl.signal,
    });
    const data = (await res.json()) as {
      ok?: boolean;
      rhythm?: string;
      wavePoints?: number;
      wave?: number[];
      source?: string;
      error?: string;
      sampleRateHz?: number;
    };
    if (!res.ok || !data.ok) {
      throw new Error(
        data.error ||
          "Sin lectura del MD100C_P. Mantenga el dedo ~1.5 min y toque Ya terminó.",
      );
    }
    const rhythm =
      typeof data.rhythm === "string" && data.rhythm.trim()
        ? data.rhythm.trim()
        : "Trazado ECG registrado (MD100C_P)";
    const raw = Array.isArray(data.wave) ? data.wave.map((n) => Number(n)) : [];
    const rate =
      typeof data.sampleRateHz === "number" &&
      Number.isFinite(data.sampleRateHz) &&
      data.sampleRateHz > 20 &&
      data.sampleRateHz < 200
        ? data.sampleRateHz
        : undefined;
    const wave = prepareWaveForDisplay(raw, 12000, rate);
    onProgress?.({ message: rhythm, wave, sampleRateHz: rate });
    return {
      rhythm,
      wavePoints: data.wavePoints ?? raw.length,
      wave,
      source: data.source ?? "md100c_p",
      sampleRateHz: rate,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const name = err instanceof Error ? err.name : "";
    if (name === "AbortError" || /aborted/i.test(msg)) {
      throw new Error(
        "El MD100C_P tardó demasiado. Enciéndalo, coloque el dedo y toque Ya terminó.",
      );
    }
    if (/Failed to fetch|NetworkError/i.test(msg)) {
      throw new Error(
        "No se pudo contactar 127.0.0.1:3928. Instale Python+bleak (ecg-bridge) y reinicie station-bridges. Si Edge pide red local, elija Permitir.",
      );
    }
    throw err instanceof Error ? err : new Error(msg);
  } finally {
    clearInterval(poll);
    clearTimeout(timer);
  }
}

/**
 * Tubería de display/cribado: strip ~34 + IIR clínico (señal real limpia).
 * maxPoints ~12000 cubre ~1.5 min @ ~125 Hz (decode MD100C_P correcto).
 */
export function prepareWaveForDisplay(
  raw: number[],
  maxPoints = 12000,
  sampleRateHz?: number,
): number[] {
  const pts = preprocessEcgWave(raw, { sampleRateHz });
  if (pts.length === 0) return [];
  return pts.length > maxPoints ? pts.slice(-maxPoints) : pts;
}

/**
 * Morfología PQRST educativa tipo “ritmo sinusal normal” (papel ECG).
 * Offsets en segundos absolutos (no fracciones raras) para que P/QRS/T
 * se lean bien a 80–120 Hz de display.
 */
const SINUS_LOBES = [
  { t: -0.16, sigma: 0.025, a: 0.18 }, // P
  { t: -0.04, sigma: 0.012, a: -0.2 }, // Q
  { t: 0, sigma: 0.012, a: 1 }, // R
  { t: 0.03, sigma: 0.012, a: -0.28 }, // S
  { t: 0.2, sigma: 0.05, a: 0.35 }, // T
] as const;

const SINUS_R_HEIGHT = 260;
/** Fs fija de la tira paciente: morfología estable (no la fs BLE ruidosa). */
export const PATIENT_SINUS_DISPLAY_HZ = 100;

function gaussianLobe(
  tSec: number,
  center: number,
  sigma: number,
  amp: number,
): number {
  if (!(sigma > 0) || !Number.isFinite(amp)) return 0;
  const d = tSec - center;
  return amp * Math.exp(-(d * d) / (2 * sigma * sigma));
}

/** fs usable para cribado / picos reales. */
export function sanitizeEcgSampleRateHz(
  reported: number | undefined,
  fallback = 60,
): number {
  if (
    typeof reported === "number" &&
    Number.isFinite(reported) &&
    reported >= 25 &&
    reported <= 160
  ) {
    return reported;
  }
  return fallback;
}

export function clampDisplayBpm(bpm: number | undefined | null): number {
  const n = typeof bpm === "number" ? bpm : Number(bpm);
  if (!Number.isFinite(n)) return 72;
  return Math.min(140, Math.max(40, Math.round(n)));
}

/** Un latido PQRST centrado en tR. */
export function ecgsynBeatDelta(
  t: number,
  tR: number,
  rrSec: number,
  ampScale: number,
  _sampleRateHz = PATIENT_SINUS_DISPLAY_HZ,
): number {
  const rr = Math.min(1.5, Math.max(0.45, rrSec));
  // Ensancha un poco P/T si el RR es largo (bradicardia).
  const widthScale = Math.sqrt(rr / 0.83);
  let dy = 0;
  for (const lobe of SINUS_LOBES) {
    const tI = tR + lobe.t * widthScale;
    const sigma = Math.max(0.008, lobe.sigma * widthScale);
    dy += gaussianLobe(t, tI, sigma, lobe.a * SINUS_R_HEIGHT * ampScale);
  }
  return dy;
}

/**
 * Ritmo sinusal P–QRS–T regular a `bpm`. Solo visualización / demo.
 * La cantidad de complejos en N segundos = bpm * N / 60 (cuadra con la FC).
 */
export function buildSinusRhythmWave(
  points = 480,
  bpm = 72,
  sampleRate = PATIENT_SINUS_DISPLAY_HZ,
): number[] {
  const fs = Math.max(40, Math.min(200, sampleRate || PATIENT_SINUS_DISPLAY_HZ));
  const hr = clampDisplayBpm(bpm);
  const samplesPerBeat = Math.max(24, Math.round((60 / hr) * fs));
  const rr = samplesPerBeat / fs;
  const tR = Math.min(0.28, rr * 0.32);

  const out: number[] = [];
  for (let i = 0; i < points; i++) {
    const t = (i % samplesPerBeat) / fs;
    out.push(Math.round(512 + ecgsynBeatDelta(t, tR, rr, 1, fs)));
  }
  return out;
}

export type DisplayPeak = { index: number; amp: number };

function medianOf(xs: number[]): number {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

/** Picos R reales del trazado (índice + amplitud centrada; polaridad auto). */
export function findRealRPeaks(
  samples: number[],
  sampleRate = 60,
): { peaks: DisplayPeak[]; baseline: number } {
  const pts = samples.filter((n) => Number.isFinite(n));
  if (pts.length < Math.max(40, sampleRate * 0.6)) {
    return { peaks: [], baseline: pts.length ? pts[0]! : 512 };
  }

  const baseline = pts.reduce((a, b) => a + b, 0) / pts.length;
  let centered = pts.map((v) => v - baseline);
  let posMax = 0;
  let negMax = 0;
  for (const v of centered) {
    if (v > posMax) posMax = v;
    if (-v > negMax) negMax = -v;
  }
  if (negMax > posMax * 1.15) {
    centered = centered.map((v) => -v);
  }

  const positives = centered.filter((v) => v > 0);
  if (positives.length < 8) return { peaks: [], baseline };

  const sorted = [...positives].sort((a, b) => a - b);
  // Umbral más estricto: menos picos falsos del lead de dedos.
  const thr = sorted[Math.floor(sorted.length * 0.85)]! * 0.55;
  const minDist = Math.max(8, Math.round(sampleRate * 0.32));

  const candidates: DisplayPeak[] = [];
  for (let i = 2; i < centered.length - 2; i++) {
    const v = centered[i]!;
    if (v < thr) continue;
    if (
      v >= centered[i - 1]! &&
      v >= centered[i + 1]! &&
      v >= centered[i - 2]! &&
      v >= centered[i + 2]!
    ) {
      candidates.push({ index: i, amp: v });
    }
  }
  candidates.sort((a, b) => b.amp - a.amp);
  const chosen: DisplayPeak[] = [];
  for (const c of candidates) {
    if (chosen.every((p) => Math.abs(p.index - c.index) >= minDist)) {
      chosen.push(c);
    }
  }
  chosen.sort((a, b) => a.index - b.index);
  return { peaks: refinePeaksByMedianRr(chosen, sampleRate), baseline };
}

/** Quita picos demasiado juntos / RR absurdos respecto a la mediana. */
function refinePeaksByMedianRr(
  peaks: DisplayPeak[],
  sampleRate: number,
): DisplayPeak[] {
  if (peaks.length < 4) return peaks;
  const rrs: number[] = [];
  for (let i = 1; i < peaks.length; i++) {
    rrs.push((peaks[i]!.index - peaks[i - 1]!.index) / sampleRate);
  }
  const med = medianOf(rrs.filter((x) => x > 0.28 && x < 2.0));
  if (!(med > 0.35 && med < 1.6)) return peaks;

  const out: DisplayPeak[] = [peaks[0]!];
  for (let i = 1; i < peaks.length; i++) {
    const rr = (peaks[i]!.index - out[out.length - 1]!.index) / sampleRate;
    if (rr < med * 0.55) continue; // pico falso pegado
    out.push(peaks[i]!);
  }
  return out;
}

function hrFromPeaks(
  peaks: DisplayPeak[],
  sampleRate: number,
): number | null {
  if (peaks.length < 3) return null;
  const rrs: number[] = [];
  for (let i = 1; i < peaks.length; i++) {
    const rr = (peaks[i]!.index - peaks[i - 1]!.index) / sampleRate;
    if (rr > 0.28 && rr < 2.0) rrs.push(rr);
  }
  if (rrs.length < 2) return null;
  const med = medianOf(rrs);
  if (!(med > 0.28 && med < 2.0)) return null;
  return Math.round(60 / med);
}

/** Estimación rápida de FC por picos reales. */
export function estimateHrForDisplay(
  samples: number[],
  sampleRate = 60,
): number | null {
  const { peaks } = findRealRPeaks(samples, sampleRate);
  return hrFromPeaks(peaks, sampleRate);
}

function paintEcgsynBeatAt(
  out: number[],
  sampleRate: number,
  tR: number,
  rrSec: number,
  ampScale: number,
) {
  const n = out.length;
  const i0 = Math.max(0, Math.floor((tR - 0.4 * rrSec) * sampleRate));
  const i1 = Math.min(n - 1, Math.ceil((tR + 0.6 * rrSec) * sampleRate));
  for (let i = i0; i <= i1; i++) {
    const t = i / sampleRate;
    out[i] =
      (out[i] ?? 0) + ecgsynBeatDelta(t, tR, rrSec, ampScale, sampleRate);
  }
}

/**
 * Tira paciente regular (fallback / demo) a una FC dada.
 */
export function buildPatientSinusStrip(opts?: {
  bpm?: number | null;
  seconds?: number;
  sampleRateHz?: number;
}): number[] {
  const fs = opts?.sampleRateHz ?? PATIENT_SINUS_DISPLAY_HZ;
  const seconds = opts?.seconds ?? 9;
  const bpm = clampDisplayBpm(opts?.bpm);
  const points = Math.max(120, Math.round(fs * seconds));
  return buildSinusRhythmWave(points, bpm, fs);
}

/**
 * Barrido vivo regular (fallback si aún no hay R detectables).
 */
export function buildPatientSinusLive(opts: {
  bpm?: number | null;
  elapsedSec: number;
  windowSec?: number;
  sampleRateHz?: number;
}): number[] {
  const fs = opts.sampleRateHz ?? PATIENT_SINUS_DISPLAY_HZ;
  const windowSec = Math.max(2, opts.windowSec ?? 3);
  const bpm = clampDisplayBpm(opts.bpm);
  const rr = 60 / bpm;
  const n = Math.max(60, Math.round(fs * windowSec));
  const tEnd = Math.max(windowSec, opts.elapsedSec);
  const t0 = tEnd - windowSec;
  const tR = Math.min(0.28, rr * 0.32);
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const tBeat = (t0 + i / fs) % rr;
    out.push(Math.round(512 + ecgsynBeatDelta(tBeat, tR, rr, 1, fs)));
  }
  return out;
}

export type MeasuredSinusOpts = {
  sampleRateHz?: number;
  fallbackBpm?: number | null;
  /** Ventana al final del trazado (vivo / tira corta). */
  windowSec?: number;
  displayHz?: number;
};

/**
 * Vista paciente: morfología PQRST limpia anclada a los R reales del sensor.
 * - Timing / irregularidad = medición real.
 * - Forma de onda = sinusal educativa (no el ruido del lead de dedos).
 * Si hay pocos R, cae a ritmo regular con la FC medida/oxímetro.
 */
export function buildMeasuredSinusWave(
  raw: number[],
  opts: MeasuredSinusOpts = {},
): number[] {
  const sensorFs = sanitizeEcgSampleRateHz(opts.sampleRateHz, 125);
  const displayFs = opts.displayHz ?? PATIENT_SINUS_DISPLAY_HZ;
  const finite = raw.filter((n) => Number.isFinite(n));
  if (!finite.length) return [];

  let pts = stripProtocolConstant(finite);
  const windowSec = opts.windowSec;
  if (windowSec && windowSec > 0 && pts.length > sensorFs * windowSec) {
    pts = pts.slice(-Math.round(sensorFs * windowSec));
  }

  const { peaks } = findRealRPeaks(pts, sensorFs);
  const measuredHr = hrFromPeaks(peaks, sensorFs);
  const bpm = clampDisplayBpm(opts.fallbackBpm ?? measuredHr ?? 72);

  const durationSec = pts.length / Math.max(1, sensorFs);
  const outSec = Math.max(2, windowSec ?? Math.min(9, Math.max(4, durationSec)));
  const nOut = Math.max(120, Math.round(displayFs * outSec));

  if (peaks.length < 2) {
    const elapsed = finite.length / Math.max(1, sensorFs);
    return buildPatientSinusLive({
      bpm,
      elapsedSec: elapsed,
      windowSec: outSec,
      sampleRateHz: displayFs,
    });
  }

  const base = 512;
  const out = Array.from({ length: nOut }, () => base);
  const rrs: number[] = [];
  for (let i = 1; i < peaks.length; i++) {
    rrs.push((peaks[i]!.index - peaks[i - 1]!.index) / sensorFs);
  }
  const medRr = rrs.length ? medianOf(rrs) : 60 / bpm;

  for (let i = 0; i < peaks.length; i++) {
    const peak = peaks[i]!;
    const tR = peak.index / sensorFs;
    const rr =
      i === 0 ? medRr : Math.min(1.5, Math.max(0.45, rrs[i - 1]!));
    paintEcgsynBeatAt(out, displayFs, tR, rr, 1);
  }
  return out.map((v) => Math.round(v));
}

/**
 * Compat: tira educativa. Prefiere R reales; si no, FC de respaldo.
 */
export function buildDisplaySinusFromSamples(
  raw: number[],
  opts?: { sampleRateHz?: number; fallbackBpm?: number | null },
): number[] {
  return buildMeasuredSinusWave(raw, {
    sampleRateHz: opts?.sampleRateHz,
    fallbackBpm: opts?.fallbackBpm,
    windowSec: 9,
  });
}

/** Alias demo / simulación kiosko. */
export function buildSyntheticEcgWave(points = 480, bpm = 72): number[] {
  return buildSinusRhythmWave(points, bpm, PATIENT_SINUS_DISPLAY_HZ);
}
