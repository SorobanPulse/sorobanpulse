import { createHash, timingSafeEqual } from 'node:crypto';
import express, { type NextFunction, type Request, type Response } from 'express';
import type pg from 'pg';
import { reconcile, resolveItem, RESOLVE_ACTIONS, type RequestItem, type ResolveAction, type ResolveResult } from './reconcile.ts';
import { explorerTx } from './manifest.ts';

export interface DashboardOptions {
  db: pg.Pool;
  network: string;
  merchants: Record<string, { password: string; stream: string }>;
  onError?: (err: unknown) => void;
}

export const CSV_COLUMNS = ['request_key', 'status', 'endpoint', 'payer', 'facilitator', 'fee_sponsor', 'pay_to', 'network', 'asset', 'payment_id',
  'requested_amount', 'onchain_amount', 'settled_at', 'tx_hashes', 'attempts', 'source_errors', 'resolution', 'resolution_note'] as const;

const onChain = (i: RequestItem) => i.transfers.reduce((a, t) => a + t.amount, 0n);

function csvCell(v: string | number | bigint | null): string {
  const s = v === null ? '' : String(v);
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

export function toCsv(items: RequestItem[]): string {
  const rows = items.map(i => [
    i.key, i.status, i.endpoint, i.payer, i.facilitator, i.feeSponsor, i.payTo, i.network, i.asset, i.paymentId,
    i.amount, i.transfers.length ? onChain(i) : null, i.settledAt?.toISOString() ?? null, i.txHashes.join(' '), i.attempts,
    i.sourceErrors.join('; '), i.resolution?.action ?? null, i.resolution?.note ?? null,
  ].map(csvCell).join(','));
  return [CSV_COLUMNS.join(','), ...rows].map(r => `${r}\r\n`).join('');
}

const ESC: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (v: unknown) => String(v ?? '').replace(/[&<>"']/g, c => ESC[c]);

function units(a: bigint): string {
  const s = a.toString().padStart(8, '0');
  return `${s.slice(0, -7)}.${s.slice(-7)}`;
}

function table(caption: string, empty: string, head: string[], rows: string[][]): string {
  if (rows.length === 0) return `<section><h2>${esc(caption)}</h2><p>${esc(empty)}</p></section>`;
  const th = head.map(h => `<th scope="col">${esc(h)}</th>`).join('');
  const body = rows.map(r => `<tr>${r.map(c => (c.startsWith('<th') ? c : `<td>${c}</td>`)).join('')}</tr>`).join('');
  return `<section><table><caption>${esc(caption)}</caption><thead><tr>${th}</tr></thead><tbody>${body}</tbody></table></section>`;
}

function attribution(items: RequestItem[], by: (i: RequestItem) => string | null): string[][] {
  const groups = new Map<string, { paid: number; delivered: number; received: bigint }>();
  for (const i of items.filter(x => x.status !== 'NOT_PAID')) {
    const g = groups.get(by(i) ?? 'unknown') ?? { paid: 0, delivered: 0, received: 0n };
    g.paid++;
    if (i.status === 'PAID_DELIVERED') g.delivered++;
    g.received += onChain(i);
    groups.set(by(i) ?? 'unknown', g);
  }
  return [...groups].map(([k, g]) => [esc(k), String(g.paid), String(g.delivered), units(g.received)]);
}

const txLinks = (i: RequestItem) => i.txHashes.map(h => `<a href="${esc(explorerTx(encodeURIComponent(h)))}">${esc(h.slice(0, 12))}…</a>`).join(' ');

function resolveForm(i: RequestItem, n: number, action: string): string {
  const options = RESOLVE_ACTIONS.map(a => `<option value="${a}">${a.replace('_', ' ')}</option>`).join('');
  return `<form method="post" action="${esc(action)}"><input type="hidden" name="key" value="${esc(i.key)}">`
    + `<label for="action-${n}">Action</label> <select id="action-${n}" name="action">${options}</select> `
    + `<label for="note-${n}">Note</label> <input id="note-${n}" name="note" maxlength="500"> <button type="submit">Resolve</button></form>`;
}

const STYLE = `body{font:16px/1.5 system-ui,sans-serif;margin:0;color:#111;background:#fff}main{padding:1rem 2rem}
table{border-collapse:collapse;margin:1rem 0;width:100%}caption{text-align:left;font-weight:600;font-size:1.2rem}
th,td{border:1px solid #767676;padding:.3rem .5rem;text-align:left;vertical-align:top}
.skip{position:absolute;left:-9999px}.skip:focus{left:1rem;top:1rem;background:#fff;padding:.5rem}
:focus-visible{outline:3px solid #1a5fb4;outline-offset:2px}`;

function renderPage(merchantId: string, base: string, r: Awaited<ReturnType<typeof reconcile>>): string {
  const receipts = r.items.filter(i => i.status === 'PAID_DELIVERED').map(i => [
    esc(i.settledAt?.toISOString()), esc(i.endpoint), esc(i.payer), esc(i.facilitator), esc(i.feeSponsor), units(onChain(i)), txLinks(i)]);
  const queue = r.queue.map((i, n) => [
    esc(i.status) + (i.reasons.length ? ` (${esc(i.reasons.join(', '))})` : ''), esc(i.key), esc(i.endpoint), esc(i.payer),
    units(onChain(i)), txLinks(i), esc(i.sourceErrors.join('; ')), resolveForm(i, n, `${base}/resolve`)]);
  const resolved = r.items.filter(i => i.resolution).map(i => [
    esc(i.resolution?.status), esc(i.key), esc(i.resolution?.action), esc(i.sourceErrors.join('; ')), esc(i.resolution?.note), esc(i.resolution?.resolvedAt.toISOString())]);
  const totals = Object.entries(r.totals.byStatus).map(([s, t]) => [`<th scope="row">${esc(s)}</th>`, String(t.count), units(BigInt(t.onChainAmount)), units(BigInt(t.requestedAmount))]);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>SorobanPulse — ${esc(merchantId)}</title><style>${STYLE}</style></head><body><a class="skip" href="#main">Skip to content</a>
<main id="main"><h1>SorobanPulse — ${esc(merchantId)}</h1>
<p>Ledger checked through ${esc(r.lastLedger ?? 'not yet ingested')}. <a href="${esc(base)}/export.csv">Download CSV</a></p>
${table('Open queue', 'No open items. Every flagged request is resolved.', ['Status', 'Request', 'Endpoint', 'Payer', 'Received (USDC)', 'Transactions', 'Source errors', 'Resolve'], queue)}
${table('Settled receipts', 'No settled receipts yet.', ['Settled at (ledger close)', 'Endpoint', 'Payer', 'Facilitator', 'Fee sponsor', 'Amount (USDC)', 'Transactions'], receipts)}
${table('Revenue by endpoint', 'No paid requests yet.', ['Endpoint', 'Paid requests', 'Delivered', 'Received (USDC)'], attribution(r.items, i => i.endpoint))}
${table('Revenue by payer', 'No paid requests yet.', ['Payer', 'Paid requests', 'Delivered', 'Received (USDC)'], attribution(r.items, i => i.payer))}
${table('Resolved', 'No resolved items yet.', ['Flagged as', 'Request', 'Action', 'Source errors', 'Note', 'Resolved at'], resolved)}
${table('Totals by status', 'No requests yet.', ['Status', 'Requests', 'Received (USDC)', 'Requested (USDC)'], totals)}
</main></body></html>`;
}

const digest = (s: string) => createHash('sha256').update(s).digest();

function authenticate(merchants: DashboardOptions['merchants'], header: string | undefined): string | null {
  const m = /^Basic ([A-Za-z0-9+/=]+)$/.exec(header ?? '');
  if (!m) return null;
  const decoded = Buffer.from(m[1], 'base64').toString('utf8');
  const sep = decoded.indexOf(':');
  const id = decoded.slice(0, sep);
  if (sep < 0 || !Object.hasOwn(merchants, id)) return null;
  return timingSafeEqual(digest(decoded.slice(sep + 1)), digest(merchants[id].password)) ? id : null;
}

function crossSite(req: Request): boolean {
  const site = req.get('sec-fetch-site');
  if (site && site !== 'same-origin' && site !== 'none') return true;
  const origin = req.get('origin');
  if (!origin) return false;
  try { return new URL(origin).host !== req.get('host'); } catch { return true; }
}

const RESOLVE_STATUS: Record<ResolveResult, number> = { resolved: 303, invalid_action: 400, not_found: 404, conflict: 409 };

export function dashboardRouter(o: DashboardOptions): express.Router {
  const router = express.Router();
  const opts = (id: string) => ({ network: o.network, stream: o.merchants[id].stream });
  router.use((req, res, next) => {
    res.set({ 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
    const id = authenticate(o.merchants, req.get('authorization'));
    if (!id) return void res.status(401).set('WWW-Authenticate', 'Basic realm="SorobanPulse", charset="UTF-8"').type('text/plain').send('Authentication required');
    res.locals.merchantId = id;
    next();
  });
  // ponytail: reconciles from scratch per page load; materialize per-merchant results once a merchant has ~100k events
  router.get('/', async (req, res) => {
    const id: string = res.locals.merchantId;
    res.type('html').send(renderPage(id, req.baseUrl, await reconcile(o.db, id, opts(id))));
  });
  router.get('/export.csv', async (_req, res) => {
    const id: string = res.locals.merchantId;
    const csv = toCsv((await reconcile(o.db, id, opts(id))).items);
    res.set('Content-Disposition', `attachment; filename="sorobanpulse-${id.replace(/[^A-Za-z0-9_-]/g, '_')}.csv"`).type('text/csv; charset=utf-8').send(csv);
  });
  router.post('/resolve', express.urlencoded({ extended: false, limit: '4kb' }), async (req, res) => {
    if (crossSite(req)) return void res.status(403).type('text/plain').send('Cross-site request rejected');
    const id: string = res.locals.merchantId;
    const note = String(req.body?.note ?? '').trim().slice(0, 500) || null;
    const result = await resolveItem(o.db, id, String(req.body?.key ?? ''), String(req.body?.action ?? '') as ResolveAction, note, opts(id));
    if (result === 'resolved') return void res.redirect(303, `${req.baseUrl}/`);
    res.status(RESOLVE_STATUS[result]).type('text/plain').send(result.replace('_', ' '));
  });
  router.use((err: { status?: number }, _req: Request, res: Response, _next: NextFunction) => {
    (o.onError ?? console.error)(err);
    const status = err.status && err.status >= 400 && err.status < 500 ? err.status : 500;
    res.status(status).type('text/plain').send(status === 500 ? 'Internal error' : 'Bad request');
  });
  return router;
}
