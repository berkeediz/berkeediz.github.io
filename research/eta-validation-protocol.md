# ESHOT ETA araştırması: ilk protokol

## Çalışma başlığı

**Irregular GPS Update Intervals and Traffic-Aware Bus Arrival Prediction: Evidence from İzmir ESHOT**

Türkçe: **Düzensiz GPS Konum Güncellemeleri ve Trafik Duyarlı Otobüs Varış Tahmini: İzmir ESHOT Örneği**

## Amaç

ESHOT araç konumlarının ne kadar güncel olduğu ve trafik bilgisinin otobüsün durağa varış süresi tahminindeki hatayla nasıl ilişkili olduğunu ölçmek. İlk aşama bir algoritma yarışı değil; mevcut tahmin sisteminin nerede ve hangi koşullarda erken ya da geç tahmin ürettiğini belirlemektir.

## Araştırma sorusu

**GPS konum güncelleme aralığı, son konumun yaşı ve trafik koşulları ESHOT otobüs varış tahminlerinin doğruluğunu nasıl etkiler?**

## Hipotezler

- H1: Tahminde kullanılan konumun yaşı yükseldikçe mutlak ETA hatası artar.
- H2: İki ardışık konum güncellemesi arasındaki süre uzadıkça varış zamanı belirsizliği ve tahmin hatası artar.
- H3: Yoğun saatlerde hata dağılımı ve erken tahmin oranı, yoğun olmayan saatlerden farklıdır.
- H4: TomTom destekli tahminler, GPS hızına dayalı yedek tahminden daha düşük hata verir. Bu hipotez ancak yeterli ve karşılaştırılabilir örnek elde edilirse test edilir.

Bunlar araştırma beklentileridir; henüz doğrulanmış sonuç değildir.

## Veri ve değişkenler

**Sonuç değişkenleri:**
- Mutlak hata: |tahmin edilen süre − GPS geçişiyle tahmin edilen süre|
- İşaretli hata: tahmin − gözlenen süre. Negatif değer erken, pozitif değer geç tahmin anlamına gelir.
- P90 mutlak hata: hataların yüzde 90'ının altında kaldığı eşik.

**Açıklayıcı değişkenler:**
- Konum yaşı (pos_age_sec)
- Konum değişikliğinin kesin olarak gözlenip gözlenmediği (pos_age_exact)
- İki konum güncellemesi arasındaki süre (fix_gap_sec)
- Güncelleme sırasında kat edilen mesafe (fix_gap_m)
- Yoğun saat göstergesi (is_peak)
- TomTom'un kullanılabilir olup olmadığı (tt_enabled)
- TomTom trafik gecikmesi (tt_delay_sec)
- Hat, yön, durak ve kalan mesafe.

## Varış zamanı nasıl belirlenecek?

ESHOT API yanıtı her zaman GPS ölçümünün kendi zaman damgasını sağlamadığından, sistem yanıt anını kaydeder. Bir aracın güzergâh üzerindeki mesafesi ardışık koordinat gözlemlerinden hesaplanır. Araç, durak noktasından yaklaşık 15 metre önce tanımlanan geçiş çizgisini iki ardışık konum arasında geçtiğinde geçiş zamanı enterpolasyonla tahmin edilir.

Bu nedenle araştırmada “kesin gerçek varış” yerine **GPS ile tahmin edilen durak geçiş zamanı** ifadesi kullanılmalıdır. Bu zaman kapının açıldığı veya yolcunun araca bindiği an değildir. Varış zamanının alt/üst sınırı ve GPS güncelleme aralığı belirsizliği raporlamak için saklanır.

## İlk pilot tasarımı

1. 330, 515 ve 800 numaralı hatların iki yönü izlenecek.
2. Hafta içi ve hafta sonu; sabah yoğun, gün ortası ve akşam yoğun dönemleri kapsanacak.
3. Veri toplama, araçların çalıştığı saatlerin tamamını mümkün olduğunca kapsayacak.
4. Başlangıç hedefi 2-4 haftalık pilot toplamadır. Bu süre genellenebilir sonucu garanti etmez; örneklem sayısı ve veri kalitesi incelendikten sonra uzatılabilir.
5. Her hat-yön-zaman dilimi için örneklem sayısı ayrı raporlanacak.
6. Aynı araç-durak varış olayı için üretilen farklı tahminler ayrı tahmin anlarıdır; bağımsız sefer gibi sayılmamalı. Analizde tahmin ufku grupları ve mümkünse varış olayı bazında kümelenmiş belirsizlik hesapları kullanılmalı.

## Başarı ölçütleri

- MAE ve RMSE
- Medyan mutlak hata
- P90 mutlak hata
- Ortalama işaretli hata (erken/geç tahmin yanlılığı)
- Erken ve geç tahmin yüzdesi
- TomTom ve yedek yöntem gruplarında ayrı hata ölçümleri
- GPS güncelleme aralığı ve konum yaşı gruplarında hata ölçümleri.

## Veri toplama ve dışa aktarma

Araştırma logger'ı SQLite veritabanında ham yoklamaları, API yanıtlarını, tahminleri ve GPS ile eşleştirilmiş geçişleri saklar. Ham veritabanı GitHub'a veya herkese açık siteye yüklenmemelidir.

Saha toplayıcısı, daha önce paylaşılan eta_logger.py dosyasıdır; bu PR'da henüz repoya kopyalanmamıştır. Dosyayı proje kök dizinine eta_logger.py adıyla kaydedin. Ardından örnek saha komutunu çalıştırın (GTFS veri klasörünün yerel konumuna göre uyarlayın):

~~~bash
python eta_logger.py --data-dir eshot/data --routes 330 515 800 --poll-sec 15 --hours 0
~~~

Metrikleri üretmek için:

~~~bash
python scripts/export_eta_metrics.py --db eta_validation.db --output eshot/data/eta_metrics.json
~~~

JSON yalnızca toplulaştırılmış araştırma göstergeleri içerir. GitHub Pages üzerinde göstermek için bu dosya yayımlanabilir; ham SQLite veritabanı yayımlanmamalıdır.

## Sınırlılıklar ve dikkat noktaları

- Koordinatın değiştiği ilk an gerçek GPS ölçüm zamanıyla aynı olmayabilir; gözlem aralığı belirsizlik doğurur.
- GPS ile enterpole edilen durak geçişi, kapı açılma zamanı değildir.
- Google Maps otomobil ETA'sı ve TomTom otomobil modu otobüs gerçeği olarak kullanılamaz. Bunlar ancak aynı başlangıç-bitiş, zaman ve yol koşullarında yardımcı karşılaştırma olabilir.
- Araç ID'si, hat ve yön eşleştirmeleri kontrol edilmeli; araçların servise giriş/çıkış ve terminal beklemeleri ayıklanmalıdır.
- Bir varış olayına ait çok sayıda tahmin gözlemi istatistiksel bağımsızlık varsayımını bozabilir.
- Model katsayıları yeterli saha verisi toplanmadan yeniden ayarlanmamalıdır. Önce mevcut model ölçülmeli, sonra eğitim ve test dönemleri zamana göre ayrılarak kalibrasyon yapılmalıdır.
- Saha logger'ının eta_model_sec değeri ile web sayfasında gösterilen son ETA şu an birebir aynı olmayabilir. Tarayıcıdaki consistentEta/varış sırası düzeltmesi yerel olarak uygulanıyor ve logger veritabanına yazılmıyor. İlk panel saha logger modelinin performansını gösterir; canlı kullanıcı arayüzü için iddia kurmadan önce tarayıcıda gösterilen son ETA ve model sürümü ayrıca kaydedilmeli veya algoritmalar eşitlenmelidir.
- ESHOT API ve TomTom hizmetlerinin kullanım koşulları, istek sınırları ve atıf yükümlülükleri gözetilmelidir.

## İlk teslimatlar

1. 330/515/800 pilot veri seti.
2. API erişilebilirliği ve GPS güncelleme sıklığı raporu.
3. Hat, yoğun saat ve tahmin ufkuna göre ETA hata tablosu.
4. Mevcut hibrit model ile sabit hız referansının karşılaştırması.
5. Hangi koşullarda sistemin erken tahmin verdiğini gösteren hata analizi.

**İlk bilimsel çıktı**, tahmin modelini iyileştirmeden önce mevcut sistemin veri tazeliği ve trafik koşulları altında ne kadar güvenilir olduğunu ortaya koyan bir pilot bildiri olabilir.
