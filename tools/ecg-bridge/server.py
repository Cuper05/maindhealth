#!/usr/bin/env python3
"""
Bridge MD100C_P (BLE Card ECG) → MaindHealth estación
http://127.0.0.1:3928

Solo captura la onda (trazado) para el kiosko.
La frecuencia cardiaca (lpm) NO se toma de este aparato:
viene del oxímetro CMS50D+ en el paso de SpO₂.

Decodificación de onda ChoiceMMed (trama 16 B):
  0x01 + 5×[LO, HI, FLAG] → amplitud = LO | (HI<<8).
  En MD100C_P suele intercalarse un byte/constante ~34 (no es amplitud);
  si no se filtra, el trazo sale triangular / “diente de sierra”.
  Fallback ecg.py: data[3] si 30..200.
"""

from __future__ import annotations

import asyncio
import json
import math
import os
import threading
import time
from collections import Counter, deque
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any
from urllib.parse import parse_qs, urlparse

from bleak import BleakClient

HOST = "127.0.0.1"
PORT = int(os.environ.get("ECG_BRIDGE_PORT", "3928"))
TARGET_ADDRESS = os.environ.get("ECG_MD100C_ADDRESS", "FB:1E:E4:A4:03:00").strip()
READ_TIMEOUT_MS = int(os.environ.get("ECG_READ_TIMEOUT_MS", "240000"))
# Segundos de captura desde que arranca la medición (1.5 min).
MIN_MEASURE_SEC = float(os.environ.get("ECG_MIN_MEASURE_SEC", "90"))
# Alineado al mínimo de cribado (~90 pts post-strip) para no cerrar con buffers inútiles.
MIN_WAVE_POINTS = int(os.environ.get("ECG_MIN_WAVE_POINTS", "90"))
HEX_LOG_LIMIT = int(os.environ.get("ECG_HEX_LOG_LIMIT", "80"))
# ~90 s @ ~125 Hz (decode 55AA22 + continuación; antes ~60 Hz mal muestreado).
WAVE_BUFFER_MAX = int(os.environ.get("ECG_WAVE_BUFFER_MAX", "16000"))
WAVE_PROGRESS_POINTS = int(os.environ.get("ECG_WAVE_PROGRESS_POINTS", "12000"))

# Comandos de activación (mismos que ecg.py / script de estación).
ACTIVATE_COMMANDS = [
    bytes([0x01, 0x00]),
    bytes([0x55, 0xAA, 0x20, 0x00, 0x00, 0x00, 0x20]),
]

CAPTURE_DIR = os.environ.get(
    "ECG_CAPTURE_DIR",
    os.path.join(os.path.dirname(__file__), "captures"),
)
# Siempre guarda la onda al terminar (para iterar ruido/morfología).
# ECG_CAPTURE=0 lo apaga. Hex BLE se guarda salvo ECG_CAPTURE_HEX=0.
_CAPTURE_ENV = os.environ.get("ECG_CAPTURE", "1").strip().lower()
CAPTURE_ENABLED = _CAPTURE_ENV not in ("0", "false", "no", "off")
_CAPTURE_HEX_ENV = os.environ.get("ECG_CAPTURE_HEX", "1").strip().lower()
CAPTURE_HEX = CAPTURE_ENABLED and _CAPTURE_HEX_ENV not in ("0", "false", "no", "off")

_lock = threading.Lock()
_progress: dict[str, Any] = {"phase": "idle", "message": "Listo", "device": "md100c_p"}
_patient_done = False
_reading = False
_loop: asyncio.AbstractEventLoop | None = None
_wave_samples: deque[int] = deque(maxlen=WAVE_BUFFER_MAX)
_wave_total = 0
_hex_logged = 0
_wave_t0: float | None = None
_wave_t_first: float | None = None
_wave_t_last: float | None = None
_packet_log: list[dict[str, Any]] = []


def _compute_sample_rate_hz(total: int) -> float | None:
    """
    Fs por ventana activa de muestras (no wall-clock desde connect).
    Evita basura tipo 7.5 Hz cuando hubo dedos sueltos al inicio/final.
    """
    if total <= 8 or _wave_t_first is None or _wave_t_last is None:
        return None
    span = max(0.25, _wave_t_last - _wave_t_first)
    rate = (total - 1) / span
    if rate < 20 or rate > 200:
        return None
    return round(rate, 1)


def set_progress(phase: str, message: str) -> None:
    with _lock:
        _progress["phase"] = phase
        _progress["message"] = message
        _progress["device"] = "md100c_p"
        _progress["wavePoints"] = _wave_total
        rate = _compute_sample_rate_hz(_wave_total)
        if rate is not None:
            _progress["sampleRateHz"] = rate
        elif "sampleRateHz" in _progress:
            del _progress["sampleRateHz"]


def get_progress() -> dict[str, Any]:
    with _lock:
        out = dict(_progress)
        if _wave_samples:
            wave = list(_wave_samples)
            if len(wave) > WAVE_PROGRESS_POINTS:
                wave = wave[-WAVE_PROGRESS_POINTS:]
            out["wave"] = wave
        else:
            out["wave"] = []
        return out


def _strip_protocol_constant(pts: list[int]) -> list[int]:
    """
    Quita el canal constante (~34) intercalado en MD100C_P.
    Ejemplo crudo: 34,146,34,147,34,152 → 146,147,152.
    """
    if len(pts) < 4:
        return pts

    even = pts[0::2]
    odd = pts[1::2]

    def mostly_constant(xs: list[int]) -> tuple[bool, int]:
        if not xs:
            return False, 0
        val, n = Counter(xs).most_common(1)[0]
        return n >= max(2, int(len(xs) * 0.65)), val

    even_c, even_v = mostly_constant(even)
    odd_c, odd_v = mostly_constant(odd)
    # Un índice es casi fijo (~34) y el otro varía → quedarnos con el variable.
    if even_c and not odd_c and 20 <= even_v <= 45:
        return odd
    if odd_c and not even_c and 20 <= odd_v <= 45:
        return even

    val, n = Counter(pts).most_common(1)[0]
    if n >= max(3, int(len(pts) * 0.35)) and 20 <= val <= 45:
        cleaned = [p for p in pts if p != val]
        if len(cleaned) >= 2:
            return cleaned
    return pts


def _triplets_lo(body: bytes) -> list[int]:
    """Extrae LO de grupos [LO, HI, FLAG] (amplitud útil del MD100C_P)."""
    pts: list[int] = []
    n = len(body) - (len(body) % 3)
    for i in range(0, n, 3):
        pts.append(int(body[i]))
    return pts


def extract_wave_points(data: bytes) -> list[int]:
    """
    Onda ChoiceMMed BLE (MD100C_P) — capturas reales 2026-12:

    Flujo típico ~11 Hz de pares:
      H: 55 AA 22 22 00 + 5×[LO,HI,FLAG]   (20 B)
      D: 6×[LO,HI,FLAG] + 2 B trailer       (20 B)

    Amplitud útil = LO (0–255). HI/FLAG no aportan el trazo en este firmware.
    Antes solo se tomaba data[3] del paquete D → ~1 muestra/11 Hz (basura).

    Legacy: trama 0x01 + 5×[LO,HI,FLAG] (uint16 + strip ~34).
    """
    if not data:
        return []

    # Trama de onda con cabecera ChoiceMMed (cmd 0x22).
    if (
        len(data) >= 20
        and data[0] == 0x55
        and data[1] == 0xAA
        and data[2] == 0x22
    ):
        pts = _triplets_lo(data[5:20])
        if len(pts) >= 2:
            return pts

    # Paquete de continuación (sin 55 AA): 6 triplets + 2 trailer.
    if len(data) == 20 and not (data[0] == 0x55 and data[1] == 0xAA):
        pts = _triplets_lo(data[:18])
        if len(pts) >= 2:
            return pts

    # Legacy 0x01 + 5×[LO,HI,FLAG] → uint16, luego strip ~34.
    if data[0] == 0x01 and len(data) >= 16:
        pts = []
        for i in range(1, 16, 3):
            if i + 1 >= len(data):
                break
            lo = int(data[i])
            hi = int(data[i + 1])
            pts.append(lo | (hi << 8))
        pts = _strip_protocol_constant(pts)
        if len(pts) >= 2:
            return pts

    return []


def _log_hex(data: bytes, note: str = "") -> None:
    global _hex_logged
    if _hex_logged >= HEX_LOG_LIMIT:
        return
    _hex_logged += 1
    hx = data.hex(" ")
    print(f"[ecg-bridge] BLE#{_hex_logged} len={len(data)} {note}[{hx}]", flush=True)


def notification_handler(_sender: Any, data: bytearray) -> None:
    global _wave_total, _wave_t0, _wave_t_first, _wave_t_last
    raw = bytes(data)
    now = time.monotonic()
    points = extract_wave_points(raw)
    note = f"wave+{len(points)} " if points else ""
    _log_hex(raw, note)

    with _lock:
        if CAPTURE_HEX and len(_packet_log) < 8000:
            _packet_log.append(
                {
                    "t": round(now, 4),
                    "len": len(raw),
                    "hex": raw.hex(" "),
                    "points": points,
                }
            )

    if not points:
        return

    with _lock:
        if _wave_t0 is None:
            _wave_t0 = now
        if _wave_t_first is None:
            _wave_t_first = now
        _wave_t_last = now
        _wave_samples.extend(points)
        _wave_total += len(points)
        n = _wave_total

    if n <= 16 or n % 24 == 0:
        set_progress(
            "measure",
            f"Onda en vivo… {n} puntos. Dedos en las placas; luego Ya terminó.",
        )


async def _write_activate(client: BleakClient) -> None:
    for service in client.services:
        for char in service.characteristics:
            props = char.properties or []
            if "write" not in props and "write-without-response" not in props:
                continue
            for cmd in ACTIVATE_COMMANDS:
                try:
                    await client.write_gatt_char(char.uuid, cmd, response=False)
                    print(
                        f"[ecg-bridge] write {char.uuid} <- {cmd.hex(' ')}",
                        flush=True,
                    )
                except Exception as err:
                    print(f"[ecg-bridge] write fail {char.uuid}: {err}", flush=True)


async def _subscribe_all(client: BleakClient) -> None:
    for service in client.services:
        print(f"[ecg-bridge] service {service.uuid}", flush=True)
        for char in service.characteristics:
            props = list(char.properties or [])
            print(f"[ecg-bridge]  char {char.uuid} props={props}", flush=True)
            if "notify" not in props and "indicate" not in props:
                continue
            try:
                await client.start_notify(char.uuid, notification_handler)
                print(f"[ecg-bridge]  notify ON {char.uuid}", flush=True)
            except Exception as err:
                print(f"[ecg-bridge]  notify fail {char.uuid}: {err}", flush=True)


def _wave_stats(wave: list[int]) -> dict[str, Any]:
    if not wave:
        return {"n": 0}
    mn = min(wave)
    mx = max(wave)
    mean = sum(wave) / len(wave)
    floor = sum(1 for x in wave if x <= 50)
    diffs = [abs(wave[i] - wave[i - 1]) for i in range(1, len(wave))]
    mad = (sum(diffs) / len(diffs)) if diffs else 0.0
    return {
        "n": len(wave),
        "min": mn,
        "max": mx,
        "mean": round(mean, 1),
        "span": mx - mn,
        "floorPct": round(100.0 * floor / len(wave), 1),
        "madDiff": round(mad, 2),
    }


def _save_capture(
    wave: list[int],
    total: int,
    rate: float | None,
    packets: list[dict[str, Any]],
    *,
    kind: str = "final",
) -> str | None:
    if not CAPTURE_ENABLED:
        return None
    try:
        os.makedirs(CAPTURE_DIR, exist_ok=True)
        stamp = time.strftime("%Y%m%d-%H%M%S")
        path = os.path.join(CAPTURE_DIR, f"ecg-{kind}-{stamp}.json")
        payload = {
            "savedAt": time.strftime("%Y-%m-%dT%H:%M:%S"),
            "kind": kind,
            "address": TARGET_ADDRESS,
            "wavePoints": total,
            "sampleRateHz": rate,
            "stats": _wave_stats(wave),
            "wave": wave,
            "packets": packets if CAPTURE_HEX else [],
            "packetCount": len(packets),
        }
        with open(path, "w", encoding="utf-8") as f:
            json.dump(payload, f, ensure_ascii=False)
        latest = os.path.join(CAPTURE_DIR, "latest.json")
        with open(latest, "w", encoding="utf-8") as f:
            json.dump(payload, f, ensure_ascii=False)
        print(f"[ecg-bridge] captura {kind} -> {path}", flush=True)
        return path
    except Exception as err:  # noqa: BLE001
        print(f"[ecg-bridge] no se pudo guardar captura: {err}", flush=True)
        return None


async def measure_once() -> dict[str, Any]:
    global _patient_done, _wave_total, _hex_logged, _wave_t0
    global _wave_t_first, _wave_t_last, _packet_log

    with _lock:
        _wave_samples.clear()
        _wave_total = 0
        _wave_t0 = None
        _wave_t_first = None
        _wave_t_last = None
        _packet_log = []
        _patient_done = False
        _hex_logged = 0

    set_progress("connect", f"Conectando al MD100C_P ({TARGET_ADDRESS})…")
    deadline = time.monotonic() + (READ_TIMEOUT_MS / 1000.0)

    try:
        async with BleakClient(TARGET_ADDRESS, timeout=25.0) as client:
            if not client.is_connected:
                raise RuntimeError("No se pudo conectar al MD100C_P por Bluetooth.")

            set_progress(
                "measure",
                "Conectado. Capturando… ponga los dedos y manténgalos ~1.5 min.",
            )
            await _subscribe_all(client)
            await asyncio.sleep(0.8)
            await _write_activate(client)

            # Reloj de duración de sesión (cierre a 1.5 min).
            started = time.monotonic()
            last_tick = -1
            last_snap = -1
            while time.monotonic() < deadline:
                done = False
                with _lock:
                    done = _patient_done
                    n = _wave_total
                now = time.monotonic()
                elapsed = now - started

                if done:
                    # “Ya terminó” del paciente: cierra cuando el usuario lo pida.
                    with _lock:
                        _patient_done = False
                    break

                # Si no pulsan Ya terminó, completa solo al llegar a 1.5 min.
                if elapsed >= MIN_MEASURE_SEC and n >= MIN_WAVE_POINTS:
                    set_progress(
                        "measure",
                        f"Trazado listo ({n} puntos, {int(elapsed)} s). Cerrando…",
                    )
                    break

                sec = int(elapsed)
                if sec != last_tick and (sec % 5 == 0 or sec < 3):
                    last_tick = sec
                    tip = (
                        "Mantenga los dedos en las placas."
                        if n >= 8
                        else "Ponga los dedos en las placas."
                    )
                    set_progress(
                        "measure",
                        f"Capturando… {sec}/{int(MIN_MEASURE_SEC)} s. {tip}",
                    )

                # Snapshot cada 15 s para ver cómo va saliendo la onda.
                snap_bucket = int(elapsed // 15)
                if snap_bucket > 0 and snap_bucket != last_snap and n >= 30:
                    last_snap = snap_bucket
                    with _lock:
                        snap_wave = list(_wave_samples)
                        snap_total = _wave_total
                        snap_rate = _compute_sample_rate_hz(snap_total)
                        snap_packets = list(_packet_log[-200:])
                    _save_capture(
                        snap_wave,
                        snap_total,
                        snap_rate,
                        snap_packets,
                        kind=f"snap{snap_bucket * 15}s",
                    )

                await asyncio.sleep(0.25)
            else:
                raise RuntimeError(
                    "El MD100C_P tardó demasiado. Enciéndalo, dedos en las placas y toque Ya terminó."
                )

            with _lock:
                wave = list(_wave_samples)
                total = _wave_total
                rate = _compute_sample_rate_hz(total)
                packets = list(_packet_log)

            if total < MIN_WAVE_POINTS:
                raise RuntimeError(
                    "Trazado insuficiente del MD100C_P. "
                    "Mantenga los dedos firmes en las placas ~1.5 min y toque Ya terminó."
                )

            capture_path = _save_capture(wave, total, rate, packets)
            rhythm = "Trazado ECG registrado (MD100C_P)"
            set_progress("idle", f"{rhythm} · {total} puntos")
            out: dict[str, Any] = {
                "ok": True,
                "rhythm": rhythm,
                "wavePoints": total,
                "wave": wave[-WAVE_PROGRESS_POINTS:],
                "source": "md100c_p",
                "address": TARGET_ADDRESS,
            }
            if rate is not None:
                out["sampleRateHz"] = rate
            if capture_path:
                out["capturePath"] = capture_path
            return out
    except Exception as err:
        msg = str(err) or err.__class__.__name__
        if "not found" in msg.lower() or "could not" in msg.lower() or "failed to connect" in msg.lower():
            msg = (
                f"No se encontró el MD100C_P ({TARGET_ADDRESS}). "
                "Enciéndalo cerca de la PC, con Bluetooth activo, e intente de nuevo."
            )
        set_progress("idle", msg)
        raise RuntimeError(msg) from err


def run_measure_sync() -> dict[str, Any]:
    if _loop is None:
        raise RuntimeError("El bucle BLE no está listo.")
    fut = asyncio.run_coroutine_threadsafe(measure_once(), _loop)
    return fut.result(timeout=(READ_TIMEOUT_MS / 1000.0) + 30)


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt: str, *args: Any) -> None:
        print(f"[ecg-bridge] {self.address_string()} - {fmt % args}")

    def _send(self, status: int, body: dict[str, Any]) -> None:
        raw = json.dumps(body, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET,POST,OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.end_headers()
        self.wfile.write(raw)

    def _read_json(self) -> dict[str, Any]:
        length = int(self.headers.get("Content-Length") or "0")
        if length <= 0:
            return {}
        try:
            return json.loads(self.rfile.read(length).decode("utf-8") or "{}")
        except Exception:
            return {}

    def do_OPTIONS(self) -> None:  # noqa: N802
        self._send(204, {})

    def do_GET(self) -> None:  # noqa: N802
        path = urlparse(self.path).path
        if path == "/health":
            self._send(
                200,
                {
                    "ok": True,
                    "device": "md100c_p",
                    "address": TARGET_ADDRESS,
                    **get_progress(),
                },
            )
            return
        if path == "/progress":
            self._send(200, {"ok": True, **get_progress()})
            return
        self._send(404, {"ok": False, "error": "Not found"})

    def do_POST(self) -> None:  # noqa: N802
        global _patient_done, _reading

        parsed = urlparse(self.path)
        path = parsed.path
        qs = parse_qs(parsed.query)
        body = self._read_json()

        if path == "/continue":
            with _lock:
                _patient_done = True
            set_progress("measure", "Cerrando medición…")
            self._send(200, {"ok": True})
            return

        if path == "/read":
            simulate = qs.get("simulate", ["0"])[0] == "1" or body.get("simulate") is True
            if simulate:
                # Ritmo sinusal (P–QRS–T) tipo papel “NORMAL SINUS RHYTHM”. ~72 lpm @ 60 Hz.
                def _lobe(t, center, half_w, amp):
                    d = abs(t - center)
                    if d >= half_w or half_w <= 0:
                        return 0.0
                    return amp * (math.sin((1.0 - d / half_w) * (math.pi / 2.0)) ** 2)

                synthetic = []
                sample_rate = 60.0
                bpm = 72.0
                spb = max(20, int(round((60.0 / bpm) * sample_rate)))
                rr = spb / sample_rate
                t_r = min(0.3, rr * 0.34)
                t_p, t_q, t_s, t_t = t_r - 0.18, t_r - 0.022, t_r + 0.028, t_r + 0.24
                for i in range(5400):
                    t = (i % spb) / sample_rate
                    y = 512.0
                    y += _lobe(t, t_p, 0.05, 28.0)
                    y -= _lobe(t, t_q, 0.012, 22.0)
                    y += _lobe(t, t_r, 0.018, 240.0)
                    y -= _lobe(t, t_s, 0.022, 95.0)
                    y += _lobe(t, t_t, 0.1, 58.0)
                    synthetic.append(int(round(y)))
                self._send(
                    200,
                    {
                        "ok": True,
                        "rhythm": "Trazado ECG registrado (MD100C_P)",
                        "wavePoints": len(synthetic),
                        "wave": synthetic,
                        "source": "md100c_p",
                        "simulated": True,
                    },
                )
                return

            with _lock:
                if _reading:
                    self._send(409, {"ok": False, "error": "Ya hay una lectura de ECG en curso."})
                    return
                _reading = True

            try:
                result = run_measure_sync()
                self._send(200, result)
            except Exception as err:
                self._send(503, {"ok": False, "error": str(err)})
            finally:
                with _lock:
                    _reading = False
            return

        self._send(404, {"ok": False, "error": "Not found"})


def start_asyncio_loop() -> None:
    global _loop
    _loop = asyncio.new_event_loop()
    asyncio.set_event_loop(_loop)
    _loop.run_forever()


def main() -> None:
    t = threading.Thread(target=start_asyncio_loop, name="ble-loop", daemon=True)
    t.start()
    for _ in range(50):
        if _loop is not None:
            break
        time.sleep(0.05)

    server = ThreadingHTTPServer((HOST, PORT), Handler)
    print(
        f"[ecg-bridge] MD100C_P onda BLE http://{HOST}:{PORT} address={TARGET_ADDRESS} (FC = oxímetro)",
        flush=True,
    )
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
        if _loop is not None:
            _loop.call_soon_threadsafe(_loop.stop)


if __name__ == "__main__":
    main()
