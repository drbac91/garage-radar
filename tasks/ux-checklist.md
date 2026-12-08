# Checklist de UX y prueba final (T5.5 + cierre del plan v2)

Recorrido hecho el 08/12/2026 con `node tests/recorrido.mjs`: pantalla de iPhone (390×844, Retina), demo con datos de prueba, reloj fijo al 05/11/2026. Capturas en `tasks/screenshots/`. Los chequeos medibles están en `tasks/screenshots/checks.json`. Ninguna pantalla desborda a lo ancho, no hay errores de consola y el aviso de *Deshacer* no tapa la barra inferior ni el botón +.

## 1. Recorrido automático (demo)

| # | Pantalla | Estado | Evidencia / nota |
|---|---|---|---|
| 1 | Resumen vacío | ok | `01-resumen-vacio.png`: guía a "Cargar la última vez" y a agregar el seguro como recurrente. |
| 2 | Vencimientos vacío | ok | `02-vencimientos-vacio.png` |
| 3 | Carga inicial (onboarding) | ok | `03-onboarding.png`: un ítem por vez, con "No sé" y "No aplica". |
| 4 | Importar respaldo JSON | ok | `04-importar-respaldo-preview.png`: leídas, válidas y nuevas por sección. |
| 5 | Importar Wallet | ok (corregido) | `05-importar-wallet-preview.png`: muestra "cuota de may 2026" y "ajuste". La casilla de las filas dudosas medía 13 px: ahora 20 px, igual que el resto de la app. |
| 6 | Resumen con datos | ok | `06-resumen.png`: encabezado "KM ESTIMADOS ≈215.834 km". El nombre del auto se corta con "…" para dejarle lugar. |
| 7 | Vencimientos con datos | ok | `07-vencimientos.png`: neumáticos en rojo por km estimado. |
| 8 | Cargas | ok | `08-cargas.png` |
| 9 | Gastos | ok | `09-gastos.png`: etiquetas "SEGURO · MAY 2026 · AJUSTE". |
| 10 | Métricas | ok | `10-metricas.png` |
| 11 | Ajustes | ok | `11-ajustes.png`: pagos recurrentes arriba, con Historial y Editar. |
| 12 | Registrar pago del seguro | ok | `12-registrar-pago.png`: precarga el monto anterior y muestra la variación. |
| 13 | Historial del seguro | ok | `13-historial-recurrente.png`: ajuste acumulado +15,7 % y gráfico. |
| 14 | Botón + | ok | `14-registrar-rapido.png` |
| 15 | Nueva carga | ok | `15-nueva-carga.png` |
| 16 | Actualizar km | ok | `16-actualizar-km.png`: un campo, precargado con el estimado. |
| 17 | Borrar con Deshacer | ok | `17-borrar-deshacer.png`: el aviso queda por encima de la barra y del +. |
| 18 | Deshacer | ok | `18-sin-conexion-pendiente.png`: "Listo, no se borró" y el gasto vuelve. |
| 19 | Error al guardar | ok | `19-error-escritura.png`: punto rojo, texto en el encabezado y aviso fijo con la causa. |

**Para tener en cuenta (no son errores):**
- Si importás pagos de patente desde Wallet sin haber creado la patente como pago recurrente, los pagos quedan guardados y el botón "Agregar patente como pago recurrente" sigue apareciendo. Al crearla, los toma solos.
- En el archivo de prueba hay dos pagos de patente iguales el mismo día: el segundo entra como *ajuste*. Si en tu Wallet hay un duplicado así, borralo desde Gastos después de importar.

**No probado en el recorrido automático (lo hacés vos en el iPhone):**
- Selectores nativos de fecha y mes: en el navegador de prueba salen en inglés; en el iPhone salen en castellano.
- "Sin conexión · hay cambios pendientes": en demo el encabezado prioriza el aviso de demo.
- Login real con Google, Firestore, reglas nuevas y la CSP (desde la nube no se llega a Firebase).
- Pulgar y zona segura reales (notch, barra de inicio), y el service worker.

## 2. Probar todo junto en el iPhone (después del merge)

**Antes del merge**
- [ ] Exportar un respaldo desde la app actual (Ajustes → Exportar). Va a bajar con el nombre viejo `autolog-backup-…`; la versión nueva lo sigue aceptando.

**Después del merge** (cerrá y abrí la app dos veces para que el service worker tome la versión nueva)
- [ ] Ingresar con Google. Si la pantalla queda en blanco o no abre el login, es la CSP: avisame (se desactiva borrando una línea).
- [ ] Publicar las reglas de Firestore con `tasks/guia-reglas.md` y verificar que cargás y editás un gasto sin error.
- [ ] El encabezado muestra los km; si tu última carga tiene más de 7 días, dice "Km estimados ≈…". Tocalo, actualizá los km y guardá.
- [ ] Ajustes → Importar Datos → `wallet_records (1).csv`: revisar la vista previa (pagos que ya estaban, nuevos, dudosos, cuota del mes siguiente) e importar.
- [ ] Ajustes → Pagos recurrentes → **Vincular pagos anteriores** (si aparece) y revisar el Historial del seguro.
- [ ] Vencimientos: el seguro y la patente muestran el período que toca pagar. Registrar un pago y ver la variación contra la cuota anterior.
- [ ] Borrar un gasto, tocar **Deshacer** y ver que vuelve. Borrar otro y esperar 5 s: queda borrado.
- [ ] Modo avión: cargar un gasto y ver "Sin conexión · hay cambios pendientes de sincronizar". Sacar el modo avión y ver que desaparece.
- [ ] Exportar un respaldo nuevo: baja como `garage-radar-backup-AAAA-MM-DD.json`.
- [ ] El aviso de Deshacer y el botón + se alcanzan con el pulgar y no tapan la barra inferior.
