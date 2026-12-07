# ADR: importar Wallet sin duplicar (T3.1)

- **Estado:** aceptado (T3.1, sprint S3, 07/12/2026)
- **Contexto:** `tasks/plan.md` → "Formato CSV de Wallet"; `tasks/adr-recurrentes.md` (modelo de pagos); `tasks/adr-finanzas.md` (decisión 3: sin backfill).

## 1. Qué se lee

- **Detección:** es Wallet si el encabezado (sin BOM, en minúsculas) trae `category`, `amount`, `type` y `date`. Si no, se sigue tratando como Drivvo.
- **Separador:** el que más aparece en la línea del encabezado entre `;`, `,` y tab. `parseCSV(text, sep)` recibe el separador (por defecto `,`, así Drivvo no cambia).
- **Filas que cuentan:** `type` = `Gasto` / `Expense(s)` y `transfer` distinto de `true`. Ingresos y transferencias no se leen ni se informan como ignoradas: no son del auto.
- **Moneda:** solo `ARS`. Otra moneda se rechaza (motivo "moneda distinta de ARS").
- **Monto:** valor absoluto de `amount` (Wallet puede exportar los gastos en negativo). **Monto 0 o vacío se rechaza.**
- **`note` no se importa** (trae nombre y CUIT). `payee` va a `local`. `labels`, `account`, `payment_type` y `ref_currency_amount` se ignoran.

## 2. Fecha y período

Wallet guarda en UTC. Se pasa a hora de Argentina restando 3 horas (UTC−3 fijo, sin horario de verano desde 2009) y recién ahí se toma el día:

- `fecha` del gasto = fecha y hora locales (`2025-06-30T21:13:14`).
- Una fecha sin zona horaria se toma como UTC; una fecha sin hora ya es el día local (se guarda a las 12:00).
- `periodo` = mes de esa fecha local. `2025-07-01T00:13Z` → `2025-06-30` → período `2025-06`.

## 3. Mapeo de categorías

Por **nombre exacto** (sin mayúsculas ni tildes), nunca por "contiene": el export completo de Wallet trae `Seguros` (75 filas) e `Impuestos` (67) que no son del auto, y `Reembolsos (impuesto, compra)`.

| `category` (normalizada) | Recurrente | En la vista previa |
|---|---|---|
| `seguro`, `seguro del vehiculo`, `seguro de vehiculo`, `seguro automotor`, `vehicle insurance` | `seguro` | tildada |
| `patente`, `impuesto automotor`, `impuestos del vehiculo` | `patente` | tildada |
| `mensuales` | `seguro` | **dudosa: destildada**; Bryan elige cuáles entran |
| cualquier otra | — | ignorada; se informa la cantidad por categoría |

Cada fila que entra es un gasto `TRAMITES`, `tipo` = "Seguro" o "Patente", `origen: 'wallet'`, `recurrenteId`, `periodo`, `cubre: 1` y `clase` según §5.

## 4. ID determinista

`wl_` + `hash53(date | amount | category | ocurrencia)`, con `date`, `amount` y `category` **tal como vienen en el CSV** (recortados), y `ocurrencia` = número de vez que aparece esa misma terna en el archivo (1, 2, …). Así dos pagos idénticos el mismo instante no colapsan y reimportar el mismo archivo da los mismos IDs.

`payee` y `note` **no** entran en el hash: si Bryan corrige el destinatario en Wallet, la fila no se duplica.

## 5. Coincidencia con lo que ya está en la app

Un pago de Wallet **coincide** con un gasto existente si se cumplen las tres:

1. El gasto es del mismo recurrente: tiene ese `recurrenteId` (o `vencimientoId: 'seguro'`), o no tiene vínculo y su `tipo` contiene `seguro` o, para la patente, `patente` o `impuesto` (así "Impuestos" de Drivvo también se cruza; es más amplio que la expresión del recurrente porque acá además se exigen fecha y monto). Vale para cualquier origen: Drivvo, carga manual o Finanzas.
2. Fecha: `|día local de Wallet − día del gasto| ≤ 5`.
3. Monto: `|monto Wallet − monto gasto| ≤ 1 %` del monto de Wallet.

**Desempate (uno a uno):** se arman todos los pares posibles y se asignan de a uno, del más cercano al más lejano: menos días de diferencia, después menor diferencia de monto, después fecha e ID del gasto. Un gasto se usa una sola vez y un pago de Wallet también. Así, **dos pagos en la misma semana** con montos parecidos no se pisan: cada uno se queda con su par más cercano, y el que sobra entra como nuevo.

**Qué pasa con cada fila:**

| Caso | Acción | Escribe |
|---|---|---|
| El ID `wl_…` ya existe | ya está | nada |
| Coincide con un gasto sin `recurrenteId` | **vincular** | al gasto existente se le agregan `recurrenteId`, `periodo` (el de Wallet), `cubre: 1`, `clase`. Monto, fecha, tipo y origen no cambian |
| Coincide con un gasto que ya tiene `recurrenteId` | ya está | nada (por eso reimportar después de vincular no hace nada) |
| No coincide | **nueva** | gasto `wl_…` |

**Período y `clase`** (`asignarPeriodos`, en orden de fecha):

1. Si el período (mes local) todavía no tiene cuota del recurrente, en la app o antes en el archivo: **cuota** de ese mes.
2. Si ya tiene, el recurrente es mensual (seguro), el monto es al menos la mitad de esa cuota y el **mes siguiente** queda libre (sin cuota en la app ni otro pago de al menos la mitad más adelante en el archivo): **cuota del mes siguiente**, pagada antes. Es el caso real del 30/06/2025 a la noche (julio) y del 31/07/2024 (agosto).
3. En cualquier otro caso: **ajuste**. Suma al gasto, pero no cubre el período dos veces ni entra en la variación. Casos reales: feb-2023 (diferencia de póliza de $1.333), jul-2022, sep-2023 y las dos patentes del mismo día de abr-2022.

La vista previa marca "cuota de <mes>" cuando el período no es el mes de la fecha. Lo que no encaje se corrige editando el pago.

**Validado con el CSV real (07/12/2026, sin copiarlo):** 55 de seguro + 16 de patente + 3 dudosas; con el export completo de Wallet (10.552 filas) entran las mismas 74 y no se cuela ninguna de `Seguros` ni `Impuestos`. Quedan 2 cuotas movidas al mes siguiente, 4 ajustes y 3 meses sin cuota de seguro (may-2022, mar-2023, feb-2024; este último lo cubre una dudosa si se tilda).
## 6. Vista previa

La vista previa de siempre (`showPlanPreview` + `finishPlan`) con una sección Wallet:

- Resumen: nuevas, vinculadas, ya estaban, dudosas, ignoradas (por categoría) y rechazadas.
- Lista por fila: fecha local, recurrente, monto, `local` y acción (nueva / vinculada / ya está). Las dudosas llevan una casilla destildada; tildarla la suma al plan con las mismas reglas.
- Aviso si falta dar de alta el seguro o la patente: los pagos se guardan igual y aparecen en el historial cuando se crea el recurrente.

## 7. Lo que no hace

- **No avisa a Finanzas.** Es historial (decisión 3 de `adr-finanzas.md`: sin backfill). Igual que Drivvo y el respaldo.
- No crea ni modifica recurrentes, ni toca `desde`: los períodos viejos no generan vencidos.
- No calcula `variacionPct`: el historial la calcula al vuelo para los pagos que no la tienen.

## 8. Vincular pagos anteriores (T3.3)

Acción única en Ajustes, en la tarjeta de pagos recurrentes. Recorre los gastos **sin vínculo** cuyo `tipo` cumple la expresión de un recurrente (por ejemplo "Seguro Automotor" de Drivvo), les asigna `recurrenteId`, `periodo` = mes de su fecha, `cubre: 1` y `clase` con la regla de §5. Muestra cuántos va a vincular por recurrente antes de confirmar. Correrla de nuevo no encuentra nada. No cambia montos ni fechas. Los gastos con `vencimientoId: 'seguro'` (pagos de 15ff551) quedan como están, según `adr-recurrentes.md` §3.

**Orden recomendado:** importar Wallet primero (vincula los de Drivvo que coinciden, con el período de Wallet) y después "Vincular pagos anteriores" para el resto.

## 9. Casos borde

| Caso | Resultado |
|---|---|
| Dos pagos de seguro en la misma semana, montos parecidos | Desempate uno a uno (§5); el que no tiene par entra como nuevo, con la regla de período de §5 |
| Monto 0 | Rechazada ("monto 0") |
| Pago a las 00:13 UTC del día 1 | Período del mes anterior (§2) |
| Mismo archivo importado dos veces | Todo "ya está" |
| Wallet antes, Drivvo después | Drivvo usa sus propios IDs `dv_` y no mira Wallet: puede duplicar el seguro. Por eso el orden es Drivvo → Wallet. La vista previa de Drivvo avisa si ya hay pagos de Wallet |
| Pago con `type` = ingreso, transferencia u otra moneda | No se lee / rechazada |
