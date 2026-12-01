/**
 * Resume la última captura (o un path) para iterar ruido/morfología.
 *   node tools/ecg-bridge/analizar-captura.mjs
 *   node tools/ecg-bridge/analizar-captura.mjs captures/latest.json
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const arg = process.argv[2];
const latest = path.join(__dirname, "captures", "latest.json");
const file = arg
  ? path.isAbsolute(arg)
    ? arg
    : path.join(process.cwd(), arg)
  : latest;

if (!fs.existsSync(file)) {
  console.error(`No hay captura en ${file}. Haz una medición ECG en el kiosko.`);
  process.exit(1);
}

const d = JSON.parse(fs.readFileSync(file, "utf8"));
const w = Array.isArray(d.wave) ? d.wave.map(Number) : [];
console.log("file:", file);
console.log("kind:", d.kind, "savedAt:", d.savedAt);
console.log("wavePoints:", d.wavePoints, "fs:", d.sampleRateHz);
console.log(
  "formato:", d.waveFormat ?? "(captura vieja, 8 bits)",
  "fs medida:", d.measuredRateHz ?? "-",
  "FC del aparato:", d.deviceHr ?? "-",
  "checksum malos:", d.checksumErrors ?? "-",
);
console.log("stats:", d.stats || "(none)");
console.log("packets:", d.packetCount ?? d.packets?.length ?? 0);

if (!w.length) process.exit(0);

const chars = " .:-=+*#%@";
const min = Math.min(...w);
const max = Math.max(...w);
const span = Math.max(1, max - min);
const cols = 80;
const step = Math.max(1, Math.floor(w.length / cols));
let spark = "";
for (let i = 0; i < w.length; i += step) {
  const t = (w[i] - min) / span;
  spark += chars[Math.min(chars.length - 1, Math.floor(t * (chars.length - 1)))];
}
console.log("spark:", spark);
console.log("head:", w.slice(0, 40).join(","));
if (d.packets?.length) {
  const sample = d.packets.slice(0, 5);
  console.log("hex sample:");
  for (const p of sample) {
    console.log(`  t=${p.t} len=${p.len} pts=${p.points?.length ?? 0} [${p.hex}]`);
  }
}
