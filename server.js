const http = require('http');
const { chromium } = require('playwright');
const umico = require('./umico');

/**
 * Daimi işləyən qiymət servisi.
 * - Brauzer bir dəfə açılır və açıq qalır.
 * - Sessiya hər KEEPALIVE_MINUTES dəqiqədən bir yoxlanılır/yenilənir; yalnız sessiya
 *   həqiqətən bitəndə login olunur (Cloudflare tez-tez login cəhdlərini bloklayır).
 * - Sorğular növbə ilə (bir-bir) icra olunur.
 *
 * API:
 *   POST /price   {"sku":"NF2043","reduction":0.01}  |  {"sku":"NF2043","set":5.19}  |  + "dryRun":true
 *   GET  /health
 * API_TOKEN təyin edilibsə, hər sorğuda "Authorization: Bearer <API_TOKEN>" header-i tələb olunur.
 */

const PORT = parseInt(process.env.PORT || '3000', 10);
const HOST = process.env.HOST || '127.0.0.1';
const API_TOKEN = process.env.API_TOKEN || '';
const KEEPALIVE_MS = parseFloat(process.env.KEEPALIVE_MINUTES || '10') * 60 * 1000;
const RATE_LIMIT_BACKOFF_MS = 21 * 60 * 1000;

const state = {
    browser: null,
    context: null,
    page: null,
    loggedIn: false,
    blockedUntil: 0,
    lastCheck: null,
    lastError: null,
    startedAt: new Date().toISOString(),
    processed: 0,
};
const offerCache = new Map();

const log = (msg) => console.log(`${new Date().toISOString()} ${msg}`);

// ---------- Növbə: brauzer səhifəsi eyni anda yalnız bir iş görür ----------

let chain = Promise.resolve();
let queued = 0;
function enqueue(fn) {
    queued++;
    const p = chain.then(fn).finally(() => { queued--; });
    chain = p.catch(() => {});
    return p;
}

// ---------- Brauzer / sessiya ----------

async function startBrowser() {
    if (state.browser?.isConnected()) return;
    log('Brauzer açılır...');
    state.browser = await chromium.launch({ headless: umico.CONFIG.headless });
    state.browser.on('disconnected', () => {
        log('⚠ Brauzer bağlandı — növbəti sorğuda yenidən açılacaq');
        state.loggedIn = false;
    });
    state.context = await umico.newContext(state.browser);
    state.page = await state.context.newPage();
    state.page.setDefaultTimeout(20000);
}

async function ensureSession() {
    if (Date.now() < state.blockedUntil) {
        const mins = Math.ceil((state.blockedUntil - Date.now()) / 60000);
        throw new umico.RateLimitError(`Cloudflare rate limit — login ${mins} dəqiqə sonra yenidən cəhd ediləcək`);
    }
    await startBrowser();
    try {
        const didLogin = await umico.ensureLoggedIn(state.page, state.context, log);
        state.loggedIn = true;
        state.lastCheck = new Date().toISOString();
        await umico.saveSession(state.context);
        return didLogin;
    } catch (e) {
        state.loggedIn = false;
        if (e instanceof umico.RateLimitError) state.blockedUntil = Date.now() + RATE_LIMIT_BACKOFF_MS;
        throw e;
    }
}

async function keepAlive() {
    try {
        const didLogin = await enqueue(ensureSession);
        log(didLogin ? 'Keep-alive: yenidən login olundu' : 'Keep-alive: sessiya aktivdir');
        state.lastError = null;
    } catch (e) {
        state.lastError = e.message;
        log(`Keep-alive xətası: ${e.message}`);
    }
}

// ---------- Qiymət dəyişmə ----------

async function handlePrice({ sku, reduction, set, dryRun }) {
    return enqueue(async () => {
        const t0 = Date.now();
        const rlog = (msg) => log(`[${sku}] [${((Date.now() - t0) / 1000).toFixed(1)}s] ${msg}`);
        const opts = { sku, reduction: reduction ?? 0.01, setPrice: set ?? null, dryRun: !!dryRun, offerCache, log: rlog };

        if (!state.loggedIn || !state.browser?.isConnected()) await ensureSession();
        try {
            const result = await umico.changePrice(state.page, opts);
            state.processed++;
            return { ...result, ms: Date.now() - t0 };
        } catch (e) {
            // Saxlamadan SONRA xəta olubsa təkrar etmirik (qiymət iki dəfə azala bilər)
            if (e instanceof umico.AfterSaveError || e instanceof umico.RateLimitError) throw e;
            // Saxlamadan ƏVVƏL xəta: bəlkə sessiya bitib — yoxlayıb bir dəfə təkrar edirik
            rlog(`Xəta (${e.message}) — sessiya yoxlanılır və bir dəfə təkrar edilir`);
            state.loggedIn = false;
            await ensureSession();
            const result = await umico.changePrice(state.page, opts);
            state.processed++;
            return { ...result, ms: Date.now() - t0 };
        }
    });
}

// ---------- HTTP ----------

function send(res, status, body) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(body));
}

function readJson(req) {
    return new Promise((resolve, reject) => {
        let data = '';
        req.on('data', (c) => {
            data += c;
            if (data.length > 10000) reject(new Error('Sorğu çox böyükdür'));
        });
        req.on('end', () => {
            try { resolve(data ? JSON.parse(data) : {}); } catch { reject(new Error('JSON yanlışdır')); }
        });
        req.on('error', reject);
    });
}

const server = http.createServer(async (req, res) => {
    if (API_TOKEN && req.headers.authorization !== `Bearer ${API_TOKEN}`) {
        return send(res, 401, { success: false, error: 'Unauthorized' });
    }

    if (req.method === 'GET' && req.url === '/health') {
        return send(res, 200, {
            ok: state.loggedIn && !!state.browser?.isConnected(),
            loggedIn: state.loggedIn,
            browser: !!state.browser?.isConnected(),
            blockedUntil: state.blockedUntil > Date.now() ? new Date(state.blockedUntil).toISOString() : null,
            lastCheck: state.lastCheck,
            lastError: state.lastError,
            queued,
            processed: state.processed,
            cachedOffers: offerCache.size,
            startedAt: state.startedAt,
        });
    }

    if (req.method === 'POST' && req.url === '/price') {
        let body;
        try { body = await readJson(req); } catch (e) { return send(res, 400, { success: false, error: e.message }); }

        const sku = typeof body.sku === 'string' ? body.sku.trim() : '';
        const reduction = body.reduction != null ? Number(body.reduction) : undefined;
        const set = body.set != null ? Number(body.set) : undefined;
        if (!sku) return send(res, 400, { success: false, error: '"sku" tələb olunur' });
        if (reduction !== undefined && !(reduction > 0)) return send(res, 400, { success: false, error: '"reduction" müsbət rəqəm olmalıdır' });
        if (set !== undefined && !(set > 0)) return send(res, 400, { success: false, error: '"set" müsbət rəqəm olmalıdır' });
        if (reduction !== undefined && set !== undefined) return send(res, 400, { success: false, error: '"reduction" və "set" birlikdə verilə bilməz' });

        try {
            const result = await handlePrice({ sku, reduction, set, dryRun: body.dryRun });
            return send(res, 200, result);
        } catch (e) {
            const status = e instanceof umico.RateLimitError ? 503 : 500;
            log(`[${sku}] ❌ ${e.message}`);
            return send(res, status, {
                success: false,
                error: e.message,
                // true: saxlama düyməsi basılıb — qiymət dəyişmiş ola bilər, təkrar göndərməzdən əvvəl yoxlayın
                maybeChanged: e instanceof umico.AfterSaveError,
            });
        }
    }

    send(res, 404, { success: false, error: 'Not found' });
});

// ---------- Start / stop ----------

async function main() {
    umico.checkCredentials();
    await keepAlive();
    setInterval(keepAlive, KEEPALIVE_MS);
    server.listen(PORT, HOST, () => log(`Servis hazırdır: http://${HOST}:${PORT} (keep-alive: ${KEEPALIVE_MS / 60000} dəq)`));
}

async function shutdown(signal) {
    log(`${signal} alındı, bağlanır...`);
    server.close();
    if (state.context) await umico.saveSession(state.context);
    if (state.browser) await state.browser.close().catch(() => {});
    process.exit(0);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

main().catch((e) => {
    log(`Başlama xətası: ${e.message}`);
    process.exit(1);
});
