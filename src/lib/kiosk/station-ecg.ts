/**
 * Lectura del MD100C_P (BLE) desde 127.0.0.1:3928.
 * El bridge entrega la onda cruda (ADC 12 bits, ~250 Hz BLE). Se limpia en
 * modo monitor para el cribado. La gráfica de pantalla:
 *  1) si SQI bajo → estrecha a banda «cirugía» 1–20 Hz (Mindray/EDAN);
 *  2) complejo mediano AHA (ensemble) o P–QRS–T a RR medido (ECGSYN).
 * FC oficial = oxímetro.
 */

import {
  MD100C_SAMPLE_RATE_HZ,
  cleanEcgSignal,
  narrowToSurgeryBand,
  type EcgFilterMode,
  type EcgWaveFormat,
} from "./ecg-preprocess";
import {
  beatTemplateSqi,
  detectQrs,
  selectBestEcgWindow,
} from "./ecg-wave-screen";

/** Orphanidou: por debajo, la pantalla pasa a filtro cirugía. */
const DISPLAY_SURGERY_SQI = 0.66;

/** ensemble = latidos reales promediados; paced = ECGSYN al RR/FC medidos. */
export type MeasuredRhythmMode = "ensemble" | "paced";

const BRIDGE_URL = "http://127.0.0.1:3928";

export type StationEcgSample = {
  rhythm: string;
  wavePoints?: number;
  /** Trazo limpio completo (NaN = tramo sin contacto). */
  wave?: number[];
  source?: string;
  sampleRateHz: number;
  /** FC del byte de estado del aparato (referencia; no oficial). */
  deviceHr?: number | null;
};

export type StationEcgProgress = {
  message?: string;
  /** Trazo limpio de los últimos segundos (NaN = sin contacto). */
  wave?: number[];
  phase?: string;
  sampleRateHz?: number;
  leadOff?: boolean;
};

type BridgeWavePayload = {
  wave?: unknown;
  sampleRateHz?: unknown;
  waveFormat?: unknown;
  leadOff?: unknown;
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

/** Aborta la medición BLE en curso (si hay) para poder iniciar otra. */
export async function cancelStationEcg() {
  try {
    await fetch(`${BRIDGE_URL}/cancel`, { method: "POST" });
  } catch {
    /* bridge caído o sin lectura */
  }
}

export async function readStationEcg(
  onProgress?: (progress: StationEcgProgress) => void,
): Promise<StationEcgSample> {
  onProgress?.({
    message:
      "Encienda el MD100C_P. Dedos firmes sin apretar, brazos relajados ~1.5 min.",
    wave: [],
  });

  // Si quedó una /read colgada, cancelarla y continuar con esta.
  await cancelStationEcg();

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
          leadOff: data.leadOff === true,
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
      cancelled?: unknown;
      deviceHr?: unknown;
    };
    if (data.cancelled === true) {
      throw new Error("Lectura de ECG cancelada.");
    }
    if (!res.ok || !data.ok) {
      throw new Error(
        data.error ||
          "Sin lectura del MD100C_P. Mantenga contacto firme sin apretar ≥30 s y toque Ya terminó.",
      );
    }
    const rhythm =
      typeof data.rhythm === "string" && data.rhythm.trim()
        ? data.rhythm.trim()
        : "Trazado ECG registrado (MD100C_P)";
    const { wave, sampleRateHz } = cleanBridgeWave(data);
    const deviceHrRaw = Number(data.deviceHr);
    const deviceHr =
      Number.isFinite(deviceHrRaw) && deviceHrRaw >= 30 && deviceHrRaw <= 240
        ? Math.round(deviceHrRaw)
        : null;
    onProgress?.({ message: rhythm, wave, sampleRateHz });
    return {
      rhythm,
      wavePoints: data.wavePoints ?? wave.length,
      wave,
      source: data.source ?? "md100c_p",
      sampleRateHz,
      deviceHr,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const name = err instanceof Error ? err.name : "";
    if (name === "AbortError" || /aborted/i.test(msg)) {
      throw new Error(
        "El MD100C_P tardó demasiado. Enciéndalo, dedos firmes sin apretar y toque Ya terminó.",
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

/**
 * Tira CLÍNICA para revisión / discrepancias: mejor ventana de la señal
 * limpia del sensor (sin sintetizar). Es lo que un profesional debería ver
 * (ACC/AHA: el diagnóstico de ritmo exige examinar el trazado, no solo el
 * algoritmo). No es un ECG de 12 derivaciones.
 */
export function selectClinicalEcgStrip(
  clean: number[],
  options: { sampleRateHz?: number; windowSec?: number } = {},
): {
  samples: number[];
  sqi: number | null;
  acceptable: boolean;
  displayBpm: number | null;
  beatCount: number;
} {
  const fs = options.sampleRateHz ?? MD100C_SAMPLE_RATE_HZ;
  const windowSec = options.windowSec ?? ECG_STRIP_SECONDS;
  if (!clean.length) {
    return {
      samples: [],
      sqi: null,
      acceptable: false,
      displayBpm: null,
      beatCount: 0,
    };
  }
  const win = selectBestEcgWindow(clean, fs, windowSec);
  const samples = clean.slice(win.start, win.end);
  const peaks = detectQrs(clean, fs).filter(
    (p) => p >= win.start && p < win.end,
  );
  const rrSec: number[] = [];
  for (let i = 1; i < peaks.length; i++) {
    rrSec.push((peaks[i]! - peaks[i - 1]!) / fs);
  }
  const medRr = medianOf(rrSec.filter((r) => r > 0.35 && r < 1.6));
  return {
    samples,
    sqi: win.sqi,
    acceptable: win.acceptable,
    displayBpm:
      Number.isFinite(medRr) && medRr > 0
        ? clampBpm(Math.round(60 / medRr))
        : null,
    beatCount: peaks.length,
  };
}

/**
 * En vivo: últimos segundos de la señal limpia (para ver contacto real).
 */
export function selectLiveClinicalEcgStrip(
  clean: number[],
  options: { sampleRateHz?: number; liveSec?: number } = {},
): number[] {
  const fs = options.sampleRateHz ?? MD100C_SAMPLE_RATE_HZ;
  const liveSec = options.liveSec ?? ECG_LIVE_SECONDS;
  const need = Math.round(liveSec * fs);
  return clean.length > need ? clean.slice(-need) : clean;
}

function pickDisplayFilterMode(
  cleanMonitor: number[],
  sampleRateHz: number,
  windowSec: number,
): { mode: EcgFilterMode; sqi: number | null; acceptable: boolean } {
  if (!cleanMonitor.length) {
    return { mode: "surgery", sqi: null, acceptable: false };
  }
  const win = selectBestEcgWindow(cleanMonitor, sampleRateHz, windowSec);
  const sqi = win.sqi;
  const ok = win.acceptable && sqi != null && sqi >= DISPLAY_SURGERY_SQI;
  return {
    mode: ok ? "monitor" : "surgery",
    sqi,
    acceptable: win.acceptable,
  };
}

function forDisplayFilter(
  cleanMonitor: number[],
  mode: EcgFilterMode,
  sampleRateHz: number,
): number[] {
  return mode === "surgery"
    ? narrowToSurgeryBand(cleanMonitor, sampleRateHz)
    : cleanMonitor;
}

export type DisplayEcgStrip = {
  samples: number[];
  /** Banda usada en pantalla (cribado sigue en monitor). */
  filterMode: EcgFilterMode;
  /** ensemble = mediano AHA; paced = ECGSYN al RR; raw = solo filtro. */
  rhythmMode: MeasuredRhythmMode | "raw";
  sqi: number | null;
  acceptable: boolean;
  displayBpm: number | null;
  beatCount: number;
};

/**
 * Tira de PANTALLA: filtro cirugía automático si SQI bajo + complejo mediano
 * AHA (o paced). El cribado / analyzeEcgWave sigue viendo la señal monitor.
 */
export function selectDisplayEcgStrip(
  cleanMonitor: number[],
  options: {
    sampleRateHz?: number;
    windowSec?: number;
    fallbackBpm?: number;
  } = {},
): DisplayEcgStrip {
  const fs = options.sampleRateHz ?? MD100C_SAMPLE_RATE_HZ;
  const windowSec = options.windowSec ?? ECG_STRIP_SECONDS;
  if (!cleanMonitor.length) {
    return {
      samples: [],
      filterMode: "surgery",
      rhythmMode: "raw",
      sqi: null,
      acceptable: false,
      displayBpm: null,
      beatCount: 0,
    };
  }
  const picked = pickDisplayFilterMode(cleanMonitor, fs, windowSec);
  const filtered = forDisplayFilter(cleanMonitor, picked.mode, fs);
  const built = buildMeasuredRhythmWave(filtered, {
    sampleRateHz: fs,
    windowSec,
    fallbackBpm: options.fallbackBpm,
  });
  return {
    samples: built.samples,
    filterMode: picked.mode,
    rhythmMode: built.mode,
    sqi: picked.sqi,
    acceptable: picked.acceptable,
    displayBpm: built.displayBpm,
    beatCount: built.beatCount,
  };
}

/**
 * En vivo con SQI bueno: mismo pipeline de pantalla (ensemble / paced) sobre
 * los últimos segundos. Si el tramo es ruidoso, estrecha a cirugía sobre la
 * señal real (el kiosko suele ocultar esto con INOP).
 */
export function selectLiveDisplayEcgStrip(
  cleanMonitor: number[],
  options: {
    sampleRateHz?: number;
    liveSec?: number;
    fallbackBpm?: number;
  } = {},
): {
  samples: number[];
  filterMode: EcgFilterMode;
  rhythmMode: MeasuredRhythmMode | "raw";
  sqi: number | null;
} {
  const fs = options.sampleRateHz ?? MD100C_SAMPLE_RATE_HZ;
  const liveSec = options.liveSec ?? ECG_LIVE_SECONDS;
  if (!cleanMonitor.length) {
    return {
      samples: [],
      filterMode: "surgery",
      rhythmMode: "raw",
      sqi: null,
    };
  }

  const assessSec = Math.min(
    10,
    Math.max(liveSec + 2, cleanMonitor.length / fs),
  );
  const need = Math.round(assessSec * fs);
  const recent =
    cleanMonitor.length > need
      ? cleanMonitor.slice(-need)
      : cleanMonitor;
  const picked = pickDisplayFilterMode(recent, fs, Math.min(10, assessSec));
  const filtered = forDisplayFilter(recent, picked.mode, fs);

  // SQI aceptable → dibujar complejo mediano / paced (onda limpia y regular).
  if (picked.acceptable && picked.sqi != null && picked.sqi >= DISPLAY_SURGERY_SQI) {
    const built = buildMeasuredRhythmWave(filtered, {
      sampleRateHz: fs,
      windowSec: liveSec,
      fallbackBpm: options.fallbackBpm,
    });
    return {
      samples: built.samples,
      filterMode: picked.mode,
      rhythmMode: built.mode,
      sqi: picked.sqi,
    };
  }

  const live = selectLiveClinicalEcgStrip(filtered, {
    sampleRateHz: fs,
    liveSec,
  });
  return {
    samples: live,
    filterMode: picked.mode,
    rhythmMode: "raw",
    sqi: picked.sqi,
  };
}

/** Tasa de la onda del botón «Simular lectura (modo demo)». */
export const DEMO_ECG_SAMPLE_RATE_HZ = MD100C_SAMPLE_RATE_HZ;

/**
 * Lóbulos P–QRS–T (gaussianas, ratios tipo ECGSYN / McSharry 2003).
 * Se escalan con la amplitud R medida; el ritmo viene del RR mediano.
 */
const PQRST_LOBES = [
  { t: -0.16, sigma: 0.025, a: 0.18 },
  { t: -0.04, sigma: 0.012, a: -0.2 },
  { t: 0, sigma: 0.012, a: 1 },
  { t: 0.03, sigma: 0.012, a: -0.28 },
  { t: 0.2, sigma: 0.05, a: 0.35 },
] as const;

/** SQI mínimo para usar promedio de latidos reales en pantalla. */
const ENSEMBLE_SQI_MIN = 0.55;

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
 * Promedio (mediana) de latidos reales centrados en R.
 * Algoritmo clásico de electrocardiógrafos digitales (complex representativo).
 */
function medianRealBeat(
  clean: number[],
  peaks: number[],
  sampleRateHz: number,
): { beat: number[]; rInBeat: number; amp: number } | null {
  if (peaks.length < 3) return null;
  const sqi = beatTemplateSqi(clean, peaks, sampleRateHz);
  if (sqi == null || sqi < ENSEMBLE_SQI_MIN) return null;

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
    beats.push(seg.map((v) => v / amp));
    amps.push(amp);
  }
  if (beats.length < 3) return null;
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

export type MeasuredRhythmWave = {
  samples: number[];
  mode: MeasuredRhythmMode;
  beatCount: number;
  displayBpm: number;
};

export type BuildMeasuredRhythmOptions = {
  sampleRateHz?: number;
  windowSec?: number;
  /** Oxímetro u otro respaldo si no hay RR claros. */
  fallbackBpm?: number;
};

function paceIndices(windowSec: number, rr: number, fs: number): number[] {
  const rs: number[] = [];
  for (let t = rr * 0.35; t < windowSec - 0.1; t += rr) {
    rs.push(Math.round(t * fs));
  }
  return rs;
}

/**
 * Genera la onda de pantalla a partir de la medición:
 * 1) ensemble de latidos reales (si se parecen);
 * 2) si no, P–QRS–T tipo ECGSYN a ritmo regular con RR mediano / oxímetro.
 * Ritmo regular (no anclar a R ruidosos): evita una onda irregular fea.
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

  const win = selectBestEcgWindow(clean, fs, windowSec);
  const seg = clean.slice(win.start, win.end);

  const peaksAbs = detectQrs(clean, fs).filter(
    (p) => p >= win.start && p < win.end,
  );
  const peaks = peaksAbs.map((p) => p - win.start);
  const beatCount = peaks.length;

  const rrSec: number[] = [];
  for (let i = 1; i < peaksAbs.length; i++) {
    rrSec.push((peaksAbs[i]! - peaksAbs[i - 1]!) / fs);
  }
  const medRr = medianOf(rrSec.filter((r) => r > 0.35 && r < 1.6));
  const displayBpm =
    Number.isFinite(medRr) && medRr > 0
      ? clampBpm(Math.round(60 / medRr))
      : fallbackBpm;
  const rr = Number.isFinite(medRr) && medRr > 0 ? medRr : 60 / displayBpm;

  const amps = peaks
    .map((p) => (Number.isFinite(seg[p]) ? Math.abs(seg[p]!) : NaN))
    .filter((a) => Number.isFinite(a) && a > 25);
  const amp = amps.length ? medianOf(amps) : 220;

  const out = new Array<number>(nOut).fill(0);
  const real = medianRealBeat(seg, peaks, fs);
  // Siempre ritmo regular al RR mediano (forma real o ECGSYN): anclar a R
  // ruidosos vuelve a dibujar una onda irregular fea.
  const targets = paceIndices(windowSec, rr, fs);

  if (real) {
    for (const r of targets) {
      paintBeat(out, r, real.amp, fs, real.beat, real.rInBeat);
    }
    return {
      samples: out.map((v) => Math.round(v)),
      mode: "ensemble",
      beatCount,
      displayBpm: clampBpm(Math.round(60 / rr)),
    };
  }

  for (const r of targets) {
    paintBeat(out, r, amp, fs);
  }
  return {
    samples: out.map((v) => Math.round(v)),
    mode: "paced",
    beatCount,
    displayBpm: clampBpm(Math.round(60 / rr)),
  };
}

/**
 * En vivo: misma generación sobre los últimos segundos (se actualiza con cada R).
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
