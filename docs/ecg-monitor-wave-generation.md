# ECG del kiosko: de la señal cruda del MD100C_P al trazo en pantalla

Documento de referencia para MaindHealth (kiosko MD100C_P / ChoiceMMed).
Última actualización: 2026-12-01.

## 0. Política

**El cribado** usa siempre la señal medida, limpia con filtros de monitor (fase cero). Ahí no se inventa nada.

**Límite:** 1 derivación en dedos secos **no diagnostica** (ACC/AHA 2023; VITAL-AF/SAFER: cribado 1L sugiere revisión, no sustituye ECG clínico).

**Cribado** = señal monitor limpia (0.67–40 Hz). **Pantalla** = siempre limpia basura del MD100C_P (`cleanEcgForDisplay`: relleno de blinks + **1–18 Hz** + suavizado) y redibuja con complejo mediano AHA o paced. No se oculta la onda con INOP. Cruce SpO₂ · FC ECG · FC aparato (si SQI ≥ 0.66). Demo sigue inventada y rotulada.

**Aceptación (paso 1, gate duro):** se rechaza `poor` / `poor_signal` / `low_confidence` / sin FC ECG / lead-off &gt; **20 %** / &lt; 30 s útiles / tramo continuo &lt; 8 s / **SQI &lt; 0.66** / **tramos confiables &lt; 8 s** (`assessEcgCaptureAcceptability`). La FC del byte del MD100C **no** bloquea (solo flag `device_hr_mismatch`): miente aunque el contacto sea bueno. La UI nunca muestra «Kalman»; pantalla = ensemble/paced rotulado como cribado no diagnóstico.

## 1. Qué entrega el aparato (protocolo BLE verificado)

Verificado con capturas 2026-12-01 en `tools/ecg-bridge/captures/` (checksums OK).

| Fuente | Sample rate | Banda | Notas |
|---|---|---|---|
| Stream BLE medido (nuestras capturas) | **249–252 Hz** | — | 22 muestras/trama × ~11.4 Hz |
| Manual MD100C / Pro (FCC WWIMD100C) | ADC **500 Hz** | **0.67–40 Hz** | Registro offline 30 s; “DO NOT press firmly” |
| Ficha India MD100C | **250 Hz** | 0.67–40 Hz | Coincide con BLE |

Conclusión: el **stream BLE es ~250 Hz** (no cambies a 500 Hz). El “500 Hz” del manual es ADC/HR interno. Nuestros filtros 0.67–40 Hz coinciden con la banda del fabricante.

- Trama: **H** `55 AA 22 22 00` + 15 B; **D** 18 B + 1 B estado + checksum.
- Checksum = `sum(frame[2:-1]) & 0xFF`. Huérfanos / checksum malo → se descartan; el reloj rellena el hueco (no se comprime el eje).
- Empaque 12 bits: `A = (b0 << 4) | (b1 >> 4)`, `B = ((b1 & 0x0F) << 8) | b2`.
- Rieles sin contacto: **728 / 3368**. Pausa TX: `55 AA 24 02 00 01…` / reanuda `…00 00…`.
- Byte de estado (`deviceHr`): solo captura; **no es FC oficial** (en ruido da valores absurdos).

### El error que había

El decodificador anterior tomaba un byte de cada tres. Eso equivale a quedarse con los 8 bits altos de **una de cada dos muestras**: se tiraba la mitad de las muestras y 4 de los 12 bits de resolución, y además se reportaba una tasa de muestreo equivocada (~125 Hz, y antes ~60 Hz). Con eso el QRS —que dura unos 80–100 ms— quedaba mal muestreado y cualquier filtro posterior trabajaba con las frecuencias corridas.

## 2. Cómo limpian la señal los monitores (lo investigado)

| Fuente | Qué establece |
|---|---|
| AHA/ACCF/HRS 2007, Kligfield et al., *Circulation* — [doi:10.1161/CIRCULATIONAHA.106.180200](https://www.ahajournals.org/doi/10.1161/circulationaha.106.180200) | Corte bajo de 0.05 Hz para filtros convencionales; puede subirse hasta **0.67 Hz** si el filtro es digital lineal **sin distorsión de fase** (pasada ida y vuelta). Corte alto ≥150 Hz para ECG diagnóstico. |
| IEC 60601-2-27 (monitores de ECG); resumen en [MEDTEQ, *ECG filters*](https://www.medteq.net/article/2017/4/1/ecg-filters) | Respuesta en frecuencia de monitorización 0.67–40 Hz. |
| Manuales de monitores de paciente (EDAN iM20, Mindray serie N) | Modos de filtro: «Diagnóstico» 0.05–150 Hz, «Monitor» 0.5–40 Hz, «Cirugía» 1–20 Hz, más filtro de red de 50/60 Hz. |
| NeuroKit2, `ecg_clean` — [documentación](https://neuropsychology.github.io/NeuroKit/functions/ecg.html) | Referencia de software abierto: pasa-altas Butterworth 0.5 Hz + filtro de red; variante BioSPPy FIR 0.67–45 Hz. Todas de fase cero (`filtfilt`). |
| Pan & Tompkins 1985, *IEEE TBME* — [PDF](https://people.ece.cornell.edu/land/courses/ece5030/labs/s2014/Pan_Tompkins.pdf) | Detección de QRS en tiempo real: pasa-banda 5–15 Hz, derivada, cuadrado, integración en ventana de 150 ms, umbrales adaptativos de señal y ruido, refractario de 200 ms, descarte de onda T y búsqueda hacia atrás. |
| Orphanidou et al. 2015, *IEEE JBHI* | Índice de calidad para ECG de wearables: reglas de factibilidad (FC 40–180, ningún hueco RR > 3 s, RR máx/mín < 2.2) y correlación media de cada latido con la plantilla del tramo ≥ 0.66. |
| Li, Mark & Clifford 2008 — [PMC2259026](https://pmc.ncbi.nlm.nih.gov/articles/PMC2259026/) | Índices de calidad de señal por ventanas de 10 s (kSQI, bSQI). |
| Comparación de métodos de línea base — [PMC5361052](https://pmc.ncbi.nlm.nih.gov/articles/PMC5361052/) | Pasa-altas de fase cero frente a mediana en dos etapas (200 + 600 ms) y otros. |
| ChoiceMMed MD100 — [ficha](https://www.pulseoximeter.org/md100e.html) | 250 Hz, 0.5–75 Hz; advierte que piel seca y movimiento degradan la señal. |

Conclusión de la literatura: un monitor **no reconstruye** la onda. Digitaliza, quita deriva de línea base, quita la red eléctrica, limita el ruido muscular y dibuja. La forma P–QRS–T aparece sola cuando la señal es buena.

## 3. Tubería del kiosko

### 3.1 Bridge (`tools/ecg-bridge/server.py`)

Arma cada trama H+D, valida el checksum (mala o huérfana = se descarta), desempaqueta a 12 bits y entrega **cuentas crudas a 250 Hz BLE** (`waveFormat: "adc12"`). No filtra. **Todo** hueco de reloj (≥1 muestra) se rellena con ceros. Éxito exige ≥30 s de muestras no-riel (alineado al registro de 30 s del manual) además del auto-stop a ~90 s.

### 3.2 Limpieza (`src/lib/kiosk/ecg-preprocess.ts` → `cleanEcgSignal`)

1. **Sin contacto**: solo un riel sostenido (0.4 s o más: dedos fuera, o ceros de una pausa de transmisión) sale como hueco (`NaN`), más 40 ms de recuperación del amplificador. Un recorte breve —el ADC toca el riel también con los dedos puestos— se repara y no se anuncia como «sin contacto».
2. **Modo monitor** (default / cribado): HP **0.67 Hz** + notch **60 Hz** + LP **40 Hz**, fase cero (IEC 60601-2-27 / AHA).
3. **Modo cirugía** (`mode: "surgery"` o `narrowToSurgeryBand`): HP **1 Hz** + LP **20 Hz** (Mindray/EDAN Surgery / muscle filter). Solo pantalla cuando SQI &lt; 0.66.

Fase cero = pasada ida y vuelta con extensión impar en los bordes (lo mismo que `scipy.signal.sosfiltfilt`). La frecuencia de diseño se corrige para que el −3 dB del conjunto quede en el corte nominal. La implementación se comparó contra SciPy sobre las capturas reales: diferencia RMS de 0.03–0.25 cuentas frente a señales de 74–219 cuentas RMS.

### 3.3 Latidos y calidad (`src/lib/kiosk/ecg-wave-screen.ts`)

- `detectQrs`: Pan–Tompkins completo sobre la banda 5–15 Hz; el pico R se ubica después en la señal limpia (± 80 ms), con polaridad por mayoría (los dedos pueden ir al revés).
- `scanEcgWindows` / `selectBestEcgWindow`: ventanas de 10 s cada 0.5 s; una ventana es **aceptable** si cumple las reglas de factibilidad de Orphanidou, no tiene huecos y su correlación latido-plantilla es ≥ 0.66.
- `analyzeEcgWave`: la FC y las banderas de ritmo salen **solo de los tramos aceptables**. Si no hay ninguno, no se da FC (`low_confidence`, «trazado con movimiento, sin FC confiable»): con puro artefacto el detector contaría sacudidas como latidos y saldría una «taquicardia» falsa.

### 3.4 Pantalla (paciente) vs cribado

- **Cribado** (`analyzeEcgWave`): siempre sobre señal **monitor** 0.67–40 Hz. No usa cirugía ni plantillas.
- **Aviso en vivo** (`assessLiveEcgContact`): tip ámbar si el contacto es malo; **siempre se dibuja** la onda limpia (el sensor llega sucio; ocultarla no ayuda).
- **En vivo / final** (`selectLiveDisplayEcgStrip` / `selectDisplayEcgStrip`): `cleanEcgForDisplay` (blinks cortos + 1–18 Hz + media móvil) → **siempre** `buildMeasuredRhythmWave` (ensemble si SQI ≥ 0.38, si no paced al RR/SpO₂).
- Si `assessEcgCaptureAcceptability` falla → no se guarda como done (cribado), pero la pantalla ya mostró el trazo limpio.
- **Checklist de contacto** (manual ChoiceMMed): pasos de voz + tips (no apretar, humedecer si seco, quieto).
- `selectClinicalEcgStrip` / `selectLiveClinicalEcgStrip` siguen disponibles para revisión de la señal medida sin reconstruir.
- Cruce de fuentes en `analyzeEcgWave` (+ chips): SpO₂, FC ECG, FC aparato si SQI alto.

## 4. Lo que se probó sobre las capturas reales y se descartó

| Método | Resultado |
|---|---|
| Umbralizado wavelet (SWT sym4 / db6 / coif5, umbral universal) | En electrodo seco ayuda al ruido de **alta** frecuencia ([Frontiers 2024, dry-electrode DWT](https://www.frontiersin.org/journals/signal-processing/articles/10.3389/frsip.2024.1396077/full)). Sobre nuestras capturas con movimiento de dedos **no cambia** el cociente QRS/banda baja: el artefacto está en 0.5–10 Hz, no en los detalles finos. Descartado para este aparato. |
| Bandas más cerradas (0.67–25, 0.67–18, 1–25 «cirugía») | Bajan un poco el hiss >15 Hz; no recuperan morfología PQRST cuando domina el movimiento. |
| Filtro Hampel (despikes vs mediana local) | En la captura 10:42 recortó energía del QRS y empeoró QRS/banda-baja (0.48 → 0.42). Descartado. |
| Mediana en dos etapas para la línea base | Resultado parecido al pasa-altas, pero no lineal. Se dejó el pasa-altas. |
| Curtosis (kSQI) para elegir el mejor tramo | Un solo artefacto grande da curtosis alta. Se usa la correlación con plantilla. |
| Filtro de Kalman, plantillas ECGSYN, «interpretación sinusal» | Reconstrucciones, no la medición. Eliminados. |
| Deep learning / CNN para electrode motion | Requiere entrenamiento con ruido etiquetado y otra señal de referencia; no aplica al kiosko actual ([IEEE Access 2022](https://doi.org/10.1109/access.2022.3176971)). |
| Filtrado adaptativo con acelerómetro | Efectivo en wearables, pero el MD100C_P **no entrega** acelerometría ([revisión MA capacitivo, PMC11568998](https://pmc.ncbi.nlm.nih.gov/articles/PMC11568998/)). |

**Conclusión de la literatura y de las pruebas:** el artefacto de movimiento / contacto de electrodo seco **comparte banda con el ECG**. Los filtros lineales, wavelet de detalle fino y Hampel no pueden inventar un PQRST que no está en la medición. Lo que sí funciona es buen contacto (dedos firmes **sin apretar**, manos apoyadas) — en capturas así (p. ej. 08:47) el filtro de monitor ya muestra QRS reales.

## 5. Límite físico (lo que el software no arregla)

Con las manos quietas, el trazo limpio muestra QRS reales y regulares, y la FC estimada coincide con la del propio aparato (72 vs 70 lpm, 69 vs 69 lpm en las capturas del 2026-12-01). Cuando hay movimiento o temblor, el artefacto ocupa la misma banda que el ECG (0.67–10 Hz) y ningún filtro legítimo lo separa. La mejora ahí es de contacto: dedos firmes, manos apoyadas, sin hablar. Por eso el kiosko declara **INOP** en vivo (oculta la onda), rechaza la medición si no hay tramos confiables y no inventa una FC.

El lead de dedos equivale aproximadamente a una derivación I. No es un ECG de 12 derivaciones ni un diagnóstico; la FC oficial sigue siendo la del oxímetro.
