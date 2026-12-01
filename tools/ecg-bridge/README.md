# Puente ECG → MaindHealth (estación)

Servicio local en `http://127.0.0.1:3928`.

## Equipo

**MD100C_P** por Bluetooth LE.

- MAC fija de esta estación: `FB:1E:E4:A4:03:00`
- Comandos de activación (del script de prueba / `ecg.py`):
  - `01 00`
  - `55 AA 20 00 00 00 20`
- Entrega la **onda cruda** (`wave`, cuentas ADC 12 bits a **~250 Hz BLE**, `waveFormat: "adc12"`): últimos 20 s en `GET /progress` y la medición completa en `POST /read`.
- Aquí **no se filtra ni se genera nada**. La limpieza (0.67–40 Hz + notch 60 Hz, banda del manual MD100C) vive en `src/lib/kiosk/ecg-preprocess.ts`.
- La FC oficial la toma el oxímetro CMS50D+. El byte de estado del aparato (`deviceHr`) es solo diagnóstico.
- Mínimo de éxito: ≥30 s de muestras con contacto (no-riel), tipificado al registro de 30 s del manual.
- Si ya hay una lectura, `POST /read` (o `POST /cancel`) **cancela** la anterior y deja empezar otra: no responde 409 «en curso».

### Decodificación de onda (verificada contra capturas reales)

1. Cada trama son dos notificaciones BLE de 20 B, ~11.4 tramas/s: `55 AA 22 22 00` + 15 B de muestras, luego 18 B de muestras + 1 B de estado + 1 B de checksum.
2. Checksum = suma de los bytes de la trama (índice 2 al penúltimo) módulo 256. Checksum malo o mitad huérfana → se descarta (el reloj rellena el hueco).
3. Muestras de **12 bits, dos por cada 3 bytes**: `A = (b0 << 4) | (b1 >> 4)`, `B = ((b1 & 0x0F) << 8) | b2` → 22 muestras/trama ≈ **250 Hz BLE** (manual cita ADC 500 Hz interno; no confundir).
4. Dedos fuera: rieles **728 / 3368**; el aparato deja de transmitir (`55 AA 24 02 00 01 …`). **Todo** hueco de reloj se rellena con ceros.
5. Contacto: firme **sin apretar**, brazos relajados (manual ChoiceMMed).

Detalle, fuentes y pruebas: `docs/ecg-monitor-wave-generation.md`.

## Una sola vez

```bat
1-instalar-python-bleak.bat
```

Requiere Python 3 y el paquete `bleak`. Bluetooth de la PC encendido.

## Uso en kiosko

1. Encender el MD100C_P cerca de la estación
2. Tocar **Leer electrocardiograma**
3. Dedos firmes en las placas ~1.5 min, manos apoyadas y sin hablar (ver onda en pantalla)
4. Tocar **Ya terminó**

## Arranque

Va en `tools\station-bridges`. Manual:

```bat
cd tools\ecg-bridge
node server.mjs
```

Variable opcional: `ECG_MD100C_ADDRESS` (por defecto la MAC fija de arriba).

## Captura automática (siempre on)

Cada medición guarda JSON en `captures/` (`ecg-final-*.json`, snapshots cada 15 s, y `latest.json`).

```bat
node analizar-captura.mjs
node capturar-sesion.mjs --seconds 100
capturar-con-hex.bat
```

`ECG_CAPTURE=0` apaga el guardado. `ECG_CAPTURE_HEX=0` guarda onda sin hex BLE.
