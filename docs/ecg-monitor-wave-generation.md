# ECG del kiosko: de la señal cruda del MD100C_P al trazo en pantalla

Documento de referencia para MaindHealth (kiosko MD100C_P / ChoiceMMed).
Última actualización: 2026-12-01.

## 0. Política

**El cribado** usa siempre la señal medida, limpia con filtros de monitor (fase cero). Ahí no se inventa nada.

**La gráfica del paciente** se arma a partir de esa medición: cuando hay bastantes latidos parecidos, el promedio de esos latidos reales (plantilla representativa, práctica habitual en electrocardiógrafos digitales / AHA). Si el trazo está ruidoso, se dibuja un P–QRS–T a ritmo regular con la FC del RR mediano medido (o del oxímetro). No se ancla a cada R ruidoso: eso dibuja una onda irregular fea. No es un ECG diagnóstico de 12 derivaciones; el aviso en pantalla lo dice.

La única onda totalmente inventada es el enlace «Simular lectura (modo demo)», rotulada «DEMO · onda simulada (no es del paciente)».

## 1. Qué entrega el aparato (protocolo BLE verificado)

Verificado reproduciendo las 10 capturas del 2026-12-01 guardadas en `tools/ecg-bridge/captures/`: todas las tramas pasan el checksum (0 errores, 0 tramas huérfanas).

- Cada trama de onda viaja en dos notificaciones de 20 bytes, ~11.4 tramas por segundo:
  - **H**: `55 AA 22 22 00` + 15 bytes de muestras.
  - **D**: 18 bytes de muestras + 1 byte de estado + 1 byte de checksum.
- Checksum = suma de los bytes de la trama (del índice 2 al penúltimo) módulo 256.
- Las muestras van **empaquetadas a 12 bits, dos por cada 3 bytes**:
  `A = (b0 << 4) | (b1 >> 4)`, `B = ((b1 & 0x0F) << 8) | b2`.
- 22 muestras por trama → **250 Hz** (medido: 250.1 Hz; la ficha de la familia MD100 dice 250 Hz y banda 0.5–75 Hz).
- Rieles del ADC con los dedos fuera de las placas: 728 y 3368.
- Sin contacto el aparato avisa (`55 AA 24 02 00 01 01 28`) y **deja de transmitir**; al volver avisa (`55 AA 24 02 00 00 01 27`) y reanuda.
- El byte de estado parece ser la FC que calcula el propio aparato (70 lpm cuando el RR visible es 0.85 s). Se guarda en la captura como referencia; el kiosko no lo usa.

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

Arma cada trama H+D, valida el checksum (trama mala = se descarta entera), desempaqueta a 12 bits y entrega **cuentas crudas del ADC a 250 Hz** con `waveFormat: "adc12"`. No filtra nada. Si faltan muestras respecto al reloj (pausa por falta de contacto), rellena ese tiempo con ceros para no encoger el eje de tiempo; el kiosko los trata como «sin contacto».

### 3.2 Limpieza (`src/lib/kiosk/ecg-preprocess.ts` → `cleanEcgSignal`)

1. **Sin contacto**: solo un riel sostenido (0.4 s o más: dedos fuera, o ceros de una pausa de transmisión) sale como hueco (`NaN`), más 40 ms de recuperación del amplificador. Un recorte breve —el ADC toca el riel también con los dedos puestos— se repara y no se anuncia como «sin contacto».
2. **Pasa-altas 0.67 Hz**, Butterworth orden 2, fase cero → quita la deriva de línea base sin deformar el ST (AHA 2007).
3. **Notch 60 Hz** (Q = 30), fase cero → red eléctrica.
4. **Pasa-bajas 40 Hz**, Butterworth orden 4, fase cero → ruido muscular (banda de monitor IEC 60601-2-27).

Fase cero = pasada ida y vuelta con extensión impar en los bordes (lo mismo que `scipy.signal.sosfiltfilt`). La frecuencia de diseño se corrige para que el −3 dB del conjunto quede en el corte nominal. La implementación se comparó contra SciPy sobre las capturas reales: diferencia RMS de 0.03–0.25 cuentas frente a señales de 74–219 cuentas RMS.

### 3.3 Latidos y calidad (`src/lib/kiosk/ecg-wave-screen.ts`)

- `detectQrs`: Pan–Tompkins completo sobre la banda 5–15 Hz; el pico R se ubica después en la señal limpia (± 80 ms), con polaridad por mayoría (los dedos pueden ir al revés).
- `scanEcgWindows` / `selectBestEcgWindow`: ventanas de 10 s cada 0.5 s; una ventana es **aceptable** si cumple las reglas de factibilidad de Orphanidou, no tiene huecos y su correlación latido-plantilla es ≥ 0.66.
- `analyzeEcgWave`: la FC y las banderas de ritmo salen **solo de los tramos aceptables**. Si no hay ninguno, no se da FC (`low_confidence`, «trazado con movimiento, sin FC confiable»): con puro artefacto el detector contaría sacudidas como latidos y saldría una «taquicardia» falsa.

### 3.4 Pantalla (`buildMeasuredRhythmWave` / `buildLiveMeasuredRhythmWave`)

- **En vivo** (4 s) y **al terminar** (10 s): la gráfica no es el trazo crudo ruidoso. Se reconstruye con `buildMeasuredRhythmWave` sobre la señal limpia:
  1. Si SQI ≥ 0.7 y ≥ 5 latidos → promedio (mediana) de latidos reales en cada R bueno.
  2. Si no → P–QRS–T a ritmo regular con la FC del RR mediano (o oxímetro / 72).
- El cribado (`analyzeEcgWave`) sigue mirando la señal limpia del sensor, no esta reconstrucción.
- `EcgWaveform` dibuja las muestras; si hay más muestras que pixeles conserva mín/máx por columna.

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

Con las manos quietas, el trazo limpio muestra QRS reales y regulares, y la FC estimada coincide con la del propio aparato (72 vs 70 lpm, 69 vs 69 lpm en las capturas del 2026-12-01). Cuando hay movimiento o temblor, el artefacto ocupa la misma banda que el ECG (0.67–10 Hz) y ningún filtro legítimo lo separa. La mejora ahí es de contacto: dedos firmes, manos apoyadas, sin hablar. Por eso el kiosko avisa en vivo, muestra el mejor tramo y no inventa una FC cuando ningún tramo es confiable.

El lead de dedos equivale aproximadamente a una derivación I. No es un ECG de 12 derivaciones ni un diagnóstico; la FC oficial sigue siendo la del oxímetro.
