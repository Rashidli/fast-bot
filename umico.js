const fs = require('fs');
const path = require('path');

/**
 * Umico Business seller panel ilə işləmək üçün əsas funksiyalar.
 * fast-bot.js (CLI) və server.js (daimi servis) tərəfindən istifadə olunur.
 */

try { process.loadEnvFile(path.join(__dirname, '.env')); } catch { /* .env yoxdursa, mühit dəyişənləri istifadə olunur */ }

const CONFIG = {
    username: process.env.UMICO_USERNAME,
    password: process.env.UMICO_PASSWORD,
    baseUrl: 'https://business.umico.az',
    headless: process.env.HEADLESS !== 'false',
    authFile: path.join(__dirname, 'auth.json'),
    minPrice: parseFloat(process.env.MIN_PRICE || '0.01'),
};

// Saytın "Aydındır" tanıtım pəncərələri klikləri bloklayır — onları əvvəlcədən söndürürük
const ONBOARDING_FLAGS = [
    'showOverlay', 'showOverlayClosedDays', 'showSearchFirstOverlay', 'showSearchSecondOverlay',
    'showSalesAuthorizationOverlay', 'sku-view-overlay', 'showContentUpdateOverlay',
    'showQualityControlOverlay', 'showQualityControlOnboardingModal',
];

const SEL = {
    search: 'input[placeholder*="barkod"]',
    formSku: 'partner-products-view-sku-new',
    formDiscountPrice: 'discount-price-input-form',
    formPrice: 'price-input-form',
    saveButton: 'send-form-button',
};

class RateLimitError extends Error {}
/** Qiymət qaydası pozulur (minimum hədd, əsas qiymət) — məhsul ötürülür, təkrar cəhd edilmir. */
class ValidationError extends Error {}
class SkuMismatchError extends Error {}
/** Saxlama düyməsi basıldıqdan SONRA baş verən xəta — təkrar cəhd edilməməlidir. */
class AfterSaveError extends Error {}

function checkCredentials() {
    if (!CONFIG.username || !CONFIG.password) {
        throw new Error('UMICO_USERNAME və UMICO_PASSWORD .env faylında təyin edilməyib');
    }
}

async function newContext(browser) {
    const context = await browser.newContext({
        viewport: { width: 1440, height: 900 },
        ...(fs.existsSync(CONFIG.authFile) ? { storageState: CONFIG.authFile } : {}),
    });
    await context.addInitScript((flags) => {
        for (const k of flags) localStorage.setItem(k, 'false');
    }, ONBOARDING_FLAGS);
    return context;
}

async function saveSession(context) {
    await context.storageState({ path: CONFIG.authFile }).catch(() => {});
}

// ---------- Login / sessiya ----------

/** Məhsullar səhifəsini açır; sessiya etibarsızdırsa login olur. Qaytarır: true = yeni login edildi. */
async function ensureLoggedIn(page, context, log) {
    await page.goto(`${CONFIG.baseUrl}/account/products/my`);
    const state = await Promise.race([
        page.locator(SEL.search).first().waitFor({ timeout: 20000 }).then(() => 'in'),
        page.waitForURL(/sign-in/, { timeout: 20000 }).then(() => 'out'),
    ]).catch(() => 'unknown');

    if (state === 'in') return false;

    log('Login olunur...');
    await page.goto(`${CONFIG.baseUrl}/sign-in`);
    const userInput = page.locator('input[placeholder="İstifadəçi adı daxil edin"]');
    await userInput.waitFor();
    await userInput.fill(CONFIG.username);
    await page.locator('input[placeholder="Şifrəni daxil edin"]').fill(CONFIG.password);

    const isSignIn = r => r.url().includes('/auth/sign-in');
    const failed = page.waitForEvent('requestfailed', { predicate: isSignIn, timeout: 30000 }).then(() => 'failed');
    const responded = page.waitForResponse(isSignIn, { timeout: 30000 });
    await page.locator('button:has-text("Daxil ol")').last().click();
    const res = await Promise.race([responded, failed]).catch(() => null);

    if (res === 'failed' || res === null) {
        // Cloudflare 429 cavabında CORS header olmadığı üçün brauzer sorğunu "failed" kimi görür
        throw new RateLimitError('Login sorğusu cavabsız qaldı — çox güman ki, Cloudflare rate limit (~20 dəqiqə gözləyin, bu müddətdə yenidən cəhd etməyin)');
    }
    if (res.status() === 429) {
        throw new RateLimitError(`Cloudflare rate limit (429). Retry-After: ${res.headers()['retry-after'] || '?'} s`);
    }
    if (!res.ok()) {
        throw new Error(`Login uğursuz oldu: HTTP ${res.status()} ${(await res.text().catch(() => '')).slice(0, 200)}`);
    }
    await page.waitForFunction(() => !!localStorage.getItem('access_token'), null, { timeout: 15000 });
    await saveSession(context);
    log('✓ Login uğurlu, sessiya auth.json-a yazıldı');

    await page.goto(`${CONFIG.baseUrl}/account/products/my`);
    await page.locator(SEL.search).first().waitFor();
    return true;
}

// ---------- Məhsulun tapılması ----------

function matchingOffers(body, sku, merchantId) {
    const out = [];
    for (const p of body?.data || []) {
        const attrs = p.attributes || {};
        for (const o of attrs.product_offers || []) {
            if (String(o.sku).trim().toLowerCase() !== sku.trim().toLowerCase()) continue;
            if (o.deleted || o.merchant_uuid !== merchantId) continue;
            out.push({
                productId: p.id,
                offerId: o.id,
                name: attrs.name_az || '',
                retailPrice: round2(Number(o.retail_price)),
                oldPrice: o.old_price != null ? round2(Number(o.old_price)) : null,
            });
        }
    }
    return out;
}

async function searchOffer(page, sku) {
    const search = page.locator(SEL.search).first();
    if (!page.url().endsWith('/account/products/my') || !(await search.isVisible().catch(() => false))) {
        await page.goto(`${CONFIG.baseUrl}/account/products/my`);
        await search.waitFor();
    }
    const merchantId = await page.evaluate(() => localStorage.getItem('partner-ext-id'));
    if (!merchantId) throw new Error('Mağaza ID (partner-ext-id) tapılmadı');

    // Sayt sorğularını imzalayır, ona görə öz sorğumuzu göndərmirik — saytın axtarış cavabını oxuyuruq
    const respPromise = page.waitForResponse(async (r) => {
        if (!r.url().includes('/api/q') || r.status() !== 200) return false;
        const body = await r.json().catch(() => null);
        return matchingOffers(body, sku, merchantId).length > 0;
    }, { timeout: 20000 }).catch(() => null);

    await search.fill(sku);
    await page.keyboard.press('Enter');

    const resp = await respPromise;
    if (!resp) throw new Error(`SKU "${sku}" bu mağazada tapılmadı`);
    const offers = matchingOffers(await resp.json(), sku, merchantId);
    if (offers.length > 1) {
        throw new Error(`SKU "${sku}" üçün ${offers.length} təklif tapıldı — təhlükəsizlik üçün dayandırıldı`);
    }
    return offers[0];
}

/**
 * "Satışda" siyahısındakı bütün təklifləri (offer) toplayır — səhifə-səhifə, saytın öz cavablarından.
 * Qaytarır: [{ offerId, sku, name, retailPrice, oldPrice }]
 */
async function collectAllOffers(page, log = () => {}) {
    const pages = new Map();
    const onResponse = async (r) => {
        if (!r.url().includes('/api/q') || r.status() !== 200) return;
        const body = await r.json().catch(() => null);
        const meta = body?.meta;
        if (!meta?.page || !meta?.total_pages || !Array.isArray(body.data)) return;
        if (!body.data.every(p => Array.isArray(p.attributes?.product_offers))) return;
        pages.set(meta.page, body);
    };
    page.on('response', onResponse);
    try {
        await page.goto(`${CONFIG.baseUrl}/account/products/my`);
        await page.locator(SEL.search).first().waitFor();
        const merchantId = await page.evaluate(() => localStorage.getItem('partner-ext-id'));
        if (!merchantId) throw new Error('Mağaza ID (partner-ext-id) tapılmadı');

        const waitForPage = async (n) => {
            const until = Date.now() + 30000;
            while (!pages.has(n)) {
                if (Date.now() > until) throw new Error(`Siyahının ${n}-ci səhifəsi yüklənmədi`);
                await page.waitForTimeout(200);
            }
            return pages.get(n);
        };

        const first = await waitForPage(1);
        const totalPages = first.meta.total_pages;
        const totalEntries = first.meta.total_entries;
        log(`Siyahı: ${totalEntries} məhsul, ${totalPages} səhifə`);

        // Səhifələmə: "<" oxunun (rotate-180) konteynerinin son elementi ">" düyməsidir
        const nextBtn = page.locator('.iconify.i-ri\\:arrow-right-s-line.tw\\:rotate-180')
            .locator('xpath=../..').locator('xpath=./div[last()]');
        for (let n = 2; n <= totalPages; n++) {
            await nextBtn.click();
            await waitForPage(n);
            await page.waitForTimeout(300);
        }

        const byId = new Map();
        for (const body of pages.values()) {
            for (const p of body.data) {
                const attrs = p.attributes;
                for (const o of attrs.product_offers) {
                    if (o.merchant_uuid !== merchantId || o.deleted || o.active === false) continue;
                    byId.set(o.id, {
                        offerId: o.id,
                        sku: String(o.sku ?? '').trim(),
                        name: attrs.name_az || '',
                        retailPrice: round2(Number(o.retail_price)),
                        oldPrice: o.old_price != null ? round2(Number(o.old_price)) : null,
                    });
                }
            }
        }
        const offers = [...byId.values()];
        if (offers.length < totalEntries) {
            log(`⚠ Siyahıda ${totalEntries} məhsul göstərilir, ${offers.length} təklif toplandı`);
        }
        return offers;
    } finally {
        page.off('response', onResponse);
    }
}

// ---------- Qiymət forması ----------

/**
 * Qiymət formasını açır və formanın HƏQİQƏTƏN bu offer-in məlumatı ilə dolduğunu təsdiqləyir.
 *
 * Vacib: sayt formanı əvvəlcə əvvəlki açılmış məhsulun məlumatı ilə göstərir (~1.5 s), sonra
 * GET /product_offers?q[id_in]=<offerId> cavabı gəlir və sahələr yenilənir. Ona görə həmin
 * cavabı gözləyirik və sahələr cavabla üst-üstə düşənə qədər heç nə oxumuruq.
 */
async function openPriceForm(page, offerId, sku) {
    const id = String(offerId);
    const offerResp = page.waitForResponse(async (r) => {
        if (!r.url().includes('/api/q') || r.status() !== 200) return false;
        const body = await r.json().catch(() => null);
        return Array.isArray(body?.data) && body.data.some(d => d.type === 'product_offer' && String(d.id) === id);
    }, { timeout: 30000 });
    offerResp.catch(() => {}); // goto xəta versə, tutulmamış rejection olmasın

    await page.goto(`${CONFIG.baseUrl}/account/products/my/${offerId}`);
    const resp = await offerResp.catch(() => null);
    if (!resp) throw new Error(`Offer ${offerId} məlumatı yüklənmədi`);
    const attrs = (await resp.json()).data.find(d => String(d.id) === id).attributes;

    const apiSku = String(attrs.sku ?? '').trim();
    if (apiSku.toLowerCase() !== sku.trim().toLowerCase()) {
        throw new SkuMismatchError(`Offer ${offerId}-in SKU-su "${apiSku}", gözlənilən "${sku}"`);
    }
    const current = round2(Number(attrs.retail_price));
    const oldPrice = attrs.old_price != null ? round2(Number(attrs.old_price)) : null;
    if (Number.isNaN(current)) throw new Error('Serverdən gələn endirimli qiymət oxuna bilmədi');

    // Forma sahələri bu offer-in dəyərlərini göstərənə qədər gözlə (köhnə məhsulun dəyərləri yox)
    const ok = await page.waitForFunction(([skuId, priceId, wantSku, wantPrice]) => {
        const s = document.querySelector(`[data-testid="${skuId}"]`);
        const p = document.querySelector(`[data-testid="${priceId}"]`);
        if (!s || !p) return false;
        const price = Math.round(parseFloat(p.value.replace(',', '.')) * 100) / 100;
        return s.value.trim().toLowerCase() === wantSku && price === wantPrice;
    }, [SEL.formSku, SEL.formDiscountPrice, sku.trim().toLowerCase(), current], { timeout: 10000 })
        .then(() => true, () => false);

    if (!ok) {
        const formSku = await page.getByTestId(SEL.formSku).inputValue().catch(() => '?');
        const formPrice = await page.getByTestId(SEL.formDiscountPrice).inputValue().catch(() => '?');
        throw new SkuMismatchError(`Forma bu offer-in məlumatını göstərmir (forma: ${formSku} / ${formPrice}, server: ${apiSku} / ${current})`);
    }
    return { current, oldPrice };
}

async function savePrice(page, target) {
    const priceField = page.getByTestId(SEL.formDiscountPrice);
    const text = target.toFixed(2);
    await priceField.fill(text);
    const typed = (await priceField.inputValue()).replace(',', '.');
    if (round2(parseFloat(typed)) !== target) {
        throw new Error(`Sahəyə yazılan dəyər "${typed}", gözlənilən ${text} — saxlanılmadı`);
    }

    // Forma saxlananda sayt POST /api/op göndərir (daxilində: PUT /product_offers/<id>)
    const isSaveRequest = (r) => r.request().method() === 'POST' && r.url().includes('/api/op');
    const respPromise = page.waitForResponse(isSaveRequest, { timeout: 20000 }).catch(() => null);
    await page.getByTestId(SEL.saveButton).click();
    const resp = await respPromise;
    if (!resp) throw new AfterSaveError('Saxlama sorğusunun cavabı gəlmədi — qiymət dəyişmiş ola bilər, yoxlayın');
    if (!resp.ok()) {
        throw new AfterSaveError(`Saxlama uğursuz: HTTP ${resp.status()} ${(await resp.text().catch(() => '')).slice(0, 300)}`);
    }
    return resp.status();
}

// ---------- Tam əməliyyat ----------

/**
 * Bir SKU-nun endirimli qiymətini dəyişir.
 * offerCache (Map, istəyə bağlı): SKU → offerId; verilərsə axtarış addımı ötürülür.
 * fixedOfferId (istəyə bağlı): forma birbaşa bu offer ilə açılır, axtarış edilmir (toplu iş üçün).
 */
async function changePrice(page, { sku, reduction = 0.01, setPrice = null, dryRun = false, offerCache = null, fixedOfferId = null, log = () => {} }) {
    const key = sku.trim().toLowerCase();
    let offerId = fixedOfferId ?? offerCache?.get(key);
    let form = null;

    if (fixedOfferId) {
        form = await openPriceForm(page, fixedOfferId, sku);
    } else if (offerId) {
        try {
            form = await openPriceForm(page, offerId, sku);
        } catch (e) {
            log(`Yadda saxlanmış offer ${offerId} işləmədi (${e.message}) — yenidən axtarılır`);
            offerCache.delete(key);
            offerId = null;
        }
    }
    if (!offerId) {
        const offer = await searchOffer(page, sku);
        offerId = offer.offerId;
        offerCache?.set(key, offerId);
        log(`Tapıldı: "${offer.name}" (offer ${offerId})`);
        form = await openPriceForm(page, offerId, sku);
    }
    log(`Forma yoxlandı: Artikul=${sku}, endirimli qiymət=${form.current}, əsas qiymət=${form.oldPrice ?? '-'}`);

    const target = setPrice != null ? round2(setPrice) : round2(form.current - reduction);
    if (!(target >= CONFIG.minPrice)) {
        throw new ValidationError(`Yeni qiymət ${target} minimum həddən (${CONFIG.minPrice}) aşağıdır — dəyişilmədi`);
    }
    if (form.oldPrice != null && target >= form.oldPrice) {
        throw new ValidationError(`Yeni endirimli qiymət ${target} əsas qiymətdən (${form.oldPrice}) kiçik olmalıdır — dəyişilmədi`);
    }
    const base = { sku, offerId, oldPrice: form.current };
    if (target === form.current) {
        log('Qiymət artıq hədəf qiymətə bərabərdir, dəyişiklik lazım deyil');
        return { success: true, ...base, newPrice: target, changed: false };
    }
    log(`Hədəf: ${form.current} → ${target} AZN${dryRun ? ' (dry-run — saxlanılmır)' : ''}`);
    if (dryRun) return { success: true, ...base, newPrice: target, dryRun: true };

    const status = await savePrice(page, target);
    log(`Saxlandı (HTTP ${status})`);

    let after;
    try {
        after = await openPriceForm(page, offerId, sku);
    } catch (e) {
        throw new AfterSaveError(`Saxlandı, amma yoxlama alınmadı: ${e.message}`);
    }
    if (after.current !== target) {
        throw new AfterSaveError(`Saxlanıldıqdan sonra formadakı qiymət ${after.current}, gözlənilən ${target}`);
    }
    log(`✅ Təsdiqləndi: ${sku} endirimli qiyməti indi ${after.current} AZN`);
    return { success: true, ...base, newPrice: after.current, changed: true };
}

function round2(n) {
    return Math.round(n * 100) / 100;
}

module.exports = {
    CONFIG, RateLimitError, ValidationError, SkuMismatchError, AfterSaveError,
    checkCredentials, newContext, saveSession, ensureLoggedIn, changePrice, collectAllOffers, round2,
};
