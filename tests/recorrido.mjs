// T5.5: recorrido visual en pantalla de iPhone (390×844, Retina) sobre ?demo=1.
// Captura cada pantalla en tasks/screenshots/ y hace chequeos medibles (desborde horizontal,
// toques chicos, toast sobre la barra inferior). No modifica la app. Uso: node tests/recorrido.mjs
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIX = path.join(ROOT, 'tests', 'fixtures');
const OUT = path.join(ROOT, 'tasks', 'screenshots');
const TODAY = '2026-11-05T12:00:00';

const freePort = () => new Promise((res, rej) => {
  const s = createServer(); s.unref(); s.on('error', rej);
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => res(port)); });
});

const checks = [];
const note = (pantalla, ok, detalle) => checks.push({ pantalla, ok, detalle });

async function medir(page, pantalla) {
  const m = await page.evaluate(() => {
    const ancho = document.documentElement.scrollWidth;
    const vis = el => { const r = el.getBoundingClientRect(); const cs = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && r.bottom > 0 && r.top < innerHeight; };
    const chicos = [...document.querySelectorAll('button, a[href], [role=button], input, select')]
      .filter(vis).map(el => ({ el, r: (el.closest('label') || el).getBoundingClientRect() }))
      .filter(({ r }) => r.height < 32 || r.width < 32)
      .map(({ el, r }) => `${(el.getAttribute('aria-label') || el.textContent || el.id || el.name || el.tagName).trim().slice(0, 30)} (${Math.round(r.width)}×${Math.round(r.height)})`);
    return { ancho, chicos: [...new Set(chicos)] };
  });
  note(pantalla, m.ancho <= 390, `ancho del documento ${m.ancho}px`);
  if (m.chicos.length) note(pantalla, false, `toques de menos de 32 px: ${m.chicos.join('; ')}`);
}

async function shot(page, nombre, full = false) {
  await page.waitForTimeout(250);
  await page.screenshot({ path: path.join(OUT, nombre + '.png'), fullPage: full });
  await medir(page, nombre);
}

const goTab = async (page, tab) => {
  await page.evaluate(t => { location.hash = '#/' + t; }, tab);
  await page.locator(`[data-view=${tab}]`).waitFor({ state: 'visible' });
  await page.evaluate(() => scrollTo(0, 0));
};
const cerrar = async page => { await page.keyboard.press('Escape'); await page.waitForTimeout(250); };

async function main() {
  await mkdir(OUT, { recursive: true });
  const port = await freePort();
  const proc = spawn('python3', ['-m', 'http.server', String(port), '--bind', '127.0.0.1'], { cwd: ROOT, stdio: 'ignore' });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 50; i++) { try { if ((await fetch(base + '/index.html')).ok) break; } catch { /* */ } await new Promise(r => setTimeout(r, 100)); }
  const browser = await chromium.launch();
  const errors = [];
  try {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'es-AR', timezoneId: 'America/Argentina/Buenos_Aires' });
    const page = await ctx.newPage();
    page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
    page.on('pageerror', e => errors.push(e.message));
    await page.clock.setFixedTime(new Date(TODAY));
    await page.goto(base + '/index.html?demo=1');
    await page.waitForFunction(() => { const g = window.__garage; return g && g.state.loaded.refuels && g.state.loaded.expenses && g.state.loaded.settings; });
    await page.evaluate(() => window.__garage.store.saveSettings({ cuentas: ['Efectivo', 'Visa'] }));

    // 1. Primer uso: sin datos.
    await goTab(page, 'resumen'); await shot(page, '01-resumen-vacio', true);
    await goTab(page, 'vencimientos'); await shot(page, '02-vencimientos-vacio', true);
    const onb = page.locator('[data-action=onboarding]:visible').first();
    if (await onb.count()) { await onb.click(); await shot(page, '03-onboarding'); await cerrar(page); }
    else note('03-onboarding', false, 'no aparece el botón de carga inicial con la app vacía');

    // 2. Importación: vista previa del respaldo JSON y de Wallet.
    await goTab(page, 'ajustes');
    await page.locator('#file-import').setInputFiles(path.join(FIX, 'backup-mini.json'));
    await page.locator('#imp-go').waitFor({ state: 'visible' }); await shot(page, '04-importar-respaldo-preview');
    await page.locator('#imp-go').click(); await page.waitForTimeout(600);
    await page.locator('#file-import').setInputFiles(path.join(FIX, 'wallet-mini.csv'));
    await page.locator('#imp-go').waitFor({ state: 'visible' }); await shot(page, '05-importar-wallet-preview');
    await page.locator('#imp-go').click(); await page.waitForTimeout(600);

    // 3. Pantallas con datos.
    for (const [n, tab] of [['06', 'resumen'], ['07', 'vencimientos'], ['08', 'cargas'], ['09', 'gastos'], ['10', 'metricas'], ['11', 'ajustes']]) {
      await goTab(page, tab); if (tab === 'resumen') await page.waitForTimeout(1500);   // que el auto termine de llegar
      await shot(page, `${n}-${tab}`, true);
    }
    const hdr = await page.locator('.odo').first().textContent().catch(() => '');
    note('06-resumen', /≈/.test(hdr || ''), `encabezado del odómetro: "${(hdr || '').replace(/\s+/g, ' ').trim()}"`);

    // 4. Registrar pago de un recurrente.
    await goTab(page, 'vencimientos');
    const pago = page.locator('.alert[aria-label^="Registrar pago"]:visible').first();
    if (await pago.count()) { await pago.click(); await page.waitForTimeout(300); await shot(page, '12-registrar-pago'); await cerrar(page); }
    else note('12-registrar-pago', false, 'no hay alertas de pago recurrente en Vencimientos');
    const hist = page.locator('[data-action=rec-history]:visible').first();
    if (await hist.count()) { await hist.click(); await page.waitForTimeout(300); await shot(page, '13-historial-recurrente'); await cerrar(page); }

    // 5. Registrar rápido (+), actualizar km.
    await page.locator('#fab').click(); await shot(page, '14-registrar-rapido'); await cerrar(page);
    await page.locator('[data-action=quick-refuel], [data-action=new-refuel]').first().evaluate(el => el.click()).catch(() => {});
    await page.waitForTimeout(300); await shot(page, '15-nueva-carga'); await cerrar(page);
    await page.locator('[data-action=update-km]').click(); await shot(page, '16-actualizar-km'); await cerrar(page);

    // 6. Borrar con deshacer: el toast no debe tapar la barra inferior.
    await goTab(page, 'gastos');
    await page.locator('[data-action=del-expense]:visible').first().click(); await page.waitForTimeout(300);
    await shot(page, '17-borrar-deshacer');
    const solapa = await page.evaluate(() => {
      const t = [...document.querySelectorAll('.toast.undo')].pop(), b = document.getElementById('tabbar'), f = document.getElementById('fab');
      if (!t) return 'sin toast';
      const a = t.getBoundingClientRect(), r = (x) => x && x.getBoundingClientRect();
      const choca = (p, q) => q && !(p.bottom <= q.top || p.top >= q.bottom || p.right <= q.left || p.left >= q.right);
      return { tabbar: choca(a, r(b)), fab: choca(a, r(f)), top: Math.round(a.top), bottom: Math.round(a.bottom) };
    });
    note('17-borrar-deshacer', solapa && !solapa.tabbar && !solapa.fab, `toast vs barra/+: ${JSON.stringify(solapa)}`);
    await page.locator('.toast.undo button').first().click(); await page.waitForTimeout(300);

    // 7. Estados del encabezado: sin conexión con pendientes y error de escritura.
    await page.evaluate(() => { const g = window.__garage; g.setPending('expenses', true); });
    await ctx.setOffline(true); await page.waitForTimeout(300);
    await page.evaluate(() => { const g = window.__garage; g.renderHeader(g.derive()); });
    await page.evaluate(() => scrollTo(0, 0)); await shot(page, '18-sin-conexion-pendiente');
    await ctx.setOffline(false);
    await page.evaluate(() => { const g = window.__garage; g.setPending('expenses', false); g.writeFailed({ code: 'permission-denied' }); });
    await page.waitForTimeout(300); await shot(page, '19-error-escritura');
    await page.evaluate(() => window.__garage.writeOk());
  } finally {
    await browser.close(); proc.kill();
  }
  if (errors.length) note('consola', false, errors.join(' | '));
  await writeFile(path.join(OUT, 'checks.json'), JSON.stringify(checks, null, 2));
  for (const c of checks) console.log(`${c.ok ? 'ok ' : 'MAL'}  ${c.pantalla}: ${c.detalle}`);
}

main().catch(e => { console.error(e); process.exit(1); });
