# Berke Ediz | Mühendislik Portfolyosu

İnşaat mühendisliği, ulaştırma mühendisliği, yapısal analiz, yapı malzemeleri, proje planlama ve trafik veri analizi çalışmalarını bir araya getiren kişisel akademik ve mesleki portfolyo.

**Canlı site:** [https://berkeediz.github.io](https://berkeediz.github.io)  
**Canlı uygulama:** [İzmir Canlı ESHOT Takip](https://berkeediz.github.io/eshot/)

## İçerik Yapısı

- **Ana Sayfa (`index.qmd`):** Profil özeti, Canlı ESHOT vitrini, son yayınlanan yazılar, eğitim, deneyim ve seçilmiş çalışmalar.
- **Ulaştırma (`ulastirma/`):** Braess Paradoksu, YOLOv8 ile otomatik araç tespiti, kaza kaynaklı şerit kapanması vaka gözlemi ve saha notları.
- **Statik Analiz (`statik-analiz/` & `sap2000/`):** Altı katlı betonarme taşıyıcı sistemin SAP2000 modeli, AutoCAD mühendislik rehberi ve 7 modüllü TBDY 2018 / TS 500 uyumlu [SAP2000 Rehberi](https://berkeediz.github.io/sap2000/).
- **Malzeme Bilimi (`malzeme-bilimi/`):** Yapı malzemeleri mekanik davranışı ve beton teknolojisi rehberleri.
- **Planlama (`planlama/`):** İnşaat proje yönetimi, zaman çizelgeleme, metraj, maliyet tahmini ve risk analizi rehberi.
- **Özgeçmiş (`cv.qmd`):** Web özgeçmişi ve GitHub Actions ile otomatik üretilen kamuya açık PDF sürümü (`assets/berke-ediz-cv-2026-public.pdf`).
- **Canlı ESHOT (`eshot/`):** İzmir'deki 439 ESHOT hattı ve 11.894 durak için Leaflet harita, trafik destekli tahmini varış süresi (ETA), duraklama süresi (*dwell time*) modeli ve PWA desteğine sahip bağımsız web uygulaması.

## Teknoloji Yığını ve Yayın Hattı

- **Site Üretici:** [Quarto](https://quarto.org/) (`_quarto.yml`, Bootstrap 5 `flatly` / `darkly` açık ve karanlık tema, MathJax, Fuse.js site içi arama)
- **Harita ve Toplu Taşıma Uygulaması:** Leaflet, CARTO altlıkları, İzmir Büyükşehir Belediyesi Açık Veri Portalı (CC BY 4.0) statik hat/durak verileri, TomTom canlı trafik API, PWA (`manifest.json` + `sw.js`)
- **CI/CD (`.github/workflows/publish.yml`):**
  1. `quarto render` ile `_site/` üretimi
  2. `scripts/build_public_cv_pdf.py` (WeasyPrint + Mistune) ile güncel PDF özgeçmiş oluşturulması
  3. `scripts/check_site.py` ile zorunlu dosya, yerel bağlantı, başlık ve erişilebilirlik doğrulaması
  4. `main` dalında `gh-pages` dalına otomatik yayın

## Yerel Geliştirme

```bash
# Canlı önizleme
quarto preview

# Tam üretim
quarto render

# Kamuya açık CV PDF üretimi
python scripts/build_public_cv_pdf.py --source cv.qmd --image assets/profil-20261210.webp --output _site/assets/berke-ediz-cv-2026-public.pdf

# Üretilen siteyi doğrula
python scripts/check_site.py
```

## Veri Kaynağı ve Sorumluluk Notu

`eshot/` uygulaması bağımsız bir ulaştırma mühendisliği projesidir; İzmir Büyükşehir Belediyesi veya ESHOT Genel Müdürlüğü'nün resmî uygulaması değildir. Hat, durak ve tarife verileri İzmir Büyükşehir Belediyesi Açık Veri Portalı'ndan (CC BY 4.0) sağlanmakta, canlı trafik verileri TomTom API üzerinden üretilmektedir.
