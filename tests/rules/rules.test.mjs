// Prueba de firestore.rules contra el emulador (T4.4). Uso: cd tests/rules && npm install && npm test (necesita Java).
// app-docs.json: documentos que genera la app en el demo con las fixtures inventadas (ningún dato real).
import { initializeTestEnvironment, assertSucceeds, assertFails } from '@firebase/rules-unit-testing';
import { doc, setDoc, deleteDoc, getDoc, writeBatch } from 'firebase/firestore';
import { readFileSync } from 'node:fs';
const UID = 'duenio123';
const rules = readFileSync(new URL('../../firestore.rules', import.meta.url), 'utf8').replace("'COMPLETAR_UID'", `'${UID}'`);
const app = JSON.parse(readFileSync(new URL('./app-docs.json', import.meta.url), 'utf8'));
const env = await initializeTestEnvironment({ projectId: 'demo-garage', firestore: { rules, host: '127.0.0.1', port: 8080 } });
const db = env.authenticatedContext(UID).firestore(), otro = env.authenticatedContext('intruso').firestore();
let ok = 0, bad = 0; const fails = [];
const want = async (name, p, pass) => { try { await (pass ? assertSucceeds(p) : assertFails(p)); ok++; } catch (e) { bad++; fails.push(name + ': ' + e.message.slice(0, 200)); } };
const strip = ({ id, ...r }) => r;
for (const e of app.expenses) await want('gasto app ' + e.id, setDoc(doc(db, 'users', UID, 'expenses', e.id), strip(e)), true);
for (const r of app.refuels) await want('carga app ' + r.id, setDoc(doc(db, 'users', UID, 'refuels', r.id), strip(r)), true);
await want('ajustes primer uso (doc vacío)', setDoc(doc(env.authenticatedContext('nuevo').firestore(), 'users', 'nuevo', 'settings', 'main'), { cuentas: ['Efectivo'] }, { merge: true }), false);   // UID ajeno: rechazado igual
await want('ajustes solo recurrente', setDoc(doc(db, 'users', UID, 'settings', 'main'), { recurrentes: { patente: { id: 'patente', tipo: 'patente', modo: 'manual', proximo: '2027-01-05', diaVencimiento: null, desde: null, activo: true } } }), true);
await want('ajustes solo migraciones', setDoc(doc(db, 'users', UID, 'settings', 'main'), { migraciones: { neumaticos3: true } }), true);
await want('ajustes app', setDoc(doc(db, 'users', UID, 'settings', 'main'), app.settings), true);
await want('ajustes merge', setDoc(doc(db, 'users', UID, 'settings', 'main'), { ipc: { '2026-10': 1.9 } }, { merge: true }), true);
// Formas manuales del código (index.html: carga, gasto con alerta/recurrente/variación, visita, Finanzas).
const manualR = { cuenta: 'Visa', cuotas: 1, fecha: '2026-11-05T10:00:00', odometro: 210000, combustible: 'NAFTA', grado: 'Nafta Super', volumen: 40.5, costoTotal: 50000, precioUnitario: 1234.5, lleno: true, estacion: 'YPF', notas: '', origen: 'manual' };
await want('carga manual', setDoc(doc(db, 'users', UID, 'refuels', 'm1'), manualR), true);
await want('carga GNC sin cuenta', setDoc(doc(db, 'users', UID, 'refuels', 'm2'), { ...manualR, combustible: 'GNC', grado: null, cuenta: null, precioUnitario: 500 }), true);
const manualE = { fecha: '2026-11-05T10:00:00', odometro: null, categoria: 'TRAMITES', cuenta: null, cuotas: 1, tipo: 'Seguro', descripcion: '', monto: 63000, local: '', grupoId: null, origen: 'manual',
  vencimientoId: 'vtv', noReinicia: ['aceite'], recurrenteId: 'seguro', periodo: '2026-11', cubre: 1, clase: 'cuota', variacionPct: 3.5 };
await want('gasto manual completo', setDoc(doc(db, 'users', UID, 'expenses', 'e1'), manualE), true);
await want('gasto Finanzas', setDoc(doc(db, 'users', UID, 'expenses', 'fz-abc123'), { fecha: '2026-11-05T12:00:00', odometro: null, categoria: 'OTROS', cuenta: 'Visa', cuotas: 3, tipo: 'Peaje', descripcion: 'x', monto: 1500, local: '', grupoId: null, origen: 'finanzas' }), true);
await want('gasto Finanzas corregido', setDoc(doc(db, 'users', UID, 'expenses', 'fz-abc124'), { fecha: '2026-11-05T12:00:00', odometro: null, categoria: 'OTROS', cuenta: 'Visa', cuotas: 3, tipo: 'Peaje', descripcion: 'x', monto: 1500, local: '', grupoId: null, origen: 'finanzas', fz: { rev: 2, categoria: 'OTROS', tipo: 'Peaje', descripcion: '' } }), true);
await want('gasto legado con campo extra', setDoc(doc(db, 'users', UID, 'expenses', 'old1'), { ...manualE, campoViejo: 'x' }), true);
await want('lote (writeMany)', (() => { const b = writeBatch(db); b.set(doc(db, 'users', UID, 'expenses', 'b1'), manualE); b.set(doc(db, 'users', UID, 'expenses', 'b2'), manualE); return b.commit(); })(), true);
await want('borrar gasto', deleteDoc(doc(db, 'users', UID, 'expenses', 'b2')), true);
// Lo que tiene que rechazar.
await want('monto texto', setDoc(doc(db, 'users', UID, 'expenses', 'x1'), { ...manualE, monto: '63000' }), false);
await want('descripcion enorme', setDoc(doc(db, 'users', UID, 'expenses', 'x2'), { ...manualE, descripcion: 'A'.repeat(5000) }), false);
await want('categoria inventada', setDoc(doc(db, 'users', UID, 'expenses', 'x3'), { ...manualE, categoria: 'HACK' }), false);
await want('periodo mal', setDoc(doc(db, 'users', UID, 'expenses', 'x4'), { ...manualE, periodo: '2026-13' }), false);
await want('cubre 99', setDoc(doc(db, 'users', UID, 'expenses', 'x5'), { ...manualE, cubre: 99 }), false);
await want('demasiados campos', setDoc(doc(db, 'users', UID, 'expenses', 'x6'), Object.fromEntries([...Object.entries(manualE), ...Array.from({ length: 20 }, (_, i) => ['f' + i, i])])), false);
await want('sin fecha', setDoc(doc(db, 'users', UID, 'expenses', 'x7'), { ...manualE, fecha: 'ayer' }), false);
await want('carga volumen 0', setDoc(doc(db, 'users', UID, 'refuels', 'x8'), { ...manualR, volumen: 0 }), false);
await want('carga combustible raro', setDoc(doc(db, 'users', UID, 'refuels', 'x9'), { ...manualR, combustible: 'DIESEL' }), false);
await want('recurrente raro', setDoc(doc(db, 'users', UID, 'settings', 'main'), { recurrentes: { otro: {} } }, { merge: true }), false);
await want('recurrente día 40', setDoc(doc(db, 'users', UID, 'settings', 'main'), { recurrentes: { seguro: { diaVencimiento: 40 } } }, { merge: true }), false);
await want('otro doc de settings', setDoc(doc(db, 'users', UID, 'settings', 'otro'), { a: 1 }), false);
await want('colección nueva', setDoc(doc(db, 'users', UID, 'hack', 'a'), { a: 1 }), false);
await want('otro usuario lee', getDoc(doc(otro, 'users', UID, 'settings', 'main')), false);
await want('otro usuario escribe', setDoc(doc(otro, 'users', 'intruso', 'expenses', 'a'), manualE), false);
console.log(`${ok} ok, ${bad} mal`); fails.forEach(f => console.log('  ' + f));
await env.cleanup(); process.exit(bad ? 1 : 0);
