const { chromium } = require('playwright');
const umico = require('./umico');

/**
 * Bir dəfəlik CLI (brauzeri açır, qiyməti dəyişir, bağlayır).
 * Daimi işləyən, daha sürətli variant üçün: server.js
 *
 *   node fast-bot.js <SKU> [azalma]        # endirimli qiyməti azalt (default 0.01)
 *   node fast-bot.js <SKU> --set=5.19      # endirimli qiyməti dəqiq dəyərə qoy
 *   node fast-bot.js <SKU> --dry-run       # yalnız yoxla, heç nə saxlama
 */

async function run(sku, { reduction = 0.01, setPrice = null, dryRun = false } = {}) {
    const t0 = Date.now();
    const log = (msg) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${msg}`);
    umico.checkCredentials();

    const browser = await chromium.launch({ headless: umico.CONFIG.headless });
    const context = await umico.newContext(browser);
    const page = await context.newPage();
    page.setDefaultTimeout(20000);
    try {
        const loggedIn = await umico.ensureLoggedIn(page, context, log);
        if (!loggedIn) log('Saxlanılmış sessiya etibarlıdır');
        return await umico.changePrice(page, { sku, reduction, setPrice, dryRun, log });
    } finally {
        // Yenilənmiş tokenləri saxla ki, növbəti işə salınmada login lazım olmasın
        await umico.saveSession(context);
        await browser.close();
    }
}

if (require.main === module) {
    const args = process.argv.slice(2);
    const flags = Object.fromEntries(args.filter(a => a.startsWith('--')).map(a => {
        const [k, v] = a.slice(2).split('=');
        return [k, v ?? true];
    }));
    const [sku, reductionArg] = args.filter(a => !a.startsWith('--'));

    if (!sku) {
        console.log('İstifadə: node fast-bot.js <SKU> [azalma] [--dry-run] [--set=QİYMƏT]');
        process.exit(1);
    }
    const reduction = reductionArg !== undefined ? parseFloat(reductionArg) : 0.01;
    const setPrice = flags.set !== undefined ? parseFloat(flags.set) : null;
    if (Number.isNaN(reduction) || reduction <= 0 || (setPrice !== null && Number.isNaN(setPrice))) {
        console.error('Yanlış rəqəm');
        process.exit(1);
    }

    run(sku, { reduction, setPrice, dryRun: !!flags['dry-run'] })
        .then(r => console.log(JSON.stringify(r)))
        .catch(e => {
            console.error(`❌ ${e.message}`);
            process.exit(e instanceof umico.RateLimitError ? 2 : 1);
        });
}

module.exports = { run };
