# Informe de seguridad · Garage Radar (T4.1)

- **Fecha:** 07/12/2026 · **Alcance:** `index.html`, `firestore.rules`, `respaldo-firestore.mjs` y scripts de respaldo, configuración de Firebase y Pages según el README. No se modificó código.
- **Límite:** no tengo acceso a la consola de Firebase ni a Google Cloud. Lo que depende de esa configuración (reglas publicadas, restricción de la API key, rol de la cuenta de servicio) queda marcado **"verificar"**.

> **Estado al 08/12/2026 (PR #1, sprint S4):** resueltos 1 (T4.2), 2 y 6 (T4.3), 4, 9 y 10 (T4.5), y 5 en el repo (T4.4: falta que publiques las reglas, ver `tasks/guia-reglas.md`). Quedan abiertos 3 (opcional, mitigado por 1 y 2), 7 y 8 (verificar en la consola). En la CSP, `connect-src` admite cualquier `https:` porque la dirección del buzón de Finanzas la cargás vos y puede cambiar.

## Resumen ejecutivo

La app está bien defendida en lo que más importa: **solo tu UID puede leer o escribir** en Firestore, y todo el texto que viene de importaciones, de Finanzas o de lo que escribís se escapa antes de mostrarse (no encontré XSS). El riesgo real es **de cadena de suministro**: la app ejecuta el script de Tailwind desde un CDN de terceros, sin control de integridad, con acceso a tu sesión de Firebase y a la clave de Finanzas guardada en el navegador. Arreglar eso (T4.2) y agregar una CSP (T4.3) cierra el hallazgo alto. El resto son medidas de defensa en profundidad.

| # | Severidad | Hallazgo | Tarea |
|---|---|---|---|
| 1 | **Alto** | Tailwind desde CDN de terceros, sin SRI | T4.2 |
| 2 | Medio | Sin Content-Security-Policy | T4.3 |
| 3 | Medio | Clave y token de Finanzas en `localStorage` en claro | depende de 1 y 2 |
| 4 | Medio | Restaurar un JSON aplica `settings` sin lista blanca | T4.5 |
| 5 | Medio | Reglas de Firestore sin validación de forma y tamaño | T4.4 |
| 6 | Bajo | Módulos de Firebase importados desde gstatic sin SRI | T4.3 (CSP) |
| 7 | Bajo | API key: restricción por referrer sin verificar | verificar |
| 8 | Bajo | Cuenta de servicio del respaldo con alcance `datastore` completo | verificar |
| 9 | Bajo | Subtítulo de alertas armado sin `esc` (texto fijo hoy) | T4.5 o T5.4 |
| 10 | Bajo | Sin límite de tamaño de archivo al importar | T4.5 |
| — | Descartado | Service worker | no existe |

## Hallazgos

### 1. Alto · Tailwind desde CDN de terceros, sin SRI
- **Dónde:** `index.html:10` (`<script src="https://cdn.tailwindcss.com">`).
- **Riesgo:** confirmado. El script corre con los mismos permisos que la app: puede leer el token de sesión de Firebase (IndexedDB), la clave y el token de Finanzas (`localStorage`, hallazgo 3) y escribir en Firestore como vos. El "Play CDN" de Tailwind se genera dinámicamente, así que no admite `integrity` (SRI). Además, Tailwind no recomienda ese CDN para producción.
- **Arreglo:** T4.2. Compilar las clases que se usan a CSS propio dentro del `<style>` y borrar el `<script>`. Como dato, el CSS generado con Tailwind 3 a partir de `index.html` pesa unos 12 KB.

### 2. Medio · Sin Content-Security-Policy
- **Dónde:** `index.html` `<head>` (no hay `<meta http-equiv="Content-Security-Policy">`). GitHub Pages no permite cabeceras propias, así que va como `<meta>`.
- **Riesgo:** confirmado. Hoy no hay XSS conocido, pero si aparece uno, nada limita adónde se mandan los datos ni qué scripts se cargan.
- **Arreglo:** T4.3, después de T4.2. Punto de partida: `default-src 'self'; script-src 'self' 'unsafe-inline' https://www.gstatic.com; connect-src https://*.googleapis.com https://*.firebaseio.com wss://*.firebaseio.com https://api.argentinadatos.com https://securetoken.googleapis.com <dominio del buzón de Finanzas>; img-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-src https://<proyecto>.firebaseapp.com; object-src 'none'; base-uri 'self'; form-action 'none'`. `'unsafe-inline'` en `script-src` es inevitable mientras el JS viva dentro de `index.html`; se puede cambiar por un hash del script. `frame-ancestors` no funciona en `<meta>`, así que el clickjacking queda sin cubrir (riesgo bajo: no hay acciones de un toque sin confirmación).

### 3. Medio · Clave y token de Finanzas en `localStorage` en claro
- **Dónde:** `index.html:975-981` (`lsGet`/`lsSet`, código `FG1.<clave>.<token>`).
- **Riesgo:** ya está documentado como atajo. Quien ejecute código en la página (hallazgo 1) puede leerlos y mandar o leer eventos del buzón de Finanzas.
- **Arreglo:** no hace falta tocarlo si se cierran 1 y 2. Opcional: guardar la clave como `CryptoKey` no extraíble en IndexedDB, así un script inyectado puede usarla mientras corre, pero no robarla.

### 4. Medio · Restaurar un JSON aplica `settings` sin lista blanca
- **Dónde:** `index.html:1657` (`Object.assign(patch, plan.settings)` en `executePlan`; en el plan figuraba como :1080).
- **Riesgo:** confirmado. Un respaldo manipulado puede escribir cualquier clave y tipo en `settings/main`: valores que rompen la app (por ejemplo, `recurrentes` con tipos inválidos), cuentas de Finanzas falsas o datos enormes. Para explotarlo hace falta que importes un archivo ajeno, por eso no es alto.
- **Arreglo:** T4.5. Copiar solo las claves conocidas (vehículo, vencimientos, `ultimo*Km/Fecha`, `noAplica`, `recurrentes` validado con las mismas reglas que `recFieldsOf`, `cuentas`, `migraciones`), validar los tipos y listar en la vista previa lo que se ignoró.

### 5. Medio · Reglas de Firestore sin validación
- **Dónde:** `firestore.rules:14-16` (`allow read, write: if esDueno(uid)`).
- **Riesgo:** confirmado. El control de acceso está bien: solo tu UID y se deniega todo lo demás. Pero cualquier escritura de tu sesión (un bug o un script inyectado) se acepta sin límite de forma ni de tamaño.
- **Arreglo:** T4.4. Validar `expenses`, `refuels` y `settings/main` (campos, tipos, rangos y longitudes; la lista de `adr-recurrentes.md` §8; `origen` en `['manual','drivvo','wallet','finanzas']`). **Verificar** también que las reglas publicadas tengan tu UID real y no `COMPLETAR_UID`.

### 6. Bajo · Firebase desde gstatic sin SRI
- **Dónde:** `index.html:503` y `:825` (`import(FB_BASE + …)`). Los `import()` dinámicos no admiten `integrity`.
- **Riesgo:** bajo. Es un dominio de Google con versión fija en la URL.
- **Arreglo:** limitarlo con `script-src https://www.gstatic.com` en la CSP (T4.3). Alojar los módulos en el repo es posible, pero suma mantenimiento.

### 7. Bajo · API key: restricción sin verificar
- **Dónde:** `index.html:497`. La key es pública por diseño (README §2).
- **Arreglo:** **verificar** en Google Cloud → Credenciales que esté restringida a `https://drbac91.github.io/*` (README §5), y en Authentication → Dominios autorizados que no queden dominios de más.

### 8. Bajo · Cuenta de servicio del respaldo
- **Dónde:** `respaldo-firestore.mjs:10` (alcance `datastore`) y `:100-107`. La clave vive en el Llavero de macOS, no en disco: bien hecho. Los respaldos se guardan con permisos `0600`/`0700`.
- **Arreglo:** **verificar** que la cuenta de servicio tenga solo el rol **Cloud Datastore Viewer** (lectura). El alcance OAuth no limita: lo que limita es el rol de IAM.

### 9. Bajo · Subtítulo de alertas sin `esc`
- **Dónde:** `index.html:1730` (`sub = \`${a.sub} · …\``), que se inserta en `:1742`. Hoy `a.sub` sale del catálogo fijo, así que no es explotable. Si algún día viene de datos del usuario, sí.
- **Arreglo:** `esc(a.sub)` en `:1730`.

### 10. Bajo · Sin límite de tamaño al importar
- **Dónde:** `handleImportFile` (`file.text()` sin tope).
- **Arreglo:** rechazar archivos de más de 5 MB con un mensaje claro.

## Revisado sin hallazgos

- **XSS:** las 27 asignaciones a `innerHTML` interpolan texto del usuario (tipo, local, descripción, notas, aseguradora, estación, categorías de Wallet, lo que llega de Finanzas) con `esc()`. `toast` usa `textContent`. Los títulos de `openModal` pasan por `esc`. No hay `eval`, `new Function` ni `document.write`.
- **Enlaces externos:** tienen `rel="noopener noreferrer"` (`:2649`).
- **IPC (`api.argentinadatos.com`):** la respuesta se valida (formato de fecha, número finito, |valor| < 100) antes de guardarla (`:964-971`).
- **Importaciones:** CSV con parser propio (no ejecuta nada). Las notas de Wallet, que traen nombre y CUIT, no se guardan. Los IDs son deterministas.
- **Datos personales en el repo:** `.gitignore` excluye `*.csv` (salvo las fixtures inventadas), los respaldos y `respaldos/`.
- **Service worker (desde el 2026-12-22):** `sw.js` guarda la página y las librerías de Firebase para abrir sin señal; no toca datos ni login. Al momento de esta auditoría no había (`navigator.serviceWorker` no aparece). El "forzar recarga por caché" de los checkpoints es caché HTTP de Pages, no de un SW.
