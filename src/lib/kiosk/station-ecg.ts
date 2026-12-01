/**
 * Lectura del MD100C_P (BLE) desde 127.0.0.1:3928.
 * El bridge entrega la onda cruda (ADC 12 bits, 250 Hz). Se limpia para el
 * cribado; la gráfica del paciente se arma con los latidos/RR detectados en
 * esa medición (promedio de latidos reales o P–QRS–T anclado a los R medidos).
 * FC oficial = oxímetro.
 */

import {
  MD100C_SAMPLE_RATE_HZ,
  cleanEcgSignal,
  type EcgWaveFormat,
} from "./ecg-preprocess";
import {
  beatTemplateSqi,
  detectQrs,
  selectBestEcgWindow,
} from "./ecg-wave-screen";

const BRIDGE_URL = "http://127.0.0.1:3928";

export type StationEcgSample = {
  rhythm: string;
  wavePoints?: number;
  /** Trazo limpio completo (NaN = tramo sin contacto). */
  wave?: number[];
  source?: string;
  sampleRateHz: number;
};

export type StationEcgProgress = {
  message?: string;
  /** Trazo limpio de los últimos segundos (NaN = sin contacto). */
  wave?: number[];
  phase?: string;
  sampleRateHz?: number;
};

type BridgeWavePayload = {
  wave?: unknown;
  sampleRateHz?: unknown;
  waveFormat?: unknown;
};

/** Onda cruda del bridge → trazo limpio + tasa de muestreo. */
function cleanBridgeWave(data: BridgeWavePayload): {
  wave: number[];
  sampleRateHz: number;
} {
  const raw = Array.isArray(data.wave) ? data.wave.map((n) => Number(n)) : [];
  const reported = data.sampleRateHz;
  const sampleRateHz =
    typeof reported === "number" &&
    Number.isFinite(reported) &&
    reported >= 20 &&
    reported <= 2000
      ? reported
      : MD100C_SAMPLE_RATE_HZ;
  const format: EcgWaveFormat =
    data.waveFormat === "adc12" ? "adc12" : "unknown";
  return { wave: cleanEcgSignal(raw, { sampleRateHz, format }), sampleRateHz };
}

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
        const data = (await res.json()) as BridgeWavePayload & {
          message?: string;
          phase?: string;
        };
        const { wave, sampleRateHz } = cleanBridgeWave(data);
        onProgress?.({
          message: data.message,
          wave,
          phase: data.phase,
          sampleRateHz,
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
    const data = (await res.json()) as BridgeWavePayload & {
      ok?: boolean;
      rhythm?: string;
      wavePoints?: number;
      source?: string;
      error?: string;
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
    const { wave, sampleRateHz } = cleanBridgeWave(data);
    onProgress?.({ message: rhythm, wave, sampleRateHz });
    return {
      rhythm,
      wavePoints: data.wavePoints ?? wave.length,
      wave,
      source: data.source ?? "md100c_p",
      sampleRateHz,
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

/** Segundos que muestra la gráfica mientras se mide. */
export const ECG_LIVE_SECONDS = 4;
/** Duración de la tira final (como una tira de ritmo de 10 s). */
export const ECG_STRIP_SECONDS = 10;

/** Tasa de la onda del botón «Simular lectura (modo demo)». */
export const DEMO_ECG_SAMPLE_RATE_HZ = MD100C_SAMPLE_RATE_HZ;

/** Lóbulos P–QRS–T (gaussianas, ratios tipo ECGSYN) en segundos relativos al R. */
const PQRST_LOBES = [
  { t: -0.16, sigma: 0.025, a: 0.18 },
  { t: -0.04, sigma: 0.012, a: -0.2 },
  { t: 0, sigma: 0.012, a: 1 },
  { t: 0.03, sigma: 0.012, a: -0.28 },
  { t: 0.2, sigma: 0.05, a: 0.35 },
] as const;

function clampBpm(bpm: number): number {
  return Math.min(140, Math.max(40, bpm));
}

function medianOf(xs: number[]): number {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
}

function pqrstSample(tRelSec: number, amp: number): number {
  let y = 0;
  for (const l of PQRST_LOBES) {
    const u = tRelSec - l.t;
    y += l.a * amp * Math.exp(-(u * u) / (2 * l.sigma * l.sigma));
  }
  return y;
}

function paintBeat(
  out: number[],
  rIndex: number,
  amp: number,
  sampleRateHz: number,
  beat?: number[],
  rInBeat?: number,
): void {
  if (beat && rInBeat != null) {
    const from = rIndex - rInBeat;
    for (let k = 0; k < beat.length; k++) {
      const i = from + k;
      if (i < 0 || i >= out.length) continue;
      const v = beat[k]!;
      // Superpone sin borrar un latido vecino más grande en el solape.
      if (!Number.isFinite(out[i]) || Math.abs(v) >= Math.abs(out[i]!)) {
        out[i] = v;
      }
    }
    return;
  }
  const before = Math.round(0.22 * sampleRateHz);
  const after = Math.round(0.45 * sampleRateHz);
  for (let k = -before; k <= after; k++) {
    const i = rIndex + k;
    if (i < 0 || i >= out.length) continue;
    const v = pqrstSample(k / sampleRateHz, amp);
    if (Math.abs(v) >= Math.abs(out[i]!)) out[i] = v;
  }
}

/**
 * Promedio (mediana) de latidos reales centrados en R. Solo si hay bastantes
 * y se parecen entre sí (SQI). Es la plantilla que usan los electrocardiógrafos
 * digitales (AHA: complex representativo), no un modelo inventado.
 */
function medianRealBeat(
  clean: number[],
  peaks: number[],
  sampleRateHz: number,
): { beat: number[]; rInBeat: number; amp: number } | null {
  if (peaks.length < 5) return null;
  const sqi = beatTemplateSqi(clean, peaks, sampleRateHz);
  if (sqi == null || sqi < 0.7) return null;

  const gaps: number[] = [];
  for (let i = 1; i < peaks.length; i++) {
    gaps.push((peaks[i]! - peaks[i - 1]!) / sampleRateHz);
  }
  const medRr = medianOf(gaps);
  if (!(medRr > 0.35 && medRr < 1.6)) return null;
  const before = Math.round(Math.min(0.28, medRr * 0.35) * sampleRateHz);
  const after = Math.round(Math.min(0.5, medRr * 0.55) * sampleRateHz);
  const len = before + after + 1;
  const beats: number[][] = [];
  const amps: number[] = [];
  for (const p of peaks) {
    if (p - before < 0 || p + after >= clean.length) continue;
    const seg = clean.slice(p - before, p + after + 1);
    if (seg.length !== len || !seg.every(Number.isFinite)) continue;
    const amp = seg[before]!;
    if (!Number.isFinite(amp) || Math.abs(amp) < 25) continue;
    // Normaliza por el R para promediar forma; luego reescalamos.
    beats.push(seg.map((v) => v / amp));
    amps.push(amp);
  }
  if (beats.length < 5) return null;
  const med = new Array<number>(len);
  for (let k = 0; k < len; k++) {
    const col = beats.map((b) => b[k]!);
    med[k] = medianOf(col);
  }
  const amp = medianOf(amps);
  return {
    beat: med.map((v) => v * amp),
    rInBeat: before,
    amp: Math.abs(amp),
  };
}

export type MeasuredRhythmMode = "ensemble" | "anchored" | "paced";

export type MeasuredRhythmWave = {
  samples: number[];
  mode: MeasuredRhythmMode;
  /** Latidos detectados en el tramo usado. */
  beatCount: number;
  /** FC usada para dibujar (de RR medidos o del respaldo). */
  displayBpm: number;
};

export type BuildMeasuredRhythmOptions = {
  sampleRateHz?: number;
  /** Segundos de tira a dibujar. */
  windowSec?: number;
  /** Si no hay RR confiables: oxímetro u otro respaldo. */
  fallbackBpm?: number;
};

/**
 * Onda de pantalla a partir de la medición:
 * 1) si hay ≥5 latidos parecidos (SQI) → promedio de esos latidos reales;
 * 2) si no, P–QRS–T a ritmo regular con la FC del RR mediano o del oxímetro.
 *
 * No se ancla a R individuales ruidosos (eso dibuja una onda irregular fea).
 * El cribado clínico sigue usando la señal limpia, no esta reconstrucción.
 */
export function buildMeasuredRhythmWave(
  clean: number[],
  options: BuildMeasuredRhythmOptions = {},
): MeasuredRhythmWave {
  const fs = options.sampleRateHz ?? MD100C_SAMPLE_RATE_HZ;
  const windowSec = options.windowSec ?? ECG_STRIP_SECONDS;
  const nOut = Math.max(1, Math.round(windowSec * fs));
  const fallbackBpm = clampBpm(options.fallbackBpm ?? 72);
  const empty: MeasuredRhythmWave = {
    samples: new Array(nOut).fill(0),
    mode: "paced",
    beatCount: 0,
    displayBpm: fallbackBpm,
  };
  if (!clean.length) return empty;

  const { start, end } = selectBestEcgWindow(clean, fs, windowSec);
  const seg = clean.slice(start, end);
  const peaksAbs = detectQrs(clean, fs).filter((p) => p >= start && p < end);
  const peaks = peaksAbs.map((p) => p - start);
  const beatCount = peaks.length;

  const rrSec: number[] = [];
  for (let i = 1; i < peaksAbs.length; i++) {
    rrSec.push((peaksAbs[i]! - peaksAbs[i - 1]!) / fs);
  }
  const medRr = medianOf(rrSec.filter((r) => r > 0.35 && r < 1.6));
  const displayBpm = Number.isFinite(medRr) && medRr > 0
    ? clampBpm(Math.round(60 / medRr))
    : fallbackBpm;

  const out = new Array<number>(nOut).fill(0);
  const real = medianRealBeat(seg, peaks, fs);

  const amps = peaks
    .map((p) => (Number.isFinite(seg[p]) ? Math.abs(seg[p]!) : NaN))
    .filter((a) => Number.isFinite(a) && a > 25);
  const amp =
    real?.amp ??
    (amps.length ? medianOf(amps) : 220);

  // Latidos “buenos”: RR vecinos cerca de la mediana (descarta detecciones
  // por movimiento que hacen una onda irregular fea).
  const goodPeaks: number[] = [];
  if (Number.isFinite(medRr) && medRr > 0 && peaks.length >= 3) {
    for (let i = 0; i < peaks.length; i++) {
      const prev = i > 0 ? (peaks[i]! - peaks[i - 1]!) / fs : medRr;
      const next =
        i + 1 < peaks.length ? (peaks[i + 1]! - peaks[i]!) / fs : medRr;
      const okPrev = Math.abs(prev - medRr) <= medRr * 0.2;
      const okNext = Math.abs(next - medRr) <= medRr * 0.2;
      if (okPrev || okNext) goodPeaks.push(peaks[i]!);
    }
  }

  const pace = (rr: number) => {
    const rs: number[] = [];
    for (let t = rr * 0.35; t < windowSec - 0.1; t += rr) {
      rs.push(Math.round(t * fs));
    }
    return rs;
  };

  // Plantilla real solo si los latidos se parecen (SQI). Si no, ritmo regular
  // a la FC medida: anclar a R ruidosos dibuja una onda irregular fea.
  if (real && (goodPeaks.length >= 3 || peaks.length >= 5)) {
    const rInOut = (goodPeaks.length >= 3 ? goodPeaks : peaks).filter(
      (p) => p >= 0 && p < nOut,
    );
    if (rInOut.length >= 3) {
      for (const r of rInOut) {
        paintBeat(out, r, amp, fs, real.beat, real.rInBeat);
      }
      return {
        samples: out.map((v) => Math.round(v)),
        mode: "ensemble",
        beatCount,
        displayBpm,
      };
    }
  }

  const rr = Number.isFinite(medRr) && medRr > 0 ? medRr : 60 / displayBpm;
  for (const r of pace(rr)) paintBeat(out, r, amp, fs);
  return {
    samples: out.map((v) => Math.round(v)),
    mode: "paced",
    beatCount,
    displayBpm: clampBpm(Math.round(60 / rr)),
  };
}

/**
 * Barrido en vivo: misma reconstrucción sobre los últimos segundos de la
 * señal limpia (se actualiza con cada R nuevo).
 */
export function buildLiveMeasuredRhythmWave(
  clean: number[],
  options: BuildMeasuredRhythmOptions & { liveSec?: number } = {},
): MeasuredRhythmWave {
  const fs = options.sampleRateHz ?? MD100C_SAMPLE_RATE_HZ;
  const liveSec = options.liveSec ?? ECG_LIVE_SECONDS;
  const need = Math.round(Math.max(liveSec + 2, 8) * fs);
  const recent = clean.length > need ? clean.slice(-need) : clean;
  return buildMeasuredRhythmWave(recent, {
    ...options,
    sampleRateHz: fs,
    windowSec: liveSec,
  });
}

/**
 * Onda de DEMOSTRACIÓN (P–QRS–T a ritmo fijo). Solo el botón
 * «Simular lectura (modo demo)»; en pantalla va rotulada como simulada.
 */
export function buildDemoEcgWave(seconds = 30, bpm = 72): number[] {
  const fs = DEMO_ECG_SAMPLE_RATE_HZ;
  const rr = 60 / clampBpm(bpm);
  const n = Math.round(seconds * fs);
  const out = new Array<number>(n).fill(0);
  for (let t = rr * 0.35; t < seconds - 0.1; t += rr) {
    paintBeat(out, Math.round(t * fs), 260, fs);
  }
  return out.map((v) => Math.round(v));
}
