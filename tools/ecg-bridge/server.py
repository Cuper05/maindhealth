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
READ_TIMEOUT_MS = int(os.environ.get("ECG_READ_TIMEOUT_MS", "150000"))
# Segundos de captura UNA VEZ que la señal está estable (no desde la conexión).
MIN_MEASURE_SEC = float(os.environ.get("ECG_MIN_MEASURE_SEC", "30"))
# Debe verse estable este tiempo continuo antes de arrancar el reloj de 30 s.
STABLE_CONFIRM_SEC = float(os.environ.get("ECG_STABLE_CONFIRM_SEC", "1.5"))
# Alineado al mínimo de cribado (~90 pts post-strip) para no cerrar con buffers inútiles.
MIN_WAVE_POINTS = int(os.environ.get("ECG_MIN_WAVE_POINTS", "90"))
HEX_LOG_LIMIT = int(os.environ.get("ECG_HEX_LOG_LIMIT", "80"))
# Más buffer: tras filtrar el ~34 quedan ~mitad de puntos para el cribado.
WAVE_BUFFER_MAX = int(os.environ.get("ECG_WAVE_BUFFER_MAX", "900"))
WAVE_PROGRESS_POINTS = int(os.environ.get("ECG_WAVE_PROGRESS_POINTS", "600"))

# Comandos de activación (mismos que ecg.py / script de estación).
ACTIVATE_COMMANDS = [
    bytes([0x01, 0x00]),
    bytes([0x55, 0xAA, 0x20, 0x00, 0x00, 0x00, 0x20]),
]

_lock = threading.Lock()
_progress: dict[str, Any] = {"phase": "idle", "message": "Listo", "device": "md100c_p"}
_patient_done = False
_reading = False
_loop: asyncio.AbstractEventLoop | None = None
_wave_samples: deque[int] = deque(maxlen=WAVE_BUFFER_MAX)
_wave_total = 0
_hex_logged = 0
_wave_t0: float | None = None


def set_progress(phase: str, message: str) -> None:
    with _lock:
        _progress["phase"] = phase
        _progress["message"] = message
        _progress["device"] = "md100c_p"
        _progress["wavePoints"] = _wave_total
        if _wave_t0 is not None and _wave_total > 8:
            elapsed = max(0.25, time.monotonic() - _wave_t0)
            _progress["sampleRateHz"] = round(_wave_total / elapsed, 1)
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


def _wave_looks_stable(wave: list[int], recent_growth: int) -> bool:
    """Heurística local: hay flujo reciente y amplitud útil (no plana / no silencio)."""
    if recent_growth < 3:
        return False
    if len(wave) < 48:
        return False
    tail = wave[-min(80, len(wave)) :]
    span = max(tail) - min(tail)
    if span < 8:
        return False
    mean = sum(tail) / len(tail)
    var = sum((x - mean) ** 2 for x in tail) / len(tail)
    return var >= 2.0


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


def extract_wave_points(data: bytes) -> list[int]:
    """
    Onda ChoiceMMed BLE (MD100C_P):

    Trama 16 bytes: 0x01 + cinco muestras [LO, HI, FLAG].
    Amplitud = LO | (HI << 8). FLAG se ignora.
    Luego se elimina el constante ~34 intercalado (si aparece).

    Fallback (ecg.py): un punto en data[3] si 30..200 (y != 34 puro de relleno).
    """
    if not data:
        return []

    if data[0] == 0x01 and len(data) >= 16:
        pts: list[int] = []
        # 5 triplets caben en 16 bytes (offsets 1,4,7,10,13).
        for i in range(1, 16, 3):
            if i + 1 >= len(data):
                break
            lo = int(data[i])
            hi = int(data[i + 1])
            pts.append(lo | (hi << 8))
        pts = _strip_protocol_constant(pts)
        if len(pts) >= 2:
            return pts

    # Fallback exacto de ecg.py (omite la constante típica 34).
    if len(data) >= 4:
        value = int(data[3])
        if 30 <= value <= 200 and value != 34:
            return [value]
    return []


def _log_hex(data: bytes, note: str = "") -> None:
    global _hex_logged
    if _hex_logged >= HEX_LOG_LIMIT:
        return
    _hex_logged += 1
    hx = data.hex(" ")
    print(f"[ecg-bridge] BLE#{_hex_logged} len={len(data)} {note}[{hx}]", flush=True)


def notification_handler(_sender: Any, data: bytearray) -> None:
    global _wave_total, _wave_t0
    raw = bytes(data)
    points = extract_wave_points(raw)
    note = f"wave+{len(points)} " if points else ""
    _log_hex(raw, note)

    if not points:
        return

    with _lock:
        if _wave_t0 is None:
            _wave_t0 = time.monotonic()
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


async def measure_once() -> dict[str, Any]:
    global _patient_done, _wave_total, _hex_logged, _wave_t0

    with _lock:
        _wave_samples.clear()
        _wave_total = 0
        _wave_t0 = None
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
                "Conectado. Coloque los dedos; los 30 s empiezan cuando la señal esté estable.",
            )
            await _subscribe_all(client)
            await asyncio.sleep(0.8)
            await _write_activate(client)

            started = time.monotonic()
            last_tick = -1
            last_n = 0
            candidate_stable_since: float | None = None
            measure_stable_since: float | None = None
            unstable_since: float | None = None
            while time.monotonic() < deadline:
                done = False
                with _lock:
                    done = _patient_done
                    n = _wave_total
                    wave_snap = list(_wave_samples)
                now = time.monotonic()
                recent_growth = max(0, n - last_n)
                last_n = n
                elapsed_total = now - started
                tick = int(elapsed_total)

                if done:
                    with _lock:
                        _patient_done = False
                    break

                looks_ok = _wave_looks_stable(wave_snap, recent_growth)

                if measure_stable_since is None:
                    # Aún no arrancó el reloj de 30 s: esperar señal estable continua.
                    if looks_ok:
                        if candidate_stable_since is None:
                            candidate_stable_since = now
                        elif now - candidate_stable_since >= STABLE_CONFIRM_SEC:
                            # Arranca captura limpia desde señal estable.
                            with _lock:
                                _wave_samples.clear()
                                _wave_total = 0
                                _wave_t0 = time.monotonic()
                            last_n = 0
                            measure_stable_since = now
                            unstable_since = None
                            set_progress(
                                "measure",
                                "Señal estable. Capturando 30 s… mantenga los dedos.",
                            )
                    else:
                        candidate_stable_since = None
                        if tick != last_tick and tick % 3 == 0:
                            last_tick = tick
                            set_progress(
                                "measure",
                                "Esperando señal estable… presione dedos con firmeza.",
                            )
                else:
                    if looks_ok:
                        unstable_since = None
                    else:
                        if unstable_since is None:
                            unstable_since = now
                        elif now - unstable_since >= 2.0:
                            # Perdió contacto ~2 s: reinicia los 30 s.
                            measure_stable_since = None
                            candidate_stable_since = None
                            unstable_since = None
                            set_progress(
                                "measure",
                                "Señal inestable — recoloque dedos; los 30 s se reinician.",
                            )
                            await asyncio.sleep(0.25)
                            continue

                    if measure_stable_since is None:
                        await asyncio.sleep(0.25)
                        continue

                    stable_elapsed = now - measure_stable_since
                    if stable_elapsed >= MIN_MEASURE_SEC and n >= MIN_WAVE_POINTS:
                        set_progress(
                            "measure",
                            f"Trazado listo ({n} puntos, {int(stable_elapsed)} s estables). Cerrando…",
                        )
                        break

                    sec = int(stable_elapsed)
                    if sec != last_tick and (sec % 5 == 0 or sec < 3):
                        last_tick = sec
                        set_progress(
                            "measure",
                            f"Señal estable… {sec}/{int(MIN_MEASURE_SEC)} s. Mantenga los dedos.",
                        )

                await asyncio.sleep(0.25)
            else:
                raise RuntimeError(
                    "El MD100C_P tardó demasiado. Enciéndalo, dedos en las placas y toque Ya terminó."
                )

            with _lock:
                wave = list(_wave_samples)
                total = _wave_total
                rate = None
                if _wave_t0 is not None and total > 8:
                    elapsed = max(0.25, time.monotonic() - _wave_t0)
                    rate = round(total / elapsed, 1)

            if total < MIN_WAVE_POINTS:
                raise RuntimeError(
                    "Trazado insuficiente del MD100C_P. "
                    "Mantenga los dedos firmes en las placas ~30 s y toque Ya terminó."
                )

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
                # Ritmo sinusal (P–QRS–T) tipo papel ECG educativo. ~72 lpm @ 60 Hz.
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
                t_r = min(0.28, rr * 0.32)
                t_p, t_q, t_s, t_t = t_r - 0.16, t_r - 0.025, t_r + 0.03, t_r + 0.22
                for i in range(480):
                    t = (i % spb) / sample_rate
                    y = 512.0 + 2.5 * math.sin(i / 55.0)
                    y += _lobe(t, t_p, 0.045, 36.0)
                    y -= _lobe(t, t_q, 0.018, 42.0)
                    y += _lobe(t, t_r, 0.028, 220.0)
                    y -= _lobe(t, t_s, 0.024, 62.0)
                    y += _lobe(t, t_t, 0.09, 64.0)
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
