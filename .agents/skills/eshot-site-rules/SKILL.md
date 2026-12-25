---
name: eshot-site-rules
description: Use when editing, auditing, or deploying the İzmir ESHOT live transit app (eshot/, eshot-takip.html), Cloudflare Worker proxy (workers/eshot-proxy/), or Quarto build/validation scripts in berkeediz.github.io
---

# ESHOT Site & Canlı Takip Kuralları

## Quarto Derleme, Rota ve Veri Bütünlüğü
- Kanonik uygulama rotası `/eshot/` (`eshot/index.html`) adresidir; `_quarto.yml` menü bağlantısı `eshot/` olmalı ve `post-render: scripts/ensure_eshot_sitemap.py` ile `sitemap.xml` içinde `https://berkeediz.github.io/eshot/` kaydı korunmalıdır.
- Kök `eshot-takip.html` ve `eshot/redirect.js`, tüm sorgu parametrelerini (`?hat=&yon=&durak=`) ve hash değerini koruyarak `./eshot/` rotasına yönlendirmelidir.
- `_quarto.yml` `project.resources` altında `eshot/**` ve `eshot-takip.html` tanımlı kalmalıdır; `eshot/data/routes/<no>.json` altındaki **439 hat JSON dosyası**, `stop_coords.json` (11.894 durak) ve gerçek XML vektör `eshot/icon.svg` eksiksiz olmalıdır.
- İlk açılışta yalnızca `routes_index.json` yüklenir; `stops.json`, `stop_routes.json` ve `stop_coords.json` ilk ihtiyaç anında (lazy) yüklenir ve `eshot/sw.js` `SHELL_ASSETS` listesi yerel kabuk dosyalarıyla senkron tutulur.

## Harita, Ardışık Polling ve ETA Motoru
- `setInterval` ile polling YASAKTIR: `p0-core.js` (`createPollingCoordinator`) üzerinden tekil görünüm sayacı (`viewSeq`), birleşik `AbortController`, `8 sn` istemci zaman aşımı ve önceki yanıt bittikten sonra planlanan ardışık `setTimeout` kullanılmalıdır.
- Hat veya yön değişiminde `busMemory`, `trafficCache`, `etaTracker` ve `latestActiveBuses` temizlenmelidir; mevcut otobüs marker'ları `setIcon()` yerine `updateBusMarkerInPlace()` ile, durak şeması ise yerinde DOM diff/patch ile güncellenmelidir.
- `eshot/eta-engine.js` içinde ham seyir hızı (`runningKmh`) ile duraklama süresi (`computeWeightedDwell`) ayrı tutulur (çift duraklama sayımı yasak); `consistentEta()` kısıtı yalnızca aynı `snapshotId` içindeki duraklar arasında uygulanır.
- `projectOntoShape()` geçmiş `prevDistM` ve hareket yönü sürekliliğini korumalı; tarife hesapları `Europe/Istanbul` saat dilimini, `04:00` servis günü kırılımını ve güncel `HOLIDAYS` tablosunu esas almalıdır.

## UX, Erişilebilirlik ve Türkçe Terminoloji
- Arayüz dilinde temiz Türkçe ulaşım terminolojisi kullanılmalı; durakta tek elle kullanım için tüm etkileşimli hedefler `>= 44x44 px`, `#routeSearch` yazı boyutu `>= 16px` ve mobilde yatay taşma `0 px` olmalıdır.
- WCAG 2.2 AA kontrastı (`>= 4.5:1`), açık pinch-zoom (viewport kilitsiz), ARIA combobox klavye desteği ve Quarto `quarto-color-scheme` (`localStorage`) + `prefers-color-scheme: dark` (`dark_nolabels`/`dark_only_labels`) tema senkronu korunmalıdır.

## Güvenlik ve Cloudflare Worker (`workers/eshot-proxy/`)
- Tüm dinamik HTML ve Leaflet popup içeriklerinde `escapeHtml()` veya `textContent` zorunludur; Leaflet `eshot/vendor/` altından yerel sunulmalı ve `script-src 'self'` CSP başlığı gevşetilmemelidir.
- Worker upstream istekleri `AbortSignal.timeout(7000)`, CORS + `Vary: Origin` ile sarılmalı; `204 -> { HatOtobusKonumlari: [] }`, `!res.ok -> 502` (`Cache-Control: no-store`), yalnızca HTTP `400` için TomTom `car` fallback, `redact_query_string: true` ve gizli değişken adı sızdırmama kuralları korunmalıdır.

## Zorunlu Doğrulama Kapısı
Değişiklikleri tamamlamadan önce şu kontrollerin tamamı sıfır hatayla geçmelidir:
```bash
node tests/eta_engine.test.mjs
python scripts/check_site.py
```
- Canlı tarayıcıda `1440x900` ve `390x844` (Açık/Karanlık tema, Slow 3G ve Offline) modlarında Console hatası `0` ve yatay taşma `0` olduğu doğrulanmalıdır.
