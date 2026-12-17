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

// ---------- Qiymət forması ----------

async function openPriceForm(page, offerId, sku) {
    await page.goto(`${CONFIG.baseUrl}/account/products/my/${offerId}`);
    const priceField = page.getByTestId(SEL.formDiscountPrice);
    await priceField.waitFor();
    // Forma məlumatı asinxron yüklənir — dəyərlər dolana qədər gözlə
    await page.waitForFunction(([a, b]) => {
        const s = document.querySelector(`[data-testid="${a}"]`);
        const p = document.querySelector(`[data-testid="${b}"]`);
        return s && p && s.value && p.value;
    }, [SEL.formSku, SEL.formDiscountPrice]);

    const formSku = (await page.getByTestId(SEL.formSku).inputValue()).trim();
    if (formSku.toLowerCase() !== sku.trim().toLowerCase()) {
        throw new SkuMismatchError(`Açılan formadakı Artikul "${formSku}" axtarılan SKU "${sku}" ilə uyğun gəlmir`);
    }
    const num = async (id) => round2(parseFloat((await page.getByTestId(id).inputValue()).replace(',', '.')));
    const current = await num(SEL.formDiscountPrice);
    const oldPrice = await num(SEL.formPrice);
    if (Number.isNaN(current)) throw new Error('Formadakı endirimli qiymət oxuna bilmədi');
    return { current, oldPrice: Number.isNaN(oldPrice) ? null : oldPrice };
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
 */
async function changePrice(page, { sku, reduction = 0.01, setPrice = null, dryRun = false, offerCache = null, log = () => {} }) {
    const key = sku.trim().toLowerCase();
    let offerId = offerCache?.get(key);
    let form = null;

    if (offerId) {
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
        throw new Error(`Yeni qiymət ${target} minimum həddən (${CONFIG.minPrice}) aşağıdır — dəyişilmədi`);
    }
    if (form.oldPrice != null && target >= form.oldPrice) {
        throw new Error(`Yeni endirimli qiymət ${target} əsas qiymətdən (${form.oldPrice}) kiçik olmalıdır — dəyişilmədi`);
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
    CONFIG, RateLimitError, SkuMismatchError, AfterSaveError,
    checkCredentials, newContext, saveSession, ensureLoggedIn, changePrice, round2,
};
