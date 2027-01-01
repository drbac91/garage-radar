// Smoke test de Garage Radar.
// Uso: node tests/smoke.mjs   (requiere `npm install` una vez para bajar playwright)
// Levanta un servidor estático local, abre index.html?demo=1 en Chromium headless y verifica
// el comportamiento a través de window.__garage (solo existe en modo demo local).
// Falla (código != 0) ante cualquier aserción incumplida o cualquier error de consola / de página.
// SMOKE_INJECT_ERROR=1 inyecta un console.error a propósito para comprobar que el harness lo detecta.

import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { chromium } from 'playwright';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIX = path.join(ROOT, 'tests', 'fixtures');
const TODAY = '2026-11-05T12:00:00';   // reloj fijo: las alertas por fecha no dependen del día en que se corre
const INJECT = process.env.SMOKE_INJECT_ERROR === '1';

const results = [];
let current = null;
const assert = (cond, msg) => { if (!cond) throw new Error(msg); };
const eq = (got, want, msg) => assert(JSON.stringify(got) === JSON.stringify(want), `${msg}: esperado ${JSON.stringify(want)}, obtenido ${JSON.stringify(got)}`);

function freePort() {
  return new Promise((res, rej) => {
    const s = createServer(); s.unref(); s.on('error', rej);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => res(port)); });
  });
}

async function startServer() {
  const port = await freePort();
  const proc = spawn('python3', ['-m', 'http.server', String(port), '--bind', '127.0.0.1'], { cwd: ROOT, stdio: 'ignore' });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 50; i++) {
    try { const r = await fetch(base + '/index.html'); if (r.ok) return { proc, base }; } catch { /* todavía no levantó */ }
    await new Promise(r => setTimeout(r, 100));
  }
  proc.kill(); throw new Error('No levantó python3 -m http.server');
}

// Abre la app en demo con reloj fijo y registra errores de consola y de página.
async function openDemo(browser, base) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on('console', m => { if (m.type() === 'error') errors.push(`console.error: ${m.text()}`); });
  page.on('pageerror', e => errors.push(`pageerror: ${e.message}`));
  page.on('request', r => { const u = r.url(); if (!/^(http:\/\/127\.0\.0\.1:|data:|blob:)/.test(u)) errors.push(`request a terceros: ${u}`); });   // T4.2: nada de CDN
  await page.clock.setFixedTime(new Date(TODAY));
  await page.addInitScript(() => { window.gx = k => document.querySelector('#gx-' + k)?.value ?? null; });
  await page.goto(base + '/index.html?demo=1');
  await page.waitForFunction(() => {
    const g = window.__garage; return g && g.state.loaded.refuels && g.state.loaded.expenses && g.state.loaded.settings;
  }, null, { timeout: 15000 });
  // Una sola cuenta configurada queda preseleccionada: los tests de formularios no dependen de elegirla.
  await page.evaluate(() => window.__garage.store.saveSettings({ cuentas: ['Efectivo'] }));
  return { ctx, page, errors };
}

// Espera a que las suscripciones del almacén en memoria propaguen los cambios.
const settle = page => page.evaluate(() => new Promise(r => setTimeout(r, 50)));

async function test(name, fn) {
  if (process.env.SMOKE_SOLO && !new RegExp(process.env.SMOKE_SOLO).test(name)) return;   // correr solo algunas
  current = name;
  try { await fn(); results.push({ name, ok: true }); console.log(`  ok   ${name}`); }
  catch (e) { results.push({ name, ok: false, err: e.message }); console.log(`  FAIL ${name}\n       ${e.message}`); }
}

// Fuera del demo con un Firebase falso: `red()` dice si gstatic contesta y `rechaza()` si el servidor niega las escrituras.
const FALSO = {
  app: 'export const initializeApp=()=>({})',
  auth: "export class GoogleAuthProvider{};export const getAuth=()=>({});export const signInWithPopup=()=>{};export const signOut=()=>{};export const onAuthStateChanged=(a,f)=>setTimeout(()=>f({uid:'u',email:'x'}),0)",
  firestore: `const md={hasPendingWrites:false,fromCache:false},w=window.__fs={docs:{refuels:{},expenses:{}},subs:{},rechaza:false,demora:0};
    const emit=n=>w.subs[n]&&w.subs[n]({docs:Object.entries(w.docs[n]).map(([id,d])=>({id,data:()=>d})),metadata:md});
    const escribir=(r,fn)=>new Promise((ok,mal)=>setTimeout(()=>{if(w.rechaza)return mal({code:'permission-denied'});if(r.n!=='main'){fn();emit(r.n)}ok()},w.demora));
    export const initializeFirestore=()=>({}),persistentLocalCache=()=>({}),persistentMultipleTabManager=()=>({});
    export const collection=(d,...p)=>({n:p.at(-1)});
    export const doc=(a,...p)=>a.n?{n:a.n,id:p[0]||'nuevo'}:{n:'main',id:'main'};
    export const setDoc=(r,d)=>escribir(r,()=>{w.docs[r.n][r.id]=d}),deleteDoc=r=>escribir(r,()=>{delete w.docs[r.n][r.id]});
    export const onSnapshot=(r,m,f)=>{setTimeout(()=>{if(r.n==='main')f({exists:()=>true,data:()=>({cuentas:['Efectivo'],ipcFecha:new Date().toISOString()}),metadata:md});else{w.subs[r.n]=f;emit(r.n)}},10);return()=>{}};`
};
async function openFalso(browser, base, { red = () => true, sobres = [] } = {}) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } }), pedidos = [];
  const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' };
  await ctx.route('https://www.gstatic.com/**', r => {
    const k = Object.keys(FALSO).find(n => r.request().url().endsWith(`firebase-${n}.js`));
    return red() ? r.fulfill({ contentType: 'text/javascript', headers: cors, body: FALSO[k] }) : r.abort();
  });
  await ctx.route('https://api.open-meteo.com/**', r => r.abort());   // los tests no salen a internet
  await ctx.route('https://buzon.workers.dev/**', r => {
    const q = r.request(), m = q.method();
    if (m !== 'OPTIONS') pedidos.push(m === 'POST' ? 'POST ' + JSON.parse(q.postData()).tipo : m);
    return r.fulfill({ status: 200, headers: cors, contentType: 'application/json', body: m === 'GET' ? JSON.stringify(sobres) : '[]' });
  });
  await ctx.addInitScript(k => { localStorage.gr_fz_link = JSON.stringify({ url: 'https://buzon.workers.dev', k, token: 'T'.repeat(40) }); }, Buffer.alloc(32, 7).toString('base64url'));
  const page = await ctx.newPage(); await page.goto(base + '/index.html');
  return { ctx, page, pedidos };
}

const saveSettings = (page, patch) => page.evaluate(p => window.__garage.store.saveSettings(p), patch);
const goTab = async (page, tab) => { await page.evaluate(t => { location.hash = '#/' + t; }, tab); await page.locator(`[data-view=${tab}]`).waitFor({ state: 'visible' }); };
const rowStates = (page, sel) => page.$$eval(sel, els => els.map(e => [e.dataset.id, e.dataset.s]));

const alertSummary = page => page.evaluate(() => {
  const g = window.__garage, A = g.computeAlerts(g.derive());
  const by = st => A.filter(a => a.st === st).map(a => a.key).sort();
  return { total: A.length, red: by('red'), yellow: by('yellow'), green: by('green'), none: by('none').length };
});

async function main() {
  const drivvo = await readFile(path.join(FIX, 'drivvo-mini.csv'), 'utf8');
  const walletRaw = await readFile(path.join(FIX, 'wallet-mini.csv'));
  const backup = await readFile(path.join(FIX, 'backup-mini.json'), 'utf8');

  const { proc, base } = await startServer();
  let browser = null;
  try {
    browser = await chromium.launch();
    console.log('Garage Radar · smoke test');

    await test('fixtures: Wallet con BOM, separador ";", encabezado real de 12 columnas y un pago que coincide con Drivvo (±5 días, ±1 %)', async () => {
      assert(walletRaw[0] === 0xEF && walletRaw[1] === 0xBB && walletRaw[2] === 0xBF, 'wallet-mini.csv no empieza con BOM');
      const lines = walletRaw.toString('utf8').replace(/^﻿/, '').trim().split(/\r?\n/).map(l => l.split(';'));
      eq(lines[0], ['account', 'category', 'currency', 'amount', 'ref_currency_amount', 'type', 'payment_type', 'note', 'date', 'transfer', 'payee', 'labels'], 'encabezado de Wallet');
      const rows = lines.slice(1).map(c => Object.fromEntries(lines[0].map((h, i) => [h, c[i]])));
      const seguro = rows.filter(r => r.category === 'Seguro' && Number(r.amount) !== 0);
      eq(seguro.length, 4, 'pagos de seguro en Wallet');
      assert(rows.some(r => r.type === 'Ingreso'), 'falta el ingreso');
      const dvSeguro = { fecha: '2026-03-05', monto: 45000 };   // fila "Seguro Automotor" de drivvo-mini.csv
      assert(drivvo.includes('2026-03-05 10:00:00,209300,Seguro Automotor'), 'drivvo-mini.csv cambió: actualizar dvSeguro');
      const days = d => Math.abs(Date.parse(d.slice(0, 10)) - Date.parse(dvSeguro.fecha)) / 86400000;
      assert(seguro.some(r => days(r.date) <= 5 && Math.abs(Math.abs(Number(r.amount)) - dvSeguro.monto) <= dvSeguro.monto * 0.01), 'ningún pago de Wallet coincide con el seguro de Drivvo');
    });

    await test('T4.3 CSP activa y con el hash del script actual', async () => {
      const html = await readFile(path.join(ROOT, 'index.html'), 'utf8');
      const csp = (html.match(/<meta http-equiv="Content-Security-Policy" content="([^"]*)">/) || [])[1];
      assert(csp, 'falta la CSP');
      const body = html.match(/\n<script type="module">([\s\S]*?)<\/script>/)[1];
      const { createHash } = await import('node:crypto');
      const h = createHash('sha256').update(body, 'utf8').digest('base64');
      assert(csp.includes(`'sha256-${h}'`), `el hash de la CSP no coincide con el script: correr python3 tasks/csp-hash.py`);
      for (const d of ["object-src 'none'", "base-uri 'self'", "default-src 'self'"]) assert(csp.includes(d), `falta ${d}`);
      assert(!/(connect|img)-src[^;]*https:[ ;]/.test(csp), 'la página solo puede hablar con los sitios que usa');
      assert(!/script-src[^;]*'unsafe-inline'/.test(csp), 'script-src no debe permitir unsafe-inline');
    });

    await test('carga demo sin errores y estado inicial vacío', async () => {
      const { ctx, page, errors } = await openDemo(browser, base);
      if (INJECT) await page.evaluate(() => console.error('error inyectado por SMOKE_INJECT_ERROR'));
      const api = await page.evaluate(() => Object.keys(window.__garage).sort());
      for (const k of ['parseCSV', 'finishPlan', 'executePlan', 'showPlanPreview', 'computeAlerts', 'serviceCounters', 'derive', 'ipcFactor', 'buildDrivvoPlan', 'buildJsonPlan', 'state'])
        assert(api.includes(k), `window.__garage no expone ${k}`);
      assert(await page.locator('#screen-app').isVisible(), 'la pantalla principal no está visible');
      const s = await alertSummary(page);
      eq(s.total, 31, 'cantidad de alertas (3 por fecha + 28 ítems del catálogo; el seguro ahora es recurrente)');
      eq(s.none, 31, 'sin datos, todas las alertas quedan sin configurar');
      await settle(page);
      eq(errors, [], 'errores de consola');
      await ctx.close();
    });

    await test('parseCSV respeta comillas y comas internas', async () => {
      const { ctx, page, errors } = await openDemo(browser, base);
      const rows = await page.evaluate(t => window.__garage.parseCSV(t), '﻿a,b\n"x, y","di ""hola"""\r\n');
      eq(rows, [['a', 'b'], ['x, y', 'di "hola"']], 'filas parseadas');
      eq(errors, [], 'errores de consola');
      await ctx.close();
    });

    await test('import Drivvo fixture produce 3 cargas y 3 gastos (vista previa → importar), reimportar no duplica', async () => {
      const { ctx, page, errors } = await openDemo(browser, base);
      const plan = await page.evaluate(t => { const p = window.__garage.buildDrivvoPlan(t); window.__plan = p;
        return { refuels: p.refuels.length, expenses: p.expenses.length, rejected: p.rejected.length, dupes: p.dupes, cats: p.expenses.map(e => `${e.categoria}:${e.tipo}`).sort() }; }, drivvo);
      eq(plan, { refuels: 3, expenses: 3, rejected: 0, dupes: 0, cats: ['PREVENTIVO:Cambio de aceite', 'PREVENTIVO:Rotar neumáticos', 'TRAMITES:Seguro Automotor'] }, 'plan Drivvo');

      // Flujo real de la UI: vista previa y botón Importar.
      await page.evaluate(() => window.__garage.showPlanPreview(window.__plan));
      const go = page.locator('#imp-go');
      await go.waitFor({ state: 'visible' });
      eq(await go.textContent(), 'Importar 6 registros', 'texto del botón de importación');
      await go.click();
      await page.waitForFunction(() => window.__garage.state.expenses.length === 3 && window.__garage.state.refuels.length === 3);
      await settle(page);

      const after = await page.evaluate(() => {
        const g = window.__garage, D = g.derive(0), s = g.state.settings;
        return { kmNow: D.kmNow, fuelTotal: D.fuelTotal, otherTotal: D.otherTotal, vehiculo: s.vehiculo?.nombre,
          aceite: [s.ultimoAceiteKm, s.ultimoAceiteFecha], rotacion: s.ultimoRotacionKm };
      });
      eq(after, { kmNow: 209300, fuelTotal: 102500, otherTotal: 122000, vehiculo: 'Auto de prueba', aceite: [209100, '2026-02-15'], rotacion: 209100 }, 'totales y contadores tras importar');

      const again = await page.evaluate(t => { const p = window.__garage.buildDrivvoPlan(t); return { dupes: p.dupes, nuevos: p.newRefuels.length + p.newExpenses.length }; }, drivvo);
      eq(again, { dupes: 6, nuevos: 0 }, 'reimportación');

      const s = await alertSummary(page);
      eq({ red: s.red, yellow: s.yellow, green: s.green }, { red: [], yellow: [], green: ['ultimoAceiteKm', 'ultimoRotacionKm'] }, 'alertas tras Drivvo');
      eq(errors, [], 'errores de consola');
      await ctx.close();
    });

    await test('T3.2 import Wallet: vincula el seguro de Drivvo, UTC−3, cuota adelantada y ajuste, dudosa, sin notas; reimportar no duplica', async () => {
      const { ctx, page, errors } = await openDemo(browser, base);
      await page.evaluate(async t => { const g = window.__garage; await g.executePlan(g.buildDrivvoPlan(t)); }, drivvo);
      await settle(page);
      const wl = walletRaw.toString('utf8');
      const plan = await page.evaluate(t => { const g = window.__garage, p = g.buildWalletPlan(t); window.__plan = p;
        return { esWallet: g.isWalletCSV(t), filas: p.filas.map(f => [f.fecha, f.rec, f.monto, f.accion, f.clase || null, f.periodo]), rejected: p.rejected.map(r => r.motivo),
          ignoradas: p.ignoradas, links: p.links.map(e => [e.tipo, e.monto, e.recurrenteId, e.periodo, e.clase]), json: JSON.stringify(p.expenses) }; }, wl);
      assert(plan.esWallet, 'no detectó el CSV de Wallet');
      eq(plan.filas, [
        ['2026-03-07T10:15:00', 'seguro', 45200, 'vincula', 'cuota', '2026-03'],
        ['2026-04-06T09:00:00', 'seguro', 48900, 'nueva', 'cuota', '2026-04'],
        ['2026-04-15T15:00:00', 'patente', 18500, 'nueva', 'cuota', '2026-04'],
        ['2026-04-15T15:00:00', 'patente', 18500, 'nueva', 'ajuste', '2026-04'],
        ['2026-04-30T21:13:14', 'seguro', 52300, 'nueva', 'cuota', '2026-05'],   // 2026-05-01T00:13Z es 30/04 en Argentina; abril ya está pago → cuota de mayo
        ['2026-05-20T12:00:00', 'seguro', 1333, 'nueva', 'ajuste', '2026-05'],   // pago chico en un mes ya cubierto: ajuste
        ['2026-06-06T11:00:00', 'seguro', 52300, 'dudosa', null, '2026-06']
      ], 'filas del plan');
      eq(plan.rejected, ['monto 0'], 'rechazadas');
      eq(plan.ignoradas, { Supermercado: 1 }, 'ignoradas');
      eq(plan.links, [['Seguro Automotor', 45000, 'seguro', '2026-03', 'cuota']], 'vínculo con el seguro de Drivvo');
      assert(!/CUIT|Ficticia|Diferencia/.test(plan.json), 'se importó la nota de Wallet');

      // Vista previa: la dudosa arranca destildada; tildarla la suma.
      await page.evaluate(() => window.__garage.showPlanPreview(window.__plan));
      const go = page.locator('#imp-go');
      eq(await go.textContent(), 'Importar 6 pagos', 'botón sin la dudosa');
      eq(await page.locator('#wl-n-vincula').textContent(), '1', 'vinculadas en la vista previa');
      const dud = page.locator('[data-wl-dudosa]');
      eq(await dud.isChecked(), false, 'la dudosa arranca destildada');
      await dud.check();
      eq(await go.textContent(), 'Importar 7 pagos', 'botón con la dudosa');
      await go.click();
      await page.waitForFunction(() => window.__garage.state.expenses.length === 9);
      await settle(page);
      const after = await page.evaluate(() => { const g = window.__garage, E = g.state.expenses;
        const dv = E.find(e => e.origen === 'drivvo' && e.tipo === 'Seguro Automotor');
        return { dv: [dv.monto, dv.fecha, dv.recurrenteId, dv.periodo, dv.clase], wallet: E.filter(e => e.origen === 'wallet').length,
          seguro: g.recPayments({ id: 'seguro' }).map(p => [p.periodo, p.clase, p.monto]) }; });
      eq(after.dv, [45000, '2026-03-05T10:00:00', 'seguro', '2026-03', 'cuota'], 'el gasto de Drivvo queda vinculado sin cambiar monto ni fecha');
      eq(after.wallet, 6, 'gastos nuevos de Wallet');
      eq(after.seguro, [['2026-03', 'cuota', 45000], ['2026-04', 'cuota', 48900], ['2026-05', 'cuota', 52300], ['2026-05', 'ajuste', 1333], ['2026-06', 'cuota', 52300]], 'pagos del seguro');

      const again = await page.evaluate(t => { const p = window.__garage.buildWalletPlan(t); return { nuevos: p.newExpenses.length, links: p.links.length, dupes: p.dupes }; }, wl);
      eq(again, { nuevos: 0, links: 0, dupes: 7 }, 'reimportación');
      eq(errors, [], 'errores de consola');
      await ctx.close();
    });

    await test('T3.2 Wallet acepta ";", "," y tab, con y sin BOM; Drivvo después de Wallet avisa', async () => {
      const { ctx, page, errors } = await openDemo(browser, base);
      const wl = walletRaw.toString('utf8');
      const variantes = [wl, wl.replace(/^﻿/, ''), wl.replace(/;/g, ','), wl.replace(/^﻿/, '').replace(/;/g, '\t')];
      const res = await page.evaluate(([vs, dv]) => { const g = window.__garage;
        return { wallet: vs.map(t => g.isWalletCSV(t)), drivvo: g.isWalletCSV(dv), ids: vs.map(t => g.buildWalletPlan(t).filas.map(f => f.id).join()) }; }, [variantes, drivvo]);
      eq(res.wallet, [true, true, true, true], 'detección de Wallet');
      eq(res.drivvo, false, 'Drivvo no se confunde con Wallet');
      assert(res.ids.every(x => x === res.ids[0]) && res.ids[0].split(',').length === 7, 'mismos IDs con cualquier separador');
      await page.evaluate(async t => { const g = window.__garage; await g.executePlan(g.buildWalletPlan(t)); }, wl);
      await settle(page);
      await page.evaluate(t => { const g = window.__garage; g.showPlanPreview(g.buildDrivvoPlan(t)); }, drivvo);
      assert(await page.locator('#imp-wl-orden').isVisible(), 'falta el aviso de orden Drivvo → Wallet');
      eq(errors, [], 'errores de consola');
      await ctx.close();
    });

    await test('T3.2 Wallet: fechas sin zona o sin hora, cuota pagada antes de fin de mes, categorías ajenas, y "Impuestos" de Drivvo se cruza con la patente', async () => {
      const { ctx, page, errors } = await openDemo(browser, base);
      await page.evaluate(() => window.__garage.store.writeMany('expenses', [{ id: 'dv_imp', fecha: '2026-04-14T09:00:00', odometro: null, categoria: 'TRAMITES', tipo: 'Impuestos', descripcion: '', monto: 18450, local: '', grupoId: null, origen: 'drivvo' }]));
      await settle(page);
      const csv = 'category,amount,type,date\nPatente,-18500,Gasto,2026-04-15 02:00:00\nSeguro,-50000,Gasto,2026-05-01\nSeguro,-50000,Gasto,2026-06-01T00:13:00Z\nSeguro,-1000,Gasto,2026-06-15T15:00:00Z\nSeguros,-9000,Gasto,2026-06-16T15:00:00Z\nImpuestos,-9000,Gasto,2026-06-16T15:00:00Z\n';
      const r = await page.evaluate(t => { const p = window.__garage.buildWalletPlan(t); return { filas: p.filas.map(f => [f.fecha, f.accion, f.con || null, f.periodo, f.clase || null]), ign: p.ignoradas }; }, csv);
      eq(r.filas, [['2026-04-14T23:00:00', 'vincula', 'dv_imp', '2026-04', 'cuota'], ['2026-05-01T12:00:00', 'nueva', null, '2026-05', 'cuota'],
        ['2026-05-31T21:13:00', 'nueva', null, '2026-06', 'cuota'],   // mayo ya pagado y junio libre: es la cuota de junio pagada el 31/05 a la noche
        ['2026-06-15T12:00:00', 'nueva', null, '2026-06', 'ajuste']], 'fechas, períodos y cruce con Impuestos');
      eq(r.ign, { Seguros: 1, Impuestos: 1 }, '"Seguros" e "Impuestos" de Wallet no son del auto');
      eq(errors, [], 'errores de consola');
      await ctx.close();
    });

    await test('T3.3 vincular pagos anteriores de Drivvo: muestra cuántos, no cambia montos y es idempotente', async () => {
      const { ctx, page, errors } = await openDemo(browser, base);
      await page.evaluate(async t => { const g = window.__garage; await g.executePlan(g.buildDrivvoPlan(t)); }, drivvo);
      await saveSettings(page, { recurrentes: { seguro: { id: 'seguro', tipo: 'seguro', nombre: 'Seguro', modo: 'mensual', diaVencimiento: 10, desde: '2026-11', activo: true } } });
      await settle(page);
      await goTab(page, 'ajustes');
      const btn = page.locator('#rec-vincular');
      eq(await btn.textContent(), 'Vincular pagos anteriores (1)', 'botón con la cantidad');
      await btn.click();
      await page.locator('#confirm-ok').click();
      await page.waitForFunction(() => window.__garage.state.expenses.some(e => e.recurrenteId === 'seguro'));
      await settle(page);
      const r = await page.evaluate(() => { const g = window.__garage, e = g.state.expenses.find(x => x.tipo === 'Seguro Automotor');
        return { e: [e.monto, e.fecha, e.recurrenteId, e.periodo, e.cubre, e.clase], otros: g.state.expenses.filter(x => x.recurrenteId).length, otra: g.buildVinculos().length }; });
      eq(r, { e: [45000, '2026-03-05T10:00:00', 'seguro', '2026-03', 1, 'cuota'], otros: 1, otra: 0 }, 'vínculo y segunda pasada');
      eq(await page.locator('#rec-vincular').count(), 0, 'el botón desaparece cuando no queda nada por vincular');
      eq(errors, [], 'errores de consola');
      await ctx.close();
    });

    await test('T4.5 respaldo JSON: lista blanca de ajustes (clave desconocida y tipos inválidos se ignoran; un respaldo legítimo entra completo)', async () => {
      const { ctx, page, errors } = await openDemo(browser, base);
      // Ajustes legítimos de todos los tipos que guarda la app.
      await page.evaluate(async t => { const g = window.__garage; await g.executePlan(g.buildDrivvoPlan(t)); }, drivvo);
      await saveSettings(page, { vencimientos: { vtv: '2026-11-20', seguro: '2027-03-01' }, noAplica: { oblea: true }, pendientes: { pastillas: '2026-11-01', presion: false },
        revisiones: { presion: [{ fecha: '2026-10-01', km: 209000 }] }, cuentas: ['Efectivo', 'Visa'], ipc: { '2026-09': 2.1 }, ipcFecha: '2026-11-01T10:00:00.000Z',
        recurrentes: { seguro: { id: 'seguro', tipo: 'seguro', nombre: 'Seguro', modo: 'mensual', diaVencimiento: 10, desde: '2026-11', activo: true, aseguradora: 'X', montoEstimado: 60000 } } });
      await settle(page);
      const legit = await page.evaluate(() => { const g = window.__garage, r = g.settingsDeRespaldo(g.state.settings);
        return { ign: r.ignorados, keys: Object.keys(g.state.settings).filter(k => !(k in r.limpio)), same: JSON.stringify(r.limpio.revisiones) === JSON.stringify(g.state.settings.revisiones) }; });
      eq(legit, { ign: [], keys: [], same: true }, 'un respaldo exportado por la app pasa entero');
      // Respaldo manipulado.
      const evil = JSON.stringify({ app: 'garage-radar', version: 1, refuels: [], expenses: [], settings: {
        hack: { x: 1 }, __proto__x: 1, vehiculo: { nombre: 'A'.repeat(5000), anio: 'dos mil' }, vencimientos: { vtv: '2027-01-01', otra: '2027-01-01', oblea: 'mañana' },
        cuentas: 'Visa', ultimoAceiteKm: -5, ultimoAceiteFecha: '2026-01-01', recurrentes: { seguro: { modo: 'mensual', diaVencimiento: 99, aseguradora: 7 }, raro: { modo: 'mensual' } } } });
      const r = await page.evaluate(async t => { const g = window.__garage, p = g.buildJsonPlan(t); g.showPlanPreview(p);
        return { ign: p.settingsIgnorados.sort(), s: p.settings }; }, evil);
      eq(r.ign, ['__proto__x', 'cuentas', 'hack', 'oblea', 'otra', 'raro', 'ultimoAceiteKm'], 'claves ignoradas');
      eq([r.s.vehiculo.nombre.length, r.s.vehiculo.anio, r.s.vencimientos, r.s.ultimoAceiteFecha, r.s.recurrentes.seguro.diaVencimiento, r.s.recurrentes.seguro.aseguradora],
        [60, null, { vtv: '2027-01-01' }, '2026-01-01', null, ''], 'valores saneados');
      assert(await page.locator('#imp-ign').isVisible(), 'la vista previa no avisa lo ignorado');
      await page.locator('#imp-go').click();
      await page.waitForFunction(() => window.__garage.state.settings.vencimientos.vtv === '2027-01-01');
      await settle(page);
      const after = await page.evaluate(() => { const s = window.__garage.state.settings; return { hack: 'hack' in s, cuentas: s.cuentas, nombre: s.vehiculo.nombre.length }; });
      eq(after, { hack: false, cuentas: ['Efectivo', 'Visa'], nombre: 60 }, 'tras importar no entra lo ignorado');
      eq(errors, [], 'errores de consola');
      await ctx.close();
    });

    await test('T5.1 borrar y deshacer restaura el gasto con el mismo ID; pasados 5 s el borrado queda firme', async () => {
      const { ctx, page, errors } = await openDemo(browser, base);
      await page.evaluate(async t => { const g = window.__garage; await g.executePlan(g.buildDrivvoPlan(t)); }, drivvo);
      await settle(page);
      const antes = await page.evaluate(() => { const g = window.__garage; return { n: g.state.expenses.length, aceite: g.state.settings.ultimoAceiteKm }; });
      await goTab(page, 'gastos');
      const id = await page.evaluate(() => window.__garage.state.expenses.find(e => e.tipo === 'Seguro Automotor').id);
      await page.locator(`[data-action=del-expense][data-id="${id}"]`).click();
      eq(await page.evaluate(() => window.__garage.state.expenses.length), antes.n - 1, 'desaparece al instante');
      const undo = page.locator('.toast.undo button');
      assert(await undo.isVisible(), 'falta el botón Deshacer');
      const box = await undo.boundingBox(), bar = await page.locator('#tabbar').boundingBox();
      assert(box.y + box.height <= bar.y, 'el toast tapa la barra inferior');
      await undo.click();
      await settle(page);
      const r1 = await page.evaluate(i => { const g = window.__garage; return { n: g.state.expenses.length, esta: g.state.expenses.some(e => e.id === i), store: g.store.__debug ? null : true, aceite: g.state.settings.ultimoAceiteKm }; }, id);
      eq([r1.n, r1.esta, r1.aceite], [antes.n, true, antes.aceite], 'deshacer restaura el mismo ID y los contadores');
      await page.waitForTimeout(5300);
      eq(await page.evaluate(i => window.__garage.state.expenses.some(e => e.id === i), id), true, 'deshacer no deja un borrado programado');
      // Borrar sin deshacer: a los 5 s se borra en el almacén (una suscripción nueva tampoco lo trae).
      await page.locator(`[data-action=del-expense][data-id="${id}"]`).click();
      await page.waitForTimeout(5300);
      const r2 = await page.evaluate(i => new Promise(res => { const g = window.__garage; const un = g.store.subscribe('expenses', d => { res({ store: d.some(e => e.id === i), n: g.state.expenses.length }); setTimeout(() => un && un(), 0); }); }), id);
      eq(r2, { store: false, n: antes.n - 1 }, 'borrado firme');
      eq(await page.locator('.toast.undo').count(), 0, 'el toast se va');
      eq(errors, [], 'errores de consola');
      await ctx.close();
    });

    await test('T5.2 error de escritura: aviso fijo y punto rojo hasta que otra escritura se confirma; pendiente sin conexión', async () => {
      const { ctx, page, errors } = await openDemo(browser, base);
      const hdr = () => page.evaluate(() => [document.querySelector('#hdr-dot').dataset.s, document.querySelector('#hdr-sync').textContent, !document.querySelector('#global-error').hidden]);
      await page.evaluate(() => window.__garage.writeFailed({ code: 'permission-denied', message: 'Missing or insufficient permissions.' }));
      await settle(page);
      const e1 = await hdr();
      eq([e1[0], e1[2]], ['err', true], 'error visible y persistente');
      await page.waitForTimeout(7000);
      eq((await hdr())[2], true, 'el aviso sigue después de que se van los toasts');
      await page.evaluate(() => window.__garage.writeOk()); await settle(page);
      eq((await hdr()).slice(0, 1).concat((await hdr())[2]), ['demo', false], 'una escritura buena lo limpia');
      // Sin conexión con cambios pendientes (en producción lo marca Firestore por colección).
      const off = await page.evaluate(() => { const g = window.__garage; g.state.online = false; g.setPending('expenses', true); g.setPending('settings', false);
        const r = g.state.pending; g.setPending('expenses', false); return [r, g.state.pending]; });
      eq(off, [true, false], 'una colección sin pendientes no borra lo pendiente de otra');
      eq(errors.filter(x => !x.includes('permission')), [], 'errores de consola');
      await ctx.close();
    });

    await test('T5.3 km estimado con fecha simulada; sin datos suficientes no inventa; "actualizar km" en un campo', async () => {
      const { ctx, page, errors } = await openDemo(browser, base);
      const mk = (id, fecha, odometro) => ({ id, fecha, odometro, combustible: 'NAFTA', grado: 'Nafta', volumen: 40, costoTotal: 50000, lleno: true, estacion: '', notas: '', origen: 'manual' });
      // Una sola carga: no hay ritmo → no estima.
      await page.evaluate(d => window.__garage.store.writeMany('refuels', d), [mk('r1', '2026-09-01T10:00:00', 200000)]);
      await settle(page);
      eq(await page.evaluate(() => window.__garage.derive().kmEst), null, 'sin ritmo no estima');
      // 30 km/día entre el 01/08 y el 01/10; el 05/11 (35 días después) se esperan 200000 + 2 * 30 * 30.5… → ritmo exacto con dos puntos.
      await page.evaluate(d => window.__garage.store.writeMany('refuels', d), [mk('r0', '2026-08-15T10:00:00', 198500), mk('r2', '2026-10-01T10:00:00', 200900)]);
      await settle(page);
      const e = await page.evaluate(() => { const D = window.__garage.derive(); return { est: D.kmEst, now: D.kmNow, alert: D.kmAlert, lbl: document.querySelector('#hdr-km-label').textContent, km: document.querySelector('#hdr-km').textContent }; });
      const ritmo = (200900 - 198500) / 47, esperado = 200900 + ritmo * 35;
      assert(Math.abs(e.est.km - esperado) <= esperado * 0.05, `estimado ${e.est.km} fuera de ±5 % de ${Math.round(esperado)}`);
      eq([e.now, e.alert, e.lbl, e.km.startsWith('≈')], [200900, e.est.km, 'Km estimados', true], 'encabezado marca el estimado');
      // Actualizar km: un campo, guardar.
      await page.locator('[data-action=update-km]').click();
      await page.locator('#km-val').fill('190000');
      await page.locator('#km-form button[type=submit]').click();
      assert(await page.locator('#km-err').isVisible(), 'acepta menos km que el último registro');
      await page.locator('#km-val').fill('202.150');
      await page.locator('#km-form button[type=submit]').click();
      await page.locator('#km-form').waitFor({ state: 'detached' });
      await settle(page);
      const a = await page.evaluate(() => { const g = window.__garage, D = g.derive(); return { m: g.state.settings.kmManual, now: D.kmNow, est: D.kmEst, lbl: document.querySelector('#hdr-km-label').textContent }; });
      eq(a, { m: { km: 202150, fecha: '2026-11-05' }, now: 202150, est: null, lbl: 'Km actuales' }, 'tras actualizar deja de estimar');
      eq(errors, [], 'errores de consola');
      await ctx.close();
    });

    await test('ventana temporal: costo por km y rendimiento solo con los últimos N meses', async () => {
      const { ctx, page, errors } = await openDemo(browser, base);
      const r = await page.evaluate(async () => {
        const g = window.__garage, iso = m => { const d = new Date(); d.setMonth(d.getMonth() - m); return d.toISOString().slice(0, 10); };
        // 30 meses atrás: 100000 km, lleno; 18 m: 110000 km, lleno 800 L ($400.000); 2 m: 120000 km, lleno 800 L ($40.000)
        const mk = (id, m, odo, tot) => ({ id, fecha: iso(m), combustible: 'NAFTA', odometro: odo, volumen: 800, costoTotal: tot, lleno: true });
        for (const x of [mk('a', 30, 100000, 1000), mk('b', 18, 110000, 400000), mk('c', 2, 120000, 40000)]) await g.store.save('refuels', x);
        await new Promise(r => setTimeout(r, 80));
        const all = g.derive(0), w12 = g.derive(12);
        return { all: [all.fuelTotal, all.span, all.eff.NAFTA.count], w12: [w12.fuelTotal, w12.span, w12.eff.NAFTA.count, w12.nFuel], kmNow: [all.kmNow, w12.kmNow] };
      });
      eq(r.all, [441000, 20000, 2], 'todo el historial');
      eq(r.w12, [40000, 10000, 1, 1], 'ventana 12 meses: km desde el último registro anterior');
      eq(r.kmNow, [120000, 120000], 'kmNow no depende de la ventana');
      eq(errors, [], 'errores de consola');
      await ctx.close();
    });

    await test('M2 pesos reales: factor IPC, costo por km real y sin IPC cae a nominal', async () => {
      const { ctx, page, errors } = await openDemo(browser, base);
      const r = await page.evaluate(async () => {
        const g = window.__garage, ym = m => { const d = new Date(); d.setDate(1); d.setMonth(d.getMonth() - m); return d.toISOString().slice(0, 7); };
        const f = (ipc, a, b) => g.ipcFactor(ipc, a, b);
        const out = { f: [f({ '2026-02': 10, '2026-03': 10 }, '2026-01', '2026-03'), f({ '2026-02': 10 }, '2026-01', '2026-03'), f({ '2026-02': 10 }, '2026-02', '2026-03')] };
        const iso = m => ym(m) + '-15';
        const mk = (id, m, odo, tot) => ({ id, fecha: iso(m), combustible: 'NAFTA', odometro: odo, volumen: 100, costoTotal: tot, lleno: true });
        for (const x of [mk('a', 3, 1000, 0), mk('b', 2, 1100, 1000)]) await g.store.save('refuels', x);
        await new Promise(r => setTimeout(r, 80));
        out.sin = [g.derive(0).cpkReal, g.derive(0).cpk];
        // IPC 10 % el mes pasado y 10 % este mes (o el último publicado): el gasto de hace 2 meses pesa 1,1 · 1,1
        await g.store.saveSettings({ ipc: { [ym(1)]: 10, [ym(0)]: 10 } });
        await new Promise(r => setTimeout(r, 80));
        const D = g.derive(0); out.con = [D.cpk, D.cpkReal, D.ipcMes === ym(0)];
        return out;
      });
      eq(r.f.map(x => +x.toFixed(4)), [1.21, 1.1, 1], 'factor IPC');
      eq(r.sin, [null, 10], 'sin IPC: no hay versión real');
      eq(r.con.map(x => typeof x === 'number' ? +x.toFixed(4) : x), [10, 12.1, true], 'con IPC: 1000 de hace 2 meses → 1210 / 100 km');
      eq(errors, [], 'errores de consola');
      await ctx.close();
    });

    await test('M3 desglose por km: las partes suman el costo por km (con y sin IPC)', async () => {
      const { ctx, page, errors } = await openDemo(browser, base);
      const r = await page.evaluate(async () => {
        const g = window.__garage, ym = m => { const d = new Date(); d.setDate(1); d.setMonth(d.getMonth() - m); return d.toISOString().slice(0, 7); };
        const mk = (id, m, odo, tot) => ({ id, fecha: ym(m) + '-15', combustible: 'NAFTA', odometro: odo, volumen: 100, costoTotal: tot, lleno: true });
        for (const x of [mk('a', 3, 1000, 0), mk('b', 2, 1100, 1000)]) await g.store.save('refuels', x);
        await g.store.save('expenses', { id: 'e1', fecha: ym(2) + '-16', categoria: 'TRAMITES', tipo: 'Seguro', monto: 500, odometro: 1100 });
        await new Promise(r => setTimeout(r, 80));
        const sum = D => Object.values(D.parts).reduce((a, b) => a + b, 0);
        const a = g.derive(0); const nominal = [sum(a), a.cpk, a.parts.COMBUSTIBLE, a.parts.TRAMITES];
        await g.store.saveSettings({ ipc: { [ym(1)]: 10, [ym(0)]: 10 } });
        await new Promise(r => setTimeout(r, 80));
        const b = g.derive(0); return { nominal, real: [sum(b), b.cpkReal] };
      });
      eq(r.nominal.map(x => +x.toFixed(4)), [15, 15, 10, 5], 'nominal: 1500 / 100 km');
      eq(r.real.map(x => +x.toFixed(4)), [18.15, 18.15], 'real: 1500 × 1,21 / 100 km');
      eq(errors, [], 'errores de consola');
      await ctx.close();
    });

    await test('F1 cuenta y cuotas: obligatoria al guardar, se conserva y «Sin cuenta» queda sin enviar', async () => {
      const { ctx, page, errors } = await openDemo(browser, base);
      await page.evaluate(() => window.__garage.store.saveSettings({ cuentas: ['Mercado Pago', 'Visa'] }));
      await settle(page);
      await goTab(page, 'gastos');
      await page.locator('[data-action=new-expense]').click();
      await page.locator('#gx-form').waitFor({ state: 'visible' });
      eq(await page.locator('#gx-cuenta').inputValue(), '', 'con dos cuentas no hay ninguna preseleccionada');
      await page.locator('#gx-monto').fill('1000');
      await page.locator('#gx-form button[type=submit]').click();
      assert(await page.locator('#gx-error').isVisible(), 'sin cuenta debería mostrar un error');
      eq(await page.evaluate(() => window.__garage.state.expenses.length), 0, 'no se guardó sin cuenta');
      await page.locator('#gx-cuenta').selectOption('Visa'); 
      eq(await page.locator('#gx-cuotas').count(), 0, 'no hay campo de cuotas: vienen con el resumen');
      await page.locator('#gx-form button[type=submit]').click();
      await page.locator('#gx-form').waitFor({ state: 'detached' });
      await settle(page);
      eq(await page.evaluate(() => window.__garage.state.expenses.map(e => [e.cuenta, e.cuotas])), [['Visa', 1]], 'cuenta guardada, cuotas siempre 1');
      // El siguiente gasto propone la última cuenta usada; «Sin cuenta» se guarda como null.
      await page.locator('[data-action=new-expense]').click();
      eq(await page.locator('#gx-cuenta').inputValue(), 'Visa', 'propone la última cuenta usada');
      await page.locator('#gx-monto').fill('500'); await page.locator('#gx-cuenta').selectOption('__none');
      await page.locator('#gx-form button[type=submit]').click();
      await page.locator('#gx-form').waitFor({ state: 'detached' });
      await settle(page);
      eq(await page.evaluate(() => window.__garage.state.expenses.map(e => String(e.cuenta)).sort()), ['Visa', 'null'], 'sin cuenta queda en null');
      eq(errors, [], 'errores de consola');
      await ctx.close();
    });

    await test('F2 envío a Finanzas: sobre compatible con el vector común, evento válido, cola y rechazos', async () => {
      const { ctx, page, errors } = await openDemo(browser, base);
      const vec = JSON.parse(await readFile(new URL('./fixtures/vector-finanzas.json', import.meta.url), 'utf8'));   // copia del vector común de Finanzas (clave de prueba)
      const r = await page.evaluate(async v => {
        const g = window.__garage, out = {};
        // 1) el cifrado es el de Finanzas: reproduce el sobre del vector común byte a byte
        const s = await g.cifrarSobre(g.deb64u(v.k), 'carga', new TextEncoder().encode(v.carga.claro), v.carga.id, g.deb64u(v.carga.iv));
        out.vector = s.datos === v.carga.sobre.datos;
        // 2) evento
        out.ev = g.fzEvent('gasto', { id: 'abc123', fecha: '2026-11-17T10:00:00', categoria: 'OTROS', tipo: 'Peaje', descripcion: '', monto: 1500.5, cuenta: 'Mercado Pago', cuotas: 1, odometro: null });
        out.fuel = g.fzEvent('combustible', { id: 'f1', fecha: '2026-11-17T10:00:00', combustible: 'GNC', estacion: 'YPF', volumen: 13.48, costoTotal: 9692.12, odometro: 216188, cuenta: 'Visa', cuotas: 3 });
        out.sinCuenta = g.fzEvent('gasto', { id: 'x1', fecha: '2026-11-17', monto: 10, cuenta: null });
        out.idLargo = g.fzId('a'.repeat(100)).length;
        // 3) cola: vincular, 500 se reintenta, 200 la saca, 403 va a rechazados
        const k = g.b64u(new Uint8Array(32).fill(7)), token = 'T'.repeat(40);
        localStorage.setItem('gr_fz_link', JSON.stringify({ url: 'https://buzon.workers.dev', k, token }));
        localStorage.setItem('gr_fz_outbox', JSON.stringify([out.ev, out.fuel]));
        const llamadas = []; let modo = 500;
        const fake = async (url, o) => { const id = JSON.parse(o.body).id; llamadas.push([url, o.headers.Authorization === 'Bearer ' + token, JSON.parse(o.body).tipo, id]);
          const st = modo === 'mixto' ? (id === 'gr-abc123' ? 403 : 200) : modo; return { ok: st === 200, status: st }; };
        await g.flushOutbox(fake); out.tras500 = [g.fzStatus().pend, llamadas.length];
        modo = 'mixto'; await g.flushOutbox(fake); out.tras = [g.fzStatus().pend, g.fzStatus().bad.map(b => b.status)];
        out.llamada = llamadas[0];
        return out;
      }, vec);
      eq(r.vector, true, 'sobre idéntico al vector común de Finanzas');
      eq(r.ev, { v: 1, origen: 'garage', evento: 'crea', id: 'gr-abc123', tipo: 'gasto', fecha: '2026-11-17', cuenta: 'Mercado Pago', cuotas: 1, monto: '1500.50', categoria: 'Peaje', grupo: 'OTROS', descripcion: '' }, 'evento de gasto');
      eq([r.fuel.litros, r.fuel.combustible, r.fuel.odometro, r.fuel.monto, r.fuel.cuotas], ['13.48', 'GNC', '216188', '9692.12', 3], 'evento de combustible');
      eq([r.sinCuenta, r.idLargo], [null, 64], 'sin cuenta no hay evento; el id se acota a 64');
      eq(r.tras500, [2, 1], '500: se corta y queda todo pendiente');
      eq(r.tras, [0, [403]], '403 sale de la cola a rechazados y el 200 siguiente la vacía');
      eq(r.llamada, ['https://buzon.workers.dev/api/buzon', true, 'garage', 'gr-abc123'], 'URL, token y sobre garage');
      eq(errors, [], 'errores de consola');
      await ctx.close();
    });

    await test('F4 editar y borrar lo ya enviado: corrige con lo de Finanzas, anula, y lo no enviado no sale', async () => {
      const { ctx, page, errors } = await openDemo(browser, base);
      const r = await page.evaluate(() => {
        const g = window.__garage, out = {}, cola = () => JSON.parse(localStorage.getItem('gr_fz_outbox') || '[]');
        localStorage.removeItem('gr_fz_link');   // sin vincular: la cola se llena y no se manda
        const d = { id: 'abc123', fecha: '2026-11-17T10:00:00', categoria: 'OTROS', tipo: 'Peaje', descripcion: '', monto: 1500, cuenta: 'Efectivo', cuotas: 1, odometro: null };
        g.fzQueue(g.fzEvent('gasto', d));
        // el alta todavía en la cola: editar la rehace y borrar la saca, sin corrige ni anula
        out.rehecha = [g.fzCambio('gasto', { ...d, monto: 1800 }), cola().map(e => [e.evento, e.monto])];
        out.sacada = [g.fzCambio('gasto', d, true), cola().length, g.fzCambio('gasto', d, true), cola().length];
        // ya enviada
        g.fzQueue(g.fzEvent('gasto', d)); localStorage.setItem('gr_fz_outbox', '[]');
        out.aviso0 = g.fzCambio('gasto', { ...d, descripcion: 'Autopista' });
        out.aviso1 = g.fzCambio('gasto', { ...d, monto: 2000, cuenta: 'Ualá' });
        g.fzCambio('gasto', d, true);
        out.cola = cola();
        out.despues = [g.fzCambio('gasto', d), cola().length];   // tras anular ya no se manda nada de ese gasto
        out.conCuenta = [g.fzCambio('gasto', { ...d, id: 'sincta' }, false, { ...d, id: 'sincta', cuenta: '' }), cola().slice(-1).map(e => [e.evento, e.monto, e.cuenta])];
        localStorage.setItem('gr_fz_outbox', JSON.stringify(cola().slice(0, -1)));
        out.otroEquipo = [g.fzCambio('gasto', { ...d, id: 'otro' }, false, { ...d, id: 'otro' }), cola().length];   // tenía cuenta: lo mandó otro dispositivo
        out.nunca = [g.fzCambio('gasto', { ...d, id: 'viejo' }, true), cola().length];
        return out;
      });
      eq(r.rehecha, ['', [['crea', '1800.00']]], 'alta sin enviar: se rehace con el monto nuevo');
      eq(r.conCuenta, ['', [['crea', '1500.00', 'Efectivo']]], 'cargado sin cuenta y corregido después: sale como alta');
      eq(r.otroEquipo, ['', r.nunca[1]], 'uno que ya tenía cuenta no se reenvía');
      eq(r.sacada, ['', 0, '', 0], 'alta sin enviar: borrar la saca de la cola');
      eq([r.aviso0, r.aviso1 !== ''], ['', true], 'avisa solo si cambia monto/cuenta/cuotas');
      eq(r.cola.map(e => [e.evento, e.gasto, e.rev, e.monto, e.cuenta]), [['corrige', 'gr-abc123', 1, '1500.00', 'Efectivo'], ['corrige', 'gr-abc123', 2, '1500.00', 'Efectivo'], ['anula', 'gr-abc123', 3, undefined, undefined]], 'corrige con lo de Finanzas y anula, rev creciente');
      eq([r.cola[0].descripcion, new Set(r.cola.map(e => e.id)).size, r.cola.every(e => /^gr-[A-Za-z0-9_-]{22}$/.test(e.id) && e.id !== e.gasto)], ['Autopista', 3, true], 'cada evento con id propio');
      eq([r.despues, r.nunca], [['', 3], ['', 3]], 'lo anulado o nunca enviado no manda nada');
      eq(errors, [], 'errores de consola');
      await ctx.close();
    });

    await test('Usuarios sintéticos: lo que escriben en «Tipo» sugiere el concepto y la categoría correctos', async () => {
      const { ctx, page, errors } = await openDemo(browser, base);
      const casos = [   // [lo que escribe un usuario real o descuidado, categoría esperada, texto que debe figurar entre las sugerencias]
        ['Controlé la presión de los neumáticos', 'PREVENTIVO', 'Presión'], ['presion', 'PREVENTIVO', 'Presión'], ['PRESIÓN GOMAS', 'PREVENTIVO', 'Presión'],
        ['cambio de aceite', 'PREVENTIVO', 'Aceite'], ['Alineacion y balanceo', 'PREVENTIVO', 'Alineación'], ['rotacion', 'PREVENTIVO', 'Rotación'],
        ['lavadero', 'OTROS', 'Lavadero'], ['Lavado y encerado', 'OTROS', 'Lavadero'], ['peaje', 'OTROS', 'Peaje'], ['Autopista Bs As-La Plata', 'OTROS', 'Peaje'],
        ['cochera', 'OTROS', 'Estacionamiento'], ['estacionamiento', 'OTROS', 'Estacionamiento'], ['grua', 'OTROS', 'Grúa'],
        ['multa', 'TRAMITES', 'Multa'], ['vtv', 'TRAMITES', 'VTV'], ['Seguro del auto', 'TRAMITES', 'Seguro'], ['patente cuota 11', 'TRAMITES', 'Patente'],
        ['taller', 'REPARACION', 'Taller'], ['gomeria pinchadura', 'REPARACION', 'Cubierta'], ['repuesto espejo', 'REPARACION', 'Repuesto'],
        ['pastillas de freno', 'PREVENTIVO', 'Pastillas'], ['bateria', 'PREVENTIVO', 'Batería'], ['escobillas', 'PREVENTIVO', 'Escobillas']];
      const r = await page.evaluate(casos => casos.map(([t]) => { const s = window.__garage.sugerirTipo(t); return [t, s[0] && s[0].cat, s.map(x => x.label).join('|')]; }), casos);
      const fallos = r.filter((x, i) => x[1] !== casos[i][1] || !x[2].includes(casos[i][2]));
      eq(fallos, [], 'cada frase sugiere su concepto y su categoría');
      const vacio = await page.evaluate(() => [window.__garage.sugerirTipo('xy'), window.__garage.sugerirTipo('zzzzqq'), window.__garage.sugerirTipo('')].map(a => a.length));
      eq(vacio, [0, 0, 0], 'texto corto o desconocido: sin sugerencias (no inventa)');
      eq(errors, [], 'errores de consola');
      await ctx.close();
    });

    await test('Pantalla: el Tipo sugiere y ajusta la categoría; las marcas de combustible son botones', async () => {
      const { ctx, page, errors } = await openDemo(browser, base);
      await goTab(page, 'gastos');
      await page.locator('[data-action=new-expense]').click();
      await page.locator('#gx-tipo').fill('lavadero');
      eq(await page.locator('#gx-cat').inputValue(), 'OTROS', 'lavadero pasa la categoría a Otros sin tocarla');
      await page.locator('#gx-tipo').fill('Controlé la presión');
      eq([await page.locator('#gx-cat').inputValue(), await page.locator('#gx-sug .chip').first().textContent()].map(x => x.slice(0, 7)), ['PREVENT', 'Presión'], 'presión: preventivo y chip sugerido');
      await page.locator('#gx-sug .chip').first().click();
      assert((await page.locator('#gx-tipo').inputValue()).startsWith('Presión'), 'el chip completa el Tipo');
      eq(await page.locator('[data-reset=presion]').isVisible(), true, 'aparece el contador de presión');
      await page.locator('#gx-cat').selectOption('REPARACION'); await page.locator('#gx-tipo').fill('peaje');
      eq(await page.locator('#gx-cat').inputValue(), 'REPARACION', 'si elegiste la categoría a mano no se pisa');
      await page.locator('#gx-form [data-modal-close]').click();
      await goTab(page, 'cargas');
      await page.locator('[data-action=new-refuel]').click();
      await page.locator('[data-marca=Shell]').click();
      eq([await page.locator('#fl-estacion').inputValue(), await page.locator('[data-marca=Shell]').getAttribute('aria-pressed')], ['Shell', 'true'], 'marca por botón');
      await page.locator('[data-marca=Otra]').click();
      await page.locator('#fl-estacion').fill('Bandera blanca Ruta 5');
      eq(await page.locator('[data-marca=Otra]').getAttribute('aria-pressed'), 'true', '«Otra» queda marcada con texto libre');
      eq(errors, [], 'errores de consola');
      await ctx.close();
    });

    await test('Visita al taller: varios trabajos de una vez, mismo grupo, contadores y total', async () => {
      const { ctx, page, errors } = await openDemo(browser, base);
      await page.evaluate(() => window.__garage.store.saveSettings({ cuentas: ['Efectivo'] }));
      await settle(page);
      await goTab(page, 'gastos');
      await page.locator('[data-action=new-visit]').click();
      await page.locator('#vs-odo').fill('250000'); await page.locator('#vs-cuenta').selectOption('Efectivo');
      await page.locator('summary', { hasText: 'Neumáticos' }).click();
      await page.locator('#vs-c-0').check(); await page.locator('#vs-p-0').fill('20000');   // rotación
      await page.locator('#vs-c-2').check(); await page.locator('#vs-p-2').fill('15000');   // balanceo
      await page.locator('#vs-mas').click(); await page.locator('.vs-otro input[name=t]').fill('lavadero'); await page.locator('.vs-otro input[name=p]').fill('5000');
      assert((await page.locator('#vs-suma').textContent()).includes('40.000'), 'muestra la suma');
      await page.locator('#vs-total').fill('99999');
      await page.locator('#vs-form button[type=submit]').click();
      assert(await page.locator('#vs-error').isVisible(), 'total distinto de la suma debería rechazarse');
      await page.locator('#vs-total').fill('');
      await page.locator('#vs-form button[type=submit]').click();
      await page.locator('#vs-form').waitFor({ state: 'detached' });
      await settle(page);
      const r = await page.evaluate(() => { const g = window.__garage, e = g.state.expenses; return { n: e.length, grupos: new Set(e.map(x => x.grupoId)).size, tipos: e.map(x => [x.tipo, x.categoria, x.monto]).sort(), odo: g.state.settings.ultimoRotacionKm, cola: JSON.parse(localStorage.getItem('gr_fz_outbox') || '[]').map(x => x.grupo).sort() }; });
      eq([r.n, r.grupos, r.odo], [3, 1, 250000], 'tres gastos, un grupo, contador de rotación al odómetro');
      eq(r.tipos.map(x => x[1]).sort(), ['OTROS', 'PREVENTIVO', 'PREVENTIVO'], 'el trabajo libre toma la categoría sugerida');
      eq(r.cola, ['OTROS', 'PREVENTIVO', 'PREVENTIVO'], 'cada trabajo viaja a Finanzas como un gasto');
      eq(errors, [], 'errores de consola');
      await ctx.close();
    });

    await test('B3 lo que manda Finanzas: se descifra, se guarda con su id y recién después se borra del buzón', async () => {
      const { ctx, page, errors } = await openDemo(browser, base);
      const r = await page.evaluate(async () => {
        const g = window.__garage, out = {}, kb = new Uint8Array(32).fill(7), k = g.b64u(kb), token = 'T'.repeat(40);
        localStorage.setItem('gr_fz_link', JSON.stringify({ url: 'https://buzon.workers.dev', k, token }));
        const base = { v: 1, origen: 'finanzas', evento: 'crea', tipo: 'gasto', fecha: '2026-11-20', monto: '4500,50', cuenta: 'Visa', cuotas: 1, categoria: 'Lavadero', categoria_vehiculo: 'LAVADERO', descripcion: 'Lavado' };
        const evs = [{ ...base, id: 'fz-mov1' }, { ...base, id: 'fz-mov2', tipo: 'combustible', combustible: 'GNC', categoria_vehiculo: undefined }, { ...base, id: 'fz-mov3', categoria_vehiculo: 'PEAJES' },
          { v: 1, origen: 'finanzas', evento: 'anula', id: 'fz-mov3-r1', gasto: 'fz-mov3', rev: 1 }, { ...base, id: 'fz-mov4', origen: 'garage' }];
        const sobres = []; for (const e of evs) sobres.push(await g.cifrarSobre(kb, 'salida', new TextEncoder().encode(JSON.stringify(e)), e.id));
        sobres.push({ ...(await g.cifrarSobre(new Uint8Array(32).fill(9), 'salida', new TextEncoder().encode('{}'), 'fz-mala')) });   // otra clave: no abre, queda
        const borrados = []; let caer = false;
        const fake = async (url, o = {}) => {
          if (o.method === 'DELETE') { if (caer) throw new Error('sin red'); borrados.push(decodeURIComponent(url.split('/').pop())); return { ok: true, status: 200 }; }
          return { ok: o.headers.Authorization === 'Bearer ' + token, status: 200, json: async () => sobres };
        };
        await g.fzPull(fake);
        await new Promise(r => setTimeout(r, 50));
        out.gastos = g.state.expenses.filter(e => e.origen === 'finanzas').map(e => [e.id, e.categoria, e.tipo, e.monto, e.cuenta, e.fecha]);
        out.compl = g.fzStatus().compl.map(c => [c.id, c.combustible]);
        out.borrados = [...borrados];
        borrados.length = 0; await g.fzPull(fake);   // segunda pasada: nada se duplica
        out.dup = g.state.expenses.filter(e => e.origen === 'finanzas').length;
        // patente pagada desde Finanzas: el vencimiento avanza una sola vez; un pago muy anterior no lo mueve
        await g.store.saveSettings({ recurrentes: { patente: { tipo: 'patente', modo: 'manual', proximo: '2026-12-10', mesesSugeridos: 2, activo: true } } });
        const pat = async (id, fecha, anula) => {
          const e = anula ? { v: 1, origen: 'finanzas', evento: 'anula', id, gasto: anula, rev: 1 }
            : { ...base, id, fecha, categoria: 'Patente', categoria_vehiculo: 'TRAMITES', recurrente: 'patente', periodo: fecha.slice(0, 7) };
          sobres.splice(0, sobres.length, await g.cifrarSobre(kb, 'salida', new TextEncoder().encode(JSON.stringify(e)), id));
          await g.fzPull(fake); await g.fzPull(fake); await new Promise(r => setTimeout(r, 50));
          return g.state.settings.recurrentes.patente.proximo;
        };
        out.pat = [await pat('fz-pat1', '2026-10-05'), await pat('fz-pat2', '2026-12-09'), await pat('fz-pat3', '2027-05-01')];
        // anular: el que no movió la fecha no la toca; el último la devuelve; uno anterior a otro pago ya no
        out.anula = [await pat('fz-pat1-r1', '', 'fz-pat1'), await pat('fz-pat3-r1', '', 'fz-pat3')];
        await pat('fz-pat4', '2027-02-09'); await pat('fz-pat5', '2027-04-09'); out.anula.push(await pat('fz-pat4-r1', '', 'fz-pat4'), await pat('fz-pat5-r1', '', 'fz-pat5'));
        return out;
      });
      eq(r.gastos, [['fz-mov1', 'OTROS', 'Lavadero', 4500.5, 'Visa', '2026-11-20T12:00:00']], 'el lavadero entra como Otros/Lavadero con su id; el peaje anulado no queda');
      eq(r.compl, [['fz-mov2', 'GNC']], 'el combustible queda por completar');
      eq(r.borrados, ['fz-mov1', 'fz-mov2', 'fz-mov3', 'fz-mov3-r1', 'fz-mov4'], 'se borran los guardados y los inválidos; el que no abre queda en el buzón');
      eq(r.dup, 1, 'no se duplica');
      eq(r.pat, ['2026-12-10', '2027-02-10', '2027-07-01'], 'pagar la patente desde Finanzas adelanta el próximo vencimiento');
      eq(r.anula, ['2027-07-01', '2027-02-10', '2027-06-10', '2027-04-10'], 'anular ese pago en Finanzas devuelve el vencimiento de antes, solo si nadie lo movió después');
      eq(errors, [], 'errores de consola');
      await ctx.close();
    });

    await test('B3 corrige: Finanzas corrige un gasto ya mandado sin pisar lo que cargaste acá', async () => {
      const { ctx, page, errors } = await openDemo(browser, base);
      const r = await page.evaluate(async () => {
        const g = window.__garage, out = {}, kb = new Uint8Array(32).fill(7), token = 'T'.repeat(40);
        localStorage.setItem('gr_fz_link', JSON.stringify({ url: 'https://buzon.workers.dev', k: g.b64u(kb), token }));
        let sobres = [];
        const fake = async (url, o = {}) => o.method === 'DELETE' ? { ok: true, status: 200 } : { ok: true, status: 200, json: async () => sobres };
        const manda = async (...evs) => {
          sobres = []; for (const e of evs) sobres.push(await g.cifrarSobre(kb, 'salida', new TextEncoder().encode(JSON.stringify(e)), e.id));
          await g.fzPull(fake); await new Promise(r => setTimeout(r, 30));
        };
        const base = { v: 1, origen: 'finanzas', evento: 'crea', tipo: 'gasto', fecha: '2026-11-20', monto: '1000.00', cuenta: 'Visa', cuotas: 1, categoria: 'Peajes', categoria_vehiculo: 'PEAJES', descripcion: 'Peaje' };
        const corr = (gasto, rev, mas) => ({ ...base, evento: 'corrige', id: `${gasto}-r${rev}`, gasto, rev, ...mas });
        const de = id => g.state.expenses.find(e => e.id === id), ver = id => { const e = de(id); return e ? [e.fecha.slice(0, 10), e.monto, e.cuenta, e.categoria, e.tipo, e.descripcion, e.odometro] : null; };
        // sin tocar acá: entra todo
        await manda({ ...base, id: 'fz-movc1' });
        await manda(corr('fz-movc1', 2, { fecha: '2026-11-22', monto: '1500.50', cuenta: 'Efectivo', categoria_vehiculo: 'LAVADERO', descripcion: 'Lavado' }));
        out.todo = ver('fz-movc1');
        await manda(corr('fz-movc1', 1, { monto: '9.00' }), corr('fz-movc1', 2, { monto: '8.00' }), { ...base, id: 'fz-movc1' });   // vieja, repetida y alta repetida
        out.vieja = ver('fz-movc1');
        // editado acá: manda Finanzas en la plata y la fecha; lo demás se queda
        await manda({ ...base, id: 'fz-movc2', categoria_vehiculo: 'REPARACION' });
        await g.store.save('expenses', { ...de('fz-movc2'), odometro: 250000, categoria: 'PREVENTIVO', tipo: 'Aceite', local: 'Taller', noReinicia: ['aceite'] });
        await manda(corr('fz-movc2', 1, { monto: '2000.00', categoria_vehiculo: 'TRAMITES', descripcion: 'Service' }));
        out.editado = [...ver('fz-movc2'), de('fz-movc2').local, de('fz-movc2').noReinicia];
        // anterior a `fz`: no se sabe qué se editó
        await manda({ ...base, id: 'fz-movc3' }); const { fz, ...sinFz } = de('fz-movc3'); await g.store.save('expenses', { ...sinFz, tipo: 'Autopista' });
        await manda(corr('fz-movc3', 1, { monto: '3000.00', categoria_vehiculo: 'LAVADERO' })); out.legado = ver('fz-movc3');
        // borrado acá no vuelve; corrige y después anula en el mismo viaje; inválidos
        await g.store.remove('expenses', 'fz-movc3'); await manda(corr('fz-movc3', 2, {})); out.borrado = ver('fz-movc3');
        await manda({ ...base, id: 'fz-movc4' }, corr('fz-movc4', 1, { monto: '5.00' }), { v: 1, origen: 'finanzas', evento: 'anula', id: 'fz-movc4-r2', gasto: 'fz-movc4', rev: 2 }, corr('fz-movc4', 3, {})); out.anulado = ver('fz-movc4');
        out.malos = [corr('fz-movc1', 0, {}), corr('gr-abc123', 1, { id: 'fz-x-r1' }), corr('fz-movc1', 5, { monto: '-1' })].map(e => g.fzEntrante(e, e.id));
        // combustible: actualiza el pendiente, y si ya lo completaste no lo trae de vuelta
        const nafta = { tipo: 'combustible', combustible: 'GNC', categoria_vehiculo: undefined };
        await manda({ ...base, ...nafta, id: 'fz-movn1' }, corr('fz-movn1', 1, { ...nafta, monto: '700.00' }), corr('fz-movn2', 1, nafta));
        out.compl = g.fzStatus().compl.map(c => [c.id, c.monto, c.combustible]);
        // patente: mover la fecha del pago rehace el vencimiento que había adelantado
        const prox = () => g.state.settings.recurrentes.patente.proximo, pat = { categoria: 'Patente', categoria_vehiculo: 'TRAMITES', recurrente: 'patente' };
        await g.store.saveSettings({ recurrentes: { patente: { tipo: 'patente', modo: 'manual', proximo: '2026-12-10', mesesSugeridos: 2, activo: true } } });
        await manda({ ...base, ...pat, id: 'fz-movp1', fecha: '2026-12-09', periodo: '2026-12' }); out.pat = [prox()];
        await manda(corr('fz-movp1', 1, { ...pat, fecha: '2027-03-01', periodo: '2027-03' })); out.pat.push(prox(), de('fz-movp1').periodo);
        await manda(corr('fz-movp1', 2, { ...pat, fecha: '2026-10-01', periodo: '2026-10' })); out.pat.push(prox());
        return out;
      });
      eq(r.todo, ['2026-11-22', 1500.5, 'Efectivo', 'OTROS', 'Lavadero', 'Lavado', null], 'sin ediciones acá, la corrección entra entera');
      eq(r.vieja, r.todo, 'una revisión vieja, repetida o el alta repetida no cambian nada');
      eq(r.editado, ['2026-11-20', 2000, 'Visa', 'PREVENTIVO', 'Aceite', 'Service', 250000, 'Taller', ['aceite']], 'conserva odómetro, tipo, lugar y contadores cargados acá');
      eq(r.legado, ['2026-11-20', 3000, 'Visa', 'OTROS', 'Autopista', 'Peaje', null], 'anterior a fz: corrige la plata y conserva el resto');
      eq([r.borrado, r.anulado], [null, null], 'lo borrado o anulado no vuelve con una corrección');
      eq(r.malos, [null, null, null], 'correcciones inválidas se descartan');
      eq(r.compl, [['fz-movn1', 700, 'GNC']], 'el combustible pendiente toma el monto corregido');
      eq(r.pat, ['2027-02-10', '2027-05-01', '2027-03', '2026-12-10'], 'el vencimiento de la patente sigue a la fecha corregida');
      eq(errors, [], 'errores de consola');
      await ctx.close();
    });

    await test('importar recorta los textos a lo que aceptan las reglas de Firestore', async () => {
      const { ctx, page, errors } = await openDemo(browser, base);
      const r = await page.evaluate(() => {
        const g = window.__garage, x = 'x'.repeat(900);
        const p = g.buildJsonPlan(JSON.stringify({ app: 'garage-radar', version: 1, refuels: [{ id: 'r1', fecha: '2026-11-01T10:00:00', odometro: 1000, combustible: 'GNC', volumen: 10, costoTotal: 100, estacion: x, notas: x }],
          expenses: [{ id: 'e1', fecha: '2026-11-01T10:00:00', categoria: 'OTROS', tipo: x, descripcion: x, local: x, monto: 5, odometro: null }], settings: {} }));
        const f = p.refuels[0], e = p.expenses[0];
        return [f.estacion.length, f.notas.length, e.tipo.length, e.descripcion.length, e.local.length];
      });
      eq(r, [120, 500, 120, 500, 120], 'largos');
      eq(errors, [], 'errores de consola');
      await ctx.close();
    });

    await test('import de respaldo JSON aplica ajustes y conteo de alertas', async () => {
      const { ctx, page, errors } = await openDemo(browser, base);
      const res = await page.evaluate(async t => {
        const g = window.__garage, p = g.buildJsonPlan(t);
        const r = await g.executePlan(p);
        return { refuels: p.refuels.length, expenses: p.expenses.length, rejected: p.rejected.length, inserted: r.inserted };
      }, backup);
      eq(res, { refuels: 2, expenses: 1, rejected: 0, inserted: 3 }, 'plan JSON');
      await settle(page);
      const st = await page.evaluate(() => { const s = window.__garage.state.settings; return [s.ultimoNeumaticosKm, s.ultimoNeumaticosFecha, s.vencimientos?.vtv]; });
      eq(st, [205000, '2025-12-01', '2026-11-20'], 'ajustes del respaldo (la clave vieja de neumáticos no se borra)');
      // T1.2: los tres ítems de neumáticos heredan km y fecha de ultimoNeumaticosKm/Fecha.
      const tires = await page.evaluate(() => { const s = window.__garage.state.settings;
        return ['Rotacion', 'Alineacion', 'Balanceo'].map(k => [s[`ultimo${k}Km`], s[`ultimo${k}Fecha`]]).concat([[!!s.migraciones?.neumaticos3]]); });
      eq(tires, [[205000, '2025-12-01'], [205000, '2025-12-01'], [205000, '2025-12-01'], [true]], 'neumáticos migrados desde el respaldo');
      // km actual 214.600: rotación/alineación/balanceo vencen a los 215.000 (faltan 400 ≤ 1.000 de aviso); alineación y
      // balanceo además vencen por fecha el 01/12/2026 (26 días ≤ 30). Aceite: 219.100 km / 15/02/2027.
      const s = await alertSummary(page);
      // El seguro del respaldo (vencimientos.seguro = 01/03/2027) migra a recurrente mensual: al día hasta marzo.
      // T5.3: el último registro es del 20/09; a ~26,8 km/día el estimado al 05/11 (≈ 215.834 km) ya pasó los 215.000 de neumáticos.
      eq(s, { total: 32, red: ['oblea', 'ultimoAlineacionKm', 'ultimoBalanceoKm', 'ultimoRotacionKm'], yellow: ['vtv'], green: ['pruebaHidraulica', 'seguro', 'ultimoAceiteKm'], none: 24 }, 'conteo de alertas con reloj fijo en 2026-11-05');
      eq(errors, [], 'errores de consola');
      await ctx.close();
    });

    await test('T1.2 catálogo >= 25 ítems, 8 grupos y claves únicas', async () => {
      const { ctx, page, errors } = await openDemo(browser, base);
      const c = await page.evaluate(() => {
        const g = window.__garage, items = g.SERVICE_ITEMS, all = [...g.DATE_ALERTS, ...items];
        const keys = items.flatMap(a => [a.key, a.fkey]).concat(g.DATE_ALERTS.map(a => a.key));
        const ids = all.map(a => a.id);
        return { alerts: g.computeAlerts(g.derive()).length, items: items.length,
          keysUnique: new Set(keys).size === keys.length, idsUnique: new Set(ids).size === ids.length,
          groups: [...new Set(all.map(a => a.grupo))].sort().join('|') === [...g.GROUPS].sort().join('|') && g.GROUPS.length,
          tipos: [...new Set(items.map(a => a.tipo))].sort(),
          bad: items.filter(a => !(a.km || a.meses) || !a.prioridad || !a.fuente || !a.motivo).map(a => a.id),
          legacy: Object.fromEntries(['aceite', 'bujias', 'distribucion', 'filtroAire', 'filtroComb', 'liquidoFrenos', 'refrigerante', 'gnc'].map(id => [id, items.find(a => a.id === id)?.key])),
          gnc: items.filter(a => a.grupo === 'GNC').map(a => a.id), distribucion: items.find(a => a.id === 'distribucion').km };
      });
      assert(c.alerts >= 25, `computeAlerts devuelve ${c.alerts} ítems (< 25)`);
      eq({ items: c.items, keysUnique: c.keysUnique, idsUnique: c.idsUnique, groups: c.groups, tipos: c.tipos, bad: c.bad },
        { items: 28, keysUnique: true, idsUnique: true, groups: 8, tipos: ['inspeccion', 'service'], bad: [] }, 'forma del catálogo');
      eq(c.legacy, { aceite: 'ultimoAceiteKm', bujias: 'ultimoBujiasKm', distribucion: 'ultimoDistribucionKm', filtroAire: 'ultimoFiltroAireKm',
        filtroComb: 'ultimoFiltroCombKm', liquidoFrenos: 'ultimoFrenosKm', refrigerante: 'ultimoRefrigeranteKm', gnc: 'ultimoGncKm' }, 'claves heredadas sin cambios');
      eq([c.gnc, c.distribucion], [['gnc'], 50000], 'GNC con un solo ítem y distribución a 50.000 km');
      eq(errors, [], 'errores de consola');
      await ctx.close();
    });

    await test('T1.2 migración neumáticos idempotente', async () => {
      const { ctx, page, errors } = await openDemo(browser, base);
      const r = await page.evaluate(() => {
        const m = window.__garage.migrateSettings;
        const old = { ultimoNeumaticosKm: 205000, ultimoNeumaticosFecha: '2025-12-01', ultimoAlineacionKm: null, ultimoBalanceoKm: 207000 };
        const p1 = m(old), s1 = { ...old, ...p1 }, p2 = m(s1);
        return { p1, p2, empty: m({}), keepsOld: [s1.ultimoNeumaticosKm, s1.ultimoNeumaticosFecha] };
      });
      eq(r.p1, { migraciones: { neumaticos3: true }, ultimoRotacionKm: 205000, ultimoRotacionFecha: '2025-12-01', ultimoAlineacionKm: 205000,
        ultimoAlineacionFecha: '2025-12-01', ultimoBalanceoFecha: '2025-12-01' }, 'primera corrida (null cuenta como vacío; no pisa balanceo 207.000)');
      eq(r.p2, {}, 'segunda corrida');
      eq(r.empty, {}, 'sin datos viejos no hace nada');
      eq(r.keepsOld, [205000, '2025-12-01'], 'la clave vieja queda');
      // En la app: la migración corre al recibir los ajustes y una segunda vuelta no cambia nada.
      await page.evaluate(() => window.__garage.store.saveSettings({ ultimoNeumaticosKm: 205000, ultimoNeumaticosFecha: '2025-12-01' }));
      await page.waitForFunction(() => window.__garage.state.settings.migraciones?.neumaticos3);
      const before = await page.evaluate(() => JSON.stringify(window.__garage.state.settings));
      await page.evaluate(() => window.__garage.store.saveSettings({}));
      await settle(page);
      eq(await page.evaluate(() => JSON.stringify(window.__garage.state.settings)), before, 'ajustes tras una segunda vuelta');
      eq(errors, [], 'errores de consola');
      await ctx.close();
    });

    await test('T1.2 bujías avisa a 15.000 km', async () => {
      const { ctx, page, errors } = await openDemo(browser, base);
      const at = async odo => page.evaluate(async odo => {
        const g = window.__garage;
        await g.store.saveSettings({ ultimoBujiasKm: 200000 });
        await g.store.save('refuels', { id: 'bj', fecha: '2026-11-01T10:00:00', odometro: odo, combustible: 'GNC', grado: null, volumen: 10, costoTotal: 7000, lleno: true, estacion: '', notas: '', origen: 'manual' });
        await new Promise(r => setTimeout(r, 30));
        const a = g.computeAlerts(g.derive()).find(x => x.id === 'bujias');
        return [a.st, a.kmPart.target];
      }, odo);
      eq(await at(212999), ['green', 215000], 'a 2.001 km del cambio');
      eq(await at(213000), ['yellow', 215000], 'a 2.000 km del cambio');
      eq(await at(215000), ['red', 215000], 'a los 15.000 km');
      eq(errors, [], 'errores de consola');
      await ctx.close();
    });

    await test("T1.3 grupos presentes y 'no aplica' oculto", async () => {
      const { ctx, page, errors } = await openDemo(browser, base);
      await goTab(page, 'vencimientos');
      // Neumáticos con un ítem de cada estado (por fecha, reloj en 05/11/2026): presión vencida, profundidad próxima, alineación al día.
      await saveSettings(page, { ultimoPresionFecha: '2026-09-01', ultimoProfundidadFecha: '2025-11-20', ultimoAlineacionFecha: '2026-06-01', noAplica: { matafuego: true } });
      await settle(page);
      const heads = await page.$$eval('#radar-list .rgroup .group-head h3', els => els.map(e => e.textContent));
      eq(heads, ['Neumáticos', 'Frenos', 'Suspensión', 'Eléctrico', 'Motor', 'Confort', 'Legal', 'GNC'], 'encabezados de grupo');
      eq(await rowStates(page, '#radar-list .rgroup[data-grupo="Neumáticos"] .alert'),
        [['presion', 'red'], ['profundidad', 'yellow'], ['alineacion', 'green'], ['rotacion', 'none'], ['balanceo', 'none']], 'orden por urgencia dentro del grupo');
      eq(await page.locator('#radar-list .rgroup[data-grupo="Neumáticos"] .group-head').getAttribute('aria-expanded'), 'true', 'grupo con rojos abierto');
      eq(await page.locator('#radar-list .rgroup[data-grupo="Confort"] .group-body').isHidden(), true, 'grupo sin rojos ni amarillos colapsado');
      const na = await page.evaluate(() => ({ radar: !!document.querySelector('#radar-list [data-id="matafuego"]'), next: !!document.querySelector('#next-list [data-id="matafuego"]'),
        alerts: window.__garage.computeAlerts(window.__garage.derive()).some(a => a.id === 'matafuego') }));
      eq(na, { radar: false, next: false, alerts: false }, "'no aplica' fuera de todas las listas");
      eq(await page.locator('#radar-list .alert[data-id="luces"]').count(), 1, 'el resto del grupo Legal sigue');
      eq(errors, [], 'errores de consola');
      await ctx.close();
    });

    await test('ruta: orden por cercanía, sin ritmo, tope de 7 y menos de 3 sin línea', async () => {
      const { ctx, page, errors } = await openDemo(browser, base);
      await goTab(page, 'vencimientos');
      const r = await page.evaluate(() => {
        const g = window.__garage;
        const f = (id, days, st) => ({ id, kind: 'date', st, days, iso: '2026-11-05' });
        const k = (id, rem, st) => ({ id, kind: 'service', st, main: { by: 'km', rem }, kmPart: { rem } });
        const A = [f('lejos', 90, 'green'), k('km20', 200, 'yellow'), f('atrasada', -40, 'red'), k('pasado', -100, 'red'), f('pronto', 5, 'yellow'), { id: 'x', st: 'none' }];
        const ids = o => Object.fromEntries(Object.entries(o).map(([n, l]) => [n, l.map(p => p.a.id)]));
        return { con: ids(g.rutaParadas(A, 10)), sin: ids(g.rutaParadas(A, null)),
          ayer: g.ritmoKm([{ odometro: 1000, fecha: '2026-10-05' }, { odometro: 1310, fecha: '2026-11-04' }], '2026-11-05'),
          corto: g.ritmoKm([{ odometro: 1000, fecha: '2026-11-01' }, { odometro: 1310, fecha: '2026-11-04' }], '2026-11-05') };
      });
      eq(r.con, { vencidas: ['atrasada', 'pasado'], proximas: ['pronto', 'km20', 'lejos'], porKm: [] }, 'con ritmo, todo en la línea');
      eq(r.sin, { vencidas: ['atrasada'], proximas: ['pronto', 'lejos'], porKm: ['pasado', 'km20'] }, 'sin ritmo, los km aparte');
      eq([r.ayer, r.corto], [310 / 30, null], 'ritmo con el último registro de ayer; con 3 días no hay');
      const paradas = () => page.locator('#radar-list .ruta .parada').count();
      await saveSettings(page, { vencimientos: {}, recurrentes: {}, ultimoPresionFecha: '2026-09-01', ultimoProfundidadFecha: '2025-11-20' });
      await settle(page);
      const base2 = await paradas();
      await saveSettings(page, { vencimientos: { vtv: '2026-12-01', oblea: '2027-04-01', pruebaHidraulica: '2027-05-01' },
        ultimoAlineacionFecha: '2026-06-01', ultimoRotacionFecha: '2026-06-01', ultimoBalanceoFecha: '2026-06-01', ultimoBateriaFecha: '2026-06-01' });
      await settle(page);
      eq(await paradas(), 7, 'tope de 7');
      await page.locator('#radar-list [data-action=ruta-mas]').click();
      await settle(page);
      assert(await paradas() > 7, 'ver más muestra el resto');
      assert(base2 >= 1, 'arranca con paradas: ' + base2);
      eq(errors, [], 'errores de consola');
      await ctx.close();
    });

    await test('avisos: el km y la fecha propuesta no se guardan sin tocar «Sí»; sin pendientes no festeja si faltan datos', async () => {
      const { ctx, page, errors } = await openDemo(browser, base);
      await goTab(page, 'vencimientos');
      const venc = () => page.evaluate(() => (window.__garage.state.settings.vencimientos || {}).vtv || null);
      const fila = page.locator('#radar-list .alert[data-id=vtv]');
      eq(await fila.locator('[data-action=venc-ok]').count(), 0, 'sin gasto no hay propuesta');
      await page.evaluate(async () => { const g = window.__garage;
        await g.store.writeMany('expenses', [{ id: 'e_vtv', fecha: '2026-03-10T10:00:00', odometro: null, categoria: 'TRAMITES', tipo: 'VTV', descripcion: '', monto: 1, local: '', grupoId: null, vencimientoId: 'vtv' }]);
        await g.store.writeMany('refuels', [{ id: 'r1', fecha: '2026-09-01T10:00:00', odometro: 1000, combustible: 'GNC', cantidad: 10, precio: 1, costoTotal: 10, lleno: true },
          { id: 'r2', fecha: '2026-10-01T10:00:00', odometro: 1600, combustible: 'GNC', cantidad: 10, precio: 1, costoTotal: 10, lleno: true }]); });
      await settle(page);
      eq(await venc(), null, 'nada guardado todavía');
      await page.locator('#radar-list .rgroup[data-grupo="Legal"] .group-head').click();
      await fila.locator('[data-action=venc-ok]').click();
      await settle(page);
      eq(await venc(), '2027-03-10', 'fecha del gasto + 12 meses');
      const km = () => page.evaluate(() => (window.__garage.state.settings.kmManual || {}).km || null);
      eq(await km(), null, 'km sin guardar');
      await page.locator('#radar-list [data-action=km-ok]').click();
      await settle(page);
      assert(await km() > 1600, 'km confirmado: ' + await km());
      eq(await page.locator('#radar-list [data-action=km-ok]').count(), 0, 'la pregunta desaparece');
      const txt = await page.locator('#radar-list').textContent();
      assert(/Faltan datos de \d+ ítems/.test(txt) && !/Nada vence/.test(txt), 'con datos faltantes no festeja');
      await page.evaluate(async () => { const g = window.__garage, na = {};
        for (const a of [...g.DATE_ALERTS, ...g.SERVICE_ITEMS]) if (a.id !== 'vtv') na[a.id] = true;
        await g.store.saveSettings({ noAplica: na }); });
      await settle(page);
      eq(await page.locator('#radar-list .libre b').textContent(), 'Nada vence en los próximos 30 días', 'todo cargado y al día');
      await page.evaluate(() => window.__garage.store.saveSettings({ vencimientos: { vtv: '2026-11-10' } }));
      await settle(page);
      eq(await page.locator('#radar-list .libre').count(), 0, 'con algo próximo no hay buena noticia');
      eq(errors, [], 'errores de consola');
      await ctx.close();
    });

    await test('ruta: km y fecha sin ritmo, vence hoy, singulares y la portada en su medida', async () => {
      const { ctx, page, errors } = await openDemo(browser, base);
      const r = await page.evaluate(() => {
        const g = window.__garage;
        const s = (id, st, rem, days, fst) => ({ id, kind: 'service', st, main: { by: 'km', rem }, kmPart: { rem }, datePart: { days, st: fst, iso: '2026-11-08' } });
        const A = [s('aceite', 'yellow', 900, 3, 'yellow'), s('pasadoLejos', 'red', -300, 200, 'green'), s('pasadoCerca', 'red', -300, 10, 'yellow'),
          s('ambos', 'red', -300, -5, 'red'), { id: 'hoy', kind: 'date', st: 'red', days: 0, iso: '2026-11-05' }];
        return Object.fromEntries(Object.entries(g.rutaParadas(A, null)).map(([n, l]) => [n, l.map(p => p.a.id)]));
      });
      eq(r, { vencidas: ['ambos', 'pasadoCerca'], proximas: ['hoy', 'aceite'], porKm: ['pasadoLejos'] }, 'reparto sin ritmo');
      await settle(page);
      const alto = await page.evaluate(() => { const c = getComputedStyle(document.querySelector('.hero.ruta')); return c.display; });
      eq(alto, 'block', 'la ruta de Vencimientos no toca la portada');
      await goTab(page, 'vencimientos');
      await saveSettings(page, { vencimientos: { vtv: '2026-11-05', oblea: '2026-11-04', pruebaHidraulica: '2026-11-06' }, ultimoAceiteKm: 100000, ultimoAceiteFecha: '2025-11-08' });
      await settle(page);
      const sub = id => page.locator(`#radar-list .parada[data-id=${id}] .parada-txt span`).textContent();
      eq(await sub('vtv'), 'Vence hoy · 05/11/2026', 'vence hoy');
      eq(await sub('oblea'), 'Vencida · venció hace 1 día · 04/11/2026', 'ayer, en singular');
      eq(await sub('pruebaHidraulica'), 'Próxima · mañana · 06/11/2026', 'mañana');
      const fila = id => page.evaluate(id => { const e = document.querySelector(`#radar-list .alert[data-id=${id}]`); return ['.badge', '.alert-big', '.alert-sub'].map(q => e.querySelector(q).textContent); }, id);
      eq(await fila('vtv'), ['Vence hoy', '0días', 'Vence 05/11/2026 · vence hoy'], 'fila: vence hoy no es vencida');
      eq(await fila('oblea'), ['Vencida', '-1día', 'Vence 04/11/2026 · venció hace 1 día'], 'fila: ayer, en singular');
      eq(await fila('pruebaHidraulica'), ['Próxima', '1día', 'Vence 06/11/2026 · mañana'], 'fila: mañana');
      assert(/en 3 días · 08\/11\/2026 · o en [\d.]+ km/.test(await sub('aceite')), 'nombra la fecha y los km: ' + await sub('aceite'));
      eq(errors, [], 'errores de consola');
      await ctx.close();
    });

    await test('T1.4 onboarding completo deja 0 ítems sin configurar', async () => {
      const { ctx, page, errors } = await openDemo(browser, base);
      await goTab(page, 'vencimientos');
      const progress = () => page.locator('.ob-progress').textContent();
      await page.locator('#radar-list [data-action=onboarding]').click();
      await page.locator('#ob-form').waitFor({ state: 'visible' });
      eq(await progress(), 'Ítem 1 de 31 · Legal', 'primer ítem');
      const first = await page.locator('#ob-form').getAttribute('id') && await page.evaluate(() => window.__garage.computeAlerts(window.__garage.derive()).find(a => a.st === 'none').id);
      // 1) cargar dato real
      await page.locator('#ob-fecha').fill('2027-05-01');
      await page.locator('#ob-save').click();
      await page.waitForFunction(() => document.querySelector('.ob-progress')?.textContent.startsWith('Ítem 2 '));
      // 2) "no aplica"
      const second = await page.evaluate(() => window.__garage.computeAlerts(window.__garage.derive()).find(a => a.st === 'none').id);
      await page.locator('#ob-na').click();
      await page.waitForFunction(() => document.querySelector('.ob-progress')?.textContent.startsWith('Ítem 3 '));
      // 3) cerrar a mitad y retomar sin perder lo cargado
      await page.locator('#ob-form [data-modal-close]').click();
      await page.locator('#ob-form').waitFor({ state: 'detached' });
      const mid = await page.evaluate(() => { const s = window.__garage.state.settings; return { vtv: s.vencimientos?.vtv, na: s.noAplica }; });
      eq([first, mid.vtv, second, mid.na], ['vtv', '2027-05-01', 'oblea', { oblea: true }], 'respuestas guardadas al salir');
      await page.locator('#radar-list [data-action=onboarding]').click();
      await page.locator('#ob-form').waitFor({ state: 'visible' });
      eq(await progress(), 'Ítem 1 de 29 · GNC', 'retoma con los 29 pendientes');
      // 4) "no sé" en todo el resto
      for (let i = 0; i < 40 && await page.locator('#ob-form').count(); i++) {
        const before = await progress();
        await page.locator('#ob-unknown').click();
        await page.waitForFunction(b => { const p = document.querySelector('.ob-progress'); return !p || p.textContent !== b; }, before);
      }
      eq(await page.locator('#ob-form').count(), 0, 'el onboarding terminó');
      await settle(page);
      const s = await alertSummary(page);
      const exp = await page.evaluate(() => window.__garage.state.expenses.length);
      eq({ none: s.none, total: s.total, red: s.red.length, green: s.green, expenses: exp }, { none: 0, total: 30, red: 29, green: ['vtv'], expenses: 0 }, 'resultado del onboarding');
      eq(await page.locator('#radar-list [data-action=onboarding]').count(), 0, 'sin llamado a acción al terminar');
      eq(errors, [], 'errores de consola');
      await ctx.close();
    });

    await test('T1.4 onboarding de un ítem por km guarda el contador', async () => {
      const { ctx, page, errors } = await openDemo(browser, base);
      await page.evaluate(() => window.__garage.openOnboarding('bujias'));
      await page.locator('#ob-km').fill('210000');
      await page.locator('#ob-save').click();
      await page.locator('#ob-form').waitFor({ state: 'detached' });
      await settle(page);
      const a = await page.evaluate(() => { const g = window.__garage; const x = g.computeAlerts(g.derive()).find(a => a.id === 'bujias'); return [g.state.settings.ultimoBujiasKm, x.st, x.kmPart?.target]; });
      eq(a, [210000, 'green', 225000], 'bujías configurado sin cargas registradas');
      eq(errors, [], 'errores de consola');
      await ctx.close();
    });

    await test('T1.5 Resumen lista todos los rojos y amarillos', async () => {
      const { ctx, page, errors } = await openDemo(browser, base);
      await goTab(page, 'resumen');
      await saveSettings(page, {
        vencimientos: { vtv: '2026-10-01', oblea: '2026-11-01', pruebaHidraulica: '2026-11-20', seguro: '2026-11-25' },   // 2 rojos, 2 amarillos
        pendientes: { bateria: '2026-11-05', luces: '2026-11-05' },                                                    // 2 rojos ("no sé")
        ultimoPresionFecha: '2026-09-01',                                                                               // 1 rojo
        ultimoProfundidadFecha: '2025-11-20', ultimoMatafuegoFecha: '2025-11-25',                                       // 2 amarillos
        ultimoAlineacionFecha: '2026-06-01', ultimoEscobillasFecha: '2026-06-01'                                        // 2 al día
      });
      await settle(page);
      const rows = await rowStates(page, '#next-list > .alert');
      eq({ red: rows.filter(r => r[1] === 'red').length, yellow: rows.filter(r => r[1] === 'yellow').length, other: rows.filter(r => !['red', 'yellow'].includes(r[1])).length },
        { red: 5, yellow: 4, other: 0 }, 'filas visibles en Resumen');
      eq(await page.locator('#next-ok summary').textContent(), '2 al día', 'línea "N al día"');
      eq(await page.locator('#next-ok').getAttribute('open'), null, '"al día" colapsado');
      await page.locator('#next-list [data-action=onboarding]').click();
      await page.locator('#ob-form').waitFor({ state: 'visible' });
      await page.locator('#ob-form [data-modal-close]').click();
      await page.locator('#ob-form').waitFor({ state: 'detached' });
      // Sin ítems sin configurar no hay llamado a acción.
      await page.evaluate(() => { const g = window.__garage; return g.store.saveSettings({ noAplica: Object.fromEntries(g.computeAlerts(g.derive()).filter(a => a.st === 'none').map(a => [a.id, true])) }); });
      await settle(page);
      eq(await page.locator('#next-list [data-action=onboarding]').count(), 0, 'sin llamado a acción cuando no hay ítems sin configurar');
      eq(errors, [], 'errores de consola');
      await ctx.close();
    });

    await test('T1.6 marcar revisado reinicia sin gasto', async () => {
      const { ctx, page, errors } = await openDemo(browser, base);
      await goTab(page, 'vencimientos');
      await page.evaluate(() => window.__garage.store.save('refuels', { id: 'mr', fecha: '2026-11-01T10:00:00', odometro: 214000, combustible: 'GNC', grado: null, volumen: 10, costoTotal: 7000, lleno: true, estacion: '', notas: '', origen: 'manual' }));
      await saveSettings(page, { pendientes: { luces: '2026-11-01' }, ultimoPastillasKm: 200000, ultimoPastillasFecha: '2025-01-01', ultimoAceiteFecha: '2025-01-01' });
      await settle(page);
      eq(await page.locator('#radar-list .alert[data-id="aceite"] [data-action=mark-reviewed]').count(), 0, 'un service no tiene el botón');
      eq(await page.locator('#radar-list [data-action=mark-reviewed]').count(), await page.evaluate(() => window.__garage.SERVICE_ITEMS.filter(a => a.tipo === 'inspeccion').length), 'un botón por inspección');
      await page.locator('#radar-list .alert[data-id="luces"] [data-action=mark-reviewed]').click();
      await page.locator('#radar-list .alert[data-id="pastillas"] [data-action=mark-reviewed]').click();
      await settle(page);
      const r = await page.evaluate(() => { const g = window.__garage, s = g.state.settings, A = g.computeAlerts(g.derive());
        return { luces: A.find(a => a.id === 'luces').st, pastillas: A.find(a => a.id === 'pastillas').st, expenses: g.state.expenses.length,
          rev: s.revisiones.luces, km: [s.ultimoPastillasKm, s.ultimoPastillasFecha] }; });
      eq(r, { luces: 'green', pastillas: 'green', expenses: 0, rev: [{ fecha: '2026-11-05', km: 214000 }], km: [214000, '2026-11-05'] }, 'estado tras marcar revisado');
      const sub = await page.locator('#radar-list .alert[data-id="luces"] .alert-sub').textContent();
      assert(sub.includes('revisado el 05/11/2026'), `la fila no muestra la última revisión: "${sub}"`);
      eq(errors, [], 'errores de consola');
      await ctx.close();
    });

    await test('T1.7 casillas de reinicio según el tipo', async () => {
      const { ctx, page, errors } = await openDemo(browser, base);
      const m = await page.evaluate(() => {
        const items = window.__garage.SERVICE_ITEMS, ids = t => items.filter(a => a.match({ tipo: t })).map(a => a.id);
        return Object.fromEntries(['Cambio de aceite', 'Rotar neumáticos', 'Neumáticos - Alineación', 'Bujías', 'Control de pérdidas GNC', 'Carga de GNC', 'Filtro de aire de la cabina', 'Aceite de caja', 'Lavadero'].map(t => [t, ids(t)]));
      });
      eq(m, { 'Cambio de aceite': ['aceite'], 'Rotar neumáticos': ['rotacion'], 'Neumáticos - Alineación': ['alineacion'], 'Bujías': ['bujias'],
        'Control de pérdidas GNC': ['gnc'], 'Carga de GNC': [], 'Filtro de aire de la cabina': ['filtroHabitaculo'], 'Aceite de caja': ['aceiteCaja'], 'Lavadero': [] }, 'tipo → contadores');
      await page.locator('#fab').click();
      await page.locator('[data-action=quick-expense]').click();
      await page.locator('#gx-tipo').fill('Cambio de aceite');
      const shown = await page.$$eval('#gx-resets [data-reset]', els => els.filter(e => !e.hidden).map(e => [e.dataset.reset, e.querySelector('input').checked]));
      eq(shown, [['aceite', true]], 'casillas visibles para "Cambio de aceite"');
      eq(errors, [], 'errores de consola');
      await ctx.close();
    });

    await test('T1.7 editar gasto viejo no retrocede contador', async () => {
      const { ctx, page, errors } = await openDemo(browser, base);
      await goTab(page, 'gastos');
      await page.evaluate(async () => {
        const g = window.__garage;
        await g.store.writeMany('expenses', [
          { id: 'old', fecha: '2024-11-01T10:00:00', odometro: 180000, categoria: 'PREVENTIVO', tipo: 'Cambio de aceite', descripcion: '', monto: 50000, local: '', grupoId: null, origen: 'manual' },
          { id: 'new', fecha: '2026-10-01T10:00:00', odometro: 212000, categoria: 'PREVENTIVO', tipo: 'Cambio de aceite', descripcion: '', monto: 90000, local: '', grupoId: null, origen: 'manual' }]);
        await g.store.saveSettings({ ultimoAceiteKm: 212000, ultimoAceiteFecha: '2026-10-01' });
      });
      await settle(page);
      const counter = () => page.evaluate(() => { const s = window.__garage.state.settings; return [s.ultimoAceiteKm, s.ultimoAceiteFecha]; });
      // Editar el gasto de hace 2 años tildando la casilla del aceite.
      await page.locator('[data-action=edit-expense][data-id=old]').click();
      const box = page.locator('#gx-resets [data-reset=aceite] input');
      eq(await box.isChecked(), false, 'al editar, la casilla arranca destildada');
      await box.check();
      await page.locator('#gx-desc').fill('editado');
      await page.locator('#gx-form button[type=submit]').click();
      await page.locator('#gx-form').waitFor({ state: 'detached' });
      await settle(page);
      eq(await page.evaluate(() => window.__garage.state.expenses.find(e => e.id === 'old').descripcion), 'editado', 'el gasto se editó');
      eq(await counter(), [212000, '2026-10-01'], 'contador tras editar el gasto viejo');
      // Borrar el gasto más reciente no deja el contador por debajo de otro gasto.
      await page.locator('[data-action=del-expense][data-id=new]').click();
      await page.waitForTimeout(5300);   // T5.1: sin confirmación; el borrado queda firme a los 5 s
      await page.waitForFunction(() => window.__garage.state.expenses.length === 1);
      await settle(page);
      eq(await counter(), [212000, '2026-10-01'], 'contador tras borrar el gasto más reciente');
      eq(errors, [], 'errores de consola');
      await ctx.close();
    });

    await test('Configurar: guardar sin cambios no toca los ajustes y "no aplica" se tilda desde la UI', async () => {
      const { ctx, page, errors } = await openDemo(browser, base);
      await goTab(page, 'vencimientos');
      await saveSettings(page, { vehiculo: { nombre: 'Auto', modelo: 'Voyage', anio: 2015, tanque: 50 }, vencimientos: { vtv: '2026-11-20' },
        ultimoAceiteKm: 209100, ultimoAceiteFecha: '2026-02-15', ultimoNeumaticosKm: 205000, ultimoNeumaticosFecha: '2025-12-01', noAplica: { escape: true } });
      await page.waitForFunction(() => window.__garage.state.settings.migraciones?.neumaticos3);
      const before = await page.evaluate(() => JSON.stringify(window.__garage.state.settings));
      // Simula la carrera de M1: el formulario se abre y después llega un valor nuevo (otro dispositivo o la migración).
      await page.locator('[data-view=vencimientos] [data-action=open-settings]').click();
      await page.locator('#st-form').waitFor({ state: 'visible' });
      await saveSettings(page, { ultimoBateriaFecha: '2026-10-10' });
      await settle(page);
      await page.locator('#st-form button[type=submit]').click();
      await page.locator('#st-form').waitFor({ state: 'detached' });
      await settle(page);
      const after = await page.evaluate(() => window.__garage.state.settings);
      eq(JSON.stringify({ ...after, ultimoBateriaFecha: undefined }), JSON.stringify({ ...JSON.parse(before), ultimoBateriaFecha: undefined }), 'ajustes tras guardar sin cambios');
      eq(after.ultimoBateriaFecha, '2026-10-10', 'un valor llegado con el formulario abierto no se pisa con null');
      await page.locator('[data-view=vencimientos] [data-action=open-settings]').click();
      await page.locator('#st-form details.more-info:not(#st-fz) summary').click();
      await page.locator('[data-noaplica=kitSeguridad]').check();
      await page.locator('#st-form button[type=submit]').click();
      await page.locator('#st-form').waitFor({ state: 'detached' });
      await settle(page);
      eq(await page.locator('#radar-list .alert[data-id="kitSeguridad"]').count(), 0, '"no aplica" tildado en Configurar oculta el ítem');
      eq(await page.evaluate(() => window.__garage.state.settings.noAplica), { escape: true, kitSeguridad: true }, 'mapa noAplica');
      eq(errors, [], 'errores de consola');
      await ctx.close();
    });

    // ---------------------------- S2 · pagos recurrentes ----------------------------
    const seedRec = (page, recs, expenses = []) => page.evaluate(async ([recs, expenses]) => {
      const g = window.__garage;
      if (expenses.length) await g.store.writeMany('expenses', expenses);
      await g.store.saveSettings({ recurrentes: recs });
    }, [recs, expenses]);
    const recPago = (id, recurrenteId, periodo, monto, extra = {}) => ({ id, fecha: `${periodo}-08T10:00:00`, odometro: null, categoria: 'TRAMITES', tipo: 'Seguro', descripcion: '',
      monto, local: '', grupoId: null, origen: 'manual', recurrenteId, periodo, cubre: 1, clase: 'cuota', ...extra });
    const SEG = (extra = {}) => ({ seguro: { id: 'seguro', nombre: 'Seguro', tipo: 'seguro', modo: 'mensual', diaVencimiento: 10, desde: '2026-10', activo: true, ...extra } });

    await test('T2.2 crear recurrente (seguro mensual y patente con próximo vencimiento +2 meses); desactivar conserva el historial', async () => {
      const { ctx, page, errors } = await openDemo(browser, base);
      await goTab(page, 'ajustes');
      // Seguro: día de vencimiento y monto estimado.
      await page.locator('#rec-list [data-action=rec-edit][data-tipo=seguro]').click();
      await page.locator('#rc-form').waitFor({ state: 'visible' });
      eq(await page.evaluate(() => [document.querySelector('#rc-modo').value, document.querySelector('#rc-desde').value]), ['mensual', '2026-11'], 'el seguro arranca en modo mensual desde el mes actual');
      await page.locator('#rc-dia').fill('10');
      await page.locator('#rc-monto').fill('60000');
      await page.locator('#rc-aseg').fill('Aseguradora <b>Ficticia</b>');
      await page.locator('#rc-inicio').fill('2026-01');
      await page.locator('#rc-form button[type=submit]').click();
      await page.locator('#rc-form').waitFor({ state: 'detached' });
      await settle(page);
      const seg = await page.evaluate(() => { const r = window.__garage.state.settings.recurrentes.seguro;
        return [r.tipo, r.modo, r.diaVencimiento, r.desde, r.montoEstimado, r.aseguradora, r.inicioPoliza, r.activo]; });
      eq(seg, ['seguro', 'mensual', 10, '2026-11', 60000, 'Aseguradora <b>Ficticia</b>', '2026-01', true], 'seguro guardado');
      assert(!(await page.locator('#rec-list b').count()), 'el nombre de la aseguradora no se escapó en Ajustes');
      // Patente: sin día fijo; el próximo vencimiento se prellena a +2 meses.
      await page.locator('#rec-list [data-action=rec-edit][data-tipo=patente]').click();
      await page.locator('#rc-form').waitFor({ state: 'visible' });
      eq(await page.evaluate(() => ['modo', 'proximo', 'meses'].map(k => document.querySelector('#rc-' + k).value)), ['manual', '2027-01-05', '2'], 'patente prellenada');
      assert(await page.locator('#rc-dia').isHidden(), 'la patente no pide día fijo');
      await page.locator('#rc-form button[type=submit]').click();
      await page.locator('#rc-form').waitFor({ state: 'detached' });
      await settle(page);
      const al = await page.evaluate(() => { const g = window.__garage; return g.computeAlerts(g.derive()).filter(a => a.kind === 'rec').map(a => [a.id, a.st, a.iso, a.monto]); });
      eq(al, [['seguro', 'yellow', '2026-11-10', 60000], ['patente', 'green', '2027-01-05', null]], 'alertas de los dos recurrentes');
      // Cada pago de patente guarda el próximo vencimiento (prellenado a +2 meses, editable).
      await page.evaluate(() => window.__garage.openAlertExpense('patente'));
      eq(await page.evaluate(() => [gx('next'), gx('periodo')]), ['2027-03-05', '2027-01'], 'pago de patente: próximo vencimiento y período');
      await page.locator('#gx-monto').fill('20000');
      await page.locator('#gx-next').fill('2027-04-15');
      await page.locator('#gx-form button[type=submit]').click();
      await page.locator('#gx-form').waitFor({ state: 'detached' });
      await settle(page);
      eq(await page.evaluate(() => window.__garage.state.settings.recurrentes.patente.proximo), '2027-04-15', 'el pago actualiza el próximo vencimiento de la patente');
      // Desactivar la patente: sale de las alertas y sus pagos quedan.
      await page.locator('#rec-list [data-action=rec-edit][data-tipo=patente]').click();
      await page.locator('#rc-activo').uncheck();
      await page.locator('#rc-form button[type=submit]').click();
      await page.locator('#rc-form').waitFor({ state: 'detached' });
      await settle(page);
      const off = await page.evaluate(() => { const g = window.__garage, r = g.recurrentesList().find(x => x.id === 'patente');
        return [g.computeAlerts(g.derive()).some(a => a.id === 'patente'), g.recPayments(r).length, g.state.expenses.length]; });
      eq(off, [false, 1, 1], 'patente desactivada: sin alerta, con historial');
      assert((await page.locator('#rec-list [data-rec=patente]').textContent()).includes('Inactivo'), 'Ajustes no marca la patente como inactiva');
      eq(errors, [], 'errores de consola');
      await ctx.close();
    });

    await test('T2.2 migración seguro idempotente (también con la migración de neumáticos ya hecha, como en producción)', async () => {
      const { ctx, page, errors } = await openDemo(browser, base);
      const pure = await page.evaluate(() => {
        const g = window.__garage, prod = { migraciones: { neumaticos3: true }, vencimientos: { seguro: '2026-11-10', vtv: '2027-01-01' } };
        const p1 = g.migrateSettings(prod);
        const merged = { ...prod, migraciones: { ...prod.migraciones, ...p1.migraciones }, recurrentes: p1.recurrentes };
        return { p1, again: g.migrateSettings(merged), sinFecha: g.migrateSettings({ migraciones: { neumaticos3: true } }),
          noAplica: g.migrateSeguro({ vencimientos: { seguro: '2026-12-01' }, noAplica: { seguro: true } }).recurrentes.seguro.activo,
          yaExiste: g.migrateSeguro({ recurrentes: { seguro: { diaVencimiento: 3 } }, vencimientos: { seguro: '2026-12-01' } }),
          enDateAlerts: g.DATE_ALERTS.some(a => a.id === 'seguro') };
      });
      eq([pure.p1.migraciones, pure.p1.recurrentes.seguro.modo, pure.p1.recurrentes.seguro.diaVencimiento, pure.p1.recurrentes.seguro.desde, pure.p1.recurrentes.seguro.activo],
        [{ seguroRecurrente: true }, 'mensual', 10, '2026-11', true], 'primera migración');
      eq([pure.again, pure.sinFecha, pure.noAplica, pure.yaExiste, pure.enDateAlerts], [{}, {}, false, { migraciones: { seguroRecurrente: true } }, false], 'idempotencia y casos borde');
      // Por la suscripción real: migra una vez, no duplica la alerta y no pisa una edición posterior.
      await saveSettings(page, { migraciones: { neumaticos3: true }, vencimientos: { seguro: '2026-11-10' } });
      await settle(page);
      await saveSettings(page, { recurrentes: { seguro: { diaVencimiento: 15 } } });
      await saveSettings(page, { vencimientos: { vtv: '2027-01-01' } });
      await settle(page);
      const r = await page.evaluate(() => { const g = window.__garage, s = g.state.settings;
        return [s.recurrentes.seguro.diaVencimiento, s.migraciones, s.vencimientos.seguro, g.computeAlerts(g.derive()).filter(a => a.id === 'seguro').map(a => a.kind)]; });
      eq(r, [15, { neumaticos3: true, seguroRecurrente: true }, '2026-11-10', ['rec']], 'migración por la suscripción');
      eq(errors, [], 'errores de consola');
      await ctx.close();
    });

    await test('T2.3 registrar pago precarga último monto: 2 toques desde Resumen, gasto TRAMITES con recurrenteId y periodo', async () => {
      const { ctx, page, errors } = await openDemo(browser, base);
      await goTab(page, 'resumen');
      // Historial de Drivvo sin vincular + fecha vieja del seguro (15ff551): migra a recurrente y precarga el último pago.
      await page.evaluate(() => window.__garage.store.writeMany('expenses', [
        { id: 'sg1', fecha: '2026-09-10T10:00:00', odometro: null, categoria: 'TRAMITES', tipo: 'Seguro Automotor', descripcion: '', monto: 55000, local: 'Aseguradora Ficticia', grupoId: null, origen: 'drivvo' },
        { id: 'sg2', fecha: '2026-10-10T10:00:00', odometro: null, categoria: 'TRAMITES', tipo: 'Seguro Automotor', descripcion: '', monto: 59000, local: 'Aseguradora Ficticia', grupoId: null, origen: 'drivvo' }]));
      await saveSettings(page, { vencimientos: { seguro: '2026-11-10' } });
      await settle(page);
      await page.locator('#next-list .alert[data-id="seguro"] .alert-name').click();                 // toque 1
      await page.locator('#gx-form').waitFor({ state: 'visible' });
      const f = await page.evaluate(() => ({ title: document.querySelector('#m-title').textContent, monto: gx('monto'), cat: gx('cat'), tipo: gx('tipo'), local: gx('local'), periodo: gx('periodo'),
        next: gx('next'), last: document.querySelector('#gx-last').textContent }));
      eq({ ...f, last: undefined }, { title: 'Registrar · Seguro', monto: '59000', cat: 'TRAMITES', tipo: 'Seguro Automotor', local: 'Aseguradora Ficticia', periodo: '2026-11', next: null, last: undefined }, 'formulario precargado');
      assert(/59\.000/.test(f.last) && f.last.includes('10/10/2026'), `no muestra el pago anterior: "${f.last}"`);
      await page.locator('#gx-form button[type=submit]').click();                                    // toque 2
      await page.locator('#gx-form').waitFor({ state: 'detached' });
      await settle(page);
      const r = await page.evaluate(() => { const g = window.__garage, e = g.state.expenses.find(x => !['sg1', 'sg2'].includes(x.id)), a = g.computeAlerts(g.derive()).find(a => a.id === 'seguro');
        return { monto: e.monto, fecha: e.fecha.slice(0, 10), cat: e.categoria, rec: e.recurrenteId, periodo: e.periodo, cubre: e.cubre, clase: e.clase, varPct: e.variacionPct, st: a.st, iso: a.iso }; });
      eq(r, { monto: 59000, fecha: '2026-11-05', cat: 'TRAMITES', rec: 'seguro', periodo: '2026-11', cubre: 1, clase: 'cuota', varPct: 0, st: 'green', iso: '2026-12-10' }, 'pago registrado y próximo vencimiento adelantado');
      await goTab(page, 'gastos');
      assert((await page.locator('#gx-history .tag.ok').allTextContents()).some(t => /seguro · nov 2026/i.test(t)), 'la lista de gastos no muestra el vínculo con el recurrente');
      eq(errors, [], 'errores de consola');
      await ctx.close();
    });

    await test('T2.3 variación % correcta (por cuota, guardada en el gasto y conservada al editar)', async () => {
      const { ctx, page, errors } = await openDemo(browser, base);
      await seedRec(page, SEG(), [recPago('p10', 'seguro', '2026-10', 59000)]);
      await settle(page);
      await page.evaluate(() => window.__garage.openAlertExpense('seguro'));
      const vtxt = () => page.locator('#gx-var').textContent();
      await page.locator('#gx-monto').fill('64015');
      assert((await vtxt()).startsWith('+8,5 %'), `variación al subir: "${await vtxt()}"`);
      await page.locator('#gx-monto').fill('55000');
      assert((await vtxt()).startsWith('-6,8 %'), `variación al bajar: "${await vtxt()}"`);
      // Dos cuotas juntas: se compara el monto por cuota (118.000 / 2 = 59.000 → 0 %).
      await page.locator('#gx-form details summary').click();
      await page.locator('#gx-cubre').selectOption('2');
      await page.locator('#gx-monto').fill('118000');
      assert((await vtxt()).startsWith('0,0 %'), `variación con 2 cuotas: "${await vtxt()}"`);
      await page.locator('#gx-cubre').selectOption('1');
      await page.locator('#gx-monto').fill('64015');
      await page.locator('#gx-form button[type=submit]').click();
      await page.locator('#gx-form').waitFor({ state: 'detached' });
      await settle(page);
      const id = await page.evaluate(() => window.__garage.state.expenses.find(e => e.id !== 'p10').id);
      eq(await page.evaluate(i => { const e = window.__garage.state.expenses.find(x => x.id === i); return [e.periodo, e.variacionPct]; }, id), ['2026-11', 8.5], 'variación guardada');
      // Editar desde Gastos (sin contexto de alerta) mantiene el vínculo y recalcula la variación.
      await goTab(page, 'gastos');
      await page.locator(`[data-action=edit-expense][data-id="${id}"]`).first().click();
      await page.locator('#gx-form').waitFor({ state: 'visible' });
      eq(await page.evaluate(() => gx('periodo')), '2026-11', 'el período se ve al editar');
      await page.locator('#gx-monto').fill('61950');
      await page.locator('#gx-form button[type=submit]').click();
      await page.locator('#gx-form').waitFor({ state: 'detached' });
      await settle(page);
      eq(await page.evaluate(i => { const e = window.__garage.state.expenses.find(x => x.id === i); return [e.recurrenteId, e.periodo, e.cubre, e.clase, e.variacionPct]; }, id),
        ['seguro', '2026-11', 1, 'cuota', 5], 'editar conserva el vínculo');
      eq(errors, [], 'errores de consola');
      await ctx.close();
    });

    await test('T2.3 no duplica el período (avisa y pide confirmar; un ajuste en el mismo mes no avisa)', async () => {
      const { ctx, page, errors } = await openDemo(browser, base);
      await seedRec(page, SEG(), [recPago('p10', 'seguro', '2026-10', 59000), recPago('p11', 'seguro', '2026-11', 59000)]);
      await settle(page);
      await page.evaluate(() => window.__garage.openAlertExpense('seguro'));
      eq(await page.evaluate(() => gx('periodo')), '2026-12', 'propone el primer período sin pagar');
      assert(await page.locator('#gx-dup').isHidden(), 'avisa duplicado sin motivo');
      await page.locator('#gx-periodo').fill('2026-11');
      assert(await page.locator('#gx-dup').isVisible(), 'no avisa que noviembre ya está pagado');
      const submit = page.locator('#gx-form button[type=submit]');
      await submit.click();
      await settle(page);
      eq([await page.evaluate(() => window.__garage.state.expenses.length), await submit.textContent(), await page.locator('#gx-form').count()], [2, 'Guardar igual', 1], 'el primer intento no guarda');
      // Un ajuste (diferencia de póliza) en un mes pagado no es duplicado.
      await page.locator('#gx-form details summary').click();
      await page.locator('#gx-clase').selectOption('ajuste');
      assert(await page.locator('#gx-dup').isHidden(), 'un ajuste no debería avisar duplicado');
      eq(await submit.textContent(), 'Registrar pago', 'cambiar la clase reinicia la confirmación');
      await page.locator('#gx-clase').selectOption('cuota');
      await submit.click(); await settle(page);
      await submit.click();                       // confirma "Guardar igual"
      await page.locator('#gx-form').waitFor({ state: 'detached' });
      await settle(page);
      eq(await page.evaluate(() => window.__garage.state.expenses.filter(e => e.periodo === '2026-11').length), 2, 'confirmado, se guarda');
      // Dos cuotas que pisan un mes pagado también avisan (oct pagado; sep + oct).
      await page.evaluate(() => window.__garage.openAlertExpense('seguro'));
      await page.locator('#gx-periodo').fill('2026-09');
      await page.locator('#gx-form details summary').click();
      await page.locator('#gx-cubre').selectOption('2');
      assert(await page.locator('#gx-dup').isVisible(), 'no avisa la superposición de dos cuotas');
      eq(errors, [], 'errores de consola');
      await ctx.close();
    });

    await test('T2.4 estados pagado/pendiente/vencido con fecha simulada (reloj fijo en 05/11/2026)', async () => {
      const { ctx, page, errors } = await openDemo(browser, base);
      const pure = await page.evaluate(() => {
        const g = window.__garage, r = { id: 'seguro', tipo: 'seguro', modo: 'mensual', diaVencimiento: 10, desde: '2026-10' };
        const pago = (periodo, cubre = 1, clase = 'cuota') => ({ periodo, cubre, clase, e: {} });
        const st = (pays, today, rr = r) => { const x = g.recStatus(rr, pays, today); return x && [x.st, x.periodo, x.iso, x.days]; };
        return [
          st([pago('2026-10')], '2026-11-05'), st([pago('2026-10')], '2026-11-12'), st([pago('2026-10'), pago('2026-11')], '2026-11-05'),
          st([], '2026-11-05'), st([pago('2026-10'), pago('2026-11')], '2026-12-03'), st([pago('2026-10', 2)], '2026-11-05'),
          st([pago('2026-10'), pago('2026-11', 1, 'ajuste')], '2026-11-05'), st([pago('2027-01')], '2027-02-01', { ...r, diaVencimiento: 31, desde: '2027-01' }),
          st([], '2026-11-05', { modo: 'manual', proximo: '2026-11-15' }), st([], '2026-11-05', { modo: 'manual', proximo: '2027-01-15' }), st([], '2026-11-05', { modo: 'manual', proximo: null })];
      });
      eq(pure, [
        ['yellow', '2026-11', '2026-11-10', 5], ['red', '2026-11', '2026-11-10', -2], ['green', '2026-12', '2026-12-10', 35],
        ['red', '2026-10', '2026-10-10', -26], ['yellow', '2026-12', '2026-12-10', 7], ['green', '2026-12', '2026-12-10', 35],
        ['yellow', '2026-11', '2026-11-10', 5], ['yellow', '2027-02', '2027-02-28', 27],
        ['yellow', '2026-11', '2026-11-15', 10], ['green', '2027-01', '2027-01-15', 71], null], 'tabla de estados del ADR');
      // Por la UI (computeAlerts → Vencimientos) con el reloj del harness.
      await goTab(page, 'vencimientos');
      for (const [dia, pagos, want] of [[3, ['2026-10'], ['red', 'Vencido']], [10, ['2026-10'], ['yellow', 'Pendiente']], [10, ['2026-10', '2026-11'], ['green', 'Al día']]]) {
        await page.evaluate(() => window.__garage.store.removeMany('expenses', window.__garage.state.expenses.map(e => e.id)));
        await seedRec(page, SEG({ diaVencimiento: dia, montoEstimado: 60000 }), pagos.map((p, i) => recPago('x' + i, 'seguro', p, 61000)));
        await settle(page);
        const row = page.locator('#radar-list .alert[data-id="seguro"]');
        eq([await row.getAttribute('data-s'), await row.locator('.badge').textContent()], want, `estado con día ${dia} y pagos ${pagos.join(',') || 'ninguno'}`);
        assert(/\$\s?6[01]\.000/.test(await row.locator('.alert-sub').textContent()), 'la alerta no muestra el monto');
      }
      eq(await page.evaluate(() => window.__garage.DATE_ALERTS.map(a => a.id)), ['vtv', 'oblea', 'pruebaHidraulica'], 'seguro ya no está en DATE_ALERTS');
      eq(errors, [], 'errores de consola');
      await ctx.close();
    });

    await test('T2.5 ajuste acumulado calculado (cuotas, 2 cuotas juntas, ajuste aparte, inicio de póliza) y gráfico de 14 puntos sin desbordar', async () => {
      const { ctx, page, errors } = await openDemo(browser, base);
      await seedRec(page, SEG({ desde: '2026-01', inicioPoliza: '2026-03' }), [
        recPago('h1', 'seguro', '2026-01', 50000), recPago('h2', 'seguro', '2026-02', 50000), recPago('h2b', 'seguro', '2026-02', 1333, { clase: 'ajuste' }),
        recPago('h3', 'seguro', '2026-03', 110000, { cubre: 2 }), recPago('h5', 'seguro', '2026-05', 60000, { variacionPct: 9.1 })]);
      await settle(page);
      const h = await page.evaluate(() => { const g = window.__garage, x = g.recHistory(g.recurrentesList()[0]);
        return { pts: x.pts.map(p => [p.periodo, p.monto]), acum: x.acum, poliza: x.acumPoliza, total: x.total }; });
      eq(h, { pts: [['2026-01', 50000], ['2026-02', 50000], ['2026-03', 55000], ['2026-04', 55000], ['2026-05', 60000]], acum: 20, poliza: { desde: '2026-03', pct: 9.1 }, total: 271333 }, 'historial calculado');
      await goTab(page, 'ajustes');
      await page.locator('#rec-list [data-action=rec-history][data-id=seguro]').click();
      await page.locator('#rh-list').waitFor({ state: 'visible' });
      eq([await page.locator('#rh-acum').textContent(), await page.locator('#rh-chart circle').count(), await page.locator('#rh-list .rh-item').count()], ['+20,0 %', 5, 5], 'modal de historial');
      eq(await page.locator('#rh-list .rh-item').evaluateAll(els => els.map(e => e.dataset.periodo)), ['2026-05', '2026-03', '2026-02', '2026-02', '2026-01'], 'lista ordenada por período');
      eq(await page.locator('#rh-list .rh-var').allTextContents(), ['+9,1 %', '+10,0 %', '0,0 %'], 'variación entre pagos');
      // 14 meses de pagos: el gráfico entra en el ancho del iPhone (390 px) sin zoom ni scroll horizontal.
      await page.locator('[data-modal-close]').first().click();
      await page.evaluate(() => window.__garage.store.removeMany('expenses', window.__garage.state.expenses.map(e => e.id)));
      const many = Array.from({ length: 14 }, (_, i) => { const d = new Date(Date.UTC(2025, 8 + i, 1)); return recPago('m' + i, 'seguro', d.toISOString().slice(0, 7), 40000 + i * 1500); });
      await seedRec(page, SEG({ desde: '2025-09' }), many);
      await settle(page);
      await page.evaluate(() => window.__garage.openRecHistory('seguro'));
      await page.locator('#rh-chart').waitFor({ state: 'visible' });
      const box = await page.evaluate(() => { const c = document.querySelector('#rh-chart').getBoundingClientRect(), sh = document.querySelector('.sheet').getBoundingClientRect();
        return { pts: document.querySelectorAll('#rh-chart circle').length, fits: c.left >= sh.left && c.right <= sh.right + 0.5, overflow: document.documentElement.scrollWidth > window.innerWidth, w: Math.round(c.width) }; });
      eq({ ...box, w: box.w >= 300 }, { pts: 14, fits: true, overflow: false, w: true }, 'gráfico legible en 390 px');
      eq(errors, [], 'errores de consola');
      await ctx.close();
    });

    await test('S2 revisión: pago viejo de 15ff551 no cubre un período, variación contra el mismo período, respaldo con recurrentes y "no aplica"', async () => {
      const { ctx, page, errors } = await openDemo(browser, base);
      // M1: octubre pagado tarde (03/11) con 15ff551 → vencimientos.seguro = 10/11. Noviembre sigue pendiente.
      await page.evaluate(() => window.__garage.store.writeMany('expenses', [
        { id: 'old', fecha: '2026-11-03T10:00:00', odometro: null, categoria: 'TRAMITES', tipo: 'Seguro', descripcion: '', monto: 58000, local: '', grupoId: null, origen: 'manual', vencimientoId: 'seguro' }]));
      await saveSettings(page, { vencimientos: { seguro: '2026-11-10' } });
      await settle(page);
      const m1 = await page.evaluate(() => { const g = window.__garage, a = g.computeAlerts(g.derive()).find(x => x.id === 'seguro'); return [a.st, a.periodo, a.monto]; });
      eq(m1, ['yellow', '2026-11', 58000], 'el pago viejo precarga el monto pero no cubre noviembre');
      // M2: una segunda cuota del mismo período se compara con la de ese período.
      await page.evaluate(() => window.__garage.store.writeMany('expenses', [
        { id: 'p11', fecha: '2026-11-04T10:00:00', odometro: null, categoria: 'TRAMITES', tipo: 'Seguro', descripcion: '', monto: 60000, local: '', grupoId: null, origen: 'manual', recurrenteId: 'seguro', periodo: '2026-11', cubre: 1, clase: 'cuota' }]));
      await settle(page);
      await page.evaluate(() => window.__garage.openAlertExpense('seguro'));
      await page.locator('#gx-periodo').fill('2026-11');
      await page.locator('#gx-monto').fill('66000');
      assert((await page.locator('#gx-var').textContent()).startsWith('+10,0 %'), `variación mismo período: "${await page.locator('#gx-var').textContent()}"`);
      await page.locator('[data-modal-close]').first().click();
      // B4: "no aplica" saca la tarjeta de la patente y su alerta.
      await goTab(page, 'vencimientos');
      eq(await page.locator('#radar-list [data-action=rec-edit][data-tipo=patente]').count(), 1, 'tarjeta de patente visible');
      await saveSettings(page, { noAplica: { patente: true } });
      await settle(page);
      eq(await page.locator('#radar-list [data-action=rec-edit][data-tipo=patente]').count(), 0, '"no aplica" oculta la tarjeta de la patente');
      eq(errors, [], 'errores de consola');
      await ctx.close();
      // M3: restaurar un respaldo con recurrentes y la fecha vieja del seguro no pisa la patente.
      const b = await openDemo(browser, base);
      const recs = await b.page.evaluate(async () => {
        const g = window.__garage, p = g.buildJsonPlan(JSON.stringify({ app: 'garage-radar', version: 1, refuels: [], expenses: [],
          settings: { vencimientos: { seguro: '2026-11-10' }, recurrentes: { patente: { id: 'patente', tipo: 'patente', nombre: 'Patente', modo: 'manual', proximo: '2027-01-15', activo: true } } } }));
        await g.executePlan(p); await new Promise(r => setTimeout(r, 50));
        const s = g.state.settings; return [Object.keys(s.recurrentes).sort(), s.recurrentes.patente.proximo, s.migraciones.seguroRecurrente];
      });
      eq(recs, [['patente', 'seguro'], '2027-01-15', true], 'respaldo restaurado con los dos recurrentes');
      eq(b.errors, [], 'errores de consola');
      await b.ctx.close();
    });

    await test('Cada alerta abre su gasto: services con su casilla tildada y vencimientos con el próximo', async () => {
      const { ctx, page, errors } = await openDemo(browser, base);
      const bad = await page.evaluate(() => {
        const g = window.__garage, out = [];
        for (const a of g.computeAlerts(g.derive())) {
          g.openAlertExpense(a.id);
          const title = document.querySelector('#m-title')?.textContent, next = document.querySelector('#gx-next');
          if (title !== `Registrar · ${a.label}`) out.push(`${a.id}: título "${title}"`);
          if (a.tipo === 'fecha') { if (!next || !next.value) out.push(`${a.id}: sin próximo vencimiento`); }
          else {
            const lb = document.querySelector(`#gx-resets [data-reset="${a.id}"]`);
            if (!lb || lb.hidden || !lb.querySelector('input').checked) out.push(`${a.id}: casilla de reinicio no tildada`);
            if (!a.match({ tipo: a.label })) out.push(`${a.id}: el nombre no coincide con su propio match`);
          }
          document.querySelector('[data-modal-close]').click();
        }
        return out;
      });
      eq(bad, [], 'alertas sin gasto precargado correcto');
      // Service: tocar Aceite precarga el odómetro actual y reinicia su contador.
      await goTab(page, 'vencimientos');
      await page.evaluate(() => window.__garage.store.save('refuels', { id: 'ac', fecha: '2026-11-01T10:00:00', odometro: 219500, combustible: 'GNC', grado: null, volumen: 10, costoTotal: 7000, lleno: true, estacion: '', notas: '', origen: 'manual' }));
      await saveSettings(page, { ultimoAceiteKm: 209100, ultimoAceiteFecha: '2026-02-15' });
      await settle(page);
      await page.locator('#radar-list .alert[data-id="aceite"] .alert-name').click();
      await page.locator('#gx-form').waitFor({ state: 'visible' });
      eq(await page.evaluate(() => [gx('odo'), gx('cat'), gx('tipo')]), ['219500', 'PREVENTIVO', 'Aceite y filtro de aceite'], 'service precargado');
      await page.locator('#gx-monto').fill('90000');
      await page.locator('#gx-form button[type=submit]').click();
      await page.locator('#gx-form').waitFor({ state: 'detached' });
      await settle(page);
      eq(await page.evaluate(() => { const s = window.__garage.state.settings, e = window.__garage.state.expenses[0]; return [s.ultimoAceiteKm, s.ultimoAceiteFecha, e.vencimientoId]; }),
        [219500, '2026-11-05', 'aceite'], 'contador del aceite reiniciado y gasto vinculado');
      eq(errors, [], 'errores de consola');
      await ctx.close();
    });

    await test('El vínculo gasto → alerta sobrevive al respaldo JSON', async () => {
      const { ctx, page, errors } = await openDemo(browser, base);
      const r = await page.evaluate(() => {
        const p = window.__garage.buildJsonPlan(JSON.stringify({ app: 'garage-radar', version: 1, settings: {}, refuels: [], expenses: [
          { id: 'a', fecha: '2026-10-10T10:00:00', odometro: null, categoria: 'TRAMITES', tipo: 'Seguro', monto: 1, vencimientoId: 'seguro' },
          { id: 'b', fecha: '2026-10-10T10:00:00', odometro: null, categoria: 'TRAMITES', tipo: 'Seguro', monto: 1, vencimientoId: '<img>' },
          { id: 'c', fecha: '2026-10-10T10:00:00', odometro: null, categoria: 'TRAMITES', tipo: 'Seguro', monto: 1, recurrenteId: 'seguro', periodo: '2026-10', cubre: 2, clase: 'ajuste', variacionPct: 3.5 },
          { id: 'd', fecha: '2026-10-10T10:00:00', odometro: null, categoria: 'TRAMITES', tipo: 'Seguro', monto: 1, recurrenteId: '<x>', periodo: 'mal', cubre: 99, clase: 'x' },
          { id: 'e', fecha: '2026-10-10T10:00:00', odometro: null, categoria: 'TRAMITES', tipo: 'Seguro', monto: 1, recurrenteId: 'patente', periodo: '2026-13', cubre: 99, clase: 'x', variacionPct: 'NaN' }] }));
        return p.expenses.map(e => [e.vencimientoId ?? null, e.recurrenteId ?? null, e.periodo ?? null, e.cubre ?? null, e.clase ?? null, e.variacionPct ?? null]);
      });
      eq(r, [['seguro', null, null, null, null, null], [null, null, null, null, null, null], [null, 'seguro', '2026-10', 2, 'ajuste', 3.5], [null, null, null, null, null, null], [null, 'patente', null, 1, 'cuota', null]],
        'vínculos importados (y descartados si no son válidos); el vencimientoId "seguro" de 15ff551 se conserva');
      eq(errors, [], 'errores de consola');
      await ctx.close();
    });

    await test('contadores desde el historial al abrir: lee tipo y descripción, sin falsos positivos ni retrocesos', async () => {
      const { ctx, page, errors } = await openDemo(browser, base);
      const r = await page.evaluate(async () => {
        const g = window.__garage, S = () => g.state.settings;
        await g.store.saveSettings({ ultimoAceiteKm: 215000, ultimoAceiteFecha: '2026-06-01' });   // valor más nuevo que el historial
        await g.store.writeMany('expenses', [
          { id: 'h1', fecha: '2026-03-10T10:00:00', odometro: 210000, categoria: 'REPARACION', tipo: 'Autopartes', descripcion: 'Pastillas de freno delanteras', monto: 30000, local: '', grupoId: null, origen: 'drivvo' },
          { id: 'h2', fecha: '2026-04-02T10:00:00', odometro: 211000, categoria: 'PREVENTIVO', tipo: 'Cambio de aceite', descripcion: '', monto: 60000, local: '', grupoId: null, origen: 'drivvo' },
          { id: 'h3', fecha: '2026-05-05T10:00:00', odometro: 212000, categoria: 'OTROS', tipo: 'Lavadero', descripcion: 'Lavado completo', monto: 8000, local: '', grupoId: null, origen: 'manual' },
          { id: 'h4', fecha: '2026-05-06T10:00:00', odometro: 212100, categoria: 'REPARACION', tipo: 'Filtro de aceite', descripcion: '', monto: 9000, local: '', grupoId: null, origen: 'manual' }
        ]);
        for (let i = 0; i < 40 && !S().ultimoPastillasKm; i++) await new Promise(res => setTimeout(res, 25));
        const s = S();
        return { pastillas: [s.ultimoPastillasKm, s.ultimoPastillasFecha], aceite: [s.ultimoAceiteKm, s.ultimoAceiteFecha],
          sinFalsos: !s.ultimoLucesFecha && !s.ultimoEscobillasFecha };
      });
      eq(r, { pastillas: [210000, '2026-03-10'], aceite: [215000, '2026-06-01'], sinFalsos: true }, 'contadores calculados al abrir');
      eq(errors, [], 'errores de consola');
      await ctx.close();
    });

    await test('Respaldo JSON: restaurar conserva cuenta y cuotas, y descarta las inválidas', async () => {
      const { ctx, page, errors } = await openDemo(browser, base);
      const r = await page.evaluate(async () => {
        const g = window.__garage, rf = { fecha: '2026-10-01T10:00:00', odometro: 1000, combustible: 'GNC', volumen: 10, costoTotal: 9000, lleno: true }, ex = { fecha: '2026-10-01T10:00:00', odometro: null, categoria: 'OTROS', tipo: 'Peaje', monto: 500 };
        await g.executePlan(g.buildJsonPlan(JSON.stringify({ app: 'garage-radar', version: 1, settings: null, refuels: [{ ...rf, id: 'a1', cuenta: 'Visa', cuotas: 3 }, { ...rf, id: 'a2' }], expenses: [{ ...ex, id: 'b1', cuenta: 'Mercado Pago', cuotas: 1 }, { ...ex, id: 'b2', cuenta: null, cuotas: 1 }, { ...ex, id: 'b3', cuenta: { x: 1 }, cuotas: 999 }, 'fila rota'] })));
        await new Promise(r => setTimeout(r, 50));
        return [...g.state.refuels, ...g.state.expenses].map(x => [x.id, 'cuenta' in x ? x.cuenta : 'sin campo', x.cuotas ?? null]);
      });
      eq(r, [['a1', 'Visa', 3], ['a2', 'sin campo', null], ['b1', 'Mercado Pago', 1], ['b2', null, 1], ['b3', null, 1]], 'cuenta y cuotas restauradas');
      eq(errors, [], 'errores de consola');
      await ctx.close();
    });

    await test('Finanzas: no procesa el buzón antes de cargar los gastos (una anulación se perdía)', async () => {
      const { ctx, page, errors } = await openDemo(browser, base);
      const r = await page.evaluate(async () => {
        const g = window.__garage, kb = new Uint8Array(32).fill(7), pedidos = [];
        localStorage.setItem('gr_fz_link', JSON.stringify({ url: 'https://buzon.workers.dev', k: g.b64u(kb), token: 'T'.repeat(40) }));
        await g.store.save('expenses', { id: 'fz-mov1', fecha: '2026-10-01T12:00:00', odometro: null, categoria: 'OTROS', tipo: 'Peajes', monto: 100, origen: 'finanzas' });
        await new Promise(r => setTimeout(r, 50));
        const sobre = await g.cifrarSobre(kb, 'salida', new TextEncoder().encode(JSON.stringify({ v: 1, origen: 'finanzas', evento: 'anula', id: 'fz-mov1-r1', gasto: 'fz-mov1', rev: 1 })), 'fz-mov1-r1');
        const fake = async (url, o = {}) => { pedidos.push(o.method || 'GET'); return { ok: true, status: 200, json: async () => [sobre] }; };
        const antes = g.state.expenses; g.state.expenses = []; g.state.fresh.expenses = false;   // como al abrir: gastos de una caché vieja, el servidor todavía no respondió
        await g.fzPull(fake);
        const sinCargar = [...pedidos];
        g.state.expenses = antes; g.state.fresh.expenses = true;
        await g.fzPull(fake);
        await new Promise(r => setTimeout(r, 50));
        return [sinCargar, pedidos, g.state.expenses.length];
      });
      eq(r, [[], ['GET', 'DELETE'], 0], 'sin gastos cargados no toca el buzón; después aplica la anulación');
      eq(errors, [], 'errores de consola');
      await ctx.close();
    });

    await test('Finanzas: editar un gasto en pleno envío no pierde otro evento de la cola', async () => {
      const { ctx, page, errors } = await openDemo(browser, base);
      const r = await page.evaluate(async () => {
        const g = window.__garage, enviados = [], d = { id: 'abc123', fecha: '2026-11-17T10:00:00', categoria: 'OTROS', tipo: 'Peaje', descripcion: '', monto: 1500, cuenta: 'Efectivo', cuotas: 1, odometro: null };
        g.fzQueue(g.fzEvent('gasto', d)); g.fzQueue(g.fzEvent('gasto', { ...d, id: 'otro99' }));
        localStorage.setItem('gr_fz_link', JSON.stringify({ url: 'https://buzon.workers.dev', k: g.b64u(new Uint8Array(32).fill(7)), token: 'T'.repeat(40) }));
        const fake = async (url, o = {}) => {
          if (o.method !== 'POST') return { ok: true, status: 200, json: async () => [] };
          const id = JSON.parse(o.body).id; enviados.push(id);
          if (enviados.length === 1) g.fzCambio('gasto', { ...d, descripcion: 'Autopista' });   // edita mientras el alta viaja
          return { ok: true, status: 200 };
        };
        await g.flushOutbox(fake);
        return [enviados.slice(0, 2), enviados.length, /^gr-[A-Za-z0-9_-]{22}$/.test(enviados[2] || ''), JSON.parse(localStorage.getItem('gr_fz_outbox'))];
      });
      eq(r, [['gr-abc123', 'gr-otro99'], 3, true, []], 'salen las dos altas y después la corrección');
      eq(errors, [], 'errores de consola');
      await ctx.close();
    });

    await test('Visita al taller: un precio sin tildar, inválido o sin nombre, o un contador por km sin odómetro, no se guardan en silencio', async () => {
      const { ctx, page, errors } = await openDemo(browser, base);
      await goTab(page, 'gastos');
      await page.locator('[data-action=new-visit]').click();
      await page.locator('#vs-form details').evaluateAll(ds => ds.forEach(d => { d.open = true; }));
      const guardar = async () => { await page.locator('#vs-form button[type=submit]').click(); await settle(page); return [await page.locator('#vs-error').isVisible(), await page.evaluate(() => window.__garage.state.expenses.length)]; };
      await page.locator('#vs-p-3').fill('900');
      eq(await guardar(), [true, 0], 'precio sin tildar');
      assert((await page.locator('#vs-error').textContent()).includes('Presión'), 'nombra el trabajo');
      await page.locator('#vs-c-3').check();
      for (const malo of ['1,234.56', 'abc', '-500']) { await page.locator('#vs-p-3').fill(malo); eq(await guardar(), [true, 0], 'precio inválido ' + malo); }
      await page.locator('#vs-p-3').fill('900'); await page.locator('#vs-total').fill('abc');
      eq(await guardar(), [true, 0], 'total inválido');
      await page.locator('#vs-total').fill(''); await page.locator('#vs-c-0').check();
      eq(await guardar(), [true, 0], 'contador por km sin odómetro');
      await page.locator('#vs-odo').fill('250000');
      await page.locator('#vs-mas').click(); await page.locator('.vs-otro input[name=p]').fill('300');
      eq(await guardar(), [true, 0], 'otro trabajo con precio y sin nombre');
      await page.locator('.vs-otro input[name=t]').fill('lavadero');
      await page.locator('#vs-form button[type=submit]').click(); await page.locator('#vs-form').waitFor({ state: 'detached' }); await settle(page);
      eq(await page.evaluate(() => window.__garage.state.expenses.map(e => e.monto).sort()), [0, 300, 900], 'con todo corregido se guarda');
      eq(errors, [], 'errores de consola');
      await ctx.close();
    });

    await test('Gráfico mensual: 12 meses de combustible y de otros gastos con cualquier período', async () => {
      const { ctx, page, errors } = await openDemo(browser, base);
      const r = await page.evaluate(() => { const g = window.__garage;
        g.state.expenses = [{ id: 'e', fecha: '2026-03-10T10:00:00', categoria: 'OTROS', monto: 700 }]; g.state.refuels = [{ id: 'r', fecha: '2026-03-10T10:00:00', odometro: 1, combustible: 'GNC', volumen: 1, costoTotal: 300 }];
        return [3, 12, 0].map(w => { const m = g.derive(w).months.find(x => x.key === '2026-03'); return [m.fuel, m.other]; }); });
      eq(r, [[300, 700], [300, 700], [300, 700]], 'el gráfico no depende del período elegido');
      eq(errors, [], 'errores de consola');
      await ctx.close();
    });

    await test('Vencimientos: sumar meses a fin de mes no salta al mes siguiente', async () => {
      const { ctx, page, errors } = await openDemo(browser, base);
      await saveSettings(page, { ultimoPresionFecha: '2026-01-31', ultimoMatafuegoFecha: '2024-02-29', ultimoBateriaFecha: '2026-11-05' }); await settle(page);
      const r = await page.evaluate(() => { const g = window.__garage, A = g.computeAlerts(g.derive()); return ['presion', 'matafuego', 'bateria'].map(id => A.find(a => a.id === id).datePart.iso); });
      eq(r, ['2026-02-28', '2025-02-28', '2027-11-05'], 'último día del mes');
      eq(errors, [], 'errores de consola');
      await ctx.close();
    });

    await test('Odómetro con decimales: 216188,5 no se guarda como 2161885', async () => {
      const { ctx, page, errors } = await openDemo(browser, base);
      await page.evaluate(() => { location.hash = '#/cargas'; });
      for (const [txt, km] of [['216188,5', 216188], ['216.188', 216188], ['216.189,5', 216189], ['216 190', 216190], ['216191.25', 216191], ['216192,5 km', 216192]]) {
        await page.locator('#fab').click(); await page.locator('[data-action=quick-refuel]').click();
        await page.locator('#fl-odo').fill(txt); await page.locator('#fl-vol').fill('10'); await page.locator('#fl-costo').fill('9000');
        await page.locator('#fl-submit').click(); await page.locator('#fl-form').waitFor({ state: 'detached' }); await settle(page);
        eq(await page.evaluate(() => Math.max(...window.__garage.state.refuels.map(r => r.odometro))), km, txt);
      }
      eq(errors, [], 'errores de consola');
      await ctx.close();
    });

    await test('T5.4 el respaldo se baja como garage-radar-backup-AAAA-MM-DD.json', async () => {
      const { ctx, page, errors } = await openDemo(browser, base);
      await goTab(page, 'ajustes');
      const [dl] = await Promise.all([page.waitForEvent('download'), page.locator('[data-action=export]').click()]);
      assert(/^garage-radar-backup-\d{4}-\d{2}-\d{2}\.json$/.test(dl.suggestedFilename()), dl.suggestedFilename());
      eq(errors, [], 'errores de consola');
      await ctx.close();
    });

    await test('Exportar e importar antes de cargar los datos: avisa y no hace nada', async () => {
      const { ctx, page, errors } = await openDemo(browser, base);
      await goTab(page, 'ajustes');
      let bajadas = 0; page.on('download', () => { bajadas++; });
      await page.evaluate(() => { window.__garage.state.loaded.expenses = false; });
      await page.locator('[data-action=export]').click(); await page.waitForTimeout(300);
      eq(bajadas, 0, 'no baja un respaldo incompleto');
      assert((await page.locator('.toast').last().textContent()).includes('cargando'), 'avisa que faltan datos');
      await page.locator('#file-import').setInputFiles(path.join(FIX, 'backup-mini.json')); await page.waitForTimeout(300);
      eq(await page.locator('#imp-go').count(), 0, 'no abre la vista previa');
      // Sin red y con la caché vacía, Firestore da las colecciones por cargadas: tampoco se exporta.
      await page.evaluate(() => { const s = window.__garage.state; s.loaded.expenses = true; s.fresh.expenses = false; });
      await page.locator('[data-action=export]').click(); await page.waitForTimeout(300);
      eq(bajadas, 0, 'caché vacía sin respuesta del servidor');
      await page.evaluate(() => { const s = window.__garage.state; s.fresh.expenses = true; s.ajustes = s.settings; s.settings = {}; s.fresh.settings = false; });
      await page.locator('[data-action=export]').click(); await page.waitForTimeout(300);
      eq(bajadas, 0, 'sin los ajustes tampoco');
      await page.evaluate(() => { const s = window.__garage.state; s.settings = s.ajustes; s.fresh.settings = true; });
      await page.locator('[data-action=export]').click(); await page.waitForTimeout(300);
      eq(bajadas, 1, 'con los datos cargados exporta');
      eq(errors, [], 'errores de consola');
      await ctx.close();
    });

    await test('Cambio de día: al volver a la app los vencimientos se recalculan', async () => {
      const { ctx, page, errors } = await openDemo(browser, base);
      await saveSettings(page, { vencimientos: { vtv: '2026-11-20' } }); await settle(page); await goTab(page, 'vencimientos');
      const dias = () => page.locator('#radar-list [data-id=vtv] .alert-big').textContent();
      eq(await dias(), '15días', 'el 05/11');
      await page.clock.setFixedTime(new Date('2026-11-07T08:00:00'));
      await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange'))); await page.waitForTimeout(150);
      eq(await dias(), '13días', 'el 07/11 al volver, sin recargar');
      eq(errors, [], 'errores de consola');
      await ctx.close();
    });

    await test('iOS: un texto largo no desborda Gastos, los precios de la visita no hacen zoom y los campos de mes no invaden la columna', async () => {
      const { ctx, page, errors } = await openDemo(browser, base);
      eq(await page.locator('[data-view=cargas] .card-head').evaluate(e => getComputedStyle(e).flexWrap), 'nowrap', 'las otras cabeceras no cambian');
      await goTab(page, 'gastos');
      eq(await page.evaluate(() => document.documentElement.scrollWidth), 390, 'el encabezado de Gastos entra en 390 px');
      await page.evaluate(() => window.__garage.store.save('expenses', { fecha: '2026-11-01T10:00:00', odometro: 215000, categoria: 'OTROS', tipo: 'Peaje', descripcion: 'A'.repeat(200), local: 'B'.repeat(80), monto: 1, grupoId: null, origen: 'manual' }));
      await settle(page); await goTab(page, 'gastos');
      eq(await page.evaluate(() => document.documentElement.scrollWidth), 390, 'ancho de Gastos');
      await page.locator('[data-action=new-visit]').click(); await page.locator('#vs-form details').first().evaluate(d => { d.open = true; }); await page.locator('#vs-mas').click();
      eq(await page.locator('#vs-p-0, .vs-otro input').evaluateAll(els => els.map(e => [parseFloat(getComputedStyle(e).fontSize) >= 16, e.offsetHeight >= 44])), [[true, true], [true, true], [true, true]], 'letra de 16 px (sin zoom en iOS) y alto tocable');
      await page.evaluate(() => window.__garage.openRecurrenteModal('seguro'));
      eq(await page.locator('#rc-desde').evaluate(e => getComputedStyle(e).appearance), 'none', 'el campo de mes usa la misma regla que las fechas');
      eq(errors, [], 'errores de consola');
      await ctx.close();
    });

    await test('Carga: con el precio precargado, escribir la cantidad dígito por dígito calcula el total y no cambia el precio', async () => {
      const { ctx, page, errors } = await openDemo(browser, base);
      await page.evaluate(() => window.__garage.store.save('refuels', { fecha: '2026-11-01T10:00:00', odometro: 216000, combustible: 'GNC', volumen: 10, costoTotal: 7190, precioUnitario: 719, lleno: true, origen: 'manual' })); await settle(page);
      await goTab(page, 'cargas');
      const vals = () => page.evaluate(() => ['vol', 'pu', 'costo'].map(k => document.querySelector('#fl-' + k).value));
      const abrir = async () => { await page.locator('[data-action=new-refuel]').click(); await page.locator('#fl-form').waitFor(); await page.waitForTimeout(50); };
      await abrir(); await page.locator('#fl-vol').pressSequentially('13,48');
      eq(await vals(), ['13,48', '719', '9692,12'], 'cantidad');
      await page.locator('#fl-costo').fill(''); await page.locator('#fl-costo').pressSequentially('10110');
      eq(await vals(), ['13,48', '750', '10110'], 'si después corregís el total, cambia el precio');
      await page.locator('#fl-form [data-modal-close]').click(); await page.locator('#fl-form').waitFor({ state: 'detached' });
      await abrir(); await page.locator('#fl-costo').pressSequentially('7190');
      eq(await vals(), ['10', '719', '7190'], 'total primero');
      eq(errors, [], 'errores de consola');
      await ctx.close();
    });

    await test('Carga: cambiar de combustible actualiza el precio sugerido y lo calculado con él, no lo escrito', async () => {
      const { ctx, page, errors } = await openDemo(browser, base);
      await page.evaluate(async () => { const s = window.__garage.store, d = { fecha: '2026-11-01T10:00:00', odometro: 216000, volumen: 10, lleno: true, origen: 'manual' };
        await s.save('refuels', { ...d, combustible: 'GNC', costoTotal: 7000, precioUnitario: 700 }); await s.save('refuels', { ...d, fecha: '2026-10-01T10:00:00', odometro: 215000, combustible: 'NAFTA', grado: 'Super', costoTotal: 15000, precioUnitario: 1500 }); }); await settle(page);
      await goTab(page, 'cargas');
      const vals = () => page.evaluate(() => ['vol', 'pu', 'costo'].map(k => document.querySelector('#fl-' + k).value));
      const abrir = async () => { await page.locator('[data-action=new-refuel]').click(); await page.locator('#fl-form').waitFor(); await page.waitForTimeout(50); };
      const cerrar = async () => { await page.locator('#fl-form [data-modal-close]').click(); await page.locator('#fl-form').waitFor({ state: 'detached' }); };
      const nafta = () => page.locator('#fl-pill [data-fuel=NAFTA]').click();
      await abrir(); await page.locator('#fl-vol').pressSequentially('10'); await nafta();
      eq(await vals(), ['10', '1500', '15000'], 'cantidad escrita'); await cerrar();
      await abrir(); await page.locator('#fl-vol').pressSequentially('10'); await page.locator('#fl-pu').fill(''); await nafta();
      eq(await vals(), ['10', '1500', '15000'], 'precio vaciado a mano'); await cerrar();
      await abrir(); await page.locator('#fl-costo').pressSequentially('3000'); await nafta();
      eq(await vals(), ['2', '1500', '3000'], 'total escrito'); await cerrar();
      await abrir(); await page.locator('#fl-vol').pressSequentially('10'); await page.locator('#fl-costo').fill('8000'); await nafta();
      eq(await vals(), ['10', '800', '8000'], 'cantidad y total escritos'); await cerrar();
      eq(errors, [], 'errores de consola');
      await ctx.close();
    });

    await test('Restaurar un respaldo pisa lo editado después, avisa cuántos y no toca lo agregado; Drivvo no pisa', async () => {
      const { ctx, page, errors } = await openDemo(browser, base);
      await page.evaluate(async t => { const g = window.__garage; await g.executePlan(g.buildJsonPlan(t)); }, backup); await settle(page);
      const copia = await page.evaluate(() => { const s = window.__garage.state; return JSON.stringify({ app: 'garage-radar', version: 1, settings: s.settings, refuels: s.refuels, expenses: s.expenses }); });
      eq(await page.evaluate(t => window.__garage.buildJsonPlan(t).pisados, copia), 0, 'sin ediciones no pisa nada');
      const ids = await page.evaluate(async () => { const g = window.__garage, e = g.state.expenses[0], r = g.state.refuels[0];
        await g.store.save('expenses', { ...e, monto: 987654, noReinicia: ['aceite'] }); await g.store.save('refuels', { ...r, costoTotal: 1 }); await g.store.save('expenses', { fecha: '2026-11-04T10:00:00', odometro: null, categoria: 'OTROS', tipo: 'Agregado', descripcion: '', monto: 5, local: '', grupoId: null, origen: 'manual' });
        return { e: e.id, r: r.id, monto: e.monto, costo: r.costoTotal }; }); await settle(page);
      await page.evaluate(t => window.__garage.showPlanPreview(window.__garage.buildJsonPlan(t)), copia);
      assert((await page.locator('#imp-pisa').textContent()).includes('2'), 'avisa que pisa 2');
      eq(await page.evaluate(id => window.__garage.state.expenses.find(x => x.id === id).monto, ids.e), 987654, 'antes de confirmar no cambia nada');
      await page.locator('#imp-go').click(); await page.getByText('Reemplazados: 2').waitFor(); await settle(page);
      eq(await page.evaluate(i => { const s = window.__garage.state, e = s.expenses.find(x => x.id === i.e); return [e.monto, e.noReinicia ?? null, s.refuels.find(x => x.id === i.r).costoTotal, s.expenses.some(x => x.tipo === 'Agregado')]; }, ids), [ids.monto, null, ids.costo, true], 'vuelve a como estaba y conserva lo agregado');
      const dv = await page.evaluate(async t => { const g = window.__garage, p = g.buildDrivvoPlan(t); await g.executePlan(p); const id = p.expenses[0].id; await g.store.save('expenses', { ...g.state.expenses.find(x => x.id === id), monto: 4321 });
        await g.executePlan(g.buildDrivvoPlan(t)); return g.state.expenses.find(x => x.id === id).monto; }, drivvo);
      eq(dv, 4321, 'reimportar Drivvo no pisa');
      eq(errors, [], 'errores de consola');
      await ctx.close();
    });

    await test('Contador destildado: el historial no lo reinicia, sobrevive al respaldo y se puede volver a tildar', async () => {
      const { ctx, page, errors } = await openDemo(browser, base);
      await saveSettings(page, { ultimoAceiteKm: 200000, ultimoAceiteFecha: '2026-01-10' }); await settle(page); await goTab(page, 'gastos');
      const km = () => page.evaluate(() => { const g = window.__garage; return [g.state.settings.ultimoAceiteKm, g.serviceCounters(g.state.expenses, g.state.settings).ultimoAceiteKm ?? null]; });
      await page.locator('#fab').click(); await page.locator('[data-action=quick-expense]').click();
      await page.locator('#gx-monto').fill('1000'); await page.locator('#gx-tipo').fill('Cambio de aceite'); await page.locator('#gx-odo').fill('210000');
      for (const c of await page.locator('#gx-resets label:visible input').all()) await c.uncheck();
      await page.locator('#gx-form button[type=submit]').click(); await page.locator('#gx-form').waitFor({ state: 'detached' }); await settle(page);
      eq(await km(), [200000, null], 'destildado no avanza');
      eq(await page.evaluate(() => { const g = window.__garage, x = g.state.expenses, p = (g.state.expenses = [], g.buildJsonPlan(JSON.stringify({ app: 'garage-radar', version: 1, refuels: [], expenses: x }))); g.state.expenses = x; return p.expenses[0].noReinicia.includes('aceite'); }), true, 'el respaldo lo conserva');
      await page.evaluate(() => window.__garage.serviceCounters([{ tipo: 'Cambio de aceite', noReinicia: 'basura' }], {}));
      // Editar el texto del Tipo no vuelve a tildar el contador; un tipo nuevo que sí lo reinicia, destildado, también se respeta.
      const editar = async tipo => { await page.locator('[data-action=edit-expense]').first().click(); await page.locator('#gx-form').waitFor(); await page.locator('#gx-tipo').fill(tipo); };
      const guardar = async () => { await page.locator('#gx-form button[type=submit]').click(); await page.locator('#gx-form').waitFor({ state: 'detached' }); await settle(page); };
      await editar('Cambio de aceite y filtro de aceite'); await guardar();
      eq(await km(), [200000, null], 'editar el texto no lo reinicia');
      await editar('Lavadero'); await guardar(); await editar('Cambio de aceite');
      for (const c of await page.locator('#gx-resets label:visible input').all()) await c.uncheck();
      await guardar();
      eq(await km(), [200000, null], 'tipo nuevo destildado al editar');
      await editar('Cambio de aceite'); for (const c of await page.locator('#gx-resets label:visible input').all()) await c.check(); await guardar();
      eq((await km())[0], 210000, 'tildarlo después sí lo reinicia');
      eq(errors, [], 'errores de consola');
      await ctx.close();
    });

    await test('Odómetro con un dígito de más: avisa y pide confirmar', async () => {
      const { ctx, page, errors } = await openDemo(browser, base);
      await page.evaluate(() => window.__garage.store.save('refuels', { fecha: '2026-11-01T10:00:00', odometro: 216000, combustible: 'GNC', volumen: 10, costoTotal: 9000, lleno: true, origen: 'manual' })); await settle(page);
      await goTab(page, 'cargas');
      await page.locator('#fab').click(); await page.locator('[data-action=quick-refuel]').click();
      await page.locator('#fl-vol').fill('10'); await page.locator('#fl-costo').fill('9000'); await page.locator('#fl-odo').fill('2161880');
      await page.locator('#fl-submit').click(); await settle(page);
      eq([await page.locator('#fl-warn').isVisible(), await page.evaluate(() => window.__garage.state.refuels.length)], [true, 1], 'avisa y no guarda');
      await page.locator('#fl-odo').fill('216400'); await page.locator('#fl-submit').click(); await page.locator('#fl-form').waitFor({ state: 'detached' }); await settle(page);
      eq(await page.evaluate(() => window.__garage.state.refuels.length), 2, 'un odómetro normal no avisa');
      const n = () => page.evaluate(() => window.__garage.state.expenses.length);
      await page.locator('#fab').click(); await page.locator('[data-action=quick-expense]').click();
      await page.locator('#gx-monto').fill('10'); await page.locator('#gx-tipo').fill('Peaje'); await page.locator('#gx-odo').fill('2164000');
      await page.locator('#gx-form button[type=submit]').click(); await settle(page);
      eq([await page.locator('#gx-error').isVisible(), await n()], [true, 0], 'el gasto también avisa');
      await page.locator('#gx-form button[type=submit]').click(); await page.locator('#gx-form').waitFor({ state: 'detached' }); await settle(page);
      eq(await n(), 1, 'el segundo Guardar confirma');
      eq(errors, [], 'errores de consola');
      await ctx.close();
    });

    await test('Cerrar sin querer un formulario con datos pregunta antes; Cancelar y un formulario sin tocar, no', async () => {
      const { ctx, page, errors } = await openDemo(browser, base);
      await goTab(page, 'resumen'); await goTab(page, 'cargas');
      let preguntas = 0, acepta = false; page.on('dialog', d => { preguntas++; return acepta ? d.accept() : d.dismiss(); });
      const abrir = async () => { await page.locator('#fab').click(); await page.locator('[data-action=quick-refuel]').click(); await page.locator('#fl-form').waitFor(); };
      await abrir(); await page.keyboard.press('Escape'); await page.locator('#fl-form').waitFor({ state: 'detached' });
      eq(preguntas, 0, 'sin tocar no pregunta');
      await abrir(); await page.locator('#fl-odo').fill('216000');
      await page.keyboard.press('Escape'); await page.mouse.click(5, 5); await page.goBack(); await page.waitForTimeout(150);
      eq([preguntas, await page.locator('#fl-odo').inputValue(), await page.evaluate(() => location.hash)], [3, '216000', '#/cargas'], 'Escape, afuera y atrás conservan lo escrito');
      acepta = true; await page.keyboard.press('Escape'); await page.locator('#fl-form').waitFor({ state: 'detached' });
      await abrir(); await page.locator('#fl-odo').fill('216000'); await page.locator('#fl-form [data-modal-close]').click(); await page.locator('#fl-form').waitFor({ state: 'detached' });
      eq(preguntas, 4, 'Cancelar no pregunta');
      eq(errors, [], 'errores de consola');
      await ctx.close();
    });

    await test('Microinteracciones: error en su campo, odómetro legible, fila recuperada iluminada y gráfico que muestra el valor', async () => {
      const { ctx, page, errors } = await openDemo(browser, base);
      await page.evaluate(async t => { const g = window.__garage; await g.executePlan(g.buildDrivvoPlan(t)); }, drivvo); await settle(page);
      await page.locator('.odo').click(); await page.locator('#km-val').fill('10'); await page.locator('#km-form [type=submit]').click();
      eq(await page.evaluate(() => { const i = document.querySelector('#km-val'); return [document.querySelector('#km-err').parentElement === i.closest('.field'), i.getAttribute('aria-invalid'), document.activeElement === i, i.value]; }), [true, 'true', true, '10'], 'el error va en el campo y conserva lo escrito');
      const km = await page.evaluate(() => window.__garage.derive().kmNow + 1); await page.locator('#km-val').fill(String(km));
      eq([await page.locator('#km-err').isVisible(), await page.locator('.invalid').count()], [false, 0], 'al escribir se limpia');
      await page.locator('#km-form [type=submit]').click(); await settle(page);
      eq((await page.locator('#hdr-km').textContent()).replace(/\D/g, ''), String(km), 'el odómetro se lee entero');
      await goTab(page, 'gastos'); await page.locator('[data-action=del-expense]:visible').first().click(); await page.locator('.toast.undo button').click(); await settle(page);
      eq(await page.locator('#gx-history .flash').count(), 1, 'lo recuperado se ilumina');
      await goTab(page, 'metricas'); const g = page.locator('#charts .chart').first(); await g.scrollIntoViewIfNeeded(); const b = await g.boundingBox();
      await page.mouse.move(b.x + 5, b.y + 40);
      eq(await page.locator('#charts .scrub').first().textContent(), await g.locator('[data-x] title').first().textContent(), 'el gráfico muestra el primer mes');
      eq(errors, [], 'errores de consola');
      await ctx.close();
    });

    await test('Nueva carga: tocar el precio lo selecciona entero y lo que se escribe lo reemplaza', async () => {
      const { ctx, page, errors } = await openDemo(browser, base);
      await page.evaluate(async t => { const g = window.__garage; await g.executePlan(g.buildDrivvoPlan(t)); }, drivvo); await settle(page);
      await goTab(page, 'cargas'); await page.locator('[data-action=new-refuel]').click(); await page.locator('#fl-vol').fill('10');
      for (const f of ['NAFTA', 'GNC']) {
        await page.locator(`#fl-pill [data-fuel=${f}]`).click(); await page.locator('#fl-pu').fill('719,50'); await page.locator('#fl-vol').click();
        await page.locator('#fl-pu').click(); await page.waitForTimeout(50);
        eq(await page.evaluate(() => { const i = document.querySelector('#fl-pu'); return [document.activeElement === i, i.value.slice(i.selectionStart, i.selectionEnd)]; }), [true, '719,50'], `${f}: queda seleccionado`);
        await page.keyboard.type('800');
        eq([await page.locator('#fl-pu').inputValue(), await page.locator('#fl-costo').inputValue()], ['800', '8000'], `${f}: se reemplaza y recalcula el total`);
      }
      eq(errors, [], 'errores de consola');
      await ctx.close();
    });

    await test('el tema sigue al teléfono: claro y oscuro', async () => {
      const ctx = await browser.newContext();
      const page = await ctx.newPage();
      const ver = async colorScheme => {
        await page.emulateMedia({ colorScheme });
        return page.evaluate(() => ({ fondo: getComputedStyle(document.body).backgroundColor,
          barra: [...document.querySelectorAll('meta[name=theme-color]')].find(m => matchMedia(m.media).matches).content }));
      };
      await page.goto(base + '/index.html');
      eq(await ver('light'), { fondo: 'rgb(238, 244, 248)', barra: '#eef4f8' }, 'claro');
      eq(await ver('dark'), { fondo: 'rgb(16, 29, 43)', barra: '#101d2b' }, 'oscuro, sin recargar');
      await ctx.close();
    });

    await test('el paisaje sigue la hora, no el modo del teléfono', async () => {
      const { ctx, page } = await openDemo(browser, base);
      const ver = async (hora, colorScheme) => {
        await page.emulateMedia({ colorScheme });
        await page.clock.setFixedTime(new Date(`2026-11-07T${hora}:00-03:00`));
        await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));   // volver a la app redibuja
        const noche = !['06:00', '19:00'].includes(hora);
        await page.waitForFunction(n => document.querySelector('.hero.ruta')?.classList.contains('de-noche') === n, noche, { timeout: 5000 });
        return page.evaluate(() => [getComputedStyle(document.querySelector('.hero.ruta')).backgroundColor, getComputedStyle(document.querySelector('.hero .noche')).display]);
      };
      const dia = ['rgb(29, 99, 196)', 'none'], noche = ['rgb(30, 68, 135)', 'inline'];
      eq(await ver('06:00', 'dark'), dia, '6:00 con el teléfono oscuro');
      eq(await ver('20:00', 'light'), noche, '20:00 con el teléfono claro');
      eq(await ver('19:00', 'dark'), dia, '19:00');
      eq(await ver('05:00', 'dark'), noche, '5:00');
      await ctx.close();
    });

    await test('el sol cruza el cielo con el amanecer y el atardecer reales', async () => {
      const { ctx, page } = await openDemo(browser, base);
      const r = await page.evaluate(() => {
        const { solDe, cielo } = window.__garage, at = s => cielo(Date.parse(s + ':00-03:00')), saltos = [];
        for (let n = 9500; n < 9900; n++) {
          const [sale, pone] = solDe(n), v = [cielo(sale + 1), cielo((sale + pone) / 2), cielo(pone - 1)].map(c => [c.sol.x, c.sol.y]);
          if (JSON.stringify(v) !== '[[30,62],[180,26],[330,62]]' || cielo(sale - 1).sol || cielo(pone + 1).sol) saltos.push(n);
        }
        return { saltos, verano: at('2026-12-21T19:30').noche, invierno: at('2026-06-21T19:30').noche };
      });
      eq(r, { saltos: [], verano: false, invierno: true }, 'recorrido completo todos los días del año; 19:30 es de día en verano y de noche en invierno');
      await ctx.close();
    });

    await test('la luna muestra su fase real, vista desde el sur', async () => {
      const { ctx, page } = await openDemo(browser, base);
      const r = await page.evaluate(() => {
        const g = window.__garage, dia = 864e5, nueva = Date.parse('2026-08-12T17:37Z'), llena = Date.parse('2026-08-28T04:18Z');   // las dos con eclipse
        const caja = f => { const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); s.innerHTML = g.lunaHTML(0, 0, f); document.body.append(s); const e = s.firstChild, b = e.lastChild.getBBox(), m = e.transform.baseVal.consolidate().matrix.a, w = Math.round(b.width); s.remove(); return [w, Math.round(m * (b.x + b.width / 2)) < 0 ? 'izq' : 'der']; };
        return { nueva: g.lunaDe(nueva).luz < .01, llena: g.lunaDe(llena).luz > .99, crece: g.lunaDe(nueva + 5 * dia).crece, mengua: !g.lunaDe(llena + 5 * dia).crece,
          finita: caja({ luz: .1, crece: true }), menguante: caja({ luz: .1, crece: false }), entera: caja({ luz: 1, crece: true })[0] };
      });
      eq(r, { nueva: true, llena: true, crece: true, mengua: true, finita: [19, 'izq'], menguante: [19, 'der'], entera: 38 }, 'fases');
      // 2026-12-21: la luna, casi llena, sale 17:50 y se pone después de medianoche: a la tarde convive con el sol. El 1/1 a las 22 todavía no salió.
      const ver = async h => { await page.clock.setFixedTime(new Date(h + ':00-03:00')); await page.evaluate(() => { document.querySelector('.hero.ruta').dataset.viejo = 1; document.dispatchEvent(new Event('visibilitychange')); });
        await page.locator('.hero.ruta:not([data-viejo])').waitFor({ timeout: 5000 }); return page.evaluate(() => ['.sol', '.luna'].map(q => document.querySelectorAll('.hero.ruta ' + q).length)); };
      eq([await ver('2026-12-21T12:00'), await ver('2026-12-21T18:30'), await ver('2026-12-21T22:00'), await ver('2027-01-01T22:00')], [[1, 0], [1, 1], [0, 1], [0, 0]], 'sol y luna en el dibujo');
      await ctx.close();
    });

    await test('la portada sigue la estación, el clima y la temperatura; sin clima reciente se dibuja igual', async () => {
      const { ctx, page, errors } = await openDemo(browser, base);
      await page.locator('.hero.ruta').waitFor({ timeout: 5000 });
      const ver = async (hora, temp, code, edadMin = 1) => {
        await page.clock.setFixedTime(new Date(hora + ':00-03:00'));
        await page.evaluate(([temp, code, edad]) => { localStorage.setItem('gr_clima', JSON.stringify({ t: Date.now() - edad * 6e4, temp, code })); document.querySelector('.hero.ruta').dataset.viejo = 1; document.dispatchEvent(new Event('visibilitychange')); }, [temp, code, edadMin]);
        await page.locator('.hero.ruta:not([data-viejo])').waitFor({ timeout: 5000 });
        return page.evaluate(() => { const h = document.querySelector('.hero.ruta'), n = q => h.querySelectorAll(q).length;
          return [h.className.replace('hero ruta ', ''), h.querySelector('.hero-clima')?.textContent ?? null, n('.nube'), n('.cae'), n('.calor') + n('.helada') + n('.niebla') + n('.rayo')]; });
      };
      eq(await ver('2027-01-15T14:00', 34.6, 0), ['verano', '35° Despejado', 0, 0, 1], 'calor: halo en el sol');
      eq(await ver('2026-05-10T15:00', 16, 2), ['otono', '16° Nubes', 2, 1, 0], 'otoño: caen hojas');
      eq(await ver('2026-07-10T15:00', -0.4, 63), ['invierno cubierto con-luces', '0° Lluvia', 5, 1, 1], 'frío y lluvia');
      eq(await ver('2026-10-20T23:00', 17, 95), ['de-noche primavera cubierto con-luces', '17° Tormenta', 5, 1, 1], 'tormenta de noche');
      eq(await ver('2026-10-20T15:00', 17, 45), ['primavera cubierto con-luces', '17° Niebla', 5, 0, 1], 'niebla');
      eq(await ver('2026-10-20T15:00', 17, 95, 121), ['primavera', null, 0, 0, 0], 'a las 2 h el clima guardado no vale');
      const r = await page.evaluate(async () => {
        const g = window.__garage, est = ['2026-12-20', '2026-12-21', '2026-03-20', '2026-03-21', '2026-06-21', '2026-09-21'].map(d => g.estacionDe(new Date(d + 'T12:00:00'))), pedidos = [];
        const f = (json, ok = true) => (url, o) => { pedidos.push([url, o.credentials, o.referrerPolicy]); return Promise.resolve({ ok, json: async () => json }); };
        const guardado = () => localStorage.getItem('gr_clima') && JSON.parse(localStorage.getItem('gr_clima')).temp;
        localStorage.removeItem('gr_clima');
        await g.pedirClima(); const real = pedidos.length;   // en demo no sale a la red
        await g.pedirClima(() => Promise.reject(new Error('sin red'))); await g.pedirClima(f({}, false)); await g.pedirClima(f({ current: { temperature_2m: '<b>', weather_code: 0 } })); const malos = guardado();
        await g.pedirClima(f({ current: { temperature_2m: 25.4, weather_code: 51 } })); const bueno = guardado(), n = pedidos.length;
        await g.pedirClima(f({ current: { temperature_2m: 1, weather_code: 0 } }));
        return { est, real, malos, bueno, repite: pedidos.length - n, pedido: pedidos[0] };
      });
      eq(r, { est: ['primavera', 'verano', 'verano', 'otono', 'invierno', 'primavera'], real: 0, malos: null, bueno: 25.4, repite: 0,
        pedido: ['https://api.open-meteo.com/v1/forecast?latitude=-34.6&longitude=-58.4&current=temperature_2m,weather_code', 'omit', 'no-referrer'] }, 'estaciones y pedido del clima');
      eq(errors, [], 'errores de consola');
      await ctx.close();
    });

    await test('la portada tiene varias frases para cada distancia y cambia al volver a entrar', async () => {
      const { ctx, page } = await openDemo(browser, base);
      const malas = await page.evaluate(() => {
        const out = [];
        for (let km = 1; km < 900000; km = Math.ceil(km * 1.03)) {
          const v = window.__garage.vocesPara(km);
          if (v.length < (km < 100 ? 6 : 15) || new Set(v).size !== v.length) out.push(`${km}: ${v.length} frases`);
          for (const t of v) if (/NaN|undefined|Infinity|(^|[^\d.,])0 |(^|[^\d.,])1 [A-Za-zñáéíóú]+s( |\.|,|$)/.test(t) || t.length > 90) out.push(`${km}: ${t}`);
        }
        return out;
      });
      eq(malas, [], 'frases sin ceros, sin «1 viajes» y cortas');
      await page.evaluate(() => window.__garage.store.writeMany('refuels', [['a', '2026-10-01T10:00:00', 200000], ['b', '2026-11-01T10:00:00', 213000]]
        .map(([id, fecha, odometro]) => ({ id, fecha, odometro, combustible: 'GNC', grado: '', volumen: 10, costoTotal: 6000, lleno: true, estacion: '', notas: '', origen: 'manual' }))));
      const voz = page.locator('#resumen .hero-voz');
      await voz.filter({ hasText: 'Hiciste 13.000 km. ' }).waitFor({ timeout: 5000 });
      const antes = await voz.textContent();
      await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
      await page.waitForFunction(t => document.querySelector('#resumen .hero-voz').textContent !== t, antes, { timeout: 5000 });
      await ctx.close();
    });

    await test('window.__garage no existe fuera de ?demo=1', async () => {
      const ctx = await browser.newContext();
      const page = await ctx.newPage();
      await page.goto(base + '/index.html');
      // El arranque tiene que haber corrido de verdad: termina en login (o config / error de Firebase), nunca en la app.
      await page.waitForFunction(() => ['login', 'config'].some(n => !document.querySelector('#screen-' + n).hidden), null, { timeout: 15000 });
      assert(await page.locator('#screen-app').isHidden(), 'la app no debería abrirse sin sesión fuera del demo');
      eq(await page.evaluate(() => typeof window.__garage), 'undefined', 'typeof window.__garage');
      await ctx.close();
    });

    await test('Km a mano: un salto grande pide confirmar y un error de tipeo se puede corregir', async () => {
      const { ctx, page, errors } = await openDemo(browser, base);
      await page.evaluate(() => window.__garage.store.save('refuels', { id: 'k1', fecha: '2026-11-04T10:00:00', odometro: 216188, combustible: 'GNC', volumen: 10, costoTotal: 5000, lleno: true }));
      await settle(page);
      const poner = async (v, veces) => { await page.locator('.odo').click(); await page.locator('#km-val').fill(v); for (let i = 0; i < veces; i++) await page.locator('#km-form [type=submit]').click(); await settle(page); };
      await poner('261.188', 1);
      assert((await page.locator('#km-err').innerText()).includes('216.188'), 'debería avisar el salto');
      await page.locator('#km-form [type=submit]').click(); await page.locator('#km-form').waitFor({ state: 'detached' }); await settle(page);
      await poner('216.200', 1); await page.locator('#km-form').waitFor({ state: 'detached' });
      eq(await page.evaluate(() => window.__garage.derive().kmNow), 216200, 'km corregidos');
      eq(errors, [], 'errores de consola'); await ctx.close();
    });

    await test('Cantidad con punto y tres decimales: 10.523 m³ son diez, no diez mil', async () => {
      const { ctx, page, errors } = await openDemo(browser, base);
      await page.evaluate(() => { const b = document.createElement('button'); b.dataset.action = 'new-refuel'; document.body.append(b); b.click(); b.remove(); });
      await page.locator('#fl-odo').fill('216188'); await page.locator('#fl-vol').fill('10.523'); await page.locator('#fl-costo').fill('5.000');
      eq(await page.locator('#fl-pu').inputValue(), '475,15', 'precio calculado');
      await page.locator('#fl-cuenta').selectOption('Efectivo'); await page.locator('#fl-submit').click(); await settle(page);
      eq(await page.evaluate(() => window.__garage.state.refuels.map(r => [r.volumen, r.costoTotal])), [[10.523, 5000]], 'carga guardada');
      eq(errors, [], 'errores de consola'); await ctx.close();
    });

    await test('Finanzas: con dos pestañas mandando la misma cola, un corte de red no pierde el evento', async () => {
      const { ctx, page } = await openDemo(browser, base);
      const otra = await ctx.newPage(); await otra.goto(base + '/index.html?demo=1'); await otra.waitForFunction(() => window.__garage?.state.loaded.settings);
      await page.evaluate(() => {
        localStorage.setItem('gr_fz_link', JSON.stringify({ url: 'https://buzon.workers.dev', k: window.__garage.b64u(new Uint8Array(32).fill(7)), token: 'T'.repeat(40) }));
        localStorage.setItem('gr_fz_outbox', JSON.stringify(['ev1', 'ev2', 'ev3', 'ev4'].map(id => ({ id, evento: 'crea' }))));
      });
      const mandar = (p, ms, corta) => p.evaluate(async ([ms, corta]) => {
        const ok = [];
        await window.__garage.flushOutbox(async (u, o = {}) => {
          const id = o.body && JSON.parse(o.body).id; await new Promise(r => setTimeout(r, ms));
          if (id === corta) throw new Error('sin red'); if (id) ok.push(id);
          return { ok: true, status: 200, json: async () => [] };
        });
        return ok;
      }, [ms, corta]);
      const enviados = (await Promise.all([mandar(page, 100, ''), mandar(otra, 150, 'ev3')])).flat();
      const cola = await page.evaluate(() => JSON.parse(localStorage.getItem('gr_fz_outbox')).map(x => x.id));
      eq([...new Set([...enviados, ...cola])].sort(), ['ev1', 'ev2', 'ev3', 'ev4'], 'cada evento se mandó o sigue en la cola');
      await ctx.close();
    });

    await test('Restaurar la copia diaria de la Mac devuelve los mismos datos', async () => {
      const { ctx, page, errors } = await openDemo(browser, base);
      const orig = JSON.parse(await readFile(path.join(FIX, 'backup-mini.json'), 'utf8')), doc = (n, { id, ...campos }) => ({ ruta: `users/abc/${n}/${id}`, campos });
      const copia = { v: 1, generado: 'x', proyecto: 'p', documentos: [{ ruta: 'users/abc', campos: {} }, ...orig.refuels.map(r => doc('refuels', r)), ...orig.expenses.map(e => doc('expenses', e)), doc('settings', { id: 'main', ...orig.settings })] };
      const r = await page.evaluate(([a, b]) => {
        const g = window.__garage, plan = x => { const p = g.buildJsonPlan(JSON.stringify(x)); return { r: p.refuels, e: p.expenses, s: p.settings, n: p.newRefuels.length + p.newExpenses.length }; };
        let varias = ''; try { plan({ v: 1, documentos: [...b.documentos, { ruta: 'users/otro/refuels/z', campos: {} }] }); } catch (e) { varias = e.message; }
        return [JSON.stringify(plan(a)) === JSON.stringify(plan(b)), plan(b).n, varias];
      }, [orig, copia]);
      eq(r.slice(0, 2), [true, orig.refuels.length + orig.expenses.length], 'mismo plan que el respaldo propio');
      assert(r[2].includes('varias cuentas'), 'no mezcla cuentas');
      eq(errors, [], 'errores de consola'); await ctx.close();
    });

    await test('Sin señal al abrir: ofrece reintentar y entra sola cuando vuelve la conexión', async () => {
      let hay = false; const { ctx, page } = await openFalso(browser, base, { red: () => hay });
      await page.locator('#login-error').waitFor({ state: 'visible' });
      eq([await page.locator('#btn-login').innerText(), await page.locator('#btn-login').isDisabled()], ['Reintentar', false], 'botón');
      await ctx.setOffline(true); await page.locator('#btn-login').click();
      await page.waitForFunction(() => document.querySelector('#login-error').textContent.startsWith('Todavía'));
      hay = true; await ctx.setOffline(false);
      await page.locator('#screen-app').waitFor({ state: 'visible', timeout: 5000 });
      await ctx.close();
    });

    await test('Sin señal: después de abrirla una vez, la app abre desde el teléfono, y con señal toma la página nueva', async () => {
      const { ctx, page } = await openFalso(browser, base);
      await page.locator('#screen-app').waitFor({ state: 'visible' });
      await page.evaluate(async () => { await navigator.serviceWorker.ready; });
      const copias = () => page.evaluate(async () => { const k = (await caches.keys()).filter(x => x.startsWith('garage-')); return k.length ? (await (await caches.open(k[0])).keys()).length : 0; });
      eq(await copias(), 4, 'página y tres librerías');
      await ctx.setOffline(true); await page.reload();
      await page.locator('#screen-app').waitFor({ state: 'visible', timeout: 6000 });
      await ctx.setOffline(false);
      await page.evaluate(async () => { for (const k of await caches.keys()) await caches.delete(k); });   // como hace una actualización de Rutina-Gym
      await page.reload(); await page.locator('#screen-app').waitFor({ state: 'visible' }); await page.waitForTimeout(500);
      eq(await copias(), 4, 'las copias se rehacen al abrir con señal');
      await page.evaluate(async () => { const c = await caches.open((await caches.keys())[0]); await c.put('./', new Response('vieja', { headers: { 'content-type': 'text/html' } })); });
      await page.reload(); await page.locator('#screen-app').waitFor({ state: 'visible' });
      await ctx.close();
    });

    await test('Gasto nuevo: viaja a Finanzas recién cuando la nube lo confirma, y no viaja si lo rechaza', async () => {
      const { ctx, page, pedidos } = await openFalso(browser, base);
      await page.locator('#screen-app').waitFor({ state: 'visible' }); await page.waitForTimeout(200);
      const altas = () => pedidos.filter(p => p.startsWith('POST')).length, cola = () => page.evaluate(() => [JSON.parse(localStorage.getItem('gr_fz_outbox') || '[]').length, Object.keys(JSON.parse(localStorage.getItem('gr_fz_enviados') || '{}')).length]);
      const cargar = async () => {
        await page.evaluate(() => { const b = document.createElement('button'); b.dataset.action = 'new-expense'; document.body.append(b); b.click(); b.remove(); });
        await page.locator('#gx-tipo').fill('Peaje'); await page.locator('#gx-monto').fill('1500'); await page.locator('#gx-cuenta').selectOption('Efectivo');
        await page.locator('#gx-form [type=submit]').click(); await page.locator('#gx-form').waitFor({ state: 'detached' });
      };
      await page.evaluate(() => { window.__fs.rechaza = true; window.__fs.demora = 300; });
      await cargar(); await page.evaluate(() => window.dispatchEvent(new Event('online')));   // otro disparo del envío mientras espera
      await page.waitForTimeout(700);
      eq([altas(), await cola()], [0, [0, 0]], 'rechazado: ni viaja ni queda en la cola');
      await page.evaluate(() => { window.__fs.rechaza = false; });
      await cargar(); eq([altas(), await cola()], [0, [1, 1]], 'espera la confirmación en la cola');
      await page.waitForTimeout(700); eq([altas(), await cola()], [1, [0, 1]], 'confirmado: viaja una vez');
      await ctx.close();
    });

    await test('Lo que manda Finanzas no se borra del buzón si la nube rechaza guardarlo', async () => {
      const demo = await openDemo(browser, base);
      const sobre = await demo.page.evaluate(() => { const g = window.__garage, e = { v: 1, origen: 'finanzas', evento: 'crea', id: 'fz-mov12', tipo: 'gasto', fecha: '2026-11-20', monto: '1000', categoria_vehiculo: 'PEAJES', cuenta: 'Efectivo' };
        return g.cifrarSobre(new Uint8Array(32).fill(7), 'salida', new TextEncoder().encode(JSON.stringify(e)), e.id); });
      await demo.ctx.close();
      const { ctx, page, pedidos } = await openFalso(browser, base, { sobres: [sobre] });
      await page.addInitScript(() => { let v; Object.defineProperty(window, '__fs', { get: () => v, set: x => { v = x; x.rechaza = !sessionStorage.acepta; } }); });
      await page.goto('about:blank');   // corta la primera carga: su DELETE podía llegar tarde y contarse acá
      pedidos.length = 0; await page.goto(base + '/index.html'); await page.waitForTimeout(700);
      eq([pedidos.includes('GET'), pedidos.includes('DELETE')], [true, false], 'rechazado: lee pero no borra');
      await page.evaluate(() => { sessionStorage.acepta = 1; }); pedidos.length = 0; await page.reload(); await page.waitForTimeout(700);
      eq([pedidos.includes('DELETE'), await page.evaluate(() => Object.keys(window.__fs.docs.expenses))], [true, ['fz-mov12']], 'aceptado: guarda y borra');
      await ctx.close();
    });
  } finally {
    if (browser) await browser.close();
    proc.kill();
  }

  const failed = results.filter(r => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} casos en verde`);
  process.exit(failed.length ? 1 : 0);
}

main().catch(e => { console.error(`Error del harness${current ? ` en "${current}"` : ''}:`, e); process.exit(2); });
