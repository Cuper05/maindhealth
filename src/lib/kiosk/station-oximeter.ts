/**
 * Lectura CMS50D+ desde el servicio local de estación (127.0.0.1:3927).
 * Única fuente de SpO₂ / pulso del kiosco — no usa el monitor Ethernet.
 * Solo acepta lecturas estables (el bridge espera varias muestras coherentes).
 */

const BRIDGE_URL = "http://127.0.0.1:3927";

/** Duración típica de la muestra (warmup + meseta) si el bridge no reporta progreso. */
export const OXIMETER_SAMPLE_SECONDS = 7;

export type StationOximeterSample = {
  spo2: number;
  hr: number;
};

export type StationOximeterProgress = {
  message?: string;
  /** Segundos que faltan para terminar la muestra. */
  remainingSeconds?: number | null;
  hasSignal?: boolean;
};

function formatWaitHint(remainingSeconds: number | null | undefined): string {
  if (remainingSeconds == null) return "";
  if (remainingSeconds <= 0) {
    return " (o espere unos segundos más para terminar la medición)";
  }
  const n = Math.max(1, Math.round(remainingSeconds));
  return ` (o espere ${n} segundos para terminar la medición)`;
}

export function oximeterWaitHint(remainingSeconds: number | null | undefined): string {
  return formatWaitHint(remainingSeconds).trim();
}

export async function readStationOximeter(
  onProgress?: (progress: StationOximeterProgress) => void,
): Promise<StationOximeterSample> {
  const startedAt = Date.now();

  const emit = (patch: StationOximeterProgress) => {
    const remaining =
      patch.remainingSeconds != null
        ? patch.remainingSeconds
        : Math.max(
            0,
            OXIMETER_SAMPLE_SECONDS - Math.floor((Date.now() - startedAt) / 1000),
          );
    const base =
      patch.message?.trim() ||
      "Espere con el dedo puesto: guardamos cuando SpO₂ se estabilice.";
    onProgress?.({
      ...patch,
      remainingSeconds: remaining,
      message: `${base}${formatWaitHint(remaining)}`,
    });
  };

  emit({
    message: "Contactando servicio local del oxímetro…",
    remainingSeconds: OXIMETER_SAMPLE_SECONDS,
  });

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 70000);
  const poll = setInterval(() => {
    void (async () => {
      try {
        const res = await fetch(`${BRIDGE_URL}/progress`, { cache: "no-store" });
        if (!res.ok) return;
        const data = (await res.json()) as {
          message?: string;
          remainingSeconds?: unknown;
          hasSignal?: unknown;
        };
        const remainingRaw = Number(data.remainingSeconds);
        const remaining = Number.isFinite(remainingRaw)
          ? Math.max(0, Math.round(remainingRaw))
          : Math.max(
              0,
              OXIMETER_SAMPLE_SECONDS - Math.floor((Date.now() - startedAt) / 1000),
            );
        emit({
          message:
            typeof data.message === "string" && data.message.trim()
              ? data.message.trim()
              : undefined,
          remainingSeconds: remaining,
          hasSignal: data.hasSignal === true,
        });
      } catch {
        // Bridge sin /progress o caído: conteo local de respaldo.
        emit({
          remainingSeconds: Math.max(
            0,
            OXIMETER_SAMPLE_SECONDS - Math.floor((Date.now() - startedAt) / 1000),
          ),
        });
      }
    })();
  }, 400);

  try {
    emit({
      message: "Espere con el dedo puesto: guardamos cuando SpO₂ se estabilice.",
      remainingSeconds: OXIMETER_SAMPLE_SECONDS,
    });
    const res = await fetch(`${BRIDGE_URL}/read`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: ctrl.signal,
    });
    const data = (await res.json()) as {
      ok?: boolean;
      oxygenSaturation?: number;
      heartRate?: number;
      error?: string;
      bytes?: number;
      code?: string;
    };
    if (!res.ok || !data.ok) {
      throw new Error(
        data.error ||
          `Sin lectura estable del oxímetro${typeof data.bytes === "number" ? ` (${data.bytes} bytes)` : ""}. Pulse el botón blanco, coloque el dedo y espere el resultado.`,
      );
    }
    const spo2 = Number(data.oxygenSaturation);
    const hr = Number(data.heartRate);
    if (!(spo2 >= 90 && spo2 <= 100 && hr >= 40 && hr <= 180)) {
      throw new Error(
        "La lectura no es confiable. Ajuste el dedo (uñas largas: de costado) y vuelva a leer.",
      );
    }
    onProgress?.({
      message: `Lectura estable: SpO₂ ${spo2}% · FC ${hr}`,
      remainingSeconds: 0,
      hasSignal: true,
    });
    return { spo2, hr };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const name = err instanceof Error ? err.name : "";
    if (name === "AbortError" || /aborted/i.test(msg)) {
      throw new Error(
        "La lectura tardó demasiado. Deje el dedo quieto 10–15 s y pulse Leer oxímetro una sola vez.",
      );
    }
    if (/Failed to fetch|NetworkError/i.test(msg)) {
      throw new Error(
        "No se pudo contactar 127.0.0.1:3927. Los bridges deben estar en fondo (station-bridges). Si Edge pide red local, elija Permitir.",
      );
    }
    throw err instanceof Error ? err : new Error(msg);
  } finally {
    clearInterval(poll);
    clearTimeout(timer);
  }
}
