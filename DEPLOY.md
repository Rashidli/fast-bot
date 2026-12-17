# Deploy qeydləri

Bu sənəd `umico-price-bot`-u Linux serverdə (Ubuntu/Debian) daimi servis kimi işə salmaq üçündür.

## Tələblər

- **Node.js 20.12+** (`process.loadEnvFile` üçün). Yoxla: `node -v`
- Chromium üçün sistem kitabxanaları (aşağıdakı `--with-deps` əmri quraşdırır)
- ~500 MB RAM (açıq Chromium)

## 1. Quraşdırma

```bash
git clone <repo-url> umico-price-bot
cd umico-price-bot
npm ci                                   # package-lock.json yoxdursa: npm install
npx playwright install --with-deps chromium
```

## 2. Konfiqurasiya

```bash
cp .env.example .env
chmod 600 .env
nano .env
```

| Dəyişən | Məcburi | Default | İzah |
|---|---|---|---|
| `UMICO_USERNAME` | bəli | — | Seller panel istifadəçi adı |
| `UMICO_PASSWORD` | bəli | — | Şifrə |
| `PORT` | yox | `3000` | Servisin portu |
| `HOST` | yox | `127.0.0.1` | Yalnız lokal. Başqa maşından çağırılacaqsa `0.0.0.0` + `API_TOKEN` |
| `API_TOKEN` | yox* | — | Təyin edilibsə, hər sorğuda `Authorization: Bearer <token>` tələb olunur. *`HOST=0.0.0.0` olarsa məcburidir |
| `KEEPALIVE_MINUTES` | yox | `10` | Sessiyanın yoxlanılma intervalı |
| `MIN_PRICE` | yox | `0.01` | Bu qiymətdən aşağı heç vaxt düşmür |
| `HEADLESS` | yox | `true` | Serverdə `true` saxlayın |

`.env` və `auth.json` git-ə düşmür. `auth.json` serverdə ilk login zamanı avtomatik yaranır.
Lokal `auth.json`-u serverə köçürməyə ehtiyac yoxdur.

## 3. İlk yoxlama (heç nə dəyişmir)

```bash
node fast-bot.js <SKU> --dry-run
```

Gözlənilən: `Login olunur... ✓ Login uğurlu` → `Tapıldı` → `Hədəf: X → Y (dry-run — saxlanılmır)`.
Çıxış kodu `2` olarsa, Cloudflare rate limit-dir (aşağıya bax). **20+ dəqiqə gözləyin**, təkrar cəhd etməyin.

## 4. Servis kimi işə salma

### Variant A: systemd (tövsiyə olunur)

`/etc/systemd/system/umico-price-bot.service`:

```ini
[Unit]
Description=Umico price bot
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=deploy
WorkingDirectory=/home/deploy/umico-price-bot
ExecStart=/usr/bin/node server.js
Restart=always
RestartSec=30
Environment=NODE_ENV=production

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now umico-price-bot
sudo journalctl -u umico-price-bot -f       # loglar
```

`User` və `WorkingDirectory`-ni öz serverinizə uyğun dəyişin. Playwright brauzeri həmin
istifadəçi üçün quraşdırılmalıdır (`npx playwright install chromium` həmin istifadəçi ilə).

`RestartSec=30`: servis tez-tez çöküb yenidən başlasa, hər başlanğıcda login cəhdi rate limit-ə
səbəb ola bilər. Bu dəyəri kiçiltməyin.

### Variant B: pm2

```bash
npm i -g pm2
pm2 start server.js --name umico-price-bot --restart-delay 30000
pm2 save && pm2 startup
pm2 logs umico-price-bot
```

## 5. API

### Qiyməti dəyiş

```bash
# 0.01 AZN azalt (default)
curl -X POST http://127.0.0.1:3000/price -H 'Content-Type: application/json' \
     -d '{"sku":"NF2043"}'

# 0.05 AZN azalt
curl -X POST http://127.0.0.1:3000/price -H 'Content-Type: application/json' \
     -d '{"sku":"NF2043","reduction":0.05}'

# Dəqiq qiymət qoy
curl -X POST http://127.0.0.1:3000/price -H 'Content-Type: application/json' \
     -d '{"sku":"NF2043","set":5.19}'

# Yalnız yoxla
curl -X POST http://127.0.0.1:3000/price -H 'Content-Type: application/json' \
     -d '{"sku":"NF2043","dryRun":true}'
```

`API_TOKEN` təyin edilibsə, əlavə edin: `-H 'Authorization: Bearer <API_TOKEN>'`.

Uğurlu cavab (HTTP 200):
```json
{"success":true,"sku":"NF2043","offerId":5732796,"oldPrice":5.19,"newPrice":5.18,"changed":true,"ms":1747}
```

Xəta cavabı:
```json
{"success":false,"error":"...","maybeChanged":false}
```

| HTTP | Mənası |
|---|---|
| 200 | Uğurlu, yeni qiymət serverdə təsdiqlənib |
| 400 | Sorğu yanlışdır (sku yoxdur, mənfi rəqəm və s.) |
| 401 | `API_TOKEN` yanlışdır |
| 500 | Xəta. `maybeChanged: false` — heç nə dəyişməyib, təkrar göndərmək olar |
| 500 + `maybeChanged: true` | Saxla düyməsi basılıb, amma təsdiq alınmayıb. **Təkrar göndərməyin**, əvvəlcə `dryRun` ilə hazırkı qiyməti yoxlayın (əks halda qiymət iki dəfə azala bilər) |
| 503 | Cloudflare rate limit — login mümkün deyil, `/health`-də `blockedUntil`-ə baxın |

Sorğular növbə ilə icra olunur (eyni anda bir). Paralel göndərmək olar, amma ardıcıl işlənəcək.

### Vəziyyət

```bash
curl http://127.0.0.1:3000/health
```
```json
{"ok":true,"loggedIn":true,"browser":true,"blockedUntil":null,"lastCheck":"...","lastError":null,
 "queued":0,"processed":12,"cachedOffers":3,"startedAt":"..."}
```

Monitorinq üçün `ok: false` olanda xəbərdarlıq qurun.

## 6. Sürət

| Hal | Vaxt |
|---|---|
| Servis, SKU ilk dəfə (axtarış daxil) | ~2.5 s |
| Servis, eyni SKU təkrar (offer ID keşdə) | ~1.7 s (yoxlama daxil), dry-run ~0.7 s |
| `fast-bot.js` CLI (brauzer hər dəfə açılır) | ~5–8 s |
| Login lazım olarsa | +10–15 s |

## 7. Sessiya və rate limit — vacib

- Cloudflare `bbu.umico.az/api/v1/auth/sign-in` üçün qısa müddətdə bir neçə login cəhdini
  **~20 dəqiqəlik** bloklayır (Error 1015, IP üzrə). Blok vaxtı edilən hər cəhd onu uzada bilər.
- Buna görə servis **vaxtaşırı login olmur**: hər `KEEPALIVE_MINUTES` dəqiqədən bir səhifəni
  yeniləyir, sayt access token-i refresh token ilə özü yeniləyir. Login yalnız sessiya həqiqətən
  bitəndə edilir. Rate limit alınarsa servis 21 dəqiqə login cəhd etmir.
- **Servis və `fast-bot.js` CLI-ni eyni anda eyni `auth.json` ilə işlətməyin** — biri tokeni
  yeniləyəndə digərinin sessiyası etibarsız ola bilər. Servis işləyirkən qiyməti API ilə dəyişin.
- Sessiyanı sıfırlamaq lazım olsa: servisi dayandırın, `auth.json`-u silin, servisi başladın (1 login).

## 8. Təhlükəsizlik

- Servis default olaraq yalnız `127.0.0.1`-də qulaq asır. İnternetə açmayın; başqa maşından
  lazımdırsa `API_TOKEN` + firewall (yalnız lazımi IP) və ya reverse proxy + HTTPS istifadə edin.
- `.env` və `auth.json` (giriş tokenləri var) `chmod 600` olsun.
- Şifrə bir müddət kodun içində açıq yazılmışdı — deploydan əvvəl dəyişdirilməsi tövsiyə olunur.

## 9. Yeniləmə

```bash
cd umico-price-bot
git pull
npm ci
sudo systemctl restart umico-price-bot     # və ya: pm2 restart umico-price-bot
```

Restart sessiyanı itirmir (`auth.json` saxlanılır), login təkrarlanmır.

## 10. Problemlər

| Simptom | Səbəb / həll |
|---|---|
| `Login sorğusu cavabsız qaldı` / HTTP 503 | Cloudflare rate limit. 20+ dəq gözləyin, servisi təkrar-təkrar restart etməyin |
| `SKU "..." bu mağazada tapılmadı` | SKU səhvdir və ya məhsul aktiv deyil (Satışda bölməsində yoxdur) |
| `Açılan formadakı Artikul ... uyğun gəlmir` | Keşdəki offer köhnəlib — servis avtomatik yenidən axtarır |
| `Yeni endirimli qiymət ... əsas qiymətdən kiçik olmalıdır` | Endirimli qiymət əsas qiymətə çatıb; əsas qiyməti paneldə dəyişin |
| Sayt dizaynı dəyişib, sahələr tapılmır | Selektorlar `umico.js`-də `SEL` obyektindədir (data-testid-lər) |
| `Executable doesn't exist` | `npx playwright install --with-deps chromium` servis istifadəçisi ilə |
