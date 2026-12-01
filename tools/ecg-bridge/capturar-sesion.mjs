/**
 * Captura una sesión ECG del MD100C_P vía bridge local (3928).
 *
 * Uso:
 *   node tools/ecg-bridge/capturar-sesion.mjs
 *   node tools/ecg-bridge/capturar-sesion.mjs --seconds 45
 *
 * Guarda JSON en tools/ecg-bridge/captures/ con:
 *   - snapshots de /progress (onda + fs)
 *   - resultado final de POST /read
 *   - stats básicas para iterar el algoritmo
 *
 * Tip: reinicia el bridge con ECG_CAPTURE=1 para incluir hex BLE crudo
 * en el JSON del propio server.py (packets[]).
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE = process.env.ECG_BRIDGE_URL || "http://127.0.0.1:3928";
const outDir = path.join(__dirname, "captures");

function argNum(name, fallback) {
  const i = process.argv.indexOf(name);
  if (i >= 0 && process.argv[i + 1]) {
    const n = Number(process.argv[i + 1]);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return fallback;
}

const maxSeconds = argNum("--seconds", 100);

function stats(wave) {
  if (!wave?.length) return null;
  let min = Infinity;
  let max = -Infinity;
  let sum = 0;
  // Muestras pegadas a los rieles del ADC de 12 bits = dedos fuera de las placas.
  let rail = 0;
  for (const v of wave) {
    if (v < min) min = v;
    if (v > max) max = v;
    sum += v;
    if (v <= 736 || v >= 3360) rail += 1;
  }
  return {
    n: wave.length,
    min,
    max,
    avg: Math.round((sum / wave.length) * 10) / 10,
    span: max - min,
    railPct: Math.round((100 * rail) / wave.length),
  };
}

async function main() {
  fs.mkdirSync(outDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const outPath = path.join(outDir, `session-${stamp}.json`);

  console.log(`[captura] health ${BRIDGE}/health`);
  const healthRes = await fetch(`${BRIDGE}/health`);
  const health = await healthRes.json();
  console.log(`[captura] phase=${health.phase} msg=${health.message}`);

  const snapshots = [];
  const started = Date.now();
  let done = false;

  const poll = setInterval(() => {
    void (async () => {
      try {
        const res = await fetch(`${BRIDGE}/progress`, { cache: "no-store" });
        const data = await res.json();
        snapshots.push({
          tMs: Date.now() - started,
          phase: data.phase,
          message: data.message,
          wavePoints: data.wavePoints,
          sampleRateHz: data.sampleRateHz,
          waveStats: stats(data.wave),
          waveTail: Array.isArray(data.wave) ? data.wave.slice(-120) : [],
        });
        const n = data.wavePoints ?? data.wave?.length ?? 0;
        process.stdout.write(
          `\r[captura] ${data.phase || "?"} pts=${n} fs=${data.sampleRateHz ?? "-"}   `,
        );
      } catch {
        /* ignore */
      }
    })();
  }, 250);

  console.log(
    `\n[captura] POST /read (máx ~${maxSeconds}s). Dedos en el MD100C_P…`,
  );
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), maxSeconds * 1000);

  let final = null;
  let error = null;
  try {
    const res = await fetch(`${BRIDGE}/read`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: ctrl.signal,
    });
    final = await res.json();
    if (!res.ok || !final.ok) {
      error = final.error || `HTTP ${res.status}`;
    }
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  } finally {
    clearTimeout(timer);
    clearInterval(poll);
    done = true;
  }

  const payload = {
    savedAt: new Date().toISOString(),
    bridge: BRIDGE,
    health,
    error,
    final: final
      ? {
          ...final,
          waveStats: stats(final.wave),
        }
      : null,
    snapshots,
  };
  fs.writeFileSync(outPath, JSON.stringify(payload, null, 2), "utf8");
  console.log(`\n[captura] guardado ${outPath}`);
  if (error) {
    console.error(`[captura] error: ${error}`);
    process.exitCode = 1;
  } else {
    console.log(
      `[captura] ok points=${final?.wavePoints} fs=${final?.sampleRateHz} span=${payload.final?.waveStats?.span}`,
    );
  }
  if (!done) return;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
