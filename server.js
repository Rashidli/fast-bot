const fs = require('fs');
const path = require('path');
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

async function handlePrice({ sku, reduction, set, dryRun, fixedOfferId = null }) {
    return enqueue(async () => {
        const t0 = Date.now();
        const rlog = (msg) => log(`[${sku}] [${((Date.now() - t0) / 1000).toFixed(1)}s] ${msg}`);
        const opts = { sku, reduction: reduction ?? 0.01, setPrice: set ?? null, dryRun: !!dryRun, offerCache, fixedOfferId, log: rlog };

        if (!state.loggedIn || !state.browser?.isConnected()) await ensureSession();
        try {
            const result = await umico.changePrice(state.page, opts);
            state.processed++;
            return { ...result, ms: Date.now() - t0 };
        } catch (e) {
            // Saxlamadan SONRA xəta olubsa təkrar etmirik (qiymət iki dəfə azala bilər)
            if (e instanceof umico.AfterSaveError || e instanceof umico.RateLimitError) throw e;
            // Qiymət qaydası / səhv məhsul: təkrar cəhd mənasızdır
            if (e instanceof umico.ValidationError || e instanceof umico.SkuMismatchError) throw e;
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

// ---------- Gündəlik toplu endirim ----------
//
// Cron gündə bir dəfə POST /batch çağırır. Servis "Satışda" siyahısındakı bütün təklifləri toplayır
// və hər BATCH_INTERVAL_SECONDS saniyədən bir BİR məhsulun endirimli qiymətini BATCH_REDUCTION azaldır.
// Vəziyyət batch-state.json-da saxlanılır: servis yenidən başlasa qaldığı yerdən davam edir,
// eyni gün ikinci çağırış heç bir məhsulu ikinci dəfə azaltmır.

const BATCH_FILE = path.join(__dirname, 'batch-state.json');
// Default 20 s = dəqiqədə 3 məhsul (554 məhsul ≈ 3 saat)
const BATCH_INTERVAL_MS = Math.max(5, parseFloat(process.env.BATCH_INTERVAL_SECONDS || '20')) * 1000;
const BATCH_REDUCTION = parseFloat(process.env.BATCH_REDUCTION || '0.01');

let batch = loadBatch();
let batchTimer = null;

function today() {
    return new Date().toLocaleDateString('sv-SE'); // serverin yerli vaxtı ilə YYYY-MM-DD
}

function loadBatch() {
    try { return JSON.parse(fs.readFileSync(BATCH_FILE, 'utf8')); } catch { return null; }
}

function saveBatch() {
    fs.writeFileSync(`${BATCH_FILE}.tmp`, JSON.stringify(batch, null, 1));
    fs.renameSync(`${BATCH_FILE}.tmp`, BATCH_FILE);
}

function batchSummary() {
    if (!batch) return { batch: null };
    const counts = {};
    for (const i of batch.items || []) counts[i.status] = (counts[i.status] || 0) + 1;
    const pending = (counts.pending || 0) + (counts.processing || 0);
    return {
        date: batch.date,
        status: batch.status,
        dryRun: batch.dryRun,
        test: batch.test,
        reduction: batch.reduction,
        intervalSeconds: batch.intervalMs / 1000,
        total: batch.items?.length ?? null,
        counts,
        startedAt: batch.startedAt,
        finishedAt: batch.finishedAt || null,
        estimatedFinish: batch.status === 'running' && pending
            ? new Date(Date.now() + pending * batch.intervalMs).toISOString() : null,
        error: batch.error || null,
        problems: (batch.items || []).filter(i => ['failed', 'skipped', 'unknown'].includes(i.status))
            .slice(-20).map(({ sku, offerId, status, error }) => ({ sku, offerId, status, error })),
    };
}

/**
 * Bu gün real olaraq azaldılmış (və ya azaldılmış ola bilən) offer ID-ləri.
 * Hər yeni işə ötürülür ki, heç bir məhsul eyni gün iki dəfə azaldılmasın
 * (arada dry-run, dayandırma və ya restart olsa belə).
 */
function reducedToday() {
    const ids = new Set(batch?.reduced?.date === today() ? batch.reduced.ids : []);
    if (batch && batch.date === today() && !batch.dryRun) {
        for (const i of batch.items || []) {
            if (['done', 'unknown', 'processing'].includes(i.status)) ids.add(i.offerId);
        }
    }
    return ids;
}

function realFinishedToday() {
    return batch?.realFinishedDate === today()
        || (batch?.date === today() && !batch.dryRun && !batch.test && batch.status === 'finished');
}

/** Cron-un təkrar çağırışından və paralel işdən qoruyur. Qaytarır: null (başlamaq olar) və ya səbəb. */
function batchBlockReason({ dryRun, test }) {
    if (!batch) return null;
    if (['collecting', 'running'].includes(batch.status) && batch.date === today()) {
        return 'Bugünkü toplu iş artıq gedir';
    }
    if (!dryRun && !test && realFinishedToday()) return 'Bugünkü toplu endirim artıq tamamlanıb';
    return null;
}

function startBatch({ dryRun = false, limit = null, intervalSeconds = null }) {
    const reduced = reducedToday();
    const realFinishedDate = realFinishedToday() ? today() : null;
    if (batch && ['collecting', 'running'].includes(batch.status)) {
        log(`Köhnə toplu iş (${batch.date}) dayandırılır, yenisi başlayır`);
        batch.status = 'superseded';
        batch.finishedAt = new Date().toISOString();
        saveBatch();
    }
    clearTimeout(batchTimer);
    batch = {
        reduced: { date: today(), ids: [...reduced] },
        realFinishedDate,
        date: today(),
        status: 'collecting',
        dryRun,
        test: limit != null || intervalSeconds != null,
        limit,
        reduction: BATCH_REDUCTION,
        intervalMs: intervalSeconds != null ? Math.max(5, intervalSeconds) * 1000 : BATCH_INTERVAL_MS,
        startedAt: new Date().toISOString(),
        items: [],
    };
    saveBatch();
    collectAndRun();
}

async function collectAndRun() {
    const my = batch;
    try {
        log(`Toplu iş: məhsul siyahısı toplanır${my.dryRun ? ' (dry-run)' : ''}...`);
        const offers = await enqueue(async () => {
            if (!state.loggedIn || !state.browser?.isConnected()) await ensureSession();
            return umico.collectAllOffers(state.page, log);
        });
        if (batch !== my) return; // bu arada başqa iş başladılıb
        const already = new Set(my.reduced.date === today() ? my.reduced.ids : []);
        const fresh = my.dryRun ? offers : offers.filter(o => !already.has(o.offerId));
        if (fresh.length < offers.length) {
            log(`Toplu iş: ${offers.length - fresh.length} məhsul bu gün artıq azaldılıb — ötürülür`);
        }
        let items = fresh.map(o => ({
            offerId: o.offerId,
            sku: o.sku,
            name: o.name,
            status: o.sku ? 'pending' : 'skipped',
            error: o.sku ? undefined : 'SKU boşdur — formada yoxlamaq mümkün deyil',
        }));
        if (my.limit != null) items = items.slice(0, my.limit);
        my.items = items;
        my.status = 'running';
        saveBatch();
        const n = items.filter(i => i.status === 'pending').length;
        log(`Toplu iş başladı: ${n} məhsul, hər ${my.intervalMs / 1000} s-dən bir (~${Math.ceil(n * my.intervalMs / 60000)} dəq)`);
        scheduleBatchTick(0);
    } catch (e) {
        if (batch !== my) return;
        my.status = 'failed';
        my.error = `Siyahı toplanmadı: ${e.message}`;
        my.finishedAt = new Date().toISOString();
        saveBatch();
        log(`❌ Toplu iş: ${my.error}`);
    }
}

function scheduleBatchTick(delayMs) {
    clearTimeout(batchTimer);
    batchTimer = setTimeout(batchTick, delayMs);
}

async function batchTick() {
    const my = batch;
    if (!my || my.status !== 'running') return;

    const item = my.items.find(i => i.status === 'pending');
    if (!item) {
        my.status = 'finished';
        my.finishedAt = new Date().toISOString();
        if (!my.dryRun && !my.test) my.realFinishedDate = my.date;
        saveBatch();
        log(`Toplu iş bitdi: ${JSON.stringify(batchSummary().counts)}`);
        return;
    }
    if (Date.now() < state.blockedUntil) {
        log('Toplu iş: rate limit — blok bitənə qədər gözlənilir');
        return scheduleBatchTick(state.blockedUntil - Date.now() + 5000);
    }

    const t0 = Date.now();
    // Saxlamadan əvvəl "processing" yazılır: servis bu an çöksə, bu məhsul təkrar azaldılmayacaq
    item.status = 'processing';
    item.at = new Date().toISOString();
    saveBatch();
    try {
        const r = await handlePrice({ sku: item.sku, reduction: my.reduction, dryRun: my.dryRun, fixedOfferId: item.offerId });
        item.status = 'done';
        item.oldPrice = r.oldPrice;
        item.newPrice = r.newPrice;
    } catch (e) {
        item.error = e.message;
        if (e instanceof umico.RateLimitError) {
            item.status = 'pending'; // heç nə dəyişməyib — sonra yenidən
        } else if (e instanceof umico.ValidationError || e instanceof umico.SkuMismatchError) {
            item.status = 'skipped';
        } else if (e instanceof umico.AfterSaveError) {
            item.status = 'unknown'; // saxla basılıb, təsdiq alınmayıb — təkrar edilmir
        } else {
            item.status = 'failed'; // saxlamadan əvvəl xəta — qiymət dəyişməyib
        }
        log(`[${item.sku}] toplu iş: ${item.status} — ${e.message}`);
    }
    if (batch !== my) return;
    if (!my.dryRun && ['done', 'unknown'].includes(item.status) && my.reduced.date === my.date) {
        my.reduced.ids.push(item.offerId);
    }
    saveBatch();
    scheduleBatchTick(Math.max(0, my.intervalMs - (Date.now() - t0)));
}

/** Servis başlayanda yarımçıq qalmış bugünkü işi davam etdirir. */
function resumeBatch() {
    if (!batch) return;
    if (batch.date !== today() && ['collecting', 'running'].includes(batch.status)) {
        log(`Köhnə (${batch.date}) yarımçıq toplu iş davam etdirilmir`);
        batch.status = 'abandoned';
        saveBatch();
        return;
    }
    if (batch.status === 'collecting') {
        log('Yarımçıq qalmış toplu iş: siyahı yenidən toplanır');
        collectAndRun();
    } else if (batch.status === 'running') {
        for (const i of batch.items) {
            if (i.status === 'processing') {
                i.status = 'unknown';
                i.error = 'Servis emal zamanı dayandı — qiymət dəyişmiş ola bilər, təkrar edilmir';
            }
        }
        saveBatch();
        log(`Yarımçıq qalmış toplu iş davam edir: ${batch.items.filter(i => i.status === 'pending').length} məhsul qalıb`);
        scheduleBatchTick(5000);
    }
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

    if (req.method === 'GET' && req.url === '/batch') {
        return send(res, 200, batchSummary());
    }

    if (req.method === 'POST' && req.url === '/batch') {
        let body;
        try { body = await readJson(req); } catch (e) { return send(res, 400, { success: false, error: e.message }); }
        const limit = body.limit != null ? parseInt(body.limit, 10) : null;
        const intervalSeconds = body.intervalSeconds != null ? Number(body.intervalSeconds) : null;
        if (limit != null && !(limit > 0)) return send(res, 400, { success: false, error: '"limit" müsbət tam ədəd olmalıdır' });
        if (intervalSeconds != null && !(intervalSeconds >= 5)) return send(res, 400, { success: false, error: '"intervalSeconds" ən azı 5 olmalıdır' });

        const opts = { dryRun: !!body.dryRun, test: limit != null || intervalSeconds != null };
        const reason = batchBlockReason(opts);
        if (reason) return send(res, 409, { success: false, error: reason, ...batchSummary() });
        startBatch({ dryRun: opts.dryRun, limit, intervalSeconds });
        return send(res, 202, { success: true, message: 'Toplu iş başladı', ...batchSummary() });
    }

    if (req.method === 'POST' && req.url === '/batch/stop') {
        if (!batch || !['collecting', 'running'].includes(batch.status)) {
            return send(res, 409, { success: false, error: 'İşləyən toplu iş yoxdur' });
        }
        clearTimeout(batchTimer);
        batch.status = 'stopped';
        batch.finishedAt = new Date().toISOString();
        saveBatch();
        log('Toplu iş əl ilə dayandırıldı');
        return send(res, 200, { success: true, ...batchSummary() });
    }

    send(res, 404, { success: false, error: 'Not found' });
});

// ---------- Start / stop ----------

async function main() {
    umico.checkCredentials();
    await keepAlive();
    setInterval(keepAlive, KEEPALIVE_MS);
    resumeBatch();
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
