# Umico Business Price Bot

Umico Business seller panelində məhsulun **endirimli qiymətini** avtomatik dəyişən bot.
İki rejimdə işləyir:

- **`server.js`** — daimi servis: brauzer açıq qalır, sessiya canlı saxlanılır, qiymət HTTP sorğusu ilə ~1.7 s-də dəyişir.
- **`fast-bot.js`** — bir dəfəlik CLI: brauzeri açır, qiyməti dəyişir, bağlayır (~5–8 s).

Serverə deploy üçün: **[DEPLOY.md](DEPLOY.md)**

## Qurulum

```bash
npm install
npx playwright install chromium
cp .env.example .env   # sonra .env-də istifadəçi adı və şifrəni yazın
```

## Servis

```bash
npm start
curl -X POST http://127.0.0.1:3000/price -H 'Content-Type: application/json' -d '{"sku":"NF2043","reduction":0.01}'
curl http://127.0.0.1:3000/health
```

API-nin tam təsviri: [DEPLOY.md](DEPLOY.md#5-api).

### Gündəlik toplu endirim

Cron gündə bir dəfə `POST /batch` çağırır; servis bütün "Satışda" məhsulların endirimli qiymətini
**dəqiqədə 3 məhsul** (hər 20 s-dən bir) olmaqla 0.01 AZN azaldır (554 məhsul ≈ 3 saat). Eyni gün heç bir məhsul iki dəfə
azaldılmır, servis restart olsa iş qaldığı yerdən davam edir. Ətraflı: [DEPLOY.md](DEPLOY.md#gündəlik-toplu-endirim-bütün-məhsullar).

## CLI

```bash
node fast-bot.js NF2043              # endirimli qiyməti 0.01 AZN azalt
node fast-bot.js NF2043 0.05         # 0.05 AZN azalt
node fast-bot.js NF2043 --set=5.19   # dəqiq qiymət qoy
node fast-bot.js NF2043 --dry-run    # yalnız yoxla, heç nə saxlama
```

Çıxış kodları: `0` uğurlu, `1` xəta, `2` Cloudflare rate limit.
Servis işləyirkən CLI-ni istifadə etməyin (eyni sessiyanı paylaşırlar).

## Fayllar

| Fayl | |
|---|---|
| `umico.js` | Əsas məntiq: login/sessiya, məhsulun tapılması, forma, saxlama, yoxlama |
| `server.js` | Daimi HTTP servis (keep-alive, növbə, offer ID keşi, gündəlik toplu iş) |
| `batch-state.json` | Toplu işin vəziyyəti (avtomatik yaranır, git-ə düşmür) |
| `fast-bot.js` | CLI |
| `auth.json` | Saxlanılmış sessiya (avtomatik yaranır, git-ə düşmür) |

## Mexanizm

1. Saxlanılmış sessiya (`auth.json`) yoxlanılır; etibarsızdırsa login olunur.
2. Məhsullar səhifəsində SKU axtarılır; saytın öz axtarış cavabından SKU + mağaza ID ilə
   **tam uyğun** təklif (offer) tapılır. Birdən çox uyğunluq olarsa bot dayanır.
3. Qiymət forması birbaşa açılır: `/account/products/my/<offerId>`.
4. Formadakı "Artikul" SKU ilə yoxlanılır, `discount-price-input-form` sahəsi doldurulur,
   "Yadda saxla" basılır və `POST /api/op` cavabı yoxlanılır.
5. Forma yenidən açılır və serverdəki qiymətin hədəfə bərabər olduğu təsdiqlənir.

Qorumalar: minimum qiymət (`MIN_PRICE`), endirimli qiymət əsas qiymətdən kiçik olmalıdır,
səhv məhsul / səhv sahə halında heç nə saxlanılmır, saxlamadan sonrakı xəta heç vaxt avtomatik təkrarlanmır.

## Rate limit

Cloudflare login endpoint-i üçün qısa müddətdə çox cəhdi ~20 dəqiqəlik bloklayır (Error 1015).
Bot buna görə sessiyanı saxlayır və yalnız lazım olanda login olur. Ətraflı: [DEPLOY.md](DEPLOY.md#7-sessiya-və-rate-limit--vacib).
