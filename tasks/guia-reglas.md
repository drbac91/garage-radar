# Guía: publicar las reglas nuevas de Firestore (T4.4)

Tarda unos 5 minutos. Se puede hacer antes o después de mergear el PR: las reglas aceptan lo que escribe la versión actual y la nueva.

1. **Exportá un respaldo** desde la app (pie de página → Exportar). Guardalo fuera de la carpeta del proyecto.
2. Entrá a <https://console.firebase.google.com>, abrí el proyecto **garage-radar-4ac64** y andá a **Firestore Database → Reglas**.
3. **Copiá las reglas que están publicadas** y guardalas en una nota. Sirven para volver atrás y tienen tu UID real (lo que está entre comillas en `request.auth.uid == '…'`).
4. Abrí [`firestore.rules`](../firestore.rules) en GitHub y copiá todo el contenido.
5. Pegalo en la consola, reemplazando todo. Buscá `COMPLETAR_UID` (aparece una sola vez) y poné tu UID del paso 3.
6. Tocá **Publicar**. Si la consola marca un error, no publiques y mandame el mensaje.
7. **Probá en el iPhone:** cargá un gasto de $1 y una carga de combustible de prueba. Arriba tiene que decir "En la nube", sin errores. Después borrá los dos.
8. **Si algo falla** (por ejemplo, "sin permisos" al guardar): volvé a la consola, pegá las reglas del paso 3, publicá y avisame qué hiciste y qué mensaje viste.

Qué cambia: además de "solo tu cuenta", cada escritura se valida (tipos, rangos, largo de los textos y cantidad de campos). Detalle en `tasks/security-report.md`, hallazgo 5. Las reglas se prueban contra el emulador con `cd tests/rules && npm install && npm test` (41 casos).
