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
 * Morfología PQRST educativa (ratios ECGSYN / McSharry, PhysioNet).
 * Ver docs/ecg-monitor-wave-generation.md.
 *
 * Importante: a ~60 Hz del MD100C_P los bi “puros” de ecgsyn.m dan σ ≪ 1
 * muestra → picos de 1 px y trazo “culero”. Aquí usamos offsets/anchos en
 * segundos dimensionados para verse bien a 40–100 Hz (QRS ~5–7 muestras).
 */
const ECGSYN_LOBES = [
  // tFrac del RR respecto a R | σ base (s) | amp relativa a R
  { tFrac: -0.22, sigma: 0.032, a: 0.16 }, // P
  { tFrac: -0.055, sigma: 0.014, a: -0.22 }, // Q
  { tFrac: 0, sigma: 0.016, a: 1 }, // R
  { tFrac: 0.05, sigma: 0.015, a: -0.32 }, // S
  { tFrac: 0.28, sigma: 0.055, a: 0.3 }, // T
] as const;

/** Altura R en unidades de display (~papel). */
const ECGSYN_R_HEIGHT = 220;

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

/** fs usable para morfología / picos (el bridge a veces reporta basura <20 Hz). */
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

/** Un latido PQRST centrado en tR; rrSec escala timing. */
export function ecgsynBeatDelta(
  t: number,
  tR: number,
  rrSec: number,
  ampScale: number,
  sampleRateHz = 60,
): number {
  const rr = Math.min(1.6, Math.max(0.45, rrSec));
  const rrScale = rr / 0.83;
  // σ mínima ≈ 1.25 muestras para que el QRS no sea un spike de 1 px.
  const minSigma = 1.25 / Math.max(30, sampleRateHz);
  let dy = 0;
  for (const lobe of ECGSYN_LOBES) {
    const tI = tR + lobe.tFrac * rr;
    const sigma = Math.max(minSigma, lobe.sigma * Math.sqrt(rrScale));
    dy += gaussianLobe(
      t,
      tI,
      sigma,
      lobe.a * ECGSYN_R_HEIGHT * ampScale,
    );
  }
  return dy;
}

/**
 * Ritmo sinusal P–QRS–T (ECGSYN/gaussiano). Solo visualización / demo.
 */
export function buildSinusRhythmWave(
  points = 480,
  bpm = 72,
  sampleRate = 60,
): number[] {
  const fs = sanitizeEcgSampleRateHz(sampleRate, 60);
  const hr = Math.min(140, Math.max(40, Math.round(bpm)));
  const samplesPerBeat = Math.max(20, Math.round((60 / hr) * fs));
  const rr = samplesPerBeat / fs;
  const tR = Math.min(0.32, rr * 0.34);

  const out: number[] = [];
  for (let i = 0; i < points; i++) {
    const t = (i % samplesPerBeat) / fs;
    out.push(Math.round(512 + ecgsynBeatDelta(t, tR, rr, 1, fs)));
  }
  return out;
}

export type DisplayPeak = { index: number; amp: number };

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
  const thr = sorted[Math.floor(sorted.length * 0.8)]! * 0.45;
  const minDist = Math.max(8, Math.round(sampleRate * 0.3));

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
  return { peaks: chosen, baseline };
}

/** Estimación rápida de FC por picos reales. */
export function estimateHrForDisplay(
  samples: number[],
  sampleRate = 60,
): number | null {
  const { peaks } = findRealRPeaks(samples, sampleRate);
  if (peaks.length < 3) return null;
  const rrs: number[] = [];
  for (let i = 1; i < peaks.length; i++) {
    rrs.push((peaks[i]!.index - peaks[i - 1]!.index) / sampleRate);
  }
  rrs.sort((a, b) => a - b);
  const med = rrs[Math.floor(rrs.length / 2)]!;
  if (!(med > 0.28 && med < 2.0)) return null;
  return Math.round(60 / med);
}

/** Pinta un latido ECGSYN en `out` alrededor de tR. */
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
    out[i] = (out[i] ?? 0) + ecgsynBeatDelta(t, tR, rrSec, ampScale, sampleRate);
  }
}

/**
 * Vista paciente educativa (docs/ecg-monitor-wave-generation.md):
 * morfología ECGSYN anclada a R reales (RR e irregularidad reales).
 * El cribado clínico sigue usando la onda real filtrada.
 */
export function buildDisplaySinusFromSamples(
  raw: number[],
  opts?: { sampleRateHz?: number; fallbackBpm?: number },
): number[] {
  const sampleRate = sanitizeEcgSampleRateHz(opts?.sampleRateHz, 60);
  const finite = raw.filter((n) => Number.isFinite(n));
  if (finite.length === 0) return [];

  // Acepta crudo (strip ~34) o ya filtrado/AC del kiosko. No re-IIR aquí:
  // el filtrado clínico ya corre en prepareWaveForDisplay / analyzeEcgWave.
  const pts = stripProtocolConstant(finite);
  const { peaks, baseline } = findRealRPeaks(pts, sampleRate);
  const displayBase = Number.isFinite(baseline) ? baseline : 512;
  // Señal AC (media ~0) → anclar a 512 tipo papel ECG.
  const base = Math.abs(displayBase) < 80 ? 512 : displayBase;

  if (peaks.length >= 2) {
    const out = Array.from({ length: pts.length }, () => base);
    const medianAmp = (() => {
      const amps = peaks.map((p) => Math.abs(p.amp)).sort((a, b) => a - b);
      return amps[Math.floor(amps.length / 2)]! || 240;
    })();
    const rrs: number[] = [];
    for (let i = 1; i < peaks.length; i++) {
      rrs.push((peaks[i]!.index - peaks[i - 1]!.index) / sampleRate);
    }
    const medRr = rrs.length
      ? [...rrs].sort((a, b) => a - b)[Math.floor(rrs.length / 2)]!
      : 0.83;

    for (let i = 0; i < peaks.length; i++) {
      const peak = peaks[i]!;
      const rr =
        i === 0 ? medRr : Math.min(1.6, Math.max(0.45, rrs[i - 1]!));
      // Amplitud visual estable: no heredar ruido de picos basura del lead.
      const ampScale = Math.min(
        1.25,
        Math.max(0.75, Math.abs(peak.amp) / Math.max(medianAmp, 1)),
      );
      paintEcgsynBeatAt(
        out,
        sampleRate,
        peak.index / sampleRate,
        rr,
        ampScale,
      );
    }
    return out.map((v) => Math.round(v));
  }

  const bpm =
    estimateHrForDisplay(pts, sampleRate) ?? opts?.fallbackBpm ?? 72;
  const synth = buildSinusRhythmWave(pts.length, bpm, sampleRate);
  const synthMean =
    synth.reduce((a, b) => a + b, 0) / Math.max(1, synth.length);
  const shift = base - synthMean;
  return synth.map((v) => Math.round(v + shift));
}

/** Alias demo / simulación kiosko. */
export function buildSyntheticEcgWave(points = 480, bpm = 72): number[] {
  return buildSinusRhythmWave(points, bpm, 60);
}
