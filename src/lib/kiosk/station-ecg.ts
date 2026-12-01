/**
 * Lectura del MD100C_P (BLE) desde 127.0.0.1:3928.
 * El bridge entrega la onda cruda (ADC 12 bits, 250 Hz); aquí se limpia con
 * cleanEcgSignal y eso mismo es lo que se dibuja y se criba. FC = oxímetro.
 */

import {
  MD100C_SAMPLE_RATE_HZ,
  cleanEcgSignal,
  type EcgWaveFormat,
} from "./ecg-preprocess";
import { selectBestEcgWindow } from "./ecg-wave-screen";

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
/**
 * Retraso de la gráfica en vivo. Un filtro de fase cero necesita ver un poco
 * de señal «futura»: el último medio segundo aún no está asentado (medido en
 * capturas reales: error ~60 % en los últimos 0.2 s, ~4 % pasado 0.5 s) y se
 * vería la punta del trazo moviéndose sola. Los monitores hacen lo mismo.
 */
export const ECG_LIVE_SETTLE_SECONDS = 0.5;

/** Trazo en vivo listo para dibujar: lo medido, sin la punta sin asentar. */
export function liveEcgView(clean: number[], sampleRateHz: number): number[] {
  const drop = Math.round(sampleRateHz * ECG_LIVE_SETTLE_SECONDS);
  return clean.length > drop ? clean.slice(0, clean.length - drop) : [];
}

/**
 * Tira final: el tramo de 10 s con mejor calidad del trazado real.
 * Es un recorte de la señal medida, sin retoque.
 */
export function selectEcgStrip(
  clean: number[],
  sampleRateHz: number,
): number[] {
  if (clean.length === 0) return [];
  const { start, end } = selectBestEcgWindow(
    clean,
    sampleRateHz,
    ECG_STRIP_SECONDS,
  );
  return clean.slice(start, end);
}

/** Tasa de la onda del botón «Simular lectura (modo demo)». */
export const DEMO_ECG_SAMPLE_RATE_HZ = MD100C_SAMPLE_RATE_HZ;

/**
 * Onda de DEMOSTRACIÓN (P–QRS–T dibujado con gaussianas, ~72 lpm). Solo la
 * usa el botón «Simular lectura (modo demo)» y en pantalla va rotulada como
 * simulada. Nunca se mezcla con una medición real.
 */
export function buildDemoEcgWave(seconds = 30, bpm = 72): number[] {
  const fs = DEMO_ECG_SAMPLE_RATE_HZ;
  const rr = 60 / Math.min(140, Math.max(40, bpm));
  const lobes = [
    { t: -0.16, sigma: 0.025, a: 0.18 }, // P
    { t: -0.04, sigma: 0.012, a: -0.2 }, // Q
    { t: 0, sigma: 0.012, a: 1 }, // R
    { t: 0.03, sigma: 0.012, a: -0.28 }, // S
    { t: 0.2, sigma: 0.05, a: 0.35 }, // T
  ];
  const n = Math.round(seconds * fs);
  const out = new Array<number>(n);
  for (let i = 0; i < n; i++) {
    // Tiempo relativo al R más cercano.
    const t = i / fs;
    const d = t - Math.round(t / rr) * rr;
    let y = 0;
    for (const l of lobes) {
      const u = d - l.t;
      y += l.a * 260 * Math.exp(-(u * u) / (2 * l.sigma * l.sigma));
    }
    out[i] = Math.round(y);
  }
  return out;
}
